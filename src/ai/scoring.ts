import { anthropic, CLASSIFIER } from './client';
import { getHistory } from './memory';
import { getSession, saveSession } from '../session';
import {
  guardarEvaluacionCrm,
  moverEtapaDeal,
  getTelefonoCliente,
  obtenerContextoLlamada,
  capturaDeDatosEnCurso,
  datosDeContactoCompletos,
  type LeadEval,
} from '../crm/crmWrite';
import { getDealInfo } from '../crm/directory';
import { primaryEntity, type CrmEntities } from '../crm/entities';
import { iniciarLlamadaSaliente } from '../voice/outbound';
import { generarBriefing } from './briefing';
import { marcarUrgente } from '../crm/urgencia';
import { vigilarDerivacion } from '../crm/vigilanciaDerivaciones';
import { callBitrix } from '../bitrix/client';
import { marca } from '../marca';
import { once } from '../store/kv';
import { marcarTraspaso } from '../session';
import { derivarAResponsableFijo, type Derivacion } from '../crm/asignacionAsesores';
import { conNegociacionParaFicha, destinoDelChat, entregarSesion } from '../crm/entregaChat';
import { motivoParaRetener, fichaDeMatriculaEnCurso } from '../core/retenerChat';
import { config } from '../config';
import { inc, recordTokens } from '../obs/metrics';
import { audit } from '../obs/audit';
import { log } from '../log';
import { revisarMovimientoPorScore } from '../crm/etapas';
import type { Auth } from '../store';

export type ScoringCtx = {
  dialogId: string;
  chatId?: string | number;
  botId: number;
  crmEntities: CrmEntities;
  auth: Auth;
  /** Sesión de Open Lines del turno, para recordar el traspaso mientras dure (ver session.ts). */
  sesionOpenLines?: string | null;
};

// La organización sale de la marca: el evaluador de Carver se presentaba como de la Universidad
// Autónoma de Chile (en Postgrados el texto queda igual).
const ORGANIZACION_SCORING =
  marca.key === 'postgrados' ? 'programas de postgrado de la Universidad Autónoma de Chile' : `programas de ${marca.organizacion}`;
// El resumen va a un campo de la negociación (BITRIX_UF_RESUMEN) que el asesor ve en la tarjeta del
// embudo: sin ese campo no se pide, y el evaluador queda igual que antes.
const CAMPO_RESUMEN = config.ufResumen ? `, "resumen": "<2 o 3 frases>"` : '';
const REGLA_RESUMEN = config.ufResumen
  ? `
El "resumen" es para el asesor que retoma el caso, en no más de 300 caracteres: qué programa le interesa, qué preguntó o
le preocupa (precio, plazos, validez del título…), qué se le entregó (valor, brochure, enlace de pago) y en qué quedó o
cuál es el próximo paso. Sin saludos, sin teléfonos ni correos, y solo con lo que está en la conversación.`
  : '';
const SCORING_SYSTEM = `Eres un evaluador de leads comerciales para ${ORGANIZACION_SCORING}.
Analiza la conversación y devuelve SOLO un JSON (sin texto adicional, sin markdown) con esta forma exacta:
{"score": <entero 0-100>, "intencion": "alta|media|baja", "sentimiento": "positivo|neutral|negativo", "justificacion": "<1 frase>"${CAMPO_RESUMEN}}
El "score" estima la calidad/probabilidad de matrícula del lead. Considera: claridad del interés en un programa concreto,
datos de contacto entregados (nombre, email), urgencia/decisión y tono. Sé estricto: sin interés claro, score bajo.
Si el cliente expresa la DECISIÓN concreta de matricularse (no solo consultar o comparar), en cualquier frase — ej.
"quiero matricularme", "cómo me matriculo", "quiero inscribirme ya", "ya me decidí, cómo postulo", "quiero asegurar mi
cupo", "tengo la posibilidad de generar la matrícula" — es SIEMPRE intención alta y score >= 80, aunque falten datos
de contacto.${REGLA_RESUMEN}`;

function transcript(messages: any[]): string {
  return messages
    .map((m) => {
      const c = m.content;
      const text =
        typeof c === 'string'
          ? c
          : Array.isArray(c)
            ? c.filter((b: any) => b.type === 'text').map((b: any) => b.text).join(' ')
            : '';
      return text.trim() ? `${m.role}: ${text.trim()}` : '';
    })
    .filter(Boolean)
    .join('\n');
}

