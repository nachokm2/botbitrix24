import { test, mock, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

// Campaña y anuncio de los chats de WhatsApp de Carver → prospecto y negociación (crm/anuncioWhatsApp.ts), 05-12-2026.
process.env.MARCA = 'carver';
process.env.NODE_ENV = 'test';
process.env.REDIS_URL = '';
process.env.DATABASE_URL = '';
process.env.META_CAPI_TOKEN = 'token-de-prueba';
process.env.BITRIX_EMBUDOS_PROPIOS = '73';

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

const consultasMeta: string[] = [];
let respuestaMeta: () => { ok: boolean; status: number; body: unknown } = () => ({
  ok: true,
  status: 200,
  body: {
    account_id: '915953800055118',
    adset: { id: '120256716704370285', name: 'Campaña grupal maestrías | Colombia | Psicología', promoted_object: { page_id: '133920913134170' } },
    campaign: { id: '120255095180010285', name: 'Campaña grupal maestrías' },
    id: '120256719331230285',
  },
});
globalThis.fetch = (async (url: string) => {
  consultasMeta.push(String(url));
  const r = respuestaMeta();
  return { ok: r.ok, status: r.status, json: async () => r.body };
}) as any;

const { procesarWebhook, llegadasPorAnuncio } = await import('../src/routes/formularioWhatsApp');

const TEL = '573000000001';
const AD = '120256719331230285';
const IM = [{ VALUE: `imol|ank_chats_app24_ca_whats_app|31|${TEL}|77` }];
let n = 0;
/** El primer mensaje del chat, como lo manda Meta tras tocar el anuncio. */
const webhook = (referral: object = { source_type: 'ad', source_id: AD, headline: 'Elige tu maestría en Carver' }) => ({
  object: 'whatsapp_business_account',
  entry: [{ changes: [{ field: 'messages', value: { messages: [
    { id: `wamid.a${++n}`, from: TEL, timestamp: String(Math.floor(Date.now() / 1000)), type: 'text', text: { body: '¡Hola! Quiero más información' }, referral },
  ] } }] }],
});
const actualizaciones = (tipo: string) => llamadas.filter((l) => l.method === `crm.${tipo}.update`).map((l) => l.params);
const comentarios = () => llamadas.filter((l) => l.method === 'crm.timeline.comment.add').map((l) => l.params.fields);

let fichas: { lead: any; deal: any };
beforeEach(() => {
  llamadas.length = 0;
  auditorias.length = 0;
  // Prospecto nuevo de este chat, ya convertido por el robot en la negociación 70.
  fichas = { lead: { ID: '7', UF_CRM_AD_ID: null, UF_CRM_CAMPAIGN_ID: null }, deal: { ID: '70', UF_CRM_AD_ID: null, UF_CRM_CAMPAIGN_ID: null } };
  respuestas = {
    'crm.duplicate.findbycomm': () => ({ CONTACT: [40], LEAD: [7] }),
    'crm.contact.list': () => [{ ID: '40', IM, LAST_ACTIVITY_TIME: '2026-12-05T10:00:00+03:00' }],
    'crm.lead.list': (p) =>
      p.filter?.ID
        ? [fichas.lead]
        : [{ ID: '7', IM, CONTACT_ID: '40', STATUS_SEMANTIC_ID: 'S', DATE_CREATE: new Date().toISOString(), LAST_ACTIVITY_TIME: '2026-12-05T10:00:00+03:00' }],
    'crm.deal.list': (p) => (p.filter?.ID ? [fichas.deal] : p.filter?.LEAD_ID === 7 ? [{ ID: '70' }] : []),
    'crm.lead.update': () => true,
    'crm.deal.update': () => true,
    'crm.timeline.comment.add': () => 1,
    // Sin sesión de líneas abiertas encontrada: se buscan las fichas por el teléfono.
    'crm.activity.list': () => [],
  };
});

/** La sesión de la línea 31 que Bitrix abrió para el chat, atada a la ficha indicada (1 prospecto, 2 negociación). */
const sesion = (tipo: 1 | 2, id: number) => () => [
  { ID: '1', OWNER_TYPE_ID: String(tipo), OWNER_ID: String(id), PROVIDER_PARAMS: { USER_CODE: 'ank_chats_app24_ca_whats_app|31|56911111111|5' } },
  { ID: '2', OWNER_TYPE_ID: String(tipo), OWNER_ID: String(id), PROVIDER_PARAMS: { USER_CODE: `ank_chats_app24_ca_whats_app|31|${TEL}|77` } },
];

test('con la sesión del chat, marca la negociación donde quedó aunque el teléfono esté en otro contacto', async () => {
  // Chat del 03-12-2026 16:43: el teléfono estaba en once contactos y el chat quedó en la negociación de otro.
  respuestas['crm.activity.list'] = sesion(2, 3321995);
  respuestas['crm.deal.list'] = (p) => (p.filter.ID === 3321995 && p.filter['@CATEGORY_ID'] ? [{ ID: '3321995', UF_CRM_AD_ID: null, UF_CRM_CAMPAIGN_ID: null }] : []);
  await procesarWebhook(webhook(), [0]);
  assert.deepEqual([actualizaciones('lead').length, actualizaciones('deal')[0].id], [0, 3321995]);
  assert.equal(llamadas.some((l) => l.method === 'crm.duplicate.findbycomm'), false);
});

test('si la sesión quedó en una negociación de otro embudo, no la toca', async () => {
  respuestas['crm.activity.list'] = sesion(2, 2604889);
  respuestas['crm.deal.list'] = () => []; // no está en los embudos de la marca
  await procesarWebhook(webhook(), [0, 0]);
  assert.equal(llamadas.filter((l) => /update|comment/.test(l.method)).length, 0);
  assert.deepEqual([auditorias.at(-1).type, auditorias.at(-1).detail.motivo], ['anuncio_wa_sin_marcar', 'embudo_ajeno']);
});

test('quien no muestra su teléfono (nombre de usuario) se encuentra por la sesión con su id de WhatsApp', async () => {
  // Tres chats del 04-12-2026 llegaron así: ChatApp abrió la sesión con "CO.<id>" en lugar del teléfono.
  const ID = 'CO.1234567890123456';
  const w = webhook();
  const m: any = w.entry[0].changes[0].value.messages[0];
  delete m.from;
  m.from_user_id = ID;
  assert.deepEqual(llegadasPorAnuncio(w).map((l) => [l.telefono, l.usuario]), [['', ID]]);
  respuestas['crm.activity.list'] = () => [{ ID: '3', OWNER_TYPE_ID: '1', OWNER_ID: '7', PROVIDER_PARAMS: { USER_CODE: `ank_chats_app24_ca_whats_app|31|${ID}|9` } }];
  await procesarWebhook(w, [0]);
  assert.deepEqual([actualizaciones('lead')[0].id, actualizaciones('deal')[0].id], [7, 70]);
  // Sin sesión no hay teléfono con qué buscar: no se intenta y queda en la auditoría.
  llamadas.length = 0;
  respuestas['crm.activity.list'] = () => [];
  m.id = 'wamid.sin-sesion';
  await procesarWebhook(w, [0]);
  assert.equal(llamadas.some((l) => l.method === 'crm.duplicate.findbycomm'), false);
  assert.equal(auditorias.at(-1).type, 'anuncio_wa_sin_marcar');
});

test('si la sesión quedó en un prospecto, marca ese prospecto y la negociación que salió de él', async () => {
  respuestas['crm.activity.list'] = sesion(1, 7);
  await procesarWebhook(webhook(), [0]);
  assert.deepEqual([actualizaciones('lead')[0].id, actualizaciones('deal')[0].id], [7, 70]);
});

test('lee el anuncio del primer mensaje; sin anuncio o desde una publicación, nada', () => {
  assert.deepEqual(
    llegadasPorAnuncio(webhook()).map(({ telefono, anuncio, titular }) => ({ telefono, anuncio, titular })),
    [{ telefono: TEL, anuncio: AD, titular: 'Elige tu maestría en Carver' }],
  );
  assert.deepEqual(llegadasPorAnuncio(webhook({ source_type: 'post', source_id: '1222' })), []);
  const sinAnuncio = webhook();
  delete (sinAnuncio.entry[0].changes[0].value.messages[0] as any).referral;
  assert.deepEqual(llegadasPorAnuncio(sinAnuncio), []);
});

test('marca el prospecto nuevo y su negociación con los mismos campos que los formularios de Meta', async () => {
  await procesarWebhook(webhook(), [0]);
  assert.deepEqual(actualizaciones('lead'), [{
    id: 7,
    fields: {
      UF_CRM_AD_ID: AD,
      UF_CRM_ADSET_ID: '120256716704370285',
      UF_CRM_ADSET_NAME: 'Campaña grupal maestrías | Colombia | Psicología',
      UF_CRM_CAMPAIGN_ID: '120255095180010285',
      UF_CRM_ACCOUNT_ID: 'act_915953800055118',
      UF_CRM_1778963581: '133920913134170',
    },
  }]);
  // La negociación: ad_id, adset_id, adset_name, campaign_id, account_id y facebook_page_id (06-12-2026).
  assert.deepEqual(actualizaciones('deal'), [{
    id: 70,
    fields: {
      UF_CRM_AD_ID: AD,
      UF_CRM_6A9876586E00F: '120256716704370285',
      UF_CRM_6AD0D62A1CD39: 'Campaña grupal maestrías | Colombia | Psicología',
      UF_CRM_CAMPAIGN_ID: '120255095180010285',
      UF_CRM_ACCOUNT_ID: 'act_915953800055118',
      UF_CRM_6A08D4C19662F: '133920913134170',
    },
  }]);
  // La negociación se busca solo en los embudos propios.
  assert.equal(llamadas.find((l) => l.method === 'crm.deal.list')!.params.filter['@CATEGORY_ID'][0], 73);
  assert.equal(auditorias.at(-1).type, 'anuncio_wa_marcado');
});

test('si el chat se sumó a una negociación abierta que ya existía, marca esa', async () => {
  respuestas['crm.duplicate.findbycomm'] = () => ({ CONTACT: [40] });
  respuestas['crm.deal.list'] = (p) => (p.filter?.ID ? [fichas.deal] : p.filter?.CONTACT_ID === 40 && p.filter.CLOSED === 'N' ? [{ ID: '71' }] : []);
  await procesarWebhook(webhook(), [0]);
  assert.deepEqual([actualizaciones('lead').length, actualizaciones('deal')[0].id], [0, 71]);
});

test('una ficha que ya venía de otra campaña la conserva y queda un comentario', async () => {
  fichas.deal = { ID: '70', UF_CRM_AD_ID: '999', UF_CRM_CAMPAIGN_ID: '888' };
  await procesarWebhook(webhook(), [0]);
  assert.equal(actualizaciones('deal').length, 0);
  assert.equal(actualizaciones('lead').length, 1);
  const [c] = comentarios();
  assert.deepEqual([c.ENTITY_TYPE, c.ENTITY_ID], ['deal', 70]);
  assert.match(c.COMMENT, /anuncio «Elige tu maestría en Carver» \(anuncio 120256719331230285, campaña «Campaña grupal maestrías»\)/);
});

test('ya marcada con este anuncio, no se vuelve a escribir; un reintento de Meta tampoco', async () => {
  fichas.lead = {
    ID: '7', UF_CRM_AD_ID: AD, UF_CRM_ADSET_ID: 'x', UF_CRM_ADSET_NAME: 'x', UF_CRM_CAMPAIGN_ID: '120255095180010285', UF_CRM_ACCOUNT_ID: 'x', UF_CRM_1778963581: 'x',
  };
  fichas.deal = {
    ID: '70', UF_CRM_AD_ID: AD, UF_CRM_6A9876586E00F: 'x', UF_CRM_6AD0D62A1CD39: 'x', UF_CRM_CAMPAIGN_ID: '120255095180010285', UF_CRM_ACCOUNT_ID: 'x', UF_CRM_6A08D4C19662F: 'x',
  };
  await procesarWebhook(webhook(), [0]);
  assert.equal(llamadas.filter((l) => /update|comment/.test(l.method)).length, 0);
  // Marcada antes de que existieran los campos de conjunto y página en la negociación: se completan solo esos.
  fichas.deal = { ID: '70', UF_CRM_AD_ID: AD, UF_CRM_CAMPAIGN_ID: '120255095180010285', UF_CRM_ACCOUNT_ID: 'act_915953800055118' };
  await procesarWebhook(webhook(), [0]);
  assert.deepEqual(Object.keys(actualizaciones('deal')[0].fields).sort(), ['UF_CRM_6A08D4C19662F', 'UF_CRM_6A9876586E00F', 'UF_CRM_6AD0D62A1CD39']);
  llamadas.length = 0;
  const w = webhook();
  fichas.lead = { ID: '7', UF_CRM_AD_ID: null, UF_CRM_CAMPAIGN_ID: null };
  await procesarWebhook(w, [0]);
  await procesarWebhook(w, [0]);
  assert.equal(actualizaciones('lead').length, 1);
});

test('si Meta no entrega la campaña, guarda el anuncio y lo completa la vez siguiente', async () => {
  respuestaMeta = () => ({ ok: false, status: 403, body: { error: { code: 200, message: 'sin permiso' } } });
  const otro = { source_type: 'ad', source_id: '120256720438440285', headline: 'Prepárate para liderar' };
  await procesarWebhook(webhook(otro), [0]);
  assert.deepEqual(actualizaciones('lead')[0].fields, { UF_CRM_AD_ID: '120256720438440285' });
  assert.equal(auditorias.at(-1).detail.conCampana, false);
  // Con la campaña disponible, la ficha que solo tenía el anuncio se completa.
  respuestaMeta = () => ({ ok: true, status: 200, body: { account_id: '1', adset: { id: '2', name: 'MBA' }, campaign: { id: '3', name: 'MBA' } } });
  fichas.lead = { ID: '7', UF_CRM_AD_ID: '120256720438440285', UF_CRM_CAMPAIGN_ID: null };
  llamadas.length = 0;
  await procesarWebhook(webhook(otro), [0]);
  assert.equal(actualizaciones('lead')[0].fields.UF_CRM_CAMPAIGN_ID, '3');
});

test('consulta a Meta una sola vez por anuncio', async () => {
  const antes = consultasMeta.length;
  const nuevo = { source_type: 'ad', source_id: '555', headline: 'Otro' };
  await procesarWebhook(webhook(nuevo), [0]);
  await procesarWebhook(webhook(nuevo), [0]);
  assert.equal(consultasMeta.length - antes, 1);
  assert.match(consultasMeta.at(-1)!, /\/555\?fields=account_id,adset\{id,name,promoted_object\},campaign\{id,name\},creative\{object_story_spec\}$/);
});

test('si las fichas todavía no existen, reintenta; si nunca aparecen, queda en la auditoría', async () => {
  let intentos = 0;
  respuestas['crm.duplicate.findbycomm'] = () => (++intentos === 1 ? [] : { CONTACT: [40], LEAD: [7] });
  await procesarWebhook(webhook(), [0, 0]);
  assert.equal(actualizaciones('lead').length, 1);
  respuestas['crm.duplicate.findbycomm'] = () => [];
  await procesarWebhook(webhook(), [0, 0]);
  assert.deepEqual([auditorias.at(-1).type, auditorias.at(-1).detail.motivo], ['anuncio_wa_sin_marcar', 'sin_ficha']);
});

test('anota de qué anuncio llegó cada persona, por teléfono y por id de usuario, para la compuerta del bot', async () => {
  // core/botPorAnuncio.ts lo consulta con el remitente del chat de Bitrix (07-12-2026).
  const { getJson } = await import('../src/store/kv');
  const w = webhook();
  const m: any = w.entry[0].changes[0].value.messages[0];
  m.from_user_id = 'co.9999888877776666';
  await procesarWebhook(w, [0]);
  assert.equal((await getJson<any>(`wa:llegada-anuncio:${TEL}`))?.anuncio, AD);
  assert.equal((await getJson<any>('wa:llegada-anuncio:CO.9999888877776666'))?.anuncio, AD);
});
