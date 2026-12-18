import type { Request, Response } from 'express';
import { callBitrix, callCrm } from '../bitrix/client';
import { config } from '../config';
import { log } from '../log';
import { audit } from '../obs/audit';
import { getState, type Auth } from '../store';
import { esTelefonoInternacional } from '../core/internacional';
import { parseAllEntities } from './entities';
import { aplicarAccion, asesorParaEntregar, entregaAlAsesorAnteriorActiva, type Entrega } from './entregaChat';
import type { Simulacion } from './repartoPorTurno';
import { mensajesDelChat, quienLaTiene, type Mensaje } from './repartoChats';

/**
 * Chats que ya están asignados a la coordinadora y nadie ha abierto: se le pasan al asesor de la negociación, con la misma
 * regla con que el bot entrega los nuevos (crm/entregaChat.ts).
 *
 * La sesión ya no es del bot, así que imopenlines.bot.session.transfer no sirve; va con imopenlines.operator.transfer y el
 * token de la aplicación (el webhook no tiene permiso de Open Lines). Así se movieron 189 chats el 09-12-2026.
 *
 * Se distingue del reparto (crm/repartoChats.ts) en que nunca toca un chat que una persona ya recogió o respondió, ni cambia el
 * responsable de una negociación que tiene asesor. Ante la duda, el chat se queda donde está.
 */

/** WhatsApp solo deja escribir libremente en las 24 h que siguen al último mensaje de la persona. */
const VENTANA_MS = 24 * 3600_000;
const MAX_CHATS = 40;

export type Pendiente = Omit<Entrega, 'motivo'> & { chatId: number; ventanaVencida: boolean | null; origen?: string };
export type NoPendiente = { chatId: number; motivo: string };

export type Aviso = { tipo: 'asignada' | 'transferida' | 'recogida' | 'a_la_cola' | 'reenviada_por_el_bot'; usuario: number; id: number };

