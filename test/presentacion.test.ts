import { test, mock } from 'node:test';
import assert from 'node:assert/strict';

// El primer mensaje del bot dice el nombre del asesor a cargo (core/presentacion.ts). Las respuestas son
// reales del 03-11-2026: ninguna de las primeras respuestas del día se presentó, aunque el prompt lo pedía.
process.env.MARCA = 'carver';
process.env.NODE_ENV = 'test';
process.env.REDIS_URL = '';

mock.module('../src/obs/audit.ts', { namedExports: { audit: async () => {} } });
let respuesta = '';
mock.module('../src/ai/client.ts', {
  namedExports: {
    anthropic: { messages: { create: async () => ({ content: [{ type: 'text', text: respuesta }], usage: {} }) } },
    REASONER: 'claude-test-sonnet',
    CLASSIFIER: 'claude-test-haiku',
  },
});

const { asegurarPresentacion } = await import('../src/core/presentacion');
const { runAgentTurn } = await import('../src/ai/agentLoop');
const { getHistory } = await import('../src/ai/memory');
const { WHATSAPP_PROFILE } = await import('../src/core/channel');

const ORG = 'Carver University';
// Sin cargo en la lista de la coordinación: una frase que no le asigna género a nadie.
const FRASE = ', del área de orientación académica de Carver University.';

test('con cargo en la lista de la coordinación, se presenta con ese cargo y sin hablar de admisión', () => {
  const r = asegurarPresentacion('Le acabo de enviar el brochure.', 'Persona Uno', ORG, undefined, 'orientadora académica');
  assert.equal(r, 'Hola, soy Persona Uno, orientadora académica de Carver University.\n\nLe acabo de enviar el brochure.');
  assert.doesNotMatch(asegurarPresentacion('Le acabo de enviar el brochure.', 'Persona Uno', ORG), /admisi/);
});

test('vocativo con el nombre de la persona: el saludo lo toma y la presentación va enseguida', () => {
  const r = asegurarPresentacion(
    'Yolanda, le acabo de enviar el brochure con toda la información del programa 📄\n\n¿Le cuento el valor con la beca?',
    'Valezka Hernández',
    ORG,
    'Yolanda Vega Aguilera',
  );
  assert.equal(r, `Hola, Yolanda. Soy Valezka Hernández${FRASE}\n\nLe acabo de enviar el brochure con toda la información del programa 📄\n\n¿Le cuento el valor con la beca?`);
});

test('un saludo que es una frase propia queda primero, sin repetir el «Hola»', () => {
  const r = asegurarPresentacion(
    '¡Bienvenida, María Augusta! Le acabo de enviar el brochure de la Licenciatura en Psicología directo a su WhatsApp 📄',
    'Basthian Sepúlveda',
    ORG,
  );
  assert.equal(r, `¡Bienvenida, María Augusta! Soy Basthian Sepúlveda${FRASE}\n\nLe acabo de enviar el brochure de la Licenciatura en Psicología directo a su WhatsApp 📄`);
  assert.equal(
    asegurarPresentacion('Hola Yolanda, le acabo de enviar el brochure.', 'Valezka Hernández', ORG),
    `Hola, Yolanda. Soy Valezka Hernández${FRASE}\n\nLe acabo de enviar el brochure.`,
  );
});

test('un saludo que termina en emoji o en salto de línea no se repite (30-12-2026)', () => {
  assert.equal(
    asegurarPresentacion('Hola, Marta 😊 La Licenciatura en Psicología dura 4 años.', 'Basthian Sepúlveda', ORG),
    `Hola, Marta 😊 Soy Basthian Sepúlveda${FRASE}\n\nLa Licenciatura en Psicología dura 4 años.`,
  );
  assert.equal(
    asegurarPresentacion('Hola, Paula 👋 ¿En qué te puedo ayudar hoy?', 'Sigrid Rodriguez', ORG),
    `Hola, Paula 👋 Soy Sigrid Rodriguez${FRASE}\n\n¿En qué te puedo ayudar hoy?`,
  );
  assert.equal(
    asegurarPresentacion('¡Hola, Marta! 😊 Te envié el brochure.', 'Basthian Sepúlveda', ORG),
    `¡Hola, Marta! 😊 Soy Basthian Sepúlveda${FRASE}\n\nTe envié el brochure.`,
  );
  assert.equal(
    asegurarPresentacion('Hola, Marta\n\nTe envié el brochure.', 'Basthian Sepúlveda', ORG),
    `Hola, Marta. Soy Basthian Sepúlveda${FRASE}\n\nTe envié el brochure.`,
  );
  // Un mensaje que empieza con «Hola» en ningún caso lleva dos.
  for (const r of [
    asegurarPresentacion('Hola, Marta 😊 La Licenciatura dura 4 años.', 'Basthian Sepúlveda', ORG),
    asegurarPresentacion('Hola 👋 ¿En qué te ayudo?', 'Basthian Sepúlveda', ORG),
  ]) assert.equal((r.match(/hola/gi) ?? []).length, 1, r);
});

