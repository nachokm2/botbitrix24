import { test, mock } from 'node:test';
import assert from 'node:assert/strict';

// Postgrados también declara embudos propios, pero la ficha en la negociación (conNegociacionParaFicha) es solo de
// Carver (marca.fichaEnLaNegociacion): en Postgrados no se busca la negociación y la ficha sigue yendo adonde iba.
process.env.NODE_ENV = 'test';
process.env.REDIS_URL = '';
process.env.DATABASE_URL = '';
delete process.env.MARCA;
process.env.BITRIX_EMBUDOS_PROPIOS = '1,3';

const llamadas: string[] = [];
const registrar = async (method: string) => {
  llamadas.push(method);
  return method === 'crm.deal.list' ? [{ ID: '9001', ASSIGNED_BY_ID: '45', CATEGORY_ID: '3', CLOSED: 'N' }] : {};
};
mock.module('../src/bitrix/client.ts', {
  namedExports: {
    callBitrix: registrar,
    callCrm: registrar,
    callBitrixEnvelope: async () => ({ result: {} }),
    callCrmEnvelope: async () => ({ result: {} }),
    callWebhook: async () => ({}),
  },
});

const { marca } = await import('../src/marca');
const { conNegociacionParaFicha } = await import('../src/crm/entregaChat');
const auth = { access_token: 't', domain: 'x.bitrix24.es' } as any;

test('Postgrados: la ficha no busca la negociación del lead (sigue como estaba)', async () => {
  assert.equal(marca.key, 'postgrados');
  assert.equal(marca.fichaEnLaNegociacion, false);
  const entidades = { lead: 700 };
  assert.deepEqual(await conNegociacionParaFicha(entidades, auth), { lead: 700 });
  assert.deepEqual(llamadas, []);
});
