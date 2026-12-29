import { callBitrix, callCrm } from '../bitrix/client';
import { config } from '../config';
import { marca } from '../marca';
import { log } from '../log';
import type { Auth } from '../store';
import type { Derivacion } from './asignacionAsesores';
import type { CrmEntities } from './entities';
import { getUsuarios } from './directory';
import { esAsesorValido } from './equipo';
import { crearNegociacionPorTurno, reasignarDeInactivo, siguienteAsesor, type Simulacion } from './repartoPorTurno';
import { esTelefonoInternacional } from '../core/internacional';
import { conectorDelChat, remitenteDelChat } from '../core/listaBlanca';

/**
 * A quién se le entrega el CHAT al derivar (0 = a la cola de la línea).
 *
 * Con un asesor vigente a cargo de la negociación, a ese asesor. Antes iba a la cola, pero desde el
 * 09-12-2026 la cola de la línea 31 es solo la coordinadora, y cada chat derivado le llegaba a ella
 * en vez de al dueño de la negociación.
 *
 * Con punto de entrada configurado (Carver), va a esa persona cuando ningún asesor vigente quedó a
 * cargo: chats sin negociación (solo lead o contacto), negociación cerrada, de otro embudo o sin
 * responsable del equipo.
 */
export function destinoDelChat(derivacion: Derivacion | false | undefined): number {
  if (!config.derivarATodo) return 0;
  if (derivacion && typeof derivacion === 'object' && !derivacion.alPuntoDeEntrada) return derivacion.asesor || 0;
  return config.derivarATodo;
}

/**
 * La negociación de esta marca que le corresponde al chat cuando Bitrix lo dejó vinculado solo al
 * lead o al contacto. Un chat nuevo de WhatsApp queda pegado al LEAD aunque un robot lo convierta en
 * negociación en el mismo segundo (y la asigne a un asesor), así que leer el responsable del lead
 * daba el del bot, y el chat se iba a la cola. null si no hay una.
 */
async function negociacionPropia(entidades: CrmEntities, auth: Auth): Promise<{ ID?: string; ASSIGNED_BY_ID?: string } | null> {
  if (!config.embudosPropios.length) return null;
  const select = ['ID', 'ASSIGNED_BY_ID', 'CATEGORY_ID', 'CLOSED'];
  const order = { ID: 'DESC' };
  if (entidades.lead) {
    const r = await callCrm<any[]>('crm.deal.list', { filter: { LEAD_ID: entidades.lead, CATEGORY_ID: config.embudosPropios }, select, order }, auth);
    if (Array.isArray(r) && r.length) return r[0];
  }
  if (entidades.contact) {
    const r = await callCrm<any[]>(
      'crm.deal.list',
      { filter: { CONTACT_ID: entidades.contact, CATEGORY_ID: config.embudosPropios, CLOSED: 'N' }, select, order },
      auth,
    );
    if (Array.isArray(r) && r.length) return r[0];
  }
  return null;
}

// Una negociación nueva del lead no cambia: se guarda para no repetir la consulta en cada turno de la conversación.
const negociacionDeFichaCache = new Map<string, { id: number; at: number }>();
const NEGOCIACION_DE_FICHA_TTL_MS = 30 * 60_000;

/**
 * Las entidades del chat con la NEGOCIACIÓN agregada cuando Bitrix dejó el chat pegado solo al lead o al contacto.
 *
 * Es para dejar la FICHA donde la ve el asesor: puntaje, intención, «Resumen AI» y las notas de evaluación y de
 * resumen largo. `guardarEvaluacionCrm` escribe esos campos solo en la negociación, y como el chat nuevo de WhatsApp
 * queda pegado al lead (aunque un robot lo convierta en negociación en el mismo segundo), 87 de cada 95 turnos
 * llegaban sin negociación: el puntaje se quedaba en el valor por defecto y el resumen en blanco en las 41
 * negociaciones que el bot atendió el 18-12-2026.
 *
 * NO se usa para decidir nada más (mover la etapa, escalar, llamar, vigilar): con la negociación a la vista esas
 * reglas se activarían en chats donde hoy no corren, como los de clic a WhatsApp retenidos hasta la 3.ª interacción.
 *
 * Solo en la marca que lo pide (marca.fichaEnLaNegociacion: Carver; Postgrados también declara embudos propios y
 * sigue como estaba). Sin embudos propios, con la negociación ya en las entidades o si Bitrix falla, devuelve las
 * mismas entidades: la ficha sigue yendo al lead o al contacto, como antes.
 */
