import { test, mock } from 'node:test';
import assert from 'node:assert/strict';

// El 09-12-2026 sacaron a los asesores de la cola de la línea 31 y Bitrix le pasó todas sus
// conversaciones abiertas a la coordinadora. El reparto se las devuelve al dueño de cada negociación.
process.env.MARCA = 'carver';
process.env.NODE_ENV = 'test';
process.env.REDIS_URL = '';
process.env.DATABASE_URL = '';
process.env.BITRIX_DERIVAR_A = '62741';
process.env.BITRIX_EMBUDOS_PROPIOS = '73,135';
process.env.INTERNACIONAL_PREFIJOS = '+91';

const COORDINADORA = 62741;
type Llamada = { method: string; params: any };
const llamadas: Llamada[] = [];

// Cuatro sesiones abiertas: dos con la coordinadora y negociación con asesor (una vinculada al lead),
// una con la coordinadora sin asesor vigente, y una que ya atiende un asesor. Más una de otra línea.
const HOY = new Date().toISOString();
const actividades = [
  { ID: '501', CREATED: HOY, ASSOCIATED_ENTITY_ID: '501', OWNER_TYPE_ID: '2', OWNER_ID: '9001', PROVIDER_PARAMS: { USER_CODE: 'ank|31|57300|1' } },
  { ID: '502', CREATED: HOY, ASSOCIATED_ENTITY_ID: '502', OWNER_TYPE_ID: '1', OWNER_ID: '7002', PROVIDER_PARAMS: { USER_CODE: 'ank|31|57301|2' } },
  { ID: '503', CREATED: HOY, ASSOCIATED_ENTITY_ID: '503', OWNER_TYPE_ID: '2', OWNER_ID: '9003', PROVIDER_PARAMS: { USER_CODE: 'ank|31|57302|3' } },
  { ID: '504', CREATED: HOY, ASSOCIATED_ENTITY_ID: '504', OWNER_TYPE_ID: '2', OWNER_ID: '9004', PROVIDER_PARAMS: { USER_CODE: 'ank|31|57303|4' } },
  { ID: '505', CREATED: HOY, ASSOCIATED_ENTITY_ID: '505', OWNER_TYPE_ID: '2', OWNER_ID: '9005', PROVIDER_PARAMS: { USER_CODE: 'ank|7|56900|5' } },
  // Asignadas pero sin abrir (owner 0): una a la coordinadora, otra a toda la cola.
  { ID: '506', CREATED: HOY, ASSOCIATED_ENTITY_ID: '506', OWNER_TYPE_ID: '2', OWNER_ID: '9006', PROVIDER_PARAMS: { USER_CODE: 'ank|31|57304|6' } },
  { ID: '507', CREATED: HOY, ASSOCIATED_ENTITY_ID: '507', OWNER_TYPE_ID: '2', OWNER_ID: '9001', PROVIDER_PARAMS: { USER_CODE: 'ank|31|57305|7' } },
  // Con la coordinadora y trabajada por un asesor distinto del dueño de la negociación.
  { ID: '508', CREATED: HOY, ASSOCIATED_ENTITY_ID: '508', OWNER_TYPE_ID: '2', OWNER_ID: '9008', PROVIDER_PARAMS: { USER_CODE: 'ank|31|57306|8' } },
  // De India: la atenderá el bot.
  { ID: '509', CREATED: HOY, ASSOCIATED_ENTITY_ID: '509', OWNER_TYPE_ID: '2', OWNER_ID: '9001', PROVIDER_PARAMS: { USER_CODE: 'ank|31|919567123129|9' } },
];
const dueno: Record<number, number> = { 501: COORDINADORA, 502: COORDINADORA, 503: COORDINADORA, 504: 668179, 505: COORDINADORA, 506: 0, 507: 0, 508: COORDINADORA, 509: COORDINADORA };
const mensajes: Record<number, Array<{ id: number; author_id?: number; text: string }>> = {
  100506: [
    { id: 1, text: 'Consulta asignada a [USER=800185 REPLACE]Carver University[/USER]' },
    { id: 2, text: 'Se eliminó la conversación del agente porque el agente fue eliminado del canal abierto' },
    { id: 3, text: 'Consulta asignada a [USER=62741 REPLACE]Danna Verdugo[/USER]' },
  ],
  100507: [{ id: 5, text: 'Consulta asignada a todos los agentes en la cola' }],
  100508: [
    { id: 10, author_id: 855000, text: 'Hola, quiero información' },
    { id: 11, author_id: 829733, text: 'Hola, te cuento del programa' },
    { id: 12, author_id: 0, text: 'Consulta asignada a [USER=62741 REPLACE]Danna Verdugo[/USER]' },
  ],
};
const deals: Record<number, any> = {
  9001: { CATEGORY_ID: '73', ASSIGNED_BY_ID: '733675' },
  9003: { CATEGORY_ID: '73', ASSIGNED_BY_ID: String(COORDINADORA) },
  9004: { CATEGORY_ID: '73', ASSIGNED_BY_ID: '668179' },
  9006: { CATEGORY_ID: '73', ASSIGNED_BY_ID: '733675' },
  9008: { CATEGORY_ID: '73', ASSIGNED_BY_ID: '733675', CLOSED: 'N' },
};
const usuarios: Record<number, any> = {
  733675: { ID: '733675', NAME: 'Asesora', LAST_NAME: 'Uno', ACTIVE: true, UF_DEPARTMENT: [511] },
  829733: { ID: '829733', NAME: 'Asesor', LAST_NAME: 'Dos', ACTIVE: true, UF_DEPARTMENT: [511] },
};
let transferenciaFalla = false;

