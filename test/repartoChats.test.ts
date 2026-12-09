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
];
const dueno: Record<number, number> = { 501: COORDINADORA, 502: COORDINADORA, 503: COORDINADORA, 504: 668179, 505: COORDINADORA };
const deals: Record<number, any> = {
  9001: { CATEGORY_ID: '73', ASSIGNED_BY_ID: '733675' },
  9003: { CATEGORY_ID: '73', ASSIGNED_BY_ID: String(COORDINADORA) },
  9004: { CATEGORY_ID: '73', ASSIGNED_BY_ID: '668179' },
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
    const s = Number(params.SESSION_ID);
    return { id: 100000 + s, owner: dueno[s] };
  }
  if (method === 'imopenlines.operator.transfer') {
    if (transferenciaFalla) throw new Error('OPERATOR_WRONG');
    const s = Number(params.CHAT_ID) - 100000;
    dueno[s] = Number(params.TRANSFER_ID);
    return true;
  }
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

const { planDeReparto, aplicarReparto, lineaDeUserCode } = await import('../src/crm/repartoChats');
const { destinoDelChat } = await import('../src/crm/entregaChat');
const auth = { domain: '', access_token: '' } as any;

test('lineaDeUserCode: saca la línea del código de la sesión', () => {
  assert.equal(lineaDeUserCode('ank_chats_app24_ca_whats_app|31|573000000000|854617'), '31');
  assert.equal(lineaDeUserCode(undefined), '');
});

test('plan: pasa al asesor de la negociación, también si el chat quedó pegado al lead', async () => {
  const plan = await planDeReparto(auth, { operador: COORDINADORA, lineas: ['31'], dias: 30 });
  assert.equal(plan.sesionesAbiertas, 4, 'la sesión de la línea 7 no cuenta');
  assert.equal(plan.deLaPersona, 3, 'la que ya atiende un asesor no se toca');
  assert.deepEqual(
    plan.mover.map((c) => [c.sesion, c.asesor]),
    [
      [501, 733675],
      [502, 829733],
    ],
  );
  assert.deepEqual(plan.quedan.map((c) => c.sesion), [503], 'la negociación es de la propia coordinadora: se queda con ella');
  assert.equal(llamadas.filter((c) => c.method === 'imopenlines.operator.transfer').length, 0, 'simular no traspasa nada');
});

test('aplicar: traspasa y comprueba que el chat quedó con el asesor', async () => {
  const plan = await planDeReparto(auth, { operador: COORDINADORA, lineas: ['31'], dias: 30 });
  const r = await aplicarReparto(auth, plan.mover);
  assert.equal(r.movidos.length, 2);
  assert.equal(r.fallos.length, 0);
  assert.equal(dueno[501], 733675);
  assert.equal(dueno[502], 829733);
  const t = llamadas.find((c) => c.method === 'imopenlines.operator.transfer');
  assert.deepEqual(t?.params, { CHAT_ID: 100501, TRANSFER_ID: 733675 });
});

test('aplicar: si Bitrix no deja traspasar, lo informa como fallo y no como movido', async () => {
  transferenciaFalla = true;
  const r = await aplicarReparto(auth, [{ chatId: 100503, sesion: 503, entidad: 'deal#9003', asesor: 733675 }]);
  transferenciaFalla = false;
  assert.equal(r.movidos.length, 0);
  assert.match(r.fallos[0].error, /OPERATOR_WRONG/);
});

test('destinoDelChat: con un asesor vigente a cargo, el chat derivado va a él y no a la cola', () => {
  assert.equal(destinoDelChat({ asesor: 733675, alPuntoDeEntrada: false }), 733675);
  assert.equal(destinoDelChat({ asesor: COORDINADORA, alPuntoDeEntrada: true }), COORDINADORA);
  assert.equal(destinoDelChat(false), COORDINADORA);
});
