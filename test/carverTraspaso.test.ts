import { test, mock } from 'node:test';
import assert from 'node:assert/strict';

// Punto de entrada de mensajes (routes/botEvents.ts) con el traspaso por sesión de Carver. Caso real
// del piloto (chat del 12-oct-2026): el bot derivó de madrugada, un asesor tomó el chat y conversó con
// el cliente, y 12 horas después el bot volvió a contestar en LA MISMA sesión de Open Lines —el
// estado que lo silenciaba vive 6 h—, hablando como ese asesor y nombrándolo en tercera persona.
process.env.MARCA = 'carver';
process.env.NODE_ENV = 'test';
process.env.REDIS_URL = '';
process.env.BITRIX_BOT_ID = '800185';
// El horario de asesores se prueba aparte (horarioAsesores.test.ts). Acá se desactiva para que
// estas pruebas no dependan de la hora a la que se ejecuten.
process.env.HORARIO_ASESORES_ACTIVO = 'false';

const llamadas: Array<{ method: string; params: any }> = [];
/** Quien responde a user.get. Vacio = el remitente es el cliente, no un empleado del portal. */
let usuarioDelPortal: any[] = [];
/** Participantes del chat de Open Lines. Por defecto solo el bot y el cliente (que entra como
 *  externo): nadie recogió la conversación. */
let participantes: any[] = [
  { id: 800185, bot: true, name: 'Carver University' },
  { id: 767389, extranet: true, name: 'cliente' },
];
/** entity_id que devuelve im.dialog.get (conector|LÍNEA|teléfono|user); vacío por defecto. */
let dialogEntityId = '';
/** Lo que devuelve crm.deal.get (embudo y responsable); vacío = negociación sin datos. */
let negociacion: any = {};
/** Lo que devuelve crm.deal.list: la negociación que salió de un lead o de un contacto. */
let negociacionesListadas: any[] = [];
/** Lo que devuelve crm.lead.get: un lead recién creado queda a nombre del bot. */
let prospecto: any = {};
/** Negociaciones del CRM para las pruebas que dependen del filtro de crm.deal.list; null = usa negociacionesListadas. */
let dealsDelCrm: any[] | null = null;
/** Método de Bitrix que falla, con su error; null = ninguno. */
let falla: { metodo: string; error: string } | null = null;
/** Usuarios que ya no están activos, y contactos que Bitrix devuelve por teléfono. */
let inactivos: number[] = [];
let contactosDelTelefono: number[] = [];
const esDe = (filtro: any, valor: any) => !filtro || [filtro].flat().includes(Number(valor));
const crm = async (method: string, params: any, auth?: any) => {
  llamadas.push({ method, params, auth });
  if (falla?.metodo === method) throw new Error(`Bitrix ${method}: ${falla.error}`);
  if (method === 'crm.deal.list' && dealsDelCrm) {
    const f = params.filter;
    return dealsDelCrm
      .filter((d) => esDe(f.LEAD_ID, d.LEAD_ID) && esDe(f.CONTACT_ID, d.CONTACT_ID))
      .filter((d) => f.CATEGORY_ID.includes(Number(d.CATEGORY_ID)) && (!f.CLOSED || d.CLOSED === f.CLOSED))
      .sort((a, b) => Number(b.ID) - Number(a.ID));
  }
  if (method === 'crm.deal.get' && dealsDelCrm?.some((d) => Number(d.ID) === params.id)) return dealsDelCrm.find((d) => Number(d.ID) === params.id);
  if (method === 'crm.duplicate.findbycomm') return { CONTACT: contactosDelTelefono };
  if (method === 'crm.deal.add') return 9900;
  if (method === 'user.get' && inactivos.includes(Number(params.ID))) return [{ ...usuarioDelPortal[0], ACTIVE: false }];
  if (method === 'user.get') return dealsDelCrm && ['767389', '800185'].includes(String(params.ID)) ? [] : usuarioDelPortal; // quien escribe y el bot
  if (method === 'im.dialog.users.list') return participantes;
  if (method === 'im.dialog.get') return { entity_id: dialogEntityId };
  if (method === 'crm.deal.get') return negociacion;
  if (method === 'crm.deal.list') return negociacionesListadas;
  if (method === 'crm.lead.get') return prospecto;
  return {};
};
mock.module('../src/bitrix/client.ts', {
  namedExports: {
    callBitrix: crm,
    callCrm: crm,
    callBitrixEnvelope: async () => ({ result: {} }),
    callCrmEnvelope: async () => ({ result: [], total: 0, next: null }),
    callWebhook: async () => ({}),
  },
});
const auditorias: any[] = [];
mock.module('../src/obs/audit.ts', { namedExports: { audit: async (e: any) => void auditorias.push(e) } });
let turnos = 0;
/** Lo que recibió el motor en cada turno: con una ráfaga, todos los mensajes juntos. */
let textosDeTurno: any[] = [];
/** Lo que el motor deja marcado en el contexto del turno, como hace escalar_a_humano al derivar. */
let marcarEnContexto: Record<string, unknown> = {};
mock.module('../src/ai/agentLoop.ts', {
  namedExports: {
    runAgentTurn: async (ctx: any, texto: any) => {
      turnos++;
      textosDeTurno.push(texto);
      Object.assign(ctx, marcarEnContexto);
      return 'respuesta del bot';
    },
  },
});
mock.module('../src/ai/scoring.ts', { namedExports: { procesarScoring: async () => {}, evaluarAlTraspaso: async () => {} } });

const { botMessageHandler } = await import('../src/routes/botEvents');
const { marcarTraspaso } = await import('../src/session');
const { setInstallAuth } = await import('../src/store');

const evento = (msgId: number, sesion: string) => ({
  body: {
    event: 'ONIMBOTMESSAGEADD',
    auth: { access_token: 'tok', domain: 'test.bitrix24.com' },
    data: {
      BOT: { 800185: {} },
      PARAMS: {
        DIALOG_ID: 'chat1501721',
        CHAT_ID: '1501721',
        MESSAGE: 'Me puede llamar alguien?',
        MESSAGE_ID: msgId,
        FROM_USER_ID: '767389',
        CHAT_ENTITY_TYPE: 'LINES',
        CHAT_ENTITY_DATA_1: `Y|DEAL|3482325|N|N|${sesion}|1791755708|0|0|0`,
        CHAT_ENTITY_DATA_2: 'LEAD|0|COMPANY|0|CONTACT|3029427|DEAL|3482325',
      },
    },
  },
  query: {},
});
const res = { status: () => ({ json: () => {} }) } as any;
const esperar = async (cond: () => boolean) => {
  for (let i = 0; i < 100 && !cond(); i++) await new Promise((r) => setTimeout(r, 20));
};

test('con la sesión traspasada a una persona, el bot NO responde, aunque hayan pasado más de 6 h', async () => {
  await marcarTraspaso('chat1501721', '1233711', 'escalado');
  botMessageHandler(evento(1, '1233711') as any, res);
  await esperar(() => auditorias.some((a) => a.type === 'bot_en_silencio'));
  assert.equal(turnos, 0, 'no corrió el motor');
  assert.equal(llamadas.filter((c) => c.method === 'imbot.message.add').length, 0, 'no envió nada al cliente');
  assert.ok(auditorias.some((a) => a.type === 'bot_en_silencio' && a.detail.motivo === 'escalado'));
});

test('en una sesión NUEVA de Open Lines, el bot vuelve a atender', async () => {
  botMessageHandler(evento(2, '1299999') as any, res);
  await esperar(() => turnos > 0 && llamadas.some((c) => c.method === 'imbot.message.add'));
  assert.equal(turnos, 1);
  assert.equal(llamadas.filter((c) => c.method === 'imbot.message.add').length, 1);
});