export async function conNegociacionParaFicha(entidades: CrmEntities, auth: Auth): Promise<CrmEntities> {
  if (!marca.fichaEnLaNegociacion || entidades.deal || !config.embudosPropios.length) return entidades;
  const clave = entidades.lead ? `lead:${entidades.lead}` : entidades.contact ? `contact:${entidades.contact}` : '';
  if (!clave) return entidades;
  const guardada = negociacionDeFichaCache.get(clave);
  if (guardada && Date.now() - guardada.at < NEGOCIACION_DE_FICHA_TTL_MS) return { ...entidades, deal: guardada.id };
  try {
    const d = await negociacionPropia(entidades, auth);
    const id = Number(d?.ID ?? 0);
    if (!id) return entidades; // todavía no hay negociación: el robot convierte el lead unos segundos después
    if (negociacionDeFichaCache.size > 5000) negociacionDeFichaCache.clear();
    negociacionDeFichaCache.set(clave, { id, at: Date.now() });
    return { ...entidades, deal: id };
  } catch (e) {
    log.warn('conNegociacionParaFicha: no se pudo buscar la negociación; la ficha va al lead o al contacto', { err: String(e), entidades });
    return entidades;
  }
}

/**
 * La negociación de esta marca que le corresponde al chat: la del chat si es de un embudo propio, o la
 * que salió del lead, o la abierta del contacto. null si no hay una.
 */
export async function negociacionDelChat(
  entidades: CrmEntities,
  auth: Auth,
): Promise<{ id: number; asignado: number; abierta: boolean } | null> {
  if (entidades.deal) {
    const d = await callCrm<any>('crm.deal.get', { id: entidades.deal }, auth);
    if (config.embudosPropios.length && !config.embudosPropios.includes(Number(d?.CATEGORY_ID ?? -1))) return null;
    return { id: Number(entidades.deal), asignado: Number(d?.ASSIGNED_BY_ID ?? 0), abierta: d?.CLOSED !== 'Y' };
  }
  const d: any = await negociacionPropia(entidades, auth);
  return d?.ID ? { id: Number(d.ID), asignado: Number(d.ASSIGNED_BY_ID ?? 0), abierta: d.CLOSED !== 'Y' } : null;
}

/**
 * El asesor que ya está a cargo de esta conversación en el CRM, o 0 si no hay uno que pueda atenderla.
 * Mira la negociación (la del chat o, si el chat quedó con el lead o el contacto, la que salió de
 * ellos) y sin negociación el lead o el contacto, igual que getIdentidadAsesor.
 *
 * El punto de entrada (BITRIX_DERIVAR_A) no cuenta: es quien reparte, no quien atiende. Si Bitrix no
 * responde devuelve 0, y el chat va a la cola: nunca se queda sin entregar por esta consulta.
 */
export async function asesorDelChat(entidades: CrmEntities, auth: Auth): Promise<number> {
  const metodo = entidades.deal
    ? (['crm.deal.get', entidades.deal] as const)
    : entidades.lead
      ? (['crm.lead.get', entidades.lead] as const)
      : entidades.contact
        ? (['crm.contact.get', entidades.contact] as const)
        : null;
  if (!metodo) return 0;
  try {
    let asignado: number;
    if (metodo[0] === 'crm.deal.get') {
      const r = await callCrm<any>(metodo[0], { id: metodo[1] }, auth);
      // Una negociación de otro embudo es de otra marca del portal: su responsable no atiende este chat.
      if (config.embudosPropios.length && !config.embudosPropios.includes(Number(r?.CATEGORY_ID ?? -1))) return 0;
      asignado = Number(r?.ASSIGNED_BY_ID ?? 0);
    } else {
      const deal = await negociacionPropia(entidades, auth);
      asignado = Number((deal ?? (await callCrm<any>(metodo[0], { id: metodo[1] }, auth)))?.ASSIGNED_BY_ID ?? 0);
    }
    if (!asignado || asignado === config.derivarATodo) return 0;
    const [u] = await getUsuarios([asignado], auth);
    return esAsesorValido(u) ? asignado : 0;
  } catch (e) {
    log.warn('asesorDelChat: no se pudo leer el responsable; el chat va a la cola', { err: String(e), entidad: `${metodo[0]}#${metodo[1]}` });
    return 0;
  }
}

