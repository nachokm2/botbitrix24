import { callCrm } from '../bitrix/client';
import { enviarPlantilla, historialChat, type MensajeChat } from '../whatsapp/chatapp';
import { aE164 } from './primerContacto';
import { estaExcluido } from './exclusion';
import { comentarTimeline } from './crmWrite';
import { esTelefonoInternacional } from '../core/internacional';
import { horaEn } from '../ai/seguimiento';
import { getJson, setJson, once, getRedisClient } from '../store/kv';
import { getState, type Auth } from '../store';
import { audit } from '../obs/audit';
import { config } from '../config';
import { log } from '../log';

/**
 * Seguimiento con plantilla de quien dejó sus datos y no contestó (piloto de India, 26-11-2026).
 *
 * Desde el 23-11 cada lead del formulario recibe UNA plantilla de categoría UTILIDAD cuando se crea la
 * negociación (la manda un robot de Bitrix). De 35 leads, 30 la recibieron, 16 la leyeron y 8 contestaron;
 * los otros 27 quedan sin ningún segundo contacto, porque el bot solo escribe después de que la persona
 * habla y fuera de las 24 h WhatsApp solo deja mandar plantillas. La de marketing que se probaba antes
 * falló 23 de 24 veces (error 131049), así que el seguimiento tiene que ser también de UTILIDAD.
 *
 * Quién entra: negociaciones recientes en la etapa de quien aún no contesta, con teléfono de uno de los
 * países del modo internacional. Quién NO: quien escribió algo (aunque sea tocar un botón: de ahí en
 * adelante lo atiende el bot), quien está en la lista de exclusión, y a quien el último mensaje nuestro
 * no le llegó. Se mira el chat de ChatApp, no lo que el bot guardó: es lo que de verdad pasó.
 *
 * Apagado por defecto (INTERNACIONAL_SEGUIMIENTO_ACTIVO, _PLANTILLAS y _ETAPA).
 */

const ENTREGADO = new Set(['delivered', 'viewed', 'read']);
const MARGEN_CREACION_SEG = 600;
const CLAVE_ENVIADOS = (contactId: number) => `internacional:seguimiento:${contactId}`;
const CLAVE_CUPO = (dia: string) => `internacional:seguimiento:dia:${dia}`;
const LOTE = 50;

export type Decision =
  | { enviar: true; indice: number }
  | { enviar: false; motivo: 'completo' | 'contesto' | 'sin_envios' | 'ultimo_sin_entregar' | 'aun_no' };

/**
 * Qué le toca a esta persona. PURO.
 *  - `mensajes`: el chat de ChatApp, del más viejo al más nuevo.
 *  - `creadoSeg`: cuándo se creó la negociación; lo anterior (otras campañas) no cuenta.
 *  - `horas[k]`: espera tras el ÚLTIMO mensaje nuestro antes de la plantilla k.
 *  - `enviados`: cuántas plantillas de seguimiento ya salieron (se guarda aparte).
 */
export function decidirSeguimiento(a: { mensajes: MensajeChat[]; creadoSeg: number; ahora: number; horas: number[]; enviados: number; plantillas: number }): Decision {
  if (a.enviados >= a.plantillas) return { enviar: false, motivo: 'completo' };
  const propios = a.mensajes.filter((m) => m.time >= a.creadoSeg - MARGEN_CREACION_SEG);
  if (propios.some((m) => !m.fromMe)) return { enviar: false, motivo: 'contesto' };
  const salientes = propios.filter((m) => m.fromMe);
  const ultimo = salientes[salientes.length - 1];
  if (!ultimo) return { enviar: false, motivo: 'sin_envios' };
  if (!ENTREGADO.has(ultimo.status)) return { enviar: false, motivo: 'ultimo_sin_entregar' };
  const espera = a.horas[Math.min(a.enviados, a.horas.length - 1)] ?? 20;
  if (a.ahora - ultimo.time < espera * 3600) return { enviar: false, motivo: 'aun_no' };
  return { enviar: true, indice: a.enviados };
}

/** El primer nombre tal como lo dejó la persona, con la inicial en mayúscula; «there» si no hay. */
export function primerNombre(nombre: string | undefined): string {
  const t = String(nombre ?? '').trim().split(/\s+/)[0] ?? '';
  const limpio = t.replace(/[^\p{L}]/gu, '');
  return limpio.length >= 2 ? limpio.charAt(0).toUpperCase() + limpio.slice(1).toLowerCase() : 'there';
}