test('cerrada la conversación derivada, el bot retoma en la sesión nueva sin esperar las 6 h del estado en memoria', async () => {
  // Caso real del 31-10-2026: conversaciones derivadas un sábado se cerraron para devolvérselas al bot,
  // pero el estado de 6 h lo seguía callando aunque Bitrix ya hubiera abierto otra sesión.
  const { saveSession } = await import('../src/session');
  await saveSession('chat-cerrado', { clientId: '767389', humanTookOver: true });
  await marcarTraspaso('chat-cerrado', '1400001', 'auto_escalado');
  turnos = 0;
  auditorias.length = 0;
  const conDialogo = (msgId: number, sesion: string) => {
    const e: any = evento(msgId, sesion);
    e.body.data.PARAMS.DIALOG_ID = 'chat-cerrado';
    return e;
  };
  botMessageHandler(conDialogo(90, '1400001') as any, res);
  await esperar(() => auditorias.some((a) => a.type === 'bot_en_silencio'));
  assert.equal(turnos, 0, 'en la MISMA sesión derivada sigue callado');
  botMessageHandler(conDialogo(91, '1400002') as any, res);
  await esperar(() => turnos > 0);
  assert.equal(turnos, 1, 'en la sesión nueva vuelve a atender');
});

// ── El asesor escribe PRIMERO ────────────────────────────────────────────────────────────────────
// Es lo habitual cuando toma un lead: saluda el. Antes el bot solo ignoraba ese mensaje sin anotar
// que habia alguien atendiendo, asi que volvia a meterse apenas el cliente contestaba.
const eventoDe = (msgId: number, sesion: string, fromUser: string, dialogo: string) => {
  const e: any = evento(msgId, sesion);
  e.body.data.PARAMS.FROM_USER_ID = fromUser;
  e.body.data.PARAMS.DIALOG_ID = dialogo;
  e.body.data.PARAMS.MESSAGE = 'Hola, soy su asesor, lo acompano con su postulacion';
  return e;
};

test('si el asesor escribe primero, el bot se retira y NO contesta al cliente', async () => {
  usuarioDelPortal = [{ ID: '479681', NAME: 'Yhoselin', LAST_NAME: 'Vilca', EMAIL: 'y@carver.university', ACTIVE: true, UF_DEPARTMENT: [193] }];
  turnos = 0;
  llamadas.length = 0;
  auditorias.length = 0;

  botMessageHandler(eventoDe(10, '1300001', '479681', 'chat-asesor-primero') as any, res);
  await esperar(() => auditorias.some((a) => a.type === 'operator_msg'));
  assert.ok(auditorias.some((a) => a.type === 'operator_msg' && a.detail.asesorDelEquipo === true));

  // Ahora contesta el cliente: el bot ya no debe meterse.
  usuarioDelPortal = [];
  botMessageHandler(eventoDe(11, '1300001', '767389', 'chat-asesor-primero') as any, res);
  await esperar(() => auditorias.some((a) => a.type === 'bot_en_silencio'));
  assert.equal(turnos, 0, 'el motor no corrio');
  assert.equal(llamadas.filter((c) => c.method === 'imbot.message.add').length, 0, 'no le escribio al cliente');
});

test('un mensaje del usuario del webhook NO cuenta como asesor atendiendo', async () => {
  // Si cualquier empleado callara al bot, un mensaje automatico lo dejaria mudo sin que nadie haya
  // tomado el caso. Solo cuenta un asesor valido del equipo.
  usuarioDelPortal = [{ ID: '4173', NAME: 'Webhook', LAST_NAME: 'Admin', EMAIL: 'admin@uautonoma.cl', ACTIVE: true, UF_DEPARTMENT: [7] }];
  turnos = 0;
  llamadas.length = 0;
  auditorias.length = 0;

  botMessageHandler(eventoDe(20, '1300002', '4173', 'chat-webhook-primero') as any, res);
  await esperar(() => auditorias.some((a) => a.type === 'operator_msg'));
  assert.ok(auditorias.some((a) => a.type === 'operator_msg' && a.detail.asesorDelEquipo === false));

  usuarioDelPortal = [];
  botMessageHandler(eventoDe(21, '1300002', '767389', 'chat-webhook-primero') as any, res);
  await esperar(() => turnos > 0);
  assert.equal(turnos, 1, 'el bot sigue atendiendo: nadie tomo el caso de verdad');
});

// ── Una persona recoge la conversación desde Bitrix ──────────────────────────────────────────────
// Caso real, deal #3649251 del 15-oct-2026: la asesora se unió al chat a las 13:11, lo recogió a las
// 13:12 y escribió a las 13:13. A las 13:35 el cliente respondió y el bot contestó por encima.
// Bitrix NO le entrega al bot los mensajes de los operadores, así que entre su último turno y el del
// cliente, para el bot no había pasado nada. Lo que sí puede ver es quién está dentro del chat.
test('si una persona está dentro del chat, el bot NO responde aunque nunca haya visto su mensaje', async () => {
  const { _limpiarCacheOperadores } = await import('../src/crm/operadorEnChat');
  _limpiarCacheOperadores();
  turnos = 0;
  llamadas.length = 0;
  auditorias.length = 0;
  participantes = [
    { id: 800185, bot: true, name: 'Carver University' },
    { id: 767389, extranet: true, name: 'cliente' },
    { id: 536133, name: 'Valezka Hernández' }, // se unió y recogió la conversación
  ];

  botMessageHandler(eventoDe(30, '1400001', '767389', 'chat-con-operador') as any, res);
  await esperar(() => auditorias.some((a) => a.type === 'operator_msg'));
  assert.ok(auditorias.some((a) => a.type === 'operator_msg' && a.detail.motivo === 'operador_en_el_chat'));
  assert.equal(turnos, 0, 'el motor no corrió');
  assert.equal(llamadas.filter((c) => c.method === 'imbot.message.add').length, 0, 'no le escribió al cliente');

  participantes = participantes.slice(0, 2);
  _limpiarCacheOperadores();
});

test('con solo el bot y el cliente en el chat, el bot atiende normalmente', async () => {
  const { _limpiarCacheOperadores } = await import('../src/crm/operadorEnChat');
  _limpiarCacheOperadores();
  turnos = 0;
  llamadas.length = 0;
  participantes = [
    { id: 800185, bot: true, name: 'Carver University' },
    { id: 767389, extranet: true, name: 'cliente' },
  ];
  botMessageHandler(eventoDe(31, '1400002', '767389', 'chat-sin-operador') as any, res);
  await esperar(() => turnos > 0);
  assert.equal(turnos, 1);
  _limpiarCacheOperadores();
});

test('si Bitrix no responde la lista de participantes, el bot atiende igual', async () => {
  // Fail-open a propósito: dejar mudo al bot por una consulta fallida es peor que una respuesta de
  // más, porque el cliente se queda esperando a nadie.
  const { hayOperadorEnElChat, _limpiarCacheOperadores } = await import('../src/crm/operadorEnChat');
  _limpiarCacheOperadores();
  const original = participantes;
  participantes = null as any;
  assert.equal(await hayOperadorEnElChat('1400003', { domain: 'x', access_token: 'y' } as any), false);
  participantes = original;
  _limpiarCacheOperadores();
});

// ── Horario de asesores: callar NO basta ─────────────────────────────────────────────────────────
// El canal quedó configurado con "No transferir" (WELCOME_BOT_TIME 0), así que si el bot recibe la
// conversación y no hace nada, nadie la recibe después: la persona espera para siempre. Antes había
// un respaldo de 600 segundos; ya no.
test('en horario de asesores el bot ENTREGA la sesión a la cola, no solo calla', async () => {
  const { config } = await import('../src/config');
  const antes = { act: config.horarioAsesoresActivo, ini: config.horarioAsesoresInicio, fin: config.horarioAsesoresFin, dias: config.horarioAsesoresDias };
  // Se fuerza "siempre hay asesores" para que la prueba no dependa de la hora en que se ejecute.
  config.horarioAsesoresActivo = true;
  config.horarioAsesoresInicio = '00:00';
  config.horarioAsesoresFin = '24:00';
  config.horarioAsesoresDias = [0, 1, 2, 3, 4, 5, 6];
  turnos = 0;
  llamadas.length = 0;
  auditorias.length = 0;

  botMessageHandler(eventoDe(40, '1500001', '767389', 'chat-horario') as any, res);
  await esperar(() => auditorias.some((a) => a.type === 'bot_en_silencio'));

  assert.equal(turnos, 0, 'el bot no responde');
  assert.equal(llamadas.filter((c) => c.method === 'imbot.message.add').length, 0, 'no le escribe al cliente');
  const entrega = llamadas.find((c) => c.method === 'imopenlines.bot.session.operator');
  assert.ok(entrega, 'entrega la sesión a la cola para que la tome un asesor');
  const a = auditorias.find((x) => x.type === 'bot_en_silencio' && x.detail.motivo === 'horario_asesores');
  assert.ok(a, 'queda auditado');
  assert.equal(a.detail.entregada, true);

  Object.assign(config, { horarioAsesoresActivo: antes.act, horarioAsesoresInicio: antes.ini, horarioAsesoresFin: antes.fin, horarioAsesoresDias: antes.dias });
});

