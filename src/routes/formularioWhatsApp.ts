import type { Request, Response } from 'express';
import { guardarFormulario } from '../crm/formularioWhatsApp';
import { log } from '../log';
import { EMPTY_AUTH, getState } from '../store';
import { once } from '../store/kv';

/**
 * POST /webhooks/whatsapp — mensajes del número de WhatsApp de Carver, directo de Meta. Solo interesan las
 * respuestas de formularios (interactive → nfm_reply); el resto de la conversación sigue por ChatApp.
 * El handshake y la firma son los de routes/meta.ts (META_VERIFY_TOKEN y META_APP_SECRET).
 */
export async function formularioWhatsAppWebhook(req: Request, res: Response) {
  res.sendStatus(200); // Meta reintenta si no se le responde rápido
  void procesarWebhook(req.body).catch((e) => log.error('formulario de WhatsApp: error', { err: String(e) }));
}

/** Las respuestas de formularios que trae un webhook. Pura. */
export function formulariosDelWebhook(body: any): Array<{ id: string; telefono: string; respuestas: Record<string, unknown> }> {
  if (body?.object !== 'whatsapp_business_account') return [];
  const out: Array<{ id: string; telefono: string; respuestas: Record<string, unknown> }> = [];
  for (const entry of body.entry ?? []) {
    for (const cambio of entry?.changes ?? []) {
      for (const m of cambio?.value?.messages ?? []) {
        const json = m?.interactive?.type === 'nfm_reply' ? m.interactive.nfm_reply?.response_json : null;
        if (!json) continue;
        const telefono = String(m.from ?? '').replace(/\D/g, '');
        try {
          const respuestas = JSON.parse(json);
          if (telefono && respuestas && typeof respuestas === 'object') out.push({ id: String(m.id), telefono, respuestas });
          // Quien usa nombre de usuario en WhatsApp puede llegar sin teléfono: no hay con qué buscarlo.
          else log.warn('formulario de WhatsApp: respuesta sin teléfono o vacía', { id: m.id });
        } catch {
          log.warn('formulario de WhatsApp: respuestas ilegibles', { id: m.id });
        }
      }
    }
  }
  return out;
}

export async function procesarWebhook(body: any, esperas?: number[]): Promise<void> {
  for (const f of formulariosDelWebhook(body)) {
    if (!(await once(`formulario_wa:${f.id}`, 7 * 86400))) continue; // Meta reintenta hasta 7 días
    const auth = (await getState()).auth ?? EMPTY_AUTH;
    await guardarFormulario(f.telefono, f.respuestas, auth, esperas);
  }
}
