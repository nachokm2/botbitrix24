import { callCrm } from '../bitrix/client';
import { log } from '../log';
import { audit } from '../obs/audit';
import { EMPTY_AUTH, getState, type Auth } from '../store';
import { getJson, setJson } from '../store/kv';
import { filtroEmbudosPropios } from './embudos';
import { fichasDelChat } from './formularioWhatsApp';
import { fichaDeLaSesion } from './sesionWhatsApp';

/**
 * Campaña y anuncio de los chats de WhatsApp de Carver → la ficha en Bitrix. Pedido del usuario del 05-12-2026.
 *
 * Los anuncios de clic a WhatsApp abren el chat con el mensaje del anuncio, pero ChatApp no le dice a Bitrix de
 * qué anuncio vino: esas fichas quedaban sin campaña y no se podían filtrar ni contar como las de los
 * formularios de Meta (los 19 chats del anuncio «Elige tu maestría en Carver» del 03 al 05-12 se encontraron
 * buscando el texto del anuncio). Meta sí lo informa: el primer mensaje que llega tras tocar el anuncio trae el
 * id del anuncio («referral»), en el mismo webhook que ya recibe botcarver (routes/formularioWhatsApp.ts).
 * Acá se completa con el conjunto y la campaña (API de Meta) y se escribe en los campos que llena el servicio
 * de los formularios de Meta, en el prospecto y en la negociación.
 *
 * Solo se llena una ficha sin campaña. Si ya venía de otro anuncio, se respeta esa campaña (con ella llegó la
 * persona) y el anuncio nuevo queda en un comentario. Si la API de Meta no responde, se guarda solo el anuncio.
 */

/** `telefono`: solo dígitos, vacío si la persona no lo muestra. `usuario`: su id de WhatsApp para la empresa ("CO.1234…"). */
export type LlegadaPorAnuncio = { id: string; telefono: string; usuario?: string; fecha: number; anuncio: string; titular?: string };
/** `pagina`: la página de Facebook del anuncio (facebook_page_id). */
export type DatosAnuncio = {
  anuncio: string;
  conjunto?: string;
  nombreConjunto?: string;
  campana?: string;
  nombreCampana?: string;
  cuenta?: string;
  pagina?: string;
};
type Dato = Exclude<keyof DatosAnuncio, 'nombreCampana'>;

/**
 * Los mismos campos que llena el servicio de los formularios de Meta, con sus etiquetas en Bitrix: ad_id, adset_id,
 * adset_name, campaign_id, account_id y facebook_page_id. En la negociación, los del conjunto y la página tienen otro
 * código (pedido del usuario del 06-12-2026: que la negociación los tenga todos).
 */
const CAMPOS: Record<'lead' | 'deal', Record<Dato, string>> = {
  lead: {
    anuncio: 'UF_CRM_AD_ID',
    conjunto: 'UF_CRM_ADSET_ID',
    nombreConjunto: 'UF_CRM_ADSET_NAME',
    campana: 'UF_CRM_CAMPAIGN_ID',
    cuenta: 'UF_CRM_ACCOUNT_ID',
    pagina: 'UF_CRM_1778963581',
  },
  deal: {
    anuncio: 'UF_CRM_AD_ID',
    conjunto: 'UF_CRM_6A9876586E00F',
    nombreConjunto: 'UF_CRM_6AD0D62A1CD39',
    campana: 'UF_CRM_CAMPAIGN_ID',
    cuenta: 'UF_CRM_ACCOUNT_ID',
    pagina: 'UF_CRM_6A08D4C19662F',
  },
};

const version = () => process.env.META_GRAPH_VERSION?.trim() || 'v23.0';
/** El de la API de conversiones sirve si su usuario del sistema tiene acceso a la cuenta publicitaria. */
const token = () => process.env.META_ADS_TOKEN?.trim() || process.env.META_CAPI_TOKEN?.trim() || '';
const CACHE_SEG = 7 * 86_400;

