import { test, mock } from 'node:test';
import assert from 'node:assert/strict';

// avisarAlResponsable con soloResponsable (30-12-2026): sin responsable válido no se le avisa a nadie; sin la opción,
// va al supervisor como siempre. Datos inventados.
process.env.REDIS_URL = '';
process.env.NODE_ENV = 'test';
process.env.BITRIX_SUPERVISOR_ID = '900099';

const notificados: number[] = [];
mock.module('../src/bitrix/client.ts', {
  namedExports: {
    callBitrix: async (method: string, params: any) => {
      if (method === 'im.notify.personal.add') notificados.push(Number(params.USER_ID));
      return {};
    },
    callCrm: async () => ({}),
  },
});
let responsable: any = null;
mock.module('../src/crm/directory.ts', { namedExports: { getDealAsesores: async () => ({ responsable }) } });
mock.module('../src/crm/equipo.ts', { namedExports: { esAsesorValido: (r: any) => Boolean(r?.id) } });
mock.module('../src/obs/audit.ts', { namedExports: { audit: async () => {} } });

const { avisarAlResponsable } = await import('../src/crm/avisoAsesor');
const auth = { domain: 'test.bitrix24.com', access_token: 'tok' } as any;
const base = { tipo: 'promesa' as const, dealId: 900001, titulo: 'Pendiente', detalle: 'algo', ttlSeg: 60 };

test('soloResponsable sin responsable: no avisa a nadie', async () => {
  notificados.length = 0;
  const r = await avisarAlResponsable({ ...base, dialogId: 'chat-a', soloResponsable: true }, auth);
  assert.deepEqual([r.avisado, r.motivo], [false, 'sin_responsable']);
  assert.deepEqual(notificados, []);
});

test('soloResponsable con responsable: le avisa a él', async () => {
  notificados.length = 0;
  responsable = { id: 900010 };
  const r = await avisarAlResponsable({ ...base, dialogId: 'chat-b', soloResponsable: true }, auth);
  assert.equal(r.avisado, true);
  assert.deepEqual(notificados, [900010]);
});

test('sin la opción y sin responsable: va al supervisor, como siempre', async () => {
  notificados.length = 0;
  responsable = null;
  const r = await avisarAlResponsable({ ...base, dialogId: 'chat-c' }, auth);
  assert.equal(r.avisado, true);
  assert.deepEqual(notificados, [900099]);
});