// ── El bot envía con el token del INSTALADOR, no con el del evento ────────────────────────────────
// Incidente Carver 2026-10-24: el token que Bitrix mete en cada evento era de un usuario sin la app
// concedida, así que imbot.message.add fallaba con "user_access_error: The user does not have access to
// the application" y el cliente quedaba sin respuesta. El bot debe usar el token del instalador
// (installAuth), que vive en su propio slot y los eventos no pisan.
test('usa el token del instalador (installAuth) para enviar, no el del evento', async () => {
  await setInstallAuth({ domain: 'test.bitrix24.com', access_token: 'tok-instalador', user_id: 1 });
  const { _limpiarCacheOperadores } = await import('../src/crm/operadorEnChat');
  _limpiarCacheOperadores();
  usuarioDelPortal = []; // el remitente es el cliente, no un empleado del portal
  turnos = 0;
  llamadas.length = 0;
  participantes = [
    { id: 800185, bot: true, name: 'Carver University' },
    { id: 767389, extranet: true, name: 'cliente' },
  ];

  botMessageHandler(eventoDe(50, '1600001', '767389', 'chat-installauth') as any, res);
  await esperar(() => llamadas.some((c) => c.method === 'imbot.message.add'));

  const envio = llamadas.find((c) => c.method === 'imbot.message.add');
  assert.ok(envio, 'el bot envió la respuesta al cliente');
  assert.equal(envio.auth?.access_token, 'tok-instalador', 'envió con el token del instalador, no con el del evento ("tok")');
  _limpiarCacheOperadores();
});

// ── Compuerta de líneas de Open Lines ────────────────────────────────────────────────────────────
// Carver debe atender SOLO en la línea 93 (Live Chat "Canal bot Carver AI") e ignorar el resto —p. ej.
// WhatsApp línea 31— aunque Bitrix lo tenga asignado. La restricción la impone el código, no Bitrix.
test('con líneas permitidas, responde solo en la línea de la lista y calla en las demás', async () => {
  const { config } = await import('../src/config');
  const { _limpiarCacheListaBlanca } = await import('../src/core/listaBlanca');
  const { _limpiarCacheOperadores } = await import('../src/crm/operadorEnChat');
  const antes = config.openlinesLineasPermitidas;
  config.openlinesLineasPermitidas = ['93'];
  usuarioDelPortal = []; // el remitente es el cliente
  participantes = [
    { id: 800185, bot: true, name: 'Carver University' },
    { id: 767389, extranet: true, name: 'cliente' },
  ];

  // Línea 31 (WhatsApp): fuera de la lista → el bot calla y lo audita.
  _limpiarCacheListaBlanca();
  _limpiarCacheOperadores();
  dialogEntityId = 'ank_chats_app24_ca_whats_app|31|56900000000|805047';
  turnos = 0;
  llamadas.length = 0;
  auditorias.length = 0;
  botMessageHandler(eventoDe(60, '1700001', '767389', 'chat-linea-31') as any, res);
  await esperar(() => auditorias.some((a) => a.type === 'bot_en_silencio' && a.detail?.motivo === 'linea_no_permitida'));
  assert.equal(turnos, 0, 'no corre el motor en una línea no permitida');
  assert.equal(llamadas.filter((c) => c.method === 'imbot.message.add').length, 0, 'no le escribe al cliente');
  // Pero tampoco lo deja colgado: si Bitrix le asignó el chat con "No transferir", nadie más lo
  // recibiría. Se entrega a la cola, una sola vez por sesión (caso real: cuatro "Hola" sin respuesta).
  const entregas = () => llamadas.filter((c) => c.method === 'imopenlines.bot.session.operator').length;
  assert.equal(entregas(), 1, 'entrega la sesión a la cola');
  assert.ok(auditorias.some((a) => a.detail?.motivo === 'linea_no_permitida' && a.detail?.entregada === true));
  auditorias.length = 0;
  botMessageHandler(eventoDe(62, '1700001', '767389', 'chat-linea-31') as any, res);
  await esperar(() => auditorias.some((a) => a.detail?.motivo === 'linea_no_permitida'));
  assert.equal(entregas(), 1, 'en la misma sesión no la vuelve a entregar');

  // Línea 93 (Live Chat): en la lista → atiende normalmente.
  _limpiarCacheListaBlanca();
  _limpiarCacheOperadores();
  dialogEntityId = 'livechat|93|0|805047';
  turnos = 0;
  llamadas.length = 0;
  auditorias.length = 0;
  botMessageHandler(eventoDe(61, '1700002', '767389', 'chat-linea-93') as any, res);
  await esperar(() => turnos > 0);
  assert.equal(turnos, 1, 'atiende en la línea permitida');

  config.openlinesLineasPermitidas = antes;
  dialogEntityId = '';
  _limpiarCacheListaBlanca();
  _limpiarCacheOperadores();
});

// ── Mensajes en ráfaga ───────────────────────────────────────────────────────────────────────────
// Caso real (chat 1561991): "2.848.000" y "?" llegaron con 3 s de diferencia y el bot mandó tres
// respuestas en 36 s; al "?" le dijo "parece que el mensaje llegó incompleto".
test('mensajes en ráfaga: el bot responde una sola vez, con todo junto', async () => {
  const { config } = await import('../src/config');
  const { _limpiarRafagas } = await import('../src/core/rafaga');
  const { _limpiarCacheOperadores } = await import('../src/crm/operadorEnChat');
  const antes = config.rafagaVentanaS;
  config.rafagaVentanaS = 0.4;
  _limpiarRafagas();
  _limpiarCacheOperadores();
  usuarioDelPortal = [];
  participantes = [
    { id: 800185, bot: true, name: 'Carver University' },
    { id: 767389, extranet: true, name: 'cliente' },
  ];
  turnos = 0;
  textosDeTurno = [];
  llamadas.length = 0;
  const conTexto = (id: number, t: string) => {
    const e: any = eventoDe(id, '1800001', '767389', 'chat-rafaga');
    e.body.data.PARAMS.MESSAGE = t;
    return e;
  };
  botMessageHandler(conTexto(70, 'Si pago todo de contado cuánto me sale'), res);
  botMessageHandler(conTexto(71, '2.848.000'), res);
  botMessageHandler(conTexto(72, '?'), res);
  await esperar(() => turnos > 0 && llamadas.some((c) => c.method === 'imbot.message.add'));
  await new Promise((r) => setTimeout(r, 300)); // los turnos de los mensajes absorbidos llegan y se descartan

  assert.equal(turnos, 1, 'un solo turno del motor');
  assert.equal(textosDeTurno[0], 'Si pago todo de contado cuánto me sale\n2.848.000\n?');
  assert.equal(llamadas.filter((c) => c.method === 'imbot.message.add').length, 1, 'una sola respuesta');
  config.rafagaVentanaS = antes;
  _limpiarRafagas();
});

