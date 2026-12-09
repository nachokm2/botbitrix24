import { log } from '../log';

/**
 * Conversión APROXIMADA de dólares a las monedas de los países que atiende Carver.
 *
 * Nació de una conversación real: una clienta colombiana preguntó por "la beca de 2 millones de
 * pesos colombianos" y el bot le respondió solo en dólares. La persona piensa en su moneda.
 *
 * La regla que manda acá es la misma de toda la capa de precios: ante la duda, NO cotizar. Si las
 * tasas no se pudieron traer, o quedaron viejas, se devuelve null y el bot habla solo en dólares —
 * un equivalente con una tasa desactualizada es un número equivocado dicho a alguien que va a pagar.
 */

// Ecuador usa dólar, así que no necesita conversión.
const MONEDAS: Record<string, { pais: string; nombre: string; redondeo: number }> = {
  COP: { pais: 'Colombia', nombre: 'pesos colombianos', redondeo: 1000 },
  CLP: { pais: 'Chile', nombre: 'pesos chilenos', redondeo: 1000 },
  PEN: { pais: 'Perú', nombre: 'soles', redondeo: 1 },
  DOP: { pais: 'República Dominicana', nombre: 'pesos dominicanos', redondeo: 10 },
};

/**
 * País y moneda de un número de WhatsApp, por su código de país.
 *
 * Sin esto el bot recibía las cuatro monedas y elegía él: a dos colombianos que dijeron «en pesos»
 * les dio pesos CHILENOS («$155.000 CLP por mes», chats 1447933 y 1660967, 07 y 08-12-2026). El
 * número de WhatsApp sí sabe de dónde es la persona.
 */
const PREFIJOS: { prefijo: string; pais: string; moneda: string }[] = [
  // República Dominicana comparte el +1 con Estados Unidos: se reconoce por el código de área.
  { prefijo: '1809', pais: 'República Dominicana', moneda: 'DOP' },
  { prefijo: '1829', pais: 'República Dominicana', moneda: 'DOP' },
  { prefijo: '1849', pais: 'República Dominicana', moneda: 'DOP' },
  { prefijo: '593', pais: 'Ecuador', moneda: 'USD' },
  { prefijo: '57', pais: 'Colombia', moneda: 'COP' },
  { prefijo: '56', pais: 'Chile', moneda: 'CLP' },
  { prefijo: '51', pais: 'Perú', moneda: 'PEN' },
];

export type OrigenTelefono =
  /** Uno de los países que atiende Carver. */
  | { tipo: 'conocido'; pais: string; moneda: string }
  /** Un número internacional de otro país (México, Argentina…): no hay tasa para su moneda. */
  | { tipo: 'otro' };

/**
 * De qué país es un teléfono. null si no se puede saber: sin número, o escrito sin código de país
 * (un celular colombiano guardado como «300…» tiene 10 dígitos y no dice nada). Ante la duda, null:
 * adivinar el país es justo el error que esto corrige.
 */
export function origenDelTelefono(telefono: string | null | undefined): OrigenTelefono | null {
  const crudo = String(telefono ?? '').trim();
  if (!crudo) return null;
  const digitos = crudo.replace(/\D/g, '').replace(/^00/, '');
  // Con «+» el número ya trae su país; sin él, solo se confía en uno largo (código + número local).
  if (digitos.length < 8 || (!crudo.startsWith('+') && digitos.length < 11)) return null;
  const p = PREFIJOS.find((x) => digitos.startsWith(x.prefijo));
  return p ? { tipo: 'conocido', pais: p.pais, moneda: p.moneda } : { tipo: 'otro' };
}

const TTL_MS = 12 * 60 * 60 * 1000;
const MAX_ANTIGUEDAD_MS = 4 * 24 * 60 * 60 * 1000; // pasado esto, mejor no convertir
let cache: { at: number; fecha: string; tasas: Record<string, number> } | null = null;
let enVuelo: Promise<void> | null = null;

