import { callCrmEnvelope } from '../bitrix/client';
import type { Auth } from '../store';

/** La línea abierta del WhatsApp de Carver (ChatApp). */
const LINEA_WHATSAPP = '31';

export type FichaDeSesion = { tipo: 'lead' | 'deal' | 'otra'; id: number };

/**
 * La ficha a la que Bitrix ató la sesión de un chat de WhatsApp de Carver: la actividad de líneas abiertas de la
 * línea 31, cuyo USER_CODE es "<conector>|<línea>|<teléfono o id de usuario>|<usuario de Bitrix>". Se busca la
 * sesión más reciente creada entre `desde` y `hasta`, recorriendo hasta `paginas` páginas de 50.
 *
 * Es la fuente más segura (05/06-12-2026):
 *   - Un mismo teléfono puede estar en muchos contactos, y la ficha que se encuentra por el teléfono puede no ser
 *     la del chat (chat del 03-12-2026 16:43: once contactos).
 *   - Quien usa nombre de usuario en WhatsApp puede no mostrar su teléfono: Meta lo identifica con un id propio
 *     ("CO.1234…", from_user_id) y ChatApp abre el chat con ese id, así que no hay teléfono con qué buscarlo.
 *
 * `ids`: el teléfono (solo dígitos) y el id de usuario, los que haya. null si no aparece la sesión.
 */
export async function fichaDeLaSesion(ids: Array<string | undefined>, desde: number, hasta: number, auth: Auth, paginas = 1): Promise<FichaDeSesion | null> {
  const buscados = ids.filter((x): x is string => Boolean(x));
  if (!buscados.length) return null;
  let start = 0;
  for (let p = 0; p < paginas; p++) {
    const r = await callCrmEnvelope<any[]>(
      'crm.activity.list',
      {
        filter: {
          PROVIDER_ID: 'IMOPENLINES_SESSION',
          PROVIDER_TYPE_ID: LINEA_WHATSAPP,
          '>=CREATED': new Date(desde).toISOString(),
          '<CREATED': new Date(hasta).toISOString(),
        },
        select: ['ID', 'OWNER_TYPE_ID', 'OWNER_ID', 'PROVIDER_PARAMS'],
        order: { ID: 'DESC' },
        start,
      },
      auth,
    );
    const lista = Array.isArray(r?.result) ? r.result : [];
    const a = lista.find((x) => buscados.includes(String(x?.PROVIDER_PARAMS?.USER_CODE ?? '').split('|')[2]));
    if (a) {
      const tipo = String(a.OWNER_TYPE_ID) === '1' ? 'lead' : String(a.OWNER_TYPE_ID) === '2' ? 'deal' : 'otra';
      return { tipo, id: Number(a.OWNER_ID) || 0 };
    }
    if (!r?.next) break;
    start = r.next;
  }
  return null;
}
