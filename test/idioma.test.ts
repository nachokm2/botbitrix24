import { test } from 'node:test';
import assert from 'node:assert/strict';

// Idioma del cliente. Carver es una universidad estadounidense con alumnos en toda Latinoamérica:
// el 10% de sus leads tiene número de Estados Unidos y hay brasileños. Contestarle en español a
// quien escribe en portugués se lee como que nadie lo está atendiendo de verdad.
//
// El riesgo caro es el falso positivo: marcar portugués por error haría que el bot le conteste en
// portugués a un chileno. Por eso, ante la duda, siempre español.
process.env.NODE_ENV = 'test';
process.env.REDIS_URL = '';

const { detectarIdioma, bloqueIdioma, idiomaCarver, idiomaInternacional } = await import('../src/ai/idioma');

test('reconoce portugués en mensajes reales', () => {
  for (const t of [
    'Bom dia, gostaria de saber quanto custa o mestrado',
    'Olá, você pode me enviar informações do curso?',
    'Não entendi, qual é o preço da graduação?',
  ]) {
    assert.equal(detectarIdioma(t), 'pt', `no detectó portugués: ${t}`);
  }
});

test('reconoce inglés en mensajes reales', () => {
  for (const t of [
    'Hello, I would like information about the master program',
    'Hi, how much is the bachelor degree and can you send me the details?',
  ]) {
    assert.equal(detectarIdioma(t), 'en', `no detectó inglés: ${t}`);
  }
});

test('el español se queda en español', () => {
  for (const t of [
    'Hola, quiero información de la maestría en psicología',
    'Buenas tardes, cuánto cuesta el programa y cómo son los pagos',
    'No me interesa ese programa, prefiero la licenciatura',
    'Sí, me gustaría saber los requisitos de postulación',
  ]) {
    assert.equal(detectarIdioma(t), 'es', `falso positivo con: ${t}`);
  }
});

test('palabras que se ven portuguesas pero también son español no cambian el idioma (Mónica, 02-11)', () => {
  // Caso real: "como funciona" y "valores" sumaban dos marcas de portugués y el bot le contestó en
  // portugués a una clienta de Chile.
  for (const t of [
    'Si todo eso porfavor\nCómo funciona , cuando comienza y los valores',
    'Cómo funciona , cuando comienza y los valores',
    'Quería saber los valores del curso',
    'Me interesa el máster en IA, quería saber cómo funciona',
  ]) {
    assert.equal(detectarIdioma(t), 'es', `falso positivo con: ${t}`);
  }
  // Y el portugués de verdad se sigue reconociendo con esas mismas palabras.
  assert.equal(detectarIdioma('Eu quero saber como funciona o mestrado e os valores'), 'pt');
  assert.equal(detectarIdioma('Hi, my question is about the master and the price'), 'en');
});

test('un mensaje corto no alcanza para cambiar de idioma', () => {
  // "ok", "si", "no" aparecen en varios idiomas; decidir con eso sería peor que no decidir.
  for (const t of ['ok', 'si', 'no', 'hola', 'gracias', '']) {
    assert.equal(detectarIdioma(t), 'es');
  }
});

test('una sola palabra sospechosa no basta', () => {
  // "não" sola podría ser un error de tipeo o una cita; hacen falta dos señales.
  assert.equal(detectarIdioma('nao quiero eso gracias'), 'es');
});

test('la instrucción solo aparece cuando hace falta', () => {
  assert.equal(bloqueIdioma('es'), '');
  const pt = bloqueIdioma('pt');
  assert.match(pt, /portugués/);
  assert.match(pt, /nombres[\s\S]*sin traducirlos/, 'los nombres de los programas no se traducen');
  assert.match(bloqueIdioma('en'), /inglés/);
});

// 30-12-2026: Carver contesta en inglés a quien le escribe en inglés (el portugués sigue en español). Una
// persona escribió en inglés y a la tercera respuesta el bot le contestó en español: «I’m looking…» con
// apóstrofo curvo no sumaba marcas, y el resto eran preguntas que la lista no tenía. Texto inventado.
test('inglés de corrido con apóstrofos curvos y preguntas sueltas', () => {
  assert.equal(detectarIdioma('I’m looking to start sooner what about psychology\nAnd how’s the process, what’s the price'), 'en');
  assert.equal(detectarIdioma('Technology, im looking to course my bachelor’s'), 'en');
});

