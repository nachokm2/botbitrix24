/**
 * El primer mensaje del bot se presenta con el nombre del asesor a cargo (Carver, 03-11-2026).
 *
 * La instrucción ya estaba en el prompt (ver bloqueIdentidad en ai/agentLoop.ts), pero el modelo se la
 * saltaba justo en el caso más común: la persona responde «Más información» a la plantilla de Bitrix,
 * que cita «soy Valezka Hernández», y el bot daba por hecha la presentación. De 18 primeras respuestas
 * del 03-11, ninguna dijo el nombre. Por eso se asegura en código, sobre el texto final.
 *
 * Desde el 06-11-2026 se presenta como orientador académico, a pedido de Ignacio, y ya no como alguien
 * que «acompaña en el proceso de admisión».
 */

const normalizar = (s: string) =>
  (s ?? '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase();
const escapar = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const mayuscula = (s: string) => (s ? s.charAt(0).toUpperCase() + s.slice(1) : s);

/** Un nombre de persona tal como lo escribe el modelo: una o dos palabras con mayúscula. */
const NOMBRE = '[A-ZÁÉÍÓÚÑ][\\p{L}]+(?:\\s[A-ZÁÉÍÓÚÑ][\\p{L}]+)?';

/** Un emoji (con variantes de tono y uniones), para reconocer un saludo que termina en uno. */
const EMOJI = '[\\p{Extended_Pictographic}\\u{FE0F}\\u{200D}\\u{1F3FB}-\\u{1F3FF}]';

/** Lo que sigue al nombre: el cargo que entregó la coordinación («orientadora académica») o, si no
 *  está en la lista, una frase que no le asigna género a nadie. */
export function cargoParaPresentarse(cargo: string | undefined, organizacion: string): string {
  return cargo ? `${cargo} de ${organizacion}` : `del área de orientación académica de ${organizacion}`;
}

/**
 * Antepone «soy <asesor>» al texto si todavía no lo nombra, sin duplicar el saludo:
 *  - «¡Bienvenida, María Augusta! Le envié…» → la presentación va después de ese saludo;
 *  - «Hola Yolanda, le envié…» o «Yolanda, le envié…» → «Hola, Yolanda. Soy … » y el resto;
 *  - cualquier otro comienzo → «Hola, soy … » y el texto completo.
 * `cliente` (su nombre en el CRM) solo sirve para reconocer el vocativo: sin él, «Perfecto, le
 * cuento…» se tomaría por un nombre.
 */
export function asegurarPresentacion(texto: string, asesor: string, organizacion: string, cliente?: string, cargo?: string): string {
  const t = (texto ?? '').trim();
  const nombre = (asesor ?? '').trim();
  const primero = normalizar(nombre.split(/\s+/)[0] ?? '');
  if (!t || !primero) return texto;
  if (new RegExp(`(^|[^\\p{L}])${escapar(primero)}([^\\p{L}]|$)`, 'u').test(normalizar(t))) return texto;

  const frase = `soy ${nombre}, ${cargoParaPresentarse(cargo, organizacion)}.`;

  // Un saludo que es una frase propia: «¡Bienvenida, María Augusta!», «¡Hola!», «Buenas tardes, Luis.». También cuando
  // termina en un emoji o en un salto de línea («Hola, Marta 😊 La Licenciatura…», «Hola, Paula 👋 ¿En qué…»): antes eso
  // no se reconocía como saludo y salía «Hola, soy … \n\nHola, Marta 😊…», con el saludo dos veces (30-12-2026).
  const saludo = new RegExp(
    `^(¡?\\s*(?:[Hh]ola|[Bb]uen[oa]s\\s+(?:d[ií]as|tardes|noches)|[Bb]ienvenid[oa])(?:,?\\s+${NOMBRE})?` +
      `(?:\\s*[.!](?:[ \\t]*${EMOJI}+)?|\\s*${EMOJI}+(?:\\s*[.!])?|(?=[ \\t]*\\n)))\\s*`,
    'u',
  ).exec(t);
  if (saludo) {
    // «Hola, Marta» seguido de un salto de línea no tiene cierre: se le pone punto antes de la presentación.
    const cierre = /[.!]$/.test(saludo[1]) || new RegExp(`${EMOJI}$`, 'u').test(saludo[1]) ? '' : '.';
    return `${saludo[1]}${cierre} ${mayuscula(frase)}\n\n${t.slice(saludo[0].length)}`.trim();
  }

  // «Hola Yolanda, le envié…»: lo que sigue a «Hola» es su nombre.
  const conHola = new RegExp(`^¡?[Hh]ola,?\\s+(${NOMBRE}),\\s+`, 'u').exec(t);
  // «Yolanda, le envié…»: solo si es su nombre en el CRM.
  const nombreCliente = normalizar((cliente ?? '').trim().split(/\s+/)[0] ?? '');
  const vocativo = conHola ?? new RegExp(`^(${NOMBRE}),\\s+`, 'u').exec(t);
  if (vocativo && (conHola || (nombreCliente && normalizar(vocativo[1]).split(/\s+/)[0] === nombreCliente))) {
    return `Hola, ${vocativo[1]}. ${mayuscula(frase)}\n\n${mayuscula(t.slice(vocativo[0].length))}`;
  }

  return `Hola, ${frase}\n\n${t}`;
}
