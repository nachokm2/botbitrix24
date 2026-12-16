import { callCrm } from '../bitrix/client';
import { config } from '../config';
import { log } from '../log';
import { audit } from '../obs/audit';
import type { Auth } from '../store';
import { getJson, setJson } from '../store/kv';
import { getUsuarios } from '../crm/directory';
import { esAsesorValido } from '../crm/equipo';
import { esAsesorSinBot } from '../crm/asesorSinBot';
import { entregarSesion, negociacionDelChat } from '../crm/entregaChat';
import { esDuenoDeRetencion, marcarAsesorPrevisto, olvidarAsesorPrevisto, responsableDeRetencion } from '../crm/asesorPrevisto';
import type { CrmEntities } from '../crm/entities';
import { llegadaDeLaSesion, retencionCtwaActiva } from './botPorAnuncio';

/**
 * Clic a WhatsApp: el chat no pasa a un asesor hasta que la persona lleva CTWA_INTERACCIONES_ANTES_DE_ASESOR
 * interacciones (pedido del usuario del 16-12-2026: «Los leads de Click to WhatsApp no se asignan a un asesor hasta
 * que haya tres interacciones del usuario, sin contar el mensaje de bienvenida»).
 *
 * Cómo funciona:
 *  - Un chat es de clic a WhatsApp si Meta avisó de un anuncio para esa persona (core/botPorAnuncio.ts).
 *  - Bitrix, al convertir el lead en negociación, le pone un asesor en el mismo segundo. Al primer mensaje, el bot lo
 *    anota como asesor previsto y deja la negociación a nombre del responsable de espera (CTWA_RESPONSABLE_RETENIDA; sin ella, el
 *    punto de entrada BITRIX_DERIVAR_A) y en la etapa de espera (CTWA_ETAPA_RETENIDA). El chat lo
 *    atiende el bot, y habla con el nombre del asesor previsto para que la persona vea siempre el mismo (crm/directory.ts).
 *  - El mensaje con que la persona abre el chat (el prellenado del anuncio) no cuenta: son las interacciones que
 *    siguen. A la última, la negociación vuelve al asesor previsto y el chat se le entrega, como si fuera una
 *    derivación.
 *
 * Solo se retiene una negociación recién nacida del chat, abierta, con un asesor vigente y que atienda con el bot. Si
 * no, el chat sigue el camino de siempre (al dueño de la negociación, o al bot en los anuncios de ANUNCIOS_CON_BOT).
 *
 * Si una persona toma el chat antes (la coordinadora, porque el bot derivó o porque la persona lo pidió), la
 * negociación pasa al punto de entrada (derivarAResponsableFijo: un robot no es un asesor) y la reparte ella: el bot ya no
 * recibe mensajes de ese chat.
 */

export type EstadoRetencion = {
  aplica: boolean;
  /** Por qué no se retiene (solo si aplica es false). */
  motivo?: string;
  dealId?: number;
  /** El asesor que Bitrix le puso a la negociación: quien la recibe a la última interacción. */
  asesor?: number;
  /** Mensajes de la persona que el bot respondió, contando el que abre el chat. */
  turnos: number;
  liberada?: boolean;
  desde: number;
};

const KEY = (dialogId: string, sesion: string | null) => `ctwa:ret:${dialogId}:${sesion ?? '-'}`;
const TTL_SEC = 3 * 86_400;

export async function estadoDeRetencion(dialogId: string, sesion: string | null): Promise<EstadoRetencion | null> {
  return getJson<EstadoRetencion>(KEY(dialogId, sesion)).catch(() => null);
}

async function guardar(dialogId: string, sesion: string | null, e: EstadoRetencion): Promise<EstadoRetencion> {
  await setJson(KEY(dialogId, sesion), e, TTL_SEC).catch(() => undefined);
  return e;
}

/** Cuántas interacciones lleva la persona: los mensajes que siguen al que abre el chat. */
export function interaccionesDe(e: Pick<EstadoRetencion, 'turnos'>): number {
  return Math.max(e.turnos - 1, 0);
}

/**
 * ¿El bot sigue a cargo de este chat por la retención? Para el barrido de chats (ai/retomarChat.ts): un chat de clic a
 * WhatsApp ya entregado al asesor sigue siendo de los que se vigilan.
 */
export async function atendidoPorRetencion(dialogId: string, sesion: string | null): Promise<boolean> {
  if (!retencionCtwaActiva()) return false;
  return !!(await estadoDeRetencion(dialogId, sesion))?.aplica;
}

/**
 * Decide, una vez por sesión, si este chat se retiene, y si se retiene, deja la negociación a nombre del punto de
 * entrada. Devuelve null mientras no se pueda decidir (sin saber quién escribe o sin negociación todavía: el mensaje
 * siguiente vuelve a intentar) y el estado de la sesión cuando sí.
 */
