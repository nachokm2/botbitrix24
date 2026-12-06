import { callBitrix, callCrm } from '../bitrix/client';
import type { BitrixDuplicateResult } from '../bitrix/types';
import { programasBase } from '../core/ajustesProgramas';
import { log } from '../log';
import { audit } from '../obs/audit';
import { EMPTY_AUTH, getState, type Auth } from '../store';
import { getJson, getJsonOrThrow, once, setJson } from '../store/kv';
import { mergeMultifield } from './crmWrite';
import { fichaDeLaSesion } from './sesionWhatsApp';

/**
 * Formularios de WhatsApp de los anuncios de Carver → campos del CONTACTO y del PROSPECTO en Bitrix.
 *
 * Pedido del usuario del 03-12-2026, por el anuncio «WA | Maestrías en Psicología, Salud Mental y
 * Neurodivergencia»: la persona llena un formulario dentro de WhatsApp y a Bitrix solo llegaba el chat.
 * ChatApp recibe las respuestas, pero las entrega como la imagen del anuncio con el texto vacío, así que
 * se leen directo de Meta (routes/formularioWhatsApp.ts).
 *
 * Solo se escriben los formularios CONECTADOS a mano acá (pedido del 04-12-2026: que un anuncio nuevo con
 * otras preguntas no llene mal las fichas). Los demás quedan en espera y se avisa; al conectarlos y
 * desplegar, lo que estaba en espera pasa a Bitrix. Excepción: los que llegan sin identificador ni anuncio y
 * preguntan el programa (ver SIN_IDENTIFICADOR_CON_PROGRAMA, 05-12-2026).
 */

type Dato = 'nombre' | 'correo' | 'programa' | 'genero' | 'edad';
type Genero = 'femenino' | 'masculino' | 'sinEspecificar';
export type DatosFormulario = { nombre?: string; correo?: string; programa?: string; genero?: Genero; edad?: number };
/** `telefono`: solo dígitos, vacío si la persona no lo muestra. `usuario`: su id de WhatsApp para la empresa ("CO.1234…"). */
export type Formulario = { id: string; telefono: string; usuario?: string; respuestas: Record<string, unknown>; fecha: number; anuncio?: string };

/** `programa`: el que se guarda cuando el formulario es de un solo programa y no lo pregunta. */
type Conectado = { nombre: string; programa?: string };
const MBA: Conectado = { nombre: 'WA - MBA', programa: 'Maestría en Administración de Empresas MBA' };

/**
 * Formularios conectados, por su identificador en Meta ("flow_id" de las respuestas) o, como no siempre viene
 * (prueba del 04-12-2026), por su anuncio. Al editar un formulario, Meta crea otro con un identificador nuevo:
 * hay que conectarlo también. Sus preguntas tienen que estar en PREGUNTAS; si alguna falta, queda sin conectar.
 */
export const FORMULARIOS_CONECTADOS: Record<string, Conectado> = {
  '1771282484360851': { nombre: 'WA | Maestrías en Psicología, Salud Mental y Neurodivergencia' },
  '2087216688602895': MBA,
  'ad 120256720438440285': MBA,
};
const SIN_IDENTIFICADOR = 'sin identificador';
const identificador = (f: Pick<Formulario, 'respuestas' | 'anuncio'>) => String(f.respuestas.flow_id || f.anuncio || SIN_IDENTIFICADOR);
/**
 * Cuando Meta no manda ni el identificador ni el anuncio, no hay con qué conectarlo a mano y quedaría en espera
 * para siempre: así quedaron los dos formularios reales del anuncio de Psicología del 04 y 05-12-2026. Pasa a
 * Bitrix igual si se reconocen todas sus preguntas y el formulario mismo pregunta el programa: no hay nada que
 * suponer. Sin el programa (como «WA - MBA») sigue esperando, porque habría que adivinarlo por el anuncio.
 */