test('sin saludo ni nombre, la presentación va antes de todo', () => {
  const r = asegurarPresentacion('Le acabo de enviar el brochure de la Maestría en Psicología directamente a su WhatsApp 📄', 'Jefferson Dávila', ORG);
  assert.equal(r, `Hola, soy Jefferson Dávila${FRASE}\n\nLe acabo de enviar el brochure de la Maestría en Psicología directamente a su WhatsApp 📄`);
});

test('«Perfecto, …» no se toma por un nombre si no es el de la persona', () => {
  const r = asegurarPresentacion('Perfecto, le cuento el valor con la beca.', 'Sigrid Rodriguez', ORG, 'Karolina Vargas');
  assert.equal(r, `Hola, soy Sigrid Rodriguez${FRASE}\n\nPerfecto, le cuento el valor con la beca.`);
});

test('si ya dice el nombre del asesor no se toca, con o sin tildes', () => {
  const ya = 'Hola Karolina, soy Sigrid Rodríguez. Le acabo de enviar el brochure.';
  assert.equal(asegurarPresentacion(ya, 'Sigrid Rodriguez', ORG), ya);
  assert.equal(asegurarPresentacion('Soy Valezka, le envié el brochure.', 'Valezka Hernández', ORG), 'Soy Valezka, le envié el brochure.');
  // «Ana» dentro de «Panamá» no cuenta como presentarse.
  assert.match(asegurarPresentacion('El programa se dicta en línea desde Panamá.', 'Ana Pérez', ORG), /^Hola, soy Ana Pérez/);
});

test('en el motor: solo el PRIMER mensaje del bot se presenta, y lo guardado es lo enviado', async () => {
  const ctx = {
    profile: WHATSAPP_PROFILE,
    auth: { domain: '', access_token: '' },
    conversationId: 'chat-presentacion',
    crmEntities: {},
    chatId: '1',
    identidadAsesor: { nombre: 'Basthian Sepúlveda' },
    datosConocidos: { nombre: 'Makita Arriagada' },
  } as any;
  const sinTools = async () => ({ ok: true });

  // Carver tutea desde el 13-11-2026; la presentación sigue siendo con el nombre del asesor.
  respuesta = 'Makita, la Licenciatura en Psicología dura 4 años. ¿Te cuento el valor con la beca?';
  const primero = await runAgentTurn(ctx, 'Más información', '', sinTools);
  assert.match(primero, /^Hola, Makita\. Soy Basthian Sepúlveda, del área de orientación académica/);
  const guardado = JSON.stringify((await getHistory('chat-presentacion')).at(-1)?.content);
  assert.match(guardado, /Soy Basthian Sepúlveda/, 'el modelo recuerda que ya se presentó');

  respuesta = 'Con la beca son USD 100 al mes. ¿Te acomoda?';
  const segundo = await runAgentTurn(ctx, 'Sí', '', sinTools);
  assert.equal(segundo, 'Con la beca son USD 100 al mes. ¿Te acomoda?', 'no se vuelve a presentar');

  const sinAsesor = await runAgentTurn({ ...ctx, conversationId: 'chat-sin-asesor', identidadAsesor: null }, 'Hola', '', sinTools);
  assert.doesNotMatch(sinAsesor, /Soy|soy /, 'sin asesor a cargo no inventa un nombre');
});

// 30-12-2026: a quien escribe en inglés el bot le contesta en inglés, y la presentación tiene que ir en
// inglés y sin repetir el saludo. Salía «Hola, soy …, del área de orientación académica…\n\nHi Marta! 😊 …».
test('respuesta en inglés: se presenta en inglés y con un solo saludo (30-12-2026)', () => {
  const r = asegurarPresentacion(
    'Hi Marta! 😊 Great that you reached out.\n\nWe offer master\'s degrees and a bachelor\'s degree, all online. Which area interests you most?',
    'Persona Uno',
    ORG,
  );
  assert.equal(
    r,
    "Hi Marta! 😊 I'm Persona Uno, academic advisor at Carver University.\n\nGreat that you reached out.\n\nWe offer master's degrees and a bachelor's degree, all online. Which area interests you most?",
  );
  assert.doesNotMatch(r, /hola|orientaci/i);
  assert.equal(
    asegurarPresentacion('Hi Paula, we offer the bachelor program in Psychology. How can I help you?', 'Persona Uno', ORG),
    "Hi Paula, I'm Persona Uno, academic advisor at Carver University.\n\nWe offer the bachelor program in Psychology. How can I help you?",
  );
  assert.equal(
    asegurarPresentacion('Thanks for writing! How can I help you with the program?', 'Persona Uno', ORG),
    "Hi, I'm Persona Uno, academic advisor at Carver University.\n\nThanks for writing! How can I help you with the program?",
  );
  // Si ya se presentó, no se toca; y una respuesta en español sigue igual que antes.
  const ya = "Hi! I'm Persona Uno, from Carver University. How can I help you?";
  assert.equal(asegurarPresentacion(ya, 'Persona Uno', ORG), ya);
  assert.match(asegurarPresentacion('Le acabo de enviar el brochure.', 'Persona Uno', ORG, undefined, undefined, 'en'), /^Hola, soy Persona Uno/);
});
