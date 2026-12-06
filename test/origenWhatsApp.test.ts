import { test, mock, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// Página de la web y programa de los chats de WhatsApp de Carver → prospecto y negociación (crm/origenWhatsApp.ts), 06-12-2026.
process.env.MARCA = 'carver';
process.env.NODE_ENV = 'test';
process.env.REDIS_URL = '';
process.env.DATABASE_URL = '';
process.env.BITRIX_EMBUDOS_PROPIOS = '73';
process.env.BITRIX_UF_PROGRAMA = 'UF_CRM_647A82DCA58A7';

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
    callCrmEnvelope: async (method: string, params: any) => ({ result: await responder(method, params) }),
    callWebhook: async () => ({}),
  },
});
const auditorias: any[] = [];
mock.module('../src/obs/audit.ts', { namedExports: { audit: async (e: any) => void auditorias.push(e) } });

const { origenDelMensaje } = await import('../src/crm/origenWhatsApp');
const { procesarWebhook, mensajesConOrigen } = await import('../src/routes/formularioWhatsApp');

const TEL = '573000000002';
let n = 0;
const webhook = (texto: string, de = TEL, cuando = Date.now()) => ({
  object: 'whatsapp_business_account',
  entry: [{ changes: [{ field: 'messages', value: { messages: [
    { id: `wamid.o${++n}`, from: de, timestamp: String(Math.floor(cuando / 1000)), type: 'text', text: { body: texto } },
  ] } }] }],
});
const WEB_PSICOLOGIA = 'Hola, quiero información sobre la Maestría en Psicología de Carver University';
const actualizaciones = (tipo: string) => llamadas.filter((l) => l.method === `crm.${tipo}.update`).map((l) => l.params);

let fichas: { lead: any; deal: any };
beforeEach(() => {
  llamadas.length = 0;
  auditorias.length = 0;
  fichas = { lead: { ID: '7', UTM_SOURCE: null, UF_CRM_LEAD_1685750463854: '' }, deal: { ID: '70', UTM_SOURCE: null, UF_CRM_647A82DCA58A7: null } };
  respuestas = {
    // La sesión de la línea 31 que Bitrix abrió para el chat quedó en el prospecto 7, convertido en la negociación 70.
    'crm.activity.list': () => [{ ID: '1', OWNER_TYPE_ID: '1', OWNER_ID: '7', PROVIDER_PARAMS: { USER_CODE: `ank_chats_app24_ca_whats_app|31|${TEL}|77` } }],
    'crm.lead.list': () => [fichas.lead],
    'crm.deal.list': (p) => (p.filter?.ID ? [fichas.deal] : p.filter?.LEAD_ID === 7 ? [{ ID: '70' }] : []),
    'crm.lead.update': () => true,
    'crm.deal.update': () => true,
  };
});

test('reconoce los mensajes del fragmento de la web: programa y página', () => {
  assert.deepEqual(origenDelMensaje(WEB_PSICOLOGIA), { pagina: 'maestriaenpsicologia', programa: 'Maestría en Psicología' });
  assert.deepEqual(origenDelMensaje('Hola, quiero información sobre la Maestría en Administración de Empresas MBA de Carver University'), {
    pagina: 'maestriaenadministraciondeempresas',
    programa: 'Maestría en Administración de Empresas MBA',
  });
  assert.deepEqual(origenDelMensaje('Hola, quiero información sobre la Licenciatura en Psicología de Carver University'), {
    pagina: 'licenciaturaenpsicologia',
    programa: 'Licenciatura en Psicología',
  });
  assert.deepEqual(origenDelMensaje('Hola, quiero información sobre los programas de postgrado de Carver University'), { pagina: 'postgrado' });
  assert.deepEqual(origenDelMensaje('Hola, quiero información sobre los programas de Carver University (vengo de: Matrícula y costos)'), {
    pagina: 'Matrícula y costos',
  });
});

test('los botones de antes del fragmento cuentan como web sin página; el de «IA, Derecho» no da programa', () => {
  for (const t of [
    'Hola, quiero información sobre los programas de Carver University',
    'Hola, quiero información sobre el programa',
    // Estaba en todas las páginas de programa (06-12-2026): no es el programa de la persona.
    'Hola, quiero información sobre la Maestría en IA, Derecho y Gobernanza Digital de Carver University',
  ]) assert.deepEqual(origenDelMensaje(t), { pagina: 'sin identificar' }, t);
});

test('el programa que la persona escribe con sus palabras, sin origen web', () => {
  assert.deepEqual(origenDelMensaje('buenas tardes quiero info de la maestria en salud mental'), { programa: 'Maestría en Salud Mental' });
  assert.deepEqual(origenDelMensaje('me interesa el MBA'), { programa: 'Maestría en Administración de Empresas MBA' });
  assert.deepEqual(origenDelMensaje('Quisiera información de la maestría en administración de empresas'), { programa: 'Maestría en Administración de Empresas MBA' });
  // Solo el área, si es de un único programa; la de dos (maestría y licenciatura) no se adivina.
  assert.deepEqual(origenDelMensaje('info sobre salud mental por favor'), { programa: 'Maestría en Salud Mental' });
  assert.deepEqual(origenDelMensaje('me interesa ingeniería informática'), { programa: 'Licenciatura en Ingeniería Informática' });
  assert.equal(origenDelMensaje('quiero estudiar psicología'), null);
  assert.equal(origenDelMensaje('algo de administración de empresas'), null);
  for (const t of ['hola', 'Más información', 'Hola, quiero información sobre las maestrías de Carver University', '¡Hola! Quiero más información']) {
    assert.equal(origenDelMensaje(t), null, t);
  }
});

