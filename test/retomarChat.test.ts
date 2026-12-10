import { describe, test, mock } from 'node:test';
import assert from 'node:assert/strict';

// Cuándo el bot retoma un chat que tomó una persona (ai/retomarChat.ts). Caso real del 31-10-2026: una
// clienta mandó sus datos y "la idea es iniciar en noviembre" a una asesora que volvía el lunes.
process.env.NODE_ENV = 'test';
process.env.REDIS_URL = '';

const llamadas: string[] = [];
const respuestas: Record<string, unknown> = {};
mock.module('../src/bitrix/client.ts', {
  namedExports: {
    callBitrix: async (method: string) => {
      llamadas.push(method);
      return respuestas[method] ?? {};
    },
    callCrm: async () => ({}),
    callBitrixEnvelope: async () => ({ result: {} }),
    callCrmEnvelope: async () => ({ result: [], total: 0, next: null }),
    callWebhook: async () => ({}),
  },
});

mock.module('../src/store.ts', {
  namedExports: {
    getState: async () => ({ auth: { domain: 'test.bitrix24.com', access_token: 'tok' }, botId: 800185 }),
    setAuth: async () => {},
    setBotId: async () => {},
    setAppToken: async () => {},
    requireAuth: async () => ({ domain: 'test.bitrix24.com', access_token: 'tok' }),
    EMPTY_AUTH: { domain: '', access_token: '' },
  },
});

const { leerEstado, motivoParaNoRetomar, motivoParaNoReactivar, transcriptDelChat, retomarChat } = await import('../src/ai/retomarChat');

const BOT = 800185;
const participantes = [
  { id: BOT, bot: true },
  { id: 62741 }, // la asesora
  { id: 820437, connector: true, extranet: true }, // la clienta
];
const ahora = Date.parse('2026-10-31T23:00:00Z');
const hace = (horas: number) => new Date(ahora - horas * 3600_000).toISOString();
const msj = (id: number, autor: number, horas: number, text: string) => ({ id, author_id: autor, date: hace(horas), text });

test('lee lo que el cliente dejó sin responder, después de la última respuesta del bot o del equipo', () => {
  const e = leerEstado(
    participantes,
    [
      msj(1, 820437, 6, '¿Le interesa entrar en noviembre?'),
      msj(2, BOT, 5.9, 'Si es así, continuamos con los datos que faltan.'),
      msj(3, 0, 5.9, 'El bot reenvió la conversación a un agente'),
      msj(4, 820437, 5.8, '+57 3206352472'),
      msj(5, 820437, 5.7, 'La idea es iniciar en noviembre'),
    ],
    BOT,
  );
  assert.deepEqual(e.equipo, ['62741']);
  assert.equal(e.botDentro, true);
  assert.equal(e.clienteId, '820437');
  assert.deepEqual(e.pendientes, ['+57 3206352472', 'La idea es iniciar en noviembre']);
  assert.equal(e.ultimoPendienteId, '5');
  assert.equal(e.ultimaDelEquipo, 0, 'el bot no cuenta como actividad del equipo');
});

test('retoma si la clienta espera y nadie del equipo escribe hace 4 h', () => {
  const e = leerEstado(participantes, [msj(1, BOT, 6, 'Datos, por favor'), msj(2, 820437, 5.8, 'Iniciar en noviembre')], BOT);
  assert.equal(motivoParaNoRetomar(e, ahora - 6 * 3600_000, 4, ahora), null);
});

test('no retoma una conversación viva: la asesora escribió hace poco', () => {
  const e = leerEstado(participantes, [msj(1, 62741, 1, 'Hola, ¿cómo está?'), msj(2, 820437, 0.5, 'Bien, gracias')], BOT);
  assert.equal(motivoParaNoRetomar(e, ahora - 6 * 3600_000, 4, ahora), 'el_equipo_estuvo_activo_hace_poco');
});

test('no retoma si el traspaso es reciente aunque la asesora no haya escrito', () => {
  const e = leerEstado(participantes, [msj(1, 820437, 1, 'Hola')], BOT);
  assert.equal(motivoParaNoRetomar(e, ahora - 2 * 3600_000, 4, ahora), 'el_equipo_estuvo_activo_hace_poco');
});

test('no retoma si el cliente no espera respuesta, si el chat quedó vacío, o fuera de la ventana de 24 h', () => {
  const respondido = leerEstado(participantes, [msj(1, 820437, 8, 'Gracias'), msj(2, 62741, 7, 'A usted')], BOT);
  assert.equal(motivoParaNoRetomar(respondido, 0, 4, ahora), 'el_cliente_no_espera_respuesta');

  const vacio = leerEstado([{ id: 820437, connector: true }], [msj(1, 820437, 8, 'Hola')], BOT);
  assert.equal(motivoParaNoRetomar(vacio, 0, 4, ahora), 'ni_el_bot_ni_el_equipo_en_el_chat');

  const viejo = leerEstado(participantes, [msj(1, 820437, 30, 'Hola')], BOT);
  assert.equal(motivoParaNoRetomar(viejo, 0, 4, ahora), 'fuera_de_la_ventana_de_24h');
});

