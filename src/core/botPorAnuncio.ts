import { config } from '../config';
import { responsableDeRetencion } from '../crm/asesorPrevisto';
import { datosDelAnuncio } from '../crm/anuncioWhatsApp';
import { log } from '../log';
import { audit } from '../obs/audit';
import type { Auth } from '../store';
import { getJson, setJson } from '../store/kv';
import { normalizarRemitente, remitenteDelChat } from './listaBlanca';

/**
 * El bot solo en los chats que abren ciertos anuncios de clic a WhatsApp (ANUNCIOS_CON_BOT). Pedido del usuario del
 * 07-12-2026: con el bot de Carver apagado desde el 01-12, los chats de los anuncios esperaban una respuesta 36 h en
 * la mediana, y un chat de anuncio se enfría en minutos. El resto de la línea sigue con los asesores.
 *
 * Bitrix no dice de qué anuncio vino un chat; Meta sí, en el primer mensaje tras tocar el anuncio («referral»), y ese
 * aviso le llega a botcarver directo (routes/formularioWhatsApp.ts), mientras el mensaje da la vuelta por ChatApp y
 * Bitrix. Por eso se anota quién llegó por qué anuncio y el primer mensaje de cada sesión lo espera un rato.
 *
 * La decisión se toma una vez por sesión de Open Lines y no cambia: si el aviso llegara tarde, el chat ya se le
 * entregó a una persona y el bot no se mete.
 */

type Llegada = { anuncio: string; fecha: number };
const LLEGADA_KEY = (remitente: string) => `wa:llegada-anuncio:${remitente}`;
const DECISION_KEY = (dialogId: string, sesion: string | null) => `bot:por-anuncio:${dialogId}:${sesion ?? '-'}`;
const LLEGADA_SESION_KEY = (dialogId: string, sesion: string | null) => `bot:llegada-sesion:${dialogId}:${sesion ?? '-'}`;
/** La conversación que abre un anuncio de clic a WhatsApp es gratis 72 h: la de ese anuncio se atiende ese tiempo. */
const VIGENCIA_SEG = 72 * 3600;
const PASO_MS = 1000;

/** Anota que esta persona acaba de escribir desde un anuncio. Por teléfono y por id de usuario: Bitrix usa uno u otro. */
export async function anotarLlegadaPorAnuncio(l: { telefono: string; usuario?: string; anuncio: string; fecha: number }): Promise<void> {
  const ids = [...new Set([l.telefono, l.usuario].map(normalizarRemitente).filter(Boolean))];
  for (const id of ids) await setJson(LLEGADA_KEY(id), { anuncio: l.anuncio, fecha: l.fecha } satisfies Llegada, VIGENCIA_SEG).catch(() => undefined);
}

async function anuncioDe(dialogId: string, chatId: unknown, auth: Auth): Promise<Llegada | null | 'sin_remitente'> {
  const remitente = await remitenteDelChat(chatId as string, auth);
  if (!remitente) return 'sin_remitente';
  const leer = () => getJson<Llegada>(LLEGADA_KEY(remitente)).catch(() => null);
  let llegada = await leer();
  const hasta = Date.now() + config.anunciosConBotEsperaS * 1000;
  while (!llegada && Date.now() < hasta) {
    await new Promise((ok) => setTimeout(ok, Math.min(PASO_MS, Math.max(hasta - Date.now(), 1))));
    llegada = await leer();
  }
  if (!llegada) log.info('bot por anuncio: el chat no vino de un anuncio', { dialogId });
  return llegada;
}

/**
 * ¿Está encendida la retención de los chats de clic a WhatsApp (core/retencionCtwa.ts)? Pide el responsable de espera
 * (CTWA_RESPONSABLE_RETENIDA o, sin ella, el punto de entrada): a su nombre queda la negociación mientras el bot la retiene.
 */
export function retencionCtwaActiva(): boolean {
  return config.ctwaInteracciones > 0 && responsableDeRetencion() > 0 && !config.derivacionApagada;
}

