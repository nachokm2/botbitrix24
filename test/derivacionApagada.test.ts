import { test, mock } from 'node:test';
import assert from 'node:assert/strict';

// DERIVACION_APAGADA=true (30-12-2026): con el bot atendiendo todo el WhatsApp de Carver, el usuario pidió que no derive
// ningún chat ni cambie el responsable de ninguna negociación. escalar_a_humano no entrega, no reasigna, no mueve de
// etapa ni crea tarea; la retención de clic a WhatsApp no corre.
process.env.REDIS_URL = '';
process.env.DATABASE_URL = '';
process.env.NODE_ENV = 'test';
process.env.DERIVACION_APAGADA = 'true';
process.env.CTWA_INTERACCIONES_ANTES_DE_ASESOR = '3';
process.env.CTWA_RESPONSABLE_RETENIDA = '45';

const llamadas: { method: string; params: any }[] = [];
mock.module('../src/bitrix/client.ts', {
  namedExports: {
    callBitrix: async (method: string, params: any) => {
      llamadas.push({ method, params });
      return {};
    },
    callCrm: async (method: string, params: any) => {
      llamadas.push({ method, params });
      return {};
    },
    callBitrixEnvelope: async () => ({ result: {} }),
    callCrmEnvelope: async () => ({ result: {}, total: 0 }),
    callWebhook: async () => ({}),
  },
});

const derivaciones: unknown[] = [];
mock.module('../src/crm/asignacionAsesores.ts', {
  namedExports: {
    asignarAsesorPorTurno: async (entities: unknown) => {
      derivaciones.push(['turno', entities]);
      return true;
    },
    olvidarNoPiloto: async () => {},
    derivarAResponsableFijo: async (entities: unknown) => {
      derivaciones.push(['fijo', entities]);
      return { asesor: 900003, alPuntoDeEntrada: true };
    },
    programaCoincide: () => false,
  },
});

const { executeTool } = await import('../src/ai/toolRunner');
const { WHATSAPP_PROFILE } = await import('../src/core/channel');
const { retencionCtwaActiva } = await import('../src/core/botPorAnuncio');
const { config } = await import('../src/config');

const nuevoCtx = () =>
  ({
    auth: { domain: 'test.bitrix24.com', access_token: 'tok' },
    conversationId: 'chat-sin-derivar-1',
    chatId: '1456309',
    botId: 1,
    crmEntities: { deal: 900001, contact: 900002 },
    crmEntity: { type: 'deal', id: 900001 },
    profile: WHATSAPP_PROFILE,
  }) as any;

test('DERIVACION_APAGADA se lee de la variable', () => {
  assert.equal(config.derivacionApagada, true);
});

test('escalar_a_humano con la derivación apagada: no entrega el chat ni toca la negociación', async () => {
  llamadas.length = 0;
  derivaciones.length = 0;
  const ctx = nuevoCtx();
  const r = await executeTool('escalar_a_humano', { motivo: 'pide hablar con un asesor' }, ctx);

  assert.equal(r.ok, true);
  assert.equal(r.escalado, false);
  assert.match(String(r.mensaje), /TÚ sigues atendiéndola/);
  assert.notEqual(ctx.transferirAOperador, true, 'no se marca la entrega del chat');
  assert.equal(ctx.entregarA, undefined);
  assert.deepEqual(derivaciones, [], 'no se reasigna la negociación (ni al punto de entrada ni por turno)');
  assert.ok(!llamadas.some((l) => l.method === 'crm.deal.update'), 'no se cambia responsable ni etapa');
  assert.ok(!llamadas.some((l) => /^tasks\./.test(l.method)), 'no se crea tarea');
  assert.ok(!llamadas.some((l) => /imopenlines\.(bot\.session|operator)/.test(l.method)), 'no se entrega la sesión');
});

test('la retención de clic a WhatsApp no corre con la derivación apagada', () => {
  assert.equal(retencionCtwaActiva(), false);
});