// ── A quién va el chat al derivar ────────────────────────────────────────────────────────────────
// Sin asesor vigente, el chat iba a la cola de la línea y Bitrix se lo daba a cualquiera de sus
// operadores, aunque la negociación y la tarea quedaran con el punto de entrada (03-11-2026).
test('al derivar sin asesor vigente, el chat va a esa persona y no a la cola, DESPUÉS de la respuesta', async () => {
  const { _limpiarCacheOperadores } = await import('../src/crm/operadorEnChat');
  _limpiarCacheOperadores();
  usuarioDelPortal = [];
  participantes = [
    { id: 800185, bot: true, name: 'Carver University' },
    { id: 767389, extranet: true, name: 'cliente' },
  ];
  llamadas.length = 0;
  marcarEnContexto = { transferirAOperador: true, entregarA: 62741 };
  botMessageHandler(eventoDe(80, '1900001', '767389', 'chat-entrega') as any, res);
  await esperar(() => llamadas.some((c) => c.method === 'imopenlines.bot.session.transfer'));
  marcarEnContexto = {};

  const respuesta = llamadas.findIndex((c) => c.method === 'imbot.message.add');
  const traspaso = llamadas.findIndex((c) => c.method === 'imopenlines.bot.session.transfer');
  assert.ok(respuesta >= 0 && traspaso > respuesta, 'primero la respuesta: después Bitrix ya no deja escribir al bot');
  assert.equal(llamadas[traspaso].params.USER_ID, 62741);
  assert.equal(llamadas[traspaso].params.LEAVE, 'N');
  assert.equal(llamadas.filter((c) => c.method === 'imopenlines.bot.session.operator').length, 0, 'no pasa por la cola');
  _limpiarCacheOperadores();
});

// Con el bot de Carver apagado (03-12-2026) todos los chats iban a la cola, la cola se los daba a una
// sola persona y ella los repartía a mano, aunque la negociación ya tuviera asesor.
test('con el bot apagado, el chat va al asesor de la negociación; sin uno válido, a la cola', async () => {
  const { config } = await import('../src/config');
  const { _limpiarCacheListaBlanca } = await import('../src/core/listaBlanca');
  const { _vaciarCacheUsuarios } = await import('../src/crm/directory');
  const antes = { lineas: config.openlinesLineasPermitidas, derivar: config.derivarATodo, embudos: config.embudosPropios };
  Object.assign(config, { openlinesLineasPermitidas: ['ninguna'], derivarATodo: 62741, embudosPropios: [73] });
  dialogEntityId = 'ank_chats_app24_ca_whats_app|31|56900000000|805047';

  let n = 0;
  const entregar = async (deal: any, activo = true) => {
    n++;
    negociacion = deal;
    usuarioDelPortal = [{ ID: String(deal.ASSIGNED_BY_ID), NAME: 'Asesor', LAST_NAME: 'Prueba', ACTIVE: activo, UF_DEPARTMENT: [511] }];
    _limpiarCacheListaBlanca();
    _vaciarCacheUsuarios();
    llamadas.length = 0;
    auditorias.length = 0;
    const ev: any = eventoDe(700 + n, `18000${n}`, '767389', `chat-apagado-${n}`);
    ev.body.data.PARAMS.CHAT_ENTITY_DATA_2 = 'LEAD|0|COMPANY|0|CONTACT|0|DEAL|9001';
    botMessageHandler(ev, res);
    await esperar(() => auditorias.some((a) => a.detail?.motivo === 'linea_no_permitida'));
    assert.equal(llamadas.filter((c) => c.method === 'imbot.message.add').length, 0, 'no le escribe al cliente');
    return {
      asesor: llamadas.find((c) => c.method === 'imopenlines.bot.session.transfer')?.params.USER_ID ?? null,
      cola: llamadas.some((c) => c.method === 'imopenlines.bot.session.operator'),
    };
  };

  assert.deepEqual(await entregar({ CATEGORY_ID: '73', ASSIGNED_BY_ID: '668179' }), { asesor: 668179, cola: false });
  assert.deepEqual(await entregar({ CATEGORY_ID: '73', ASSIGNED_BY_ID: '62741' }), { asesor: null, cola: true }, 'el punto de entrada reparte, no atiende');
  assert.deepEqual(await entregar({ CATEGORY_ID: '1', ASSIGNED_BY_ID: '9' }), { asesor: null, cola: true }, 'negociación de otra marca');
  assert.deepEqual(await entregar({ CATEGORY_ID: '73', ASSIGNED_BY_ID: '668179' }, false), { asesor: null, cola: true }, 'asesor inactivo');

  Object.assign(config, { openlinesLineasPermitidas: antes.lineas, derivarATodo: antes.derivar, embudosPropios: antes.embudos });
  dialogEntityId = '';
  negociacion = {};
  usuarioDelPortal = [];
  _limpiarCacheListaBlanca();
  _vaciarCacheUsuarios();
});

// Un chat nuevo de WhatsApp queda pegado al LEAD aunque un robot lo convierta en negociación en el
// mismo segundo. El lead está a nombre del bot, así que el chat se iba a la cola, y desde el 09-12-2026
// la cola es solo la coordinadora: le llegaban todos. Va al asesor de la negociación que salió del lead.
test('con el bot apagado, un chat que solo tiene el lead va al asesor de la negociación que salió de él', async () => {
  const { config } = await import('../src/config');
  const { _limpiarCacheListaBlanca } = await import('../src/core/listaBlanca');
  const { _vaciarCacheUsuarios } = await import('../src/crm/directory');
  const antes = { lineas: config.openlinesLineasPermitidas, derivar: config.derivarATodo, embudos: config.embudosPropios };
  Object.assign(config, { openlinesLineasPermitidas: ['ninguna'], derivarATodo: 62741, embudosPropios: [73] });
  dialogEntityId = 'ank_chats_app24_ca_whats_app|31|57300000000|805048';
  prospecto = { ASSIGNED_BY_ID: '800185' };
  negociacionesListadas = [{ ID: '9101', CATEGORY_ID: '73', ASSIGNED_BY_ID: '733675', CLOSED: 'N' }];
  usuarioDelPortal = [{ ID: '733675', NAME: 'Asesora', LAST_NAME: 'Prueba', ACTIVE: true, UF_DEPARTMENT: [511] }];
  _limpiarCacheListaBlanca();
  _vaciarCacheUsuarios();
  llamadas.length = 0;
  auditorias.length = 0;
  const ev: any = eventoDe(790, '1800090', '767389', 'chat-solo-lead');
  ev.body.data.PARAMS.CHAT_ENTITY_DATA_2 = 'LEAD|5001|COMPANY|0|CONTACT|0|DEAL|0';
  botMessageHandler(ev, res);
  await esperar(() => auditorias.some((a) => a.detail?.motivo === 'linea_no_permitida'));
  const busqueda = llamadas.find((c) => c.method === 'crm.deal.list');
  assert.equal(busqueda?.params.filter.LEAD_ID, 5001, 'busca la negociación que salió del lead');
  assert.equal(llamadas.find((c) => c.method === 'imopenlines.bot.session.transfer')?.params.USER_ID, 733675);
  assert.equal(llamadas.some((c) => c.method === 'imopenlines.bot.session.operator'), false, 'no pasa por la cola');

  Object.assign(config, { openlinesLineasPermitidas: antes.lineas, derivarATodo: antes.derivar, embudosPropios: antes.embudos });
  dialogEntityId = '';
  prospecto = {};
  negociacionesListadas = [];
  usuarioDelPortal = [];
  _limpiarCacheListaBlanca();
  _vaciarCacheUsuarios();
});

