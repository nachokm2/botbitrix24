import { callCrm } from '../bitrix/client';
import type { BitrixDuplicateResult } from '../bitrix/types';
import { programasBase } from '../core/ajustesProgramas';
import { log } from '../log';
import { audit } from '../obs/audit';
import type { Auth } from '../store';
import { mergeMultifield } from './crmWrite';

/**
 * Formulario de WhatsApp de los anuncios de Carver → campos del CONTACTO en Bitrix.
 *
 * Pedido del usuario del 03-12-2026, por el anuncio «WA | Maestrías en Psicología, Salud Mental y
 * Neurodivergencia»: la persona llena un formulario dentro de WhatsApp y a Bitrix solo llegaba el chat.
 * ChatApp recibe las respuestas, pero las entrega como la imagen del anuncio con el texto vacío, así que
 * se leen directo de Meta (routes/formularioWhatsApp.ts).
 */

/** Campos del contacto: programa y género los indicó el usuario; «Edad» es el campo numérico del mismo grupo. */
export const UF_PROGRAMA_CONTACTO = 'UF_CRM_64C92DE4B1334';
export const UF_GENERO_CONTACTO = 'UF_CRM_CONTACT_1720650412576';
export const UF_EDAD_CONTACTO = 'UF_CRM_CONTACT_1720649861044';
/** Opciones de la lista «Genero» del contacto. */
const GENEROS = { femenino: '18397', masculino: '18395', sinEspecificar: '18399' };

/** El chat de WhatsApp de Carver en el contacto: "imol|<conector>|<línea>|<teléfono>|<usuario>". */
const CHAT_CARVER = 'imol|ank_chats_app24_ca_whats_app|31|';

export type DatosFormulario = { nombre?: string; correo?: string; programa?: string; genero?: string; edad?: number };

const sinTildes = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
const letras = (s: string) => sinTildes(s).replace(/[^a-z]/g, '');
/** Las letras sin las que llevan tilde: "Maestría" → "maestra". Meta arma a veces así los identificadores. */
const letrasSinAcentuadas = (s: string) => s.toLowerCase().replace(/[^a-z]/g, '');

/** La opción elegida, legible: "0_Maestría_en_Psicología" → "Maestría en Psicología". */
const opcion = (v: string) => v.replace(/^\d+_/, '').replace(/_/g, ' ').replace(/\s+/g, ' ').trim();

/** El programa con el nombre del catálogo, si la respuesta es uno. */
function programaDelCatalogo(valor: string): string | undefined {
  const v = letras(valor);
  if (!v) return undefined;
  return programasBase().find((p) => letras(p.nombre) === v || letrasSinAcentuadas(p.nombre) === v)?.nombre;
}

function generoDe(valor: string): string | undefined {
  const v = letras(valor);
  if (/^(femenino|mujer)$/.test(v)) return GENEROS.femenino;
  if (/^(masculino|hombre)$/.test(v)) return GENEROS.masculino;
  if (/^(prefiero|otro)/.test(v)) return GENEROS.sinEspecificar;
  return undefined;
}

/**
 * Los datos de las respuestas del formulario. Los nombres de los campos los genera Meta al crear el anuncio
 * ("screen_0_Programa_de_inters_2") y el del nombre viene sin etiqueta ("screen_0__0", definición leída de
 * Meta el 03-12-2026), así que cada respuesta se reconoce por su contenido y, si no alcanza, por su campo.
 * `sinReconocer` lleva solo etiquetas, para poder registrarlas sin datos personales.
 */
export function leerFormulario(respuestas: Record<string, unknown>): { datos: DatosFormulario; sinReconocer: string[] } {
  const datos: DatosFormulario = {};
  const resto: Array<[string, string]> = [];
  for (const [clave, crudo] of Object.entries(respuestas)) {
    if (clave === 'flow_token') continue;
    const valor = String((Array.isArray(crudo) ? crudo[0] : crudo) ?? '').trim();
    if (!valor) continue;
    const texto = opcion(valor);
    const etiqueta = letras(clave);
    const programa = programaDelCatalogo(texto);
    const genero = generoDe(texto);
    if (/^[^\s@]+@[^\s@]+\.[a-z]{2,}$/i.test(valor)) datos.correo = valor.toLowerCase();
    else if (/nombre|fullname/.test(etiqueta) || /^screen_\d+__\d+$/.test(clave)) datos.nombre = valor.replace(/\s+/g, ' ');
    else if (programa) datos.programa = programa;
    else if (genero) datos.genero = genero;
    else if (/edad/.test(etiqueta) && /^[1-9]\d$/.test(valor)) datos.edad = Number(valor);
    else if (/programa|carrera|maestr/.test(etiqueta)) datos.programa = texto;
    else resto.push([clave, valor]);
  }
  return { datos, sinReconocer: resto.map(([clave]) => clave) };
}

