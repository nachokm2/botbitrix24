import { callCrm, callCrmEnvelope } from '../bitrix/client';
import { config } from '../config';
import { log } from '../log';
import type { Auth } from '../store';
import { remitenteDelChat } from './listaBlanca';

/**
 * El brochure como ARCHIVO, no como enlace.
 *
 * Hasta ahora el bot mandaba una URL del visor de Bitrix. Funciona, pero no es lo mismo: la persona
 * tiene que salir de WhatsApp, abrir el navegador y a veces iniciar sesión. Muchos no lo hacen. El
 * PDF, en cambio, le llega al teléfono y se queda ahí.
 *
 * Los PDF ya están en el Drive de Bitrix, en la carpeta de Carver. Acá se los busca por nombre y se
 * obtiene su URL de descarga directa, que es lo que ChatApp necesita para entregarlos.
 *
 * El matching es deterministico y se niega ante la duda: mandar el brochure de otro programa es
 * peor que no mandar ninguno, porque la persona lee condiciones, duración y precios que no son los
 * suyos y decide con eso.
 */

type ArchivoDrive = { id: number; nombre: string };

const CACHE_MS = 30 * 60_000;
let cache: { at: number; archivos: ArchivoDrive[] } | null = null;

const normalizar = (s: string) =>
  (s ?? '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9 ]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

/**
 * Palabras que no distinguen un programa de otro y solo ensucian la comparación.
 *
 * Incluye el TIPO ("licenciatura", "maestria"...) a propósito: en el Drive los archivos se llaman
 * "L. Psicología" y "M. Psicología", abreviado, así que exigir la palabra completa no calzaría
 * nunca. El tipo igual se comprueba aparte, comparando esa inicial, que es lo que de verdad separa
 * la licenciatura de la maestría del mismo tema.
 */
const VACIAS = new Set([
  'de', 'del', 'la', 'el', 'en', 'y', 'carver', 'university', 'pdf',
  'licenciatura', 'maestria', 'magister', 'master', 'bachelor',
]);

function significativas(s: string): string[] {
  return normalizar(s)
    .split(' ')
    .filter((w) => w.length >= 4 && !VACIAS.has(w));
}

/**
 * De qué nivel es el archivo: licenciatura o maestría.
 *
 * Conviven dos convenciones de nombre en la misma carpeta. La de Carver abrevia —"L. Psicología",
 * "M. Psicología"— y la de Postgrados escribe el prefijo "BR-" con la palabra completa
 * —"BR-Maestría en Ingeniería"—. Hay que entender las dos: si una no se reconoce, sus archivos
 * quedan sin nivel y compiten con los del otro nivel que comparten tema, y entonces NINGUNO se
 * entrega. Pasó con el MBA, que dejó de funcionar al subir la licenciatura homónima.
 */
function tipoDelArchivo(nombre: string): 'licenciatura' | 'maestria' | null {
  const n = (nombre ?? '').trim().toLowerCase().replace(/^br-\s*/, '').normalize('NFD').replace(/[̀-ͯ]/g, '');
  if (n.startsWith('l.') || n.startsWith('licenciatura') || n.startsWith('bachelor')) return 'licenciatura';
  if (n.startsWith('m.') || n.startsWith('maestria') || n.startsWith('magister') || n.startsWith('master')) return 'maestria';
  return null;
}

function tipoDelPrograma(programa: string): 'licenciatura' | 'maestria' | null {
  const p = normalizar(programa);
  if (p.startsWith('licenciatura') || p.startsWith('bachelor')) return 'licenciatura';
  if (p.startsWith('maestria') || p.startsWith('master') || p.startsWith('magister')) return 'maestria';
  return null;
}

async function listarPdfs(auth: Auth): Promise<ArchivoDrive[]> {
  const ahora = Date.now();
  if (cache && ahora - cache.at < CACHE_MS) return cache.archivos;
  if (!config.driveFolderBrochuresCarver) return [];
  try {
    // Bitrix pagina de a 50. La carpeta de Carver ya tiene 66 elementos, asi que leer solo la
    // primera pagina dejaba invisibles los archivos subidos despues — que es exactamente lo que
    // paso con los once brochures del 16-10: estaban cargados y el bot no los veia.
    const archivos: ArchivoDrive[] = [];
    let start = 0;
    for (let pagina = 0; pagina < 20; pagina++) {
      const env: any = await callCrmEnvelope('disk.folder.getchildren', { id: config.driveFolderBrochuresCarver, start }, auth);
      const hijos = Array.isArray(env?.result) ? env.result : [];
      for (const h of hijos) {
        if (h?.TYPE !== 'folder' && /\.pdf$/i.test(String(h?.NAME ?? ''))) {
          archivos.push({ id: Number(h.ID), nombre: String(h.NAME) });
        }
      }
      if (env?.next === undefined || env?.next === null || !hijos.length) break;
      start = Number(env.next);
    }
    cache = { at: ahora, archivos };
    return archivos;
  } catch (e) {
    log.warn('brochureArchivo: no se pudo listar la carpeta del Drive', { err: String(e) });
    return [];
  }
}

export type ResultadoArchivo =
  | { ok: true; fileId: number; nombre: string; url: string }
  | { ok: false; motivo: 'sin_carpeta' | 'sin_archivo' | 'ambiguo' | 'sin_url' };

/**
 * El PDF que corresponde a un programa, con su URL de descarga.
 *
 * Entre varios candidatos se prefiere el de nombre más corto: los duplicados del Drive llevan
 * sufijos como "(1)", y el original es el que no los tiene.
 */
export async function archivoDelBrochure(programa: string, auth: Auth): Promise<ResultadoArchivo> {
  if (!config.driveFolderBrochuresCarver) return { ok: false, motivo: 'sin_carpeta' };
  const archivos = await listarPdfs(auth);
  if (!archivos.length) return { ok: false, motivo: 'sin_archivo' };

  const tipo = tipoDelPrograma(programa);
  const palabras = significativas(programa);
  if (!palabras.length) return { ok: false, motivo: 'sin_archivo' };

  const candidatos = archivos.filter((a) => {
    // El tipo tiene que coincidir: "M. Psicología" y "L. Psicología" comparten TODAS las palabras
    // significativas, y sin esta comprobación una licenciatura recibiría el brochure de la maestría.
    const t = tipoDelArchivo(a.nombre);
    if (tipo && t && t !== tipo) return false;
    const n = normalizar(a.nombre);
    return palabras.every((w) => n.includes(w));
  });
  if (!candidatos.length) return { ok: false, motivo: 'sin_archivo' };

  const elegido = candidatos.slice().sort((a, b) => a.nombre.length - b.nombre.length)[0];
  // Dos archivos distintos que no son el mismo con sufijo: no se elige por sorteo.
  // El "(1)" se quita ANTES de normalizar: normalizar borra los paréntesis y dejaría un "1" suelto
  // que haría ver dos copias del mismo archivo como archivos distintos.
  const base = (s: string) => normalizar(s.replace(/\(\d+\)/g, ' '));
  if (candidatos.some((c) => base(c.nombre) !== base(elegido.nombre))) return { ok: false, motivo: 'ambiguo' };

  try {
    const f: any = await callCrm('disk.file.get', { id: elegido.id }, auth);
    const url = String(f?.DOWNLOAD_URL ?? '');
    if (!/^https:\/\//.test(url)) return { ok: false, motivo: 'sin_url' };
    return { ok: true, fileId: elegido.id, nombre: elegido.nombre, url };
  } catch (e) {
    log.warn('brochureArchivo: no se pudo obtener la URL de descarga', { err: String(e), fileId: elegido.id });
    return { ok: false, motivo: 'sin_url' };
  }
}

/** Para las pruebas: el listado del Drive se cachea media hora. */
export function _limpiarCacheBrochureArchivo(): void {
  cache = null;
}

/** Un teléfono de WhatsApp bien formado, o null. */
function telefonoValido(bruto: unknown): string | null {
  const limpio = String(bruto ?? '').replace(/[\s()-]/g, '');
  return /^\+?[1-9]\d{7,14}$/.test(limpio) ? limpio : null;
}

/**
 * Teléfono de la persona desde su ficha: el contacto y, si no tiene, el prospecto.
 *
 * En los chats de los anuncios de clic a WhatsApp el chat llega enlazado al prospecto o a la negociación y el
 * contacto aparece recién al convertirlo, o no aparece: mirar solo el contacto dejó 322 de 338 brochures como
 * enlace entre el 07 y el 15-12-2026 («sin_telefono»).
 */
async function telefonoDeLaFicha(entities: { contact?: number; lead?: number }, auth: Auth): Promise<string | null> {
  for (const [metodo, id] of [
    ['crm.contact.get', entities?.contact],
    ['crm.lead.get', entities?.lead],
  ] as const) {
    if (!id) continue;
    try {
      const f: any = await callCrm(metodo, { id, select: ['PHONE'] }, auth);
      const tel = telefonoValido(Array.isArray(f?.PHONE) ? f.PHONE[0]?.VALUE : '');
      if (tel) return tel;
    } catch (e) {
      log.warn('brochureArchivo: no se pudo leer el teléfono de la ficha', { err: String(e), metodo, id });
    }
  }
  return null;
}

/**
 * A quién se le manda el archivo: a quien escribe en ESTE chat. Sale del identificador del chat de Open Lines
 * (el teléfono, o el id «CO.…» de quien usa nombre de usuario de WhatsApp y no muestra el número), que es
 * exactamente el chat de ChatApp donde está la conversación. La ficha del CRM puede traer otro número, o
 * ninguno, y el brochure tiene que llegar a la misma conversación.
 */
async function destinoDelArchivo(entities: { contact?: number; lead?: number }, auth: Auth, chatId?: string | number): Promise<string | null> {
  const remitente = await remitenteDelChat(chatId, auth);
  if (remitente) {
    if (/^\d{8,15}$/.test(remitente)) return '+' + remitente;
    if (/^CO\.\d+$/i.test(remitente)) return remitente;
  }
  return telefonoDeLaFicha(entities, auth);
}

export type EnvioBrochure =
  | { enviado: true; nombre: string }
  | { enviado: false; motivo: 'sin_telefono' | 'sin_archivo' | 'fallo_envio' | 'desactivado' };

/**
 * Manda el PDF del brochure al WhatsApp de la persona.
 *
 * Sale por ChatApp y no por Canales Abiertos porque `imbot.message.add` solo envía texto. Es el
 * mismo número por el que conversa el bot, así que para la persona es un archivo más en la misma
 * conversación. El destino es quien escribe en el chat (`chatId`); la ficha del CRM es solo el respaldo.
 *
 * Nunca lanza. Quien llama decide qué hacer si no se pudo: en Carver NO se pega el enlace de Bitrix (pedido del
 * usuario del 15-12-2026: el brochure tiene que llegar como archivo), se promete y se registra la solicitud.
 */
export async function enviarBrochurePorWhatsApp(
  programa: string,
  entities: { contact?: number; lead?: number },
  auth: Auth,
  chatId?: string | number,
): Promise<EnvioBrochure> {
  if (!config.driveFolderBrochuresCarver || !config.chatappLicenseId) return { enviado: false, motivo: 'desactivado' };
  const destino = await destinoDelArchivo(entities, auth, chatId);
  if (!destino) return { enviado: false, motivo: 'sin_telefono' };
  const archivo = await archivoDelBrochure(programa, auth);
  if (!archivo.ok) return { enviado: false, motivo: 'sin_archivo' };
  try {
    const { enviarArchivo } = await import('../whatsapp/chatapp');
    // Dos intentos: sin enlace de respaldo, un fallo pasajero de ChatApp dejaría a la persona sin brochure.
    let error = '';
    for (let intento = 1; intento <= 2; intento++) {
      const r = await enviarArchivo({
        phoneE164: destino,
        url: archivo.url,
        nombreArchivo: archivo.nombre,
        descripcion: `Brochure — ${programa}`,
      });
      if (r.ok) {
        log.info('brochure enviado como PDF por WhatsApp', { programa, archivo: archivo.nombre, intento });
        return { enviado: true, nombre: archivo.nombre };
      }
      error = r.error;
      if (intento === 1) await new Promise((ok) => setTimeout(ok, 1500));
    }
    log.warn('brochureArchivo: ChatApp rechazó el envío', { err: error, programa });
    return { enviado: false, motivo: 'fallo_envio' };
  } catch (e) {
    log.warn('brochureArchivo: falló el envío', { err: String(e), programa });
    return { enviado: false, motivo: 'fallo_envio' };
  }
}
