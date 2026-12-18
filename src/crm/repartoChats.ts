import type { Request, Response } from 'express';
import { callBitrix, callCrm } from '../bitrix/client';
import { config } from '../config';
import { log } from '../log';
import { audit } from '../obs/audit';
import { getState, type Auth } from '../store';
import { getJson, setJson } from '../store/kv';
import type { CrmEntities } from './entities';
import { asesorDelChat, negociacionDelChat } from './entregaChat';
import { getUsuarios } from './directory';
import { esAsesorValido } from './equipo';
import { esTelefonoInternacional } from '../core/internacional';

/**
 * Reparto de los chats que tiene una persona (la coordinadora) entre los asesores dueños de cada
 * negociación.
 *
 * El 09-12-2026 cerca de las 11:00 sacaron a los asesores de la cola de la línea 31, y Bitrix le pasó
 * todas sus conversaciones abiertas a la única que quedó: la coordinadora. Esto se las devuelve:
 *
 * - Si un asesor ya le escribió a la persona en ese chat, el chat vuelve a él y la negociación queda a
 *   su nombre (el usuario lo pidió así: quien trabajó el chat se queda con la negociación).
 * - Si nadie la trabajó, el chat va a quien tiene la negociación en Carver.
 * - Las que no tienen un asesor vigente (sin negociación, de otra marca, con un responsable inactivo o
 *   que es la propia coordinadora, como las de India) se quedan con ella.
 */

export type ChatARepartir = {
  chatId: number;
  sesion: number;
  entidad: string;
  asesor: number;
  porque: 'trabajó el chat' | 'dueño de la negociación';
  /** Negociación que pasa a nombre de `asesor`, con su responsable anterior (para deshacerlo). */
  negociacion?: { id: number; anterior: number };
};
export type ChatQueQueda = { chatId: number; sesion: number; entidad: string; motivo: string };
export type PlanReparto = {
  operador: number;
  lineas: string[];
  desde: string;
  sesionesAbiertas: number;
  deLaPersona: number;
  mover: ChatARepartir[];
  quedan: ChatQueQueda[];
  errores: string[];
};

const PAUSA_MS = 250;
const esperar = (ms: number) => new Promise((r) => setTimeout(r, ms));

const TIPO_ENTIDAD: Record<string, keyof CrmEntities> = { '1': 'lead', '2': 'deal', '3': 'contact' };

/** Un corte de red en una de cientos de llamadas no debe tirar abajo todo el reparto. */
async function conReintentos<T>(fn: () => Promise<T>, intentos = 3): Promise<T> {
  for (let i = 1; ; i++) {
    try {
      return await fn();
    } catch (e) {
      if (i >= intentos) throw e;
      await esperar(2000 * i);
    }
  }
}

/** Línea de Open Lines de un USER_CODE de sesión («conector|31|usuario|id»). */
export function lineaDeUserCode(userCode: unknown): string {
  return String(userCode ?? '').split('|')[1] ?? '';
}

/** Quién atiende hoy el chat de una sesión (`owner` de imopenlines.dialog.get) y el id del chat. */
async function dialogoDeSesion(sesion: number, auth: Auth): Promise<{ chatId: number; owner: number } | null> {
  // Primero con el token de la app: así estas cientos de consultas no gastan el cupo del webhook, que
  // es el que usa el bot para escribir en el CRM (ya lo bloqueó una vez una sobrecarga, 30-10-2026).
  const d = await callBitrix<any>('imopenlines.dialog.get', { SESSION_ID: sesion }, auth).catch(() =>
    callCrm<any>('imopenlines.dialog.get', { SESSION_ID: sesion }, auth),
  );
  const chatId = Number(d?.id ?? d?.chat_id ?? 0);
  return chatId ? { chatId, owner: Number(d?.owner ?? 0) } : null;
}

/**
 * A quién le asignó Bitrix la conversación según el último aviso del sistema en el chat, o 0 si fue a
 * toda la cola. Hace falta porque una conversación asignada que la persona todavía no abrió tiene
 * `owner` 0 en imopenlines.dialog.get: así estaban casi todas las que le cayeron a la coordinadora
 * («Consulta asignada a [USER=62741 …]», 09-12-2026). null si no hay ningún aviso de asignación.
 */