/**
 * El anuncio del que vino la sesión, o null si no vino de uno. La espera del aviso de Meta (hasta ANUNCIOS_CON_BOT_ESPERA_S)
 * se paga una sola vez por sesión: el resultado queda guardado para quien lo pregunte después (la decisión del bot por
 * anuncio y la retención de clic a WhatsApp). Sin saber quién escribe no se guarda: el mensaje siguiente vuelve a intentar.
 */
export async function llegadaDeLaSesion(p: { dialogId: string; sesion: string | null; chatId: unknown; auth: Auth }): Promise<Llegada | null | 'sin_remitente'> {
  const clave = LLEGADA_SESION_KEY(p.dialogId, p.sesion);
  const previa = await getJson<{ llegada: Llegada | null }>(clave).catch(() => null);
  if (previa) return previa.llegada;
  const llegada = await anuncioDe(p.dialogId, p.chatId, p.auth);
  if (llegada !== 'sin_remitente') await setJson(clave, { llegada }, 3 * 86_400).catch(() => undefined);
  return llegada;
}

/**
 * ANUNCIOS_CON_BOT=todos: el bot atiende los chats de cualquier anuncio de clic a WhatsApp, también los de campañas que
 * se creen después, sin tocar la variable. Pedido del usuario del 22-12-2026. Solo esos anuncios mandan el aviso de Meta
 * («referral»): el chat que no vino de un anuncio sigue yendo a una persona.
 */
const COMODINES = new Set(['todos', 'todas', '*']);
export function todosLosAnunciosConBot(): boolean {
  return config.anunciosConBot.some((id) => COMODINES.has(id.toLowerCase()));
}

/**
 * ¿El bot atiende este chat por el anuncio del que vino? Solo se consulta en una línea donde el bot no atiende.
 * Sin ANUNCIOS_CON_BOT, nunca: la retención de clic a WhatsApp (core/retencionCtwa.ts) decide aparte, con la misma llegada.
 */
export async function atiendePorAnuncio(p: { dialogId: string; sesion: string | null; chatId: unknown; auth: Auth }): Promise<boolean> {
  // Con la retención de clic a WhatsApp encendida, hay que mirar de qué anuncio vino cada chat aunque ANUNCIOS_CON_BOT esté vacía.
  if (!config.anunciosConBot.length && !retencionCtwaActiva()) return false;
  const clave = DECISION_KEY(p.dialogId, p.sesion);
  const previa = await getJson<{ si: boolean }>(clave).catch(() => null);
  if (previa) return previa.si;

  const llegada = await llegadaDeLaSesion(p);
  // Sin saber quién escribe no se decide: el mensaje siguiente vuelve a intentar.
  if (llegada === 'sin_remitente') return false;
  let si = false;
  let conjunto: string | undefined;
  let campana: string | undefined;
  if (llegada && config.anunciosConBot.length) {
    si = config.anunciosConBot.includes(llegada.anuncio);
    if (!si) {
      ({ conjunto, campana } = await datosDelAnuncio(llegada.anuncio));
      si = todosLosAnunciosConBot() || [conjunto, campana].some((id) => !!id && config.anunciosConBot.includes(id));
    }
    void audit({ type: si ? 'bot_por_anuncio' : 'bot_por_anuncio_otro', dialogId: p.dialogId, detail: { anuncio: llegada.anuncio, conjunto: conjunto ?? null, campana: campana ?? null, sesion: p.sesion } });
  }
  await setJson(clave, { si }, 3 * 86_400).catch(() => undefined);
  return si;
}

/**
 * Lo que ya se decidió para esta sesión, sin consultar nada más. El barrido de chats tomados
 * (ai/retomarChat.ts) lo usa para saber si el chat es de los que atiende el bot aunque su línea esté
 * apagada. Sin ANUNCIOS_CON_BOT, nunca.
 */
export async function atendidoPorAnuncio(dialogId: string, sesion: string | null): Promise<boolean> {
  if (!config.anunciosConBot.length) return false;
  const previa = await getJson<{ si: boolean }>(DECISION_KEY(dialogId, sesion)).catch(() => null);
  return previa?.si === true;
}
