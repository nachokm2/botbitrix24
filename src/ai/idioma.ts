/**
 * Idioma del cliente.
 *
 * Carver es una universidad estadounidense con alumnos en toda Latinoamérica: de sus leads, el 10%
 * tiene número de Estados Unidos y hay brasileños entre ellos. El bot responde solo en español,
 * así que a quien escribe en portugués o en inglés se le contesta en otro idioma — y eso se lee
 * como que nadie lo está atendiendo de verdad.
 *
 * La detección es deliberadamente tosca: palabras funcionales frecuentes, que son las que mejor
 * distinguen idiomas en textos cortos. No se usa el modelo porque esto corre en TODOS los turnos y
 * un clasificador por turno costaría más que el problema que resuelve.
 *
 * Ante la duda devuelve 'es': equivocarse hacia el español deja las cosas como estaban, mientras
 * que marcar portugués por error haría que el bot le conteste en portugués a un chileno.
 */

export type Idioma = 'es' | 'pt' | 'en' | 'hi';

/**
 * Palabras que casi solo aparecen en un idioma. Se evitan las que comparten español y portugués
 * ("para", "de", "que"...), que son justamente las que confunden en frases cortas.
 *
 * Ojo con las que se ven portuguesas pero sin acento también son español. "Cómo funciona, cuándo
 * comienza y los valores" (Mónica, de Chile, 02-11-2026) sumaba dos marcas con "como funciona" y
 * "valores", y el bot le contestó en portugués. Por eso no están "valores", "curso", "como
 * funciona" ni "queria saber", y en inglés tampoco "me" ni "master" (máster).
 *
 * Los patrones van SIN acentos porque el texto se normaliza antes de compararlos: el `\b` de
 * JavaScript no considera letra a una vocal acentuada, así que /\bvocê\b/ NO coincide con "você ".
 * Además, mucha gente escribe sin acentos por WhatsApp.
 */
const MARCAS: Record<Exclude<Idioma, 'es'>, RegExp[]> = {
  pt: [
    /\b(voce|voces)\b/,
    /\b(obrigad[oa])\b/,
    /\b(nao)\b/,
    /\b(sim)\b/,
    /\b(sao)\b/,
    /\b(gostaria)\b/,
    /\b(preco|informacoes)\b/,
    /\b(mestrado|graduacao|faculdade)\b/,
    /\b(bom dia|boa tarde|boa noite)\b/,
    /\b(quanto custa)\b/,
    /\b(eu|meu|minha|tambem)\b/,
    /\b(quero|posso|tenho|estou|isso|muito)\b/,
  ],
  en: [
    /\b(hello|hi|hey)\b/,
    /\b(thanks|thank you)\b/,
    /\b(im|my)\b/,
    /\b(the|and|for|with)\b/,
    /\b(would like|want to|how much|how can)\b/,
    /\b(information|program|degree|bachelor)\b/,
    /\b(please|could you|can you)\b/,
    // El texto que Meta deja escrito en los anuncios de WhatsApp: "Hello! Can I get more info on
    // this?". Sin esto sumaba una sola marca y quedaba como español.
    /\b(can i|get more|more info|on this)\b/,
    // Preguntas y frases de quien escribe en inglés de corrido: «I’m looking to start sooner, what about
    // psychology? How’s the process, what’s the price» sumaba una sola marca y quedaba como español, y el
    // bot le contestó en español a mitad de una conversación en inglés (chat1736661, 30-12-2026).
    /\b(what|whats|which|how|hows|where)\b/,
    /\b(about|looking|interested|sooner|price|cost|course|study|studying)\b/,
    // Inglés conversacional: respuestas y preguntas cortas de quien ya viene escribiendo en inglés. «Is the
    // certificate being sent?» sumaba una sola marca y el bot le contestó en español (chat1735851,
    // 31-12-2026). «do» va solo como «do you/do i/do we»: suelto es la contracción portuguesa («o preço do
    // curso»). Siguen fuera «me», «master» y «no», que también son español.
    /\b(yes|ok|okay|sure)\b/,
    /\b(is|are|have|do you|do i|do we)\b/,
    /\b(you|your)\b/,
    /\b(when)\b/,
    /\b(send|details|fees)\b/,
  ],
  // Hindi escrito con letras latinas (hinglish), como se escribe mucho por WhatsApp en India. El hindi
  // en devanagari no necesita marcas: se reconoce por la escritura (ver detectarIdioma).
  hi: [
    /\b(hai|hain|hoon|hu)\b/,
    /\b(kya|kitna|kitni|kaise|kab|kyun)\b/,
    /\b(mujhe|mera|meri|aap|aapka|aapke)\b/,
    /\b(chahiye|milegi|milega|karna|karu|sakte|dekha)\b/,
    /\b(nahi|haan|accha|theek)\b/,
  ],
};