test('la asesora ya salió del chat y el bot sigue dentro: retoma lo nuevo, no lo de hace días (chat 598649)', () => {
  // Caso real: derivado el 14-10, la asesora no está en el chat y Bitrix le entrega los mensajes al
  // bot, que calla por la marca de traspaso. El "Paypal" del 14-10 ya no se contesta.
  const e = leerEstado(
    [{ id: BOT, bot: true }, { id: 7743, connector: true, extranet: true }],
    [
      msj(1, BOT, 17 * 24, 'Si prefiere PayPal, le envío el enlace. ¿Cuál prefiere?'),
      msj(2, 0, 17 * 24, 'El bot reenvió la conversación a un agente'),
      msj(3, 7743, 17 * 24, 'Paypal'),
      msj(4, 7743, 3, 'Holaaa'),
      msj(5, 7743, 2.9, 'MBA'),
      msj(6, 7743, 1, 'Work'),
    ],
    BOT,
  );
  assert.deepEqual(e.equipo, []);
  assert.equal(e.botDentro, true);
  assert.deepEqual(e.pendientes, ['Holaaa', 'MBA', 'Work']);
  assert.equal(motivoParaNoRetomar(e, ahora - 17 * 24 * 3600_000, 4, ahora), null);
});

// ── Derivaciones que nadie tomó (25-10 al 03-11-2026: 8 leads con puntaje alto, 24 h sin nadie) ──
const sinTomar = () => leerEstado(participantes, [msj(1, 820437, 5.5, 'Quiero pagar'), msj(2, BOT, 5.2, 'Perfecto, se lo dejo listo.')], BOT);
const derivacion = { at: ahora - 5 * 3600_000, motivo: 'auto_escalado' };

test('una derivación del bot que nadie tomó en 4 h vuelve al bot, con los recordatorios', () => {
  assert.equal(motivoParaNoReactivar(sinTomar(), derivacion, 4, ahora), null);
  assert.equal(motivoParaNoReactivar(sinTomar(), { ...derivacion, motivo: 'escalado' }, 4, ahora), null);
});

test('no se reactiva si alguien del equipo escribió, si la tomó un asesor, si es reciente o si pasó la ventana de 24 h', () => {
  const escribio = leerEstado(participantes, [msj(1, 820437, 5.5, 'Quiero pagar'), msj(2, BOT, 5.2, 'Perfecto'), msj(3, 62741, 3, 'Hola, soy la asesora')], BOT);
  assert.equal(motivoParaNoReactivar(escribio, derivacion, 4, ahora), 'el_equipo_escribio_despues_de_derivar');
  assert.equal(motivoParaNoReactivar(sinTomar(), { ...derivacion, motivo: 'operador' }, 4, ahora), 'no_fue_una_derivacion_del_bot');
  assert.equal(motivoParaNoReactivar(sinTomar(), { ...derivacion, at: ahora - 2 * 3600_000 }, 4, ahora), 'derivacion_reciente');
  const viejo = leerEstado(participantes, [msj(1, 820437, 30, 'Quiero pagar'), msj(2, BOT, 29, 'Perfecto')], BOT);
  assert.equal(motivoParaNoReactivar(viejo, { ...derivacion, at: ahora - 29 * 3600_000 }, 4, ahora), 'fuera_de_la_ventana_de_24h');
  const esperando = leerEstado(participantes, [msj(1, BOT, 6, 'Perfecto'), msj(2, 820437, 5, '¿Y el enlace?')], BOT);
  assert.equal(motivoParaNoReactivar(esperando, derivacion, 4, ahora), 'el_cliente_espera_respuesta', 'eso es retomar y responder');
  assert.equal(motivoParaNoReactivar(sinTomar(), derivacion, 0, ahora), 'apagado');
});

test('transcriptDelChat: la conversación del chat con el formato de la memoria del bot', () => {
  const t = transcriptDelChat(
    [
      msj(2, BOT, 5.2, 'Con la beca son USD 150.'),
      msj(1, 820437, 5.5, 'Quiero  la maestría'),
      msj(3, 0, 5, 'El bot reenvió la conversación a un agente'),
      msj(4, 62741, 4, 'Hola, soy la asesora'),
    ],
    '820437',
  );
  assert.equal(t, 'Cliente: Quiero la maestría\nBot: Con la beca son USD 150.\nBot: Hola, soy la asesora');
});

