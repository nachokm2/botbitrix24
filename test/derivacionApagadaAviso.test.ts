import { test, mock } from 'node:test';
import assert from 'node:assert/strict';

// DERIVACION_APAGADA (30-12-2026): el bot no entrega el chat ni toca la negociación, pero lo que queda pendiente se le
// avisa al responsable ACTUAL de la negociación. Sin eso, «lo consulto y te escribo» no le llegaba a nadie. Datos
// inventados.
process.env.REDIS_URL = '';
process.env.DATABASE_URL = '';
process.env.NODE_ENV = 'test';
process.env.DERIVACION_APAGADA = 'true';

const llamadas: { method: string; params: any }[] = [];
mock.module('../src/bitrix/client.ts', {
  namedExports: {
    callBitrix: async (method: string, params: any) => void llamadas.push({ method, params }),
    callCrm: async (method: string, params: any) => void llamadas.push({ method, params }),
    callBitrixEnvelope: async () => ({ result: {} }),
    callCrmEnvelope: async () => ({ result: {}, total: 0 }),
    callWebhook: async () => ({}),
  },
});
const avisos: any[] = [];
let respuestaAviso: any = { avisado: true, destino: 900010 };
mock.module('../src/crm/avisoAsesor.ts', {
  namedExports: {
    avisarAlResponsable: async (a: any) => {
      avisos.push(a);
      return respuestaAviso;
    },
  },
});
const auditorias: any[] = [];
mock.module('../src/obs/audit.ts', { namedExports: { audit: async (e: any) => void auditorias.push(e) } });

const { executeTool } = await import('../src/ai/toolRunner');
const { WHATSAPP_PROFILE } = await import('../src/core/channel');

const ctx = () =>
  ({
    auth: { domain: 'test.bitrix24.com', access_token: 'tok' },
    conversationId: 'chat-aviso-1',
    chatId: '900020',
    botId: 1,
    crmEntities: { deal: 900001, contact: 900002 },
    crmEntity: { type: 'deal', id: 900001 },
    profile: WHATSAPP_PROFILE,
  }) as any;

test('lo pendiente se le avisa al responsable actual, solo a él, sin entregar el chat', async () => {
  avisos.length = 0;
  auditorias.length = 0;
  const c = ctx();
  const r = await executeTool('escalar_a_humano', { motivo: 'Pregunta si tiene un beneficio adicional por un convenio.' }, c);
  assert.equal(r.escalado, false);
  assert.equal(avisos.length, 1);
  assert.equal(avisos[0].dealId, 900001);
  assert.equal(avisos[0].chatId, '900020');
  assert.equal(avisos[0].soloResponsable, true, 'sin responsable no va al supervisor');
  assert.match(avisos[0].detalle, /beneficio adicional por un convenio/);
  assert.notEqual(c.transferirAOperador, true);
  assert.ok(!llamadas.some((l) => l.method === 'crm.deal.update'), 'no se toca la negociación');
  const a = auditorias.find((e) => e.type === 'derivacion_apagada');
  assert.deepEqual([a.detail.avisado, a.detail.destino], [true, 900010]);
});

test('si el aviso falla, el bot sigue atendiendo igual', async () => {
  respuestaAviso = Promise.reject(new Error('caído'));
  const r = await executeTool('escalar_a_humano', { motivo: 'algo' }, ctx());
  assert.equal(r.ok, true);
  assert.equal(r.escalado, false);
  respuestaAviso = { avisado: true, destino: 900010 };
});