const SIN_IDENTIFICADOR_CON_PROGRAMA: Conectado = { nombre: 'sin identificador, con programa preguntado' };

/** Qué dato es cada pregunta. Meta suele quitar las letras con tilde del identificador ("Gnero"). */
const PREGUNTAS: Record<string, Dato> = {
  programadeinteres: 'programa',
  programadeinters: 'programa',
  genero: 'genero',
  gnero: 'genero',
  edad: 'edad',
};

/** Dónde va cada dato. Los del contacto los indicó el usuario, salvo «Edad»; el prospecto no tiene edad, solo rango. */
const CAMPOS = {
  contact: {
    programa: 'UF_CRM_64C92DE4B1334',
    genero: 'UF_CRM_CONTACT_1720650412576',
    generos: { femenino: '18397', masculino: '18395', sinEspecificar: '18399' },
    edad: 'UF_CRM_CONTACT_1720649861044',
    valorEdad: (n: number): number | string => n,
  },
  lead: {
    programa: 'UF_CRM_LEAD_1685750463854',
    genero: 'UF_CRM_1785272833',
    generos: { femenino: '38265', masculino: '38267', sinEspecificar: '38269' },
    edad: 'UF_CRM_LEAD_1744147612426',
    valorEdad: (n: number): number | string => (n <= 25 ? '26583' : n <= 35 ? '26585' : n <= 45 ? '26587' : '26589'),
  },
};

/** El chat de WhatsApp de Carver en la ficha: "imol|<conector>|<línea>|<teléfono>|<usuario>". */
const CHAT_CARVER = 'imol|ank_chats_app24_ca_whats_app|31|';
/** A quién se avisa de un formulario sin conectar: el usuario que los conecta. */
const AVISAR_A = 4173;
const DIA_MS = 86_400_000;

const sinTildes = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
const letras = (s: string) => sinTildes(s).replace(/[^a-z]/g, '');
/** Las letras sin las que llevan tilde: "Maestría" → "maestra". Meta arma a veces así los identificadores. */
const letrasSinAcentuadas = (s: string) => s.toLowerCase().replace(/[^a-z]/g, '');

/** "screen_0_Programa_de_inters_2" → "Programa de inters". El nombre y el correo vienen sin etiqueta: "screen_0__0" → "". */
const pregunta = (clave: string) => clave.replace(/^screen_\d+_/, '').replace(/_?\d+$/, '').replace(/_/g, ' ').trim();

function datoDe(clave: string, valor: string): Dato | undefined {
  const p = pregunta(clave);
  if (p) return PREGUNTAS[letras(p)];
  if (/^[^\s@]+@[^\s@]+\.[a-z]{2,}$/i.test(valor)) return 'correo';
  return /\d/.test(valor) ? undefined : 'nombre'; // con números sería un teléfono u otra cosa, no el nombre
}

function generoDe(valor: string): Genero | undefined {
  const v = letras(valor);
  if (/^(femenino|mujer)$/.test(v)) return 'femenino';
  if (/^(masculino|hombre)$/.test(v)) return 'masculino';
  return /^(prefiero|otro)/.test(v) ? 'sinEspecificar' : undefined;
}

/** El programa con el nombre del catálogo, o la respuesta tal cual si no está en él. */
function programaDe(valor: string): string {
  const v = letras(valor);
  return programasBase().find((p) => letras(p.nombre) === v || letrasSinAcentuadas(p.nombre) === v)?.nombre ?? valor;
}

/**
 * Los datos de las respuestas y el nombre del formulario, si está conectado. `preguntas` lleva solo etiquetas,
 * para poder registrarlas sin datos personales.
 */