/** A quién se le entrega un chat que el bot no atiende, y por qué. `asesor` 0 = a la cola, con su `motivo`. */
export type Entrega = {
  asesor: number;
  negociacion: number | null;
  abierta: boolean | null;
  motivo: string | null;
  /** Le tocó por turno: no había un asesor a quien volver. */
  porTurno?: boolean;
  /** Lo que hay que hacer en el CRM una vez que el asesor recibió el chat. Sin acción, no se escribe nada. */
  accion?: { tipo: 'crear'; contacto: number } | { tipo: 'reasignar'; anterior: number };
};

/** Lo que se sabe de quien escribe: su teléfono, lo que dijo y el origen con que Bitrix marca los chats de esa línea. */
export type Persona = { telefono: string | null; texto: string; origen: string | null };

type Negociacion = { id: number; asignado: number; abierta: boolean; creada: string; embudo: number; delChat: boolean };
type Busqueda = { neg: Negociacion | null; contacto: number };

/** ¿Rige la entrega al asesor anterior en esta línea? Solo en las de la marca (ENTREGA_LINEAS), y con la lista de asesores:
 *  sin ella no se sabe a quién se le puede volver. Si no se pudo leer la línea, no rige. */
export function entregaAlAsesorAnteriorActiva(linea: string | null | undefined): boolean {
  return (
    config.entregaAsesorAnterior &&
    !!linea &&
    config.entregaLineas.includes(linea) &&
    config.entregaAsesores.length > 0 &&
    config.embudosPropios.length > 0
  );
}

/**
 * La negociación de esta marca que decide a quién va el chat: la que trae el chat y, si no trae una, la abierta más nueva
 * de la persona (primero la que salió del lead) o, sin abiertas, la cerrada más nueva. Un chat vinculado a una negociación
 * de otra marca del portal se busca igual por el contacto, y por los demás contactos con el mismo teléfono: hay personas
 * con la ficha duplicada y la negociación en la otra.
 *
 * Aparte de negociacionPropia a propósito: esa la usan la retención de clic a WhatsApp y el reparto, que no deben ver
 * negociaciones cerradas del contacto.
 */
async function negociacionParaEntregar(entidades: CrmEntities, telefono: string | null, auth: Auth): Promise<Busqueda> {
  const leer = (d: any, delChat = false): Negociacion => ({
    id: Number(d.ID ?? d.id ?? entidades.deal),
    asignado: Number(d.ASSIGNED_BY_ID ?? 0),
    abierta: d.CLOSED !== 'Y',
    creada: String(d.DATE_CREATE ?? ''),
    embudo: Number(d.CATEGORY_ID ?? -1),
    delChat,
  });
  const buscar = async (filtro: Record<string, unknown>): Promise<Negociacion[]> => {
    const r = await callCrm<any[]>(
      'crm.deal.list',
      {
        filter: { ...filtro, CATEGORY_ID: config.embudosPropios },
        select: ['ID', 'ASSIGNED_BY_ID', 'CATEGORY_ID', 'CLOSED', 'DATE_CREATE'],
        order: { ID: 'DESC' },
      },
      auth,
    );
    return (Array.isArray(r) ? r : []).map((d) => leer(d));
  };

  let contacto = entidades.contact ?? 0;
  if (entidades.deal) {
    const d = await callCrm<any>('crm.deal.get', { id: entidades.deal }, auth);
    if (config.embudosPropios.includes(Number(d?.CATEGORY_ID ?? -1))) return { neg: leer(d, true), contacto };
    contacto ||= Number(d?.CONTACT_ID ?? 0);
  }
  const halladas = entidades.lead ? await buscar({ LEAD_ID: entidades.lead }) : [];
  const abierta = () => halladas.find((d) => d.abierta);
  if (!abierta()) {
    if (!contacto && entidades.lead) contacto = Number((await callCrm<any>('crm.lead.get', { id: entidades.lead }, auth))?.CONTACT_ID ?? 0);
    if (contacto) halladas.push(...(await buscar({ CONTACT_ID: contacto })));
  }
  if (!abierta() && telefono) {
    const r = await callCrm<any>('crm.duplicate.findbycomm', { type: 'PHONE', entity_type: 'CONTACT', values: [`+${telefono}`] }, auth);
    const otros = (Array.isArray(r?.CONTACT) ? r.CONTACT : []).map(Number).filter((c: number) => c && c !== contacto);
    contacto ||= otros[0] ?? 0;
    if (otros.length) halladas.push(...(await buscar({ CONTACT_ID: otros })));
  }
  return { neg: abierta() ?? halladas.sort((a, b) => b.id - a.id)[0] ?? null, contacto };
}

/** Un prospecto de hace poco todavía lo puede convertir Bitrix, que crea la negociación solo: crear otra la duplicaría. */
const PROSPECTO_RECIENTE_MS = 86_400_000;