test('el brochure que mandó el bot vuelve a nombre del cliente: no es un mensaje pendiente', () => {
  // Chat 1572191: el conector devuelve el PDF con el autor del cliente y un id posterior a la
  // respuesta del bot. Contarlo como mensaje dejaba al cliente "esperando" sin haber escrito nada.
  const e = leerEstado(
    participantes,
    [
      msj(1, 820437, 3, 'Más información'),
      msj(2, BOT, 2.9, 'Le acabo de enviar el brochure. ¿Le cuento el valor con la beca incluida?'),
      msj(3, 820437, 2.9, '[B]Sent from external application[/B]\n[URL=https://cdn.example/b.pdf]Open[/URL] Brochure — Licenciatura en Psicología'),
    ],
    BOT,
  );
  assert.deepEqual(e.pendientes, []);
  assert.equal(e.ultimaDelCliente, ahora - 3 * 3600_000);
});

test('con una persona del equipo dentro, no intenta traspasarle la sesión al bot', async () => {
  // Bitrix lo rechazó en todos los intentos del 03 al 05-11-2026 (OPERATOR_WRONG) y el barrido
  // reintentaba los mismos chats cada dos horas.
  llamadas.length = 0;
  respuestas['im.dialog.users.list'] = participantes;
  respuestas['im.dialog.messages.get'] = { messages: [msj(1, 820437, 5, '¿Hay que hacer convalidación?')] };
  const r = await retomarChat('chat1528637');
  assert.equal(r.retomado, false);
  assert.equal(r.motivo, 'persona_a_cargo');
  assert.ok(!llamadas.includes('imopenlines.operator.transfer'));
  assert.ok(!llamadas.includes('imopenlines.session.intercept'));
});

// Con el bot apagado en la línea (OPENLINES_LINEAS_PERMITIDAS=ninguna, desde el 01-12-2026), el barrido
// descartaba TODOS los chats, también los de anuncios y los de India que el bot sí atiende: el aviso de
// cliente esperando no salía nunca (10-12-2026).
describe('compuerta de líneas del barrido', async () => {
  const { config } = await import('../src/config');
  const { setJson } = await import('../src/store/kv');
  const { marcarTraspaso } = await import('../src/session');
  const lineasAntes = config.openlinesLineasPermitidas;
  const anunciosAntes = config.anunciosConBot;
  const prefijosAntes = config.internacionalPrefijos;

  const preparar = async (chat: number) => {
    llamadas.length = 0;
    config.openlinesLineasPermitidas = ['ninguna'];
    config.anunciosConBot = ['120256720438340285'];
    config.internacionalPrefijos = [];
    respuestas['im.dialog.get'] = { entity_id: 'whatsapp|31|56900000000|1' };
    respuestas['im.dialog.users.list'] = participantes;
    respuestas['im.dialog.messages.get'] = { messages: [msj(1, 820437, 5, '¿Me confirmas el valor?')] };
    await marcarTraspaso(`chat${chat}`, '7001', 'escalado');
  };
  const restaurar = () => {
    config.openlinesLineasPermitidas = lineasAntes;
    config.anunciosConBot = anunciosAntes;
    config.internacionalPrefijos = prefijosAntes;
  };

  test('un chat de la línea apagada que no vino de un anuncio ni es de India se descarta sin leerlo', async () => {
    await preparar(990001);
    const r = await retomarChat('chat990001');
    restaurar();
    assert.equal(r.motivo, 'linea_no_permitida');
    assert.ok(!llamadas.includes('im.dialog.users.list'));
  });

  test('un chat que el bot atendió por anuncio se vigila aunque la línea esté apagada', async () => {
    await preparar(990002);
    await setJson('bot:por-anuncio:chat990002:7001', { si: true }, 3600);
    const r = await retomarChat('chat990002');
    restaurar();
    assert.equal(r.motivo, 'persona_a_cargo');
  });

  test('el anuncio cuenta por sesión: el de otra sesión no alcanza', async () => {
    await preparar(990003);
    await setJson('bot:por-anuncio:chat990003:6999', { si: true }, 3600);
    const r = await retomarChat('chat990003');
    restaurar();
    assert.equal(r.motivo, 'linea_no_permitida');
  });

  test('un chat de India se vigila con el modo internacional encendido, y no con el modo apagado', async () => {
    await preparar(990004);
    await setJson('internacional:chat990004', { motivo: 'telefono', at: Date.now() }, 3600);
    const apagado = await retomarChat('chat990004');
    config.internacionalPrefijos = ['+91'];
    const encendido = await retomarChat('chat990004');
    restaurar();
    assert.equal(apagado.motivo, 'linea_no_permitida');
    assert.equal(encendido.motivo, 'persona_a_cargo');
  });
});