export async function iniciarRetencion(p: {
  dialogId: string;
  sesion: string | null;
  chatId: unknown;
  entidades: CrmEntities | null | undefined;
  auth: Auth;
}): Promise<EstadoRetencion | null> {
  if (!retencionCtwaActiva()) return null;
  const { dialogId, sesion, auth } = p;
  const previo = await estadoDeRetencion(dialogId, sesion);
  if (previo) return previo;

  const base = { turnos: 0, desde: Date.now() };
  const llegada = await llegadaDeLaSesion({ dialogId, sesion, chatId: p.chatId, auth });
  if (llegada === 'sin_remitente') return null;
  if (!llegada) return guardar(dialogId, sesion, { ...base, aplica: false, motivo: 'sin_anuncio' });

  const neg = p.entidades ? await negociacionDelChat(p.entidades, auth).catch(() => null) : null;
  if (!neg) return null; // el robot de Bitrix todavía no la crea, o es de otro embudo

  let d: any;
  try {
    d = await callCrm<any>('crm.deal.get', { id: neg.id }, auth);
  } catch (e) {
    log.warn('retención clic a WhatsApp: no se pudo leer la negociación', { err: String(e), dealId: neg.id });
    return null;
  }
  const actual = Number(d?.ASSIGNED_BY_ID ?? 0);
  const creada = Date.parse(String(d?.DATE_CREATE ?? ''));
  let motivo: string | undefined;
  if (d?.CLOSED === 'Y') motivo = 'negociacion_cerrada';
  else if (!Number.isFinite(creada) || Date.now() - creada > config.ctwaNegociacionNuevaMin * 60_000) motivo = 'negociacion_antigua';
  else if (!actual || esDuenoDeRetencion(actual)) motivo = 'sin_asesor';
  else if (esAsesorSinBot(actual)) motivo = 'asesor_sin_bot';
  else {
    const [u] = await getUsuarios([actual], auth);
    if (!esAsesorValido(u)) motivo = 'asesor_no_valido';
  }
  if (motivo) {
    void audit({ type: 'ctwa_no_retenida', dialogId, crmEntity: `deal#${neg.id}`, detail: { motivo, asesor: actual || null } });
    return guardar(dialogId, sesion, { ...base, aplica: false, motivo, dealId: neg.id });
  }

  // El asesor previsto se anota ANTES de mover la negociación: el bot nunca debe verla a nombre del responsable de espera sin saberlo.
  await marcarAsesorPrevisto(neg.id, actual);
  let etapaAnterior = '';
  try {
    // Sin evento en el flujo de actividad: dejar la negociación a nombre del responsable de espera no es una novedad para nadie.
    // Y en la etapa de espera (CTWA_ETAPA_RETENIDA), en la misma llamada: «Info Urgente», donde la deja el robot de Bitrix, es para el asesor.
    const etapa = config.ctwaEtapaRetenida && String(d?.STAGE_ID ?? '') !== config.ctwaEtapaRetenida ? config.ctwaEtapaRetenida : '';
    etapaAnterior = etapa ? String(d?.STAGE_ID ?? '') : '';
    await callCrm(
      'crm.deal.update',
      { id: neg.id, fields: { ASSIGNED_BY_ID: responsableDeRetencion(), ...(etapa ? { STAGE_ID: etapa } : {}) }, params: { REGISTER_SONET_EVENT: 'N' } },
      auth,
    );
  } catch (e) {
    await olvidarAsesorPrevisto(neg.id);
    log.warn('retención clic a WhatsApp: no se pudo dejar la negociación a nombre del responsable de espera; el chat sigue su camino', { err: String(e), dealId: neg.id });
    return guardar(dialogId, sesion, { ...base, aplica: false, motivo: 'no_se_pudo_retener', dealId: neg.id });
  }
  await callCrm(
    'crm.timeline.comment.add',
    {
      fields: {
        ENTITY_ID: neg.id,
        ENTITY_TYPE: 'deal',
        COMMENT:
          `⏳ Clic a WhatsApp: el asistente retiene esta negociación a nombre del responsable de espera (usuario ${responsableDeRetencion()}) ` +
          `hasta que la persona lleve ${config.ctwaInteracciones} interacciones. Asesor que la recibirá: usuario ${actual}, el que le asignó Bitrix.` +
          (etapaAnterior ? ` La dejó en la etapa ${config.ctwaEtapaRetenida} (estaba en ${etapaAnterior}).` : ''),
      },
    },
    auth,
  ).catch((e) => log.warn('retención clic a WhatsApp: no se pudo dejar la nota', { err: String(e), dealId: neg.id }));
  void audit({ type: 'ctwa_retenida', dialogId, crmEntity: `deal#${neg.id}`, detail: { asesor: actual, interacciones: config.ctwaInteracciones, etapaAnterior: etapaAnterior || null } });
  log.info('retención clic a WhatsApp: negociación retenida', { dialogId, dealId: neg.id, asesor: actual });
  return guardar(dialogId, sesion, { ...base, aplica: true, dealId: neg.id, asesor: actual });
}