/**
 * A quién se le entrega un chat que el bot no atiende. Solo decide: no reabre, no reasigna ni mueve la negociación, y no
 * crea tareas. Volver al asesor de una negociación cerrada es entregarle la conversación, no devolverle el caso.
 *
 * Con ENTREGA_POR_TURNO, quien no tiene a qué asesor volver recibe uno por turno, y `accion` dice qué falta hacer en el CRM
 * (aplicarAccion). No rige para los números de India, que no los atienden los asesores. Una `simulacion` no gasta el turno.
 *
 * Nunca lanza: si Bitrix no responde, el chat va a la cola con el motivo `error_bitrix`.
 */
export async function asesorParaEntregar(
  entidades: CrmEntities,
  linea: string | null | undefined,
  auth: Auth,
  persona: Persona = { telefono: null, texto: '', origen: null },
  simulacion: Simulacion | null = null,
): Promise<Entrega> {
  if (!entregaAlAsesorAnteriorActiva(linea)) {
    const asesor = await asesorDelChat(entidades, auth);
    return { asesor, negociacion: null, abierta: null, motivo: asesor ? null : 'sin_asesor' };
  }
  let neg: Negociacion | null = null;
  const cola = (motivo: string): Entrega => ({ asesor: 0, negociacion: neg?.id ?? null, abierta: neg?.abierta ?? null, motivo });
  const puedeRecibir = async (id: number): Promise<boolean> => {
    // El prospecto recién creado suele estar a nombre del propio bot: entregárselo dejaría el chat sin nadie.
    if (!id || id === config.botId || id === config.derivarATodo || config.entregaExcluidos.includes(id)) return false;
    const [u] = await getUsuarios([id], auth);
    return esAsesorValido(u);
  };
  const turnoActivo = config.entregaPorTurno && !esTelefonoInternacional(persona.telefono);
  const porTurno = async (e: Omit<Entrega, 'asesor' | 'motivo'>, motivo: string): Promise<Entrega> => {
    const asesor = await siguienteAsesor(puedeRecibir, simulacion);
    return asesor ? { ...e, asesor, motivo: null, porTurno: true } : cola(motivo);
  };
  try {
    const busqueda = await negociacionParaEntregar(entidades, persona.telefono, auth);
    neg = busqueda.neg;
    if (!neg) {
      const texto = persona.texto.toLowerCase();
      const puedeCrear =
        turnoActivo &&
        config.entregaEmbudoNueva > 0 &&
        busqueda.contacto > 0 &&
        config.entregaPalabrasNueva.some((p) => texto.includes(p));
      const crear = () =>
        porTurno({ negociacion: null, abierta: null, accion: { tipo: 'crear', contacto: busqueda.contacto } }, 'sin_negociacion');
      // Sin negociación de esta marca manda, como siempre, el responsable del lead o del contacto.
      const ficha = entidades.deal
        ? null
        : entidades.lead
          ? (['crm.lead.get', entidades.lead] as const)
          : entidades.contact
            ? (['crm.contact.get', entidades.contact] as const)
            : null;
      if (!ficha) return puedeCrear ? crear() : cola(entidades.deal ? 'sin_negociacion' : 'sin_ficha');
      const f = await callCrm<any>(ficha[0], { id: ficha[1] }, auth);
      const asignado = Number(f?.ASSIGNED_BY_ID ?? 0);
      if (await puedeRecibir(asignado)) return { asesor: asignado, negociacion: null, abierta: null, motivo: null };
      const prospectoReciente = !!entidades.lead && !(Date.now() - Date.parse(String(f?.DATE_CREATE ?? '')) > PROSPECTO_RECIENTE_MS);
      return puedeCrear && !prospectoReciente ? crear() : cola('sin_negociacion');
    }
    // Su asesor ya no está activo: el chat va a otro por turno. Solo en el embudo de ventas: los de estudiantes y cobranza los
    // lleva otra gente. Las de un excluido tampoco: son de otra marca.
    if (turnoActivo && neg.asignado && neg.embudo === config.entregaEmbudoNueva && !config.entregaExcluidos.includes(neg.asignado)) {
      const [u] = await getUsuarios([neg.asignado], auth);
      if (u?.activo === false) {
        const accion = neg.abierta ? ({ tipo: 'reasignar', anterior: neg.asignado } as const) : undefined;
        return await porTurno({ negociacion: neg.id, abierta: neg.abierta, accion }, 'responsable_no_valido');
      }
    }
    if (!neg.abierta && !neg.delChat) {
      if (!config.entregaAsesores.includes(neg.asignado)) return cola('responsable_no_valido');
      const dias = (Date.now() - Date.parse(neg.creada)) / 86_400_000;
      if (config.entregaMaxDias && !(dias <= config.entregaMaxDias)) return cola('negociacion_antigua');
    }
    if (!(await puedeRecibir(neg.asignado))) return cola('responsable_no_valido');
    return { asesor: neg.asignado, negociacion: neg.id, abierta: neg.abierta, motivo: null };
  } catch (e) {
    log.warn('asesorParaEntregar: no se pudo leer el CRM; el chat va a la cola', { err: String(e), entidades });
    return cola('error_bitrix');
  }
}

