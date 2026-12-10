import { test } from 'node:test';
import assert from 'node:assert/strict';

// Mensajes reales del chat 1660587 (07 y 08-12-2026): 33 así, y el bot contestó cada uno.
const { esIlegible } = await import('../src/core/ilegible');

test('reconoce los mensajes ilegibles reales', () => {
  for (const t of [
    'Fo9fr7r9ot9g9g9g9\nRo9rg\nC9or9t9',
    'Ff9f99ff99f0g9f',
    'F0f0f0f90v\n0xd0tofoofoóggovoo',
    'F9r9e9r9r tt',
    'Xd9d9d9d9d9de9e9e9r0d\n9d9e9e',
    'F0d0ffl5l0050\n9fd0\nÓttog9g95\nOr9hyh9',
  ]) {
    assert.equal(esIlegible(t), true, t);
  }
});

test('lo que se entiende no es ilegible, aunque traiga números o algo de ruido', () => {
  for (const t of [
    '¡Hola! Quiero más información',
    'Son 12 cuotas de 150 USD?',
    'XKC513467176',
    'Mi correo es ana123@gmail.com',
    'Fe9e que en el 39r8r se encuentra la en el estado en el re s 33438338ee',
    'Maestría en psicología',
    'ok',
    '',
    'MBA',
  ]) {
    assert.equal(esIlegible(t), false, t);
  }
});