/** "Ana María Pérez Soto" → nombre "Ana María", apellido "Pérez Soto". Con tres palabras, un solo nombre. */
export function separarNombre(completo: string): { nombre: string; apellido: string } {
  const p = completo.split(' ').filter(Boolean);
  const n = p.length >= 4 ? 2 : 1;
  return { nombre: p.slice(0, n).join(' '), apellido: p.slice(n).join(' ') };
}

/**
 * El contacto del chat. Un mismo teléfono puede estar en varios (en la prueba del 03-12-2026, en once): se
 * toma el de la ficha que tiene el chat de WhatsApp de Carver y la actividad más reciente, que es la de este
 * mensaje. Esa ficha puede ser un lead con su contacto aparte, y el contacto no tener el chat (caso del
 * 04-12-2026: el primer formulario real no se guardó por buscar solo en contactos).
 */
export async function contactoDelChat(telefono: string, auth: Auth): Promise<number> {
  const r = await callCrm<BitrixDuplicateResult>('crm.duplicate.findbycomm', { type: 'PHONE', values: [`+${telefono}`] }, auth);
  const conChat = async (metodo: string, ids: unknown, campoContacto: string) => {
    if (!Array.isArray(ids) || !ids.length) return [];
    const lista = await callCrm<any[]>(metodo, { filter: { '@ID': ids }, select: ['ID', 'IM', 'LAST_ACTIVITY_TIME', campoContacto] }, auth);
    return (Array.isArray(lista) ? lista : [])
      .filter((x) => (x.IM ?? []).some((im: any) => String(im?.VALUE ?? '').startsWith(`${CHAT_CARVER}${telefono}|`)))
      .map((x) => ({ contacto: Number(x[campoContacto]) || 0, actividad: Date.parse(x.LAST_ACTIVITY_TIME) || 0 }))
      .filter((x) => x.contacto);
  };
  const fichas = [...(await conChat('crm.contact.list', r?.CONTACT, 'ID')), ...(await conChat('crm.lead.list', r?.LEAD, 'CONTACT_ID'))];
  return fichas.sort((a, b) => b.actividad - a.actividad)[0]?.contacto ?? 0;
}

const pausa = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Bitrix recibe el chat por ChatApp y tarda en crear o enlazar el contacto: se le da tiempo. */
const ESPERAS_MS = [10_000, 60_000, 300_000];

/** Escribe las respuestas en el contacto del chat. Nunca lanza: lo que falle queda en la auditoría. */
export async function guardarFormulario(
  telefono: string,
  respuestas: Record<string, unknown>,
  auth: Auth,
  esperas: number[] = ESPERAS_MS,
): Promise<'actualizado' | 'ignorado' | 'sin_contacto' | 'error'> {
  const { datos, sinReconocer } = leerFormulario(respuestas);
  if (sinReconocer.length) log.warn('formulario de WhatsApp: campos sin mapear', { campos: sinReconocer });
  // Sin programa ni correo no es un formulario de admisión («WA - MBA» no pregunta el programa, pero sí el correo).
  if (!datos.programa && !datos.correo) {
    void audit({ type: 'formulario_wa_ignorado', detail: { campos: Object.keys(respuestas) } });
    return 'ignorado';
  }
  let error = '';
  for (const ms of esperas) {
    await pausa(ms);
    try {
      const id = await contactoDelChat(telefono, auth);
      if (!id) continue;
      const fields: Record<string, unknown> = {};
      if (datos.programa) fields[UF_PROGRAMA_CONTACTO] = datos.programa;
      if (datos.genero) fields[UF_GENERO_CONTACTO] = datos.genero;
      if (datos.edad) fields[UF_EDAD_CONTACTO] = datos.edad;
      if (datos.nombre) {
        const { nombre, apellido } = separarNombre(datos.nombre);
        fields.NAME = nombre;
        if (apellido) fields.LAST_NAME = apellido;
      }
      if (datos.correo) {
        const actual = await callCrm<any>('crm.contact.get', { id }, auth);
        fields.EMAIL = mergeMultifield(actual?.EMAIL, datos.correo, 'WORK');
      }
      await callCrm('crm.contact.update', { id, fields }, auth);
      void audit({ type: 'formulario_wa_guardado', crmEntity: `contact#${id}`, detail: { campos: Object.keys(fields), programa: datos.programa } });
      return 'actualizado';
    } catch (e) {
      error = String(e);
      log.warn('formulario de WhatsApp: no se pudo guardar; se reintenta', { err: error });
    }
  }
  void audit({ type: 'formulario_wa_sin_guardar', detail: { motivo: error || 'sin_contacto', programa: datos.programa } });
  return error ? 'error' : 'sin_contacto';
}
