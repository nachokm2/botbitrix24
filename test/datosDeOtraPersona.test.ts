import { test, mock } from 'node:test';
import assert from 'node:assert/strict';

// Un cliente (08-12-2026) quiso inscribir también a una conocida. El bot le pidió el
// nombre y el correo de ella y los guardó con registrar_interes_crm… en la ficha de él, que pasó
// a llamarse como ella. Los datos de un tercero van a una nota; la ficha de quien escribe no cambia.
process.env.MARCA = 'carver';
process.env.NODE_ENV = 'test';
process.env.REDIS_URL = '';
process.env.DATABASE_URL = '';
process.env.BITRIX_EMBUDOS_PROPIOS = '73,135';

type Llamada = { method: string; params: any };
const llamadas: Llamada[] = [];
async function crm(method: string, params: any) {
  llamadas.push({ method, params });
  if (method === 'crm.contact.get') return { NAME: 'Pedro', LAST_NAME: 'Rivera', EMAIL: [{ ID: '1', VALUE: 'pedro@ejemplo.com', VALUE_TYPE: 'WORK' }] };
  if (method === 'crm.deal.get') return { CATEGORY_ID: '73' };
  return {};
}
mock.module('../src/bitrix/client.ts', {
  namedExports: {
    callBitrix: crm,
    callCrm: crm,
    callBitrixEnvelope: async () => ({ result: {} }),
    callCrmEnvelope: async () => ({ result: [], total: 0, next: null }),
    callWebhook: async () => ({}),
  },
});
const auditorias: any[] = [];
mock.module('../src/obs/audit.ts', { namedExports: { audit: async (e: any) => void auditorias.push(e) } });

const { separarDatosDeOtraPersona, pareceDeOtraPersona } = await import('../src/core/datosDeOtraPersona');
const { executeTool } = await import('../src/ai/toolRunner');
const { WHATSAPP_PROFILE } = await import('../src/core/channel');

const ctx = (extra: any = {}): any => ({
  profile: WHATSAPP_PROFILE,
  auth: { domain: '', access_token: '' },
  conversationId: 'chat-prueba',
  chatId: 9002,
  crmEntities: { contact: 9001 },
  datosConocidos: { nombre: 'Pedro Soto' },
  ...extra,
});
const de = (m: string) => llamadas.filter((c) => c.method === m);

// Lo que el modelo mandó de verdad el 08-12 a las 19:50 (el correo, cambiado).
const LLAMADO_DEL_08_12 = {
  nombre: 'Lucía',
  apellido: 'Torres Díaz',
  email: 'lucia@ejemplo.com',
  programa_interes: 'Maestría en Psicología',
  comentario:
    'Referida por Pedro Soto, quien también se está matriculando en la Maestría en Psicología. Se consulta si hay descuento adicional por inscribir a dos personas.',
};

test('el llamado real del 08-12 se reconoce como de otra persona, aunque no use otra_persona', () => {
  const r = separarDatosDeOtraPersona(LLAMADO_DEL_08_12, 'Pedro Soto');
  assert.equal(r.inferida, true);
  assert.equal(r.otra?.nombre, 'Lucía');
  assert.equal(r.otra?.email, 'lucia@ejemplo.com');
  assert.deepEqual(r.propios, {}, 'nada de eso va a la ficha de Pedro');
});

test('otra_persona: lo del tercero va aparte y lo de quien escribe sigue su camino', () => {
  const r = separarDatosDeOtraPersona(
    { programa_interes: 'MBA', otra_persona: { nombre: 'Lucía', email: 'lucia@ejemplo.com', relacion: 'conocida' } },
    'Pedro Soto',
  );
  assert.equal(r.inferida, false);
  assert.deepEqual(r.otra, { nombre: 'Lucía', email: 'lucia@ejemplo.com', relacion: 'conocida' });
  assert.deepEqual(r.propios, { programa_interes: 'MBA' });
});

test('otra_persona: si además repitió el nombre del tercero arriba, no se usa', () => {
  const r = separarDatosDeOtraPersona({ nombre: 'Lucía', otra_persona: { nombre: 'Lucía' } }, 'Pedro Soto');
  assert.equal(r.propios.nombre, undefined);
});

