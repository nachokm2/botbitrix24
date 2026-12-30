import './env'; // primero: carga el .env (salvo en pruebas) antes de que marca.ts lea MARCA
import { marca } from './marca'; // marca.ts no importa nada: no hay ciclo

// Mapa de etapas por embudo para el movimiento por score, ej:
// {"1":{"alto":"C1:PREPARATION","medio":"C1:UC_JARL1O"},"3":{"alto":"C3:PREPAYMENT_INVOICE","medio":"C3:PREPARATION"}}
function parseStageMap(s?: string): Record<string, { alto?: string; medio?: string }> {
  if (!s) return {};
  try {
    return JSON.parse(s);
  } catch {
    return {};
  }
}

// Extrae el origin (scheme+host+port) de una URL completa, para comparar contra el header Origin.
function originOf(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return '';
  }
}

// Host (sin esquema ni puerto) de una URL completa, en minúsculas; '' si no es una URL válida.
function hostOf(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return '';
  }
}

// Mapa simple embudo→etapa (un solo STAGE_ID por embudo), ej: {"1":"C1:UC_ABC","3":"C3:UC_XYZ"}
function parseSimpleStageMap(s?: string): Record<string, string> {
  if (!s) return {};
  try {
    const p = JSON.parse(s);
    return p && typeof p === 'object' ? p : {};
  } catch {
    return {};
  }
}

// Etiquetas de embudo por CATEGORY_ID. Default: 0=General, 1=Diplomados, 3=Magísteres.
function parseFunnelLabels(s?: string): Record<string, string> {
  const def = { '0': 'General', '1': 'Diplomados', '3': 'Magísteres' };
  if (!s) return def;
  try {
    const p = JSON.parse(s);
    return p && typeof p === 'object' && Object.keys(p).length ? p : def;
  } catch {
    return def;
  }
}

export type MarchaBlancaPrograma = {
  key: string;
  nombre: string;
  /** Substring (ILIKE / Bitrix "%") para identificar el programa en texto libre capturado por el bot. */
  match: string;
  /** Substring a EXCLUIR (evita confundir con un programa homónimo, ej. "...y Derecho"). */
  exclude?: string;
  asesorNorte?: string;
  asesorSur?: string;
  /** ID de usuario Bitrix de cada asesor — para asignar directo (round-robin) y crear su tarea de
   *  seguimiento al escalar (ver crm/asignacionAsesores.ts). Sin ambos IDs, ese mecanismo no aplica
   *  para este programa (se sigue mostrando el nombre en el panel, solo no se auto-asigna). */
  asesorNorteId?: number;
  asesorSurId?: number;
  /** CATEGORY_ID (embudo) del Deal en Bitrix — acota la búsqueda ANTES del filtro de texto en el UF
   *  de programa (evita OPERATION_TIME_LIMIT: sin esto, crm.deal.list escanea TODO el portal). */
  categoryId: number;
};

// Programas del piloto ("marcha blanca") a medir en el panel. Configurable por si cambian sin tocar
// código; el default son los 2 programas confirmados para el piloto (ver conversación de lanzamiento).
// marca.ts no importa nada: no hay ciclo.
function parseMarchaBlancaProgramas(s?: string): MarchaBlancaPrograma[] {
  const def: MarchaBlancaPrograma[] = [
    {
      key: 'terapia_familiar',
      nombre: 'Diplomado en Intervención Terapéutica Familiar',
      match: 'Terapéutica Familiar',
      asesorNorte: 'Joaquín Retamal',
      asesorNorteId: 9,
      asesorSur: 'Eduardo Arias',
      asesorSurId: 346393,
      categoryId: 1, // Diplomados
    },
    {
      key: 'ia',
      nombre: 'Diplomado en Inteligencia Artificial',
      match: 'Inteligencia Artificial',
      exclude: 'Derecho', // no confundir con "Diplomado en Inteligencia Artificial y Derecho"
      asesorNorte: 'Zaida Verdugo',
      asesorNorteId: 283901,
      asesorSur: 'Constanza Huitraiqueo Garabito',
      asesorSurId: 368819,
      categoryId: 1, // Diplomados
    },
  ];
  // Sin la variable, el default SOLO vale para Postgrados: son sus 2 diplomados piloto, con sus
  // asesores y su embudo. Antes se aplicaba a cualquier marca, así que el panel de Carver mostraba
  // la proyección del correo de lanzamiento de Postgrados y una tabla con "Intervención Terapéutica"
  // e "Inteligencia Artificial" — programas que Carver no dicta.
  if (!s) return marca.key === 'postgrados' ? def : [];
  try {
    const p = JSON.parse(s);
    // Un [] explícito significa "sin piloto" y debe respetarse; antes también caía al default.
    return Array.isArray(p) ? p : def;
  } catch {
    return def;
  }
}

/** Lista de números desde una variable de entorno; sin la variable, el default de la marca. */
function listaNumeros(valor: string | undefined, def: number[]): number[] {
  if (valor === undefined || valor.trim() === '') return def;
  return valor
    .split(',')
    .map((x) => x.trim())
    .filter((x) => x !== '')
    .map(Number)
    .filter((n) => Number.isFinite(n) && n >= 0);
}

const esCarver = marca.key === 'carver';

// Secuencia de recordatorios por etapas, en horas desde la última respuesta del bot (ver
// ai/seguimiento.ts). Carver, reunión del 02-11-2026: cinco mensajes para que la persona alcance a
// decir que sí o que no, y el último a la hora 23, antes de que WhatsApp cierre la ventana de 24 h,
// con el WhatsApp y el correo del asesor. Vacía = la secuencia anterior de dos recordatorios fijos.
const etapasSeguimiento = [
  ...new Set(listaNumeros(process.env.SEGUIMIENTO_ETAPAS_HORAS, esCarver ? [3, 5, 7, 9, 23] : []).filter((h) => h > 0)),
].sort((a, b) => a - b);

// Los mismos cinco recordatorios para el modo internacional (piloto de India), pedido del usuario el
// 15-11-2026. Van en inglés y en la hora de la persona (ver ai/seguimiento.ts). "0" los apaga.
const etapasSeguimientoInternacional = [
  ...new Set(listaNumeros(process.env.SEGUIMIENTO_INTERNACIONAL_HORAS, esCarver ? [3, 5, 7, 9, 23] : []).filter((h) => h > 0)),
].sort((a, b) => a - b);

// Etapa donde nacen las negociaciones del reparto por turno (crm/repartoPorTurno.ts). Su embudo es el de ventas de la marca.
const entregaEtapaNueva = (process.env.ENTREGA_ETAPA_NUEVA ?? (esCarver ? 'C73:PREPARATION' : '')).trim();

