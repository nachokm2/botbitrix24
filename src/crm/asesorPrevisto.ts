import { config } from '../config';
import * as kv from '../store/kv';

/**
 * El asesor que le corresponde a una negociación de clic a WhatsApp mientras el bot la retiene a nombre del punto de
 * entrada (core/retencionCtwa.ts). Es el que Bitrix le puso al nacer, y es quien la recibe a la última interacción.
 *
 * Vive aparte para que lo lea crm/directory.ts (la identidad con que el bot habla) sin importar el resto de la
 * retención: la persona tiene que ver siempre el mismo nombre, antes y después de que la negociación cambie de manos.
 * Se importa el módulo de memoria completo, y no sus funciones por nombre, para que quien lo reemplaza en una prueba con
 * unas pocas funciones no rompa a directory.ts al cargarlo.
 */
const KEY = (dealId: number) => `ctwa:previsto:${dealId}`;

/** A nombre de quién queda la negociación mientras se retiene: CTWA_RESPONSABLE_RETENIDA, y sin ella el punto de entrada. */
export function responsableDeRetencion(): number {
  return config.ctwaResponsableRetenida || config.derivarATodo;
}

/**
 * ¿Este es el dueño con que el bot deja una negociación retenida? Cuenta también el punto de entrada: así se reconocen las que
 * se retuvieron a su nombre antes de que existiera CTWA_RESPONSABLE_RETENIDA, y las que él recibió al derivar el bot.
 */
export function esDuenoDeRetencion(dueno: number): boolean {
  return !!dueno && (dueno === responsableDeRetencion() || dueno === config.derivarATodo);
}
const TTL_SEC = 30 * 24 * 3600;

export async function marcarAsesorPrevisto(dealId: number, asesor: number): Promise<void> {
  await kv.setJson(KEY(dealId), { asesor, at: Date.now() }, TTL_SEC);
}

/** El asesor previsto de la negociación, o 0 si no está retenida. Un fallo de la memoria no la hace fallar. */
export async function asesorPrevisto(dealId: number | undefined): Promise<number> {
  if (!dealId) return 0;
  try {
    const v = await kv.getJson<{ asesor?: number }>(KEY(dealId));
    return Number(v?.asesor ?? 0) || 0;
  } catch {
    return 0;
  }
}

export async function olvidarAsesorPrevisto(dealId: number): Promise<void> {
  try {
    await kv.kvDel(KEY(dealId));
  } catch {
    /* sin memoria no hay nada que olvidar */
  }
}
