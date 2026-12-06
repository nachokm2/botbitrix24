import { test, mock, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

// Formularios de WhatsApp de los anuncios de Carver → contacto y prospecto (crm/formularioWhatsApp.ts), 03-12-2026.
process.env.MARCA = 'carver';
process.env.NODE_ENV = 'test';
process.env.REDIS_URL = '';
process.env.DATABASE_URL = '';

const llamadas: Array<{ method: string; params: any }> = [];
const avisos: Array<{ method: string; params: any }> = [];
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
    callBitrix: async (method: string, params: any) => void avisos.push({ method, params }),
    callBitrixEnvelope: async () => ({ result: {} }),
    callCrmEnvelope: async (method: string, params: any) => ({ result: await responder(method, params) }),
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
const lead = (x: object) => ({ ID: '7', IM: im(31), CONTACT_ID: '40', STATUS_SEMANTIC_ID: 'S', DATE_CREATE: '2026-01-01T10:00:00+03:00', LAST_ACTIVITY_TIME: '2026-12-04T15:38:28+03:00', ...x });
const RESPUESTAS = {
  screen_0__0: 'Ana María Pérez Soto',
  screen_0__1: 'Ana@Correo.com',
  screen_0_Programa_de_inters_2: '0_Maestría_en_Neurodivergencia',
  screen_0_Gnero_3: '1_Femenino',
  screen_0_Edad_4: '34',
  flow_token: 'unused',
  flow_id: '1771282484360851',
};
const webhook = (id: string, r: unknown = RESPUESTAS) => ({
  object: 'whatsapp_business_account',
  entry: [{ changes: [{ field: 'messages', value: { messages: [
    { id, from: TEL, type: 'interactive', interactive: { type: 'nfm_reply', nfm_reply: { name: 'flow', body: 'Sent', response_json: JSON.stringify(r) } } },
  ] } }] }],
});
const actualizaciones = (tipo = 'contact') => llamadas.filter((l) => l.method === `crm.${tipo}.update`).map((l) => l.params);

beforeEach(() => {
  llamadas.length = 0;
  auditorias.length = 0;
  avisos.length = 0;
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
    'crm.lead.get': () => ({}),
    'crm.lead.update': () => true,
    'crm.activity.list': () => [],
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

test('si el chat está en un prospecto abierto, se actualizan el prospecto y su contacto', async () => {
  // Primer formulario real (04-12-2026): ningún contacto tenía el chat de Carver; lo tenía el lead.
  respuestas['crm.duplicate.findbycomm'] = () => ({ CONTACT: [10, 40], LEAD: [7] });
  respuestas['crm.contact.list'] = () => [{ ID: '10', IM: im(17) }, { ID: '40', IM: [] }];
  respuestas['crm.lead.list'] = () => [lead({ STATUS_SEMANTIC_ID: 'P' })];
  await procesarWebhook(webhook('wamid.5'), [0]);
  assert.equal(actualizaciones()[0].id, 40);
  assert.deepEqual(actualizaciones('lead'), [{
    id: 7,
    fields: {
      UF_CRM_LEAD_1685750463854: 'Maestría en Neurodivergencia',
      UF_CRM_1785272833: '38265',
      UF_CRM_LEAD_1744147612426: '26585', // 34 años → «25-35»
      NAME: 'Ana María',
      LAST_NAME: 'Pérez Soto',
      EMAIL: [{ VALUE: 'ana@correo.com', VALUE_TYPE: 'WORK' }],
    },
  }]);
});

test('el prospecto recién convertido se actualiza; el cerrado hace meses o el de otro contacto, no', async () => {
  respuestas['crm.duplicate.findbycomm'] = () => ({ CONTACT: [40], LEAD: [7] });
  respuestas['crm.contact.list'] = () => [{ ID: '40', IM: im(31), LAST_ACTIVITY_TIME: '2026-12-04T16:00:00+03:00' }];
  let n = 0;
  const actualizados = async (x: object) => {
    llamadas.length = 0;
    respuestas['crm.lead.list'] = () => [lead(x)];
    await procesarWebhook(webhook(`wamid.lead${++n}`), [0]);
    return actualizaciones('lead').length;
  };
  assert.equal(await actualizados({ DATE_CREATE: new Date().toISOString() }), 1);
  assert.equal(await actualizados({ DATE_CREATE: '2026-03-01T10:00:00+03:00' }), 0);
  assert.equal(await actualizados({ STATUS_SEMANTIC_ID: 'P', CONTACT_ID: '99' }), 0);
});

test('un prospecto sin contacto también recibe los datos', async () => {
  respuestas['crm.duplicate.findbycomm'] = () => ({ LEAD: [7] });
  respuestas['crm.lead.list'] = () => [lead({ STATUS_SEMANTIC_ID: 'P', CONTACT_ID: null })];
  await procesarWebhook(webhook('wamid.6'), [0]);
  assert.deepEqual([actualizaciones().length, actualizaciones('lead').length], [0, 1]);
});

test('un reintento de Meta no escribe dos veces', async () => {
  await procesarWebhook(webhook('wamid.2'), [0]);
  await procesarWebhook(webhook('wamid.2'), [0]);
  assert.equal(actualizaciones().length, 1);
});

test('el programa se reconoce aunque Meta quite las letras con tilde', () => {
  const programa = (v: string) => F.leerFormulario({ respuestas: { screen_0_Programa_de_inters_2: v } }).datos.programa;
  assert.equal(programa('2_Maestra_en_Psicologa'), 'Maestría en Psicología');
  assert.equal(programa('Maestría en Salud Mental'), 'Maestría en Salud Mental');
});

test('reconoce las opciones de género y la edad escrita con palabras', () => {
  const genero = (v: string) => F.leerFormulario({ respuestas: { screen_0_Gnero_3: v } }).datos.genero;
  assert.deepEqual([genero('0_Femenino'), genero('1_Masculino'), genero('2_Prefiero_no_decirlo')], ['femenino', 'masculino', 'sinEspecificar']);
  assert.equal(F.leerFormulario({ respuestas: { screen_0_Edad_3: '34 años' } }).datos.edad, 34);
});

test('si las fichas todavía no existen, reintenta; si nunca aparecen, queda en espera y pasa al reiniciar', async () => {
  let n = 0;
  respuestas['crm.duplicate.findbycomm'] = () => (++n === 1 ? [] : { CONTACT: [20] });
  await procesarWebhook(webhook('wamid.7'), [0, 0]);
  assert.equal(actualizaciones().length, 1);
  respuestas['crm.duplicate.findbycomm'] = () => [];
  await procesarWebhook(webhook('wamid.8'), [0, 0]);
  assert.equal(auditorias.at(-1).type, 'formulario_wa_sin_guardar');
  respuestas['crm.duplicate.findbycomm'] = () => ({ CONTACT: [20] });
  await F.retomarFormularios();
  await F.retomarFormularios(); // ya no queda nada en espera
  assert.equal(actualizaciones().length, 2);
});

test('un formulario sin conectar no escribe en Bitrix, avisa una vez y pasa al conectarlo', async () => {
  const nuevo = { ...RESPUESTAS, flow_id: '555' };
  await procesarWebhook(webhook('wamid.9', nuevo), [0]);
  await procesarWebhook(webhook('wamid.10', nuevo), [0]);
  await F.retomarFormularios();
  assert.equal(llamadas.length, 0);
  assert.equal(avisos.length, 1);
  assert.match(avisos[0].params.MESSAGE, /\(555\)\. Pregunta: nombre, correo, Programa de inters, Gnero, Edad\./);
  F.FORMULARIOS_CONECTADOS['555'] = { nombre: 'Nuevo' };
  await F.retomarFormularios();
  assert.equal(actualizaciones().length, 2);
});

test('«WA - MBA» se reconoce por su anuncio cuando Meta no manda el identificador, y guarda su programa', () => {
  const respuestas = { screen_0__0: 'Luis Rojas', screen_0__1: 'luis@correo.com', screen_0_Gnero_2: '0_Másculino', screen_0_Edad_3: '40' };
  const esperado = { nombre: 'Luis Rojas', correo: 'luis@correo.com', genero: 'masculino', edad: 40, programa: 'Maestría en Administración de Empresas MBA' };
  const porAnuncio = F.leerFormulario({ respuestas, anuncio: 'ad 120256720438440285' });
  assert.deepEqual([porAnuncio.conectado, porAnuncio.datos], ['WA - MBA', esperado]);
  assert.deepEqual(F.leerFormulario({ respuestas: { ...respuestas, flow_id: 2087216688602895 } }).datos, esperado);
  assert.equal(F.leerFormulario({ respuestas }).conectado, undefined);
  // Mismo anuncio con el formulario editado: una pregunta nueva no se pierde en silencio.
  assert.equal(F.leerFormulario({ respuestas: { ...respuestas, screen_0_Pas_4: 'Colombia' }, anuncio: 'ad 120256720438440285' }).conectado, undefined);
});

test('sin identificador ni anuncio pasa a Bitrix si se reconocen todas las preguntas y pregunta el programa', async () => {
  // Los dos formularios reales de Psicología del 04 y 05-12-2026 llegaron así y quedaron en espera.
  const { flow_id, ...sinIdentificador } = RESPUESTAS;
  await procesarWebhook(webhook('wamid.11', sinIdentificador), [0]);
  assert.equal(actualizaciones()[0].fields.UF_CRM_64C92DE4B1334, 'Maestría en Neurodivergencia');
  assert.equal(auditorias.at(-1).type, 'formulario_wa_guardado');
  assert.equal(avisos.length, 0);
  // Con una pregunta que no se reconoce, o con identificador sin conectar, sigue esperando.
  assert.equal(F.leerFormulario({ respuestas: { ...sinIdentificador, screen_0_Pas_5: 'Colombia' } }).conectado, undefined);
  assert.equal(F.leerFormulario({ respuestas: { ...sinIdentificador, flow_id: '556' } }).conectado, undefined);
});

test('lo que estaba en espera sin identificador pasa a Bitrix al reiniciar', async () => {
  const { flow_id, ...sinIdentificador } = RESPUESTAS;
  respuestas['crm.duplicate.findbycomm'] = () => [];
  await procesarWebhook(webhook('wamid.12', sinIdentificador), [0]);
  assert.equal(actualizaciones().length, 0);
  respuestas['crm.duplicate.findbycomm'] = () => ({ CONTACT: [20] });
  await F.retomarFormularios();
  assert.equal(actualizaciones().length, 1);
});

test('el aviso de un formulario sin identificador no calla el de otro con otras preguntas', async () => {
  // El 04-12-2026, el aviso de «WA - MBA» sin identificador calló durante una semana los de Psicología.
  const mba = { screen_0__0: 'Luis Rojas', screen_0__1: 'luis@correo.com', screen_0_Gnero_2: '0_Masculino', screen_0_Edad_3: '40' };
  await procesarWebhook(webhook('wamid.13', mba), [0]);
  await procesarWebhook(webhook('wamid.14', mba), [0]);
  await procesarWebhook(webhook('wamid.15', { ...mba, screen_0_Pas_4: 'Chile' }), [0]);
  assert.equal(avisos.length, 2);
  assert.equal(llamadas.length, 0);
});

test('quien no muestra su teléfono (nombre de usuario) se encuentra por la sesión del chat con su id de WhatsApp', async () => {
  // Seis chats de los anuncios del 04 al 06-12-2026 llegaron así: Meta manda from_user_id y no from.
  const ID = 'CO.1234567890123456';
  const w = webhook('wamid.16');
  const m: any = w.entry[0].changes[0].value.messages[0];
  delete m.from;
  m.from_user_id = ID;
  m.timestamp = String(Math.floor(Date.now() / 1000));
  assert.deepEqual(formulariosDelWebhook(w).map((f) => [f.telefono, f.usuario]), [['', ID]]);
  respuestas['crm.activity.list'] = () => [
    { ID: '1', OWNER_TYPE_ID: '1', OWNER_ID: '8', PROVIDER_PARAMS: { USER_CODE: `ank_chats_app24_ca_whats_app|31|${TEL}|77` } },
    { ID: '2', OWNER_TYPE_ID: '1', OWNER_ID: '7', PROVIDER_PARAMS: { USER_CODE: `ank_chats_app24_ca_whats_app|31|${ID}|9` } },
  ];
  respuestas['crm.lead.list'] = (p) => (p.filter.ID === 7 ? [{ ID: '7', CONTACT_ID: '40', STATUS_SEMANTIC_ID: 'S', DATE_CREATE: new Date().toISOString() }] : []);
  await procesarWebhook(w, [0]);
  assert.deepEqual([actualizaciones()[0].id, actualizaciones('lead')[0].id], [40, 7]);
  assert.equal(actualizaciones()[0].fields.UF_CRM_64C92DE4B1334, 'Maestría en Neurodivergencia');
  assert.equal(llamadas.some((l) => l.method === 'crm.duplicate.findbycomm'), false);
  // La sesión se busca hacia atrás desde el formulario: el chat pudo empezar antes.
  const filtro = llamadas.find((l) => l.method === 'crm.activity.list')!.params.filter;
  assert.ok(Date.parse(filtro['>=CREATED']) <= Date.now() - 2 * 86_400_000);
});

test('sin teléfono ni id de usuario no hay con qué buscar la ficha', () => {
  const w = webhook('wamid.17');
  delete (w.entry[0].changes[0].value.messages[0] as any).from;
  assert.deepEqual(formulariosDelWebhook(w), []);
});

test('ignora los mensajes normales', () => {
  assert.deepEqual(formulariosDelWebhook({ object: 'whatsapp_business_account', entry: [{ changes: [{ value: { messages: [{ id: 'x', from: TEL, type: 'text', text: { body: 'hola' } }], statuses: [{}] } }] }] }), []);
});