/** Conjunto, campaña, cuenta y página del anuncio. Sin acceso a la API de Meta, solo el anuncio. */
export async function datosDelAnuncio(anuncio: string): Promise<DatosAnuncio> {
  const clave = `meta:anuncio:${anuncio}`;
  const guardado = await getJson<DatosAnuncio>(clave).catch(() => null);
  if (guardado) return guardado;
  if (!token()) return { anuncio };
  try {
    const campos = 'account_id,adset{id,name,promoted_object},campaign{id,name},creative{object_story_spec}';
    const url = `https://graph.facebook.com/${version()}/${encodeURIComponent(anuncio)}?fields=${campos}`;
    const res = await fetch(url, { headers: { Authorization: `Bearer ${token()}` }, signal: AbortSignal.timeout(15_000) });
    const j: any = await res.json().catch(() => ({}));
    if (!res.ok) {
      log.warn('anuncio de WhatsApp: Meta no entregó el conjunto y la campaña', { anuncio, status: res.status, code: j?.error?.code, error: j?.error?.message });
      return { anuncio };
    }
    const datos: DatosAnuncio = {
      anuncio,
      conjunto: j.adset?.id ? String(j.adset.id) : undefined,
      nombreConjunto: j.adset?.name || undefined,
      campana: j.campaign?.id ? String(j.campaign.id) : undefined,
      nombreCampana: j.campaign?.name || undefined,
      cuenta: j.account_id ? `act_${j.account_id}` : undefined,
      // La página del conjunto (a quién se le atribuye el chat) o, si no la trae, la de la pieza del anuncio.
      pagina: String(j.adset?.promoted_object?.page_id || j.creative?.object_story_spec?.page_id || '') || undefined,
    };
    await setJson(clave, datos, CACHE_SEG).catch(() => undefined);
    return datos;
  } catch (e) {
    log.warn('anuncio de WhatsApp: no se pudo consultar a Meta', { anuncio, err: String(e) });
    return { anuncio };
  }
}

const texto = (v: unknown) => String(v ?? '').trim();

/**
 * Marca una ficha. «marcada»: se escribieron campos; «ya»: ya tenía todo lo que se sabe del anuncio; «otra»: venía de
 * otro anuncio y se dejó un comentario. Una ficha con este anuncio y campos vacíos (Meta no respondió la vez
 * anterior, o el campo se agregó después) se completa, sin tocar lo que ya tiene.
 */
async function marcarFicha(
  tipo: 'lead' | 'deal',
  id: number,
  datos: DatosAnuncio,
  titular: string | undefined,
  auth: Auth,
): Promise<'marcada' | 'ya' | 'otra'> {
  const campos = CAMPOS[tipo];
  const lista = await callCrm<any[]>(`crm.${tipo}.list`, { filter: { ID: id }, select: ['ID', ...Object.values(campos)] }, auth);
  const actual = Array.isArray(lista) ? lista[0] : undefined;
  const [anuncio, campana] = [texto(actual?.[campos.anuncio]), texto(actual?.[campos.campana])];
  if ((anuncio && anuncio !== datos.anuncio) || (!anuncio && campana)) {
    const de = titular ? `el anuncio «${titular}»` : `el anuncio ${datos.anuncio}`;
    const campanaNueva = datos.nombreCampana ? `, campaña «${datos.nombreCampana}»` : '';
    await callCrm(
      'crm.timeline.comment.add',
      {
        fields: {
          ENTITY_ID: id,
          ENTITY_TYPE: tipo,
          COMMENT: `Volvió a escribir por WhatsApp desde ${de} (anuncio ${datos.anuncio}${campanaNueva}). La ficha conserva la campaña con la que llegó antes.`,
        },
      },
      auth,
    );
    return 'otra';
  }
  const fields: Record<string, string> = {};
  for (const [dato, campo] of Object.entries(campos) as Array<[Dato, string]>) if (datos[dato] && !texto(actual?.[campo])) fields[campo] = datos[dato]!;
  if (!Object.keys(fields).length) return 'ya';
  await callCrm(`crm.${tipo}.update`, { id, fields }, auth);
  return 'marcada';
}

/** Una negociación de los embudos de la marca que cumpla el filtro (la más nueva). */
async function negociacion(filter: Record<string, unknown>, auth: Auth): Promise<number> {
  const lista = await callCrm<any[]>('crm.deal.list', { filter: { ...filter, ...filtroEmbudosPropios() }, select: ['ID'], order: { DATE_CREATE: 'DESC' } }, auth);
  return Number(Array.isArray(lista) ? lista[0]?.ID : 0) || 0;
}