/**
 * Cuenta un mensaje de la persona que el bot va a responder. Devuelve null si el chat no se retiene o ya se liberó.
 * `completa` es true cuando ya lleva las interacciones pedidas: ese es el turno en que el chat pasa al asesor.
 */
export async function registrarInteraccion(
  dialogId: string,
  sesion: string | null,
): Promise<{ estado: EstadoRetencion; interacciones: number; completa: boolean } | null> {
  const e = await estadoDeRetencion(dialogId, sesion);
  if (!e?.aplica || e.liberada) return null;
  e.turnos += 1;
  await guardar(dialogId, sesion, e);
  const interacciones = interaccionesDe(e);
  return { estado: e, interacciones, completa: interacciones >= config.ctwaInteracciones };
}

export type Liberacion = { asesor: number; reasignada: boolean; via: 'persona' | 'cola' | null };

/**
 * Pasa el chat al asesor: la negociación vuelve al asesor previsto y el chat se le entrega. Si alguien ya le cambió el
 * dueño a la negociación (la coordinadora, otro asesor), se respeta ese dueño: el bot no deshace el trabajo de una
 * persona. Si la negociación no se puede mover, devuelve null y el bot sigue atendiendo: el turno siguiente lo reintenta.
 *
 * `entregarChat` en false cuando el chat ya se entregó a una persona en este turno (el bot derivó), para no entregarlo dos veces.
 */
export async function liberarRetencion(p: {
  dialogId: string;
  sesion: string | null;
  chatId: unknown;
  auth: Auth;
  entregarChat: boolean;
}): Promise<Liberacion | null> {
  const { dialogId, sesion, auth } = p;
  const e = await estadoDeRetencion(dialogId, sesion);
  if (!e?.aplica || e.liberada || !e.dealId || !e.asesor) return null;

  let asesor = e.asesor;
  let reasignada = false;
  try {
    const d: any = await callCrm('crm.deal.get', { id: e.dealId }, auth);
    const dueno = Number(d?.ASSIGNED_BY_ID ?? 0);
    if (esDuenoDeRetencion(dueno) && d?.CLOSED !== 'Y') {
      const [u] = await getUsuarios([asesor], auth);
      if (esAsesorValido(u)) {
        await callCrm('crm.deal.update', { id: e.dealId, fields: { ASSIGNED_BY_ID: asesor } }, auth);
        reasignada = true;
        await callCrm(
          'crm.timeline.comment.add',
          {
            fields: {
              ENTITY_ID: e.dealId,
              ENTITY_TYPE: 'deal',
              COMMENT: `✅ Clic a WhatsApp: la persona completó ${config.ctwaInteracciones} interacciones. El asistente asignó esta negociación al usuario ${asesor}, que era el previsto, y le entregó el chat.`,
            },
          },
          auth,
        ).catch((err) => log.warn('retención clic a WhatsApp: no se pudo dejar la nota de liberación', { err: String(err), dealId: e.dealId }));
      } else {
        asesor = 0; // el asesor previsto ya no puede atender: queda donde está, y la coordinadora la reparte
      }
    } else {
      // Alguien la movió mientras el bot atendía: se respeta.
      const [u] = dueno && !esDuenoDeRetencion(dueno) ? await getUsuarios([dueno], auth) : [];
      asesor = esAsesorValido(u) ? dueno : 0;
    }
  } catch (err) {
    log.warn('retención clic a WhatsApp: no se pudo asignar la negociación; el bot sigue atendiendo', { err: String(err), dealId: e.dealId });
    return null;
  }

  e.liberada = true;
  await guardar(dialogId, sesion, e);
  await olvidarAsesorPrevisto(e.dealId);

  let via: Liberacion['via'] = null;
  if (p.entregarChat && p.chatId) {
    try {
      via = await entregarSesion(p.chatId as string, asesor, auth);
    } catch (err) {
      // "Operator is not a bot": la sesión ya la tiene una persona.
      log.warn('retención clic a WhatsApp: no se pudo entregar el chat', { err: String(err), dialogId, chatId: p.chatId });
    }
  }
  void audit({
    type: 'ctwa_liberada',
    dialogId,
    crmEntity: `deal#${e.dealId}`,
    detail: { asesor: asesor || null, previsto: e.asesor, reasignada, via, interacciones: interaccionesDe(e) },
  });
  log.info('retención clic a WhatsApp: liberada', { dialogId, dealId: e.dealId, asesor, reasignada, via });
  return { asesor, reasignada, via };
}
