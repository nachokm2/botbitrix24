import { callCrm } from '../bitrix/client';
import { config } from '../config';
import { programasBase } from '../core/ajustesProgramas';
import { log } from '../log';
import { audit } from '../obs/audit';
import { EMPTY_AUTH, getState, type Auth } from '../store';
import { fichasParaMarcar } from './anuncioWhatsApp';

/**
 * De qué página de la web y por qué programa escribe la persona que llega directo al WhatsApp de Carver → la ficha
 * en Bitrix. Pedido del usuario del 06-12-2026.
 *
 * Del 15-11 al 06-12-2026, 82 de los 569 chats nuevos vinieron de los botones de WhatsApp de carver.university, y
 * ninguno decía de qué página ni de qué programa: todos mandaban «…sobre el programa» o «…sobre los programas de
 * Carver University». Un fragmento de la web (scripts/web/whatsapp-origen.html) hace que el mensaje nombre el
 * programa o la página. El bot lee ese primer mensaje en el webhook de Meta (routes/formularioWhatsApp.ts) y anota:
 *   - el origen, en los campos UTM: UTM_SOURCE «carver.university», UTM_MEDIUM «whatsapp», UTM_CONTENT la página;
 *   - el programa de interés, en el campo del prospecto y en el de la negociación.
 * También el programa que alguien nombra con sus palabras («quiero info de la maestría en salud mental»).
 *
 * Solo llena campos vacíos: no pisa un programa que ya puso el asesor ni el origen de un anuncio o formulario.
 */

export type Origen = { pagina?: string; programa?: string };
export type MensajeEntrante = { id: string; telefono: string; usuario?: string; fecha: number; texto: string };

const UTM = { fuente: 'carver.university', medio: 'whatsapp' };
const PROGRAMA_LEAD = 'UF_CRM_LEAD_1685750463854';
const SIN_PAGINA = 'sin identificar';

const letras = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z]/g, '');

/** El programa del catálogo que nombra el texto (el nombre completo, sin importar tildes ni espacios). El más largo gana. */
function programaNombrado(texto: string): { slug: string; nombre: string } | undefined {
  const t = letras(texto);
  let mejor: { slug: string; nombre: string; largo: number } | undefined;
  for (const p of programasBase()) {
    // «MBA» va al final del nombre del catálogo y la gente no siempre lo escribe.
    for (const variante of [p.nombre, p.nombre.replace(/\s+MBA$/i, '')]) {
      const v = letras(variante);
      if (v && t.includes(v) && (!mejor || v.length > mejor.largo)) mejor = { slug: p.slug, nombre: p.nombre, largo: v.length };
    }
  }
  if (!mejor && /(^|[^a-z])mba([^a-z]|$)/i.test(texto)) {
    const mba = programasBase().find((p) => /\bMBA$/i.test(p.nombre));
    if (mba) return { slug: mba.slug, nombre: mba.nombre };
  }
  return mejor ? { slug: mejor.slug, nombre: mejor.nombre } : programaPorArea(t);
}

/**
 * Sin el nombre completo, el área («salud mental», «neurodivergencia»): solo si la nombra un único programa. «Psicología»
 * o «administración de empresas» son de una maestría y de una licenciatura a la vez: no se adivina.
 */
function programaPorArea(t: string): { slug: string; nombre: string } | undefined {
  const candidatos = programasBase()
    .map((p) => ({ slug: p.slug, nombre: p.nombre, area: letras(p.nombre.replace(/^(maestr[ií]a|licenciatura) en /i, '').replace(/\s+MBA$/i, '')) }))
    // «Ingeniería» sola es demasiado general (la mencionan quienes la estudian o preguntan por otras carreras).
    .filter((p) => p.area.length >= 8 && !AREAS_GENERICAS.has(p.area) && t.includes(p.area));
  const largo = Math.max(0, ...candidatos.map((p) => p.area.length));
  const ganadores = candidatos.filter((p) => p.area.length === largo);
  return ganadores.length === 1 ? { slug: ganadores[0].slug, nombre: ganadores[0].nombre } : undefined;
}

/** El origen y el programa que dice el mensaje. null si no dice ninguno. Pura. */
export function origenDelMensaje(texto: string): Origen | null {
  const t = String(texto ?? '').replace(/\s+/g, ' ').trim().replace(/[.!¡]+$/, '');
  if (!t) return null;
  const base = /^hola,? quiero informaci[oó]n sobre /i;
  if (base.test(t)) {
    const resto = t.replace(base, '');
    // Botón de una página de programa: «…sobre la Maestría en Psicología de Carver University».
    const deUno = /^(?:la|el) (.+) de carver university$/i.exec(resto);
    if (deUno) {
      const p = programaNombrado(deUno[1]);
      // El botón antiguo de «Agendar videollamada» nombraba la Maestría en IA, Derecho y Gobernanza Digital en TODAS
      // las páginas: no es el programa de la persona.
      return p ? { pagina: p.slug, programa: p.nombre } : { pagina: SIN_PAGINA };
    }
    const listado = /^los programas de (postgrado|pregrado) de carver university$/i.exec(resto);
    if (listado) return { pagina: listado[1].toLowerCase() };
    const otra = /^los programas de carver university \(vengo de: (.+)\)$/i.exec(resto);
    if (otra) return { pagina: otra[1].trim().slice(0, 80) };
    // Los botones de antes del fragmento: vienen de la web, pero no dicen de qué página.
    if (/^(?:los programas de carver university|el programa)$/i.test(resto)) return { pagina: SIN_PAGINA };
  }
  // Quien cuenta lo que ya estudió («soy licenciada en psicología», «tengo una licenciatura en…») no está pidiendo
  // ese programa.
  if (ESTUDIOS_PROPIOS.test(t)) return null;
  const p = programaNombrado(t);
  return p ? { programa: p.nombre } : null;
}