export function leerFormulario(f: Pick<Formulario, 'respuestas' | 'anuncio'>): { datos: DatosFormulario; conectado?: string; preguntas: string[] } {
  const datos: DatosFormulario = {};
  let todas = true;
  const preguntas: string[] = [];
  for (const [clave, crudo] of Object.entries(f.respuestas)) {
    if (clave === 'flow_token' || clave === 'flow_id') continue;
    const valor = String((Array.isArray(crudo) ? crudo[0] : crudo) ?? '').replace(/\s+/g, ' ').trim();
    const dato = datoDe(clave, valor);
    if (!dato) todas = false;
    preguntas.push(pregunta(clave) || dato || 'sin etiqueta');
    // La opción elegida, legible: "0_Maestría_en_Psicología" → "Maestría en Psicología".
    const opcion = valor.replace(/^\d+_/, '').replace(/_/g, ' ').trim();
    if (!valor) continue;
    if (dato === 'nombre') datos.nombre = valor;
    else if (dato === 'correo') datos.correo = valor.toLowerCase();
    else if (dato === 'programa') datos.programa = programaDe(opcion);
    else if (dato === 'genero') datos.genero = generoDe(opcion);
    else if (dato === 'edad') datos.edad = Number(/^[1-9]\d(?!\d)/.exec(valor)?.[0]) || undefined;
  }
  const id = identificador(f);
  const formulario = !todas
    ? undefined
    : (FORMULARIOS_CONECTADOS[id] ?? (id === SIN_IDENTIFICADOR && datos.programa ? SIN_IDENTIFICADOR_CON_PROGRAMA : undefined));
  if (formulario?.programa) datos.programa ??= formulario.programa;
  return { datos, conectado: formulario?.nombre, preguntas };
}

/** "Ana María Pérez Soto" → nombre "Ana María", apellido "Pérez Soto". Con tres palabras, un solo nombre. */
export function separarNombre(completo: string): { nombre: string; apellido: string } {
  const p = completo.split(' ').filter(Boolean);
  const n = p.length >= 4 ? 2 : 1;
  return { nombre: p.slice(0, n).join(' '), apellido: p.slice(n).join(' ') };
}

/**
 * El contacto y el prospecto del chat. Un mismo teléfono puede estar en varios contactos (en la prueba del
 * 03-12-2026, en once): se toma el de la ficha que tiene el chat de WhatsApp de Carver y la actividad más
 * reciente, que es la de este mensaje. Esa ficha puede ser un prospecto con su contacto aparte, y el contacto
 * no tener el chat (caso del 04-12-2026: el primer formulario real no se guardó por buscar solo en contactos).
 * El prospecto solo cuenta si está abierto o se creó con este mismo mensaje (a los nuevos, Bitrix los convierte
 * en el acto): a uno cerrado hace meses no se le cambia el programa por el que llegó.
 */
export async function fichasDelChat(telefono: string, fecha: number, auth: Auth): Promise<{ contacto: number; lead: number }> {
  const r = await callCrm<BitrixDuplicateResult>('crm.duplicate.findbycomm', { type: 'PHONE', values: [`+${telefono}`] }, auth);
  const conChat = async (metodo: string, ids: unknown, campos: string[]) => {
    if (!Array.isArray(ids) || !ids.length) return [];
    const lista = await callCrm<any[]>(metodo, { filter: { '@ID': ids }, select: ['ID', 'IM', 'LAST_ACTIVITY_TIME', ...campos] }, auth);
    return (Array.isArray(lista) ? lista : []).filter((x) =>
      (x.IM ?? []).some((im: any) => String(im?.VALUE ?? '').startsWith(`${CHAT_CARVER}${telefono}|`)),
    );
  };
  const reciente = (a: any, b: any) => (Date.parse(b.LAST_ACTIVITY_TIME) || 0) - (Date.parse(a.LAST_ACTIVITY_TIME) || 0);
  const contactos = await conChat('crm.contact.list', r?.CONTACT, []);
  const leads = (await conChat('crm.lead.list', r?.LEAD, ['CONTACT_ID', 'STATUS_SEMANTIC_ID', 'DATE_CREATE'])).sort(reciente);
  const ficha = [...contactos.map((x) => ({ ...x, CONTACT_ID: x.ID })), ...leads].sort(reciente).find((x) => Number(x.CONTACT_ID));
  const contacto = Number(ficha?.CONTACT_ID) || 0;
  const lead = leads.find(
    (x) => (Number(x.CONTACT_ID) || 0) === contacto && (x.STATUS_SEMANTIC_ID === 'P' || Date.parse(x.DATE_CREATE) > fecha - DIA_MS),
  );
  return { contacto, lead: Number(lead?.ID) || 0 };
}

