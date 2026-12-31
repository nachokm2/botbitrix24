/**
 * Recordatorios en inglés para quien le escribe en inglés a Carver (30-12-2026).
 *
 * Desde el 30-12-2026 el bot de Carver le contesta en inglés a quien le escribe en inglés (ver idiomaCarver
 * en ai/idioma.ts), pero la secuencia de recordatorios seguía en español: toda su revisión (tuteo, datos que
 * no estaban, repeticiones) y su texto seguro están escritos para el español. En vez de duplicar todo eso,
 * el recordatorio se arma y se revisa igual que siempre y, ya aprobado, se pasa al inglés. Si la traducción
 * pierde un monto, un enlace, un teléfono o un correo, o sigue en español, sale el recordatorio en español:
 * un dato cambiado hace más daño que el idioma.
 */
import { idiomaCarver, escritoEnEspanol } from './idioma';
import { urlsEn } from '../core/guardRespuesta';

/** Montos y enlaces, como datosDuros en ai/agentLoop.ts (no se importa de ahí para no arrastrar todo el
 *  turno del bot a la secuencia de recordatorios). */
function datosDuros(texto: string): string[] {
  const montos = (texto.match(/(usd|us\$|\$)\s?\d[\d.,]*/gi) ?? []).map((x) => x.replace(/\s+/g, '').replace(/[.,]$/, '').toLowerCase());
  return [...montos, ...urlsEn(texto)];
}

/** ¿La persona le viene escribiendo en inglés? Mira sus líneas de la conversación («Cliente: …»), de la
 *  más nueva a la más vieja, con la misma regla que las respuestas. */
export function clienteEscribeEnIngles(transcripcion: string): boolean {
  const suyas = String(transcripcion ?? '')
    .split('\n')
    .filter((l) => l.startsWith('Cliente: '))
    .map((l) => l.slice('Cliente: '.length))
    .reverse();
  if (!suyas.length) return false;
  return idiomaCarver(suyas[0], suyas.slice(1)) === 'en';
}

export const TRADUCTOR_RECORDATORIO =
  'You translate a WhatsApp follow-up message from a university academic advisor from Spanish into natural, ' +
  'friendly English (informal "you"). Keep the same meaning, length and emojis. Keep EXACTLY every figure, ' +
  'amount, link, phone number and email, and leave programme names as they are (do not translate them). ' +
  'Add nothing and remove nothing. Return ONLY the message.';

/** Teléfonos y correos, para comprobar que la traducción no los tocó (datosDuros mira montos y enlaces). */
function contactos(texto: string): string[] {
  const correos = (texto.match(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g) ?? []).map((x) => x.toLowerCase());
  const telefonos = (texto.match(/\+?\d[\d\s().-]{6,}\d/g) ?? []).map((x) => x.replace(/\D/g, ''));
  return [...correos, ...telefonos];
}

/** El recordatorio en inglés, o null si la traducción no se puede usar (y sale el de español). */
export async function pasarRecordatorioAlIngles(
  texto: string,
  traducir: (system: string, texto: string) => Promise<string>,
): Promise<string | null> {
  if (!texto.trim()) return null;
  let ingles = '';
  try {
    ingles = (await traducir(TRADUCTOR_RECORDATORIO, texto)).trim();
  } catch {
    return null;
  }
  if (!ingles || escritoEnEspanol(ingles)) return null;
  const duros = datosDuros(ingles);
  if (!datosDuros(texto).every((d) => duros.includes(d))) return null;
  const suyos = contactos(ingles);
  if (!contactos(texto).every((c) => suyos.includes(c))) return null;
  return ingles;
}