// ── El bot solo para los chats de ciertos anuncios de clic a WhatsApp (07-12-2026) ─────────────────
// Con el bot de Carver apagado, el usuario lo quiso de vuelta solo en los chats de dos conjuntos de anuncios.
// Meta avisa del anuncio por su webhook (routes/formularioWhatsApp.ts), y el mensaje llega por ChatApp y Bitrix.
test('con el bot apagado, atiende los chats de los anuncios de ANUNCIOS_CON_BOT y entrega los demás', async () => {
  const { config } = await import('../src/config');
  const { _limpiarCacheListaBlanca } = await import('../src/core/listaBlanca');
  const { _limpiarCacheOperadores } = await import('../src/crm/operadorEnChat');
  const { anotarLlegadaPorAnuncio } = await import('../src/core/botPorAnuncio');
  const { setJson } = await import('../src/store/kv');
  const antes = { lineas: config.openlinesLineasPermitidas, anuncios: config.anunciosConBot, espera: config.anunciosConBotEsperaS };
  const CONJUNTO = '120256716704370285';
  Object.assign(config, { openlinesLineasPermitidas: ['ninguna'], anunciosConBot: [CONJUNTO, '999'], anunciosConBotEsperaS: 0.4 });
  // Lo que respondería la API de Meta: el anuncio es de ese conjunto (sin red: queda en la caché).
  await setJson('meta:anuncio:120256719331230285', { anuncio: '120256719331230285', conjunto: CONJUNTO, campana: '120255095180010285' });
  await setJson('meta:anuncio:555', { anuncio: '555', conjunto: '556', campana: '557' });
  usuarioDelPortal = [];
  negociacion = {};

  let n = 0;
  const chat = async (remitente: string, antesDeEsperar?: () => void) => {
    n++;
    _limpiarCacheListaBlanca();
    _limpiarCacheOperadores();
    dialogEntityId = `ank_chats_app24_ca_whats_app|31|${remitente}|805047`;
    turnos = 0;
    llamadas.length = 0;
    auditorias.length = 0;
    botMessageHandler(eventoDe(900 + n, `19000${n}`, '767389', `chat-anuncio-${n}`) as any, res);
    antesDeEsperar?.();
    await esperar(() => turnos > 0 || auditorias.some((a) => a.detail?.motivo === 'linea_no_permitida'));
    return {
      bot: turnos > 0,
      entregado: llamadas.some((c) => /imopenlines\.bot\.session\.(operator|transfer)/.test(c.method)),
    };
  };

  await anotarLlegadaPorAnuncio({ telefono: '573001112233', anuncio: '120256719331230285', fecha: Date.now() });
  assert.deepEqual(await chat('573001112233'), { bot: true, entregado: false }, 'chat del conjunto de la lista: lo atiende el bot');
  assert.ok(auditorias.some((a) => a.type === 'bot_por_anuncio' && a.detail?.conjunto === CONJUNTO));

  assert.deepEqual(await chat('573004445566'), { bot: false, entregado: true }, 'sin anuncio: va a una persona, como con el bot apagado');

  // El aviso de Meta llega un poco después que el mensaje de Bitrix: el primer mensaje lo espera.
  assert.deepEqual(
    await chat('573007778899', () => setTimeout(() => void anotarLlegadaPorAnuncio({ telefono: '573007778899', anuncio: '120256719331230285', fecha: Date.now() }), 150)),
    { bot: true, entregado: false },
  );

  await anotarLlegadaPorAnuncio({ telefono: '573000001111', anuncio: '555', fecha: Date.now() });
  assert.deepEqual(await chat('573000001111'), { bot: false, entregado: true }, 'anuncio de otro conjunto: va a una persona');

  // Quien usa nombre de usuario no muestra el teléfono: Meta y Bitrix lo identifican por su id.
  await anotarLlegadaPorAnuncio({ telefono: '', usuario: 'CO.1234567890123456', anuncio: '999', fecha: Date.now() });
  assert.deepEqual(await chat('CO.1234567890123456'), { bot: true, entregado: false }, 'por id de usuario, y por id de anuncio');

  // La decisión vale toda la sesión: si el aviso llega cuando el chat ya se entregó, el bot no se mete.
  dialogEntityId = 'ank_chats_app24_ca_whats_app|31|573009990000|805047';
  _limpiarCacheListaBlanca();
  turnos = 0;
  auditorias.length = 0;
  botMessageHandler(eventoDe(990, '1909990', '767389', 'chat-anuncio-tarde') as any, res);
  await esperar(() => auditorias.some((a) => a.detail?.motivo === 'linea_no_permitida'));
  await anotarLlegadaPorAnuncio({ telefono: '573009990000', anuncio: '120256719331230285', fecha: Date.now() });
  auditorias.length = 0;
  botMessageHandler(eventoDe(991, '1909990', '767389', 'chat-anuncio-tarde') as any, res);
  await esperar(() => auditorias.some((a) => a.detail?.motivo === 'linea_no_permitida'));
  assert.equal(turnos, 0, 'misma sesión: sigue con la persona');

  Object.assign(config, { openlinesLineasPermitidas: antes.lineas, anunciosConBot: antes.anuncios, anunciosConBotEsperaS: antes.espera });
  dialogEntityId = '';
  _limpiarCacheListaBlanca();
  _limpiarCacheOperadores();
});

// ANUNCIOS_CON_BOT=todos (22-12-2026): cualquier anuncio de clic a WhatsApp, también los de campañas nuevas.
test('con ANUNCIOS_CON_BOT=todos, atiende el chat de cualquier anuncio y entrega el que no vino de uno', async () => {
  const { config } = await import('../src/config');
  const { _limpiarCacheListaBlanca } = await import('../src/core/listaBlanca');
  const { _limpiarCacheOperadores } = await import('../src/crm/operadorEnChat');
  const { anotarLlegadaPorAnuncio } = await import('../src/core/botPorAnuncio');
  const { setJson } = await import('../src/store/kv');
  const antes = { lineas: config.openlinesLineasPermitidas, anuncios: config.anunciosConBot, espera: config.anunciosConBotEsperaS };
  Object.assign(config, { openlinesLineasPermitidas: ['ninguna'], anunciosConBot: ['Todos'], anunciosConBotEsperaS: 0.3 });
  await setJson('meta:anuncio:777', { anuncio: '777', conjunto: '778', campana: '779' });
  usuarioDelPortal = [];
  negociacion = {};

  let n = 0;
  const chat = async (remitente: string) => {
    n++;
    _limpiarCacheListaBlanca();
    _limpiarCacheOperadores();
    dialogEntityId = `ank_chats_app24_ca_whats_app|31|${remitente}|805047`;
    turnos = 0;
    llamadas.length = 0;
    auditorias.length = 0;
    botMessageHandler(eventoDe(1100 + n, `19100${n}`, '767389', `chat-todos-${n}`) as any, res);
    await esperar(() => turnos > 0 || auditorias.some((a) => a.detail?.motivo === 'linea_no_permitida'));
    return { bot: turnos > 0, entregado: llamadas.some((c) => /imopenlines\.bot\.session\.(operator|transfer)/.test(c.method)) };
  };

  await anotarLlegadaPorAnuncio({ telefono: '573002223344', anuncio: '777', fecha: Date.now() });
  assert.deepEqual(await chat('573002223344'), { bot: true, entregado: false }, 'anuncio de una campaña que no está en ninguna lista: lo atiende el bot');
  assert.ok(auditorias.some((a) => a.type === 'bot_por_anuncio' && a.detail?.conjunto === '778' && a.detail?.campana === '779'), 'la auditoría sigue anotando conjunto y campaña');

  assert.deepEqual(await chat('573005556677'), { bot: false, entregado: true }, 'sin anuncio: va a una persona');

  Object.assign(config, { openlinesLineasPermitidas: antes.lineas, anunciosConBot: antes.anuncios, anunciosConBotEsperaS: antes.espera });
  dialogEntityId = '';
  _limpiarCacheListaBlanca();
  _limpiarCacheOperadores();
});

test('sin ANUNCIOS_CON_BOT, una línea fuera de la lista no espera ningún aviso', async () => {
  const { config } = await import('../src/config');
  const { _limpiarCacheListaBlanca } = await import('../src/core/listaBlanca');
  const antes = { lineas: config.openlinesLineasPermitidas, anuncios: config.anunciosConBot };
  Object.assign(config, { openlinesLineasPermitidas: ['ninguna'], anunciosConBot: [] });
  _limpiarCacheListaBlanca();
  dialogEntityId = 'ank_chats_app24_ca_whats_app|31|573001112233|805047';
  turnos = 0;
  auditorias.length = 0;
  const t0 = Date.now();
  botMessageHandler(eventoDe(995, '1909995', '767389', 'chat-sin-lista') as any, res);
  await esperar(() => auditorias.some((a) => a.detail?.motivo === 'linea_no_permitida'));
  assert.equal(turnos, 0);
  assert.ok(Date.now() - t0 < 1000);
  Object.assign(config, { openlinesLineasPermitidas: antes.lineas, anunciosConBot: antes.anuncios });
  dialogEntityId = '';
  _limpiarCacheListaBlanca();
});

