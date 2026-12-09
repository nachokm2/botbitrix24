import { callBitrix, callCrm } from '../bitrix/client';
import { config } from '../config';
import { log } from '../log';
import type { Auth } from '../store';
import type { Derivacion } from './asignacionAsesores';
import type { CrmEntities } from './entities';
import { getUsuarios } from './directory';
import { esAsesorValido } from './equipo';

/**
 * A quién se le entrega el CHAT al derivar (0 = a la cola de la línea).
 *
 * Con un asesor vigente a cargo de la negociación, a ese asesor. Antes iba a la cola, pero desde el
 * 09-12-2026 la cola de la línea 31 es solo la coordinadora, y cada chat derivado le llegaba a ella
 * en vez de al dueño de la negociación.
 *
 * Con punto de entrada configurado (Carver), va a esa persona cuando ningún asesor vigente quedó a
 * cargo: chats sin negociación (solo lead o contacto), negociación cerrada, de otro embudo o sin
 * responsable del equipo.
 */
export function destinoDelChat(derivacion: Derivacion | false | undefined): number {
  if (!config.derivarATodo) return 0;
  if (derivacion && typeof derivacion === 'object' && !derivacion.alPuntoDeEntrada) return derivacion.asesor || 0;
  return config.derivarATodo;
}

/**
 * La negociación de esta marca que le corresponde al chat cuando Bitrix lo dejó vinculado solo al
 * lead o al contacto. Un chat nuevo de WhatsApp queda pegado al LEAD aunque un robot lo convierta en
 * negociación en el mismo segundo (y la asigne a un asesor), así que leer el responsable del lead
 * daba el del bot, y el chat se iba a la cola. null si no hay una.
 */
async function negociacionPropia(entidades: CrmEntities, auth: Auth): Promise<{ ASSIGNED_BY_ID?: string } | null> {
  if (!config.embudosPropios.length) return null;
  const select = ['ID', 'ASSIGNED_BY_ID', 'CATEGORY_ID', 'CLOSED'];
  const order = { ID: 'DESC' };
  if (entidades.lead) {
    const r = await callCrm<any[]>('crm.deal.list', { filter: { LEAD_ID: entidades.lead, CATEGORY_ID: config.embudosPropios }, select, order }, auth);
    if (Array.isArray(r) && r.length) return r[0];
  }
  if (entidades.contact) {
    const r = await callCrm<any[]>(
      'crm.deal.list',
      { filter: { CONTACT_ID: entidades.contact, CATEGORY_ID: config.embudosPropios, CLOSED: 'N' }, select, order },
      auth,
    );
    if (Array.isArray(r) && r.length) return r[0];
  }
  return null;
}

/**
 * La negociación de esta marca que le corresponde al chat: la del chat si es de un embudo propio, o la
 * que salió del lead, o la abierta del contacto. null si no hay una.
 */
export async function negociacionDelChat(
  entidades: CrmEntities,
  auth: Auth,
): Promise<{ id: number; asignado: number; abierta: boolean } | null> {
  if (entidades.deal) {
    const d = await callCrm<any>('crm.deal.get', { id: entidades.deal }, auth);
    if (config.embudosPropios.length && !config.embudosPropios.includes(Number(d?.CATEGORY_ID ?? -1))) return null;
    return { id: Number(entidades.deal), asignado: Number(d?.ASSIGNED_BY_ID ?? 0), abierta: d?.CLOSED !== 'Y' };
  }
  const d: any = await negociacionPropia(entidades, auth);
  return d?.ID ? { id: Number(d.ID), asignado: Number(d.ASSIGNED_BY_ID ?? 0), abierta: d.CLOSED !== 'Y' } : null;
}

/**
 * El asesor que ya está a cargo de esta conversación en el CRM, o 0 si no hay uno que pueda atenderla.
 * Mira la negociación (la del chat o, si el chat quedó con el lead o el contacto, la que salió de
 * ellos) y sin negociación el lead o el contacto, igual que getIdentidadAsesor.
 *
 * El punto de entrada (BITRIX_DERIVAR_A) no cuenta: es quien reparte, no quien atiende. Si Bitrix no
 * responde devuelve 0, y el chat va a la cola: nunca se queda sin entregar por esta consulta.
 */
export async function asesorDelChat(entidades: CrmEntities, auth: Auth): Promise<number> {
  const metodo = entidades.deal
    ? (['crm.deal.get', entidades.deal] as const)
    : entidades.lead
      ? (['crm.lead.get', entidades.lead] as const)
      : entidades.contact
        ? (['crm.contact.get', entidades.contact] as const)
        : null;
  if (!metodo) return 0;
  try {
    let asignado: number;
    if (metodo[0] === 'crm.deal.get') {
      const r = await callCrm<any>(metodo[0], { id: metodo[1] }, auth);
      // Una negociación de otro embudo es de otra marca del portal: su responsable no atiende este chat.
      if (config.embudosPropios.length && !config.embudosPropios.includes(Number(r?.CATEGORY_ID ?? -1))) return 0;
      asignado = Number(r?.ASSIGNED_BY_ID ?? 0);
    } else {
      const deal = await negociacionPropia(entidades, auth);
      asignado = Number((deal ?? (await callCrm<any>(metodo[0], { id: metodo[1] }, auth)))?.ASSIGNED_BY_ID ?? 0);
    }
    if (!asignado || asignado === config.derivarATodo) return 0;
    const [u] = await getUsuarios([asignado], auth);
    return esAsesorValido(u) ? asignado : 0;
  } catch (e) {
    log.warn('asesorDelChat: no se pudo leer el responsable; el chat va a la cola', { err: String(e), entidad: `${metodo[0]}#${metodo[1]}` });
    return 0;
  }
}

/**
 * Entrega la sesión de Open Lines: a la persona si hay destino, y si no a la cola. Si Bitrix no acepta
 * el traspaso a la persona (por ejemplo, porque no es operadora de esa línea), va a la cola: el bot ya
 * dejó de responder y quedarse con el chat lo dejaría sin nadie que lo lea.
 *
 * Los errores de la cola se propagan como antes: "Operator is not a bot" quiere decir que la sesión ya
 * la tiene una persona, y cada llamador decide qué hacer con eso.
 */
export async function entregarSesion(chatId: string | number, destino: number, auth: Auth): Promise<'persona' | 'cola'> {
  if (destino) {
    try {
      await callBitrix('imopenlines.bot.session.transfer', { CHAT_ID: chatId, USER_ID: destino, LEAVE: 'N' }, auth);
      return 'persona';
    } catch (e) {
      log.warn('entregarSesion: Bitrix no aceptó el traspaso a la persona; va a la cola', { err: String(e), chatId, destino });
    }
  }
  await callBitrix('imopenlines.bot.session.operator', { CHAT_ID: chatId }, auth);
  return 'cola';
}
