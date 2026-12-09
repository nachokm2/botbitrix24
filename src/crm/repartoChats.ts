import type { Request, Response } from 'express';
import { callBitrix, callCrm } from '../bitrix/client';
import { config } from '../config';
import { log } from '../log';
import { audit } from '../obs/audit';
import { getState, type Auth } from '../store';
import { getJson, setJson } from '../store/kv';
import type { CrmEntities } from './entities';
import { asesorDelChat } from './entregaChat';

/**
 * Reparto de los chats que tiene una persona (la coordinadora) entre los asesores dueños de cada
 * negociación.
 *
 * El 09-12-2026 cerca de las 11:00 sacaron a los asesores de la cola de la línea 31, y Bitrix le pasó
 * todas sus conversaciones abiertas a la única que quedó: la coordinadora. Esto se las devuelve a
 * quien tiene la negociación en Carver. Las que no tienen un asesor vigente (sin negociación, de otra
 * marca, con un responsable inactivo o que es la propia coordinadora) se quedan con ella.
 */

export type ChatARepartir = { chatId: number; sesion: number; entidad: string; asesor: number };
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

/** Quién tiene la conversación: el que la atiende, o a quien se la asignaron aunque no la haya abierto. */
async function quienLaTiene(chatId: number, owner: number, auth: Auth): Promise<number> {
  if (owner) return owner;
  const r = await callBitrix<any>('im.dialog.messages.get', { DIALOG_ID: `chat${chatId}`, LIMIT: 30 }, auth).catch(() =>
    callCrm<any>('im.dialog.messages.get', { DIALOG_ID: `chat${chatId}`, LIMIT: 30 }, auth),
  );
  return ultimaAsignacion(Array.isArray(r?.messages) ? r.messages : []) ?? 0;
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
      if (!d.owner && (await conReintentos(() => quienLaTiene(d.chatId, 0, auth))) !== opts.operador) continue;
      plan.deLaPersona++;
      const tipo = TIPO_ENTIDAD[String(a?.OWNER_TYPE_ID)];
      const entidad = tipo ? `${tipo}#${a.OWNER_ID}` : 'sin ficha';
      const asesor = tipo ? await asesorDelChat({ [tipo]: Number(a.OWNER_ID) } as CrmEntities, auth) : 0;
      if (asesor && asesor !== opts.operador) plan.mover.push({ chatId: d.chatId, sesion, entidad, asesor });
      else plan.quedan.push({ chatId: d.chatId, sesion, entidad, motivo: tipo ? 'sin asesor vigente en la negociación' : 'sin ficha en el CRM' });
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
    try {
      await callCrm('imopenlines.operator.transfer', { CHAT_ID: c.chatId, TRANSFER_ID: c.asesor }, auth);
    } catch (e) {
      error = String(e);
      try {
        await callBitrix('imopenlines.operator.transfer', { CHAT_ID: c.chatId, TRANSFER_ID: c.asesor }, auth);
        error = '';
      } catch (e2) {
        error = `${error} | app: ${String(e2)}`;
      }
    }
    await esperar(PAUSA_MS);
    if (!error) {
      const d = await dialogoDeSesion(c.sesion, auth).catch(() => null);
      const quien = d ? await quienLaTiene(c.chatId, d.owner, auth).catch(() => -1) : -1;
      if (quien !== c.asesor) error = `Bitrix aceptó el traspaso pero el chat quedó con ${quien === -1 ? 'quién sabe' : quien || 'la cola'}`;
    }
    if (error) fallos.push({ ...c, error: error.slice(0, 300) });
    else movidos.push(c);
  }
  await audit({ type: 'reparto_chats', detail: { movidos: movidos.length, fallos: fallos.length } }).catch(() => {});
  log.info('reparto de chats', { movidos: movidos.length, fallos: fallos.length });
  return { movidos, fallos };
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
      log.info('reparto de chats: plan', { simulacion: !ejecutar, sesiones: plan.sesionesAbiertas, deLaPersona: plan.deLaPersona, mover: plan.mover.length, quedan: plan.quedan.length, porAsesor });
      if (!ejecutar) {
        await setJson(CLAVE_RESULTADO, { simulacion: true, inicio, fin: new Date().toISOString(), ...plan, porAsesor }, 7 * 24 * 3600);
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
