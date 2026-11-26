import { test, mock } from 'node:test';
import assert from 'node:assert/strict';

// Seguimiento con plantilla de utilidad a quien dejó sus datos en el formulario de India y no contestó
// (26-11-2026): 27 de 35 leads quedaban sin un segundo contacto porque la plantilla de marketing fallaba.
process.env.NODE_ENV = 'test';
process.env.REDIS_URL = '';
process.env.MARCA = 'carver';
process.env.INTERNACIONAL_PREFIJOS = '+91';
process.env.INTERNACIONAL_SEGUIMIENTO_ACTIVO = 'true';
process.env.INTERNACIONAL_SEGUIMIENTO_PLANTILLAS = 'plantilla-1,plantilla-2';
process.env.INTERNACIONAL_SEGUIMIENTO_ETAPA = 'C73:UC_PRUEBA';
process.env.INTERNACIONAL_SEGUIMIENTO_TITULO = 'India AI@Work';
process.env.CHATAPP_LICENSE_ID = '1';

const AHORA = new Date('2026-11-27T06:00:00Z'); // 11:30 en India
const seg = AHORA.getTime() / 1000;
const hace = (horas: number) => seg - horas * 3600;
const entregado = (horas: number) => ({ time: hace(horas), fromMe: true, status: 'delivered', texto: 'Hi X, we received your request' });

// Teléfono → chat de ChatApp.
const chats = new Map<string, any[]>();
const enviadas: Array<{ phoneE164: string; templateId: string; params: string[] }> = [];
const llamadasCrm: Array<{ method: string; params: any }> = [];

const deals = [
  { ID: '101', CONTACT_ID: '11', DATE_CREATE: new Date((hace(22) - 60) * 1000).toISOString() },
  { ID: '102', CONTACT_ID: '12', DATE_CREATE: new Date((hace(22) - 60) * 1000).toISOString() },
  { ID: '103', CONTACT_ID: '13', DATE_CREATE: new Date((hace(5) - 60) * 1000).toISOString() },
  { ID: '104', CONTACT_ID: '14', DATE_CREATE: new Date((hace(22) - 60) * 1000).toISOString() },
  { ID: '106', CONTACT_ID: '16', DATE_CREATE: new Date((hace(22) - 60) * 1000).toISOString() },
  { ID: '105', CONTACT_ID: '15', DATE_CREATE: new Date((hace(22) - 60) * 1000).toISOString() }, // número de Chile
];
const contactos = [
  { ID: '11', NAME: 'RAHUL SHARMA', PHONE: [{ VALUE: '9812345678' }] }, // 10 dígitos: así lo deja el formulario
  { ID: '12', NAME: 'Priya', PHONE: [{ VALUE: '+919812345679' }] },
  { ID: '13', NAME: 'Amit', PHONE: [{ VALUE: '+919812345680' }] },
  { ID: '14', NAME: 'Sunita', PHONE: [{ VALUE: '+919812345681' }] },
  { ID: '15', NAME: 'Pedro', PHONE: [{ VALUE: '+56912345678' }] },
  { ID: '16', NAME: 'Neha', PHONE: [{ VALUE: '+919812345682' }] },
];

mock.module('../src/bitrix/client.ts', {
  namedExports: {
    callBitrix: async () => true,
    callCrm: async (method: string, params: any) => {
      llamadasCrm.push({ method, params });
      if (method === 'crm.deal.list') return deals;
      if (method === 'crm.contact.list') return contactos;
      return 1;
    },
    callBitrixEnvelope: async () => ({ result: {} }),
    callCrmEnvelope: async () => ({ result: [], total: 0, next: null }),
    callWebhook: async () => ({}),
  },
});
mock.module('../src/whatsapp/chatapp.ts', {
  namedExports: {
    enviarPlantilla: async (o: any) => {
      enviadas.push(o);
      return { ok: true, messageId: 'm1' };
    },
    historialChat: async (tel: string) => ({ ok: true, mensajes: chats.get(tel.replace(/\D/g, '')) ?? [] }),
    listarPlantillas: async () => [],
    enviarArchivo: async () => ({ ok: true }),
  },
});

// Sin Redis, estaExcluido responde «sí» a todos (más barato no escribir que escribirle a quien pidió que no):
// en la prueba se simula una lista donde solo está el contacto 14.
const exclusionReal = await import('../src/crm/exclusion');
mock.module('../src/crm/exclusion.ts', {
  namedExports: { ...exclusionReal, estaExcluido: async (o: { contactId?: number }) => o.contactId === 14 },
});

const S = await import('../src/crm/seguimientoPlantillasInternacional');
const auth = { domain: 'test.bitrix24.com', access_token: 'x' } as any;

chats.set('919812345678', [entregado(21)]); // 101: leyó la primera plantilla hace 21 h y no contestó
chats.set('919812345679', [entregado(21), { time: hace(20), fromMe: false, status: '', texto: 'Yes, I have a question' }]); // 102: contestó
chats.set('919812345680', [entregado(5)]); // 103: apenas pasaron 5 h
chats.set('919812345681', [entregado(21)]); // 104: está en la lista de exclusión (pidió que no le escribieran)
chats.set('919812345682', [{ time: hace(21), fromMe: true, status: 'failed', texto: 'Hi X' }]); // 106: no le llegó