test('la misma persona corrigiendo o completando su nombre NO se toma como otra', () => {
  // El perfil de WhatsApp trae un apodo y la persona da su nombre real: se actualiza la ficha.
  assert.equal(pareceDeOtraPersona({ nombre: 'Jaime', apellido: 'Rivera' }, 'Jimmy'), false, 'sin comentario no se infiere nada');
  assert.equal(pareceDeOtraPersona({ nombre: 'Pedro', apellido: 'Rivera Soto' }, 'Pedro Soto'), false);
  assert.equal(pareceDeOtraPersona({ nombre: 'Lady Johana' }, 'Lady'), false);
  // Un comentario sobre la propia persona no la convierte en tercero.
  assert.equal(pareceDeOtraPersona({ nombre: 'Jaime', comentario: 'El perfil decía Jimmy; su nombre real es Jaime' }, 'Jimmy'), false);
  // Sin nombre conocido no hay con qué comparar: se registra como siempre.
  assert.equal(pareceDeOtraPersona({ nombre: 'Lucía', comentario: 'Referida por un amigo' }, undefined), false);
});

test('otras formas de decir que es un tercero', () => {
  assert.equal(pareceDeOtraPersona({ nombre: 'Ana', comentario: 'Es la esposa de Pedro, también quiere el MBA' }, 'Pedro Soto'), true);
  assert.equal(pareceDeOtraPersona({ nombre: 'Ana', comentario: 'El cliente quiere inscribir a otra persona' }, 'Pedro Soto'), true);
  assert.equal(pareceDeOtraPersona({ nombre: 'Ana', comentario: 'Se inscribe con Pedro' }, 'Pedro Soto'), true);
});

test('registrar_interes_crm con el llamado del 08-12: la ficha de Pedro no cambia y Lucía queda en una nota', async () => {
  llamadas.length = 0;
  auditorias.length = 0;
  const r = await executeTool('registrar_interes_crm', LLAMADO_DEL_08_12, ctx());
  assert.equal(r.ok, true);
  assert.match(r.otraPersona, /nota/);
  assert.equal(de('crm.contact.update').length, 0, 'ni el nombre ni el correo de Pedro se tocan');
  const notas = de('crm.timeline.comment.add');
  assert.equal(notas.length, 1);
  assert.equal(notas[0].params.fields.ENTITY_ID, 9001);
  assert.match(notas[0].params.fields.COMMENT, /Otra persona interesada/);
  assert.match(notas[0].params.fields.COMMENT, /NO son los de esta ficha/);
  assert.match(notas[0].params.fields.COMMENT, /Lucía Torres Díaz/);
  assert.ok(auditorias.some((a) => a.type === 'datos_de_otra_persona' && a.detail.inferida === true));
});

test('registrar_interes_crm con otra_persona y datos propios: el correo propio sí se guarda', async () => {
  llamadas.length = 0;
  const r = await executeTool(
    'registrar_interes_crm',
    { email: 'pedro.nuevo@ejemplo.com', otra_persona: { nombre: 'Lucía', email: 'lucia@ejemplo.com' } },
    ctx(),
  );
  assert.equal(r.ok, true);
  const upd = de('crm.contact.update');
  assert.equal(upd.length, 1);
  const correos = upd[0].params.fields.EMAIL.map((e: any) => e.VALUE);
  assert.ok(correos.includes('pedro.nuevo@ejemplo.com'));
  assert.ok(!correos.includes('lucia@ejemplo.com'), 'el correo de Lucía no entra a la ficha de Pedro');
  assert.equal(upd[0].params.fields.NAME, undefined);
});

test('registrar_interes_crm sin terceros: se comporta como antes', async () => {
  llamadas.length = 0;
  const r = await executeTool('registrar_interes_crm', { nombre: 'Pedro', apellido: 'Rivera', email: 'j@ejemplo.com' }, ctx());
  assert.equal(r.ok, true);
  assert.equal(r.otraPersona, undefined);
  const upd = de('crm.contact.update');
  assert.equal(upd.length, 1);
  assert.equal(upd[0].params.fields.NAME, 'Pedro');
});
