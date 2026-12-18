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

/** A quién se le entrega un chat que el bot no atiende, y por qué. `asesor` 0 = a la cola, con su `motivo`. */
export type Entrega = { asesor: number; negociacion: number | null; abierta: boolean | null; motivo: string | null };

type Negociacion = { id: number; asignado: number; abierta: boolean; creada: string; delChat: boolean };

/** ¿Rige la entrega al asesor anterior en esta línea? Solo en las de la marca (ENTREGA_LINEAS), y con la lista de asesores:
 *  sin ella no se sabe a quién se le puede volver. Si no se pudo leer la línea, no rige. */
export function entregaAlAsesorAnteriorActiva(linea: string | null | undefined): boolean {
  return (
    config.entregaAsesorAnterior &&
    !!linea &&
    config.entregaLineas.includes(linea) &&
    config.entregaAsesores.length > 0 &&
    config.embudosPropios.length > 0
  );
}

/**
 * La negociación de esta marca que decide a quién va el chat: la que trae el chat y, si no trae una, la abierta más nueva
 * de la persona (primero la que salió del lead) o, sin abiertas, la cerrada más nueva. Un chat vinculado a una negociación
 * de otra marca del portal se busca igual por el contacto.
 *
 * Aparte de negociacionPropia a propósito: esa la usan la retención de clic a WhatsApp y el reparto, que no deben ver
 * negociaciones cerradas del contacto.
 */
async function negociacionParaEntregar(entidades: CrmEntities, auth: Auth): Promise<Negociacion | null> {
  const leer = (d: any, delChat = false): Negociacion => ({
    id: Number(d.ID ?? d.id ?? entidades.deal),
    asignado: Number(d.ASSIGNED_BY_ID ?? 0),
    abierta: d.CLOSED !== 'Y',
    creada: String(d.DATE_CREATE ?? ''),
    delChat,
  });
  const buscar = async (filtro: Record<string, unknown>): Promise<Negociacion[]> => {
    const r = await callCrm<any[]>(
      'crm.deal.list',
      {
        filter: { ...filtro, CATEGORY_ID: config.embudosPropios },
        select: ['ID', 'ASSIGNED_BY_ID', 'CATEGORY_ID', 'CLOSED', 'DATE_CREATE'],
        order: { ID: 'DESC' },
      },
      auth,
    );
    return (Array.isArray(r) ? r : []).map((d) => leer(d));
  };

  let contacto = entidades.contact;
  if (entidades.deal) {
    const d = await callCrm<any>('crm.deal.get', { id: entidades.deal }, auth);
    if (config.embudosPropios.includes(Number(d?.CATEGORY_ID ?? -1))) return leer(d, true);
    contacto ||= Number(d?.CONTACT_ID ?? 0) || undefined;
  }
  const delLead = entidades.lead ? await buscar({ LEAD_ID: entidades.lead }) : [];
  const abierta = delLead.find((d) => d.abierta);
  if (abierta) return abierta;
  if (!contacto && entidades.lead) {
    contacto = Number((await callCrm<any>('crm.lead.get', { id: entidades.lead }, auth))?.CONTACT_ID ?? 0) || undefined;
  }
  const delContacto = contacto ? await buscar({ CONTACT_ID: contacto }) : [];
  return delContacto.find((d) => d.abierta) ?? [...delLead, ...delContacto].sort((a, b) => b.id - a.id)[0] ?? null;
}

/**
 * A quién se le entrega un chat que el bot no atiende. Solo decide: no reabre, no reasigna ni mueve la negociación, y no
 * crea tareas. Volver al asesor de una negociación cerrada es entregarle la conversación, no devolverle el caso.
 *
 * Nunca lanza: si Bitrix no responde, el chat va a la cola con el motivo `error_bitrix`.
 */
export async function asesorParaEntregar(entidades: CrmEntities, linea: string | null | undefined, auth: Auth): Promise<Entrega> {
  if (!entregaAlAsesorAnteriorActiva(linea)) {
    const asesor = await asesorDelChat(entidades, auth);
    return { asesor, negociacion: null, abierta: null, motivo: asesor ? null : 'sin_asesor' };
  }
  let neg: Negociacion | null = null;
  const cola = (motivo: string): Entrega => ({ asesor: 0, negociacion: neg?.id ?? null, abierta: neg?.abierta ?? null, motivo });
  const puedeRecibir = async (id: number): Promise<boolean> => {
    // El prospecto recién creado suele estar a nombre del propio bot: entregárselo dejaría el chat sin nadie.
    if (!id || id === config.botId || id === config.derivarATodo || config.entregaExcluidos.includes(id)) return false;
    const [u] = await getUsuarios([id], auth);
    return esAsesorValido(u);
  };
  try {
    neg = await negociacionParaEntregar(entidades, auth);
    if (!neg) {
      // Sin negociación de esta marca manda, como siempre, el responsable del lead o del contacto.
      const ficha = entidades.deal
        ? null
        : entidades.lead
          ? (['crm.lead.get', entidades.lead] as const)
          : entidades.contact
            ? (['crm.contact.get', entidades.contact] as const)
            : null;
      if (!ficha) return cola(entidades.deal ? 'sin_negociacion' : 'sin_ficha');
      const asignado = Number((await callCrm<any>(ficha[0], { id: ficha[1] }, auth))?.ASSIGNED_BY_ID ?? 0);
      return (await puedeRecibir(asignado)) ? { asesor: asignado, negociacion: null, abierta: null, motivo: null } : cola('sin_negociacion');
    }
    if (!neg.abierta && !neg.delChat) {
      if (!config.entregaAsesores.includes(neg.asignado)) return cola('responsable_no_valido');
      const dias = (Date.now() - Date.parse(neg.creada)) / 86_400_000;
      if (config.entregaMaxDias && !(dias <= config.entregaMaxDias)) return cola('negociacion_antigua');
    }
    if (!(await puedeRecibir(neg.asignado))) return cola('responsable_no_valido');
    return { asesor: neg.asignado, negociacion: neg.id, abierta: neg.abierta, motivo: null };
  } catch (e) {
    log.warn('asesorParaEntregar: no se pudo leer el CRM; el chat va a la cola', { err: String(e), entidades });
    return cola('error_bitrix');
  }
}

/** Lo que queda en la auditoría de una entrega. Con asesor y destino `cola`, Bitrix no aceptó el traspaso a la persona. */
export function detalleDeEntrega(e: Entrega | null, destino: 'persona' | 'cola' | null): Record<string, unknown> {
  if (!e) return {};
  const motivoCola = destino === 'cola' ? (e.motivo ?? 'traspaso_rechazado') : null;
  return { asesor: e.asesor || null, negociacion: e.negociacion, negociacionAbierta: e.abierta, motivoCola };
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