test('el fragmento de la web y el bot usan los mismos nombres de programa', () => {
  // Si alguien cambia un nombre en el fragmento, el bot dejaría de reconocerlo.
  const fragmento = readFileSync(new URL('../scripts/web/whatsapp-origen.html', import.meta.url), 'utf8');
  const pares = [...fragmento.matchAll(/'([a-z0-9ñáéíóú-]+)': '(la [^']+)'/g)];
  assert.ok(pares.length >= 16);
  for (const [, slug, nombre] of pares) {
    assert.deepEqual(origenDelMensaje(`Hola, quiero información sobre ${nombre} de Carver University`)?.pagina, slug, nombre);
  }
});

test('anota origen y programa en el prospecto y la negociación del chat', async () => {
  await procesarWebhook(webhook(WEB_PSICOLOGIA), [0]);
  const utm = { UTM_SOURCE: 'carver.university', UTM_MEDIUM: 'whatsapp', UTM_CONTENT: 'maestriaenpsicologia' };
  assert.deepEqual(actualizaciones('lead'), [{ id: 7, fields: { ...utm, UF_CRM_LEAD_1685750463854: 'Maestría en Psicología' } }]);
  assert.deepEqual(actualizaciones('deal'), [{ id: 70, fields: { ...utm, UF_CRM_647A82DCA58A7: 'Maestría en Psicología' } }]);
  assert.equal(auditorias.at(-1).type, 'origen_wa_marcado');
});

test('no pisa el origen ni el programa que ya tiene la ficha', async () => {
  fichas.lead = { ID: '7', UTM_SOURCE: 'facebook', UF_CRM_LEAD_1685750463854: 'Maestría en Salud Mental' };
  fichas.deal = { ID: '70', UTM_SOURCE: null, UF_CRM_647A82DCA58A7: 'Maestría en Salud Mental' };
  await procesarWebhook(webhook(WEB_PSICOLOGIA), [0]);
  assert.equal(actualizaciones('lead').length, 0);
  // La negociación no tenía origen: se anota, pero el programa del asesor queda.
  assert.deepEqual(Object.keys(actualizaciones('deal')[0].fields), ['UTM_SOURCE', 'UTM_MEDIUM', 'UTM_CONTENT']);
});

test('quien cuenta lo que ya estudió no está pidiendo ese programa', () => {
  assert.equal(origenDelMensaje('soy licenciada en psicología'), null);
  assert.equal(origenDelMensaje('Tengo una licenciatura en psicología y busco algo más'), null);
  assert.equal(origenDelMensaje('estudié ingeniería industrial'), null);
  // Casos reales del 15-11 al 06-12-2026.
  assert.equal(origenDelMensaje('Actualmente estoy estudiando Ingeniería Industrial en la Universidad'), null);
  assert.equal(origenDelMensaje('voy en mi segundo semestre de ingeniería civil industrial'), null);
  // «Ingeniería» sola es demasiado general; con el nombre completo, sí.
  assert.equal(origenDelMensaje('quisiera saber más de las carreras de ingeniería'), null);
  assert.deepEqual(origenDelMensaje('información sobre el programa Maestría en Ingeniería'), { programa: 'Maestría en Ingeniería' });
  // Presentarse con el nombre no cuenta como estudios.
  assert.deepEqual(origenDelMensaje('hola soy Ana, quiero info de la maestría en salud mental'), { programa: 'Maestría en Salud Mental' });
});

test('el programa escrito pasada la primera media hora de la conversación no se anota', async () => {
  // A esa altura la persona suele hablar de lo que ya estudió o de otros programas que se le ofrecieron.
  const otro = '573000000099';
  await procesarWebhook(webhook('hola, buenas', otro, Date.now() - 2 * 3_600_000), [0]);
  await procesarWebhook(webhook('me interesa la maestria en salud mental', otro), [0]);
  assert.equal(llamadas.length, 0);
  // Después de un día sin escribir, empieza una conversación nueva.
  const tercero = '573000000098';
  await procesarWebhook(webhook('hola', tercero, Date.now() - 2 * 86_400_000), [0]);
  respuestas['crm.activity.list'] = () => [{ ID: '1', OWNER_TYPE_ID: '1', OWNER_ID: '7', PROVIDER_PARAMS: { USER_CODE: `ank_chats_app24_ca_whats_app|31|${tercero}|77` } }];
  await procesarWebhook(webhook('me interesa la maestria en salud mental', tercero), [0]);
  assert.equal(actualizaciones('lead')[0].fields.UF_CRM_LEAD_1685750463854, 'Maestría en Salud Mental');
});

test('el programa escrito al comienzo busca la sesión de los días anteriores', async () => {
  await procesarWebhook(webhook('y la maestria en neurodivergencia cuanto cuesta?'), [0]);
  assert.deepEqual(actualizaciones('lead')[0].fields, { UF_CRM_LEAD_1685750463854: 'Maestría en Neurodivergencia' });
  const filtro = llamadas.find((l) => l.method === 'crm.activity.list')!.params.filter;
  assert.ok(Date.parse(filtro['>=CREATED']) <= Date.now() - 2 * 86_400_000);
});

test('solo los mensajes de texto con origen o programa; un reintento de Meta no repite', async () => {
  assert.equal(mensajesConOrigen(webhook('hola, buenas')).length, 0);
  const w = webhook(WEB_PSICOLOGIA);
  await procesarWebhook(w, [0]);
  await procesarWebhook(w, [0]);
  assert.equal(actualizaciones('lead').length, 1);
});