/**
 * El prospecto y la negociación del chat. Con la sesión (crm/sesionWhatsApp.ts; el mensaje del anuncio es el primero
 * del chat, así que la sesión se abre con él): su ficha, y si es un prospecto, la negociación que salió de él. Una
 * negociación de otro embudo (en el chat del 04-12-2026 19:12, una de «Triple Certificación») no se toca. Sin la
 * sesión (por ejemplo, porque el chat siguió en una que ya estaba abierta): el prospecto que encuentra el formulario
 * por el teléfono, y la negociación que salió de él o, si el chat se sumó a una ficha que ya existía, la abierta
 * más reciente del contacto.
 *
 * `atrasMs`: cuánto antes del mensaje pudo abrirse la sesión. Para el primer mensaje del chat, diez minutos; para uno
 * que llega a mitad de la conversación (crm/origenWhatsApp.ts), días, recorriendo más páginas.
 */
export async function fichasParaMarcar(
  l: Pick<LlegadaPorAnuncio, 'telefono' | 'usuario' | 'fecha'>,
  auth: Auth,
  atrasMs = 10 * 60_000,
  paginas = 1,
): Promise<{ lead: number; deal: number; ajena?: number }> {
  const sesion = await fichaDeLaSesion([l.telefono, l.usuario], l.fecha - atrasMs, l.fecha + 3_600_000, auth, paginas);
  if (sesion?.tipo === 'deal') {
    const propia = await negociacion({ ID: sesion.id }, auth);
    return propia ? { lead: 0, deal: propia } : { lead: 0, deal: 0, ajena: sesion.id };
  }
  if (sesion?.tipo === 'lead') return { lead: sesion.id, deal: await negociacion({ LEAD_ID: sesion.id }, auth) };
  if (!l.telefono) return { lead: 0, deal: 0 };
  const { contacto, lead } = await fichasDelChat(l.telefono, l.fecha, auth);
  const deal = (lead ? await negociacion({ LEAD_ID: lead }, auth) : 0) || (contacto ? await negociacion({ CONTACT_ID: contacto, CLOSED: 'N' }, auth) : 0);
  return { lead, deal };
}

const pausa = (ms: number) => new Promise((r) => setTimeout(r, ms));
/**
 * Bitrix crea el prospecto cuando ChatApp le pasa el chat, y un robot lo convierte en negociación en unos 6 a
 * 18 segundos: el primer intento espera un minuto para encontrar las dos fichas. Si un reinicio corta la espera,
 * esa ficha queda sin marcar (queda la auditoría `anuncio_wa_recibido`).
 */
const ESPERAS_MS = [60_000, 240_000, 600_000];

/** Escribe la campaña del anuncio en el prospecto y la negociación del chat. Nunca lanza. */
export async function marcarAnuncio(l: LlegadaPorAnuncio, esperas = ESPERAS_MS): Promise<void> {
  void audit({ type: 'anuncio_wa_recibido', detail: { anuncio: l.anuncio, titular: l.titular } });
  const datos = await datosDelAnuncio(l.anuncio);
  let error = '';
  for (const ms of esperas) {
    await pausa(ms);
    try {
      const auth = (await getState()).auth ?? EMPTY_AUTH;
      const { lead, deal, ajena } = await fichasParaMarcar(l, auth);
      if (ajena) {
        void audit({ type: 'anuncio_wa_sin_marcar', crmEntity: `deal#${ajena}`, detail: { motivo: 'embudo_ajeno', anuncio: l.anuncio } });
        return;
      }
      if (!lead && !deal) continue;
      const resultado = {
        ...(lead ? { lead: `${lead}:${await marcarFicha('lead', lead, datos, l.titular, auth)}` } : {}),
        ...(deal ? { deal: `${deal}:${await marcarFicha('deal', deal, datos, l.titular, auth)}` } : {}),
      };
      void audit({
        type: 'anuncio_wa_marcado',
        crmEntity: deal ? `deal#${deal}` : `lead#${lead}`,
        detail: { ...resultado, anuncio: l.anuncio, campana: datos.campana, conCampana: Boolean(datos.campana) },
      });
      return;
    } catch (e) {
      error = String(e);
      log.warn('anuncio de WhatsApp: no se pudo marcar la ficha; se reintenta', { err: error });
    }
  }
  void audit({ type: 'anuncio_wa_sin_marcar', detail: { motivo: error || 'sin_ficha', anuncio: l.anuncio } });
}