/**
 * Palabras que solo son español. No deciden nada por sí solas: sirven de contrapeso, para que un
 * mensaje claramente en español no cambie de idioma por dos palabras que suenan a otro.
 */
const ESPANOL: RegExp[] = [
  /\b(el|los|las|del)\b/,
  /\b(y)\b/,
  /\b(si|eso|esto)\b/,
  /\b(cuando|cuanto|cuanta|cuantos|donde)\b/,
  /\b(quiero|quisiera|puedo|puedes|puede|tengo|necesito)\b/,
  /\b(usted|ustedes|gracias|hola|buenas)\b/,
  /\b(pero|muy|soy|estoy|tambien)\b/,
];

const MINIMO_CARACTERES = 12; // "ok", "si", "hola" no alcanzan para decidir nada
const MINIMO_MARCAS = 2; // una sola coincidencia es ruido: "no" existe en portugués y en español

const norm = (s: string) =>
  String(s ?? '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '') // sin acentos: ver la nota de MARCAS
    .replace(/['’`]/g, '') // «I’m», «what's» → «im», «whats»: el apóstrofo cortaba la palabra
    .replace(/\s+/g, ' ')
    .trim();

/** Marcas de cada idioma en un texto ya normalizado, de la que más suma a la que menos. */
function puntajes(t: string) {
  return (Object.keys(MARCAS) as Array<Exclude<Idioma, 'es'>>)
    .map((idioma) => ({ idioma, n: MARCAS[idioma].filter((re) => re.test(t)).length }))
    .sort((a, b) => b.n - a.n);
}

/**
 * La persona pide el idioma con todas sus letras: «English», «in English please», «en inglés». Es la señal
 * más clara que puede dar, y no trae ninguna marca: en el chat1735851 la persona escribió «English» al principio y
 * después solo frases sueltas («online», «Business knowledge»), y el bot terminó contestándole en español.
 */
const PIDE_INGLES = /^(in |en )?(english|ingles)( please| por favor)?[.!]*$/;

/**
 * Cuántos mensajes de la persona se miran hacia atrás cuando el actual no alcanza para decidir. Eran 5: en
 * el chat1735851 el «English» quedaba séptimo, detrás de «Yes», «online» y tres frases sin marcas. Solo
 * se saltan mensajes que no dicen nada: el primero que decide (en inglés o en español) corta la búsqueda.
 */
const VENTANA_ANTERIORES = 8;

export function detectarIdioma(texto: string): Idioma {
  if (/[ऀ-ॿ]/.test(String(texto ?? ''))) return 'hi'; // devanagari: no hay duda posible
  const t = norm(texto);
  if (t.length < MINIMO_CARACTERES) return 'es';
  const [mejor, segundo] = puntajes(t);
  if (!mejor || mejor.n < MINIMO_MARCAS) return 'es';
  // Empate entre dos idiomas: no hay señal clara, se queda en español.
  if (segundo && segundo.n === mejor.n) return 'es';
  // El otro idioma tiene que ganarle al español, no solo llegar al mínimo.
  if (ESPANOL.filter((re) => re.test(t)).length >= mejor.n) return 'es';
  return mejor.idioma;
}

/**
 * Palabras de español que no se usan en inglés ni en hinglish («de» y «la» no: en hinglish «de» es dar).
 * Para el modo internacional: decir si una RESPUESTA del bot salió en español (17-11-2026, a una persona
 * que escribió en hindi le contestó «Hola Ashu, bienvenido/a…»).
 */
const ESPANOL_EN_RESPUESTA: RegExp[] = [
  /\b(el|los|las|del)\b/,
  /\b(y|pero|muy|tambien)\b/,
  /\b(hola|gracias|bienvenid[oa]s?)\b/,
  /\b(usted|ustedes|tu|tus|te)\b/,
  /\b(que|cuando|donde|como)\b/,
  /\b(para|con|sin|desde)\b/,
  /\b(semanas|cuotas|pago|clases|curso|trabajas|trabaja|programacion|precio)\b/,
];

/** ¿El texto parece español? Al menos tres marcas distintas de ESPANOL_EN_RESPUESTA. */
export function escritoEnEspanol(texto: string): boolean {
  const t = norm(texto);
  return ESPANOL_EN_RESPUESTA.filter((re) => re.test(t)).length >= 3;
}

/**
 * Carver contesta siempre en español (lo pidió el 02-11-2026, tras respuestas en portugués a chilenos), con
 * UNA excepción desde el 30-12-2026: a quien le escribe en inglés se le contesta en inglés. El portugués y
 * lo demás siguen en español, salvo que la persona pida otro idioma (eso lo resuelve el prompt).
 *
 * Se mira el mensaje actual y, si no alcanza para decidir («Ok», «Yes please», «Thanks»), los anteriores de
 * la persona, del más nuevo al más viejo: sin eso, un «Ok» en medio de una conversación en inglés la pasaba
 * al español. Un mensaje con palabras de español decide español.
 */
export function idiomaCarver(actual: string, anterioresDelMasNuevo: string[] = []): 'es' | 'en' {
  for (const texto of [actual, ...anterioresDelMasNuevo].slice(0, VENTANA_ANTERIORES)) {
    const t = norm(texto);
    if (!/\p{L}{2}/u.test(t)) continue; // una foto, un emoji: no dice nada
    if (PIDE_INGLES.test(t)) return 'en';
    if (detectarIdioma(texto) === 'en') return 'en';
    if (ESPANOL.some((re) => re.test(t))) return 'es';
  }
  return 'es';
}

/**
 * Modo internacional (piloto India): el público no habla español, así que la vara para salir del español es
 * más baja que en detectarIdioma. Basta UNA marca de un idioma si el mensaje no trae ninguna palabra de
 * español (y no empata con otro idioma). Un mensaje corto («Yes», «Ok», «PDF») o dudoso (sin marcas, o con
 * empate) no decide: se mira el anterior de la persona, del más nuevo al más viejo, y se conserva el idioma
 * en que venía escribiendo. Antes, un «Business knowledge» en medio de una conversación en inglés caía en
 * español.
 *
 * Un mensaje con palabras de español decide español solo si el otro idioma no le gana en marcas (la misma
 * regla de detectarIdioma). Si nada decide, español, como siempre.
 */
export function idiomaInternacional(actual: string, anterioresDelMasNuevo: string[] = []): Idioma {
  for (const texto of [actual, ...anterioresDelMasNuevo].slice(0, VENTANA_ANTERIORES)) {
    if (/[ऀ-ॿ]/.test(String(texto ?? ''))) return 'hi'; // devanagari: no hay duda posible
    const t = norm(texto);
    if (!/\p{L}{2}/u.test(t)) continue; // una foto, un emoji: no dice nada
    if (PIDE_INGLES.test(t)) return 'en';
    if (t.length < MINIMO_CARACTERES) continue; // corto: se conserva el idioma que venía
    const [mejor, segundo] = puntajes(t);
    const espanol = ESPANOL.filter((re) => re.test(t)).length;
    const empate = !!segundo && segundo.n === mejor.n;
    if (espanol === 0) {
      if (mejor.n >= 1 && !empate) return mejor.idioma;
      continue; // sin marcas o con empate: dudoso
    }
    if (mejor.n >= MINIMO_MARCAS && mejor.n > espanol && !empate) return mejor.idioma;
    return 'es';
  }
  return 'es';
}

/** ¿Trae alguna palabra que solo es español? Más laxo que escritoEnEspanol: para frases cortas. */
export function tieneEspanol(texto: string): boolean {
  const t = norm(texto);
  return ESPANOL.some((re) => re.test(t));
}

const NOMBRE: Record<Idioma, string> = { es: 'español', pt: 'portugués', en: 'inglés', hi: 'hindi' };

/**
 * Instrucción para el prompt cuando el cliente no escribe en español. Se anexa al system del turno,
 * no al historial: si la persona vuelve al español en el mensaje siguiente, la instrucción
 * desaparece sola en vez de quedar pegada el resto de la conversación.
 */
export function bloqueIdioma(idioma: Idioma): string {
  if (idioma === 'es') return '';
  // El hindi se escribe de dos maneras, y contestar en devanagari a quien escribe con letras latinas
  // (o al revés) se lee tan raro como contestar en otro idioma.
  if (idioma === 'hi') {
    return (
      '\n\nIDIOMA: este cliente te está escribiendo en hindi. Respóndele en hindi y con la MISMA escritura que usa: ' +
      'si escribe en devanagari, en devanagari; si escribe hindi con letras latinas (hinglish), en hinglish. ' +
      'Los términos técnicos (AI, Python, AWS, USD, EMI) y el nombre del programa déjalos como están.'
    );
  }
  return (
    `\n\nIDIOMA: este cliente te está escribiendo en ${NOMBRE[idioma]}. Respóndele en ${NOMBRE[idioma]}, ` +
    'con el mismo tono cordial de siempre, y sigue en ese idioma mientras él lo use. Los nombres ' +
    'propios de los programas déjalos como están, sin traducirlos. Si no estás seguro de algo en ' +
    `${NOMBRE[idioma]}, prefiere una frase simple antes que una traducción dudosa.`
  );
}