const ESTUDIOS_PROPIOS =
  /(^|[^a-záéíóúñ])(soy (un |una )?(licenciad[oa]|ingenier[oa]|psic[oó]log[oa]|egresad[oa]|titulad[oa]|profesional|magister|m[aá]ster)|estudi[eé]|estoy estudiando|estudio|semestre|egresad[oa]|me gradu[eé]|titulad[oa]|licenciad[oa]|mi (t[ií]tulo|carrera|profesi[oó]n|pregrado)|tengo (una |un |el |la |mi )?(licenciatura|t[ií]tulo|maestr[ií]a|grado|carrera))([^a-záéíóúñ]|$)/i;

const AREAS_GENERICAS = new Set(['ingenieria']);

/** Cuánto después del primer mensaje de la conversación todavía se toma en cuenta el programa que escribe la persona. */
export const VENTANA_APERTURA_MS = 30 * 60_000;
/** Silencio tras el cual el siguiente mensaje de la persona abre una conversación nueva. */
export const SILENCIO_NUEVA_MS = 86_400_000;

const texto = (v: unknown) => String(v ?? '').trim();

/** Llena en la ficha lo que esté vacío. Devuelve qué se escribió ("origen", "programa") o "nada". */
async function completar(tipo: 'lead' | 'deal', id: number, o: Origen, auth: Auth): Promise<string> {
  const campoPrograma = tipo === 'lead' ? PROGRAMA_LEAD : config.ufPrograma;
  const select = ['ID', 'UTM_SOURCE', ...(campoPrograma ? [campoPrograma] : [])];
  const lista = await callCrm<any[]>(`crm.${tipo}.list`, { filter: { ID: id }, select }, auth);
  const actual = Array.isArray(lista) ? lista[0] : undefined;
  if (!actual) return 'nada';
  const fields: Record<string, string> = {};
  const hecho: string[] = [];
  if (o.pagina && !texto(actual.UTM_SOURCE)) {
    Object.assign(fields, { UTM_SOURCE: UTM.fuente, UTM_MEDIUM: UTM.medio, UTM_CONTENT: o.pagina });
    hecho.push('origen');
  }
  if (o.programa && campoPrograma && !texto(actual[campoPrograma])) {
    fields[campoPrograma] = o.programa;
    hecho.push('programa');
  }
  if (!hecho.length) return 'nada';
  await callCrm(`crm.${tipo}.update`, { id, fields }, auth);
  return hecho.join('+');
}

const pausa = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Como en la marca de campaña: Bitrix tarda en crear el prospecto y convertirlo en negociación. */
const ESPERAS_MS = [60_000, 240_000, 600_000];
const DIA_MS = 86_400_000;

/** Anota el origen y el programa del mensaje en el prospecto y la negociación del chat. Nunca lanza. */
export async function marcarOrigen(m: MensajeEntrante, o: Origen, esperas = ESPERAS_MS): Promise<void> {
  // El botón de la web abre el chat, así que su sesión se abre con él; el programa escrito puede llegar días después.
  const atras = o.pagina ? 10 * 60_000 : 3 * DIA_MS;
  const paginas = o.pagina ? 1 : 5;
  let error = '';
  for (const ms of esperas) {
    await pausa(ms);
    try {
      const auth = (await getState()).auth ?? EMPTY_AUTH;
      const { lead, deal, ajena } = await fichasParaMarcar(m, auth, atras, paginas);
      if (ajena) {
        void audit({ type: 'origen_wa_sin_marcar', crmEntity: `deal#${ajena}`, detail: { motivo: 'embudo_ajeno', ...o } });
        return;
      }
      if (!lead && !deal) continue;
      const resultado = {
        ...(lead ? { lead: `${lead}:${await completar('lead', lead, o, auth)}` } : {}),
        ...(deal ? { deal: `${deal}:${await completar('deal', deal, o, auth)}` } : {}),
      };
      void audit({ type: 'origen_wa_marcado', crmEntity: deal ? `deal#${deal}` : `lead#${lead}`, detail: { ...resultado, ...o } });
      return;
    } catch (e) {
      error = String(e);
      log.warn('origen de WhatsApp: no se pudo anotar en la ficha; se reintenta', { err: error });
    }
  }
  void audit({ type: 'origen_wa_sin_marcar', detail: { motivo: error || 'sin_ficha', ...o } });
}