/** Clasifica la conversación con Haiku → score + intención + sentimiento. */
export async function evaluarLead(messages: any[]): Promise<LeadEval | null> {
  const t = transcript(messages);
  if (t.length < 5) return null;
  try {
    const resp = await anthropic.messages.create({
      model: CLASSIFIER,
      max_tokens: config.ufResumen ? 450 : 200,
      system: SCORING_SYSTEM,
      messages: [{ role: 'user', content: `Conversación:\n${t}\n\nDevuelve el JSON.` }],
    });
    recordTokens((resp as any).usage);
    const raw = (resp.content as any[]).filter((b) => b.type === 'text').map((b) => b.text).join('');
    const json = JSON.parse(raw.slice(raw.indexOf('{'), raw.lastIndexOf('}') + 1));
    return {
      score: Math.max(0, Math.min(100, Math.round(Number(json.score) || 0))),
      intencion: String(json.intencion || 'media'),
      sentimiento: String(json.sentimiento || 'neutral'),
      justificacion: String(json.justificacion || ''),
      ...(config.ufResumen && json.resumen ? { resumen: String(json.resumen).trim().slice(0, 500) } : {}),
    };
  } catch (e) {
    log.warn('evaluarLead falló', { err: String(e) });
    return null;
  }
}

/**
 * Decide a qué etapa mover el deal según el score (o '' si no corresponde mover ninguna).
 * Score >=70 con datos de contacto completos (nombre/email/teléfono) → etapa "alto" (Postulante):
 * ya se le puede dar seguimiento real. Score >=70 SIN datos completos, o score 40-69, → etapa
 * "medio" (Interesado): el score por sí solo no basta para llamarlo postulante si no hay cómo
 * contactarlo. datosCompletos no se pasa (undefined) en llamadas legacy/tests → se asume true
 * (no cambia el comportamiento previo de quien no le importa esta distinción).
 * Pura — sin I/O — para poder testear la lógica de negocio sin mockear el CRM (ver ALT-Media-4).
 */
export function moverEtapaPorScore(opts: {
  score: number;
  dealCategory: number;
  lastStage?: string;
  stageMap: Record<string, { alto?: string; medio?: string }>;
  stageScoreAlto: string;
  stageScoreMedio: string;
  datosCompletos?: boolean;
}): string {
  let m: { alto?: string; medio?: string } | undefined;
  if (Object.keys(opts.stageMap).length) {
    m = opts.stageMap[String(opts.dealCategory)];
  } else if (opts.stageScoreAlto || opts.stageScoreMedio) {
    m = { alto: opts.stageScoreAlto, medio: opts.stageScoreMedio }; // legacy de un solo embudo
  }
  let target = '';
  if (m) {
    if (opts.score >= 70 && m.alto && opts.datosCompletos !== false) target = m.alto;
    else if (opts.score >= 40 && m.medio) target = m.medio;
  }
  return target && target !== opts.lastStage ? target : '';
}

/**
 * Decide si corresponde disparar la auto-llamada por voz (Vapi) para este score.
 * Pura — sin I/O — (ver ALT-Media-4).
 */
export function autoLlamarPorScore(opts: {
  score: number;
  scoreLlamar: number;
  autoCalled?: boolean;
  humanTookOver?: boolean;
}): boolean {
  return opts.scoreLlamar > 0 && opts.score >= opts.scoreLlamar && !opts.autoCalled && !opts.humanTookOver;
}

/**
 * Decide si corresponde auto-escalar la conversación a un asesor humano por score alto.
 * Pura — sin I/O — (ver ALT-Media-4).
 */
export function autoEscalarPorScore(opts: {
  score: number;
  scoreEscalar: number;
  escalatedByScore?: boolean;
  humanTookOver?: boolean;
  chatId?: string | number;
}): boolean {
  return (
    opts.scoreEscalar > 0 &&
    opts.score >= opts.scoreEscalar &&
    !opts.escalatedByScore &&
    !opts.humanTookOver &&
    !!opts.chatId
  );
}

/**
 * Evalúa la conversación, guarda el scoring en el CRM, mueve la etapa del deal
 * según el puntaje y auto-escala a un asesor si el score es alto.
 */