// Una persona con el teclado roto mandó 33 mensajes ilegibles y el bot contestó cada uno (chat 1660587,
// 07 y 08-12-2026). Ahora contesta los dos primeros, pidiendo que escriba de nuevo, y después calla
// hasta que llegue algo que se entienda.
test('mensajes ilegibles seguidos: contesta dos y después calla, hasta que llega uno legible', async () => {
  const { _limpiarCacheOperadores } = await import('../src/crm/operadorEnChat');
  _limpiarCacheOperadores();
  participantes = [
    { id: 800185, bot: true, name: 'Carver University' },
    { id: 767389, extranet: true, name: 'cliente' },
  ];
  turnos = 0;
  auditorias.length = 0;
  const enviar = async (n: number, texto: string) => {
    const e: any = eventoDe(7300 + n, '1990001', '767389', 'chat-ilegible');
    e.body.data.PARAMS.MESSAGE = texto;
    const antes = turnos;
    const auditAntes = auditorias.length;
    botMessageHandler(e, res);
    await esperar(() => turnos > antes || auditorias.slice(auditAntes).some((a) => a.type === 'ilegible_sin_respuesta'));
  };
  await enviar(1, 'Fo9fr7r9ot9g9g9g9');
  await enviar(2, 'Ff9f99ff99f0g9f');
  assert.equal(turnos, 2, 'los dos primeros se contestan');
  await enviar(3, 'F9r9e9r9r tt');
  assert.equal(turnos, 2, 'el tercero no');
  assert.ok(auditorias.some((a) => a.type === 'ilegible_sin_respuesta'));
  await enviar(4, 'Hola, quiero información de la maestría');
  assert.equal(turnos, 3, 'uno legible se contesta');
  _limpiarCacheOperadores();
});

// Con el bot apagado en la línea (solo atiende los anuncios de ANUNCIOS_CON_BOT), los chats de India
// los atiende igual: no hay asesores que los tomen (usuario, 10-12-2026).
test('con el bot apagado en la línea, un número de India entra al modo internacional y el bot lo atiende', async () => {
  const { config } = await import('../src/config');
  const { fichaInternacional } = await import('../src/core/internacional');
  const { _limpiarCacheListaBlanca } = await import('../src/core/listaBlanca');
  const { _limpiarCacheOperadores } = await import('../src/crm/operadorEnChat');
  const antes = { lineas: config.openlinesLineasPermitidas, prefijos: config.internacionalPrefijos };
  Object.assign(config, { openlinesLineasPermitidas: ['ninguna'], internacionalPrefijos: ['+91'] });
  const { _fijarPublicadaParaPruebas } = await import("../src/core/ajustes");
  const { validarConocimiento } = await import("../src/core/ajustesConocimiento");
  const v = validarConocimiento({
    temas: {
      programa_internacional: {
        activo: true,
        fuente: "Documento del programa (prueba)",
        responsable: "prueba",
        vigenteHasta: "",
        entradas: [{ apartado: "Programme", contenido: "Demo Certificate: 12 weeks, taught in English." }],
      },
    },
  });
  assert.ok(v.ok);
  _fijarPublicadaParaPruebas("conocimiento", (v as any).valor);
  assert.ok(fichaInternacional(), "la ficha internacional de prueba quedó publicada");
  _limpiarCacheListaBlanca();
  _limpiarCacheOperadores();
  participantes = [
    { id: 800185, bot: true, name: 'Carver University' },
    { id: 767389, extranet: true, name: 'cliente' },
  ];
  dialogEntityId = 'ank_chats_app24_ca_whats_app|31|919567123129|840919';
  turnos = 0;
  auditorias.length = 0;
  const e: any = eventoDe(7401, '1990401', '767389', 'chat-india');
  e.body.data.PARAMS.MESSAGE = 'Hello! Can I get more info on this?';
  botMessageHandler(e, res);
  await esperar(() => turnos > 0 || auditorias.some((a) => a.detail?.motivo === 'linea_no_permitida'));
  assert.equal(turnos, 1, 'el bot contestó');
  assert.ok(!auditorias.some((a) => a.detail?.motivo === 'linea_no_permitida'), 'no quedó en silencio por la línea');

  Object.assign(config, { openlinesLineasPermitidas: antes.lineas, internacionalPrefijos: antes.prefijos });
  _fijarPublicadaParaPruebas("conocimiento", null);
  dialogEntityId = '';
  _limpiarCacheListaBlanca();
  _limpiarCacheOperadores();
});

// ── Vuelve a escribir alguien con la negociación cerrada (16-12-2026) ─────────────────────────────
// Bitrix crea un prospecto nuevo, a nombre del bot o de la coordinadora, y el chat no trae negociación. Se iba a la cola
// (31 chats en tres días) y la coordinadora los reasignaba a mano. Va al asesor de la negociación del contacto.
const GABRIELA = 233459;
const VALEZKA = 536133;
const FUERA_DE_LISTA = 380753;
const EXCLUIDA = 862345;
const HACE_DIAS = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString();
let chatsDePrueba = 0;

async function conEntrega(fn: (entregar: (o?: any) => Promise<any>) => Promise<void>, ajustes: Record<string, unknown> = {}) {
  const { config } = await import('../src/config');
  const { _limpiarCacheListaBlanca } = await import('../src/core/listaBlanca');
  const { _limpiarCacheOperadores } = await import('../src/crm/operadorEnChat');
  const { _vaciarCacheUsuarios } = await import('../src/crm/directory');
  const nuevos: Record<string, unknown> = {
    openlinesLineasPermitidas: ['ninguna'],
    derivarATodo: 62741,
    embudosPropios: [73, 107],
    entregaAsesorAnterior: true,
    entregaAsesores: [GABRIELA, VALEZKA],
    entregaExcluidos: [EXCLUIDA],
    entregaMaxDias: 0,
    ...ajustes,
  };
  const antes = Object.fromEntries(Object.keys(nuevos).map((k) => [k, (config as any)[k]]));
  Object.assign(config, nuevos);

  const entregar = async (o: any = {}) => {
    const n = o.chat ?? ++chatsDePrueba;
    dialogEntityId = `ank_chats_app24_ca_whats_app|${o.linea ?? '31'}|${o.telefono ?? '57300000000'}|805049`;
    inactivos = o.inactivos ?? [];
    contactosDelTelefono = o.contactosDelTelefono ?? [];
    dealsDelCrm = o.deals ?? [];
    negociacion = o.vinculada ?? {};
    prospecto = { ASSIGNED_BY_ID: '800185', ...o.prospecto };
    falla = o.falla ?? null;
    usuarioDelPortal = [{ NAME: 'Asesora', LAST_NAME: 'Prueba', ACTIVE: o.activo ?? true, UF_DEPARTMENT: [511] }];
    _limpiarCacheListaBlanca();
    _limpiarCacheOperadores();
    _vaciarCacheUsuarios();
    llamadas.length = 0;
    auditorias.length = 0;
    const ev: any = eventoDe(80_000 + ++chatsDePrueba, `21${n}`, '767389', `chat-vuelve-${n}`);
    ev.body.data.PARAMS.CHAT_ENTITY_DATA_2 = o.ficha ?? 'LEAD|5001|COMPANY|0|CONTACT|7001|DEAL|0';
    if (o.texto) ev.body.data.PARAMS.MESSAGE = o.texto;
    botMessageHandler(ev, res);
    await esperar(() => auditorias.some((a) => a.type === 'bot_en_silencio'));
    const detalle = auditorias.find((a) => a.type === 'bot_en_silencio')?.detail;
    const escrituras = llamadas.filter((c) => /^(crm\..*\.(update|add|delete)|tasks\.|imbot\.message\.add|im\.notify)/.test(c.method));
    if (!o.escribe) assert.deepEqual(escrituras, [], 'solo se entrega el chat: ni la negociación, ni tareas, ni mensajes');
    return {
      asesor: llamadas.find((c) => c.method === 'imopenlines.bot.session.transfer')?.params.USER_ID ?? null,
      cola: llamadas.some((c) => c.method === 'imopenlines.bot.session.operator'),
      detalle,
      escrituras,
    };
  };
  try {
    await fn(entregar);
  } finally {
    Object.assign(config, antes);
    dealsDelCrm = null;
    falla = null;
    inactivos = [];
    contactosDelTelefono = [];
    dialogEntityId = '';
    negociacion = {};
    prospecto = {};
    usuarioDelPortal = [];
    _limpiarCacheListaBlanca();
    _limpiarCacheOperadores();
    _vaciarCacheUsuarios();
  }
}
const deal = (ID: number, ASSIGNED_BY_ID: number, CLOSED: 'Y' | 'N', mas: any = {}) => ({
  ID: String(ID), ASSIGNED_BY_ID: String(ASSIGNED_BY_ID), CLOSED, CATEGORY_ID: '73', CONTACT_ID: '7001', LEAD_ID: '0', DATE_CREATE: HACE_DIAS(1), ...mas,
});