/** Hace en el CRM lo que pide la entrega, cuando el asesor YA recibió el chat. Devuelve lo que quedó, para la auditoría. */
export async function aplicarAccion(e: Entrega, origen: string | null, auth: Auth): Promise<Record<string, unknown>> {
  if (e.accion?.tipo === 'crear') {
    return { negociacionCreada: await crearNegociacionPorTurno({ contacto: e.accion.contacto, asesor: e.asesor, origen }, auth) };
  }
  if (e.accion?.tipo === 'reasignar' && e.negociacion) {
    const { anterior } = e.accion;
    return { reasignada: await reasignarDeInactivo({ dealId: e.negociacion, anterior, asesor: e.asesor }, auth), responsableAnterior: anterior };
  }
  return {};
}

/**
 * Entrega un chat que el bot no atiende: decide a quién, traspasa la sesión y, solo si el asesor la recibió, hace lo que falte
 * en el CRM. En ese orden, una negociación nunca queda con un asesor y su chat con otra persona.
 *
 * `detalle` es lo que va a la auditoría. Con asesor y destino `cola`, Bitrix no aceptó el traspaso. Los errores de la cola se
 * propagan, igual que en entregarSesion.
 */
export async function entregarChatSinBot(p: {
  chatId: string | number;
  entidades: CrmEntities;
  linea: string | null | undefined;
  texto: string;
  auth: Auth;
}): Promise<{ destino: 'persona' | 'cola'; detalle: Record<string, unknown> }> {
  const { chatId, linea, auth } = p;
  let persona: Persona | undefined;
  if (entregaAlAsesorAnteriorActiva(linea)) {
    const remitente = await remitenteDelChat(chatId, auth);
    const conector = await conectorDelChat(chatId, auth);
    persona = {
      telefono: /^\d{8,15}$/.test(remitente ?? '') ? remitente : null, // quien usa nombre de usuario no muestra el número
      texto: p.texto,
      origen: conector ? `${linea}|${conector.toUpperCase()}` : null,
    };
  }
  const e = await asesorParaEntregar(p.entidades, linea, auth, persona);
  const destino = await entregarSesion(chatId, e.asesor, auth);
  const crm = destino === 'persona' ? await aplicarAccion(e, persona?.origen ?? null, auth) : {};
  return {
    destino,
    detalle: {
      asesor: e.asesor || null,
      negociacion: e.negociacion,
      negociacionAbierta: e.abierta,
      motivoCola: destino === 'cola' ? (e.motivo ?? 'traspaso_rechazado') : null,
      ...(e.porTurno ? { porTurno: true } : {}),
      ...crm,
    },
  };
}

/**
 * Entrega la sesión de Open Lines: a la persona si hay destino, y si no a la cola. Si Bitrix no acepta
 * el traspaso a la persona (por ejemplo, porque no es operadora de esa línea), va a la cola: el bot ya
 * dejó de responder y quedarse con el chat lo dejaría sin nadie que lo lea.
 *
 * Los errores de la cola se propagan como antes: "Operator is not a bot" quiere decir que la sesión ya
 * la tiene una persona, y cada llamador decide qué hacer con eso.
 */
export async function entregarSesion(chatId: string | number, destino: number, auth: Auth): Promise<'persona' | 'cola'> {
  if (destino) {
    try {
      await callBitrix('imopenlines.bot.session.transfer', { CHAT_ID: chatId, USER_ID: destino, LEAVE: 'N' }, auth);
      return 'persona';
    } catch (e) {
      log.warn('entregarSesion: Bitrix no aceptó el traspaso a la persona; va a la cola', { err: String(e), chatId, destino });
    }
  }
  await callBitrix('imopenlines.bot.session.operator', { CHAT_ID: chatId }, auth);
  return 'cola';
}
