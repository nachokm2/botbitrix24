import { callCrm } from '../bitrix/client';
import { config } from '../config';
import { log } from '../log';
import type { Auth } from '../store';
import { getRedisClient, kvDel, kvGet, once } from '../store/kv';

/**
 * Reparto por turno de los chats que no tienen a qué asesor volver (ENTREGA_POR_TURNO, pedido del usuario del 18-12-2026):
 * la persona no tiene negociación en Carver, o la tiene a nombre de alguien que ya no está activo. Entre el 15 y el
 * 17-12-2026 fueron 15 de los 31 chats que recibió la coordinadora.
 *
 * Por turno y no al azar, para que la carga quede pareja. Acá viven solo el turno y las dos escrituras en el CRM; quién
 * recibe cada chat lo decide crm/entregaChat.ts.
 */

const TURNO_KEY = 'entrega:turno';
let turnoEnMemoria = 0;

/** Una simulación no gasta turnos: cuenta aparte los que va repartiendo, para mostrar a quién le tocaría cada chat. */
export type Simulacion = { turnos: number };

/** El próximo asesor de ENTREGA_ASESORES que pueda recibir un chat, o 0 si ninguno puede. */
export async function siguienteAsesor(puedeRecibir: (id: number) => Promise<boolean>, simulacion: Simulacion | null): Promise<number> {
  const lista = config.entregaAsesores;
  if (!lista.length) return 0;
  const redis = getRedisClient();
  let turno: number;
  if (simulacion) turno = (redis ? Number((await kvGet(TURNO_KEY)) ?? 0) || 0 : turnoEnMemoria) + ++simulacion.turnos;
  else if (redis) turno = await redis.incr(TURNO_KEY).catch(() => ++turnoEnMemoria);
  else turno = ++turnoEnMemoria;
  for (let i = 0; i < lista.length; i++) {
    const id = lista[(turno - 1 + i) % lista.length];
    if (await puedeRecibir(id)) return id;
  }
  return 0;
}

const comentar = (dealId: number, COMMENT: string, auth: Auth) =>
  callCrm('crm.timeline.comment.add', { fields: { ENTITY_ID: dealId, ENTITY_TYPE: 'deal', COMMENT } }, auth).catch((e) =>
    log.warn('reparto por turno: no se pudo dejar la nota', { err: String(e), dealId }),
  );

/**
 * Crea la negociación de Carver de una persona que no tiene ninguna, a nombre del asesor que recibió el chat. Igual a las que
 * crea Bitrix con un WhatsApp nuevo. La negociación que tenga en otro embudo no se toca: solo se menciona en una nota.
 * Devuelve el id, o null si no se creó (ya tenía una, se está creando, o Bitrix falló).
 */
export async function crearNegociacionPorTurno(
  p: { contacto: number; asesor: number; otra: number | null; origen: string | null },
  auth: Auth,
): Promise<number | null> {
  const clave = `entrega:nueva:${p.contacto}`;
  if (!(await once(clave, 7 * 86_400))) return null;
  try {
    // Justo antes de crear se vuelve a mirar: un robot o una persona pudo crearla mientras se entregaba el chat.
    const ya = await callCrm<any[]>('crm.deal.list', { filter: { CONTACT_ID: p.contacto, CATEGORY_ID: config.embudosPropios }, select: ['ID'] }, auth);
    if (Array.isArray(ya) && ya.length) return null;
    const c = await callCrm<any>('crm.contact.get', { id: p.contacto }, auth);
    const nombre = [c?.NAME, c?.LAST_NAME].map((x) => String(x ?? '').trim()).filter(Boolean).join(' ') || 'WhatsApp';
    const fields: Record<string, unknown> = {
      TITLE: `${nombre} - Carver University WSP`,
      CATEGORY_ID: config.entregaEmbudoNueva,
      STAGE_ID: config.entregaEtapaNueva,
      CONTACT_ID: p.contacto,
      ASSIGNED_BY_ID: p.asesor,
      ...(p.origen ? { SOURCE_ID: p.origen } : {}),
    };
    const id = Number(await callCrm<string | number>('crm.deal.add', { fields }, auth)) || 0;
    if (!id) throw new Error('crm.deal.add no devolvió el id');
    await comentar(
      id,
      'Escribió al WhatsApp de Carver y no tenía negociación en Carver. El asistente creó esta y la asignó por turno.' +
        (p.otra ? ` También tiene la negociación #${p.otra} en otro embudo, que no se modificó.` : ''),
      auth,
    );
    return id;
  } catch (e) {
    await kvDel(clave); // no quedó creada: el próximo intento puede crearla
    log.warn('reparto por turno: no se pudo crear la negociación', { err: String(e), contacto: p.contacto });
    return null;
  }
}

/** Pasa una negociación ABIERTA de alguien que ya no está activo al asesor que recibió el chat. Una cerrada no se toca. */
export async function reasignarDeInactivo(p: { dealId: number; anterior: number; asesor: number }, auth: Auth): Promise<boolean> {
  try {
    const d = await callCrm<any>('crm.deal.get', { id: p.dealId }, auth);
    if (d?.CLOSED === 'Y' || Number(d?.ASSIGNED_BY_ID ?? 0) !== p.anterior) return false; // alguien la movió mientras tanto
    await callCrm('crm.deal.update', { id: p.dealId, fields: { ASSIGNED_BY_ID: p.asesor } }, auth);
    await comentar(p.dealId, `La persona volvió a escribir por WhatsApp y el responsable (usuario ${p.anterior}) ya no está activo. El asistente la asignó por turno al usuario ${p.asesor}.`, auth);
    return true;
  } catch (e) {
    log.warn('reparto por turno: no se pudo reasignar la negociación', { err: String(e), dealId: p.dealId });
    return false;
  }
}