test('negociación cerrada: el chat va a su asesor, no a la cola, y queda auditado', async () => {
  await conEntrega(async (entregar) => {
    const r = await entregar({ deals: [deal(9001, GABRIELA, 'Y')] });
    assert.equal(r.asesor, GABRIELA);
    assert.equal(r.cola, false);
    assert.equal(r.detalle.destino, 'persona');
    assert.deepEqual(
      [r.detalle.asesor, r.detalle.negociacion, r.detalle.negociacionAbierta, r.detalle.motivoCola],
      [GABRIELA, 9001, false, null],
    );
    const sinContacto = await entregar({ deals: [deal(9001, GABRIELA, 'Y')], ficha: 'LEAD|5001|COMPANY|0|CONTACT|0|DEAL|0', prospecto: { CONTACT_ID: '7001' } });
    assert.equal(sinContacto.asesor, GABRIELA, 'si el chat no trae el contacto, sale del prospecto');
    const otraMarca = await entregar({ deals: [deal(9001, GABRIELA, 'Y')], vinculada: { CATEGORY_ID: '1', ASSIGNED_BY_ID: '9' }, ficha: 'LEAD|0|COMPANY|0|CONTACT|7001|DEAL|3000' });
    assert.equal(otraMarca.asesor, GABRIELA, 'vinculado a una negociación de otra marca: se busca la de Carver por el contacto');
  });
});

test('la negociación abierta gana a una cerrada más reciente; entre cerradas, la más reciente', async () => {
  await conEntrega(async (entregar) => {
    const abierta = await entregar({ deals: [deal(9001, VALEZKA, 'N'), deal(9009, GABRIELA, 'Y')] });
    assert.equal(abierta.asesor, VALEZKA);
    assert.equal(abierta.detalle.negociacionAbierta, true);
    assert.equal((await entregar({ deals: [deal(9001, VALEZKA, 'Y'), deal(9009, GABRIELA, 'Y')] })).asesor, GABRIELA);
    const estudiante = await entregar({ deals: [deal(9001, FUERA_DE_LISTA, 'N', { CATEGORY_ID: '107' })] });
    assert.equal(estudiante.asesor, FUERA_DE_LISTA, 'con la negociación abierta sigue la regla del equipo, no la lista');
  });
});

test('sin un asesor que pueda recibirlo, el chat va a la cola y se sabe por qué', async () => {
  await conEntrega(async (entregar) => {
    const casos: Array<[string, any, string]> = [
      ['responsable inactivo', { deals: [deal(9001, GABRIELA, 'Y')], activo: false }, 'responsable_no_valido'],
      ['cerrada de alguien fuera de la lista', { deals: [deal(9001, FUERA_DE_LISTA, 'Y')] }, 'responsable_no_valido'],
      ['excluida, aunque esté abierta', { deals: [deal(9001, EXCLUIDA, 'N')] }, 'responsable_no_valido'],
      ['la coordinadora', { deals: [deal(9001, 62741, 'N')] }, 'responsable_no_valido'],
      ['de otro embudo', { deals: [deal(9001, GABRIELA, 'Y', { CATEGORY_ID: '1' })] }, 'sin_negociacion'],
      ['sin negociaciones', { deals: [] }, 'sin_negociacion'],
      ['sin contacto', { deals: [deal(9001, GABRIELA, 'Y')], ficha: 'LEAD|5001|COMPANY|0|CONTACT|0|DEAL|0' }, 'sin_negociacion'],
      ['Bitrix falla', { deals: [deal(9001, GABRIELA, 'Y')], falla: { metodo: 'crm.deal.list', error: 'OVERLOAD_LIMIT' } }, 'error_bitrix'],
    ];
    for (const [caso, o, motivo] of casos) {
      const r = await entregar(o);
      assert.deepEqual([r.asesor, r.cola, r.detalle.motivoCola], [null, true, motivo], caso);
    }
    const rechazo = await entregar({ deals: [deal(9001, GABRIELA, 'Y')], falla: { metodo: 'imopenlines.bot.session.transfer', error: 'OPERATOR_WRONG' } });
    assert.deepEqual([rechazo.cola, rechazo.detalle.destino, rechazo.detalle.motivoCola], [true, 'cola', 'traspaso_rechazado']);
  });
});

// El portal es compartido: Triple Certificación atiende por la línea 77 y su embudo es el 83 (usuario, 18-12-2026).
test('rige solo en la línea de Carver: en las demás, todo sigue como antes', async () => {
  await conEntrega(async (entregar) => {
    const r = await entregar({ linea: '77', deals: [deal(9001, GABRIELA, 'Y')] });
    assert.deepEqual([r.asesor, r.cola, r.detalle.negociacion], [null, true, null], 'la cerrada no se busca');
    assert.equal((await entregar({ linea: '77', deals: [deal(9001, EXCLUIDA, 'N')] })).asesor, EXCLUIDA, 'ni rigen los excluidos');
    assert.equal((await entregar({ deals: [deal(9001, GABRIELA, 'Y', { CATEGORY_ID: '83' })] })).cola, true, 'en la 31, una de Triple Certificación no cuenta');
  });
});

test('límite de antigüedad e interruptor', async () => {
  const vieja = { deals: [deal(9001, GABRIELA, 'Y', { DATE_CREATE: HACE_DIAS(400) })] };
  await conEntrega(async (entregar) => assert.equal((await entregar(vieja)).asesor, GABRIELA, 'sin límite, también la antigua'));
  await conEntrega(async (entregar) => {
    assert.equal((await entregar(vieja)).detalle.motivoCola, 'negociacion_antigua');
    assert.equal((await entregar({ deals: [deal(9001, GABRIELA, 'Y')] })).asesor, GABRIELA);
  }, { entregaMaxDias: 180 });
  for (const apagado of [{ entregaAsesorAnterior: false }, { entregaAsesores: [] }]) {
    await conEntrega(async (entregar) => {
      assert.equal((await entregar({ deals: [deal(9001, GABRIELA, 'Y')] })).cola, true, 'apagado: la cerrada va a la cola, como antes');
      assert.equal((await entregar({ deals: [deal(9001, GABRIELA, 'N')] })).asesor, GABRIELA, 'y la abierta a su asesor, como antes');
    }, apagado);
  }
});

test('si Bitrix no recibe el chat, el mensaje siguiente lo reintenta; si ya lo tiene una persona, no', async () => {
  await conEntrega(async (entregar) => {
    const caido = await entregar({ chat: 'caido', deals: [], falla: { metodo: 'imopenlines.bot.session.operator', error: 'HTTP 503' } });
    assert.equal(caido.detalle.entregada, false);
    const reintento = await entregar({ chat: 'caido', deals: [deal(9001, GABRIELA, 'Y')] });
    assert.deepEqual([reintento.asesor, reintento.detalle.entregada], [GABRIELA, true]);
    const tomado = { chat: 'tomado', deals: [] };
    await entregar({ ...tomado, falla: { metodo: 'imopenlines.bot.session.operator', error: 'WRONG_CHAT Operator is not a bot' } });
    assert.equal((await entregar(tomado)).cola, false, 'no insiste');
  });
});

