import type { Request, Response } from 'express';
import { marcarAnuncio, type LlegadaPorAnuncio } from '../crm/anuncioWhatsApp';
import { recibirFormulario, type Formulario } from '../crm/formularioWhatsApp';
import { log } from '../log';
import { once } from '../store/kv';

/**
 * POST /webhooks/whatsapp — mensajes del número de WhatsApp de Carver, directo de Meta. Solo interesan las
 * respuestas de formularios (interactive → nfm_reply) y el anuncio del que vino el chat (referral, 05-12-2026);
 * el resto de la conversación sigue por ChatApp.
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

export async function procesarWebhook(body: any, esperas?: number[]): Promise<void> {
  // En paralelo con los formularios: los dos esperan a que Bitrix cree las fichas.
  const anuncios = llegadasPorAnuncio(body).map(async (l) => {
    if (await once(`anuncio_wa:${l.id}`, 7 * 86400)) await marcarAnuncio(l, esperas);
  }).map((p) => p.catch((e) => log.error('anuncio de WhatsApp: error', { err: String(e) })));
  for (const f of formulariosDelWebhook(body)) {
    if (!(await once(`formulario_wa:${f.id}`, 7 * 86400))) continue; // Meta reintenta hasta 7 días
    await recibirFormulario(f, esperas);
  }
  await Promise.all(anuncios);
}
