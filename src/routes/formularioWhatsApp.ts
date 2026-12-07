import type { Request, Response } from 'express';
import { anotarLlegadaPorAnuncio } from '../core/botPorAnuncio';
import { marcarAnuncio, type LlegadaPorAnuncio } from '../crm/anuncioWhatsApp';
import { recibirFormulario, type Formulario } from '../crm/formularioWhatsApp';
import {
  marcarOrigen,
  origenDelMensaje,
  SILENCIO_NUEVA_MS,
  VENTANA_APERTURA_MS,
  type MensajeEntrante,
  type Origen,
} from '../crm/origenWhatsApp';
import { log } from '../log';
import { getJson, once, setJson } from '../store/kv';

/**
 * POST /webhooks/whatsapp — mensajes del número de WhatsApp de Carver, directo de Meta. Solo interesan las
 * respuestas de formularios (interactive → nfm_reply), el anuncio del que vino el chat (referral, 05-12-2026) y
 * la página de la web o el programa que nombra el mensaje (06-12-2026); el resto de la conversación sigue por ChatApp.
 * El handshake y la firma son los de routes/meta.ts (META_VERIFY_TOKEN y META_APP_SECRET).
 */
export async function formularioWhatsAppWebhook(req: Request, res: Response) {
  res.sendStatus(200); // Meta reintenta si no se le responde rápido
  void procesarWebhook(req.body).catch((e) => log.error('formulario de WhatsApp: error', { err: String(e) }));
}

/** Las respuestas de formularios que trae un webhook. Pura. */
export function formulariosDelWebhook(body: any): Formulario[] {
  if (body?.object !== 'whatsapp_business_account') return [];
  const out: Formulario[] = [];
  for (const entry of body.entry ?? []) {
    for (const cambio of entry?.changes ?? []) {
      for (const m of cambio?.value?.messages ?? []) {
        const json = m?.interactive?.type === 'nfm_reply' ? m.interactive.nfm_reply?.response_json : null;
        if (!json) continue;
        const telefono = String(m.from ?? '').replace(/\D/g, '');
        // Quien usa nombre de usuario en WhatsApp puede llegar sin teléfono, solo con su id ("CO.1234…"): se le
        // busca por la sesión del chat (06-12-2026).
        const usuario = String(m.from_user_id ?? '').trim() || undefined;
        try {
          const respuestas = JSON.parse(json);
          if ((telefono || usuario) && respuestas && typeof respuestas === 'object') {
            // De qué anuncio o publicación vino, cuando Meta lo informa: "ad 1202…", "post 1222…".
            const anuncio = m.referral ? `${m.referral.source_type} ${m.referral.source_id}` : undefined;
            out.push({ id: String(m.id), telefono, usuario, respuestas, fecha: Number(m.timestamp) * 1000 || Date.now(), anuncio });
          } else log.warn('formulario de WhatsApp: respuesta sin teléfono ni id de usuario, o vacía', { id: m.id });
        } catch {
          log.warn('formulario de WhatsApp: respuestas ilegibles', { id: m.id });
        }
      }
    }
  }
  return out;
}

/** Los chats que se abrieron desde un anuncio: Meta pone el anuncio en el primer mensaje tras tocarlo. Pura. */
export function llegadasPorAnuncio(body: any): LlegadaPorAnuncio[] {
  if (body?.object !== 'whatsapp_business_account') return [];
  const out: LlegadaPorAnuncio[] = [];
  for (const entry of body.entry ?? []) {
    for (const cambio of entry?.changes ?? []) {
      for (const m of cambio?.value?.messages ?? []) {
        const r = m?.referral;
        // Una publicación promocionada ("post") no tiene campaña que anotar.
        if (r?.source_type !== 'ad' || !/^\d+$/.test(String(r.source_id ?? ''))) continue;
        const telefono = String(m.from ?? '').replace(/\D/g, '');
        // Quien usa nombre de usuario puede no mostrar el teléfono: llega solo su id ("CO.1234…").
        const usuario = String(m.from_user_id ?? '').trim() || undefined;
        if (!telefono && !usuario) continue;
        const titular = String(r.headline ?? '').trim() || undefined;
        out.push({ id: String(m.id), telefono, usuario, fecha: Number(m.timestamp) * 1000 || Date.now(), anuncio: String(r.source_id), titular });
      }
    }
  }
  return out;
}