export async function procesarScoring(ctx: ScoringCtx): Promise<void> {
  const { dialogId, chatId, botId, crmEntities, auth, sesionOpenLines } = ctx;
  const history = await getHistory(dialogId);
  const evalData = await evaluarLead(history);
  if (!evalData) return;

  const sess = await getSession(dialogId);
  const cambio = sess.lastScore === undefined || Math.abs(sess.lastScore - evalData.score) >= 10;

  // La ficha (puntaje, resumen, notas) va a la negociación aunque Bitrix haya dejado el chat pegado al lead. Las
  // reglas de más abajo (etapa, escalar, llamar, vigilar) siguen mirando solo lo que Bitrix vinculó al chat.
  const entidadesFicha = await conNegociacionParaFicha(crmEntities, auth);
  await guardarEvaluacionCrm(entidadesFicha, evalData, auth, { writeNote: cambio });

  sess.lastScore = evalData.score;
  sess.intencion = evalData.intencion;
  sess.sentimiento = evalData.sentimiento;

  // 1) Mover la etapa del deal según el score, usando la etapa del EMBUDO del deal (C1, C3, ...).
  if (crmEntities.deal) {
    // Resuelve embudo (CATEGORY_ID) + responsable (ASSIGNED_BY_ID) del deal en UNA llamada, cacheados.
    if (sess.dealCategory === undefined || sess.responsableId === undefined) {
      const info = await getDealInfo(crmEntities.deal, auth);
      if (sess.dealCategory === undefined) sess.dealCategory = info.categoryId ?? -1;
      if (sess.responsableId === undefined) sess.responsableId = info.responsableId ?? -1;
    }

    // Solo consulta el CRM por la completitud de datos cuando realmente puede cambiar el resultado
    // (score<70 siempre cae en "medio" o no-mueve, sin importar los datos).
    const datosCompletos = evalData.score >= 70 ? await datosDeContactoCompletos(crmEntities, auth) : true;
    const target = moverEtapaPorScore({
      score: evalData.score,
      dealCategory: sess.dealCategory ?? -1,
      lastStage: sess.lastStage,
      stageMap: config.stageMap,
      stageScoreAlto: config.stageScoreAlto,
      stageScoreMedio: config.stageScoreMedio,
      datosCompletos,
    });
    // Antes de mover se mira la negociación real: cerrada, de otro embudo, movida por una persona o
    // ya más adelante → no se toca (auditoría BIT-03). lastStage solo evita releerla en cada turno.
    const revision = target ? await revisarMovimientoPorScore(crmEntities.deal, target, auth) : null;
    if (revision && Number.isFinite(revision.categoria) && revision.categoria !== -1) {
      // El embudo cacheado en la sesión puede haber quedado viejo (el deal cambió de embudo).
      sess.dealCategory = revision.categoria;
    }
    if (revision && !revision.mover) {
      // Se recuerda la etapa real para no volver a evaluarla turno a turno contra un recuerdo falso.
      if (revision.actual) sess.lastStage = revision.actual;
      log.info('etapa por score no movida', {
        dealId: crmEntities.deal,
        stage: target,
        actual: revision.actual,
        motivo: revision.motivo,
        score: evalData.score,
      });
    }
    if (target && revision?.mover) {
      try {
        await moverEtapaDeal(crmEntities.deal, target, auth);
        sess.lastStage = target;
        inc('stage_move');
        await audit({
          type: 'stage_move',
          dialogId,
          crmEntity: `deal#${crmEntities.deal}`,
          detail: { stage: target, score: evalData.score, categoryId: sess.dealCategory },
        });
        log.info('etapa del deal movida por score', {
          dealId: crmEntities.deal,
          stage: target,
          score: evalData.score,
          categoryId: sess.dealCategory,
        });
      } catch (e) {
        log.warn('moverEtapaDeal falló', { err: String(e) });
      }
    }
  }

  // 2) Auto-LLAMAR por voz (Vapi) si el score alcanza el umbral (SCORE_LLAMAR), una sola vez por diálogo.
  if (autoLlamarPorScore({ score: evalData.score, scoreLlamar: config.scoreLlamar, autoCalled: sess.autoCalled, humanTookOver: sess.humanTookOver })) {
    const telefono = await getTelefonoCliente(crmEntities, auth);
    if (telefono) {
      sess.autoCalled = true; // marca antes de llamar para evitar duplicados en pases concurrentes
      await saveSession(dialogId, sess);
      const contexto = await obtenerContextoLlamada(crmEntities, auth).catch(() => ({}));
      const r = await iniciarLlamadaSaliente(telefono, contexto, { dialogId, botId });
      if (r.ok) {
        inc('auto_call');
        await audit({
          type: 'auto_call',
          dialogId,
          crmEntity: crmEntities.deal ? `deal#${crmEntities.deal}` : undefined,
          detail: { score: evalData.score, telefono, callId: r.callId },
        });
        log.info('auto-llamada por score', { dialogId, score: evalData.score, callId: r.callId });
      } else {
        sess.autoCalled = false; // permite reintentar en el próximo turno si falló
        log.warn('auto-llamada falló', { err: r.error, dialogId });
      }
    } else {
      log.info('auto-llamada omitida: sin teléfono en el CRM', { dialogId, score: evalData.score });
    }
  }

  // 3) Auto-escalar a un asesor humano si el score alcanza el umbral — PERO no a mitad de una
  // captura de datos en curso (nombre/email/teléfono a medias): se reintenta en el próximo turno,
  // una vez que la secuencia termine o se abandone (ver ALT-Escalación-Prematura).
  if (
    // Con DERIVACION_APAGADA el bot no deriva ni reasigna nada (config.ts).
    !config.derivacionApagada &&
    autoEscalarPorScore({
      score: evalData.score,
      scoreEscalar: config.scoreEscalar,
      escalatedByScore: sess.escalatedByScore,
      humanTookOver: sess.humanTookOver,
      chatId,
    }) &&
    !(await capturaDeDatosEnCurso(crmEntities, auth)) &&
    // UNA vez por conversación, aunque el traspaso falle o el estado en memoria venza (6 h). Antes la
    // marca se guardaba solo si el traspaso funcionaba: cuando Bitrix lo rechazaba ("Operator is not
    // a bot", porque ya atendía una persona), el mensaje fijo se repetía en cada turno con score
    // alto — cuatro veces en una misma conversación del piloto de Carver (hallazgo 11).
    (await once(`autoescalado:${dialogId}`, 7 * 24 * 3600))
  ) {
    sess.escalatedByScore = true;
    // Fuera del horario del equipo, o con la ficha de matrícula a medio llenar, la asesora recibe la
    // negociación como urgente pero el bot se queda en el chat (ver core/retenerChat.ts). El 31-10-2026
    // este traspaso cortó dos fichas en curso un sábado: las respuestas siguientes no las leyó nadie.
    const retenida = motivoParaRetener({ fichaEnCurso: fichaDeMatriculaEnCurso(history) });
    try {
      // Se marca ANTES de derivar, para que la tarea que crea la derivación ya salga como urgente.
      // Este escalamiento es el que más vale atender rápido: lo dispara una conversación con interés
      // claro y datos entregados, pero en el embudo se ve igual que cualquier otra.
      await marcarUrgente(crmEntities.deal, auth, { score: evalData.score, motivo: 'score_alto' });

      let derivacion: Derivacion | false = false;
      if (marca.sePresentaComoAsesor) {
        // El bot habla COMO el asesor: anunciar "te conecto con un asesor" contradice su identidad (y
        // tuteaba). Se deriva sin anunciarlo, por el mismo camino que una derivación explícita.
        derivacion = await derivarAResponsableFijo(crmEntities, auth);
      } else {
        await callBitrix(
          'imbot.message.add',
          {
            BOT_ID: botId,
            DIALOG_ID: dialogId,
            MESSAGE: 'Por tu interés, te conecto con un asesor que resolverá tus dudas y te guiará en la postulación. 🙌',
          },
          auth,
        );
      }
      if (!retenida) {
        try {
          // Sin asesor vigente a cargo, al punto de entrada y no a la cola (ver crm/entregaChat.ts).
          await entregarSesion(chatId!, destinoDelChat(derivacion), auth); // autoEscalarPorScore exige chatId
        } catch (e) {
          // "Operator is not a bot": la sesión ya la atiende una persona. No es una falla del traspaso:
          // es la confirmación de que el bot no debe seguir hablando en esta sesión.
          if (!/not a bot/i.test(String(e))) throw e;
          log.info('auto-escalación: la sesión ya la atiende una persona', { dialogId });
        }
        sess.humanTookOver = true; // el bot deja de responder; atiende el asesor
        if (marca.traspasoPorSesion) await marcarTraspaso(dialogId, sesionOpenLines ?? null, 'auto_escalado');
      }

      // Resumen del lead para el asesor (una sola vez).
      if (!sess.briefingDone) {
        const ent = primaryEntity(entidadesFicha);
        if (ent) {
          sess.briefingDone = true;
          void generarBriefing(dialogId, ent, auth);
        }
      }

      inc('auto_escalation');
      await audit({
        type: 'auto_escalation',
        dialogId,
        crmEntity: crmEntities.deal ? `deal#${crmEntities.deal}` : undefined,
        detail: { score: evalData.score, ...(retenida ? { retenida } : {}) },
      });
      // Faltaba: el escalamiento por puntaje no quedaba bajo vigilancia, justo el caso donde más
      // caro sale que nadie lo tome. Las derivaciones explícitas y las por silencio ya lo estaban.
      // Si el bot se quedó atendiendo, no: nadie espera respuesta de una persona todavía.
      if (crmEntities.deal && !retenida) void vigilarDerivacion(crmEntities.deal, dialogId);
      log.info('auto-escalado por score alto', { dialogId, score: evalData.score, retenida });
    } catch (e) {
      log.warn('auto-escalación falló', { err: String(e) });
    }
  }

  await saveSession(dialogId, sess);

  inc('scored');
  inc(`intencion:${evalData.intencion}`);
  inc(`sentimiento:${evalData.sentimiento}`);
  if (cambio) {
    await audit({
      type: 'lead_score',
      dialogId,
      crmEntity: entidadesFicha.deal ? `deal#${entidadesFicha.deal}` : undefined,
      detail: {
        score: evalData.score,
        intencion: evalData.intencion,
        sentimiento: evalData.sentimiento,
        categoryId: sess.dealCategory,
        responsableId: sess.responsableId,
      },
    });
  }
  log.info('lead score', {
    dialogId,
    score: evalData.score,
    intencion: evalData.intencion,
    sentimiento: evalData.sentimiento,
  });
}