type Candidato = { dealId: number; contactId: number; creadoSeg: number; nombre: string; telefono: string };

async function candidatos(auth: Auth, ahoraMs: number): Promise<Candidato[]> {
  const desde = new Date(ahoraMs - config.internacionalSeguimientoDiasMax * 86400_000).toISOString();
  // La etapa la comparten todas las negociaciones del embudo (Chile también), así que además se filtra por
  // el título que dejó el formulario: quien contesta pasa a llamarse distinto (el bot renombra la
  // negociación), de modo que el título sin renombrar ya apunta a quien no ha escrito.
  const filtro: Record<string, unknown> = { STAGE_ID: config.internacionalSeguimientoEtapa, '>=DATE_CREATE': desde };
  if (config.internacionalSeguimientoTitulo) filtro['%TITLE'] = config.internacionalSeguimientoTitulo;
  const deals: Array<Record<string, any>> = [];
  for (let start = 0; start < 4 * LOTE; start += LOTE) {
    const pagina = await callCrm<Array<Record<string, any>>>(
      'crm.deal.list',
      { filter: filtro, select: ['ID', 'CONTACT_ID', 'DATE_CREATE'], order: { ID: 'DESC' }, start },
      auth,
    );
    const filas = Array.isArray(pagina) ? pagina : [];
    deals.push(...filas);
    if (filas.length < LOTE) break;
  }
  const lista = (Array.isArray(deals) ? deals : []).filter((d) => Number(d.CONTACT_ID) > 0);
  const ids = [...new Set(lista.map((d) => Number(d.CONTACT_ID)))];
  const contactos = new Map<number, { nombre: string; telefono: string }>();
  for (let i = 0; i < ids.length; i += LOTE) {
    const filas = await callCrm<Array<Record<string, any>>>(
      'crm.contact.list',
      { filter: { '@ID': ids.slice(i, i + LOTE) }, select: ['ID', 'NAME', 'PHONE'] },
      auth,
    );
    for (const c of Array.isArray(filas) ? filas : []) {
      // Un número de 10 dígitos sin país es de India: así lo dejaba el formulario.
      const tel = aE164(String(c.PHONE?.[0]?.VALUE ?? ''), config.internacionalPrefijos[0] || '+91');
      if (tel && esTelefonoInternacional(tel)) contactos.set(Number(c.ID), { nombre: String(c.NAME ?? ''), telefono: tel });
    }
  }
  const vistos = new Set<number>();
  const out: Candidato[] = [];
  for (const d of lista) {
    const contactId = Number(d.CONTACT_ID);
    const c = contactos.get(contactId);
    if (!c || vistos.has(contactId)) continue; // una persona, una secuencia
    vistos.add(contactId);
    out.push({ dealId: Number(d.ID), contactId, creadoSeg: new Date(d.DATE_CREATE).getTime() / 1000, nombre: c.nombre, telefono: c.telefono });
  }
  return out;
}

async function dentroDelCupo(): Promise<boolean> {
  const max = config.internacionalSeguimientoMaxDiario;
  if (max <= 0) return false;
  const r = getRedisClient();
  if (!r) return true;
  const dia = new Date().toISOString().slice(0, 10);
  const n = await r.incr(CLAVE_CUPO(dia));
  if (n === 1) await r.expire(CLAVE_CUPO(dia), 36 * 3600).catch(() => {});
  return n <= max;
}

export type ResumenSeguimiento = { candidatos: number; enviados: number; descartados: Record<string, number>; muestra: Array<{ dealId: number; decision: string }> };

/**
 * Una pasada. Con `simular` no escribe a nadie ni toca el estado: solo cuenta a quién le tocaría qué
 * plantilla (sirve para revisar antes de encender).
 */
