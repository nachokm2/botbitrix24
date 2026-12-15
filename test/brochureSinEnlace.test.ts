import { test, mock } from 'node:test';
import assert from 'node:assert/strict';

// Pedido del usuario del 15-12-2026: el brochure de Carver tiene que llegar como ARCHIVO, no como enlace de Bitrix.
// Entre el 07 y el 15-12 salieron 338 brochures y 322 cayeron al enlace (el teléfono se buscaba solo en el contacto).
// Si el archivo no sale, el bot ya no pega el enlace: promete, registra la solicitud y deja reintentar.
process.env.MARCA = 'carver';
process.env.NODE_ENV = 'test';
process.env.REDIS_URL = '';
process.env.CHATAPP_LICENSE_ID = '50126';

mock.module('../src/bitrix/client.ts', {
  namedExports: {
    callBitrix: async () => ({}),
    callCrm: async () => ({}),
    callBitrixEnvelope: async () => ({ result: {} }),
    callCrmEnvelope: async () => ({ result: [], total: 0, next: null }),
    callWebhook: async () => ({}),
  },
});
mock.module('../src/obs/audit.ts', { namedExports: { audit: async () => {} } });

let envio: any = { enviado: true, nombre: 'M. Psicología - Carver University.pdf' };
const llamadas: any[] = [];
mock.module('../src/core/brochureArchivo.ts', {
  namedExports: {
    enviarBrochurePorWhatsApp: async (...args: any[]) => {
      llamadas.push(args);
      return envio;
    },
  },
});

globalThis.fetch = (async () => ({
  status: 200,
  headers: { get: (h: string) => (h.toLowerCase() === 'content-type' ? 'application/pdf' : null) },
  arrayBuffer: async () => Buffer.from('%PDF-1.7 ...'),
  text: async () => '',
})) as any;

const { executeTool } = await import('../src/ai/toolRunner');
const { WHATSAPP_PROFILE } = await import('../src/core/channel');

const ctx = (ultimoMensajeCliente: string, conversationId: string) =>
  ({
    profile: WHATSAPP_PROFILE,
    auth: { domain: 'test.bitrix24.com', access_token: 'tok' },
    conversationId,
    crmEntities: { lead: 55 },
    chatId: '777',
    ultimoMensajeCliente,
  }) as any;

test('si el archivo sale, el modelo no recibe ningún enlace', async () => {
  envio = { enviado: true, nombre: 'M. Psicología - Carver University.pdf' };
  const r: any = await executeTool('obtener_brochure', { programa: 'Maestría en Psicología' }, ctx('Hola', 'chat-sinenlace-1'));
  assert.equal(r.ok, true);
  assert.equal(r.entregadoComo, 'archivo_pdf');
  assert.equal(r.url, undefined);
  assert.match(r.nota, /NO pegues ningún enlace/);
});

test('el envío recibe el chat de la persona, para mandarle el archivo a esa conversación', async () => {
  envio = { enviado: true, nombre: 'x.pdf' };
  llamadas.length = 0;
  await executeTool('obtener_brochure', { programa: 'Maestría en Psicología' }, ctx('Hola', 'chat-sinenlace-2'));
  assert.equal(llamadas.length, 1);
  assert.deepEqual(llamadas[0][1], { lead: 55 });
  assert.equal(llamadas[0][3], '777');
});

test('si el archivo NO sale, no se entrega el enlace de Bitrix: se promete y se registra la solicitud', async () => {
  envio = { enviado: false, motivo: 'fallo_envio' };
  const r: any = await executeTool('obtener_brochure', { programa: 'Maestría en Psicología' }, ctx('Hola', 'chat-sinenlace-3'));
  assert.equal(r.ok, false);
  assert.equal(r.motivo, 'archivo_no_enviado');
  assert.equal(r.url, undefined);
  assert.match(r.nota, /NO compartas ningún enlace/);
  assert.match(r.nota, /registrar_interes_crm/);
});

test('tras un fallo se puede reintentar: no queda marcado como «ya enviado»', async () => {
  const id = 'chat-sinenlace-4';
  envio = { enviado: false, motivo: 'sin_telefono' };
  await executeTool('obtener_brochure', { programa: 'Maestría en Psicología' }, ctx('Hola', id));
  envio = { enviado: true, nombre: 'x.pdf' };
  const r: any = await executeTool('obtener_brochure', { programa: 'Maestría en Psicología' }, ctx('¿Y los requisitos?', id));
  assert.equal(r.yaEnviado, undefined);
  assert.equal(r.entregadoComo, 'archivo_pdf');
});

test('con el envío de archivos desactivado (otra marca) sigue el enlace de siempre', async () => {
  envio = { enviado: false, motivo: 'desactivado' };
  const r: any = await executeTool('obtener_brochure', { programa: 'Maestría en Psicología' }, ctx('Hola', 'chat-sinenlace-5'));
  assert.equal(r.ok, true);
  assert.equal(r.entregadoComo, 'enlace');
  assert.ok(r.url);
});
