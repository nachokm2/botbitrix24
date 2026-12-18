import { test, mock } from 'node:test';
import assert from 'node:assert/strict';

// Chats asignados a la coordinadora que nadie ha abierto (18-12-2026): pasan al asesor de la negociación. Nunca se mueve uno
// que una persona ya recogió o respondió.
process.env.MARCA = 'carver';
process.env.NODE_ENV = 'test';
process.env.REDIS_URL = '';
process.env.DATABASE_URL = '';
process.env.BITRIX_BOT_ID = '800185';
process.env.BITRIX_DERIVAR_A = '62741';
process.env.BITRIX_EMBUDOS_PROPIOS = '73';
process.env.INTERNACIONAL_PREFIJOS = '+91';
process.env.ENTREGA_ASESORES = '233459';

const COORDINADORA = 62741;
const ASESORA = 233459;
const CLIENTE = 900001;
const HACE_HORAS = (n: number) => new Date(Date.now() - n * 3600_000).toISOString();
const asignado = (id = 20) => ({ id, author_id: 0, text: `Consulta asignada a [USER=${COORDINADORA} REPLACE]Coordinadora[/USER]` });
const escribe = (id: number, author_id: number, horas = 2) => ({ id, author_id, text: 'hola', date: HACE_HORAS(horas) });

type Chat = { owner: number; mensajes: any[]; entity?: string; deals?: any[] };
let chat: Chat;
let falla = '';
let noMueve = false;
const INACTIVA = 168765;
const llamadas: Array<{ method: string; params: any }> = [];
async function crm(method: string, params: any) {
  llamadas.push({ method, params });
  if (method === falla) throw new Error(`${method}: INTERNAL`);
  if (method === 'imopenlines.dialog.get') return { id: 1, owner: chat.owner, entity_id: chat.entity ?? 'ank|31|573000000000|1', entity_data_2: 'LEAD|5001|COMPANY|0|CONTACT|7001|DEAL|0' };
  if (method === 'im.dialog.messages.get') return { messages: chat.mensajes };
  if (method === 'imopenlines.operator.transfer') {
    if (!noMueve) chat.mensajes.push({ id: 99, author_id: 0, text: `[USER=1 REPLACE]Admin[/USER] conversación transferida a [USER=${params.TRANSFER_ID} REPLACE]X[/USER]` });
    return true;
  }
  if (method === 'crm.deal.list') return params.filter.CONTACT_ID ? (chat.deals ?? [{ ID: '9001', ASSIGNED_BY_ID: String(ASESORA), CLOSED: 'Y', CATEGORY_ID: '73' }]) : [];
  if (method === 'crm.lead.get') return { ASSIGNED_BY_ID: '800185' };
  if (method === 'crm.deal.get') return chat.deals?.[0];
  if (method === 'user.get') return Number(params.ID) === CLIENTE ? [] : [{ ID: params.ID, NAME: 'Persona', LAST_NAME: 'Equipo', ACTIVE: Number(params.ID) !== INACTIVA, UF_DEPARTMENT: [511] }];
  return {};
}
mock.module('../src/bitrix/client.ts', {
  namedExports: { callBitrix: crm, callCrm: crm, callBitrixEnvelope: async () => ({ result: {} }), callCrmEnvelope: async () => ({ result: [] }), callWebhook: async () => ({}) },
});
const auditorias: any[] = [];
mock.module('../src/obs/audit.ts', { namedExports: { audit: async (e: any) => void auditorias.push(e) } });

const { entregarPendientes, ultimoAviso } = await import('../src/crm/entregaPendientes');
const auth = { domain: 'test.bitrix24.com', access_token: 't' } as any;
const correr = async (c: Chat, ejecutar: boolean) => {
  chat = c;
  llamadas.length = 0;
  auditorias.length = 0;
  return entregarPendientes([1], COORDINADORA, ejecutar, auth);
};
const de = (m: string) => llamadas.filter((c) => c.method === m);

test('simula por defecto; al ejecutar pasa el chat a su asesora sin tocar la negociación', async () => {
  const sim = await correr({ owner: 0, mensajes: [escribe(10, CLIENTE), asignado()] }, false);
  assert.deepEqual(sim.pasar, [{ chatId: 1, asesor: ASESORA, negociacion: 9001, abierta: false, ventanaVencida: false }]);
  assert.equal(de('imopenlines.operator.transfer').length, 0, 'simular no traspasa');

  const r = await correr({ owner: 0, mensajes: [escribe(10, CLIENTE), asignado()] }, true);
  assert.deepEqual(de('imopenlines.operator.transfer').map((c) => c.params), [{ CHAT_ID: 1, TRANSFER_ID: ASESORA }]);
  assert.equal(r.pasar[0].ok, true);
  assert.equal(de('im.notify.personal.add').length, 0, 'dentro de las 24 h no hace falta avisar');
  assert.ok(!llamadas.some((c) => /^(crm\..*\.(update|add)|tasks\.|imbot\.)/.test(c.method)));
  assert.equal(auditorias[0].type, 'entrega_pendiente');
});

test('un chat reenviado a la cola sin aviso de asignación también se entrega', async () => {
  const reenviado = [
    { id: 18, author_id: 0, text: 'Consulta asignada a [USER=800185 REPLACE]Bot[/USER]' },
    { id: 19, author_id: 0, text: 'El bot reenvió la conversación a un agente' },
  ];
  const r = await correr({ owner: 0, mensajes: [escribe(10, CLIENTE), ...reenviado] }, true);
  assert.deepEqual([r.pasar[0]?.asesor, r.pasar[0]?.ok], [ASESORA, true]);
  const respondido = await correr({ owner: 0, mensajes: [escribe(10, CLIENTE), ...reenviado, escribe(22, 668179)] }, true);
  assert.match(respondido.quedan[0].motivo, /ya escribió/);
  const conElBot = await correr({ owner: 0, mensajes: [escribe(10, CLIENTE), reenviado[0]] }, true);
  assert.match(conElBot.quedan[0].motivo, /ni en la cola/, 'asignado al bot y sin reenviar: no se toca');
});

