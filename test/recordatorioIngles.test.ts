import { test } from 'node:test';
import assert from 'node:assert/strict';

// 30-12-2026: a quien le escribe en inglés a Carver, el recordatorio (armado y revisado en español) se le
// manda en inglés. Si la traducción cambia un dato o sigue en español, sale el de español. Datos inventados.
process.env.MARCA = 'carver';
process.env.NODE_ENV = 'test';
process.env.REDIS_URL = '';

const { clienteEscribeEnIngles, pasarRecordatorioAlIngles } = await import('../src/ai/recordatorioIngles');

test('clienteEscribeEnIngles: mira lo que escribió la persona, no lo del bot', () => {
  const ingles = 'Cliente: Hi! I saw an email of you guys and I want more information\nBot: Hola, soy Persona Uno…\nCliente: Ok';
  assert.equal(clienteEscribeEnIngles(ingles), true);
  const espanol = 'Cliente: Hola, quiero información de la maestría\nBot: Hi! How can I help you with the program?';
  assert.equal(clienteEscribeEnIngles(espanol), false);
  // Si pasó al español, los recordatorios siguen en español.
  assert.equal(clienteEscribeEnIngles(`${ingles}\nCliente: Si detállame porfa las opciones`), false);
  assert.equal(clienteEscribeEnIngles('Cliente: Bom dia, gostaria de saber quanto custa o mestrado'), false);
  assert.equal(clienteEscribeEnIngles(''), false);
});

test('pasarRecordatorioAlIngles: acepta una traducción que conserva los datos', async () => {
  const es = '¿Pudiste revisar el brochure de la Licenciatura en Psicología? Te dejo mi WhatsApp +1 555 010 0101 y mi correo persona.uno@carver.university.';
  const en = 'Did you get a chance to look at the Licenciatura en Psicología brochure? Here is my WhatsApp +1 555 010 0101 and my email persona.uno@carver.university.';
  let pedido = '';
  const r = await pasarRecordatorioAlIngles(es, async (system, x) => {
    pedido = system;
    assert.equal(x, es);
    return en;
  });
  assert.equal(r, en);
  assert.match(pedido, /English/);
});

test('pasarRecordatorioAlIngles: si cambia un dato, sigue en español o falla, no se usa', async () => {
  const es = 'Te dejo mi WhatsApp +1 555 010 0101 y mi correo persona.uno@carver.university, por si te acomoda más.';
  // Un dígito cambiado.
  assert.equal(await pasarRecordatorioAlIngles(es, async () => 'Here is my WhatsApp +1 555 010 0102 and my email persona.uno@carver.university.'), null);
  // El correo perdido.
  assert.equal(await pasarRecordatorioAlIngles(es, async () => 'Here is my WhatsApp +1 555 010 0101 in case that works better.'), null);
  // Un monto cambiado.
  assert.equal(
    await pasarRecordatorioAlIngles('Con la beca queda en USD 1800.', async () => 'With the scholarship it comes to USD 1900.'),
    null,
  );
  // Devolvió español.
  assert.equal(await pasarRecordatorioAlIngles('¿Te cuento el valor con la beca?', async () => '¿Te cuento el valor con la beca del programa para que lo revises?'), null);
  // Falló la llamada o vino vacío.
  assert.equal(await pasarRecordatorioAlIngles('¿Te cuento el valor con la beca?', async () => { throw new Error('caído'); }), null);
  assert.equal(await pasarRecordatorioAlIngles('¿Te cuento el valor con la beca?', async () => '  '), null);
});