/** Los mensajes de texto que dicen de qué página de la web o por qué programa escribe la persona (06-12-2026). Pura. */
export function mensajesConOrigen(body: any): Array<{ mensaje: MensajeEntrante; origen: Origen }> {
  if (body?.object !== 'whatsapp_business_account') return [];
  const out: Array<{ mensaje: MensajeEntrante; origen: Origen }> = [];
  for (const entry of body.entry ?? []) {
    for (const cambio of entry?.changes ?? []) {
      for (const m of cambio?.value?.messages ?? []) {
        const texto = m?.type === 'text' ? String(m.text?.body ?? '') : '';
        const origen = texto ? origenDelMensaje(texto) : null;
        if (!origen) continue;
        const telefono = String(m.from ?? '').replace(/\D/g, '');
        const usuario = String(m.from_user_id ?? '').trim() || undefined;
        if (!telefono && !usuario) continue;
        out.push({ mensaje: { id: String(m.id), telefono, usuario, fecha: Number(m.timestamp) * 1000 || Date.now(), texto }, origen });
      }
    }
  }
  return out;
}

/**
 * ¿El mensaje está al comienzo de la conversación? Guarda cuándo empezó la de cada persona: la abre el primer mensaje
 * tras un día de silencio. El programa que la persona escribe solo cuenta en la primera media hora: más adelante suele
 * hablar de lo que ya estudió o de otros programas que se le ofrecieron. El mensaje de un botón de la web siempre abre
 * la conversación, así que no pasa por aquí.
 */
async function alComienzo(remitente: string, fecha: number): Promise<boolean> {
  const clave = `wa:conversacion:${remitente}`;
  const previa = await getJson<{ inicio: number; ultimo: number }>(clave).catch(() => null);
  const inicio = !previa || fecha - previa.ultimo > SILENCIO_NUEVA_MS ? fecha : previa.inicio;
  await setJson(clave, { inicio, ultimo: Math.max(fecha, previa?.ultimo ?? 0) }, 2 * 86_400).catch(() => undefined);
  return fecha - inicio <= VENTANA_APERTURA_MS;
}

/** Todos los mensajes que escribió la persona, con quién y cuándo. Pura. */
function entrantes(body: any): Array<{ id: string; remitente: string; fecha: number }> {
  const out: Array<{ id: string; remitente: string; fecha: number }> = [];
  for (const entry of body?.entry ?? []) {
    for (const cambio of entry?.changes ?? []) {
      for (const m of cambio?.value?.messages ?? []) {
        const remitente = String(m?.from ?? '').replace(/\D/g, '') || String(m?.from_user_id ?? '').trim();
        if (remitente) out.push({ id: String(m.id), remitente, fecha: Number(m.timestamp) * 1000 || Date.now() });
      }
    }
  }
  return out;
}

export async function procesarWebhook(body: any, esperas?: number[]): Promise<void> {
  // Antes que nada: el primer mensaje del chat, que llega a Bitrix por ChatApp, espera este aviso para saber si el
  // bot lo atiende (core/botPorAnuncio.ts).
  for (const l of llegadasPorAnuncio(body)) await anotarLlegadaPorAnuncio(l);
  const comienzo = new Map<string, boolean>();
  if (body?.object === 'whatsapp_business_account') {
    for (const m of entrantes(body)) comienzo.set(m.id, await alComienzo(m.remitente, m.fecha));
  }
  // En paralelo con los formularios: todos esperan a que Bitrix cree las fichas.
  const enParalelo = [
    ...llegadasPorAnuncio(body).map(async (l) => {
      if (await once(`anuncio_wa:${l.id}`, 7 * 86400)) await marcarAnuncio(l, esperas);
    }),
    ...mensajesConOrigen(body)
      .filter(({ mensaje, origen }) => origen.pagina || comienzo.get(mensaje.id))
      .map(async ({ mensaje, origen }) => {
        if (await once(`origen_wa:${mensaje.id}`, 7 * 86400)) await marcarOrigen(mensaje, origen, esperas);
      }),
  ].map((p) => p.catch((e) => log.error('chat de WhatsApp: error al anotar anuncio u origen', { err: String(e) })));
  for (const f of formulariosDelWebhook(body)) {
    if (!(await once(`formulario_wa:${f.id}`, 7 * 86400))) continue; // Meta reintenta hasta 7 días
    await recibirFormulario(f, esperas);
  }
  await Promise.all(enParalelo);
}