test('pasadas las 24 h, le avisa al asesor que llame o use una plantilla', async () => {
  const r = await correr({ owner: 0, mensajes: [escribe(10, CLIENTE, 30), asignado()] }, true);
  assert.equal(r.pasar[0].avisado, true);
  const aviso = de('im.notify.personal.add')[0].params;
  assert.equal(aviso.USER_ID, ASESORA);
  assert.match(aviso.MESSAGE, /plantilla/);
});

test('no toca un chat que una persona recogió o respondió, ni ante la duda', async () => {
  const cliente = escribe(10, CLIENTE);
  const recogido = { id: 21, author_id: 0, text: `[USER=${COORDINADORA} REPLACE]Coordinadora[/USER] conversación recogida` };
  const casos: Array<[string, Chat, RegExp]> = [
    ['lo tiene la coordinadora', { owner: COORDINADORA, mensajes: [cliente, asignado()] }, /ya lo recogió/],
    ['lo tiene un asesor', { owner: 668179, mensajes: [cliente, asignado()] }, /ya lo recogió/],
    ['lo tiene el bot', { owner: 800185, mensajes: [cliente, asignado()] }, /lo tiene el bot/],
    ['recogido según el chat', { owner: 0, mensajes: [cliente, asignado(), recogido] }, /recogida/],
    ['ya le escribieron', { owner: 0, mensajes: [cliente, asignado(), escribe(22, 668179)] }, /ya escribió/],
    ['sin aviso de asignación', { owner: 0, mensajes: [cliente] }, /ninguno/],
    ['de India', { owner: 0, mensajes: [cliente, asignado()], entity: 'ank|31|919000000000|1' }, /internacional/],
    ['de otra línea', { owner: 0, mensajes: [cliente, asignado()], entity: 'ank|7|573000000000|1' }, /línea/],
    ['sin negociación', { owner: 0, mensajes: [cliente, asignado()], deals: [] }, /sin_negociacion/],
  ];
  for (const [caso, c, motivo] of casos) {
    const r = await correr(c, true);
    assert.match(r.quedan[0]?.motivo ?? '', motivo, caso);
    assert.equal(de('imopenlines.operator.transfer').length, 0, caso);
  }
  falla = 'user.get';
  const r = await correr({ owner: 0, mensajes: [cliente, asignado()] }, true);
  falla = '';
  assert.match(r.quedan[0].motivo, /error/, 'sin saber quién escribió, no se mueve');
  assert.equal(de('imopenlines.operator.transfer').length, 0);
});

test('si Bitrix acepta el traspaso pero no lo hace, queda como fallo', async () => {
  noMueve = true;
  const r = await correr({ owner: 0, mensajes: [escribe(10, CLIENTE, 30), asignado()] }, true);
  noMueve = false;
  assert.equal(r.pasar[0].ok, false);
  assert.match(r.pasar[0].error ?? '', /quedó con 62741/);
  assert.equal(de('im.notify.personal.add').length, 0, 'no se avisa de un chat que no recibió');
});

test('por turno: simular no escribe ni gasta turnos; al ejecutar reasigna solo si el chat llegó', async () => {
  const { config } = await import('../src/config');
  const antes = { turno: config.entregaPorTurno, lista: config.entregaAsesores };
  Object.assign(config, { entregaPorTurno: true, entregaAsesores: [ASESORA, 536133] });
  const pendiente = (): Chat => ({ owner: 0, mensajes: [escribe(10, CLIENTE), asignado()], deals: [{ ID: '9001', ASSIGNED_BY_ID: String(INACTIVA), CLOSED: 'N', CATEGORY_ID: '73' }] });
  const escrituras = () => llamadas.filter((c) => /^crm\..*\.(update|add)$/.test(c.method)).map((c) => c.method);

  chat = pendiente();
  llamadas.length = 0;
  const simular = async () => (await entregarPendientes([1, 2, 3], COORDINADORA, false, auth)).pasar.map((p) => p.asesor);
  const reparto = await simular();
  assert.deepEqual(reparto, [ASESORA, 536133, ASESORA], 'muestra el reparto completo, no el mismo asesor tres veces');
  assert.deepEqual(await simular(), reparto, 'y no gasta turnos');
  assert.deepEqual(escrituras(), []);

  const r = await correr(pendiente(), true);
  assert.deepEqual([r.pasar[0].asesor, r.pasar[0].ok], [ASESORA, true]);
  assert.deepEqual(escrituras(), ['crm.deal.update', 'crm.timeline.comment.add']);
  assert.equal(auditorias[0].detail.reasignada, true);

  noMueve = true;
  await correr(pendiente(), true);
  noMueve = false;
  assert.deepEqual(escrituras(), [], 'si el chat no llegó, la negociación queda como estaba');
  Object.assign(config, { entregaPorTurno: antes.turno, entregaAsesores: antes.lista });
});

test('ultimoAviso: manda el más nuevo y distingue asignada de recogida', () => {
  assert.equal(ultimoAviso([asignado(5), { id: 6, text: 'El bot reenvió la conversación a un agente' }])?.tipo, 'reenviada_por_el_bot');
  assert.deepEqual(ultimoAviso([{ id: 6, text: 'El bot reenvió la conversación a un agente' }, asignado(7)]), { tipo: 'asignada', usuario: COORDINADORA, id: 7 });
  assert.equal(ultimoAviso([{ id: 1, text: 'hola' }]), null);
});