/**
 * El contacto y el prospecto del chat de quien no muestra su teléfono (usa nombre de usuario en WhatsApp): Meta
 * manda solo su id ("CO.1234…") y ChatApp abre el chat con ese id, así que no hay teléfono con qué buscarlo. Se
 * toma la ficha de la sesión más reciente de ese id en los tres días anteriores al formulario (seis chats de
 * los anuncios del 04 al 06-12-2026 llegaron así). Para el prospecto rige lo mismo que en fichasDelChat.
 */
async function fichasDelUsuario(f: Formulario, auth: Auth): Promise<{ contacto: number; lead: number }> {
  const sesion = await fichaDeLaSesion([f.usuario], f.fecha - 3 * DIA_MS, f.fecha + 10 * 60_000, auth, 5);
  if (!sesion || sesion.tipo === 'otra' || !sesion.id) return { contacto: 0, lead: 0 };
  const lista = await callCrm<any[]>(
    `crm.${sesion.tipo}.list`,
    { filter: { ID: sesion.id }, select: ['ID', 'CONTACT_ID', ...(sesion.tipo === 'lead' ? ['STATUS_SEMANTIC_ID', 'DATE_CREATE'] : [])] },
    auth,
  );
  const ficha = Array.isArray(lista) ? lista[0] : undefined;
  if (!ficha) return { contacto: 0, lead: 0 };
  const vigente = sesion.tipo === 'lead' && (ficha.STATUS_SEMANTIC_ID === 'P' || Date.parse(ficha.DATE_CREATE) > f.fecha - DIA_MS);
  return { contacto: Number(ficha.CONTACT_ID) || 0, lead: vigente ? sesion.id : 0 };
}

async function escribir(tipo: 'contact' | 'lead', id: number, datos: DatosFormulario, auth: Auth): Promise<void> {
  const c = CAMPOS[tipo];
  const fields: Record<string, unknown> = {};
  if (datos.programa) fields[c.programa] = datos.programa;
  if (datos.genero) fields[c.genero] = c.generos[datos.genero];
  if (datos.edad) fields[c.edad] = c.valorEdad(datos.edad);
  if (datos.nombre) {
    const { nombre, apellido } = separarNombre(datos.nombre);
    fields.NAME = nombre;
    if (apellido) fields.LAST_NAME = apellido;
  }
  if (datos.correo) {
    const actual = await callCrm<any>(`crm.${tipo}.get`, { id }, auth);
    fields.EMAIL = mergeMultifield(actual?.EMAIL, datos.correo, 'WORK');
  }
  await callCrm(`crm.${tipo}.update`, { id, fields }, auth);
}

const pausa = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Bitrix recibe el chat por ChatApp y tarda en crear o enlazar las fichas: se le da tiempo. */
const ESPERAS_MS = [10_000, 60_000, 300_000];