async function crm(method: string, params: any) {
  llamadas.push({ method, params });
  if (method === 'crm.activity.list') return actividades.filter((a) => Number(a.ID) > Number(params.filter['>ID'] ?? 0));
  if (method === 'imopenlines.dialog.get') {
    const s = params.SESSION_ID ? Number(params.SESSION_ID) : Number(params.CHAT_ID) - 100000;
    return { id: 100000 + s, owner: dueno[s] };
  }
  if (method === 'imopenlines.operator.transfer') {
    if (transferenciaFalla) throw new Error('OPERATOR_WRONG');
    const s = Number(params.CHAT_ID) - 100000;
    // Una sin abrir sigue sin abrir: lo que cambia es el aviso de a quién se transfirió.
    if (dueno[s]) dueno[s] = Number(params.TRANSFER_ID);
    else (mensajes[Number(params.CHAT_ID)] ??= []).push({ id: 99, text: `[USER=1 REPLACE]Admin[/USER] conversación transferida a [USER=${params.TRANSFER_ID} REPLACE]X[/USER]` });
    return true;
  }
  if (method === 'im.dialog.messages.get') return { messages: mensajes[Number(String(params.DIALOG_ID).replace('chat', ''))] ?? [] };
  if (method === 'crm.deal.get') return deals[params.id] ?? {};
  // La negociación que salió del lead 7002, a nombre de un asesor.
  if (method === 'crm.deal.list') return params.filter?.LEAD_ID === 7002 ? [{ ID: '9002', CATEGORY_ID: '73', ASSIGNED_BY_ID: '829733' }] : [];
  if (method === 'crm.lead.get') return { ASSIGNED_BY_ID: '800185' };
  if (method === 'user.get') return [usuarios[Number(params.ID)]].filter(Boolean);
  return {};
}
mock.module('../src/bitrix/client.ts', {
  namedExports: {
    callBitrix: crm,
    callCrm: crm,
    callBitrixEnvelope: async () => ({ result: {} }),
    callCrmEnvelope: async (method: string, params: any) => {
      llamadas.push({ method, params });
      return { result: actividades, total: actividades.length };
    },
    callWebhook: async () => ({}),
  },
});
mock.module('../src/obs/audit.ts', { namedExports: { audit: async () => {} } });

const { planDeReparto, aplicarReparto, lineaDeUserCode, ultimaAsignacion } = await import('../src/crm/repartoChats');
const { destinoDelChat } = await import('../src/crm/entregaChat');
const auth = { domain: '', access_token: '' } as any;

test('lineaDeUserCode: saca la línea del código de la sesión', () => {
  assert.equal(lineaDeUserCode('ank_chats_app24_ca_whats_app|31|573000000000|854617'), '31');
  assert.equal(lineaDeUserCode(undefined), '');
});