test('en horario de asesores rige la misma regla', async () => {
  const horario = { openlinesLineasPermitidas: [], horarioAsesoresActivo: true, horarioAsesoresInicio: '00:00', horarioAsesoresFin: '24:00', horarioAsesoresDias: [0, 1, 2, 3, 4, 5, 6] };
  await conEntrega(async (entregar) => {
    const r = await entregar({ deals: [deal(9001, GABRIELA, 'Y')] });
    assert.deepEqual([r.detalle.motivo, r.asesor, r.cola], ['horario_asesores', GABRIELA, false]);
  }, horario);
});

test('ficha duplicada: encuentra la negociación en otro contacto con el mismo teléfono', async () => {
  await conEntrega(async (entregar) => {
    const otra = { deals: [deal(9001, GABRIELA, 'Y', { CONTACT_ID: '7002' })], contactosDelTelefono: [7001, 7002] };
    const r = await entregar(otra);
    assert.deepEqual([r.asesor, r.detalle.negociacion], [GABRIELA, 9001]);
    assert.equal((await entregar({ ...otra, deals: [...otra.deals, deal(9002, VALEZKA, 'N')] })).asesor, VALEZKA, 'la abierta de su propio contacto gana');
  });
});

// ── Sin asesor a quien volver (18-12-2026): le toca a uno por turno ────────────────────────────────
const POR_TURNO = { entregaPorTurno: true, internacionalPrefijos: ['+91'] };
const ANTIGUA = 168765; // ya no está activa
const DE_OTRA_MARCA = { vinculada: { CATEGORY_ID: '83', ASSIGNED_BY_ID: '9' }, ficha: 'LEAD|0|COMPANY|0|CONTACT|7001|DEAL|3000', texto: 'Hola, info de CARVER' };

test('sin negociación en Carver: si la menciona, va por turno y se crea una a nombre de quien recibió el chat', async () => {
  await conEntrega(async (entregar) => {
    const atendieron: number[] = [];
    for (const contacto of [7101, 7102, 7103]) {
      const r = await entregar({ ...DE_OTRA_MARCA, ficha: `LEAD|0|COMPANY|0|CONTACT|${contacto}|DEAL|3000`, escribe: true });
      const [nueva] = r.escrituras;
      assert.deepEqual(r.escrituras.map((c: any) => c.method), ['crm.deal.add'], 'sin notas, y la de la otra marca no se toca');
      assert.deepEqual(
        [nueva.params.fields.STAGE_ID, nueva.params.fields.CATEGORY_ID, nueva.params.fields.CONTACT_ID, nueva.params.fields.ASSIGNED_BY_ID, nueva.params.fields.SOURCE_ID],
        ['C73:PREPARATION', 73, contacto, r.asesor, '31|ANK_CHATS_APP24_CA_WHATS_APP'],
      );
      assert.deepEqual([r.detalle.porTurno, r.detalle.negociacionCreada, r.detalle.motivoCola], [true, 9900, null]);
      assert.ok(llamadas.findIndex((c) => c.method === 'imopenlines.bot.session.transfer') < llamadas.indexOf(nueva), 'primero el chat, después la negociación');
      atendieron.push(r.asesor);
    }
    assert.equal(atendieron[0], atendieron[2]);
    assert.deepEqual([...new Set(atendieron)].sort(), [GABRIELA, VALEZKA], 'se turnan');
  }, POR_TURNO);
});

test('no se crea una negociación si no menciona Carver, es de India, el prospecto es de hoy, o Bitrix no entregó el chat', async () => {
  await conEntrega(async (entregar) => {
    const prospecto = { deals: [], texto: 'info de Carver' };
    const casos: Array<[string, any]> = [
      ['no menciona Carver', { ...DE_OTRA_MARCA, texto: 'Hola, info' }],
      ['de India', { ...DE_OTRA_MARCA, telefono: '919000000000' }],
      ['prospecto de hoy: Bitrix todavía puede crearla', { ...prospecto, prospecto: { DATE_CREATE: HACE_DIAS(0.1) } }],
      ['sin saber de cuándo es el prospecto', prospecto],
      ['Bitrix no acepta el traspaso', { ...DE_OTRA_MARCA, falla: { metodo: 'imopenlines.bot.session.transfer', error: 'OPERATOR_WRONG' } }],
    ];
    for (const [caso, o] of casos) assert.equal((await entregar(o)).cola, true, caso);
    const antiguo = await entregar({ ...prospecto, ficha: 'LEAD|5001|COMPANY|0|CONTACT|7201|DEAL|0', prospecto: { DATE_CREATE: HACE_DIAS(90) }, escribe: true });
    assert.equal(antiguo.detalle.negociacionCreada, 9900, 'un prospecto antiguo ya no lo convierte nadie');
  }, POR_TURNO);
  await conEntrega(async (entregar) => assert.equal((await entregar(DE_OTRA_MARCA)).cola, true, 'apagado: a la cola'), { entregaPorTurno: false });
});

test('una sola negociación por persona; si Bitrix no la creó, el siguiente intento sí', async () => {
  await conEntrega(async (entregar) => {
    const o = { ...DE_OTRA_MARCA, ficha: 'LEAD|0|COMPANY|0|CONTACT|7301|DEAL|3000', escribe: true };
    const fallo = await entregar({ ...o, falla: { metodo: 'crm.deal.add', error: 'HTTP 503' } });
    assert.deepEqual([fallo.detalle.destino, fallo.detalle.negociacionCreada], ['persona', null], 'el chat igual quedó entregado');
    assert.equal((await entregar(o)).detalle.negociacionCreada, 9900);
    const repetido = await entregar(o);
    assert.deepEqual([repetido.detalle.negociacionCreada, repetido.escrituras.length], [null, 0]);
  }, POR_TURNO);
});

test('asesor que ya no está activo: el chat va por turno y solo se reasigna la negociación abierta', async () => {
  await conEntrega(async (entregar) => {
    const abierta = await entregar({ deals: [deal(9001, ANTIGUA, 'N')], inactivos: [ANTIGUA], escribe: true });
    assert.deepEqual(abierta.escrituras.map((c: any) => c.method), ['crm.deal.update']);
    assert.deepEqual(abierta.escrituras[0].params, { id: 9001, fields: { ASSIGNED_BY_ID: abierta.asesor } }, 'ni la etapa ni nada más');
    assert.deepEqual([abierta.detalle.reasignada, abierta.detalle.responsableAnterior], [true, ANTIGUA]);

    const cerrada = await entregar({ deals: [deal(9001, ANTIGUA, 'Y')], inactivos: [ANTIGUA] });
    assert.ok([GABRIELA, VALEZKA].includes(cerrada.asesor), 'la cerrada se entrega sin tocarla');

    const unaInactiva = [1, 2, 3].map(() => ({ deals: [deal(9001, ANTIGUA, 'Y')], inactivos: [ANTIGUA, GABRIELA] }));
    for (const o of unaInactiva) assert.equal((await entregar(o)).asesor, VALEZKA, 'el turno salta a quien no está activo');

    const casos: Array<[string, any]> = [
      ['de estudiantes', { deals: [deal(9001, ANTIGUA, 'N', { CATEGORY_ID: '107' })], inactivos: [ANTIGUA] }],
      ['de un excluido', { deals: [deal(9001, EXCLUIDA, 'N')], inactivos: [EXCLUIDA] }],
      ['de India', { deals: [deal(9001, ANTIGUA, 'N')], inactivos: [ANTIGUA], telefono: '919000000000' }],
      ['nadie activo', { deals: [deal(9001, ANTIGUA, 'N')], activo: false }],
      ['activo, pero fuera de la lista', { deals: [deal(9001, FUERA_DE_LISTA, 'Y')] }],
    ];
    for (const [caso, o] of casos) {
      const r = await entregar(o);
      assert.deepEqual([r.cola, r.detalle.motivoCola], [true, 'responsable_no_valido'], caso);
    }
  }, POR_TURNO);
});
