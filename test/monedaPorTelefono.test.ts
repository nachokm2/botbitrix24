import { test, mock } from 'node:test';
import assert from 'node:assert/strict';

// Dos colombianos que escribieron desde un anuncio dijeron «en pesos» y el bot les dio pesos
// CHILENOS: «aproximadamente $155.000 CLP por mes» (chats 1447933 y 1660967, 07 y 08-12-2026). La
// herramienta le entregaba las cuatro monedas y el modelo elegía. Ahora la moneda sale del número de
// WhatsApp de la persona, y sin número el bot tiene que preguntar el país.
process.env.MARCA = 'carver';
process.env.NODE_ENV = 'test';
process.env.REDIS_URL = '';
process.env.DATABASE_URL = '';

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

const { equivalencias, origenDelTelefono, _fijarTasasParaPruebas } = await import('../src/core/tipoCambio');
const { executeTool } = await import('../src/ai/toolRunner');
const { WHATSAPP_PROFILE } = await import('../src/core/channel');

// Tasas fijas, del orden de las reales de diciembre de 2026.
const TASAS = { COP: 3800, CLP: 950, PEN: 3.7, DOP: 60 };

test('origenDelTelefono: reconoce el país por el código, también con espacios o sin «+»', () => {
  assert.deepEqual(origenDelTelefono('+57 300 123 4567'), { tipo: 'conocido', pais: 'Colombia', moneda: 'COP' });
  assert.deepEqual(origenDelTelefono('573001234567'), { tipo: 'conocido', pais: 'Colombia', moneda: 'COP' });
  assert.deepEqual(origenDelTelefono('+56 9 1234 5678'), { tipo: 'conocido', pais: 'Chile', moneda: 'CLP' });
  assert.deepEqual(origenDelTelefono('+51 987 654 321'), { tipo: 'conocido', pais: 'Perú', moneda: 'PEN' });
  assert.deepEqual(origenDelTelefono('+1 809 555 1234'), { tipo: 'conocido', pais: 'República Dominicana', moneda: 'DOP' });
  assert.deepEqual(origenDelTelefono('+593 99 123 4567'), { tipo: 'conocido', pais: 'Ecuador', moneda: 'USD' });
  assert.deepEqual(origenDelTelefono('0057 300 123 4567'), { tipo: 'conocido', pais: 'Colombia', moneda: 'COP' });
});

test('origenDelTelefono: un número de otro país es «otro», y uno sin código no dice nada', () => {
  assert.deepEqual(origenDelTelefono('+52 55 1234 5678'), { tipo: 'otro' }); // México
  assert.deepEqual(origenDelTelefono('+1 305 555 1234'), { tipo: 'otro' }); // Estados Unidos, no RD
  // Un celular colombiano guardado sin el 57: diez dígitos que empiezan en 3. No se adivina.
  assert.equal(origenDelTelefono('3001234567'), null);
  assert.equal(origenDelTelefono(''), null);
  assert.equal(origenDelTelefono(undefined), null);
});

test('equivalencias: con un número colombiano solo vienen pesos colombianos', () => {
  _fijarTasasParaPruebas(TASAS);
  const eq = equivalencias({ cuotaMensual: 150 }, { telefono: '+573001234567' });
  assert.deepEqual(Object.keys(eq!.monedas), ['COP']);
  assert.equal(eq!.monedas.COP.cuotaMensual, 570_000);
  assert.match(eq!.nota, /Colombia/);
  assert.match(eq!.nota, /pesos colombianos \(COP\)/);
});

test('equivalencias: sin teléfono vienen todas, con la orden de preguntar el país', () => {
  _fijarTasasParaPruebas(TASAS);
  const eq = equivalencias({ cuotaMensual: 150 });
  assert.deepEqual(Object.keys(eq!.monedas).sort(), ['CLP', 'COP', 'DOP', 'PEN']);
  assert.match(eq!.nota, /PREGÚNTASELO/);
  assert.match(eq!.nota, /Nunca elijas una por tu cuenta/);
});

test('equivalencias: Ecuador (dólar) y países sin tasa hablan en dólares', () => {
  _fijarTasasParaPruebas(TASAS);
  assert.equal(equivalencias({ cuotaMensual: 150 }, { telefono: '+593991234567' }), null);
  assert.equal(equivalencias({ cuotaMensual: 150 }, { telefono: '+525512345678' }), null);
});

test('consultar_condiciones_comerciales: a un colombiano le cotiza en pesos colombianos, nunca en chilenos', async () => {
  _fijarTasasParaPruebas(TASAS);
  const ctx: any = {
    profile: WHATSAPP_PROFILE,
    auth: { domain: '', access_token: '' },
    conversationId: 'chat-prueba',
    crmEntities: {},
    datosConocidos: { nombre: 'Pedro Soto', telefono: '+57 300 000 0000' },
    ultimoMensajeCliente: '$150 mil pesos mensuales',
  };
  const r = await executeTool('consultar_condiciones_comerciales', { programa: 'Maestría en Psicología' }, ctx);
  assert.equal(r.encontrado, true, JSON.stringify(r).slice(0, 300));
  assert.deepEqual(Object.keys(r.equivalencias.monedas), ['COP']);
  assert.ok(!JSON.stringify(r).includes('CLP'), 'ni rastro de pesos chilenos');
});
