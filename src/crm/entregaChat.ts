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
 * Con punto de entrada configurado (Carver), va a esa persona cuando ningún asesor vigente quedó a
 * cargo: chats sin negociación (solo lead o contacto), negociación cerrada, de otro embudo o sin
 * responsable del equipo. Antes iba a la cola y Bitrix se lo daba a cualquier operador de la línea,
 * aunque la negociación y la tarea quedaran con el punto de entrada. Con un asesor vigente a cargo
 * sigue yendo a la cola, como siempre.
 */
export function destinoDelChat(derivacion: Derivacion | false | undefined): number {
  if (!config.derivarATodo) return 0;
  if (derivacion && typeof derivacion === 'object' && !derivacion.alPuntoDeEntrada) return 0;
  return config.derivarATodo;
}

/**
 * El asesor que ya está a cargo de esta conversación en el CRM, o 0 si no hay uno que pueda atenderla.
 * Mira la negociación, y sin negociación el lead o el contacto, igual que getIdentidadAsesor.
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
    const r = await callCrm<any>(metodo[0], { id: metodo[1] }, auth);
    // Una negociación de otro embudo es de otra marca del portal: su responsable no atiende este chat.
    if (metodo[0] === 'crm.deal.get' && config.embudosPropios.length && !config.embudosPropios.includes(Number(r?.CATEGORY_ID ?? -1))) return 0;
    const asignado = Number(r?.ASSIGNED_BY_ID ?? 0);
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