export async function correrSeguimientoPlantillas(
  auth: Auth,
  opts: { simular?: boolean; ahora?: Date; plantillas?: string[] } = {},
): Promise<ResumenSeguimiento> {
  const ahora = opts.ahora ?? new Date();
  const plantillas = opts.plantillas ?? config.internacionalSeguimientoPlantillas;
  const resumen: ResumenSeguimiento = { candidatos: 0, enviados: 0, descartados: {}, muestra: [] };
  const descartar = (m: string) => (resumen.descartados[m] = (resumen.descartados[m] ?? 0) + 1);
  if (!opts.simular) {
    if (!config.internacionalSeguimientoActivo || !plantillas.length || !config.internacionalSeguimientoEtapa) return resumen;
    // En la franja en que una persona de India espera un mensaje (la misma de los recordatorios del bot).
    const horaIndia = horaEn(ahora, 'Asia/Kolkata');
    if (horaIndia < config.seguimientoInternacionalHoraInicio || horaIndia >= config.seguimientoInternacionalHoraFin) {
      resumen.descartados.fuera_de_horario = 1;
      return resumen;
    }
  }
  const lista = await candidatos(auth, ahora.getTime());
  resumen.candidatos = lista.length;
  for (const c of lista) {
    // En una simulación sin Redis (desde otra máquina) la lista de exclusión no se puede consultar y
    // estaExcluido respondería «sí» a todos; ahí se omite, y el conteo queda como cota superior.
    if ((!opts.simular || getRedisClient()) && (await estaExcluido({ telefono: c.telefono, contactId: c.contactId }))) {
      descartar('excluido');
      continue;
    }
    const chat = await historialChat(c.telefono);
    if (!chat.ok) {
      log.warn('seguimiento con plantilla: no se pudo leer el chat', { dealId: c.dealId, err: chat.error });
      descartar('sin_historial');
      continue;
    }
    const enviados = (await getJson<{ n: number }>(CLAVE_ENVIADOS(c.contactId)))?.n ?? 0;
    const d = decidirSeguimiento({ mensajes: chat.mensajes, creadoSeg: c.creadoSeg, ahora: ahora.getTime() / 1000, horas: config.internacionalSeguimientoHoras, enviados, plantillas: plantillas.length });
    if (resumen.muestra.length < 12) resumen.muestra.push({ dealId: c.dealId, decision: d.enviar ? `enviar plantilla ${d.indice + 1}` : d.motivo });
    if (!d.enviar) {
      descartar(d.motivo);
      continue;
    }
    if (opts.simular) {
      resumen.enviados++;
      continue;
    }
    // Candado corto: evita dos envíos a la vez; si el envío falla se puede reintentar pasado un rato. Lo que
    // impide repetir una plantilla ya enviada es el contador y la espera tras el último mensaje nuestro.
    if (!(await once(`internacional:seguimiento:candado:${c.contactId}:${d.indice}`, 6 * 3600))) {
      descartar('ya_enviada');
      continue;
    }
    if (!(await dentroDelCupo())) {
      descartar('tope_diario');
      break;
    }
    const r = await enviarPlantilla({ phoneE164: c.telefono, templateId: plantillas[d.indice], params: [primerNombre(c.nombre)] });
    await audit({
      type: 'internacional.seguimiento_plantilla',
      crmEntity: `deal#${c.dealId}`,
      detail: { ok: r.ok, error: r.ok ? undefined : r.error, indice: d.indice + 1, de: plantillas.length },
    });
    if (!r.ok) {
      log.warn('seguimiento con plantilla: el envío falló', { dealId: c.dealId, err: r.error });
      descartar('error_envio');
      continue;
    }
    await setJson(CLAVE_ENVIADOS(c.contactId), { n: d.indice + 1, at: Date.now() }, 90 * 24 * 3600).catch(() => {});
    await comentarTimeline({ deal: c.dealId }, `📲 WhatsApp de seguimiento ${d.indice + 1} de ${plantillas.length} (plantilla de utilidad): no había contestado a la primera.`, auth).catch(() => {});
    resumen.enviados++;
  }
  log.info('seguimiento con plantilla (internacional): pasada terminada', resumen as any);
  return resumen;
}

let intervalo: ReturnType<typeof setInterval> | null = null;

export function iniciarSeguimientoPlantillasInternacional(): void {
  if (!config.internacionalSeguimientoActivo || intervalo) return;
  if (!config.internacionalSeguimientoPlantillas.length || !config.internacionalSeguimientoEtapa) {
    log.warn('seguimiento con plantilla (internacional): activo pero SIN plantillas o SIN etapa; no se arranca');
    return;
  }
  const tick = async () => {
    try {
      const st = await getState();
      if (!st.auth) return;
      await correrSeguimientoPlantillas(st.auth);
    } catch (e) {
      log.warn('seguimiento con plantilla (internacional): la pasada falló', { err: String(e) });
    }
  };
  intervalo = setInterval(() => void tick(), 30 * 60_000);
  intervalo.unref();
  log.info('seguimiento con plantilla (internacional) activo', { plantillas: config.internacionalSeguimientoPlantillas.length, horas: config.internacionalSeguimientoHoras });
}
