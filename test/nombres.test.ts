import { test } from 'node:test';
import assert from 'node:assert/strict';

// Revisión de los chats de los anuncios (09-12-2026): el bot se presentaba como «Danna  Verdugo» (el
// nombre en Bitrix es «Danna », con un espacio al final) y saludó «Con gusto, Invitado».
process.env.NODE_ENV = 'test';
process.env.REDIS_URL = '';

const { nombreCompleto, nombreDeLaPersona } = await import('../src/crm/directory');

test('nombreCompleto: sin espacios de más', () => {
  assert.equal(nombreCompleto('Danna ', 'Verdugo'), 'Danna Verdugo');
  assert.equal(nombreCompleto('  Ana  María ', null, 'Pérez'), 'Ana María Pérez');
  assert.equal(nombreCompleto(undefined, ''), '');
});

test('nombreDeLaPersona: «Invitado» y otros rellenos no son un nombre', () => {
  for (const relleno of ['Invitado', 'invitado', 'Guest', 'Cliente', '.', '😊']) {
    assert.equal(nombreDeLaPersona(relleno), '', relleno);
  }
  assert.equal(nombreDeLaPersona('José', 'Pérez'), 'José Pérez');
  assert.equal(nombreDeLaPersona('Lady'), 'Lady');
});
