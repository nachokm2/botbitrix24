import type { Request, Response } from 'express';
import { extractAuth } from '../bitrix/auth';
import { callBitrix } from '../bitrix/client';
import { getState, setAuth } from '../store';
import { config } from '../config';
import { log } from '../log';
import { runAgentTurn } from '../ai/agentLoop';
import { procesarScoring, evaluarAlTraspaso } from '../ai/scoring';
import { getHistory } from '../ai/memory';
import { getSession, saveSession, sesionOpenLines, traspasoVigente, marcarTraspaso, markHumanTakeover } from '../session';
import { once, getJson, setJson, kvDel } from '../store/kv';
import { esIlegible } from '../core/ilegible';
import { inc } from '../obs/metrics';
import { audit } from '../obs/audit';
import { resolveAllEntities, loadPriorContext, logConversationTurn } from '../crm/chat';
import { leerHistorialPrevio } from '../crm/historialChat';
import { pideNoMolestar, prometioNoEscribir, excluir } from '../crm/exclusion';
import { aplicaCopiloto, entregarBorrador } from '../ai/copiloto';
import { primaryEntity } from '../crm/entities';
import { esEmpleadoBitrix, getIdentidadAsesor, getDatosConocidosDeEntidades, getUsuarios } from '../crm/directory';
import { esAsesorValido } from '../crm/equipo';
import { asesoresDisponibles, motivoHorario } from '../core/horarioAsesores';
import { hayOperadorEnElChat } from '../crm/operadorEnChat';
import { listaBlancaActiva, puedeResponder, lineaDelChat, telefonoDelChat } from '../core/listaBlanca';
import { atiendePorAnuncio, retencionCtwaActiva } from '../core/botPorAnuncio';
import { iniciarRetencion, registrarInteraccion, liberarRetencion } from '../core/retencionCtwa';
import { vigilarDerivacion } from '../crm/vigilanciaDerivaciones';
import { fichaSiEsInternacional, perfilInternacional, urlsDeLaFicha, urlsPermitidasInternacional } from '../core/internacional';
import { atenderMensajeDelEquipo } from '../ai/asistenteEquipo';
import {
  esMensajeDelEquipo,
  marcarMensajeDelCliente,
  avisarInteresado,
  traeEnlaceDePago,
  yaRecibioEnlaceDePago,
} from '../core/consultasInternacionales';
import {
  esSinContenido,
  repiteSinContenido,
  olvidarSinContenido,
  botonDePlantillaEnEspanol,
  pareceNombreDeUsuario,
  IMAGEN_SIN_TEXTO_INTERNACIONAL,
} from '../core/ruidoInternacional';
import { contarFueraDeTema, debeCallar } from '../core/fueraDeTema';
import { varianteDePrimerMensaje } from '../core/pruebaPrimerMensaje';
import { registrarSolicitudInternacional } from '../core/conversionesMeta';
import { asegurarNegociacionInternacional } from '../crm/negociacionInternacional';
import { esperarComoHumano } from '../core/ritmoHumano';
import { anotarEntrante, fueAbsorbido, esperarFinDeRafaga, tomarRafaga } from '../core/rafaga';
import { esEnvioNuestroPorChatApp, esRespuestaAutomaticaDeNegocio, adjuntosSonDeLaPlantilla } from '../core/ecos';
import { asignarAsesorPorTurno } from '../crm/asignacionAsesores';
import { entregaAlAsesorAnteriorActiva, entregarChatSinBot, entregarSesion } from '../crm/entregaChat';
import { asesorSinBotACargo } from '../crm/asesorSinBot';
import { createSemaphore } from '../util/concurrency';
import { withKeyedLock } from '../util/distlock';
import { WHATSAPP_PROFILE, type AgentContext } from '../core/channel';
import { marca } from '../marca';
import { extractIncomingMedia } from '../media/incoming';
import { transcribeAudio } from '../ai/transcribe';
import {
  programarSeguimiento,
  programarSeguimientoInternacional,
  cancelarSeguimiento,
  registrarRespuestaASeguimiento,
  ultimoMensajeDelClienteSegunSeguimiento,
} from '../ai/seguimiento';
import { getRequestContext, runWithRequestContext } from '../obs/requestContext';

/** Cuántos mensajes ilegibles seguidos se contestan (pidiendo que escriba de nuevo) antes de callar. */
const ILEGIBLES_ANTES_DE_CALLAR = 2;

// Backpressure: el semáforo acota los turnos concurrentes POR INSTANCIA (decisión deliberada: la
// contrapresión de recursos es un problema por-réplica; el 429 de Anthropic ya lo maneja el SDK con
// reintentos). El lock por diálogo, en cambio, SÍ es distribuido (withKeyedLock): serializa el mismo
// cliente entre réplicas para evitar carreras read-modify-write de historial/sesión.
const turnLimit = createSemaphore(Number(process.env.MAX_CONCURRENT_TURNS ?? 8));

// Cuánto espera un mensaje a que termine el turno anterior del mismo chat. Un turno tarda ~40 s y
// hasta ~70 s con herramientas (fin de semana del 31-10-2026). Con la espera por defecto, de 15 s, el
// segundo mensaje de un cliente que escribía mientras el bot respondía se procesaba EN PARALELO: dos
// respuestas a la vez, y una le borraba a la otra la lista de valores (chat 1562063: «los valores en
// pesos chilenos son:» sin los valores). En el fin de semana se venció la espera 30 veces en Carver.
// Se espera lo mismo que dura el lock. El ACK a Bitrix ya salió, así que esperar no pierde el mensaje.
const LOCK_TURNO = { ttlMs: 120_000, waitMs: 120_000 };

/**
 * Handler de ONIMBOTMESSAGEADD (mensaje del cliente al bot de Open Lines).
 * Responde ACK <1s y procesa en segundo plano (eco).
 *
 * Valida los 3 criterios del PoC (§7.4.6):
 *  1) Recepción del inbound de ChatApp (log "INBOUND ...", entity=LINES)
 *  2) La respuesta llega a WhatsApp (imbot.message.add → ChatApp)
 *  3) Precedencia bot-primero (se observa en el portal/ChatApp)
 */