test('ultimaAsignacion: manda el último aviso del sistema', () => {
  assert.equal(ultimaAsignacion(mensajes[100506]), COORDINADORA);
  assert.equal(ultimaAsignacion(mensajes[100507]), 0, 'a toda la cola');
  assert.equal(ultimaAsignacion([{ id: 7, text: '[USER=166867 REPLACE]Sigrid[/USER] conversación recogida' }, { id: 6, text: 'Consulta asignada a [USER=62741 REPLACE]D[/USER]' }]), 166867);
  assert.equal(ultimaAsignacion([{ id: 1, text: 'hola' }]), null);
});

test('plan: pasa al asesor de la negociación, también si el chat quedó pegado al lead', async () => {
  const plan = await planDeReparto(auth, { operador: COORDINADORA, lineas: ['31'], dias: 30 });
  assert.equal(plan.sesionesAbiertas, 8, 'la sesión de la línea 7 no cuenta');
  assert.equal(plan.deLaPersona, 6, 'ni la que ya atiende un asesor ni la que está en toda la cola');
  assert.deepEqual(
    plan.mover.map((c) => [c.sesion, c.asesor, c.porque]),
    [
      [501, 733675, 'dueño de la negociación'],
      [502, 829733, 'dueño de la negociación'],
      [506, 733675, 'dueño de la negociación'],
      [508, 829733, 'trabajó el chat'],
    ],
  );
  assert.deepEqual(plan.mover.find((c) => c.sesion === 508)?.negociacion, { id: 9008, anterior: 733675 }, 'la negociación pasa a quien trabajó el chat');
  assert.equal(plan.mover.find((c) => c.sesion === 501)?.negociacion, undefined, 'sin trabajo previo, la negociación no se toca');
  assert.deepEqual(
    plan.quedan.map((c) => [c.sesion, c.motivo]),
    [
      [503, 'sin asesor vigente en la negociación'],
      [509, 'internacional: lo atenderá el bot'],
    ],
  );
  assert.equal(llamadas.filter((c) => c.method === 'imopenlines.operator.transfer').length, 0, 'simular no traspasa nada');
});

test('aplicar: traspasa y comprueba que el chat quedó con el asesor', async () => {
  const plan = await planDeReparto(auth, { operador: COORDINADORA, lineas: ['31'], dias: 30 });
  const r = await aplicarReparto(auth, plan.mover);
  assert.equal(r.movidos.length, 4, JSON.stringify(r.fallos));
  assert.equal(r.fallos.length, 0);
  const upd = llamadas.find((c) => c.method === 'crm.deal.update');
  assert.deepEqual(upd?.params, { id: 9008, fields: { ASSIGNED_BY_ID: 829733 } });
  assert.ok(llamadas.findIndex((c) => c.method === 'crm.deal.update') < llamadas.findIndex((c) => c.method === 'imopenlines.operator.transfer' && c.params.CHAT_ID === 100508), 'primero la negociación, después el chat');
  assert.equal(dueno[501], 733675);
  assert.equal(dueno[502], 829733);
  const t = llamadas.find((c) => c.method === 'imopenlines.operator.transfer');
  assert.deepEqual(t?.params, { CHAT_ID: 100501, TRANSFER_ID: 733675 });
});

test('aplicar: si Bitrix no deja traspasar, lo informa como fallo y no como movido', async () => {
  transferenciaFalla = true;
  const r = await aplicarReparto(auth, [{ chatId: 100503, sesion: 503, entidad: 'deal#9003', asesor: 733675, porque: 'dueño de la negociación' }]);
  transferenciaFalla = false;
  assert.equal(r.movidos.length, 0);
  assert.match(r.fallos[0].error, /OPERATOR_WRONG/);
});

test('destinoDelChat: con un asesor vigente a cargo, el chat derivado va a él y no a la cola', () => {
  assert.equal(destinoDelChat({ asesor: 733675, alPuntoDeEntrada: false }), 733675);
  assert.equal(destinoDelChat({ asesor: COORDINADORA, alPuntoDeEntrada: true }), COORDINADORA);
  assert.equal(destinoDelChat(false), COORDINADORA);
});