/** El último aviso del sistema sobre quién tiene la conversación, o null si no hay ninguno. */
export function ultimoAviso(mensajes: Mensaje[]): Aviso | null {
  const patrones: Array<[Aviso['tipo'], RegExp]> = [
    ['asignada', /Consulta asignada a \[USER=(\d+)/],
    ['transferida', /conversación transferida a \[USER=(\d+)/],
    ['recogida', /^\[USER=(\d+)[^\]]*\][^[]*\[\/USER\] conversación recogida/],
    ['a_la_cola', /asignada a todos los agentes en la cola/],
    ['reenviada_por_el_bot', /reenvió la conversación a un agente/],
  ];
  for (const m of [...mensajes].sort((a, b) => Number(b.id ?? 0) - Number(a.id ?? 0))) {
    for (const [tipo, patron] of patrones) {
      const r = patron.exec(String(m.text ?? ''));
      if (r) return { tipo, usuario: Number(r[1] ?? 0), id: Number(m.id ?? 0) };
    }
  }
  return null;
}

/** ¿Es un usuario del portal y no la persona que escribe? A diferencia de esEmpleadoBitrix, un error de Bitrix se propaga:
 *  acá confundir a un asesor con el cliente haría mover un chat ya respondido. */
async function esDelPortal(id: number, auth: Auth): Promise<boolean> {
  const r = await callCrm<any>('user.get', { ID: id }, auth);
  const u = Array.isArray(r) ? r[0] : r;
  return !!(u && (u.NAME || u.LAST_NAME || u.EMAIL));
}

/** ¿Este chat sigue sin abrir en manos de `operador`, y a quién le corresponde? No escribe nada; sin `simulacion`, gasta el turno. */
export async function revisarPendiente(chatId: number, operador: number, auth: Auth, simulacion: Simulacion | null): Promise<Pendiente | NoPendiente> {
  const queda = (motivo: string): NoPendiente => ({ chatId, motivo });
  try {
    const d = await callBitrix<any>('imopenlines.dialog.get', { CHAT_ID: chatId }, auth);
    const [conector, linea, telefono] = String(d?.entity_id ?? '').split('|');
    if (!entregaAlAsesorAnteriorActiva(linea)) return queda(`línea ${linea || 'desconocida'}: la entrega al asesor anterior no rige ahí`);
    if (esTelefonoInternacional(telefono)) return queda('internacional: no lo atienden los asesores');
    const owner = Number(d?.owner ?? 0);
    if (owner) return queda(owner === config.botId ? 'lo tiene el bot' : `ya lo recogió el usuario ${owner}`);

    const mensajes = await mensajesDelChat(chatId, auth);
    const aviso = ultimoAviso(mensajes);
    // A veces Bitrix reenvía el chat a la cola y no deja aviso de a quién se lo asignó (10 de 31 entre el 15 y el
    // 17-12-2026): sin nadie atendiendo, sigue en la cola de la coordinadora.
    const enLaCola = aviso?.tipo === 'reenviada_por_el_bot' || aviso?.tipo === 'a_la_cola';
    const asignadoAElla = (aviso?.tipo === 'asignada' || aviso?.tipo === 'transferida') && aviso.usuario === operador;
    if (!aviso || (!enLaCola && !asignadoAElla)) {
      return queda(`no está con la coordinadora ni en la cola (último aviso: ${aviso ? `${aviso.tipo} ${aviso.usuario || ''}`.trim() : 'ninguno'})`);
    }
    let ultimoDelCliente = 0;
    const delCliente: Array<{ texto: string; at: number }> = [];
    const delPortal = new Map<number, boolean>();
    for (const m of mensajes) {
      const autor = Number(m.author_id ?? 0);
      if (!autor || autor === config.botId) continue;
      if (!delPortal.has(autor)) delPortal.set(autor, await esDelPortal(autor, auth));
      if (!delPortal.get(autor)) {
        const at = Date.parse(String(m.date ?? '')) || 0;
        ultimoDelCliente = Math.max(ultimoDelCliente, at);
        delCliente.push({ texto: String(m.text ?? ''), at });
      } else if (Number(m.id ?? 0) > aviso.id) return queda(`ya escribió el usuario ${autor}`);
    }

    // Lo que escribió en esta vuelta, no en una conversación de hace semanas.
    const texto = delCliente.filter((m) => ultimoDelCliente - m.at < VENTANA_MS).map((m) => m.texto).join('\n');
    const origen = `${linea}|${String(conector).toUpperCase()}`;
    const persona = { telefono: /^\d{8,15}$/.test(telefono ?? '') ? telefono : null, texto, origen };
    const e = await asesorParaEntregar(parseAllEntities(d?.entity_data_2), linea, auth, persona, simulacion);
    if (!e.asesor || e.asesor === operador) return queda(`sin asesor a quien entregarlo (${e.motivo ?? 'es la coordinadora'})`);
    const ventanaVencida = ultimoDelCliente ? Date.now() - ultimoDelCliente > VENTANA_MS : null;
    return { chatId, asesor: e.asesor, negociacion: e.negociacion, abierta: e.abierta, ventanaVencida, ...(e.porTurno ? { porTurno: true, accion: e.accion, origen } : {}) };
  } catch (err) {
    return queda(`error: ${String(err).slice(0, 150)}`);
  }
}

/** Traspasa un chat ya revisado y comprueba con quién quedó: Bitrix puede responder true sin haber cambiado nada. */
async function traspasar(p: Pendiente, auth: Auth): Promise<{ ok: boolean; avisado: boolean; error?: string }> {
  let error: string | undefined;
  try {
    await callBitrix('imopenlines.operator.transfer', { CHAT_ID: p.chatId, TRANSFER_ID: p.asesor }, auth);
    const d = await callBitrix<any>('imopenlines.dialog.get', { CHAT_ID: p.chatId }, auth);
    const quien = await quienLaTiene(p.chatId, Number(d?.owner ?? 0), auth);
    if (quien !== p.asesor) error = `Bitrix aceptó el traspaso pero el chat quedó con ${quien || 'la cola'}`;
  } catch (e) {
    error = String(e).slice(0, 200);
  }
  const crm: Record<string, unknown> = error ? {} : await aplicarAccion({ ...p, motivo: null }, p.origen ?? null, auth);
  let avisado = false;
  if (!error && p.ventanaVencida) {
    const id = p.negociacion ?? crm.negociacionCreada;
    const ficha = id ? ` Negociación: [URL=https://${auth.domain}/crm/deal/details/${id}/]#${id}[/URL].` : '';
    const MESSAGE =
      '[B]Le pasamos un chat de WhatsApp sin responder[/B]\n' +
      `Pasaron más de 24 horas desde el último mensaje de la persona, así que WhatsApp ya no deja escribirle libremente: llámela o use una plantilla.${ficha}`;
    avisado = await callBitrix('im.notify.personal.add', { USER_ID: p.asesor, MESSAGE }, auth).then(
      () => true,
      (e) => (log.warn('entrega de pendientes: no se pudo avisar al asesor', { err: String(e), chatId: p.chatId }), false),
    );
  }
  const { chatId, accion: _accion, origen: _origen, ...detalle } = p;
  await audit({ type: 'entrega_pendiente', dialogId: `chat${chatId}`, detail: { ...detalle, ...crm, ok: !error, avisado, error: error ?? null } }).catch(() => {});
  return { ok: !error, avisado, ...(error ? { error } : {}) };
}

/**
 * Revisa los chats uno a uno. Con `ejecutar`, cada uno se traspasa apenas se revisa, y no al final de la lista: así no pasa
 * tiempo entre comprobar que nadie lo abrió y moverlo.
 */
export async function entregarPendientes(chats: number[], operador: number, ejecutar: boolean, auth: Auth) {
  const pasar: Array<Pendiente & { ok?: boolean; avisado?: boolean; error?: string }> = [];
  const quedan: NoPendiente[] = [];
  const simulacion = ejecutar ? null : { turnos: 0 };
  for (const chatId of chats) {
    const r = await revisarPendiente(chatId, operador, auth, simulacion);
    if ('motivo' in r) quedan.push(r);
    else pasar.push(ejecutar ? { ...r, ...(await traspasar(r, auth)) } : r);
  }
  log.info('entrega de pendientes', { simulacion: !ejecutar, pasar: pasar.length, quedan: quedan.length });
  return { simulacion: !ejecutar, pasar, quedan };
}

/** GET /setup/entregar-pendientes?chats=<chat>,<chat>[&ejecutar=1]. Sin ejecutar=1 solo muestra qué haría. */
export async function entregarPendientesManual(req: Request, res: Response) {
  const st = await getState();
  const auth = st.installAuth ?? st.auth;
  if (!auth) return res.status(400).json({ ok: false, error: 'Sin auth de Bitrix' });
  if (!config.entregaLineas.some(entregaAlAsesorAnteriorActiva)) return res.status(400).json({ ok: false, error: 'Falta ENTREGA_ASESORES, o ENTREGA_ASESOR_ANTERIOR está en false' });
  const operador = config.derivarATodo;
  const chats = [...new Set(String(req.query.chats ?? '').split(',').map((x) => Number(x.replace(/\D/g, ''))).filter(Boolean))];
  if (!operador || !chats.length) return res.status(400).json({ ok: false, error: 'Falta ?chats= (o BITRIX_DERIVAR_A)' });
  if (chats.length > MAX_CHATS) return res.status(400).json({ ok: false, error: `Máximo ${MAX_CHATS} chats por llamada` });
  return res.json({ ok: true, ...(await entregarPendientes(chats, operador, String(req.query.ejecutar ?? '') === '1', auth)) });
}