export async function botMessageHandler(req: Request, res: Response) {
  // Confirma que el endpoint fue invocado (aunque el payload no sea el esperado).
  log.info('POST /events/bot/message recibido', { event: (req.body as any)?.event });
  res.status(200).json({ ok: true }); // ACK inmediato
  // Serializa por diálogo (evita carreras de historial/sesión) y acota la concurrencia global.
  const dialogId = String((req.body as any)?.data?.PARAMS?.DIALOG_ID ?? 'unknown');
  const requestId = getRequestContext()?.requestId ?? '-';
  // Mensajes en ráfaga: se anotan al llegar, ANTES de esperar el lock, para que el turno que está por
  // responder sepa que la persona siguió escribiendo (ver core/rafaga.ts). Solo texto: los adjuntos
  // tienen su propio procesamiento y van en su propio turno.
  const p = (req.body as any)?.data?.PARAMS ?? {};
  const automatica = marca.ignoraRespuestasAutomaticas && esRespuestaAutomaticaDeNegocio(p.MESSAGE);
  if (config.rafagaVentanaS > 0 && p.MESSAGE_ID && typeof p.MESSAGE === 'string' && !(p.FILES ?? p.files) && !esEnvioNuestroPorChatApp(p.MESSAGE) && !automatica) {
    anotarEntrante(dialogId, String(p.MESSAGE_ID), String(p.FROM_USER_ID ?? ''), p.MESSAGE);
  }
  // Re-vincula el contexto (reqId + dialogId) dentro del lock/semáforo: garantiza que el
  // trabajo en segundo plano loguee con la correlación correcta, sin fugas entre peticiones.
  void withKeyedLock(
    dialogId,
    () => turnLimit(() => runWithRequestContext({ requestId, dialogId }, () => handle(req))),
    LOCK_TURNO,
  ).catch((e) => {
    // Red de seguridad: cualquier falla del turno que no se haya registrado más adentro queda igual
    // en la auditoría, para que el panel la muestre en vez de que se pierda solo en los logs.
    inc('errors');
    void audit({ type: 'error', dialogId, detail: { etapa: 'turno', err: String(e) } });
    log.error('botMessage: error', { err: String(e) });
  });
}

/**
 * Un turno que no llega de Bitrix: lo arma ai/retomarChat.ts cuando le devuelve al bot una
 * conversación que una persona dejó sin responder. Pasa por el mismo camino que un mensaje real
 * (lock por diálogo, filtros, motor, envío), así que valen exactamente las mismas reglas.
 */
export async function procesarMensajeSintetico(params: Record<string, unknown>, botId: number): Promise<void> {
  const dialogId = String(params.DIALOG_ID ?? 'unknown');
  const req = { body: { event: 'ONIMBOTMESSAGEADD', data: { BOT: { [botId]: {} }, PARAMS: params } }, query: {} } as unknown as Request;
  await withKeyedLock(dialogId, () => turnLimit(() => runWithRequestContext({ requestId: 'retoma', dialogId }, () => handle(req))), LOCK_TURNO);
}

