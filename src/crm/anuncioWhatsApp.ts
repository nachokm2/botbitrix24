import { callCrm } from '../bitrix/client';
import { log } from '../log';
import { audit } from '../obs/audit';
import { EMPTY_AUTH, getState, type Auth } from '../store';
import { getJson, setJson } from '../store/kv';
import { filtroEmbudosPropios } from './embudos';
import { fichasDelChat } from './formularioWhatsApp';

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
export type DatosAnuncio = { anuncio: string; conjunto?: string; nombreConjunto?: string; campana?: string; nombreCampana?: string; cuenta?: string };
type Dato = Exclude<keyof DatosAnuncio, 'nombreCampana'>;

/** Los mismos campos que llena el servicio de los formularios de Meta. La negociación no tiene los del conjunto. */
const CAMPOS: Record<'lead' | 'deal', Partial<Record<Dato, string>>> = {
  lead: { anuncio: 'UF_CRM_AD_ID', conjunto: 'UF_CRM_ADSET_ID', nombreConjunto: 'UF_CRM_ADSET_NAME', campana: 'UF_CRM_CAMPAIGN_ID', cuenta: 'UF_CRM_ACCOUNT_ID' },
  deal: { anuncio: 'UF_CRM_AD_ID', campana: 'UF_CRM_CAMPAIGN_ID', cuenta: 'UF_CRM_ACCOUNT_ID' },
};

/** La línea abierta del WhatsApp de Carver (ChatApp). */
const LINEA_WHATSAPP = '31';
const version = () => process.env.META_GRAPH_VERSION?.trim() || 'v23.0';
/** El de la API de conversiones sirve si su usuario del sistema tiene acceso a la cuenta publicitaria. */
const token = () => process.env.META_ADS_TOKEN?.trim() || process.env.META_CAPI_TOKEN?.trim() || '';
const CACHE_SEG = 7 * 86_400;

/** Conjunto, campaña y cuenta del anuncio. Sin acceso a la API de Meta, solo el anuncio. */
export async function datosDelAnuncio(anuncio: string): Promise<DatosAnuncio> {
  const clave = `meta:anuncio:${anuncio}`;
  const guardado = await getJson<DatosAnuncio>(clave).catch(() => null);
  if (guardado) return guardado;
  if (!token()) return { anuncio };
  try {
    const url = `https://graph.facebook.com/${version()}/${encodeURIComponent(anuncio)}?fields=account_id,adset{id,name},campaign{id,name}`;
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
 * Marca una ficha. «marcada»: se escribieron los campos; «ya»: ya tenía este anuncio y su campaña; «otra»: venía
 * de otro anuncio y se dejó un comentario. Una ficha con este anuncio y sin campaña (Meta no respondió la vez
 * anterior) se completa.
 */
async function marcarFicha(
  tipo: 'lead' | 'deal',
  id: number,
  datos: DatosAnuncio,
  titular: string | undefined,
  auth: Auth,
): Promise<'marcada' | 'ya' | 'otra'> {
  const lista = await callCrm<any[]>(`crm.${tipo}.list`, { filter: { ID: id }, select: ['ID', 'UF_CRM_AD_ID', 'UF_CRM_CAMPAIGN_ID'] }, auth);
  const actual = Array.isArray(lista) ? lista[0] : undefined;
  const [anuncio, campana] = [texto(actual?.UF_CRM_AD_ID), texto(actual?.UF_CRM_CAMPAIGN_ID)];
  if (anuncio === datos.anuncio && (campana || !datos.campana)) return 'ya';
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
  for (const [dato, campo] of Object.entries(CAMPOS[tipo]) as Array<[Dato, string]>) if (datos[dato]) fields[campo] = datos[dato]!;
  await callCrm(`crm.${tipo}.update`, { id, fields }, auth);
  return 'marcada';
}

/** Una negociación de los embudos de la marca que cumpla el filtro (la más nueva). */
async function negociacion(filter: Record<string, unknown>, auth: Auth): Promise<number> {
  const lista = await callCrm<any[]>('crm.deal.list', { filter: { ...filter, ...filtroEmbudosPropios() }, select: ['ID'], order: { DATE_CREATE: 'DESC' } }, auth);
  return Number(Array.isArray(lista) ? lista[0]?.ID : 0) || 0;
}

/**
 * La ficha a la que Bitrix ató la sesión del chat (la actividad de líneas abiertas de la línea 31). Es la fuente
 * más segura: un mismo teléfono puede estar en muchos contactos, y en el chat del 03-12-2026 16:43 la ficha
 * buscada por el teléfono era la de otro contacto que la negociación donde quedó el chat. null si no aparece
 * (por ejemplo, porque el chat siguió en una sesión que ya estaba abierta).
 *
 * Quien usa nombre de usuario en WhatsApp puede no mostrar su teléfono: Meta lo identifica con un id propio
 * ("CO.1234…", from_user_id) y ChatApp abre el chat con ese id. Tres de los chats del anuncio de Psicología del
 * 04-12-2026 llegaron así; solo se pueden encontrar por la sesión.
 */
async function fichaDeLaSesion(l: LlegadaPorAnuncio, auth: Auth): Promise<{ tipo: 'lead' | 'deal' | 'otra'; id: number } | null> {
  const { fecha } = l;
  const ids = [l.telefono, l.usuario].filter(Boolean);
  const lista = await callCrm<any[]>(
    'crm.activity.list',
    {
      filter: {
        PROVIDER_ID: 'IMOPENLINES_SESSION',
        PROVIDER_TYPE_ID: LINEA_WHATSAPP,
        '>=CREATED': new Date(fecha - 10 * 60_000).toISOString(),
        '<CREATED': new Date(fecha + 3_600_000).toISOString(),
      },
      select: ['ID', 'OWNER_TYPE_ID', 'OWNER_ID', 'PROVIDER_PARAMS'],
      order: { ID: 'ASC' },
    },
    auth,
  );
  // USER_CODE: "<conector>|<línea>|<teléfono o id de usuario>|<usuario de Bitrix>"
  const a = (Array.isArray(lista) ? lista : []).find((x) => ids.includes(String(x?.PROVIDER_PARAMS?.USER_CODE ?? '').split('|')[2]));
  if (!a) return null;
  const tipo = String(a.OWNER_TYPE_ID) === '1' ? 'lead' : String(a.OWNER_TYPE_ID) === '2' ? 'deal' : 'otra';
  return { tipo, id: Number(a.OWNER_ID) || 0 };
}

/**
 * El prospecto y la negociación del chat. Con la sesión: su ficha, y si es un prospecto, la negociación que salió de
 * él. Una negociación de otro embudo (en el chat del 04-12-2026 19:12, una de «Triple Certificación») no se toca.
 * Sin la sesión: el prospecto que encuentra el formulario por el teléfono, y la negociación que salió de él o, si el
 * chat se sumó a una ficha que ya existía, la abierta más reciente del contacto.
 */
export async function fichasParaMarcar(l: LlegadaPorAnuncio, auth: Auth): Promise<{ lead: number; deal: number; ajena?: number }> {
  const sesion = await fichaDeLaSesion(l, auth);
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
