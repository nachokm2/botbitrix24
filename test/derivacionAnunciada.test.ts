import { test } from 'node:test';
import assert from 'node:assert/strict';

// El guardián no deja anunciar una derivación (core/guardRespuesta.ts, regla 2c). Caso real del
// 31-10-2026: "Jimena, lo he escalado al equipo de soporte", dicho por el bot que habla como su asesor.
process.env.NODE_ENV = 'test';

const { guardarRespuesta, COMPROMISO_EN_PRIMERA_PERSONA } = await import('../src/core/guardRespuesta');

const ctx = (extra: Record<string, unknown> = {}) => ({
  mensajeCliente: 'hola',
  respuestasPrevias: [],
  urlsPermitidas: [],
  maxCaracteres: 10_000,
  derivacionInterna: true,
  ...extra,
});

test('con derivación en el turno, el anuncio se cambia por el compromiso en primera persona y el resto se conserva', () => {
  const r = guardarRespuesta(
    'Jimena, lo he escalado al equipo de soporte. Mientras tanto, puede escribir a admission@carver.university.',
    ctx({ derivoEnElTurno: true }),
  );
  assert.ok(r.cambios.includes('derivacion_anunciada'));
  assert.equal(r.texto, `${COMPROMISO_EN_PRIMERA_PERSONA} Mientras tanto, puede escribir a admission@carver.university.`);
});

test('también "un asesor lo contactará" y "le conecto con un asesor"; si hay dos, queda un solo compromiso', () => {
  const r = guardarRespuesta('Perfecto. Un asesor lo contactará mañana. También puedo conectarlo con otro equipo.', ctx({ derivoEnElTurno: true }));
  assert.equal(r.texto, `Perfecto. ${COMPROMISO_EN_PRIMERA_PERSONA}`);
});

// «La plataforma es Canvas… Lo reviso con el área que corresponde y te respondo por este medio.» El
// bot no había derivado: el anuncio era una oferta y la respuesta ya estaba completa (chats 1661001 y
// 1662259, 08-12-2026). Se quita el anuncio y no se inventa una promesa.
test('sin derivación en el turno, el anuncio se quita y no queda una promesa que nadie va a cumplir', () => {
  for (const t of [
    'La plataforma es Canvas, una de las más usadas en EE.UU. Si quieres, te conecto con un asesor para que te la muestre. ¿Quieres saber las fechas de inicio?',
    'Sí, todo es 100% en línea, con clases en vivo. Un asesor te contactará para darte más detalles. ¿Te cuento el valor con la beca?',
  ]) {
    const r = guardarRespuesta(t, ctx());
    assert.ok(r.cambios.includes('derivacion_anunciada'), t);
    assert.ok(!r.texto.includes(COMPROMISO_EN_PRIMERA_PERSONA), r.texto);
    assert.doesNotMatch(r.texto, /te conecto|te contactar/);
    assert.match(r.texto, /\?$/, 'la pregunta final se conserva');
  }
});

test('con derivación, una OFERTA de conectar se quita en vez de volverse compromiso', () => {
  const r = guardarRespuesta('Te cuento que el programa dura 12 meses. Si prefieres, te pongo en contacto con un asesor.', ctx({ derivoEnElTurno: true }));
  assert.equal(r.texto, 'Te cuento que el programa dura 12 meses.');
});

test('sin derivación interna (Postgrados) no se toca nada', () => {
  const t = 'Su asesor lo contactará a la brevedad.';
  assert.equal(guardarRespuesta(t, ctx({ derivacionInterna: false })).texto, t);
});

test('no confunde lo que no es un anuncio', () => {
  for (const t of [
    'Si lo prefiere, puede hablar con un asesor por este mismo chat.',
    '¿Le gustaría conocer los valores y las formas de pago?',
    'El equipo académico acompaña a cada estudiante durante el programa.',
  ]) {
    assert.equal(guardarRespuesta(t, ctx()).texto, t, t);
  }
});