export const config = {
  port: Number(process.env.PORT ?? 3000),
  /** URL pública del app (Railway o túnel), sin slash final. */
  baseUrl: (process.env.BASE_URL ?? '').replace(/\/$/, ''),
  anthropicApiKey: process.env.ANTHROPIC_API_KEY ?? '',
  model: process.env.ANTHROPIC_MODEL ?? 'claude-sonnet-4-6',
  classifierModel: process.env.ANTHROPIC_CLASSIFIER ?? 'claude-haiku-4-5',
  // STT (voz-a-texto) para transcribir los audios que el cliente manda por WhatsApp. Sin esta key, los
  // audios no se transcriben (se responde pidiendo el mensaje por texto). Deepgram nova-2 (español).
  deepgramApiKey: process.env.DEEPGRAM_API_KEY ?? '',
  deepgramModel: process.env.DEEPGRAM_MODEL ?? 'nova-2',
  // Modo internacional: inglés, hindi y hinglish (los dos mezclados). nova-2 en español no los entiende.
  deepgramModelMultilingue: process.env.DEEPGRAM_MODEL_MULTILINGUE ?? 'nova-3',
  // Idiomas que se prueban uno por uno cuando el multilingüe no saca nada de un audio que sí dura (ver ai/transcribe.ts). Vacío lo apaga.
  deepgramIdiomasRespaldo: (process.env.DEEPGRAM_IDIOMAS_RESPALDO ?? 'hi,te,ta,bn,mr').split(',').map((x) => x.trim()).filter(Boolean),
  bitrixWebhookUrl: (process.env.BITRIX_WEBHOOK_URL ?? '').replace(/\/$/, ''),
  botCode: process.env.BOT_CODE ?? 'poc_agente_postgrados',
  // OAuth de la app local (para renovar el access_token cuando expira).
  bitrixClientId: process.env.BITRIX_CLIENT_ID ?? '',
  bitrixClientSecret: process.env.BITRIX_CLIENT_SECRET ?? '',
  // application_token que Bitrix envía en cada evento/instalación (verificación de origen del webhook).
  bitrixAppToken: process.env.BITRIX_APPLICATION_TOKEN ?? '',
  // Dominio del portal de Bitrix24 (p.ej. "uachile.bitrix24.es"). /install solo acepta credenciales de
  // este portal: antes guardaba las de cualquier dominio que llegara en el cuerpo y, al enlazar el
  // panel, le enviaba el DASHBOARD_TOKEN a ese dominio. Por defecto, el host de BITRIX_WEBHOOK_URL.
  bitrixPortalDomain: (process.env.BITRIX_PORTAL_DOMAIN?.trim().toLowerCase() || hostOf(process.env.BITRIX_WEBHOOK_URL ?? '')),
  // Secretos propios del backend para proteger paneles (DASHBOARD_TOKEN) y utilidades admin (ADMIN_TOKEN).
  dashboardToken: process.env.DASHBOARD_TOKEN ?? '',
  adminToken: process.env.ADMIN_TOKEN ?? '',
  // Fallback de BOT_ID (el storage de Railway es efímero entre deploys).
  botId: process.env.BITRIX_BOT_ID ? Number(process.env.BITRIX_BOT_ID) : undefined,
  // Persistencia (opcionales; si faltan, se usa memoria/no-op).
  redisUrl: process.env.REDIS_URL ?? '',
  databaseUrl: process.env.DATABASE_URL ?? '',
  pgSsl: process.env.PGSSL === 'true',
  // Códigos de campos personalizados (UF) opcionales para guardar el scoring en el CRM (en el Deal/Negociación).
  ufScore: process.env.BITRIX_UF_SCORE ?? '',
  ufIntent: process.env.BITRIX_UF_INTENT ?? '',
  ufSentiment: process.env.BITRIX_UF_SENTIMENT ?? '',
  // Campo UF de texto (en el Deal) con el resumen de la conversación en 2 o 3 frases, para que el
  // asesor lo vea en la tarjeta del embudo sin abrir el chat. Vacío = no se pide ni se escribe.
  ufResumen: process.env.BITRIX_UF_RESUMEN ?? '',
  // Campo UF (en el Deal) para el "Programa de interés" que el bot actualiza según la conversación.
  ufPrograma: process.env.BITRIX_UF_PROGRAMA ?? '',
  // Campo UF tipo "Archivo" (en el Deal) con el brochure (PDF del Drive) del programa de interés —
  // para que la automatización de "Información enviada" (Bitrix24) lo adjunte al correo. Se
  // actualiza junto con ufPrograma (ver crm/driveBrochure.ts).
  ufBrochureFile: process.env.BITRIX_UF_BROCHURE_FILE ?? '',
  // Slots adicionales para adjuntar los brochures como archivos SEPARADOS (no fusionados) cuando
  // hay varios programas de interés — el 1º programa va al de arriba, el 2º acá, el 3º acá. Si se
  // acumulan más programas que slots, los que sobran se fusionan en el ÚLTIMO slot disponible.
  ufBrochureFile2: process.env.BITRIX_UF_BROCHURE_FILE_2 ?? '',
  ufBrochureFile3: process.env.BITRIX_UF_BROCHURE_FILE_3 ?? '',
  // Campo UF tipo "Archivo" (en el Deal) "Cedula de identidad CL" — el bot lo sube cuando el cliente
  // envía la foto de su cédula por WhatsApp durante el proceso de matrícula (ver ai/toolRunner.ts:
  // registrar_documento_identidad). Campo real ya existente en el portal (UF_CRM_1709318371).
  ufCedula: process.env.BITRIX_UF_CEDULA ?? '',
  // Campo UF tipo "String" (en el Deal) con el cuerpo HTML del correo del brochure ya renderizado
  // por el bot (con TODOS los programas acumulados durante la conversación) — la plantilla bizproc
  // solo lo referencia vía {=Document:...}, sin necesitar loops nativos (ver crm/brochureEmail.ts).
  ufCuerpoBrochureHtml: process.env.BITRIX_UF_CUERPO_BROCHURE_HTML ?? '',
  // Etapa "Asignación" del embudo correcto según el TIPO de programa (magíster/diplomado) —
  // mover el deal ahí dispara la regla de asignación de asesor por oferta que ya existe en
  // Bitrix24 (configurada por el equipo, fuera de este código). Sin esto, cuando Bitrix vincula un
  // deal por su cuenta lo deja en un embudo/etapa fijos que no coinciden con el programa real, y la
  // regla de asignación nunca corre — el deal queda sin asesor asignado.
  asignacionStageDiplomado: process.env.BITRIX_ASIGNACION_STAGE_DIPLOMADO ?? 'C1:NEW',
  asignacionStageMagister: process.env.BITRIX_ASIGNACION_STAGE_MAGISTER ?? 'C3:NEW',
  // Si un deal YA está en el embudo correcto pero NUNCA pasó por la etapa de Asignación (llegó ahí
  // por otro camino — auto-CRM nativo de Bitrix, campaña de marketing — sin disparar la regla de
  // asesor-por-oferta), se fuerza el movimiento UNA VEZ, pero solo si el deal fue creado hace menos
  // de esta cantidad de horas — evita mover hacia atrás un deal viejo que un asesor ya viene
  // trabajando de verdad (bug real: deal #3490881 quedó sin el asesor correcto por esto).
  asignacionForzarVentanaHoras: Number(process.env.ASIGNACION_FORZAR_VENTANA_HORAS ?? 6),
  // Plazo (horas) de la tarea que se le crea al asesor asignado por turno cuando el bot escala a un
  // humano en uno de los 2 programas piloto (ver crm/asignacionAsesores.ts).
  asignacionTareaHoras: Number(process.env.ASIGNACION_TAREA_HORAS ?? 2),
  // IDs de las carpetas del Drive ("Brochures Bot/<tipo>") donde viven los PDF de cada tipo de programa.
  driveFolderMagister: process.env.BITRIX_DRIVE_FOLDER_MAGISTER ?? '',
  driveFolderDiplomado: process.env.BITRIX_DRIVE_FOLDER_DIPLOMADO ?? '',
  driveFolderEspecialidad: process.env.BITRIX_DRIVE_FOLDER_ESPECIALIDAD ?? '',
  // ID de la plantilla de Proceso de Negocio (bizproc) de Bitrix24 que envía el correo con el
  // brochure adjunto (actividad CrmSendEmailActivity, lee el programa/brochure directo del Deal).
  // El bot la dispara por API (bizproc.workflow.start) apenas adjunta un brochure nuevo — no
  // depende de mover etapas ni de una Automation Rule nativa.
  bizprocTemplateBrochure: process.env.BITRIX_BIZPROC_TEMPLATE_BROCHURE ?? '',
  // Correo con la información del programa en Carver (crm/correoInformacion.ts): el buzón conectado a
  // Bitrix desde el que sale, como "Nombre <correo>" (Carver University <admissioncarver@carver.university>).
  // Sin él, la herramienta no se ofrece y el bot no promete correos.
  correoInfoRemitente: (process.env.CORREO_INFO_REMITENTE ?? '').trim(),
  // Contacto de admisión que se muestra en el correo (opcionales): link/número de WhatsApp y teléfono.
  admisionesWhatsapp: process.env.ADMISIONES_WHATSAPP ?? '',
  admisionesTelefono: process.env.ADMISIONES_TELEFONO ?? '',
  // Mover la etapa del deal según el score. Mapa por embudo (recomendado, multi-flujo):
  stageMap: parseStageMap(process.env.BITRIX_STAGE_MAP),
  // Etiquetas legibles por CATEGORY_ID de embudo, para el panel (C1=Diplomados, C3=Magísteres).
  funnelLabels: parseFunnelLabels(process.env.BITRIX_FUNNEL_LABELS),
  // Fallback de un solo embudo (legacy):
  stageScoreAlto: process.env.BITRIX_STAGE_SCORE_ALTO ?? '', // score >= 70
  stageScoreMedio: process.env.BITRIX_STAGE_SCORE_MEDIO ?? '', // score 40-69
  // Auto-escalar a humano si el score alcanza este umbral (0 = desactivado).
  scoreEscalar: Number(process.env.SCORE_ESCALAR ?? 80),
  // ── Seguimiento automático (WhatsApp): si el bot respondió y el cliente no volvió a escribir en
  // N horas, se le manda UN mensaje de seguimiento generado por IA. 0 = desactivado. Se cancela solo
  // si un humano toma la conversación (escalar_a_humano / operador). Requiere Redis (getRedisClient).
  seguimientoHoras: Number(process.env.SEGUIMIENTO_HORAS ?? 3),
  seguimientoIntervaloMin: Number(process.env.SEGUIMIENTO_INTERVALO_MIN ?? 10),
  // SEGUNDO (y último) recordatorio por IA, si tras el primero el cliente sigue sin responder —
  // medido desde la misma última respuesta del bot, así que debe ser mayor que SEGUIMIENTO_HORAS.
  // 0 = desactivado (solo un recordatorio).
  //
  // Este recordatorio NUNCA se envió hasta octubre de 2026: el historial de la conversación expira a
  // las 6 h y el segundo recordatorio vence a las 10, así que siempre encontraba el historial vacío y
  // se descartaba en silencio (ver ai/seguimiento.ts). Al corregirlo, Postgrados —que no define la
  // variable— empezaría a recibir un mensaje que jamás recibió; por eso su default pasa a 0 y solo
  // quien lo configura explícitamente (Carver: 10) lo envía.
  seguimientoSegundoHoras: Number(process.env.SEGUIMIENTO_SEGUNDO_HORAS ?? (marca.key === 'postgrados' ? 0 : 10)),
  // Secuencia por etapas (SEGUIMIENTO_ETAPAS_HORAS, ej. "3,5,7,9,23"). Con etapas, reemplaza al
  // recordatorio de SEGUIMIENTO_HORAS y al de SEGUIMIENTO_SEGUNDO_HORAS; SEGUIMIENTO_HORAS=0 sigue
  // apagando todo. Ver la constante de arriba.
  seguimientoEtapasHoras: etapasSeguimiento,
  // Modo internacional: las horas de la secuencia y la franja en que puede salir, en hora de India.
  // No le aplica el horario de los asesores de Chile: allá no hay asesores.
  seguimientoInternacionalHoras: etapasSeguimientoInternacional,
  seguimientoInternacionalHoraInicio: Number(process.env.SEGUIMIENTO_INTERNACIONAL_HORA_INICIO ?? 9),
  seguimientoInternacionalHoraFin: Number(process.env.SEGUIMIENTO_INTERNACIONAL_HORA_FIN ?? 21),
  // Tope de recordatorios proactivos por conversación en 24 h, sumando todas las etapas. Cada
  // respuesta del bot rearma la secuencia; sin tope, alguien que contesta y se calla varias veces en
  // el día recibe un recordatorio por cada silencio. En Carver alcanza para la secuencia completa.
  seguimientoMaxPorDia:
    Number(process.env.SEGUIMIENTO_MAX_POR_DIA ?? (marca.key === 'carver' ? Math.max(2, etapasSeguimiento.length) : 0)) || 0,
  // Generar el recordatorio desde una instantánea de la conversación cuando la memoria del chat ya
  // venció (6 h). Sin ella se pierden el segundo recordatorio y los que el horario corre a la mañana
  // siguiente. Activa en Carver; en Postgrados queda como estaba salvo que se active.
  seguimientoInstantanea: (process.env.SEGUIMIENTO_INSTANTANEA ?? (marca.key === 'carver' ? 'true' : 'false')).toLowerCase() === 'true',
  // Si tras el recordatorio el cliente SIGUE sin responder hasta esta cantidad de horas (desde la
  // misma última respuesta del bot), se deriva el lead al asesor por turno (ver
  // crm/asignacionAsesores.ts) — no urgente, solo para contacto temprano. 0 = desactivado.
  // Apagada en Carver desde el 03-11-2026: le cargaba al asesor gente que solo había dejado de
  // responder. Allá se deriva únicamente cuando el caso escala; del silencio se encarga la secuencia.
  seguimientoTransferenciaHoras: Number(process.env.SEGUIMIENTO_TRANSFERENCIA_HORAS ?? (esCarver ? 0 : 4)),
  // Horario permitido para ENVIAR el seguimiento proactivo (hora local Chile, 0-23). Si el plazo
  // cae fuera de esta ventana, se reprograma para el inicio de la ventana siguiente en vez de
  // mandarlo de madrugada. No afecta las respuestas normales del bot a mensajes del cliente.
  seguimientoHoraInicio: Number(process.env.SEGUIMIENTO_HORA_INICIO ?? 9),
  seguimientoHoraFin: Number(process.env.SEGUIMIENTO_HORA_FIN ?? 21),
  // Auto-LLAMAR por voz (Vapi) si el score alcanza este umbral (0 = desactivado). Ej: 50.
  scoreLlamar: Number(process.env.SCORE_LLAMAR ?? 0),
  // Sincronización de llamadas a Postgres (para KPIs exactos del período):
  callsSyncMinutes: Number(process.env.CALLS_SYNC_MINUTES ?? 0), // 0 = scheduler desactivado (se puede sincronizar manual)
  callsSyncSince: process.env.CALLS_SYNC_SINCE ?? '', // backfill inicial desde esta fecha ISO (vacío = últimos 90 días)
  // Retención de auditoría: borra audit_log más antiguo que N días (0 = desactivado, no borra nada).
  auditRetentionDays: Number(process.env.AUDIT_RETENTION_DAYS ?? 0),
  // ── Marcha blanca (piloto): fecha de arranque (para "leads antiguos" vs "nuevos") y programas a medir ──
  marchaBlancaStart: process.env.MARCHA_BLANCA_START ?? '2026-08-27',
  marchaBlancaProgramas: parseMarchaBlancaProgramas(process.env.MARCHA_BLANCA_PROGRAMAS),
  // IDs de usuario que son el responsable POR DEFECTO del embudo, no un asesor real: cualquier deal
  // que nadie reasigna queda en ellos (caso real: 3.599 deals de Diplomados en un solo usuario). Al
  // escalar, si el deal está en uno de estos, el bot lo corrige al asesor del programa; si lo tiene
  // cualquier otra persona, respeta esa asignación y no se mete. Vacío = nunca corrige.
  responsablesPorDefecto: (process.env.BITRIX_RESPONSABLES_POR_DEFECTO ?? '')
    .split(',')
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isFinite(n) && n > 0),
  // Usuario de Bitrix al que se derivan TODAS las conversaciones, sin importar quién sea el
  // responsable de la negociación (0 = desactivado, y rige el reparto normal). Se usa cuando una
  // marca quiere un único punto de entrada humano: el bot le asigna el deal y le entrega el chat.
  derivarATodo: Number(process.env.BITRIX_DERIVAR_A ?? 0) || 0,
  // Embudos que le PERTENECEN a esta marca. Fuera de ellos el bot conversa pero no escribe: no
  // reasigna, no renombra y no toca el programa.
  //
  // Hizo falta porque los dos bots viven en el mismo portal. Una persona que ya tenía negociación en
  // un embudo de Postgrados le escribió al WhatsApp de Carver, Bitrix enlazó el chat a ESA
  // negociación, y el bot de Carver la renombró con un programa de Carver y se la reasignó a su
  // punto de entrada único — se la quitó al asesor de Postgrados que la tenía. Medido: 11
  // negociaciones de 5 embudos ajenos en manos del responsable de Carver.
  //
  // Vacío = todos los embudos son propios, que es el comportamiento anterior.
  // Etapa a la que el bot mueve una negociación al derivarla, por embudo. Se escriben las etapas
  // separadas por coma y el embudo sale del propio identificador: "C73:UC_9HGHNN" es la etapa
  // "Derivados Bot" del embudo 73. Un embudo sin etapa configurada no se mueve.
  // Ej.: BITRIX_STAGE_DERIVADO=C73:UC_9HGHNN,C135:UC_XXXXXX
  stageDerivado: Object.fromEntries(
    (process.env.BITRIX_STAGE_DERIVADO ?? '')
      .split(',')
      .map((x) => x.trim())
      .filter((x) => /^C\d+:.+$/.test(x))
      .map((x) => [Number(x.slice(1, x.indexOf(':'))), x]),
  ) as Record<number, string>,
  // Antes de responder, comprobar si una persona se unio al chat de Open Lines. Bitrix no entrega
  // los mensajes de operador como evento al bot, asi que mirar la lista de participantes es la
  // unica forma de enterarse de que alguien recogio la conversacion.
  detectarOperadorEnChat: (process.env.DETECTAR_OPERADOR_EN_CHAT ?? 'true').toLowerCase() === 'true',
  // Carpeta del Drive de Bitrix con los brochures de Carver en PDF. El bot los envia como
  // ARCHIVO por WhatsApp, no como enlace: un PDF se queda en el telefono, un enlace obliga a
  // salir a un navegador y mucha gente no lo hace. Vacio = se sigue entregando el enlace.
  driveFolderBrochuresCarver: Number(process.env.BITRIX_DRIVE_BROCHURES_CARVER ?? (esCarver ? 2514665 : 0)) || 0,
  // Documento academico del postulante. Son DOS campos porque Carver pide distinto segun el
  // nivel: diploma de secundaria para entrar a una licenciatura, titulo profesional para una
  // maestria. Guardarlos en el mismo campo haria invisible cual falta.
  ufTituloUniversitario: process.env.BITRIX_UF_TITULO_UNIVERSITARIO ?? (esCarver ? 'UF_CRM_66BA691F9AC01' : ''),
  ufDiplomaSecundaria: process.env.BITRIX_UF_DIPLOMA_SECUNDARIA ?? (esCarver ? 'UF_CRM_1725553551' : ''),
  // MODO PRUEBA. Con numeros aqui, el bot SOLO le responde a esos y calla con todos los demas,
  // en cualquier canal y a cualquier hora. Vacio = atiende a todos, que es lo normal.
  // Ej.: BOT_SOLO_NUMEROS=+56912345678,+56987654321
  soloEstosNumeros: (process.env.BOT_SOLO_NUMEROS ?? '')
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean),
  // HORARIO DE ASESORES. Mientras hay gente atendiendo, el bot NO se mete: calla y deja el chat a
  // los asesores. Fuera de ese horario —noches, madrugadas, sabados y domingos— responde el.
  // Activo solo donde se declare: Postgrados sigue atendiendo a toda hora.
  horarioAsesoresActivo:
    (process.env.HORARIO_ASESORES_ACTIVO ?? (esCarver ? 'true' : 'false')).toLowerCase() === 'true',
  horarioAsesoresInicio: process.env.HORARIO_ASESORES_INICIO ?? '09:00',
  horarioAsesoresFin: process.env.HORARIO_ASESORES_FIN ?? '18:30',
  // Dias de la semana con asesores (0=domingo). Por defecto lunes a viernes.
  horarioAsesoresDias: (process.env.HORARIO_ASESORES_DIAS ?? '1,2,3,4,5')
    .split(',')
    .map((x) => Number(x.trim()))
    .filter((n) => Number.isInteger(n) && n >= 0 && n <= 6),
  // FICHA DE MATRICULA (Carver). Campos del CONTACTO donde se guardan los antecedentes que antes
  // pedia el formulario de postulacion de cada asesor. Todos existen ya en el portal; si alguno
  // queda vacio, ese dato simplemente no se guarda y el bot lo sigue pidiendo.
  ufDni: process.env.BITRIX_UF_DNI ?? (esCarver ? 'UF_CRM_CONTACT_1685037913533' : ''),
  // Desplegable de paises (no texto libre): se manda el id del valor, no la palabra.
  ufNacionalidad: process.env.BITRIX_UF_NACIONALIDAD ?? (esCarver ? 'UF_CRM_6564DCF2B858C' : ''),
  ufTituloGrado: process.env.BITRIX_UF_TITULO_GRADO ?? (esCarver ? 'UF_CRM_CONTACT_1685042616176' : ''),
  ufInstitucionTitulo: process.env.BITRIX_UF_INSTITUCION_TITULO ?? (esCarver ? 'UF_CRM_CONTACT_1685042668192' : ''),
  ufAnioTitulo: process.env.BITRIX_UF_ANIO_TITULO ?? (esCarver ? 'UF_CRM_1713893307' : ''),
  // Etapa "Pendiente de Firma" por embudo. El identificador NO es el mismo en los dos embudos de
  // Carver —C73:EXECUTING contra C135:1— y en el 135 ese mismo EXECUTING es "Info Urgente", asi que
  // una etapa fija mandaria media matricula a la etapa equivocada.
  stagePendienteFirma: Object.fromEntries(
    (process.env.BITRIX_STAGE_PENDIENTE_FIRMA ?? (esCarver ? 'C73:EXECUTING,C135:1' : ''))
      .split(',')
      .map((x) => x.trim())
      .filter((x) => /^C\d+:.+$/.test(x))
      .map((x) => [Number(x.slice(1, x.indexOf(':'))), x]),
  ) as Record<number, string>,
  // Etapas que el bot NUNCA debe mover hacia atrás al derivar (a "Derivados Bot"). moverAEtapaDerivado
  // ya respeta las cerradas (:WON/:LOSE), pero las de matrícula en curso —Pendiente de Firma/Pago,
  // Firma/Firmó contrato, Pagado, Flywire, Validación Académica— no están cerradas y se devolvían a
  // "Derivados Bot", deshaciendo el avance que un asesor ya había logrado. Son los STATUS_ID exactos de
  // los embudos 73 y 135 (verificados en Bitrix el 2026-10-18). Vacío = sin protección extra.
  stageProtegidasDerivacion: (process.env.BITRIX_STAGE_PROTEGIDAS ??
    (esCarver
      ? 'C73:EXECUTING,C73:FINAL_INVOICE,C73:UC_T3SAID,C73:UC_6VN64I,C73:UC_8Y04DB,C73:UC_6H038F,C73:UC_K8O282,C135:1,C135:2,C135:3,C135:4,C135:5,C135:6,C135:7'
      : ''))
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean),
  // Distintivo que se antepone al título de las negociaciones que el bot escala por puntaje alto,
  // para que el asesor sepa cuál mirar primero. Vacío = no se marca nada.
  marcaUrgente: process.env.BITRIX_MARCA_URGENTE ?? '🔥 URGENTE · ',
  // Etapas que cuentan como cerradas CON ÉXITO al medir el resultado del bot. "Ganada" no es solo
  // :WON — en Carver, "Pagado" es un desenlace tan bueno como "Matriculado" y vive en otra etapa.
  // Vacío = solo las :WON de cada embudo.
  stagesGanadas: (process.env.BITRIX_STAGES_GANADAS ?? '')
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean),
  embudosPropios: (process.env.BITRIX_EMBUDOS_PROPIOS ?? '')
    .split(',')
    .map((x) => x.trim())
    .filter((x) => x !== '')
    .map(Number)
    .filter((n) => Number.isFinite(n) && n >= 0),
  // EQUIPO de la marca: quiénes pueden recibir una negociación, una tarea o prestarle su nombre al bot.
  // Un asesor activo NO basta: en Carver el bot dejaba tareas y se presentaba con el nombre de
  // ejecutivos de otros equipos (Postgrados, IPG) cuando Bitrix enlazaba el chat a una ficha suya.
  // Departamentos verificados en Bitrix el 2026-10-13: 193 "Carver", 509 "Carver V1", 511 "Carver V2".
  // Vacíos = sin restricción por equipo (Postgrados, comportamiento anterior).
  equipoDepartamentos: listaNumeros(process.env.BITRIX_EQUIPO_DEPARTAMENTOS, esCarver ? [193, 509, 511] : []),
  // Personas del equipo que no están en esos departamentos. El punto de entrada (BITRIX_DERIVAR_A)
  // siempre cuenta como del equipo.
  equipoUsuarios: listaNumeros(process.env.BITRIX_EQUIPO_USUARIOS, []),
  // CHATS QUE EL BOT NO ATIENDE: si el chat no trae negociación, se busca la del contacto y se le entrega a su asesor aunque
  // ya esté cerrada (crm/entregaChat.ts, asesorParaEntregar). Sin esto, quien volvía a escribir con la negociación cerrada
  // caía en la cola, y la coordinadora lo reasignaba a mano (16-12-2026).
  // Interruptor: ENTREGA_ASESOR_ANTERIOR=false vuelve al comportamiento anterior. Sin ENTREGA_ASESORES tampoco rige.
  entregaAsesorAnterior: (process.env.ENTREGA_ASESOR_ANTERIOR ?? 'true').trim().toLowerCase() !== 'false',
  // Líneas de Open Lines donde rige. El portal es compartido y otras líneas son de otras marcas (Triple Certificación atiende
  // por la 77): ahí nada cambia. La 31 es el WhatsApp de Carver.
  entregaLineas: (process.env.ENTREGA_LINEAS ?? (esCarver ? '31' : ''))
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean),
  // Quiénes reciben el chat de una negociación CERRADA. Es una lista y no el equipo: de los departamentos de Carver pasan
  // también usuarios activos que no venden. Las abiertas siguen la regla del equipo, porque hay responsables fuera de la
  // lista con cartera viva (los del embudo de estudiantes, por ejemplo) y sus chats no deben ir a la cola.
  entregaAsesores: listaNumeros(process.env.ENTREGA_ASESORES, []),
  // Personas del equipo que no reciben chats por esta vía, ni con la negociación abierta ni con la cerrada.
  entregaExcluidos: listaNumeros(process.env.ENTREGA_EXCLUIDOS, []),
  // Días desde que se creó la negociación cerrada a partir de los cuales ya no se vuelve a su asesor. 0 = sin límite.
  entregaMaxDias: Math.max(0, Number(process.env.ENTREGA_MAX_DIAS ?? 0) || 0),
  // Reparto por turno entre ENTREGA_ASESORES de los chats sin asesor a quien volver (crm/repartoPorTurno.ts). Apagado por
  // defecto porque escribe en el CRM: crea la negociación que falta y reasigna las abiertas de alguien que ya no está activo.
  entregaPorTurno: (process.env.ENTREGA_POR_TURNO ?? 'false').trim().toLowerCase() === 'true',
  entregaEtapaNueva,
  entregaEmbudoNueva: Number(/^C(\d+):/.exec(entregaEtapaNueva)?.[1] ?? 0),
  // Solo se crea una negociación si la persona menciona una de estas palabras: hay quien escribe a esta línea por otra marca.
  entregaPalabrasNueva: (process.env.ENTREGA_PALABRAS_NUEVA ?? (esCarver ? 'carver' : ''))
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean),
  // CONTACTO DE CADA ASESOR que la coordinación entregó para dárselo a los clientes: WhatsApp, correo
  // institucional y formulario de postulación, por id de usuario de Bitrix (ver crm/contactoAsesores.ts).
  // Es una variable y no un archivo porque el repositorio es público y los números son personales.
  // Ej.: ASESORES_CONTACTO=[{"id":123,"whatsapp":"+56912345678","email":"x@carver.university","formulario":"https://…"}]
  // Vacío = el bot usa solo lo que trae la ficha de Bitrix, como antes.
  asesoresContacto: process.env.ASESORES_CONTACTO ?? '',
  // Ficha de postulación para las negociaciones cuyo responsable no tiene una propia en la lista de
  // arriba (core/fichaPostulacion.ts). Antes se usa la del punto de entrada (BITRIX_DERIVAR_A) si está
  // en ASESORES_CONTACTO. Vacío y sin esa ficha = el bot deriva sin enlace, como hasta ahora.
  fichaPostulacionDefecto: process.env.FICHA_POSTULACION_DEFECTO ?? '',
  // Leer nombre/correo/teléfono ya registrados en un LEAD (no solo en el contacto) para no volver a
  // pedirlos (hallazgo 4). Activo en Carver; Postgrados queda como estaba salvo que se active.
  datosConocidosDesdeLead: (process.env.DATOS_CONOCIDOS_DESDE_LEAD ?? (esCarver ? 'true' : 'false')).toLowerCase() === 'true',
  // ESTUDIANTES MATRICULADOS (hallazgo 10). Embudo donde cada estudiante tiene su negociación con su
  // Advisor como responsable: 107 "Advisor Carver" (verificado en Bitrix el 2026-10-13).
  estudiantesCategorias: listaNumeros(process.env.BITRIX_ESTUDIANTES_CATEGORIAS, esCarver ? [107] : []),
  // Etapas que significan "matriculado" en los embudos comerciales.
  etapasMatriculado: (process.env.BITRIX_ETAPAS_MATRICULADO ?? (esCarver ? 'C73:WON,C135:WON' : ''))
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean),
  // Dominio del correo institucional: el correo de un Advisor solo se entrega si es de este dominio.
  dominioCorreoOficial: (process.env.DOMINIO_CORREO_OFICIAL ?? (esCarver ? 'carver.university' : '')).trim().toLowerCase(),
  // IDs de usuario que NO son personas sino automatizaciones de Bitrix (robots/reglas). El caso real
  // es #45 "Resp. Autom.", que barre a RMKT las negociaciones que nadie tocó: movió 31 de las 36
  // derivaciones del piloto. Se usa para no contar ese barrido como "el asesor tomó el caso" en la
  // columna de seguimiento (ver crm/marchaBlanca.ts). Vacío = todo movimiento cuenta como humano.
  usuariosAutomaticos: (process.env.BITRIX_USUARIOS_AUTOMATICOS ?? '45')
    .split(',')
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isFinite(n) && n > 0),
  // IDs de usuario con que escribe el propio bot (dueño del webhook, usuario OAuth). Bitrix firma con
  // ellos los movimientos del bot, que no deben leerse como gestión de un asesor. Además de esta lista
  // se consulta user.current en tiempo de ejecución (crm/etapas.ts), así que normalmente basta vacía.
  usuariosBot: (process.env.BITRIX_USUARIOS_BOT ?? '')
    .split(',')
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isFinite(n) && n > 0),
  // Vigilancia de derivaciones: horas sin que nadie trabaje una negociación derivada antes de avisarle
  // al responsable por notificación interna de Bitrix. En el piloto de Postgrados, 4 de 38 casos
  // derivados fueron tomados por una persona; el resto lo barrió el robot a Remarketing sin que nadie
  // se enterara. 0 = desactivado.
  derivacionAlertaHoras: Number(process.env.DERIVACION_ALERTA_HORAS ?? 4) || 0,
  // Segundo aviso, al supervisor, si pasadas estas horas desde la derivación el caso sigue sin tomar.
  derivacionAlertaSupervisorHoras: Number(process.env.DERIVACION_ALERTA_SUPERVISOR_HORAS ?? 24) || 0,
  // Plazo más corto para los casos escalados por puntaje alto. La persona mostró interés claro y ya
  // dejó sus datos: a las cuatro horas el momento ya pasó. 0 = usar el plazo normal para todos.
  derivacionAlertaUrgenteHoras: Number(process.env.DERIVACION_ALERTA_URGENTE_HORAS ?? 1) || 0,
  // Usuario de Bitrix que recibe ese segundo aviso (0 = no escalar, solo se avisa al responsable).
  derivacionSupervisorId: Number(process.env.BITRIX_SUPERVISOR_ID ?? 0) || 0,
  // Horas sin recibir UN SOLO mensaje, en horario hábil, antes de dar la alarma. El bot de
  // Postgrados estuvo cinco días mudo sin que nadie lo notara: no falló el código ni el servidor,
  // dejó de entregar el canal de WhatsApp, y por eso nada de lo que vigilábamos se quejó. 0 = off.
  canalSilencioHoras: Number(process.env.CANAL_SILENCIO_HORAS ?? 6) || 0,
  // Líneas de Open Lines donde el bot responde. Vacía = todas (sin restricción). Permite acotar el bot
  // a un canal concreto (p. ej. Carver solo en la línea 93 de Live Chat), ignorando el resto de líneas
  // aunque Bitrix las tenga asignadas, incluidas conversaciones ya abiertas. Se compara como texto con
  // el ID de línea que trae el identificador del chat (conector|LÍNEA|...). Ver routes/botEvents.ts.
  openlinesLineasPermitidas: (process.env.OPENLINES_LINEAS_PERMITIDAS ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean),
  // Anuncios de clic a WhatsApp cuyos chats atiende el bot aunque su línea no esté en OPENLINES_LINEAS_PERMITIDAS:
  // ids de anuncio, de conjunto o de campaña de Meta, separados por coma. Vacía = ninguno. Pedido del usuario del
  // 07-12-2026, con el bot de Carver apagado: que atienda solo esas campañas. «todos» = cualquier anuncio de clic a
  // WhatsApp, también los de campañas nuevas (22-12-2026). Ver core/botPorAnuncio.ts.
  anunciosConBot: (process.env.ANUNCIOS_CON_BOT ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean),
  // Cuánto espera el primer mensaje de una sesión el aviso de Meta del anuncio, que llega por otro camino.
  anunciosConBotEsperaS: Number(process.env.ANUNCIOS_CON_BOT_ESPERA_S ?? 20) || 0,
  // Clic a WhatsApp: cuántas interacciones del cliente (sin contar el mensaje con que abre el chat) esperan antes de
  // asignarle un asesor. Mientras tanto el bot atiende el chat y la negociación queda a nombre del punto de entrada
  // (BITRIX_DERIVAR_A); a la última, la negociación vuelve al asesor que le puso Bitrix y el chat se le entrega.
  // 0 = apagado (cada chat va al asesor desde el primer mensaje, como siempre). Pedido del usuario del 16-12-2026.
  // Ver core/retencionCtwa.ts.
  ctwaInteracciones: Math.max(0, Math.floor(Number(process.env.CTWA_INTERACCIONES_ANTES_DE_ASESOR ?? 0) || 0)),
  // Solo se retiene una negociación recién nacida del chat: si es más vieja, ya la trabaja alguien y el chat sigue al dueño.
  ctwaNegociacionNuevaMin: Number(process.env.CTWA_NEGOCIACION_NUEVA_MIN ?? 60) || 60,
  // Etapa en que queda la negociación mientras el bot la retiene (p. ej. «Contactando» del embudo 73: C73:UC_KY8NN7). Bitrix la
  // deja en «Info Urgente» a los pocos segundos de nacer, y eso es para el asesor que la va a trabajar. Vacía = no se mueve.
  ctwaEtapaRetenida: (process.env.CTWA_ETAPA_RETENIDA ?? '').trim(),
  // A nombre de quién queda la negociación mientras el bot la retiene (p. ej. 45, «Resp. Autom.»). Sin la variable, el punto
  // de entrada (BITRIX_DERIVAR_A). Si el bot deriva mientras tanto, el punto de entrada la recibe: un robot no es un asesor.
  ctwaResponsableRetenida: Number(process.env.CTWA_RESPONSABLE_RETENIDA ?? 0) || 0,
  // DERIVACION_APAGADA=true: el bot no deriva ningún chat ni cambia el responsable de ninguna negociación (pedido del
  // usuario del 30-12-2026, con el bot atendiendo todo el WhatsApp de Carver hasta el 04-01-2027). Apaga:
  //  - escalar_a_humano: no entrega el chat, no reasigna, no mueve a «Derivados Bot», no crea tarea; el bot sigue
  //    atendiendo y el caso queda en la auditoría (derivacion_apagada);
  //  - el escalamiento automático por puntaje y la derivación por silencio;
  //  - la retención de clic a WhatsApp (que pone la negociación a nombre de CTWA_RESPONSABLE_RETENIDA y a la última
  //    interacción la devuelve al asesor y le entrega el chat).
  // Los avisos al responsable (promesas, pagos) siguen. Sin la variable, todo como antes.
  derivacionApagada: (process.env.DERIVACION_APAGADA ?? '').trim().toLowerCase() === 'true',
  // "Ritmo humano": antes de responder, el bot muestra "escribiendo…" y espera un tiempo ALEATORIO en
  // [min, max] segundos, para que no parezca un bot que contesta al instante. max<=0 lo desactiva
  // (responde de inmediato, como antes). Ver core/ritmoHumano.ts.
  respuestaDelayMinS: Number(process.env.RESPUESTA_DELAY_MIN_S ?? 0) || 0,
  respuestaDelayMaxS: Number(process.env.RESPUESTA_DELAY_MAX_S ?? 0) || 0,
  // Mensajes en ráfaga: antes de responder, el bot espera hasta que pasen estos segundos sin que
  // llegue otro mensaje del mismo chat, y responde todos juntos en un solo turno. 0 = cada mensaje
  // se responde por separado, como antes. Ver core/rafaga.ts.
  rafagaVentanaS: Number(process.env.RAFAGA_VENTANA_S ?? 0) || 0,
  // Si el bot quedó solo en un chat traspasado (la persona salió) y el cliente lleva estas horas
  // esperando, el bot responde lo pendiente. 0 = nunca (el bot calla hasta que la sesión se cierre,
  // como antes). Con una persona DENTRO del chat no retoma: Bitrix no deja traspasarle la sesión a un
  // bot; para eso están los avisos de AVISO_ESPERA_HORAS. Ver ai/retomarChat.ts.
  retomarChatHoras: Number(process.env.RETOMAR_CHAT_HORAS ?? 0) || 0,
  // Si el bot DERIVÓ (escalar_a_humano o por puntaje), nadie del equipo escribió en el chat en estas
  // horas y el bot sigue solo en él, se reactivan los recordatorios. Corre dentro del mismo barrido
  // que RETOMAR_CHAT_HORAS, así que necesita que esa esté encendida. Carver, 03-11-2026: 8 leads con
  // puntaje alto pasaron 24 h sin que nadie los tomara, con los recordatorios apagados. 0 = nunca.
  reactivarSinTomarHoras: Number(process.env.REACTIVAR_SIN_TOMAR_HORAS ?? (esCarver ? 4 : 0)) || 0,
  // Si el cliente espera estas horas en un chat con una persona del equipo dentro (porque escribió y
  // nadie le contestó, o porque el bot se lo derivó y nadie le escribió), se avisa por notificación
  // de Bitrix a las personas del chat y a BITRIX_SUPERVISOR_ID. Carver, 05-11-2026: cuatro clientes
  // pasaron más de 20 h sin respuesta en chats así. Ver ai/avisoEspera.ts. 0 = nunca.
  avisoEsperaHoras: Number(process.env.AVISO_ESPERA_HORAS ?? (esCarver ? 2 : 0)) || 0,
  // Segundo aviso, a estas horas del último mensaje del cliente, cuando quedan pocas de la ventana de
  // 24 h de WhatsApp. Por encima de 23 no sale nunca. 0 = sin segundo aviso.
  avisoEsperaEscalarHoras: Number(process.env.AVISO_ESPERA_ESCALAR_HORAS ?? 20) || 0,
  // Quién recibe ese segundo aviso. Vacío = quienes reciben el control diario (CONTROL_DIARIO_USUARIOS).
  avisoEsperaUsuarios: (process.env.AVISO_ESPERA_USUARIOS ?? '')
    .split(',')
    .map((x) => Number(x.trim()))
    .filter((n) => Number.isFinite(n) && n > 0),
  // Modo internacional (core/internacional.ts): el programa que se ofrece fuera de Latinoamérica por el
  // MISMO número de WhatsApp, sin asesores. Entra quien escribe desde uno de estos prefijos de país o
  // menciona una de estas palabras (el texto que el anuncio deja escrito). Viven acá y no en el repo
  // porque nombran un programa que todavía no se lanza. Sin prefijos ni palabras, el modo no existe.
  internacionalPrefijos: (process.env.INTERNACIONAL_PREFIJOS ?? '')
    .split(',')
    .map((x) => x.trim())
    .filter((x) => /^\+\d{1,4}$/.test(x)),
  internacionalPalabras: (process.env.INTERNACIONAL_PALABRAS ?? '')
    .split(',')
    .map((x) => x.trim())
    .filter((x) => x.length >= 3),
  // Quiénes reciben los avisos de ese modo (pagos informados, casos que el bot no puede resolver). Sin
  // nadie, BITRIX_SUPERVISOR_ID.
  internacionalAvisarA: (process.env.INTERNACIONAL_AVISAR_A ?? '')
    .split(',')
    .map((x) => Number(x.trim()))
    .filter((n) => Number.isFinite(n) && n > 0),
  // Negociación para quien entra a ese modo sin tener una en el embudo (pedido del usuario, 13-11-2026,
  // por el anuncio de India en Meta): la etapa donde se crea —"C73:UC_173429" es la etapa «Carver» del
  // embudo Carver (73)—, el responsable (vacío = el primero de INTERNACIONAL_AVISAR_A) y el nombre del
  // programa para el título y el campo de programa. Etapa vacía = no se crea nada.
  internacionalEtapaNegociacion: (process.env.INTERNACIONAL_ETAPA_NEGOCIACION ?? (esCarver ? 'C73:UC_173429' : '')).trim(),
  internacionalResponsable: Number(process.env.INTERNACIONAL_RESPONSABLE ?? '') || 0,
  internacionalPrograma: (process.env.INTERNACIONAL_PROGRAMA ?? '').trim(),
  // Quiénes ven la sección «Conversaciones India» del panel (routes/panelInternacional.ts), traducidas al
  // español. Más restringida que PANEL_EDITORES a pedido del usuario (14-11-2026): él (4173) e Ignacio
  // (1313). Además tienen que ser editores del panel.
  panelConversacionesInternacionales: (process.env.PANEL_CONVERSACIONES_INTERNACIONALES ?? (esCarver ? '4173,1313' : ''))
    .split(',')
    .map((x) => Number(x.trim()))
    .filter((n) => Number.isInteger(n) && n > 0),
  // Asesores (id de Bitrix) que atienden sus negociaciones sin el bot: si es el responsable, el bot no
  // le escribe a ese cliente y le entrega el chat (crm/asesorSinBot.ts). Vacío = nadie.
  asesoresSinBot: (process.env.ASESORES_SIN_BOT ?? '')
    .split(',')
    .map((x) => Number(x.trim()))
    .filter((n) => Number.isFinite(n) && n > 0),
  // Comprobación horaria de que los DOS caminos hacia Bitrix siguen vivos (webhook y OAuth). El
  // OAuth de Postgrados llevaba días sin poder renovarse y nada lo decía: las conversaciones
  // andaban, pero todo lo proactivo fallaba en silencio.
  vigilarSalud: (process.env.VIGILAR_SALUD ?? 'true').toLowerCase() !== 'false',
  // Umbrales del repunte de fallas de envío. Con poco volumen no significan nada: 1 de 1 es ruido.
  enviosTasaFallaAlerta: Number(process.env.ENVIOS_TASA_FALLA_ALERTA ?? 25) || 25,
  enviosMinimoParaAlertar: Number(process.env.ENVIOS_MINIMO_ALERTA ?? 10) || 10,
  // Modo copiloto: el bot redacta y el asesor envía. El cliente no recibe nada automático. Ataca el
  // problema de las derivaciones sin tomar por el lado contrario: en vez de pedirle trabajo al
  // asesor, entregárselo medio hecho. Apagado por defecto — cambia el comportamiento visible.
  copilotoActivo: (process.env.COPILOTO_ACTIVO ?? '').toLowerCase() === 'true',
  // Embudos donde aplica. Vacío = todos (con COPILOTO_ACTIVO=true).
  copilotoCategorias: (process.env.COPILOTO_CATEGORIAS ?? '')
    .split(',')
    .map((x) => x.trim())
    .filter((x) => x !== '')
    .map(Number)
    .filter((n) => Number.isFinite(n) && n >= 0),
  // A quién van los borradores. 0 = al responsable de cada negociación.
  copilotoDestino: Number(process.env.COPILOTO_DESTINO ?? 0) || 0,
  // Hasta cuándo se consideran vigentes los precios y condiciones (YYYY-MM-DD). Pasada esa fecha el
  // bot sigue cotizando pero entrega el valor como referencia y ofrece confirmarlo. Vacío = sin
  // caducidad, que es el comportamiento anterior. Se actualiza cada vez que la dirección revalida.
  condicionesVigenciaHasta: process.env.CONDICIONES_VIGENCIA_HASTA ?? '',
  // Revisión automática de las conversaciones del día (ai/revisionDiaria.ts): hora de Chile a la que
  // corre. Todos los defectos del piloto se encontraron porque alguien leyó una conversación y notó
  // algo raro; nadie lee 70 al día. -1 = desactivada.
  revisionDiariaHora: process.env.REVISION_DIARIA_HORA ? Number(process.env.REVISION_DIARIA_HORA) : 22,
  // Tope de conversaciones por revisión: acota el costo (son llamadas al clasificador) y el tiempo.
  revisionMaxConversaciones: Number(process.env.REVISION_MAX_CONVERSACIONES ?? 40) || 40,
  // Control diario de cierre (ai/controlDiario.ts): al terminar la revisión diaria, manda a estas
  // personas cómo cerró el bot en las últimas 24 h, qué falló y qué cambiar para convertir más.
  // Llega a la hora de la revisión (REVISION_DIARIA_HORA). Vacío = no se manda a nadie.
  controlDiarioDestinatarios: (process.env.CONTROL_DIARIO_USUARIOS ?? '')
    .split(',')
    .map((x) => Number(x.trim()))
    .filter((n) => Number.isFinite(n) && n > 0),
  // Resumen semanal empujado a Bitrix (ai/resumenSemanal.ts). El panel existe y está completo, pero
  // hay que acordarse de abrirlo: esto manda las cinco líneas que importan adonde la gente ya mira.
  // Vacío = no se manda a nadie.
  resumenSemanalDestinatarios: (process.env.RESUMEN_SEMANAL_USUARIOS ?? '')
    .split(',')
    .map((x) => Number(x.trim()))
    .filter((n) => Number.isFinite(n) && n > 0),
  resumenSemanalDia: Number(process.env.RESUMEN_SEMANAL_DIA ?? 1), // 0 = domingo, 1 = lunes
  resumenSemanalHora: Number(process.env.RESUMEN_SEMANAL_HORA ?? 9), // hora de Chile
  // Primer contacto con los leads que entraron y nunca escribieron (crm/primerContacto.ts). En el
  // piloto entraron ~800 y el bot conversó con 81: los otros dejaron sus datos y nadie volvió a
  // hablarles. APAGADO por defecto y a propósito: escribir primero necesita plantilla aprobada por
  // Meta, una decisión de volumen y claridad sobre el consentimiento con que se recogieron los datos.
  primerContactoActivo: (process.env.PRIMER_CONTACTO_ACTIVO ?? '').toLowerCase() === 'true',
  // Una o varias plantillas separadas por coma. Con varias se reparten entre los destinatarios para
  // comparar cuál obtiene más respuestas — el único número del caso de negocio que no se puede
  // calcular de antemano. Se mantiene el nombre en singular por compatibilidad.
  primerContactoPlantillas: (process.env.PRIMER_CONTACTO_PLANTILLA ?? '')
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean),
  primerContactoIdioma: process.env.PRIMER_CONTACTO_IDIOMA ?? 'es',
  primerContactoDias: Number(process.env.PRIMER_CONTACTO_DIAS ?? 7) || 7,
  primerContactoMaxDiario: Number(process.env.PRIMER_CONTACTO_MAX_DIARIO ?? 50) || 0,
  // Prefijo que se asume para un número guardado SIN código de país. Vacío = descartarlo en vez de
  // adivinar: en una marca internacional, asumir el país manda el mensaje a un desconocido.
  primerContactoPrefijoPais: process.env.PRIMER_CONTACTO_PREFIJO_PAIS ?? '+56',
  // Hora de Chile a la que sale la tanda diaria.
  primerContactoHora: Number(process.env.PRIMER_CONTACTO_HORA ?? 10),
  // Reactivación de conversaciones frías: gente que SÍ habló con el bot y se apagó. Pasadas las 24
  // horas de la última interacción WhatsApp no deja texto libre, así que necesita plantilla igual
  // que el primer contacto. Apagada por defecto, por los mismos motivos.
  reactivacionActiva: (process.env.REACTIVACION_ACTIVA ?? '').toLowerCase() === 'true',
  reactivacionPlantillas: (process.env.REACTIVACION_PLANTILLA ?? '')
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean),
  reactivacionDiasMin: Number(process.env.REACTIVACION_DIAS_MIN ?? 3) || 3,
  reactivacionDiasMax: Number(process.env.REACTIVACION_DIAS_MAX ?? 45) || 45,
  reactivacionMaxDiario: Number(process.env.REACTIVACION_MAX_DIARIO ?? 30) || 0,
  reactivacionHora: Number(process.env.REACTIVACION_HORA ?? 11),
  // Seguimiento con plantilla del modo internacional (crm/seguimientoPlantillasInternacional.ts): a quien dejó
  // sus datos en el formulario, recibió la primera plantilla y no contestó, se le escribe de nuevo con otra
  // plantilla de categoría UTILIDAD. La de marketing no sirve: Meta la rechaza con el error 131049 en casi
  // todo India. Apagado por defecto. PLANTILLAS son los ids de ChatApp de las de seguimiento, en orden; HORAS,
  // cuánto esperar tras el último mensaje nuestro antes de cada una; ETAPA, la etapa de las negociaciones de
  // quien aún no contesta; TITULO, un trozo del título que dejó el formulario (la etapa la comparten las negociaciones
  // de Chile); DIAS_MAX, hasta cuántos días después de crearse la negociación se insiste.
  internacionalSeguimientoActivo: (process.env.INTERNACIONAL_SEGUIMIENTO_ACTIVO ?? '').toLowerCase() === 'true',
  internacionalSeguimientoPlantillas: (process.env.INTERNACIONAL_SEGUIMIENTO_PLANTILLAS ?? '')
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean),
  internacionalSeguimientoHoras: (process.env.INTERNACIONAL_SEGUIMIENTO_HORAS ?? '20,48')
    .split(',')
    .map((x) => Number(x.trim()))
    .filter((n) => Number.isFinite(n) && n > 0),
  internacionalSeguimientoEtapa: (process.env.INTERNACIONAL_SEGUIMIENTO_ETAPA ?? '').trim(),
  internacionalSeguimientoTitulo: (process.env.INTERNACIONAL_SEGUIMIENTO_TITULO ?? '').trim(),
  internacionalSeguimientoDiasMax: Number(process.env.INTERNACIONAL_SEGUIMIENTO_DIAS_MAX ?? 7) || 7,
  internacionalSeguimientoMaxDiario: Number(process.env.INTERNACIONAL_SEGUIMIENTO_MAX_DIARIO ?? 30) || 0,
  // Orden de los parámetros de la plantilla, separados por coma. Tokens: nombre, asesor, programa,
  // organizacion. Cada plantilla aprobada tiene su propio orden de {{n}}, así que esto es
  // configuración: cambiar de plantilla no debería obligar a tocar el código.
  primerContactoParams: (process.env.PRIMER_CONTACTO_PARAMS ?? 'nombre,programa')
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean),
  // ChatApp: el proveedor por el que entra y sale el WhatsApp de Carver (conector WACA de Canales
  // Abiertos). Un mensaje proactivo DEBE salir por el mismo número que escucha el bot; si sale por
  // otro, la persona responde donde nadie la lee.
  chatappEmail: process.env.CHATAPP_EMAIL ?? '',
  chatappPassword: process.env.CHATAPP_PASSWORD ?? '',
  chatappAppId: process.env.CHATAPP_APP_ID ?? '',
  chatappLicenseId: Number(process.env.CHATAPP_LICENSE_ID ?? 0) || 0,
  // Prefijos de país a los que SÍ se puede escribir, separados por coma (ej. "+56,+57,+593").
  // Vacío = sin restricción. Existe porque el CRM trae números mal cargados: en la muestra de
  // Carver apareció un "+94859…" que es un chileno al que le falta el 56, y con ese prefijo el
  // mensaje habría salido a Sri Lanka — y se habría pagado. Un número fuera de la lista se descarta.
  primerContactoPaises: (process.env.PRIMER_CONTACTO_PAISES ?? '')
    .split(',')
    .map((x) => x.trim())
    .filter((x) => /^\+\d{1,4}$/.test(x))
    .sort((a, b) => b.length - a.length), // más largo primero: +593 debe ganarle a +59
  // Ojo con el orden: acá el 0 es un embudo VÁLIDO de Bitrix, así que no se puede descartar como en
  // las otras listas. Hay que quitar las cadenas vacías ANTES de convertir, o un valor sin definir
  // deja [0] y el filtro termina pidiendo las negociaciones del embudo equivocado.
  primerContactoCategorias: (process.env.PRIMER_CONTACTO_CATEGORIAS ?? '')
    .split(',')
    .map((x) => x.trim())
    .filter((x) => x !== '')
    .map(Number)
    .filter((n) => Number.isFinite(n) && n >= 0),
  // Precio Anthropic por millón de tokens (USD) para estimar costo en el panel (0 = no mostrar).
  costInPerMtok: Number(process.env.ANTHROPIC_COST_IN_PER_MTOK ?? 0),
  costOutPerMtok: Number(process.env.ANTHROPIC_COST_OUT_PER_MTOK ?? 0),
  // Gasto real de Railway del mes (USD) para la tabla "Costos mensuales estimados" del piloto — a
  // diferencia del de Claude, no hay API para leerlo solo: se actualiza a mano desde el panel de
  // uso de Railway (Project → Usage) cada vez que se quiera refrescar el reporte. Vacío = no mostrar.
  costoUsdRailway: process.env.COSTO_USD_RAILWAY ? Number(process.env.COSTO_USD_RAILWAY) : null,
  // Fecha a la que corresponde ese gasto (YYYY-MM-DD). Railway no expone el costo por API, así que
  // el número se carga a mano y envejece sin aviso: el panel mostró 0,71 de principios de septiembre
  // durante más de un mes como si fuera el gasto actual. Mostrando la fecha, quien lo lee sabe qué
  // tan viejo es.
  costoUsdRailwayFecha: process.env.COSTO_USD_RAILWAY_FECHA ?? '',

  // ── Fase 2: Agente de voz (Vapi + Twilio + registro en telefonía Bitrix) ──
  // Vapi corre la conversación (STT/TTS/barge-in + Claude) y llama a nuestro backend por webhooks.
  vapiApiKey: process.env.VAPI_API_KEY ?? '', // API key privada de Vapi (para outbound / setup)
  vapiAssistantId: process.env.VAPI_ASSISTANT_ID ?? '',
  vapiPhoneNumberId: process.env.VAPI_PHONE_NUMBER_ID ?? '', // número (BYO Twilio) importado a Vapi
  vapiSecret: process.env.VAPI_SECRET ?? '', // server.secret: Vapi lo envía en header x-vapi-secret
  // ── WhatsApp Calling (patrón callback) ──
  // Phone-number de Vapi del trunk BYO de WhatsApp (0e5c23be → credential 68a49314 → SBC → wa.meta.vc).
  // Se usa para DEVOLVER la llamada al usuario que llamó por WhatsApp (la entrante no se puede atender
  // directo por un límite de media de Vapi; ver Arquitectura-WhatsApp-Calling). Vacío = usa vapiPhoneNumberId.
  vapiWhatsappPhoneNumberId:
    process.env.VAPI_WHATSAPP_PHONE_NUMBER_ID ?? '0e5c23be-a872-4556-bdbf-fc09309b00e7',
  // Secreto dedicado que el SBC Asterisk envía (?secret=) al golpear /whatsapp/inbound-call para
  // gatillar el callback. Menor privilegio: NO reutilizamos VAPI_SECRET en la VM. Fail-closed en prod.
  whatsappCallbackSecret: process.env.WHATSAPP_CALLBACK_SECRET ?? '',
  // Registro de la llamada en el CRM de Bitrix (telephony.externalCall.*):
  voiceUserId: Number(process.env.BITRIX_TELEPHONY_USER_ID ?? 0), // usuario Bitrix "dueño" de las llamadas
  voiceLineNumber: process.env.BITRIX_TELEPHONY_LINE ?? '', // nº de línea externa (opcional)
  // Destino de derivación a humano cuando no hay asesor asignado (número PSTN o SIP URI).
  voiceTransferFallback: process.env.VOICE_TRANSFER_FALLBACK ?? '',

  // ── Acciones de "lead caliente" cuando el agente de voz capta interés en un programa ──
  // Etapa a la que mover el Deal, por embudo: {"1":"C1:UC_XXX","3":"C3:UC_YYY"}.
  // Si no está, cae a config.stageMap[cat].alto (el mismo de scoring alto).
  voiceStageMap: parseSimpleStageMap(process.env.VOICE_STAGE_MAP),
  voiceStageInteresado: process.env.VOICE_STAGE_INTERESADO ?? '', // fallback de un solo embudo
  // Minutos de plazo (DEADLINE) de la tarea al asesor. Default 15.
  voiceTaskMinutes: Number(process.env.VOICE_TASK_MINUTES ?? 15),
  // Asesor por defecto para la tarea si el Deal no tiene responsable (o es un lead nuevo). 0 = no crear.
  voiceTaskUserId: Number(process.env.VOICE_TASK_FALLBACK_USER ?? 0),

  // Allowlist de orígenes permitidos para POST /webchat/message (defensa anti-abuso; ver ALT-Alta-2
  // de la auditoría). Vacío = sin restricción (comportamiento previo). Incluye siempre el propio
  // BASE_URL (el widget se sirve desde aquí mismo), más los que se agreguen en WEBCHAT_ALLOWED_ORIGINS.
  webchatAllowedOrigins: Array.from(
    new Set(
      [
        ...(process.env.BASE_URL ? [originOf(process.env.BASE_URL)] : []),
        ...(process.env.WEBCHAT_ALLOWED_ORIGINS ?? '').split(',').map((s) => s.trim()),
      ].filter(Boolean),
    ),
  ),

  // ── M4: canales Instagram/Messenger (Meta Graph API) ──
  // Verificación del webhook (handshake GET, hub.verify_token) — cualquier string que definas al suscribir el webhook en Meta.
  metaVerifyToken: process.env.META_VERIFY_TOKEN ?? '',
  // App Secret de la app de Meta: firma cada POST del webhook (X-Hub-Signature-256); verifica su origen.
  metaAppSecret: process.env.META_APP_SECRET ?? '',
  // Page Access Token (con scopes pages_messaging + instagram_basic + instagram_manage_messages):
  // se usa para enviar la respuesta por la Send API, tanto a Messenger como a Instagram.
  metaPageAccessToken: process.env.META_PAGE_ACCESS_TOKEN ?? '',
};