/**
 * Al traspaso de un chat de clic a WhatsApp (core/retencionCtwa.ts): deja la ficha al día para el asesor que lo recibe.
 *
 * El turno en que el chat pasa al asesor no se evalúa con procesarScoring (el chat ya no es del bot: no hay etapa que
 * mover ni nadie a quien escalar), y así el «Resumen» de la negociación llegaba con un turno de atraso y el resumen
 * largo para el asesor (briefing) no se generaba nunca, porque solo sale en las derivaciones del bot. Acá se hace solo
 * lo que sirve a quien recibe el caso: puntaje, intención y resumen de la negociación con la conversación completa, y
 * el resumen largo (una sola vez por conversación). Nunca mueve la etapa ni escala ni llama.
 */
export async function evaluarAlTraspaso(ctx: Pick<ScoringCtx, 'dialogId' | 'crmEntities' | 'auth'>): Promise<void> {
  const { dialogId, auth } = ctx;
  // El chat de clic a WhatsApp queda pegado al lead: sin buscar la negociación, el resumen y el briefing no llegaban
  // a donde mira el asesor (ver conNegociacionParaFicha).
  const crmEntities = await conNegociacionParaFicha(ctx.crmEntities, auth);
  const evalData = await evaluarLead(await getHistory(dialogId));
  const sess = await getSession(dialogId);

  if (evalData) {
    const cambio = sess.lastScore === undefined || Math.abs(sess.lastScore - evalData.score) >= 10;
    await guardarEvaluacionCrm(crmEntities, evalData, auth, { writeNote: cambio });
    sess.lastScore = evalData.score;
    sess.intencion = evalData.intencion;
    sess.sentimiento = evalData.sentimiento;
    inc('scored');
    if (cambio) {
      await audit({
        type: 'lead_score',
        dialogId,
        crmEntity: crmEntities.deal ? `deal#${crmEntities.deal}` : undefined,
        detail: { score: evalData.score, intencion: evalData.intencion, sentimiento: evalData.sentimiento, alTraspaso: true },
      });
    }
  }

  const ent = primaryEntity(crmEntities);
  const hacerBriefing = !!ent && !sess.briefingDone;
  if (hacerBriefing) sess.briefingDone = true;
  await saveSession(dialogId, sess);
  if (hacerBriefing && ent) await generarBriefing(dialogId, ent, auth);
  log.info('ficha al día al traspaso', { dialogId, score: evalData?.score ?? null, briefing: hacerBriefing });
}
