/**
 * Mensajes que no se pueden leer: letras y números mezclados al azar («Fo9fr7r9ot9g9g9g9», «F9rg»,
 * «Ff9f99ff99f0g9f»), típicos de un teclado o un celular con problemas.
 *
 * Una persona de los anuncios mandó 33 así entre el 07 y el 08-12-2026 (chat 1660587) y el bot le
 * contestó todos, con variantes de «sigo sin poder leer lo que escribes». Después de pedirle un par de
 * veces que escriba de nuevo, el bot se queda callado hasta que llegue un mensaje que se entienda
 * (ver routes/botEvents.ts). Es PURO (sin I/O).
 *
 * Ante la duda, legible: un mensaje real que el bot no contesta es peor que una respuesta de más. Por
 * eso un código suelto («XKC513467176», la referencia de un pago) no cuenta, ni un mensaje con
 * palabras comunes en español.
 */

const PALABRAS_COMUNES = new Set(
  (
    'de la el que en y a los las un una por con para es no si se lo le me mi tu te su al del como mas pero ' +
    'hola gracias buenas buenos dias tardes noches quiero informacion info precio valor costo programa ' +
    'maestria licenciatura curso beca pago cuota cuotas ok bien claro favor necesito tengo puedo cuanto ' +
    'cuando donde cual que esta este eso esto ya gracia saludos'
  ).split(/\s+/),
);

const norm = (s: string) =>
  s
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '');

/** ¿El mensaje es ilegible? Solo cuenta el texto: sin texto (una imagen, un audio) no es ilegible. */
export function esIlegible(texto: string | null | undefined): boolean {
  const limpio = norm(String(texto ?? ''))
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/\[[^\]]*\]/g, ' ')
    .replace(/[^a-z0-9ñ\s]/g, ' ');
  const tokens = limpio.split(/\s+/).filter((t) => t.length >= 3);
  if (!tokens.length) return false;
  if (tokens.some((t) => PALABRAS_COMUNES.has(t))) return false;
  // Letras y números intercalados dentro de una misma palabra: «f9r9e9r9r», «0xd0tofoo».
  const mezcladas = tokens.filter((t) => /[a-z]\d[a-z]|\d[a-z]\d/.test(t) && /[a-z]/.test(t) && /\d/.test(t));
  // Un código suelto con letras y números (la referencia de un pago) no es ruido.
  if (tokens.length === 1 && /^[a-z]{0,4}\d{5,}$/.test(tokens[0])) return false;
  return mezcladas.length / tokens.length >= 0.5;
}