async function refrescar(): Promise<void> {
  try {
    const r = await fetch('https://open.er-api.com/v6/latest/USD', { signal: AbortSignal.timeout(8000) });
    const j: any = await r.json();
    if (j?.result !== 'success' || !j?.rates) throw new Error(`respuesta inesperada: ${j?.result}`);
    const tasas: Record<string, number> = {};
    for (const m of Object.keys(MONEDAS)) if (Number(j.rates[m]) > 0) tasas[m] = Number(j.rates[m]);
    cache = { at: Date.now(), fecha: String(j.time_last_update_utc ?? '').slice(5, 16), tasas };
    log.info('tipoCambio: tasas actualizadas', { fecha: cache.fecha, monedas: Object.keys(tasas).length });
  } catch (e) {
    log.warn('tipoCambio: no se pudieron traer las tasas', { err: String(e) });
  }
}

/** Dispara la actualización si hace falta. No bloquea: el turno en curso usa lo que haya. */
function asegurarTasas(): void {
  const vencido = !cache || Date.now() - cache.at > TTL_MS;
  if (vencido && !enVuelo) {
    enVuelo = refrescar().finally(() => {
      enVuelo = null;
    });
  }
}

/**
 * Equivalentes aproximados de varios montos en dólares. null si no hay tasas utilizables, o si la
 * persona es de un país sin conversión (Ecuador usa dólares; de México o Argentina no hay tasa): el
 * llamador debe entonces hablar solo en dólares, no inventar una conversión.
 *
 * Con el teléfono de la persona se convierte SOLO a la moneda de su país. Sin teléfono se devuelven
 * todas, con la orden de preguntarle de dónde es antes de usar ninguna.
 */
export function equivalencias(
  montosUsd: Record<string, number | undefined>,
  opts: { telefono?: string | null } = {},
): {
  fecha: string;
  nota: string;
  monedas: Record<string, Record<string, number>>;
} | null {
  asegurarTasas();
  if (!cache || Date.now() - cache.at > MAX_ANTIGUEDAD_MS) return null;
  if (!Object.keys(cache.tasas).length) return null;

  const origen = origenDelTelefono(opts.telefono);
  if (origen && (origen.tipo === 'otro' || !MONEDAS[origen.moneda])) return null;
  const elegidas = origen?.tipo === 'conocido' ? [origen.moneda] : Object.keys(MONEDAS);

  const monedas: Record<string, Record<string, number>> = {};
  for (const moneda of elegidas) {
    const cfg = MONEDAS[moneda];
    const tasa = cache.tasas[moneda];
    if (!tasa) continue;
    const convertidos: Record<string, number> = {};
    for (const [clave, usd] of Object.entries(montosUsd)) {
      if (typeof usd !== 'number' || !(usd > 0)) continue;
      convertidos[clave] = Math.round((usd * tasa) / cfg.redondeo) * cfg.redondeo;
    }
    if (Object.keys(convertidos).length) monedas[moneda] = convertidos;
  }
  if (!Object.keys(monedas).length) return null;

  const cual =
    origen?.tipo === 'conocido'
      ? `La persona escribe desde un número de ${origen.pais}: si pregunta «en pesos» o en su moneda, son ` +
        `${MONEDAS[origen.moneda].nombre} (${origen.moneda}) y son ESTOS montos. Si dice que vive en otro país, ` +
        'habla en dólares.'
      : 'NO se sabe de qué país es la persona, y «pesos» no basta para saberlo: hay pesos colombianos, ' +
        'chilenos, dominicanos, mexicanos… Si no dijo su país en esta conversación, PREGÚNTASELO antes de ' +
        'convertir, y usa solo la moneda de ese país. Nunca elijas una por tu cuenta.';
  return {
    fecha: cache.fecha,
    nota:
      'APROXIMADOS, al tipo de cambio del día. Úsalos SOLO si la persona pregunta en su moneda o ' +
      'dice de qué país es. Di siempre que son aproximados y que el cobro se hace en DÓLARES, así ' +
      'que el monto final depende del tipo de cambio y de su banco. Nunca los presentes como el precio exacto. ' +
      cual,
    monedas,
  };
}

/** Solo para pruebas: fija las tasas como si se acabaran de traer, sin red. */
export function _fijarTasasParaPruebas(tasas: Record<string, number> | null): void {
  cache = tasas ? { at: Date.now(), fecha: '09 Dec 2026', tasas } : null;
}

/** Países que cubre cada moneda, para que el bot sepa cuál corresponde. */
export const PAIS_POR_MONEDA = Object.fromEntries(Object.entries(MONEDAS).map(([m, c]) => [m, c.pais]));