test('idiomaCarver: inglés solo si la persona escribe en inglés; un «Ok» no cambia el idioma', () => {
  assert.equal(idiomaCarver('Hi! I saw an email of you guys and I want more information'), 'en');
  // Un mensaje que no alcanza para decidir mira los anteriores.
  assert.equal(idiomaCarver('Ok', ['Hi, how much is the bachelor degree and can you send me the details?']), 'en');
  assert.equal(idiomaCarver('Yes please', ['What about psychology? How’s the process?']), 'en');
  assert.equal(idiomaCarver('Ok', ['Hola, quiero información de la maestría']), 'es');
  // Si la persona pasa al español, se sigue en español.
  assert.equal(idiomaCarver('Si detállame porfa las opciones', ['What about psychology? How’s the process?']), 'es');
  // El portugués y lo que no se sabe siguen en español (la regla de Carver del 02-11-2026).
  assert.equal(idiomaCarver('Bom dia, gostaria de saber quanto custa o mestrado'), 'es');
  assert.equal(idiomaCarver('Ok'), 'es');
  assert.equal(idiomaCarver('Cuánto cuesta la maestría y cuándo comienza'), 'es');
  // «WhatsApp» no es «what».
  assert.equal(idiomaCarver('Me escribieron por WhatsApp sobre el programa'), 'es');
});

// 31-12-2026 (chat1735851): una persona pidió «English» al principio y después escribió frases sueltas en inglés.
// El bot le contestó en español a «Is the certificate being sent?» (una sola marca) y a «Business knowledge»
// (ninguna). Los mensajes son los del chat; los anteriores van del más nuevo al más viejo, como en la real.
const ANTERIORES_REALES = ['Business knowledge', 'online', 'From somaali', 'National Security College', 'Yes', 'English'];

test('inglés conversacional: «Is the certificate being sent?» ya suma dos marcas', () => {
  assert.equal(detectarIdioma('Is the certificate being sent?'), 'en');
  assert.equal(idiomaCarver('Is the certificate being sent?'), 'en');
  assert.equal(idiomaInternacional('Is the certificate being sent?'), 'en');
  assert.equal(detectarIdioma('Yes, please send me the fees and details'), 'en');
  assert.equal(detectarIdioma('When do you start the next class?'), 'en');
});

test('«Business knowledge» conserva el inglés en que venía escribiendo la persona', () => {
  assert.equal(idiomaCarver('Business knowledge', ANTERIORES_REALES), 'en');
  assert.equal(idiomaInternacional('Business knowledge', ANTERIORES_REALES), 'en');
  // Sin nada antes, una frase sin marcas sigue en español (no se adivina).
  assert.equal(idiomaCarver('Business knowledge'), 'es');
  assert.equal(idiomaInternacional('Business knowledge'), 'es');
});

test('pedir el idioma con todas sus letras decide', () => {
  for (const t of ['English', 'in English please', 'En inglés', 'english!']) {
    assert.equal(idiomaCarver(t), 'en', t);
    assert.equal(idiomaInternacional(t), 'en', t);
  }
});

test('modo internacional: basta una marca si no hay español; corto o dudoso conserva el idioma', () => {
  assert.equal(idiomaInternacional('I need this course for my job'), 'en'); // una sola marca («for»)
  assert.equal(idiomaInternacional('Ok', ['Can you send me the fees?']), 'en');
  assert.equal(idiomaInternacional('PDF', ['Can you send me the fees?']), 'en');
  assert.equal(idiomaInternacional('Data analyst role', ['Mujhe fees kitni hai batao']), 'hi');
  assert.equal(idiomaInternacional('Ok', ['नमस्ते, कोर्स के बारे में बताइए']), 'hi');
  // El español sigue decidiendo español, y lo que no se sabe queda en español.
  assert.equal(idiomaInternacional('Hola, quiero saber cuánto cuesta el curso'), 'es');
  assert.equal(idiomaInternacional('Ok', ['Hola, quiero saber cuánto cuesta el curso']), 'es');
  assert.equal(idiomaInternacional('Ok'), 'es');
  // En Carver (fuera del modo internacional) la vara sigue en dos marcas: «ok» solo no pasa al inglés.
  assert.equal(idiomaCarver('Ok perfecto, excelente opción'), 'es');
});

test('«me», «master» y «no» no cuentan como inglés; «do» suelto tampoco (es portugués)', () => {
  assert.equal(idiomaInternacional('No me interesa el master'), 'es');
  assert.equal(detectarIdioma('Olá, qual é o preço do curso?'), 'es');
  assert.equal(idiomaCarver('Me puedes mandar info del master por favor'), 'es');
});