// ── La decisión, pura ─────────────────────────────────────────────────────────────────────────────
const base = { creadoSeg: hace(100), ahora: seg, horas: [20, 48], plantillas: 2 };

test('decide a las 20 h del último mensaje y solo si no contestó y le llegó', () => {
  assert.deepEqual(S.decidirSeguimiento({ ...base, mensajes: [entregado(21)], enviados: 0 }), { enviar: true, indice: 0 });
  assert.deepEqual(S.decidirSeguimiento({ ...base, mensajes: [entregado(19)], enviados: 0 }), { enviar: false, motivo: 'aun_no' });
  assert.deepEqual(S.decidirSeguimiento({ ...base, mensajes: [], enviados: 0 }), { enviar: false, motivo: 'sin_envios' });
  assert.deepEqual(
    S.decidirSeguimiento({ ...base, mensajes: [{ time: hace(30), fromMe: true, status: 'sent', texto: '' }], enviados: 0 }),
    { enviar: false, motivo: 'ultimo_sin_entregar' },
  );
  // Tocar un botón también es contestar: de ahí en adelante lo atiende el bot.
  assert.deepEqual(
    S.decidirSeguimiento({ ...base, mensajes: [entregado(30), { time: hace(25), fromMe: false, status: '', texto: 'Not now' }], enviados: 0 }),
    { enviar: false, motivo: 'contesto' },
  );
});

test('lo que escribió antes de que se creara la negociación no cuenta', () => {
  const viejo = { time: hace(400), fromMe: false, status: '', texto: 'Hello! Can I get more info on this?' };
  assert.deepEqual(S.decidirSeguimiento({ ...base, mensajes: [viejo, entregado(21)], enviados: 0 }), { enviar: true, indice: 0 });
});

test('la segunda plantilla espera 48 h tras la primera, y después de la última no hay más', () => {
  assert.deepEqual(S.decidirSeguimiento({ ...base, mensajes: [entregado(100), entregado(49)], enviados: 1 }), { enviar: true, indice: 1 });
  assert.deepEqual(S.decidirSeguimiento({ ...base, mensajes: [entregado(100), entregado(30)], enviados: 1 }), { enviar: false, motivo: 'aun_no' });
  assert.deepEqual(S.decidirSeguimiento({ ...base, mensajes: [entregado(100), entregado(49)], enviados: 2 }), { enviar: false, motivo: 'completo' });
});

test('el nombre de la plantilla: primer nombre, bien escrito, o «there»', () => {
  assert.equal(S.primerNombre('RAHUL SHARMA'), 'Rahul');
  assert.equal(S.primerNombre('  priya  kumar'), 'Priya');
  assert.equal(S.primerNombre('😀'), 'there');
  assert.equal(S.primerNombre(undefined), 'there');
});

// ── Una pasada completa ───────────────────────────────────────────────────────────────────────────
test('simular no manda nada y cuenta a quién le tocaría', async () => {
  enviadas.length = 0;
  const r = await S.correrSeguimientoPlantillas(auth, { simular: true, ahora: AHORA });
  assert.equal(r.candidatos, 5, 'el número de Chile no entra');
  assert.equal(r.enviados, 2, 'sin Redis la simulación no puede consultar la lista de exclusión: cuenta también al excluido');
  assert.equal(enviadas.length, 0);
});

test('fuera de la franja de India no se manda nada', async () => {
  enviadas.length = 0;
  const r = await S.correrSeguimientoPlantillas(auth, { ahora: new Date('2026-11-27T21:00:00Z') }); // 02:30 en India
  assert.equal(enviadas.length, 0);
  assert.equal(r.descartados.fuera_de_horario, 1);
});

test('manda la primera plantilla solo a quien corresponde, una vez, y deja constancia', async () => {
  enviadas.length = 0;
  llamadasCrm.length = 0;
  const r = await S.correrSeguimientoPlantillas(auth, { ahora: AHORA });
  assert.equal(enviadas.length, 1);
  assert.deepEqual(enviadas[0], { phoneE164: '+919812345678', templateId: 'plantilla-1', params: ['Rahul'] });
  assert.equal(r.enviados, 1);
  assert.equal(r.descartados.contesto, 1);
  assert.equal(r.descartados.aun_no, 1);
  assert.equal(r.descartados.ultimo_sin_entregar, 1);
  assert.equal(r.descartados.excluido, 1);
  assert.ok(llamadasCrm.some((l) => l.method === 'crm.timeline.comment.add' && l.params.fields.ENTITY_ID === 101), 'comentario en la negociación');

  // Otra pasada enseguida: ahora le tocaría la segunda, y esa espera 48 h tras el último mensaje.
  enviadas.length = 0;
  await S.correrSeguimientoPlantillas(auth, { ahora: AHORA });
  assert.equal(enviadas.length, 0);
});

test('con el seguimiento apagado o sin plantillas no hace nada', async () => {
  enviadas.length = 0;
  const r = await S.correrSeguimientoPlantillas(auth, { ahora: AHORA, plantillas: [] });
  assert.equal(r.candidatos, 0);
  assert.equal(enviadas.length, 0);
});