export function ultimaAsignacion(mensajes: Array<{ id?: unknown; text?: unknown }>): number | null {
  const ordenados = [...mensajes].sort((a, b) => Number(b.id ?? 0) - Number(a.id ?? 0));
  for (const m of ordenados) {
    const t = String(m.text ?? '');
    const asignada = /Consulta asignada a \[USER=(\d+)/.exec(t) ?? /conversación transferida a \[USER=(\d+)/.exec(t);
    if (asignada) return Number(asignada[1]);
    const recogida = /^\[USER=(\d+)[^\]]*\][^[]*\[\/USER\] conversación recogida/.exec(t);
    if (recogida) return Number(recogida[1]);
    if (/asignada a todos los agentes en la cola/.test(t)) return 0;
  }
  return null;
}

export type Mensaje = { id?: unknown; author_id?: unknown; text?: unknown; date?: unknown };

/** Los últimos mensajes del chat (avisos del sistema incluidos). */
export async function mensajesDelChat(chatId: number, auth: Auth): Promise<Mensaje[]> {
  const r = await callBitrix<any>('im.dialog.messages.get', { DIALOG_ID: `chat${chatId}`, LIMIT: 50 }, auth).catch(() =>
    callCrm<any>('im.dialog.messages.get', { DIALOG_ID: `chat${chatId}`, LIMIT: 50 }, auth),
  );
  return Array.isArray(r?.messages) ? r.messages : [];
}

/** Quién tiene la conversación: el que la atiende, o a quien se la asignaron aunque no la haya abierto. */
export async function quienLaTiene(chatId: number, owner: number, auth: Auth): Promise<number> {
  if (owner) return owner;
  return ultimaAsignacion(await mensajesDelChat(chatId, auth)) ?? 0;
}

/**
 * El último asesor del equipo que le escribió a la persona en este chat (no la coordinadora, ni el
 * bot, ni la persona misma), o 0 si ninguno.
 */
export async function quienLoTrabajo(mensajes: Mensaje[], excluir: number, auth: Auth): Promise<number> {
  const autores = [...mensajes]
    .sort((a, b) => Number(b.id ?? 0) - Number(a.id ?? 0))
    .map((m) => Number(m.author_id ?? 0))
    .filter((a) => a > 0 && a !== excluir);
  const distintos = [...new Set(autores)];
  if (!distintos.length) return 0;
  const usuarios = await getUsuarios(distintos, auth);
  const validos = new Set(usuarios.filter((u: any) => esAsesorValido(u)).map((u: any) => Number(u?.ID ?? u?.id ?? 0)));
  return autores.find((a) => validos.has(a)) ?? 0;
}

/**
 * Qué chats de `operador` en `lineas` se pueden pasar al asesor de su negociación. No escribe nada.
 *
 * Las sesiones abiertas salen de las actividades del CRM (cada conversación de Open Lines deja una);
 * el responsable de la actividad no sirve para saber quién la atiende, porque Bitrix no lo actualiza
 * cuando la cola reasigna, así que se pregunta chat por chat con imopenlines.dialog.get.
 */
export async function planDeReparto(auth: Auth, opts: { operador: number; lineas: string[]; dias: number }): Promise<PlanReparto> {
  const desde = new Date(Date.now() - opts.dias * 24 * 3600 * 1000).toISOString().slice(0, 10);
  const plan: PlanReparto = { operador: opts.operador, lineas: opts.lineas, desde, sesionesAbiertas: 0, deLaPersona: 0, mover: [], quedan: [], errores: [] };

  // De la más nueva a la más vieja, paginando por ID y sin contar el total (start: -1), y cortando
  // acá al pasar la fecha. Con el filtro por asunto la primera página tardó más de 7 minutos; en orden
  // ascendente desde el ID 0 terminó en un 504; y con la fecha como filtro, la última página obligaba
  // a Bitrix a recorrer todo lo anterior para confirmar que no había más, y la conexión se cortó a la
  // media hora (09-12-2026). La línea se filtra acá, con el USER_CODE de cada sesión.
  const actividades: any[] = [];
  let ultimoId = 0;
  for (let pagina = 1; ; pagina++) {
    const lote = await conReintentos(() =>
      callCrm<any[]>(
        'crm.activity.list',
        {
          filter: { PROVIDER_ID: 'IMOPENLINES_SESSION', COMPLETED: 'N', ...(ultimoId ? { '<ID': ultimoId } : {}) },
          select: ['ID', 'CREATED', 'OWNER_ID', 'OWNER_TYPE_ID', 'ASSOCIATED_ENTITY_ID', 'PROVIDER_PARAMS'],
          order: { ID: 'DESC' },
          start: -1,
        },
        auth,
      ),
    );
    const filas = Array.isArray(lote) ? lote : [];
    const recientes = filas.filter((a) => String(a?.CREATED ?? '').slice(0, 10) >= desde);
    actividades.push(...recientes);
    if (pagina % 20 === 0) log.info('reparto de chats: leyendo sesiones', { paginas: pagina, actividades: actividades.length });
    if (filas.length < 50 || recientes.length < filas.length) break;
    ultimoId = Number(filas[filas.length - 1]?.ID ?? 0);
    if (!ultimoId) break;
  }
  log.info('reparto de chats: sesiones abiertas en el CRM', { actividades: actividades.length, desde });

  const vistas = new Set<number>();
  for (const a of actividades) {
    const sesion = Number(a?.ASSOCIATED_ENTITY_ID ?? 0);
    if (!sesion || vistas.has(sesion)) continue;
    if (!opts.lineas.includes(lineaDeUserCode(a?.PROVIDER_PARAMS?.USER_CODE))) continue;
    vistas.add(sesion);
    plan.sesionesAbiertas++;
    if (plan.sesionesAbiertas % 50 === 0) log.info('reparto de chats: revisando', { sesiones: plan.sesionesAbiertas, deLaPersona: plan.deLaPersona });
    try {
      const d = await conReintentos(() => dialogoDeSesion(sesion, auth));
      await esperar(PAUSA_MS);
      if (!d) continue;
      // La atiende otra persona: no se toca. Sin nadie atendiendo, se mira a quién se la asignaron.
      if (d.owner && d.owner !== opts.operador) continue;
      const mensajes = await conReintentos(() => mensajesDelChat(d.chatId, auth));
      if (!d.owner && (ultimaAsignacion(mensajes) ?? 0) !== opts.operador) continue;
      plan.deLaPersona++;
      const tipo = TIPO_ENTIDAD[String(a?.OWNER_TYPE_ID)];
      const entidad = tipo ? `${tipo}#${a.OWNER_ID}` : 'sin ficha';
      const entidades = tipo ? ({ [tipo]: Number(a.OWNER_ID) } as CrmEntities) : null;
      // Los de India los atenderá el bot: no se tocan (usuario, 09-12-2026).
      if (esTelefonoInternacional(String(a?.PROVIDER_PARAMS?.USER_CODE ?? '').split('|')[2])) {
        plan.quedan.push({ chatId: d.chatId, sesion, entidad, motivo: 'internacional: lo atenderá el bot' });
        continue;
      }
      const neg = entidades ? await negociacionDelChat(entidades, auth).catch(() => null) : null;
      if (!neg) {
        plan.quedan.push({ chatId: d.chatId, sesion, entidad, motivo: tipo ? 'sin negociación de Carver' : 'sin ficha en el CRM' });
        continue;
      }
      const dueno = await asesorDelChat(entidades!, auth);
      const trabajo = await quienLoTrabajo(mensajes, opts.operador, auth);
      if (trabajo) {
        plan.mover.push({
          chatId: d.chatId,
          sesion,
          entidad,
          asesor: trabajo,
          porque: 'trabajó el chat',
          ...(neg.abierta && neg.asignado !== trabajo ? { negociacion: { id: neg.id, anterior: neg.asignado } } : {}),
        });
      } else if (dueno && dueno !== opts.operador) {
        plan.mover.push({ chatId: d.chatId, sesion, entidad, asesor: dueno, porque: 'dueño de la negociación' });
      } else {
        plan.quedan.push({ chatId: d.chatId, sesion, entidad, motivo: 'sin asesor vigente en la negociación' });
      }
    } catch (e) {
      plan.errores.push(`sesión ${sesion}: ${String(e).slice(0, 200)}`);
    }
  }
  return plan;
}

/**
 * Pasa cada chat del plan a su asesor con imopenlines.operator.transfer. Lo llama el webhook
 * (admin): la API exige ser parte del chat o tener permiso de «unirse a la conversación» en la línea;
 * si el webhook no puede, se intenta con el token de la app. Cada traspaso se comprueba después
 * leyendo quién quedó atendiendo, porque Bitrix puede responder true sin haber cambiado nada.
 */
export async function aplicarReparto(
  auth: Auth,
  mover: ChatARepartir[],
): Promise<{ movidos: ChatARepartir[]; fallos: Array<ChatARepartir & { error: string }> }> {
  const movidos: ChatARepartir[] = [];
  const fallos: Array<ChatARepartir & { error: string }> = [];
  for (const c of mover) {
    let error = '';
    // Primero la negociación: así, cuando el asesor abra el chat, la ficha ya es suya.
    if (c.negociacion) {
      try {
        await callCrm('crm.deal.update', { id: c.negociacion.id, fields: { ASSIGNED_BY_ID: c.asesor } }, auth);
        await callCrm(
          'crm.timeline.comment.add',
          {
            fields: {
              ENTITY_ID: c.negociacion.id,
              ENTITY_TYPE: 'deal',
              COMMENT: `Responsable cambiado al asesor que atendió el chat por WhatsApp (antes: usuario ${c.negociacion.anterior}). Reparto del 09-12-2026, cuando los chats de la línea 31 quedaron con la coordinadora.`,
            },
          },
          auth,
        ).catch(() => {});
      } catch (e) {
        error = `negociación: ${String(e)}`;
      }
    }
    try {
      await callCrm('imopenlines.operator.transfer', { CHAT_ID: c.chatId, TRANSFER_ID: c.asesor }, auth);
    } catch (e) {
      try {
        await callBitrix('imopenlines.operator.transfer', { CHAT_ID: c.chatId, TRANSFER_ID: c.asesor }, auth);
      } catch (e2) {
        error = [error, `chat: ${String(e)} | app: ${String(e2)}`].filter(Boolean).join(' · ');
      }
    }
    await esperar(PAUSA_MS);
    if (!error) {
      // Por el chat y no por la sesión: en los chats puntuales la sesión puede no conocerse.
      const d = await callBitrix<any>('imopenlines.dialog.get', { CHAT_ID: c.chatId }, auth).catch(() => null);
      const quien = d ? await quienLaTiene(c.chatId, Number(d?.owner ?? 0), auth).catch(() => -1) : -1;
      if (quien !== c.asesor) error = `Bitrix aceptó el traspaso pero el chat quedó con ${quien === -1 ? 'quién sabe' : quien || 'la cola'}`;
    }
    if (error) fallos.push({ ...c, error: error.slice(0, 300) });
    else movidos.push(c);
  }
  await audit({ type: 'reparto_chats', detail: { movidos: movidos.length, fallos: fallos.length } }).catch(() => {});
  log.info('reparto de chats', { movidos: movidos.length, fallos: fallos.length });
  return { movidos, fallos };
}

/**
 * ?tomar=<chat>,<chat>: el usuario del webhook se queda con esos chats (imopenlines.session.intercept).
 * No sirve operator.transfer: Bitrix no deja transferirse un chat a uno mismo. Lo pidió el usuario el
 * 09-12-2026 para los chats de India, que eran suyos en el CRM y habían quedado con la coordinadora.
 */
async function tomarChats(lista: string, auth: Auth) {
  // Con el token de la app (el del instalador): el webhook no tiene permiso de Open Lines.
  const yo = Number((await callBitrix<any>('user.current', {}, auth).catch(() => null))?.ID ?? 0);
  const chats = lista
    .split(',')
    .map((x) => Number(x.replace(/\D/g, '')))
    .filter(Boolean)
    .slice(0, 50);
  const resultado: Array<{ chatId: number; ok: boolean; quedoCon?: number; error?: string }> = [];
  const conQuien = async (chatId: number) => {
    await esperar(PAUSA_MS);
    const d = await callBitrix<any>('imopenlines.dialog.get', { CHAT_ID: chatId }, auth).catch(() => null);
    return quienLaTiene(chatId, Number(d?.owner ?? 0), auth).catch(() => 0);
  };
  for (const chatId of chats) {
    const errores: string[] = [];
    // intercept responde true aunque no cambie nada, y con una conversación asignada que nadie abrió
    // no hace nada (09-12-2026): entonces se prueba unirse primero, o aceptarla.
    const pasos: Array<[string, string[]]> = [
      ['intercept', ['imopenlines.session.intercept']],
      ['unirse y tomar', ['imopenlines.session.join', 'imopenlines.session.intercept']],
      ['aceptar', ['imopenlines.operator.answer']],
    ];
    let quedoCon = 0;
    for (const [, metodos] of pasos) {
      for (const m of metodos) await callBitrix(m, { CHAT_ID: chatId }, auth).catch((e) => errores.push(`${m}: ${String(e).slice(0, 120)}`));
      quedoCon = await conQuien(chatId);
      if (yo && quedoCon === yo) break;
    }
    resultado.push({ chatId, ok: !!yo && quedoCon === yo, quedoCon, ...(errores.length ? { error: errores.join(' · ').slice(0, 400) } : {}) });
  }
  log.info('reparto de chats: tomados por el usuario del webhook', { yo, ok: resultado.filter((r) => r.ok).length, total: resultado.length });
  return { ok: true, yo, resultado };
}

/** La negociación de Carver más útil de un contacto: la abierta más nueva y, si no hay, la más nueva. */
async function negociacionDelContacto(contacto: number, auth: Auth): Promise<{ id: number; asignado: number; abierta: boolean } | null> {
  if (!contacto || !config.embudosPropios.length) return null;
  const r = await callCrm<any[]>(
    'crm.deal.list',
    { filter: { CONTACT_ID: contacto, CATEGORY_ID: config.embudosPropios }, select: ['ID', 'ASSIGNED_BY_ID', 'CLOSED'], order: { ID: 'DESC' } },
    auth,
  );
  const lista = Array.isArray(r) ? r : [];
  const d = lista.find((x) => x?.CLOSED !== 'Y') ?? lista[0];
  return d?.ID ? { id: Number(d.ID), asignado: Number(d.ASSIGNED_BY_ID ?? 0), abierta: d.CLOSED !== 'Y' } : null;
}

/** Contactos posibles de un chat: el vinculado al chat, el del lead o la negociación, y los de su teléfono. */
async function contactosDelChat(dialogo: any, auth: Auth): Promise<number[]> {
  const ids = new Set<number>();
  const partes = String(dialogo?.entity_data_2 ?? dialogo?.entityData2 ?? '').split('|');
  const de = (tipo: string) => Number(partes[partes.indexOf(tipo) + 1] ?? 0) || 0;
  if (de('CONTACT')) ids.add(de('CONTACT'));
  for (const [tipo, metodo] of [['LEAD', 'crm.lead.get'], ['DEAL', 'crm.deal.get']] as const) {
    if (!de(tipo)) continue;
    const e = await callCrm<any>(metodo, { id: de(tipo) }, auth).catch(() => null);
    if (Number(e?.CONTACT_ID ?? 0)) ids.add(Number(e.CONTACT_ID));
  }
  // Por teléfono, si el chat lo trae («conector|línea|teléfono|usuario»).
  const telefono = String(dialogo?.entity_id ?? dialogo?.entityId ?? '').split('|')[2] ?? '';
  if (/^\d{8,}$/.test(telefono)) {
    const r = await callCrm<any>('crm.duplicate.findbycomm', { type: 'PHONE', values: [`+${telefono}`], entity_type: 'CONTACT' }, auth).catch(() => null);
    for (const id of r?.CONTACT ?? []) ids.add(Number(id));
  }
  return [...ids].filter(Boolean);
}

/**
 * ?chats=<chat>,<chat>[&ejecutar=1]: reparte chats puntuales que tiene la coordinadora buscando la
 * negociación de Carver por el contacto (el del chat, el del lead o la negociación, o el de su
 * teléfono). Son los que el reparto general dejó con ella por no encontrarle negociación: un lead que
 * nunca se convirtió, o una negociación de otro embudo, cuando la persona sí tiene una de Carver
 * (usuario, 09-12-2026). Mismas reglas: quien trabajó el chat se queda con el chat y la negociación;
 * si nadie, el dueño de la negociación.
 */
async function repartirChatsPuntuales(lista: string, operador: number, ejecutar: boolean, auth: Auth) {
  const chats = lista
    .split(',')
    .map((x) => Number(x.replace(/\D/g, '')))
    .filter(Boolean)
    .slice(0, 200);
  const mover: ChatARepartir[] = [];
  const quedan: ChatQueQueda[] = [];
  for (const chatId of chats) {
    try {
      const d = await conReintentos(() => callBitrix<any>('imopenlines.dialog.get', { CHAT_ID: chatId }, auth));
      const owner = Number(d?.owner ?? 0);
      const sesion = Number(String(d?.entity_data_1 ?? d?.entityData1 ?? '').split('|')[5] ?? 0);
      const mensajes = await conReintentos(() => mensajesDelChat(chatId, auth));
      const tiene = owner || (ultimaAsignacion(mensajes) ?? 0);
      if (tiene !== operador) {
        quedan.push({ chatId, sesion, entidad: '-', motivo: `ya no lo tiene la coordinadora (lo tiene ${tiene || 'la cola'})` });
        continue;
      }
      let neg: { id: number; asignado: number; abierta: boolean } | null = null;
      for (const c of await contactosDelChat(d, auth)) {
        neg = await negociacionDelContacto(c, auth);
        if (neg) break;
      }
      if (!neg) {
        quedan.push({ chatId, sesion, entidad: '-', motivo: 'tampoco hay negociación de Carver por el contacto' });
        continue;
      }
      const entidad = `deal#${neg.id}`;
      const dueno = await asesorDelChat({ deal: neg.id }, auth);
      const trabajo = await quienLoTrabajo(mensajes, operador, auth);
      if (trabajo) {
        mover.push({
          chatId,
          sesion,
          entidad,
          asesor: trabajo,
          porque: 'trabajó el chat',
          ...(neg.abierta && neg.asignado !== trabajo ? { negociacion: { id: neg.id, anterior: neg.asignado } } : {}),
        });
      } else if (dueno && dueno !== operador) {
        mover.push({ chatId, sesion, entidad, asesor: dueno, porque: 'dueño de la negociación' });
      } else {
        quedan.push({ chatId, sesion, entidad, motivo: 'sin asesor vigente en la negociación' });
      }
    } catch (e) {
      quedan.push({ chatId, sesion: 0, entidad: '-', motivo: `error: ${String(e).slice(0, 150)}` });
    }
  }
  const porAsesor = mover.reduce<Record<number, number>>((a, c) => ((a[c.asesor] = (a[c.asesor] ?? 0) + 1), a), {});
  if (!ejecutar) return { ok: true, simulacion: true, mover, quedan, porAsesor };
  const r = await aplicarReparto(auth, mover);
  return { ok: true, simulacion: false, porAsesor, movidos: r.movidos.length, fallos: r.fallos, quedan, reversa: r.movidos };
}

const CLAVE_RESULTADO = 'reparto:chats:ultimo';
let enCurso = false;

/**
 * GET /setup/repartir-chats[?operador=62741][&lineas=31,93][&dias=30][&ejecutar=1]
 * GET /setup/repartir-chats?estado=1
 *
 * Revisar cientos de sesiones toma más que los 5 minutos que Railway deja abierta una petición, así
 * que el trabajo corre en segundo plano: la llamada responde al tiro y ?estado=1 devuelve el último
 * resultado. Por defecto solo simula: qué chats de la coordinadora (BITRIX_DERIVAR_A) pasarían a qué
 * asesor y cuáles se quedarían con ella. Con ?ejecutar=1 los traspasa.
 */
export async function repartirChatsManual(req: Request, res: Response) {
  if (String(req.query.estado ?? '') === '1') {
    return res.json({ ok: true, enCurso, ultimo: (await getJson(CLAVE_RESULTADO)) ?? null });
  }
  const st = await getState();
  const auth = st.installAuth ?? st.auth;
  if (!auth) return res.status(400).json({ ok: false, error: 'Sin auth de Bitrix' });
  if (req.query.tomar) return res.json(await tomarChats(String(req.query.tomar), auth));
  // ?pasar=<chat>,<chat>&a=<usuario>: traspasa chats puntuales a una persona (p. ej. estudiantes a su
  // Advisor, que sale del tipo de programa y no del responsable del embudo 107).
  if (req.query.pasar && Number(req.query.a)) {
    const asesor = Number(req.query.a);
    const lista = String(req.query.pasar)
      .split(',')
      .map((x) => Number(x.replace(/\D/g, '')))
      .filter(Boolean)
      .slice(0, 50);
    const r = await aplicarReparto(
      auth,
      lista.map((chatId) => ({ chatId, sesion: 0, entidad: '-', asesor, porque: 'dueño de la negociación' as const })),
    );
    return res.json({ ok: true, ...r });
  }
  if (req.query.chats) {
    const op = Number(req.query.operador ?? config.derivarATodo) || 0;
    const r = await repartirChatsPuntuales(String(req.query.chats), op, String(req.query.ejecutar ?? '') === '1', auth);
    await setJson('reparto:chats:puntuales', { fin: new Date().toISOString(), ...r }, 7 * 24 * 3600).catch(() => {});
    return res.json(r);
  }
  const operador = Number(req.query.operador ?? config.derivarATodo) || 0;
  if (!operador) return res.status(400).json({ ok: false, error: 'Falta ?operador= (o BITRIX_DERIVAR_A)' });
  const lineas = String(req.query.lineas ?? '31,93')
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean);
  const dias = Math.min(Math.max(Number(req.query.dias ?? 30) || 30, 1), 120);
  const ejecutar = String(req.query.ejecutar ?? '') === '1';
  if (enCurso) return res.status(409).json({ ok: false, error: 'Ya hay un reparto en curso: consulta ?estado=1' });

  enCurso = true;
  const inicio = new Date().toISOString();
  void (async () => {
    try {
      const plan = await planDeReparto(auth, { operador, lineas, dias });
      const porAsesor = plan.mover.reduce<Record<number, number>>((a, c) => ((a[c.asesor] = (a[c.asesor] ?? 0) + 1), a), {});
      const negociacionesReasignadas = plan.mover.filter((c) => c.negociacion).length;
      log.info('reparto de chats: plan', { simulacion: !ejecutar, sesiones: plan.sesionesAbiertas, deLaPersona: plan.deLaPersona, mover: plan.mover.length, negociacionesReasignadas, quedan: plan.quedan.length, porAsesor });
      if (!ejecutar) {
        await setJson(CLAVE_RESULTADO, { simulacion: true, inicio, fin: new Date().toISOString(), ...plan, porAsesor, negociacionesReasignadas }, 7 * 24 * 3600);
        return;
      }
      const r = await aplicarReparto(auth, plan.mover);
      await setJson(
        CLAVE_RESULTADO,
        {
          simulacion: false,
          inicio,
          fin: new Date().toISOString(),
          operador,
          sesionesAbiertas: plan.sesionesAbiertas,
          deLaPersona: plan.deLaPersona,
          porAsesor,
          negociacionesReasignadas,
          movidos: r.movidos.length,
          fallos: r.fallos,
          quedan: plan.quedan,
          errores: plan.errores,
          // Para deshacer: cada chat movido, con a quién fue.
          reversa: r.movidos,
        },
        7 * 24 * 3600,
      );
    } catch (e) {
      log.warn('reparto de chats falló', { err: String(e) });
      await setJson(CLAVE_RESULTADO, { error: String(e), inicio, fin: new Date().toISOString() }, 7 * 24 * 3600).catch(() => {});
    } finally {
      enCurso = false;
    }
  })();
  return res.status(202).json({ ok: true, iniciado: inicio, simulacion: !ejecutar, consulta: '?estado=1' });
}