async function handle(req: Request) {
  const t0 = Date.now(); // tiempo de respuesta del bot (recepción → reply enviado), para el panel
  const body: any = req.body ?? {};
  const params = body?.data?.PARAMS ?? {};
  const dialogId: string | undefined = params.DIALOG_ID;
  const chatId = params.CHAT_ID;
  const message: string | undefined = params.MESSAGE;
  const entity: string | undefined =
    params.CHAT_ENTITY_TYPE ?? params?.CHAT?.CHAT_ENTITY_TYPE;
  const fromUserId = params.FROM_USER_ID;

  const authEvento = extractAuth(req);
  const st = await getState();
  const botId = firstBotId(body?.data?.BOT) ?? st.botId ?? config.botId;
  // El bot habla con Bitrix usando el token del INSTALADOR (tiene la aplicación concedida), no el que
  // viene en el evento: ese es del usuario que lo disparó y, si no tiene la app, Bitrix rechaza
  // imbot.message.add con "user_access_error" y el cliente queda sin respuesta (incidente Carver
  // 2026-10-24: el token del evento venía de un usuario sin acceso y NINGÚN mensaje se podía enviar).
  // Sin token de instalación guardado (instalaciones viejas, hasta el próximo reinstall) cae al del
  // evento, como antes. El token del evento igual se persiste más abajo para /setup y lo proactivo.
  const auth = st.installAuth ?? authEvento;

  log.info('INBOUND bot message', { event: body.event, dialogId, chatId, entity, fromUserId, botId, msgLen: message?.length ?? 0 });

  if (!auth) return log.warn('botMessage: sin auth en el evento');
  if (!dialogId) return log.warn('botMessage: sin DIALOG_ID', { params });
  if (!botId) return log.warn('botMessage: sin BOT_ID — define BITRIX_BOT_ID en Railway (701561)');

  // Idempotencia: descarta eventos duplicados (Bitrix puede reenviar).
  const msgId = params.MESSAGE_ID;
  if (msgId && !(await once(`evt:msg:${msgId}`, 3600))) {
    return log.info('botMessage: evento duplicado ignorado', { msgId });
  }
  // Modo internacional: alguien del equipo le contesta al bot por privado una consulta que el bot no
  // sabía responder, y el bot se la pasa a la persona en su idioma (core/consultasInternacionales.ts).
  // Va antes de la compuerta de líneas: un chat privado no es de ninguna línea.
  if (esMensajeDelEquipo(dialogId, fromUserId)) {
    const r = await atenderMensajeDelEquipo({
      fromUserId: String(fromUserId),
      mensaje: String(message ?? ''),
      replyId: params?.PARAMS?.REPLY_ID ?? params?.REPLY_ID ?? null,
      botId,
      auth,
      respaldoClienteAt: ultimoMensajeDelClienteSegunSeguimiento,
    });
    return log.info('botMessage: mensaje del equipo por privado', { dialogId, resultado: r });
  }
  if (config.rafagaVentanaS > 0 && msgId && fueAbsorbido(String(msgId))) {
    return log.info('botMessage: mensaje ya respondido junto con su ráfaga', { dialogId, msgId });
  }
  // El PDF del brochure que manda el bot por ChatApp vuelve al chat como si lo hubiera escrito el
  // cliente (ver core/ecos.ts). No es un mensaje de la persona: ni se responde ni cuenta como respuesta.
  if (esEnvioNuestroPorChatApp(message)) {
    return log.info('botMessage: envío nuestro por ChatApp que volvió al chat; se ignora', { dialogId, msgId });
  }

  // Compuerta de líneas: si config.openlinesLineasPermitidas está definida, el bot solo responde en esas
  // líneas de Open Lines y calla en el resto —incluidas conversaciones ya abiertas—, sin depender de la
  // config de Bitrix (p. ej. Carver solo en la 93; deja de atender WhatsApp línea 31). Vacía = sin
  // restricción (Postgrados). Fail-closed: si no se puede determinar la línea, no responde; la lista
  // existe justamente para restringir, y mejor un silencio de más que atender un canal que no debía.
  // Sesión de Open Lines del mensaje: un traspaso a una persona vale mientras dure ESTA sesión.
  const sesion = sesionOpenLines(params.CHAT_ENTITY_DATA_1 ?? params?.CHAT?.CHAT_ENTITY_DATA_1);

  if (config.openlinesLineasPermitidas.length) {
    const linea = await lineaDelChat(chatId, auth);
    const enLaLista = !!linea && config.openlinesLineasPermitidas.includes(linea);
    // Fuera de la lista, el bot igual atiende los chats de los anuncios de ANUNCIOS_CON_BOT (07-12-2026)
    // y los del modo internacional (India), que no tienen asesores que los tomen (usuario, 10-12-2026).
    // El internacional va primero: se resuelve con el teléfono, y la espera del aviso del anuncio (hasta
    // ANUNCIOS_CON_BOT_ESPERA_S) le sumaría 20 segundos a la primera respuesta.
    // Los chats de clic a WhatsApp que el bot retiene hasta las primeras interacciones (core/retencionCtwa.ts) también
    // los atiende, aunque su anuncio no esté en la lista: la negociación queda a nombre del punto de entrada mientras tanto.
    const atiendeIgual =
      enLaLista ||
      !!(await fichaSiEsInternacional({ dialogId, telefono: () => telefonoDelChat(chatId, auth), textos: [message ?? ''] })) ||
      (await atiendePorAnuncio({ dialogId, sesion, chatId, auth })) ||
      (retencionCtwaActiva() &&
        !!(await iniciarRetencion({ dialogId, sesion, chatId, entidades: await resolveAllEntities(params, chatId, auth), auth }).catch(() => null))?.aplica);
    if (!atiendeIgual) {
      // Callar no basta. Si Bitrix tiene el bot asignado a esa línea con "No transferir", nadie más
      // recibe el chat y el cliente le escribe al vacío: el 31-10-2026 alguien mandó cuatro "Hola"
      // sin respuesta (chat 1517289). Se entrega una vez por sesión: al asesor de la negociación y, si
      // no hay uno que pueda atender, a la cola. Con todo a la cola, los chats le llegaban a una sola
      // persona que los repartía a mano (03-12-2026, con el bot de Carver apagado).
      let entregada = false;
      let destino: 'persona' | 'cola' | null = null;
      let detalle: Record<string, unknown> = {};
      const claveEntrega = `entrega:linea:${dialogId}:${sesion ?? '-'}`;
      if (chatId && (await once(claveEntrega, 24 * 3600))) {
        try {
          const entidades = await resolveAllEntities(params, chatId, auth);
          ({ destino, detalle } = await entregarChatSinBot({ chatId, entidades, linea, texto: message ?? '', auth }));
          entregada = true;
        } catch (e) {
          // "Operator is not a bot": la sesión ya la tiene una persona. Con cualquier otro error (Bitrix caído) nadie
          // recibió el chat: se suelta la marca para que el mensaje siguiente lo vuelva a intentar.
          if (!/not a bot/i.test(String(e))) await kvDel(claveEntrega);
          log.warn('no se pudo entregar un chat de una línea no permitida', { err: String(e), dialogId, chatId });
        }
      }
      void audit({
        type: 'bot_en_silencio',
        dialogId,
        detail: { motivo: 'linea_no_permitida', chatId, linea: linea ?? null, entregada, destino, ...detalle },
      });
      return log.info('botMessage: línea fuera de la lista permitida; bot en silencio', { dialogId, chatId, linea, entregada, destino });
    }
  }

  // ── El bot solo responde al CLIENTE; si interviene un operador, se calla (humano a cargo) ──
  const fromUser = String(fromUserId ?? '');
  const sess = await getSession(dialogId);
  let sessChanged = false;
  if (!sess.clientId && fromUser) {
    // Antes de fijar el primer remitente como "el cliente", verifica que NO sea un EMPLEADO real del
    // portal. En deals reactivados el primer evento del chat a veces lo dispara el propio asesor (no
    // el cliente) — si se fijara clientId a su ID, el mensaje real del cliente que llega después
    // quedaría mal clasificado como "un operador escribió" y el bot se callaría para siempre en esa
    // conversación (bug confirmado en producción: deal #3490143, Ruben Castrillon).
    if (await esEmpleadoBitrix(Number(fromUser), auth)) {
      // No se fija clientId, pero SÍ se registra que hay una persona atendiendo: si es un asesor del
      // equipo, el bot se retira de la conversación. Antes solo se ignoraba el mensaje, así que
      // cuando el asesor escribía PRIMERO —que es lo habitual cuando toma un lead— el bot no se
      // enteraba de nada y volvía a meterse apenas el cliente contestaba.
      //
      // Se exige que sea un asesor VÁLIDO del equipo: un mensaje del usuario del webhook o de un
      // robot no es alguien atendiendo, y callar al bot por eso lo dejaría mudo sin que nadie haya
      // tomado el caso.
      const [u] = await getUsuarios([Number(fromUser)], auth);
      const esAsesor = esAsesorValido(u);
      if (esAsesor) {
        sess.humanTookOver = true;
        await saveSession(dialogId, sess);
        if (marca.traspasoPorSesion) await marcarTraspaso(dialogId, sesion, 'operador');
        void cancelarSeguimiento(dialogId);
      }
      inc('operator_msg');
      void audit({
        type: 'operator_msg',
        dialogId,
        detail: { fromUser, motivo: 'primer_mensaje_de_empleado', asesorDelEquipo: esAsesor },
      });
      return log.info('botMessage: primer mensaje del chat es de un empleado (no del cliente); se ignora sin fijar clientId', {
        dialogId,
        fromUser,
        asesorDelEquipo: esAsesor,
      });
    }
    sess.clientId = fromUser; // primer mensaje (ya verificado que no es empleado) = cliente
    sessChanged = true;
  }
  if (sess.clientId && fromUser && fromUser !== sess.clientId) {
    sess.humanTookOver = true; // mensaje de un operador u otro usuario
    await saveSession(dialogId, sess);
    if (marca.traspasoPorSesion) await marcarTraspaso(dialogId, sesion, 'operador');
    inc('operator_msg');
    void audit({ type: 'operator_msg', dialogId, detail: { fromUser } });
    void cancelarSeguimiento(dialogId); // un humano tomó la conversación: el bot no le manda seguimiento
    return log.info('botMessage: mensaje de operador/otro usuario; bot en silencio', {
      fromUser,
      clientId: sess.clientId,
    });
  }
  // La bienvenida automática de un WhatsApp Business no la escribió nadie: no se responde ni cuenta
  // como respuesta a un recordatorio, y la secuencia, si había una, sigue igual. Va después de
  // separar al cliente del equipo: un asesor que saluda con "Gracias por comunicarte con Carver…"
  // sigue contando como una persona que tomó el chat.
  if (marca.ignoraRespuestasAutomaticas && esRespuestaAutomaticaDeNegocio(message)) {
    if (sessChanged) await saveSession(dialogId, sess);
    inc('respuesta_automatica_ignorada');
    void audit({ type: 'respuesta_automatica', dialogId, detail: { chatId } }).catch(() => {});
    return log.info('botMessage: respuesta automática de un WhatsApp Business; se ignora', { dialogId, msgId });
  }
  // Modo prueba: con una lista blanca configurada, el bot solo le responde a esos números. Va
  // antes que cualquier otro filtro porque es el más fuerte: si este chat no está en la lista, da
  // igual la hora, el traspaso o quién esté en el chat.
  if (listaBlancaActiva() && !(await puedeResponder(chatId, auth))) {
    inc('bot_en_silencio_lista_blanca');
    void audit({ type: 'bot_en_silencio', dialogId, detail: { motivo: 'modo_prueba', chatId } });
    return log.info('botMessage: modo prueba, número fuera de la lista; bot en silencio', { dialogId, chatId });
  }

  // Con traspaso por sesión (Carver) manda el traspaso de ESTA sesión de Open Lines, más abajo. El
  // estado de 6 h dejaba al bot mudo también en la sesión SIGUIENTE: cerrar una conversación derivada
  // para devolvérsela al bot no servía hasta que venciera.
  if (sess.humanTookOver && !marca.traspasoPorSesion) {
    return log.info('botMessage: sesión atendida por humano; bot en silencio', { dialogId });
  }


  // Recién acá se persiste el token, con el evento ya identificado como mensaje de un CLIENTE.
  // Antes se guardaba el de cualquier evento, incluidos los que dispara un asesor al escribir en el
  // chat: ese token es SUYO y, si no tiene concedida la aplicación, no sirve para imbot.message.add.
  // Todo lo proactivo salía con él y Bitrix lo rechazaba, mientras las respuestas en vivo seguían
  // bien porque usan el token del propio evento. Costó 11 recordatorios en Carver.
  if (authEvento) void setAuth(authEvento).catch(() => {}); // persiste el token del evento en KV (self-healing de s.auth) para /setup y scripts; las llamadas del bot usan installAuth
  // El estado de arriba vive 6 h; el traspaso, toda la sesión de Open Lines. Sin esto el bot volvía a
  // contestar —hablando como el asesor— en chats que ya atendía una persona (piloto de Carver).
  if (marca.traspasoPorSesion) {
    const t = await traspasoVigente(dialogId, sesion);
    if (t) {
      inc('bot_en_silencio_traspaso');
      void audit({ type: 'bot_en_silencio', dialogId, detail: { motivo: t.motivo, sesion } });
      return log.info('botMessage: la sesión ya fue traspasada a una persona; bot en silencio', { dialogId, sesion, motivo: t.motivo });
    }
  }
  // En horario de asesores el bot no se mete: el chat es de ellos. Se audita para que el silencio
  // sea MEDIBLE — es la contrapartida de callar sin responder: si alguien queda sin atención, al
  // menos queda el registro de cuántos mensajes llegaron mientras el bot estaba apagado.
  // Alguien recogió la conversación desde Bitrix. Bitrix NO le entrega al bot los mensajes de los
  // operadores, así que sin esto el bot no se entera de nada y responde por encima del asesor, que
  // es exactamente lo que pasó en el deal #3649251.
  if (await hayOperadorEnElChat(chatId, auth, sess.clientId)) {
    sess.humanTookOver = true;
    await saveSession(dialogId, sess);
    if (marca.traspasoPorSesion) await marcarTraspaso(dialogId, sesion, 'operador');
    void cancelarSeguimiento(dialogId);
    inc('operator_msg');
    void audit({ type: 'operator_msg', dialogId, detail: { motivo: 'operador_en_el_chat', chatId } });
    return log.info('botMessage: una persona está en el chat; bot en silencio', { dialogId, chatId });
  }

  // Modo internacional (core/internacional.ts): el programa que se ofrece fuera de Latinoamérica por
  // este mismo número, sin asesores. Se decide antes del horario de asesores porque esos chats no son
  // de la cola de Latinoamérica: ahí no hay nadie que los atienda.
  const fichaInternacional = await fichaSiEsInternacional({
    dialogId,
    telefono: () => telefonoDelChat(chatId, auth),
    textos: [message ?? ''],
  });
  const internacional = !!fichaInternacional;
  // Para saber si una respuesta del equipo todavía cabe en la ventana de 24 h de WhatsApp.
  if (internacional) void marcarMensajeDelCliente(dialogId);

  if (asesoresDisponibles() && !internacional) {
    // No basta con callar: el canal está configurado con "No transferir", así que si el bot recibe
    // la conversación y no hace nada, NADIE la recibe después y la persona queda esperando para
    // siempre. Se entrega en el acto: al asesor de la negociación, con la misma regla de las líneas que el bot no
    // atiende, o a la cola, que es lo que haría el canal si el bot no existiera.
    let entregada = false;
    let destino: 'persona' | 'cola' | null = null;
    let detalle: Record<string, unknown> = {};
    try {
      const linea = await lineaDelChat(chatId, auth);
      if (entregaAlAsesorAnteriorActiva(linea)) {
        const entidades = await resolveAllEntities(params, chatId, auth);
        ({ destino, detalle } = await entregarChatSinBot({ chatId, entidades, linea, texto: message ?? '', auth }));
      } else destino = await entregarSesion(chatId, 0, auth);
      entregada = true;
      if (marca.traspasoPorSesion) await marcarTraspaso(dialogId, sesion, 'horario_asesores');
      void cancelarSeguimiento(dialogId);
    } catch (e) {
      log.warn('no se pudo entregar la sesión en horario de asesores', { err: String(e), dialogId, chatId });
    }
    inc('bot_en_silencio_horario');
    void audit({ type: 'bot_en_silencio', dialogId, detail: { motivo: 'horario_asesores', detalle: motivoHorario(), entregada, destino, ...detalle } });
    return log.info('botMessage: hay asesores atendiendo; sesión entregada', { dialogId, motivo: motivoHorario(), entregada, destino });
  }

  if (sessChanged) await saveSession(dialogId, sess);

  inc('inbound');
  // Si lo último que recibió fue un recordatorio, este mensaje lo RESPONDE: es lo que separa un
  // contacto efectivo de un mensaje enviado (ver ai/seguimiento.ts).
  void registrarRespuestaASeguimiento(dialogId);

  // ── Media entrante (audio/imagen) por WhatsApp ──────────────────────────────────────────────
  // Antes se descartaba todo lo que no fuera texto. Ahora: los audios se transcriben (Deepgram) y
  // se tratan como texto del cliente; las imágenes se pasan a la visión de Claude como bloques.
  let turnText = (message ?? '').trim();
  let turnContent: any[] | null = null;
  if (!message) {
    log.info('botMessage: evento sin texto — diagnóstico de media', {
      paramsKeys: Object.keys(params),
      files: params.FILES ?? params.files ?? null,
    });
  }
  // En una respuesta a plantilla, el adjunto es el encabezado de la plantilla (la imagen del programa,
  // el video de Global Talks), no algo que mandó la persona (ver core/ecos.ts).
  const adjuntoDePlantilla = adjuntosSonDeLaPlantilla(turnText) && !!(params.FILES ?? params.files);
  if (adjuntoDePlantilla) log.info('media: el adjunto es de la plantilla citada; se ignora', { dialogId });
  const media = adjuntoDePlantilla
    ? []
    : await extractIncomingMedia(params, auth, botId).catch((e) => {
        log.warn('media: extractIncomingMedia falló', { err: String(e) });
        return [] as Awaited<ReturnType<typeof extractIncomingMedia>>;
      });
  // Última imagen del turno (si hay) — se le pasa al agente para que una tool pueda subir los bytes
  // reales al CRM si el modelo reconoce que es un documento (ver registrar_documento_identidad).
  let pendingImage: { base64: string; mediaType: string } | null = null;
  if (media.length) {
    // Audios → transcripción (se agregan como texto del cliente).
    for (const a of media.filter((m) => m.kind === 'audio')) {
      // En el modo internacional el audio viene en inglés, hindi o hinglish, y se marca como audio: la
      // transcripción escribe el hindi en devanagari aunque la persona escriba con letras latinas, y el
      // prompt de ese modo decide con qué letras responder (ver promptInternacional).
      const t = await transcribeAudio(a.base64, a.mediaType, { multilingue: internacional });
      const transcrito = t && internacional ? `[voice message] ${t}` : t;
      // La nota va en el idioma del modo: en español, el bot le contestó en español a una persona de India
      // (14-11-2026).
      const sinTranscribir = internacional
        ? '(the person sent a voice message that could not be transcribed; reply in their language and politely ask them to type their question)'
        : '(el cliente envió un audio que no se pudo transcribir; pídele amablemente que escriba su consulta)';
      turnText = [turnText, transcrito ?? sinTranscribir]
        .filter(Boolean)
        .join(' ')
        .trim();
    }
    // Imágenes → bloques de visión (máx 3), con el texto/caption como primer bloque.
    const imgs = media.filter((m) => m.kind === 'image').slice(0, 3);
    if (imgs.length) {
      const blocks: any[] = [
        {
          type: 'text',
          // En el modo internacional, en inglés y sin describir la foto: «esto parece una foto de saris»
          // (17-11-2026). Una foto sin relación no se comenta.
          text:
            turnText ||
            (internacional
              ? IMAGEN_SIN_TEXTO_INTERNACIONAL
              : 'El cliente envió una imagen sin texto. Interprétala y responde su consulta (puede ser un carnet, un comprobante de pago, una captura o un documento).'),
        },
      ];
      for (const img of imgs) blocks.push({ type: 'image', source: { type: 'base64', media_type: img.mediaType, data: img.base64 } });
      turnContent = blocks;
      pendingImage = { base64: imgs[0].base64, mediaType: imgs[0].mediaType };
    }
    // Archivo no visualizable (pdf/doc) y nada más que responder.
    const otros = media.filter((m) => m.kind === 'file');
    if (otros.length && !turnContent && !turnText) {
      turnText = `(el cliente envió el archivo "${otros[0].name}" que no puedo abrir por este medio; pídele que te cuente por texto qué necesita)`;
    }
    log.info('media: turno enriquecido', { audios: media.filter((m) => m.kind === 'audio').length, imgs: imgs.length, otros: otros.length });
  }
  // El cliente mandó un adjunto (según el evento) pero NINGUNO se pudo bajar/procesar (ver logs de
  // media: arriba) — antes esto dejaba el turno sin texto ni contenido y el bot ignoraba el mensaje
  // en silencio (caso real: el cliente nunca recibía respuesta). Mejor avisarle que no se pudo abrir
  // el adjunto en vez de callarse.
  const habiaAdjunto = !!(params.FILES ?? params.files);
  if (!turnText && !turnContent && habiaAdjunto && !media.length) {
    turnText = '(el cliente envió un archivo que no se pudo procesar por este medio; pídele amablemente que cuente por texto qué necesita)';
  }
  if (!turnText && !turnContent) return log.info('botMessage: evento sin texto ni media procesable (ignorado)', { dialogId });

  if (internacional) {
    // Solo enlaces o emojis, uno tras otro: se contesta el primero y después se calla. El 16 y 17-11-2026
    // una persona mandó 42 reels de Instagram seguidos y el bot contestó cada uno.
    // Las fotos sin texto también: 7 fotos de un código de barras y 13 capturas de pantalla seguidas, cada
    // una contestada (17-11-2026). Salvo que ya tenga el enlace de pago: la foto puede ser el comprobante.
    const audioOArchivo = media.some((m) => m.kind === 'audio' || m.kind === 'file');
    const conFoto = media.some((m) => m.kind === 'image');
    if (!audioOArchivo && esSinContenido(message ?? '')) {
      if ((await repiteSinContenido(dialogId)) && !(conFoto && (await yaRecibioEnlaceDePago(dialogId)))) {
        inc('bot_en_silencio_sin_contenido');
        void audit({ type: 'bot_en_silencio', dialogId, detail: { motivo: 'sin_contenido' } });
        return log.info('botMessage: otro mensaje sin contenido seguido; el bot ya respondió el anterior', { dialogId });
      }
    } else {
      void olvidarSinContenido(dialogId);
    }
    // Un botón de una plantilla en español («Ya no estoy interesado/a»): quien no lee español no decidió
    // nada al apretarlo (Ashraf, 17-11-2026, apretó «no estoy interesado» y «matricularme ahora» en un
    // minuto). Va como nota para el modelo, que pide disculpas y pregunta (ver promptInternacional).
    const boton = botonDePlantillaEnEspanol(turnText);
    if (boton) turnText = boton;
  }
  let logText = turnText || '[imagen]';

  // Identifica las entidades CRM vinculadas al chat (del propio evento; sin llamada extra si viene).
  let crmEntities = await resolveAllEntities(params, chatId, auth);
  // Quien llega al modo internacional (el anuncio de India) sin negociación en el embudo, la recibe
  // ahora, antes de que el bot responda: así lo que registre queda en ella (crm/negociacionInternacional.ts).
  if (internacional) {
    crmEntities = await asegurarNegociacionInternacional({ dialogId, entidades: crmEntities, telefono: () => telefonoDelChat(chatId, auth), auth });
  }
  const crmEntity = primaryEntity(crmEntities);
  log.info('CRM entity', { primary: crmEntity ? `${crmEntity.type}#${crmEntity.id}` : 'ninguna', all: crmEntities });

  // El responsable es un asesor que atiende sin el bot (crm/asesorSinBot.ts). Callar no basta: con el
  // canal en "No transferir", si el bot no hace nada nadie recibe el chat. Se le entrega a ese asesor;
  // si Bitrix no lo acepta, a la cola. La marca de traspaso va solo si se entregó: si falló, el mensaje
  // siguiente vuelve a intentarlo.
  const asesorSinBot = await asesorSinBotACargo(crmEntities, auth);
  if (asesorSinBot) {
    let entregada: 'persona' | 'cola' | null = null;
    try {
      entregada = await entregarSesion(chatId, asesorSinBot, auth);
      if (marca.traspasoPorSesion) await marcarTraspaso(dialogId, sesion, 'asesor_sin_bot');
    } catch (e) {
      // "Operator is not a bot": la sesión ya la tiene una persona.
      log.warn('no se pudo entregar el chat al asesor sin bot', { err: String(e), dialogId, chatId, asesorSinBot });
    }
    void cancelarSeguimiento(dialogId);
    inc('bot_en_silencio_asesor');
    void audit({
      type: 'bot_en_silencio',
      dialogId,
      crmEntity: crmEntity ? `${crmEntity.type}#${crmEntity.id}` : undefined,
      detail: { motivo: 'asesor_sin_bot', asesor: asesorSinBot, entregada },
    });
    return log.info('botMessage: el responsable atiende sin el bot; bot en silencio', { dialogId, asesorSinBot, entregada });
  }

  // Clic a WhatsApp: la persona no pasa a un asesor hasta que lleva CTWA_INTERACCIONES_ANTES_DE_ASESOR interacciones
  // (core/retencionCtwa.ts). El mensaje que abre el chat no cuenta. Se cuenta acá, donde el bot ya se compromete a
  // responder: los mensajes que se callan o se entregan a una persona no suman. En el modo internacional no hay asesores.
  let liberarAlFinal = false;
  if (!internacional) {
    const retencion = await iniciarRetencion({ dialogId, sesion, chatId, entidades: crmEntities, auth }).catch((e) => {
      log.warn('retención clic a WhatsApp falló; el chat sigue su camino', { err: String(e), dialogId });
      return null;
    });
    if (retencion?.aplica && !retencion.liberada) {
      const r = await registrarInteraccion(dialogId, sesion);
      liberarAlFinal = !!r?.completa;
      log.info('retención clic a WhatsApp: interacción', { dialogId, interacciones: r?.interacciones, completa: liberarAlFinal });
    }
  }

  // Si la conversación es de un programa piloto, el deal queda con SU asesor desde el primer mensaje,
  // sin esperar a que la persona entregue datos. Antes la asignación solo se disparaba al capturar un
  // dato, al escalar o por silencio: quien preguntaba y no dejaba nada se quedaba con el responsable
  // por defecto del embudo (caso real: deal #3581633). Sin tarea, para no llenarle los pendientes al
  // asesor por cada consulta suelta — la tarea se crea igual cuando el bot escala o tras el silencio.
  // En el modo internacional no hay asesores a quienes asignar.
  if (!internacional) {
    void asignarAsesorPorTurno(crmEntities, auth, 'automatico', { crearTarea: false }).catch((e) =>
      log.warn('asignación temprana falló', { err: String(e), dialogId }),
    );
  }

  // Memoria entre sesiones: al iniciar una conversación nueva, carga notas previas del CRM.
  const esNueva = (await getHistory(dialogId)).length === 0;
  if (esNueva) inc('conversations');
  // Dos memorias distintas, y hacían falta las dos: loadPriorContext son las notas que el propio bot
  // dejó en el CRM en sesiones anteriores; el historial del chat es lo que se habló en ESTE chat
  // antes de que el bot entrara — típicamente un asesor atendiendo a mano. Sin lo segundo, sumar el
  // bot a una conversación en curso lo hacía arrancar en blanco y repetir lo ya preguntado.
  const [priorContext, historialPrevio] = esNueva
    ? await Promise.all([
        crmEntity ? loadPriorContext(crmEntity, auth) : Promise.resolve(''),
        leerHistorialPrevio(dialogId, sess.clientId, auth, msgId, botId),
      ])
    : ['', null];

  // "Escribiendo…" + espera de ritmo humano: el bot no contesta al instante (parece menos robot). Con
  // el delay desactivado (config por defecto) solo muestra el indicador, como antes. Ver core/ritmoHumano.ts.
  await esperarComoHumano(botId, dialogId, auth);

  // Si siguió escribiendo mientras el bot "tipeaba", se espera a que termine y se responde todo en un
  // solo turno: "2.848.000" y "?" son una sola pregunta (ver core/rafaga.ts).
  if (config.rafagaVentanaS > 0 && msgId && !turnContent) {
    const ventanaMs = config.rafagaVentanaS * 1000;
    await esperarFinDeRafaga(dialogId, ventanaMs, ventanaMs * 3);
    const textos = tomarRafaga(dialogId, String(msgId));
    if (textos.length > 1) {
      turnText = textos.join('\n');
      logText = turnText;
      inc('rafaga');
      log.info('ráfaga: varios mensajes respondidos en un solo turno', { dialogId, mensajes: textos.length });
    }
  }

  // Mensajes ilegibles seguidos: el bot pide un par de veces que escriba de nuevo y después se queda
  // callado hasta que llegue algo que se entienda. Contestó los 33 de una persona con el teclado roto
  // (chat 1660587, 07 y 08-12-2026). Ver core/ilegible.ts.
  if (!turnContent && turnText) {
    const clave = `ilegibles:${dialogId}`;
    const previos = Number((await getJson<number>(clave).catch(() => 0)) ?? 0);
    if (esIlegible(turnText)) {
      const seguidos = previos + 1;
      await setJson(clave, seguidos, 24 * 3600).catch(() => {});
      if (seguidos > ILEGIBLES_ANTES_DE_CALLAR) {
        void cancelarSeguimiento(dialogId);
        void audit({ type: 'ilegible_sin_respuesta', dialogId, detail: { seguidos } });
        return log.info('botMessage: mensaje ilegible; el bot ya pidió que escriba de nuevo y no contesta', { dialogId, seguidos });
      }
    } else if (previos) {
      await setJson(clave, 0, 60).catch(() => {});
    }
  }

  // Agente real: motor conversacional único, con el perfil del canal WhatsApp (Open Lines).
  // turnContent (bloques con imagen) tiene prioridad; si no, el texto (incluye audios transcritos).
  // Identidad del turno: con marca.sePresentaComoAsesor el bot habla como el asesor dueño de la
  // negociación, no como sí mismo. Se resuelve por turno (cacheado 5 min) porque el responsable
  // puede cambiar a mitad de la conversación — p. ej. cuando el reparto automático la asigna.
  // En el modo internacional el bot es el asistente de admisiones, no un asesor de Latinoamérica.
  const identidadAsesor =
    marca.sePresentaComoAsesor && !internacional && (crmEntities?.deal || crmEntities?.lead || crmEntities?.contact)
      ? await getIdentidadAsesor(crmEntities, auth)
      : null;

  // Si pide explícitamente que no le escribamos más, queda registrado ANTES de contestar. No corta
  // esta conversación —el cliente la abrió y merece respuesta—, pero lo deja fuera de todo envío
  // proactivo futuro. Poder escribir primero obliga a respetar al que dice que no.
  if (turnText && pideNoMolestar(turnText)) {
    void excluir({ contactId: crmEntities?.contact, dialogId, motivo: 'pedido_del_cliente' });
  }

  // Lo que el CRM ya sabe de la persona: evita pedirle el nombre que ya está en su ficha. Un cliente
  // real lo reclamó ("¿por qué me pides mi nombre si lo debes tener?") y tenía razón.
  const datosCrm = crmEntities ? await getDatosConocidosDeEntidades(crmEntities, auth) : null;
  // Modo internacional: el nombre de WhatsApp a veces es un usuario («machineali807»). Sin él, el bot
  // saluda sin nombre en vez de «Hi machineali807» (16-11-2026).
  const datosConocidos =
    internacional && datosCrm?.nombre && pareceNombreDeUsuario(datosCrm.nombre) ? { ...datosCrm, nombre: undefined } : datosCrm;
  // Prueba A/B del primer mensaje (core/pruebaPrimerMensaje.ts): solo en la primera respuesta del bot.
  const variantePrimerMensaje = internacional && esNueva ? varianteDePrimerMensaje(dialogId) : undefined;

  const ctxTurno: AgentContext = {
    auth,
    identidadAsesor,
    datosConocidos,
    conversationId: dialogId,
    chatId,
    botId,
    crmEntity,
    crmEntities,
    profile: fichaInternacional ? perfilInternacional(WHATSAPP_PROFILE, fichaInternacional) : WHATSAPP_PROFILE,
    pendingImage,
    ultimoMensajeCliente: turnText,
    sesionOpenLines: sesion,
    internacional,
    urlsPermitidas: fichaInternacional ? urlsPermitidasInternacional(fichaInternacional) : undefined,
    variantePrimerMensaje,
  };
  const reply = await runAgentTurn(ctxTurno, turnContent ?? turnText, priorContext, undefined, historialPrevio);

  // Modo internacional: un mensaje que no tiene nada que ver con la admisión (una oferta de trabajo, de
  // tutoría, un pedido de dinero) se contesta dos veces; desde la tercera seguida el bot calla hasta que
  // la persona vuelva a hablar del programa (core/fueraDeTema.ts). Sin recordatorios: no es un prospecto.
  if (internacional) {
    const fuera = Boolean(ctxTurno.fueraDeTema);
    const seguidos = await contarFueraDeTema(dialogId, fuera);
    if (debeCallar(fuera, seguidos) || (fuera && !reply.trim())) {
      inc('bot_en_silencio_fuera_de_tema');
      void audit({ type: 'bot_en_silencio', dialogId, detail: { motivo: 'fuera_de_tema', seguidos } });
      void cancelarSeguimiento(dialogId);
      return log.info('botMessage: mensaje fuera de tema, ya contestado; el bot calla', { dialogId, seguidos });
    }
  }

  // Si el envío falla, el cliente se queda SIN respuesta: hay que dejar rastro accionable, no solo
  // un log. Antes esto no quedaba registrado en ninguna parte y 3 clientes reales quedaron sin
  // contestación sin que nadie se enterara (ver fix 748885f).
  // Modo copiloto: el borrador va al asesor y el cliente NO recibe nada automático. Si el borrador
  // no se puede entregar, se responde normalmente: dejar al cliente sin respuesta sería peor que
  // saltarse el modo, y el asesor ya tiene el caso en su panel igual.
  if (!internacional && (await aplicaCopiloto(crmEntities, auth))) {
    const r = await entregarBorrador({ respuesta: reply, mensajeCliente: turnText, dialogId, crmEntities, auth });
    if (r.entregado) {
      inc('copiloto_borrador');
      await audit({
        type: 'turn',
        dialogId,
        crmEntity: crmEntity ? `${crmEntity.type}#${crmEntity.id}` : undefined,
        detail: { message: turnText, reply, copiloto: true, ms: Date.now() - t0 },
      });
      return;
    }
    log.warn('copiloto: sin poder entregar el borrador; se responde al cliente como siempre', { dialogId, motivo: r.motivo });
  }

  try {
    await callBitrix('imbot.message.add', { BOT_ID: botId, DIALOG_ID: dialogId, MESSAGE: reply }, auth);
  } catch (e) {
    inc('errors');
    await audit({
      type: 'error',
      dialogId,
      crmEntity: crmEntity ? `${crmEntity.type}#${crmEntity.id}` : undefined,
      detail: { etapa: 'envio_respuesta', err: String(e) },
    });
    log.error('REPLY no se pudo enviar: el cliente quedó sin respuesta', { err: String(e), dialogId, botId });
    return; // no se audita el turno como exitoso ni se sigue: el cliente no recibió nada
  }
  inc('reply');
  log.info('REPLY enviado', { dialogId, botId });

  // Recién ahora se entrega la sesión al asesor (la marcó escalar_a_humano): al hacerlo, Bitrix le
  // quita al bot el permiso de escribir en ese chat, así que ANTES de este punto la despedida no
  // habría llegado nunca. Si fallara, el cliente igual recibió su respuesta y el asesor ya quedó
  // asignado con su tarea (ver crm/asignacionAsesores.ts), así que no se corta el turno.
  if (ctxTurno.transferirAOperador) {
    try {
      const via = await entregarSesion(chatId, ctxTurno.entregarA ?? 0, auth);
      log.info('sesión entregada al operador tras responder', { dialogId, chatId, via, a: ctxTurno.entregarA || null });
    } catch (e) {
      // "Operator is not a bot": la sesión ya la atiende una persona. El bot igual queda en silencio
      // (escalar_a_humano ya lo marcó); se deja constancia de por qué no hubo traspaso.
      log.warn('no se pudo entregar la sesión al operador', { err: String(e), dialogId, chatId });
    }
  }
  // Clic a WhatsApp: con las interacciones completas, la negociación vuelve al asesor previsto y el chat se le entrega.
  // Si en este mismo turno el bot derivó (escalar_a_humano), el chat ya fue al punto de entrada y la negociación se
  // queda con él: la reparte la coordinadora, y no se entrega dos veces.
  let liberada = false;
  if (liberarAlFinal && !ctxTurno.transferirAOperador) {
    const l = await liberarRetencion({ dialogId, sesion, chatId, auth, entregarChat: true }).catch((e) => {
      log.warn('retención clic a WhatsApp: no se pudo liberar', { err: String(e), dialogId });
      return null;
    });
    if (l) {
      liberada = true;
      await markHumanTakeover(dialogId);
      if (marca.traspasoPorSesion) await marcarTraspaso(dialogId, sesion, 'ctwa_interacciones');
      void cancelarSeguimiento(dialogId);
      if (crmEntities?.deal) void vigilarDerivacion(crmEntities.deal, dialogId);
      // El asesor recibe la ficha al día: el resumen de la negociación incluye este último turno, y se deja el resumen
      // largo para el asesor (que solo salía cuando el bot derivaba). En segundo plano: el traspaso ya está hecho.
      if (crmEntities) void evaluarAlTraspaso({ dialogId, crmEntities, auth }).catch((e) => log.warn('ficha al traspaso falló', { err: String(e), dialogId }));
    }
  }
  // Si el bot le acaba de prometer que no le escribe más, se cumple: queda la baja y no sale ningún
  // recordatorio. Antes solo contaba lo que escribía la persona, y en el chat 1593997 el bot dijo nueve
  // veces «no le escribo más» mientras los recordatorios seguían saliendo.
  if (prometioNoEscribir(reply)) {
    void excluir({ contactId: crmEntities?.contact, dialogId, motivo: 'el_bot_prometio_no_escribir' });
    void cancelarSeguimiento(dialogId);
  } else if (internacional && ctxTurno.fueraDeTema) {
    // Quien escribió algo ajeno a la admisión no es un prospecto: no se le programan recordatorios.
    void cancelarSeguimiento(dialogId);
  } else if (internacional) {
    // Los de Latinoamérica están escritos en español y en la hora de Chile: el modo internacional tiene
    // su propia secuencia, en el idioma de la persona y en la hora de India (pedido del 15-11-2026).
    void programarSeguimientoInternacional(dialogId, crmEntities, sesion);
    // Le mandó el enlace de pago: es un interesado, y se avisa en el momento (17-11-2026).
    if (fichaInternacional && traeEnlaceDePago(reply, urlsDeLaFicha(fichaInternacional))) {
      void avisarInteresado(
        {
          dialogId,
          motivo: 'enlace_pago',
          nombre: datosConocidos?.nombre,
          dealId: crmEntities?.deal,
          mensajeCliente: turnText,
          botId,
        },
        auth,
      ).catch(() => {});
      // Si lo había pedido, Meta se entera de que esta persona del anuncio quiere matricularse (19-11-2026).
      void registrarSolicitudInternacional({ dialogId, dealId: crmEntities?.deal, mensajeCliente: turnText, auth }).catch(() => {});
    }
  } else if (!liberada) {
    void programarSeguimiento(dialogId, crmEntities, sesion); // si el cliente no vuelve a escribir: recordatorio y, si sigue en silencio, transferencia al asesor (ver ai/seguimiento.ts)
  }

  // Auditoría del turno (compliance) — independiente del CRM.
  await audit({
    type: 'turn',
    dialogId,
    crmEntity: crmEntity ? `${crmEntity.type}#${crmEntity.id}` : undefined,
    detail: {
      message: logText,
      reply,
      responseMs: Date.now() - t0,
      ...(internacional ? { internacional: true } : {}),
      ...(variantePrimerMensaje ? { variante: variantePrimerMensaje } : {}),
    },
  });

  // Registra automáticamente la conversación en el timeline del CRM (no bloquea la respuesta).
  if (crmEntity) {
    logConversationTurn(crmEntity, logText, reply, auth).catch((e) =>
      log.warn('logConversationTurn falló', { err: String(e) }),
    );
  }

  // Lead scoring en segundo plano (Haiku): puntúa, mueve etapa del deal y auto-escala si el score es alto.
  // No en el modo internacional: auto-escalar entrega el chat a un asesor que no existe.
  if (!internacional && !liberada) {
    void procesarScoring({ dialogId, chatId, botId, crmEntities, auth, sesionOpenLines: sesion }).catch((e) =>
      log.warn('procesarScoring falló', { err: String(e) }),
    );
  }
}

function firstBotId(bot: any): number | undefined {
  if (!bot || typeof bot !== 'object') return undefined;
  const k = Object.keys(bot)[0];
  return k ? Number(k) : undefined;
}

export function botWelcomeHandler(req: Request, res: Response) {
  // No enviamos saludo aquí: el agente saluda al responder el primer mensaje del cliente
  // (evita el doble saludo y da un saludo contextual).
  log.info('POST /events/bot/welcome recibido (join, sin saludo fijo)', { event: (req.body as any)?.event });
  res.status(200).json({ ok: true });
}

export function botDeleteHandler(_req: Request, res: Response) {
  log.info('bot delete event');
  res.status(200).json({ ok: true });
}
