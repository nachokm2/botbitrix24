import { test, mock } from 'node:test';
import assert from 'node:assert/strict';

// Clic a WhatsApp: el chat no pasa a un asesor hasta que la persona lleva tres interacciones, sin contar el mensaje con
// que abre el chat (pedido del usuario, 16-12-2026). Mientras tanto el bot atiende y la negociación queda a nombre del
// punto de entrada; a la última, vuelve al asesor que le puso Bitrix y el chat se le entrega. Ver core/retencionCtwa.ts.
process.env.MARCA = 'carver';
process.env.NODE_ENV = 'test';
process.env.REDIS_URL = '';
process.env.BITRIX_BOT_ID = '800185';
process.env.BITRIX_DERIVAR_A = '62741';
process.env.BITRIX_EMBUDOS_PROPIOS = '73';
process.env.HORARIO_ASESORES_ACTIVO = 'false';
process.env.ASESORES_SIN_BOT = '';

const PUNTO_DE_ENTRADA = 62741;
/** «Resp. Autom.»: a su nombre queda la negociación mientras el bot la retiene (CTWA_RESPONSABLE_RETENIDA). */
const RESP_AUTOMATICO = 45;
const BASTHIAN = 668179;
const GABRIELA = 233459;

const llamadas: Array<{ method: string; params: any }> = [];
/** Las negociaciones del portal falso. */
const deals = new Map<number, any>();
const usuarios: Record<number, any> = {
  [BASTHIAN]: { ID: String(BASTHIAN), NAME: 'Basthian', LAST_NAME: 'Sepúlveda', EMAIL: 'b@carver.university', ACTIVE: true, UF_DEPARTMENT: [193] },
  [GABRIELA]: { ID: String(GABRIELA), NAME: 'Gabriela', LAST_NAME: 'García', EMAIL: 'g@carver.university', ACTIVE: true, UF_DEPARTMENT: [193] },
  [PUNTO_DE_ENTRADA]: { ID: String(PUNTO_DE_ENTRADA), NAME: 'Danna', LAST_NAME: 'Verdugo', EMAIL: 'd@carver.university', ACTIVE: true, UF_DEPARTMENT: [511] },
};
let dialogEntityId = '';
let fallaActualizar = false;
const crm = async (method: string, params: any) => {
  llamadas.push({ method, params });
  if (method === 'user.get') return usuarios[Number(params.ID)] ? [usuarios[Number(params.ID)]] : [];
  if (method === 'im.dialog.users.list') return [{ id: 800185, bot: true, name: 'Carver University' }, { id: 767389, extranet: true, name: 'cliente' }];
  if (method === 'im.dialog.get') return { entity_id: dialogEntityId };
  if (method === 'crm.deal.get') return deals.get(Number(params.id)) ?? {};
  if (method === 'crm.deal.list') return [...deals.values()].filter((d) => String(d.LEAD_ID) === String(params.filter?.LEAD_ID));
  if (method === 'crm.deal.update') {
    if (fallaActualizar) throw new Error('OVERLOAD_LIMIT');
    Object.assign(deals.get(Number(params.id)), params.fields);
    return true;
  }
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
const identidades: Array<string | undefined> = [];
let marcarEnContexto: Record<string, unknown> = {};
mock.module('../src/ai/agentLoop.ts', {
  namedExports: {
    runAgentTurn: async (ctx: any) => {
      turnos++;
      identidades.push(ctx.identidadAsesor?.nombre);
      Object.assign(ctx, marcarEnContexto);
      return 'respuesta del bot';
    },
  },
});
/** Los chats cuya ficha se dejó al día al traspaso (ai/scoring.ts: evaluarAlTraspaso). */
const fichasAlTraspaso: string[] = [];
mock.module('../src/ai/scoring.ts', {
  namedExports: { procesarScoring: async () => {}, evaluarAlTraspaso: async (c: any) => void fichasAlTraspaso.push(c.dialogId) },
});

const { botMessageHandler } = await import('../src/routes/botEvents');
const { config } = await import('../src/config');
const { anotarLlegadaPorAnuncio } = await import('../src/core/botPorAnuncio');
const { _limpiarCacheListaBlanca } = await import('../src/core/listaBlanca');
const { _limpiarCacheOperadores } = await import('../src/crm/operadorEnChat');
const { traspasoVigente } = await import('../src/session');
const { asesorPrevisto } = await import('../src/crm/asesorPrevisto');
const { estadoDeRetencion } = await import('../src/core/retencionCtwa');
const { setInstallAuth } = await import('../src/store');
await setInstallAuth?.({ access_token: 'tok', domain: 'test.bitrix24.com' } as any);

const res = { status: () => ({ json: () => {} }) } as any;
const esperar = async (cond: () => boolean) => {
  for (let i = 0; i < 150 && !cond(); i++) await new Promise((r) => setTimeout(r, 20));
};
const ahoraIso = (haceMin = 0) => new Date(Date.now() - haceMin * 60_000).toISOString();
const dueno = (c: { dealId: number }) => Number(deals.get(c.dealId).ASSIGNED_BY_ID);
const cualquierTraspaso = () => llamadas.filter((c) => /imopenlines\.bot\.session\.(operator|transfer)/.test(c.method));

let n = 0;
/** Un chat de clic a WhatsApp nuevo: su negociación, su teléfono y el aviso de Meta del anuncio. */
async function chatNuevo(opts: { dealId?: number; duenoInicial?: number; creadaHaceMin?: number; sinAnuncio?: boolean } = {}) {
  n++;
  const dealId = opts.dealId ?? 7_000_000 + n;
  const telefono = `5730000${String(1000 + n)}`;
  deals.set(dealId, {
    ID: String(dealId),
    CATEGORY_ID: '73',
    CLOSED: 'N',
    ASSIGNED_BY_ID: String(opts.duenoInicial ?? BASTHIAN),
    STAGE_ID: 'C73:PREPARATION', // «Info Urgente»: donde la deja el robot de Bitrix
    DATE_CREATE: ahoraIso(opts.creadaHaceMin ?? 0),
  });
  if (!opts.sinAnuncio) await anotarLlegadaPorAnuncio({ telefono, anuncio: '120256719331230285', fecha: Date.now() });
  const chat = { dealId, telefono, chatId: String(1_900_000 + n), dialogId: `chat${1_900_000 + n}`, sesion: String(2_000_000 + n), msg: 0 };
  return chat;
}
type Chat = Awaited<ReturnType<typeof chatNuevo>>;

/** La persona escribe un mensaje y se espera a que el bot termine el turno (o decida callar). */
async function escribe(c: Chat, texto = 'Hola, quiero más información') {
  _limpiarCacheListaBlanca();
  _limpiarCacheOperadores();
  dialogEntityId = `ank_chats_app24_ca_whats_app|31|${c.telefono}|805047`;
  const antes = { turnos, traspasos: cualquierTraspaso().length, auditorias: auditorias.length };
  c.msg++;
  botMessageHandler(
    {
      body: {
        event: 'ONIMBOTMESSAGEADD',
        auth: { access_token: 'tok', domain: 'test.bitrix24.com' },
        data: {
          BOT: { 800185: {} },
          PARAMS: {
            DIALOG_ID: c.dialogId,
            CHAT_ID: c.chatId,
            MESSAGE: texto,
            MESSAGE_ID: Number(`${c.chatId}${c.msg}`),
            FROM_USER_ID: '767389',
            CHAT_ENTITY_TYPE: 'LINES',
            CHAT_ENTITY_DATA_1: `Y|DEAL|${c.dealId}|N|N|${c.sesion}|1791755708|0|0|0`,
            CHAT_ENTITY_DATA_2: `LEAD|0|COMPANY|0|CONTACT|3029427|DEAL|${c.dealId}`,
          },
        },
      },
      query: {},
    } as any,
    res,
  );
  await esperar(() => turnos > antes.turnos || auditorias.slice(antes.auditorias).some((a) => a.type === 'bot_en_silencio'));
  // Lo que viene después del turno (entrega, marcas) corre sin esperar a nadie: se da un respiro.
  await new Promise((r) => setTimeout(r, 120));
  return { bot: turnos > antes.turnos };
}

function preparar(opciones: { interacciones?: number } = {}) {
  Object.assign(config, {
    openlinesLineasPermitidas: ['ninguna'],
    anunciosConBot: [],
    anunciosConBotEsperaS: 0.3,
    ctwaInteracciones: opciones.interacciones ?? 3,
    ctwaNegociacionNuevaMin: 60,
    ctwaEtapaRetenida: 'C73:UC_KY8NN7',
    ctwaResponsableRetenida: RESP_AUTOMATICO,
  });
  marcarEnContexto = {};
  fallaActualizar = false;
  llamadas.length = 0;
  auditorias.length = 0;
  fichasAlTraspaso.length = 0;
}

test('con la retención apagada, un chat de clic a WhatsApp va al asesor desde el primer mensaje, como siempre', async () => {
  preparar({ interacciones: 0 });
  const c = await chatNuevo();
  const r = await escribe(c);
  assert.equal(r.bot, false, 'el bot calla: la línea está apagada');
  assert.ok(cualquierTraspaso().length >= 1, 'el chat se entregó');
  assert.equal(dueno(c), BASTHIAN, 'la negociación no se tocó');
});

test('la negociación queda a nombre de «Resp. Autom.» y el bot atiende, hablando como el asesor previsto', async () => {
  preparar();
  const c = await chatNuevo();
  identidades.length = 0;
  const r = await escribe(c);
  assert.equal(r.bot, true, 'el bot atiende el chat');
  assert.equal(dueno(c), RESP_AUTOMATICO, 'a nombre de «Resp. Autom.»');
  assert.equal(deals.get(c.dealId).STAGE_ID, 'C73:UC_KY8NN7', 'en «Contactando», no en «Info Urgente»');
  assert.equal(llamadas.filter((l) => l.method === 'crm.deal.update').length, 1, 'dueño y etapa en una sola llamada');
  assert.equal(await asesorPrevisto(c.dealId), BASTHIAN, 'se recuerda a quién le tocaba');
  assert.equal(identidades.at(-1), 'Basthian Sepúlveda', 'la persona ve el nombre del asesor, no el de la coordinadora');
  assert.equal(cualquierTraspaso().length, 0, 'el chat sigue con el bot');
  assert.ok(llamadas.some((l) => l.method === 'crm.timeline.comment.add'), 'queda la nota en la negociación');
  assert.ok(auditorias.some((a) => a.type === 'ctwa_retenida'));
  const mover = llamadas.find((l) => l.method === 'crm.deal.update');
  assert.equal(mover?.params.params?.REGISTER_SONET_EVENT, 'N', 'moverla a la coordinadora no avisa a nadie');
});

test('el mensaje que abre el chat no cuenta: a la tercera interacción siguiente la negociación y el chat pasan al asesor', async () => {
  preparar();
  const c = await chatNuevo();
  identidades.length = 0;

  await escribe(c, 'Hola, quiero más información'); // abre el chat: no cuenta
  await escribe(c, 'Me interesa la maestría en MBA'); // 1
  await escribe(c, '¿Cuánto cuesta?'); // 2
  assert.equal(dueno(c), RESP_AUTOMATICO, 'con dos interacciones sigue retenida');
  assert.equal(cualquierTraspaso().length, 0, 'y el chat sigue con el bot');
  assert.equal((await estadoDeRetencion(c.dialogId, c.sesion))?.liberada, undefined);
  assert.deepEqual(fichasAlTraspaso, [], 'mientras la retiene el bot no hay ficha «al traspaso»');

  await escribe(c, '¿Tiene cuotas?'); // 3: ahora sí
  assert.deepEqual(fichasAlTraspaso, [c.dialogId], 'al traspaso se deja la ficha al día, una sola vez');
  assert.equal(dueno(c), BASTHIAN, 'la negociación vuelve al asesor que le puso Bitrix');
  assert.equal(deals.get(c.dealId).STAGE_ID, 'C73:UC_KY8NN7', 'y sigue en «Contactando»');
  const devolver = llamadas.filter((l) => l.method === 'crm.deal.update').at(-1);
  assert.equal(devolver?.params.params, undefined, 'al asesor sí se le avisa: es una asignación de verdad');
  const traspaso = llamadas.find((l) => l.method === 'imopenlines.bot.session.transfer');
  assert.equal(traspaso?.params.USER_ID, BASTHIAN, 'el chat se le entrega a él');
  assert.equal(identidades.length, 4, 'el bot respondió las cuatro veces, también la tercera interacción');
  assert.ok(identidades.every((i) => i === 'Basthian Sepúlveda'), 'siempre con el mismo nombre');
  assert.equal(await asesorPrevisto(c.dealId), 0, 'ya no está retenida');
  assert.equal((await traspasoVigente(c.dialogId, c.sesion))?.motivo, 'ctwa_interacciones');
  assert.ok(auditorias.some((a) => a.type === 'ctwa_liberada' && a.detail.asesor === BASTHIAN && a.detail.interacciones === 3));

  // Después, el bot no contesta más en esa sesión.
  const antes = turnos;
  const r = await escribe(c, 'Gracias');
  assert.equal(r.bot, false);
  assert.equal(turnos, antes);
  assert.equal(fichasAlTraspaso.length, 1);
});

test('con CTWA_INTERACCIONES_ANTES_DE_ASESOR=1, se libera a la primera interacción', async () => {
  preparar({ interacciones: 1 });
  const c = await chatNuevo();
  await escribe(c);
  assert.equal(dueno(c), RESP_AUTOMATICO);
  await escribe(c, 'Me interesa');
  assert.equal(dueno(c), BASTHIAN);
});

test('una negociación vieja no se retiene: ya la trabaja alguien y el chat va a su dueño', async () => {
  preparar();
  const c = await chatNuevo({ creadaHaceMin: 300, duenoInicial: GABRIELA });
  const r = await escribe(c);
  assert.equal(r.bot, false, 'el bot no se mete');
  assert.equal(dueno(c), GABRIELA, 'la negociación no se mueve');
  assert.equal(llamadas.find((l) => l.method === 'imopenlines.bot.session.transfer')?.params.USER_ID, GABRIELA, 'el chat va a su dueño');
  assert.ok(auditorias.some((a) => a.type === 'ctwa_no_retenida' && a.detail.motivo === 'negociacion_antigua'));
  assert.deepEqual(fichasAlTraspaso, [], 'lo que no se retuvo no pasa por el traspaso de las 3 interacciones');
});

test('un chat que no vino de un anuncio no se retiene', async () => {
  preparar();
  const c = await chatNuevo({ sinAnuncio: true });
  const r = await escribe(c);
  assert.equal(r.bot, false);
  assert.equal(dueno(c), BASTHIAN);
});

test('una negociación que ya está con el punto de entrada no se retiene: no hay asesor al que devolverla', async () => {
  preparar();
  const c = await chatNuevo({ duenoInicial: PUNTO_DE_ENTRADA });
  const r = await escribe(c);
  assert.equal(r.bot, false);
  assert.ok(auditorias.some((a) => a.type === 'ctwa_no_retenida' && a.detail.motivo === 'sin_asesor'));
});

test('si Bitrix no deja mover la negociación, el chat sigue su camino y no queda a medias', async () => {
  preparar();
  fallaActualizar = true;
  const c = await chatNuevo();
  const r = await escribe(c);
  assert.equal(r.bot, false, 'sin retención, el chat va al asesor');
  assert.equal(dueno(c), BASTHIAN);
  assert.equal(await asesorPrevisto(c.dealId), 0, 'no queda un asesor previsto huérfano');
  fallaActualizar = false;
});

test('si alguien le cambió el dueño a la negociación mientras el bot atendía, se respeta', async () => {
  preparar();
  const c = await chatNuevo();
  await escribe(c);
  deals.get(c.dealId).ASSIGNED_BY_ID = String(GABRIELA); // la coordinadora la repartió a mano
  await escribe(c, 'Me interesa');
  await escribe(c, '¿Cuánto cuesta?');
  await escribe(c, '¿Tiene cuotas?');
  assert.equal(dueno(c), GABRIELA, 'no se la quita');
  assert.equal(llamadas.find((l) => l.method === 'imopenlines.bot.session.transfer')?.params.USER_ID, GABRIELA, 'el chat va a quien la tiene');
});

test('si el bot deriva en el mismo turno de la última interacción, no entrega el chat dos veces ni mueve la negociación', async () => {
  preparar();
  const c = await chatNuevo();
  await escribe(c);
  await escribe(c, 'Me interesa');
  await escribe(c, '¿Cuánto cuesta?');
  llamadas.length = 0;
  marcarEnContexto = { transferirAOperador: true, entregarA: 0 };
  await escribe(c, 'Quiero hablar con una persona');
  assert.equal(cualquierTraspaso().length, 1, 'una sola entrega: la de la derivación');
  assert.equal(dueno(c), RESP_AUTOMATICO, 'la negociación no se mueve: la reasigna la derivación, que no corre en esta prueba');
});

test('sin CTWA_ETAPA_RETENIDA la etapa no se toca', async () => {
  preparar();
  config.ctwaEtapaRetenida = '';
  const c = await chatNuevo();
  await escribe(c);
  assert.equal(dueno(c), RESP_AUTOMATICO);
  assert.equal(deals.get(c.dealId).STAGE_ID, 'C73:PREPARATION', 'sigue donde la dejó el robot');
  const mover = llamadas.find((l) => l.method === 'crm.deal.update');
  assert.equal('STAGE_ID' in mover!.params.fields, false);
});

test('una negociación que ya está a nombre del responsable de espera no se retiene', async () => {
  preparar();
  const c = await chatNuevo({ duenoInicial: RESP_AUTOMATICO });
  const r = await escribe(c);
  assert.equal(r.bot, false);
  assert.ok(auditorias.some((a) => a.type === 'ctwa_no_retenida' && a.detail.motivo === 'sin_asesor'));
});

test('las retenidas a nombre del punto de entrada antes del cambio se liberan igual, con el nombre del asesor previsto', async () => {
  preparar();
  const c = await chatNuevo();
  identidades.length = 0;
  await escribe(c);
  deals.get(c.dealId).ASSIGNED_BY_ID = String(PUNTO_DE_ENTRADA); // como quedaron las primeras, antes de «Resp. Autom.»
  await escribe(c, 'Me interesa');
  await escribe(c, '¿Cuánto cuesta?');
  assert.equal(dueno(c), PUNTO_DE_ENTRADA, 'sigue retenida');
  await escribe(c, '¿Tiene cuotas?');
  assert.equal(dueno(c), BASTHIAN, 'vuelve al asesor previsto');
  assert.equal(llamadas.find((l) => l.method === 'imopenlines.bot.session.transfer')?.params.USER_ID, BASTHIAN);
  assert.ok(identidades.every((i) => i === 'Basthian Sepúlveda'), 'y el bot habló siempre como él');
});

test('sin CTWA_RESPONSABLE_RETENIDA la negociación espera con el punto de entrada', async () => {
  preparar();
  config.ctwaResponsableRetenida = 0;
  const c = await chatNuevo();
  await escribe(c);
  assert.equal(dueno(c), PUNTO_DE_ENTRADA);
});
