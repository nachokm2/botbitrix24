import { test, mock, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

// Formulario de WhatsApp de los anuncios de Carver → contacto (crm/formularioWhatsApp.ts), 03-12-2026.
process.env.MARCA = 'carver';
process.env.NODE_ENV = 'test';
process.env.REDIS_URL = '';
process.env.DATABASE_URL = '';

const llamadas: Array<{ method: string; params: any }> = [];
let respuestas: Record<string, (p: any) => any> = {};
const responder = async (method: string, params: any) => {
  llamadas.push({ method, params });
  const r = respuestas[method];
  if (!r) throw new Error(`llamada inesperada a ${method}`);
  return r(params);
};
mock.module('../src/bitrix/client.ts', {
  namedExports: {
    callCrm: responder,
    callBitrix: async () => ({}),
    callBitrixEnvelope: async () => ({ result: {} }),
    callCrmEnvelope: async () => ({ result: [] }),
    callWebhook: async () => ({}),
  },
});
const auditorias: any[] = [];
mock.module('../src/obs/audit.ts', { namedExports: { audit: async (e: any) => void auditorias.push(e) } });

const F = await import('../src/crm/formularioWhatsApp');
const { procesarWebhook, formulariosDelWebhook } = await import('../src/routes/formularioWhatsApp');

const TEL = '56900000001';
const im = (linea: number) => [{ VALUE: `imol|ank_chats_app24_ca_whats_app|${linea}|${TEL}|77` }];
// Los campos y opciones reales del formulario del anuncio (Meta, flow 1771282484360851).
const RESPUESTAS = {
  screen_0__0: 'Ana María Pérez Soto',
  screen_0__1: 'Ana@Correo.com',
  screen_0_Programa_de_inters_2: '0_Maestría_en_Neurodivergencia',
  screen_0_Gnero_3: '1_Femenino',
  screen_0_Edad_4: '34',
  flow_token: 'unused',
};
const webhook = (id: string, r: unknown = RESPUESTAS) => ({
  object: 'whatsapp_business_account',
  entry: [{ changes: [{ field: 'messages', value: { messages: [
    { id, from: TEL, type: 'interactive', interactive: { type: 'nfm_reply', nfm_reply: { name: 'flow', body: 'Sent', response_json: JSON.stringify(r) } } },
  ] } }] }],
});
const actualizaciones = () => llamadas.filter((l) => l.method === 'crm.contact.update').map((l) => l.params);

beforeEach(() => {
  llamadas.length = 0;
  auditorias.length = 0;
  respuestas = {
    'crm.duplicate.findbycomm': () => ({ CONTACT: [10, 20, 30] }),
    // El 10 es de otra línea; de los otros dos, el 20 es el de la actividad más reciente.
    'crm.contact.list': () => [
      { ID: '10', IM: im(17), LAST_ACTIVITY_TIME: '2026-12-04T15:00:00+03:00' },
      { ID: '30', IM: im(31), LAST_ACTIVITY_TIME: '2026-11-01T10:00:00+03:00' },
      { ID: '20', IM: im(31), LAST_ACTIVITY_TIME: '2026-12-04T14:00:00+03:00' },
    ],
    'crm.contact.get': () => ({ EMAIL: [{ ID: '5', VALUE: 'vieja@correo.com', VALUE_TYPE: 'WORK' }] }),
    'crm.contact.update': () => true,
  };
});

test('guarda programa, género, edad, nombre y correo en el contacto del chat de Carver', async () => {
  await procesarWebhook(webhook('wamid.1'), [0]);
  assert.deepEqual(actualizaciones(), [{
    id: 20,
    fields: {
      UF_CRM_64C92DE4B1334: 'Maestría en Neurodivergencia',
      UF_CRM_CONTACT_1720650412576: '18397',
      UF_CRM_CONTACT_1720649861044: 34,
      NAME: 'Ana María',
      LAST_NAME: 'Pérez Soto',
      EMAIL: [{ ID: '5', VALUE: 'vieja@correo.com', VALUE_TYPE: 'WORK' }, { VALUE: 'ana@correo.com', VALUE_TYPE: 'WORK' }],
    },
  }]);
});

test('si el chat está en un lead, se actualiza el contacto de ese lead', async () => {
  // Primer formulario real (04-12-2026): ningún contacto tenía el chat de Carver; lo tenía el lead.
  respuestas['crm.duplicate.findbycomm'] = () => ({ CONTACT: [10, 40], LEAD: [7] });
  respuestas['crm.contact.list'] = () => [{ ID: '10', IM: im(17) }, { ID: '40', IM: [] }];
  respuestas['crm.lead.list'] = () => [{ ID: '7', IM: im(31), CONTACT_ID: '40', LAST_ACTIVITY_TIME: '2026-12-04T15:38:28+03:00' }];
  await procesarWebhook(webhook('wamid.5'), [0]);
  assert.equal(actualizaciones()[0].id, 40);
});

test('un reintento de Meta no escribe dos veces', async () => {
  await procesarWebhook(webhook('wamid.2'), [0]);
  await procesarWebhook(webhook('wamid.2'), [0]);
  assert.equal(actualizaciones().length, 1);
});

test('el programa se reconoce aunque Meta quite las letras con tilde', () => {
  const programa = (v: string) => F.leerFormulario({ TextInput_x: v }).datos.programa;
  assert.equal(programa('2_Maestra_en_Psicologa'), 'Maestría en Psicología');
  assert.equal(programa('Maestría en Salud Mental'), 'Maestría en Salud Mental');
});

test('las opciones de género van a su valor de la lista de Bitrix', () => {
  const genero = (v: string) => F.leerFormulario({ g: v }).datos.genero;
  assert.deepEqual([genero('0_Femenino'), genero('1_Masculino'), genero('2_Prefiero_no_decirlo')], ['18397', '18395', '18399']);
});

test('si el contacto todavía no existe, espera y reintenta; si nunca aparece, queda en la auditoría', async () => {
  let n = 0;
  respuestas['crm.duplicate.findbycomm'] = () => (++n === 1 ? [] : { CONTACT: [20] });
  assert.equal(await F.guardarFormulario(TEL, RESPUESTAS, {} as any, [0, 0]), 'actualizado');
  respuestas['crm.duplicate.findbycomm'] = () => [];
  assert.equal(await F.guardarFormulario(TEL, RESPUESTAS, {} as any, [0, 0]), 'sin_contacto');
  assert.equal(auditorias.at(-1).type, 'formulario_wa_sin_guardar');
});

test('el formulario de «WA - MBA», que no pregunta el programa, guarda los demás datos y no toca el programa', async () => {
  await procesarWebhook(webhook('wamid.4', { screen_0__0: 'Luis Rojas', screen_0__1: 'luis@correo.com', screen_0_Gnero_2: '0_Másculino', screen_0_Edad_3: '40' }), [0]);
  const f = actualizaciones()[0].fields;
  assert.deepEqual([f.NAME, f.LAST_NAME, f.UF_CRM_CONTACT_1720650412576, 'UF_CRM_64C92DE4B1334' in f], ['Luis', 'Rojas', '18395', false]);
});

test('ignora los mensajes normales y los formularios que no son de admisión', async () => {
  assert.deepEqual(formulariosDelWebhook({ object: 'whatsapp_business_account', entry: [{ changes: [{ value: { messages: [{ id: 'x', from: TEL, type: 'text', text: { body: 'hola' } }], statuses: [{}] } }] }] }), []);
  await procesarWebhook(webhook('wamid.3', { comentario: 'todo bien', flow_token: 'unused' }), [0]);
  assert.equal(llamadas.length, 0);
});