/** Escribe las respuestas en el contacto y el prospecto del chat. Nunca lanza: lo que falle queda en la auditoría. */
async function guardar(f: Formulario, datos: DatosFormulario, formulario: string, esperas: number[]): Promise<boolean> {
  let error = '';
  for (const ms of esperas) {
    await pausa(ms);
    try {
      const auth = (await getState()).auth ?? EMPTY_AUTH;
      const { contacto, lead } = f.telefono ? await fichasDelChat(f.telefono, f.fecha, auth) : await fichasDelUsuario(f, auth);
      if (!contacto && !lead) continue;
      if (contacto) await escribir('contact', contacto, datos, auth);
      if (lead) await escribir('lead', lead, datos, auth);
      void audit({
        type: 'formulario_wa_guardado',
        crmEntity: contacto ? `contact#${contacto}` : `lead#${lead}`,
        detail: { formulario, lead, datos: Object.keys(datos), programa: datos.programa, anuncio: f.anuncio },
      });
      return true;
    } catch (e) {
      error = String(e);
      log.warn('formulario de WhatsApp: no se pudo guardar; se reintenta', { err: error });
    }
  }
  void audit({ type: 'formulario_wa_sin_guardar', detail: { motivo: error || 'sin_ficha', formulario, anuncio: f.anuncio } });
  return false;
}

const EN_ESPERA = 'formulario_wa:en_espera';
const MAX_ESPERA_MS = 90 * DIA_MS;
let turno: Promise<void> = Promise.resolve();
/** Cambia la lista en espera de a uno por vez: dos formularios simultáneos no se pisan. */
function cambiarEspera(cambio: (lista: Formulario[]) => Formulario[]): Promise<void> {
  turno = turno
    .then(async () => {
      const lista = cambio((await getJsonOrThrow<Formulario[]>(EN_ESPERA)) ?? []);
      await setJson(EN_ESPERA, lista.filter((f) => f.fecha > Date.now() - MAX_ESPERA_MS), MAX_ESPERA_MS / 1000);
    })
    .catch((e) => log.error('formulario de WhatsApp: no se pudo actualizar la lista en espera', { err: String(e) }));
  return turno;
}

/**
 * Un formulario sin conectar: queda en espera y se avisa, una vez por semana por formulario. El formulario se
 * distingue por su identificador y sus preguntas: todos los que llegan «sin identificador» comparten el primero,
 * y el aviso de uno callaba los de otros formularios (el 04-12-2026, el de «WA - MBA» calló los de Psicología).
 */
async function avisarSinConectar(f: Formulario, preguntas: string[]): Promise<void> {
  const id = identificador(f);
  void audit({ type: 'formulario_wa_sin_conectar', detail: { id, preguntas, anuncio: f.anuncio } });
  if (!(await once(`formulario_wa:aviso:${id}:${preguntas.join(',')}`, 7 * 86_400))) return;
  const texto =
    `Llegó un formulario de WhatsApp de Carver que no está conectado a Bitrix (${id}). Pregunta: ${preguntas.join(', ')}. ` +
    'Las respuestas quedaron guardadas y pasarán a Bitrix cuando se conecte.';
  await callBitrix('im.notify.personal.add', { USER_ID: AVISAR_A, MESSAGE: texto }, (await getState()).auth ?? EMPTY_AUTH).catch((e) =>
    log.warn('formulario de WhatsApp: no se pudo avisar', { err: String(e) }),
  );
}

/** Un formulario recién llegado. Queda en espera hasta estar en Bitrix: ni un reinicio ni un fallo lo pierden. */
export async function recibirFormulario(f: Formulario, esperas = ESPERAS_MS): Promise<void> {
  await cambiarEspera((lista) => [...lista, f]);
  const { datos, conectado, preguntas } = leerFormulario(f);
  if (!conectado) return avisarSinConectar(f, preguntas);
  if (await guardar(f, datos, conectado, esperas)) await cambiarEspera((lista) => lista.filter((x) => x.id !== f.id));
}

/** Al arrancar: pasa a Bitrix lo que estaba en espera y ya tiene su formulario conectado. */
export async function retomarFormularios(): Promise<void> {
  for (const f of (await getJson<Formulario[]>(EN_ESPERA)) ?? []) {
    const { datos, conectado } = leerFormulario(f);
    if (conectado && (await guardar(f, datos, conectado, [0]))) await cambiarEspera((lista) => lista.filter((x) => x.id !== f.id));
  }
}
