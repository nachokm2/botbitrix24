import { marca } from '../marca';
import { esEmbudoPropio } from './embudos';
import { esUrgente, conMarcaUrgente } from './urgencia';
import { audit } from '../obs/audit';
import { callBitrix, callCrm } from '../bitrix/client';
import { config } from '../config';
import { log } from '../log';
import type { Auth } from '../store';
import type { CrmEntity, CrmEntities } from './entities';
import type { BitrixContact, BitrixLead, BitrixMultifield } from '../bitrix/types';
import { buscarBrochureDrive, detectarTipo, type BrochureEncontrado } from './driveBrochure';
import { agregarProgramaAcumulado, fusionarBrochures, renderCuerpoBrochureEmail } from './brochureEmail';
import { guardarVinculoChat, obtenerVinculoChat, borrarVinculoChat } from './chat';
import { asignarAsesorPorTurno, olvidarNoPiloto } from './asignacionAsesores';
import { getDealInfo, getUsuarios } from './directory';
import { once } from '../store/kv';
import { estaCerrada, etapaMovidaPorPersona } from './etapas';
import type { OtraPersona } from '../core/datosDeOtraPersona';

// Escrituras al CRM: creación/actualización de contacto/lead/deal, notas de timeline,
// persistencia del scoring y lectura del teléfono del cliente.

export type LeadEval = { score: number; intencion: string; sentimiento: string; justificacion: string; resumen?: string };

export type DatosCliente = {
  nombre?: string;
  apellido?: string;
  email?: string;
  telefono?: string;
  rut?: string;
  profesion?: string;
  direccion?: string;
  programa_interes?: string;
  comentario?: string;
};

/**
 * Crea un lead para un chat de Open Lines (WhatsApp) que Bitrix24 no vinculó por su cuenta.
 * Antes usaba `imopenlines.crm.lead.create` (que debería crear Y vincular el lead solo), pero ese
 * método exige que quien llama sea reconocido como "operador" de la cola en ese momento — falla
 * con `ERROR_USER_NOT_OPERATOR` incluso con el webhook admin y con el usuario ya agregado a la
 * cola; probablemente requiere una sesión real de usuario logueado, no disponible vía API/webhook.
 * Por eso el lead se crea directo con `crm.lead.add` (crearLeadDesde, el mismo camino que Web
 * Chat/Instagram/Messenger) y el vínculo chat↔lead se guarda a mano (guardarVinculoChat), en vez
 * de depender de CHAT_ENTITY_DATA_2 (que se queda vacío para siempre en estos casos).
 */
export async function ensureLeadForChat(chatId: any, auth: Auth, data?: DatosCliente): Promise<CrmEntity | null> {
  const leadId = await crearLeadDesde(data ?? {}, auth, {
    sourceId: 'OTHER',
    tituloPrefijo: 'WhatsApp',
    tituloGenerico: 'Consulta WhatsApp',
    label: 'whatsapp',
  });
  if (!leadId) return null;
  const entity: CrmEntity = { type: 'lead', id: leadId };
  await guardarVinculoChat(chatId, { ...entity, programaInteres: data?.programa_interes }).catch((e) =>
    log.warn('guardarVinculoChat falló', { err: String(e) }),
  );
  return entity;
}

/** Fuente de un lead creado por el agente: cómo se etiqueta y titula (ver crearLeadDesde). */
export type LeadFuente = {
  /** Código de SOURCE_ID en Bitrix24. 'OTHER' cuando el canal no es un valor estándar del portal. */
  sourceId: string;
  /** Prefijo del título cuando SÍ hay programa de interés: "{prefijo}: {programa} – {nombre}". */
  tituloPrefijo: string;
  /** Título cuando NO hay programa de interés todavía. */
  tituloGenerico: string;
  /** Etiqueta para logs. */
  label: string;
};

/**
 * Crea un LEAD a partir de los datos capturados por el agente, para un canal que no tiene una
 * entidad CRM previa que Bitrix24 haya vinculado por sí solo (a diferencia de Open Lines, que
 * la crea vía CHAT_ENTITY_DATA_2). Implementación COMPARTIDA por Web Chat, Instagram, Messenger
 * y Voz (ver ALT-Media-6 de la auditoría: antes era casi el mismo código copiado 3 veces).
 * `telefonoFallback` es el teléfono del canal (p. ej. el número que llamó) cuando el cliente no
 * dictó uno propio — solo lo usa Voz.
 */
export async function crearLeadDesde(
  data: DatosCliente,
  auth: Auth,
  fuente: LeadFuente,
  telefonoFallback?: string,
): Promise<number | null> {
  const fields: any = {
    TITLE: data.programa_interes
      ? `${fuente.tituloPrefijo}: ${data.programa_interes}${data.nombre ? ' – ' + data.nombre : ''}`
      : `${fuente.tituloGenerico}${data.nombre ? ' – ' + data.nombre : ''}`,
    SOURCE_ID: fuente.sourceId,
    OPENED: 'Y',
  };
  if (data.nombre) fields.NAME = data.nombre;
  if (data.apellido) fields.LAST_NAME = data.apellido;
  if (data.email) fields.EMAIL = [{ VALUE: String(data.email), VALUE_TYPE: 'WORK' }];
  const tel = data.telefono || telefonoFallback;
  if (tel) fields.PHONE = [{ VALUE: String(tel), VALUE_TYPE: 'MOBILE' }];
  try {
    const id = await callCrm<string | number>('crm.lead.add', { fields, params: { REGISTER_SONET_EVENT: 'Y' } }, auth);
    const leadId = Number(id);
    if (!leadId) return null;
    await addNota('lead', leadId, data, auth).catch((e) => log.warn(`crearLeadDesde(${fuente.label}): nota falló`, { err: String(e) }));
    log.info(`crearLeadDesde(${fuente.label}): lead creado`, { leadId });
    return leadId;
  } catch (e) {
    log.warn(`crearLeadDesde(${fuente.label}) falló`, { err: String(e) });
    return null;
  }
}

/**
 * Crea la NEGOCIACIÓN (Contacto + Deal) directo — sin Lead intermedio — para un canal social (Web
 * Chat/Instagram/Messenger) una vez que se conoce el teléfono y ya se confirmó (buscarCrmPorTelefono,
 * en voiceActions.ts) que esa persona NO existe todavía en el CRM. Se crea directo en el embudo de
 * "Asignación" que corresponde al tipo de programa (diplomado/magíster) — la misma regla que
 * `camposAsignacionSiCorresponde` usa para WhatsApp/voz — para que la asignación de asesor por
 * oferta corra de inmediato, en vez de que el prospecto quede parado como Lead sin asesor asignado.
 */
export async function crearNegociacionDesde(data: DatosCliente, auth: Auth, fuente: LeadFuente): Promise<CrmEntities | null> {
  const contactFields: any = { SOURCE_ID: fuente.sourceId, OPENED: 'Y' };
  if (data.nombre) contactFields.NAME = data.nombre;
  if (data.apellido) contactFields.LAST_NAME = data.apellido;
  if (data.email) contactFields.EMAIL = [{ VALUE: String(data.email), VALUE_TYPE: 'WORK' }];
  if (data.telefono) contactFields.PHONE = [{ VALUE: String(data.telefono), VALUE_TYPE: 'MOBILE' }];
  try {
    const contactId = Number(await callCrm<string | number>('crm.contact.add', { fields: contactFields }, auth));
    if (!contactId) return null;
    await addNota('contact', contactId, data, auth).catch((e) => log.warn(`crearNegociacionDesde(${fuente.label}): nota contacto falló`, { err: String(e) }));

    const tipo = detectarTipo(data.programa_interes ?? '');
    const stage = tipo === 'magister' ? config.asignacionStageMagister : config.asignacionStageDiplomado;
    const categoryId = stage ? categoriaDeStage(stage) : null;

    const dealFields: any = {
      TITLE: data.programa_interes
        ? `${fuente.tituloPrefijo}: ${data.programa_interes}${data.nombre ? ' – ' + data.nombre : ''}`
        : `${fuente.tituloGenerico}${data.nombre ? ' – ' + data.nombre : ''}`,
      CONTACT_ID: contactId,
      SOURCE_ID: fuente.sourceId,
    };
    if (categoryId !== null) dealFields.CATEGORY_ID = categoryId;
    if (stage) dealFields.STAGE_ID = stage;
    if (config.ufPrograma && data.programa_interes) dealFields[config.ufPrograma] = data.programa_interes;

    const dealId = Number(await callCrm<string | number>('crm.deal.add', { fields: dealFields }, auth));
    if (!dealId) return { contact: contactId };
    await addNota('deal', dealId, data, auth).catch((e) => log.warn(`crearNegociacionDesde(${fuente.label}): nota deal falló`, { err: String(e) }));
    log.info(`crearNegociacionDesde(${fuente.label}): negociación creada`, { contactId, dealId, categoryId, stage: stage || undefined });
    return { contact: contactId, deal: dealId };
  } catch (e) {
    log.warn(`crearNegociacionDesde(${fuente.label}) falló`, { err: String(e) });
    return null;
  }
}

export async function addNota(type: CrmEntity['type'], id: number, data: DatosCliente, auth: Auth) {
  const nota =
    '📌 Datos capturados por IA\n' +
    [
      data.programa_interes ? `Programa de interés: ${data.programa_interes}` : '',
      data.nombre ? `Nombre: ${data.nombre}` : '',
      data.apellido ? `Apellido: ${data.apellido}` : '',
      data.email ? `Email: ${data.email}` : '',
      data.telefono ? `Teléfono: ${data.telefono}` : '',
      // La etiqueta sale de la marca: "RUT" solo aplica en Chile y Carver atiende cinco países.
      data.rut ? `${marca.etiquetaDocumento}: ${data.rut}` : '',
      data.profesion ? `Profesión: ${data.profesion}` : '',
      data.direccion ? `Dirección: ${data.direccion}` : '',
      data.comentario ? `Nota: ${data.comentario}` : '',
    ]
      .filter(Boolean)
      .join('\n');
  await callCrm('crm.timeline.comment.add', { fields: { ENTITY_ID: id, ENTITY_TYPE: type, COMMENT: nota } }, auth);
}

/**
 * Fusiona un valor (teléfono/email) en un multicampo de Bitrix SIN borrar los existentes:
 * conserva las entradas actuales (con su ID) y agrega la nueva solo si no está ya presente.
 * Así se actualiza el dato del cliente sin perder, p. ej., el número de WhatsApp.
 */
export function mergeMultifield(existing: BitrixMultifield[] | undefined, value: string, type: string): BitrixMultifield[] {
  const arr: BitrixMultifield[] = Array.isArray(existing)
    ? existing.map((e) => ({ ID: e.ID, VALUE: e.VALUE, VALUE_TYPE: e.VALUE_TYPE ?? type }))
    : [];
  const norm = (s: string | undefined) => String(s ?? '').replace(/[\s()\-.]/g, '').toLowerCase();
  if (norm(value) && arr.some((e) => norm(e.VALUE) === norm(value))) return arr;
  arr.push({ VALUE: value, VALUE_TYPE: type });
  return arr;
}

/** Nombre del contacto para el saludo del correo — usa el recién capturado en este turno si vino,
 *  si no lee el ya guardado en el contacto (puede venir de un turno anterior). */
async function obtenerNombreContacto(contactId: number | undefined, nombreDelTurno: string | undefined, auth: Auth): Promise<string> {
  if (nombreDelTurno) return nombreDelTurno;
  if (!contactId) return 'Estimado/a';
  try {
    const c: any = await callCrm('crm.contact.get', { id: contactId, select: ['NAME'] }, auth);
    return c?.NAME || 'Estimado/a';
  } catch {
    return 'Estimado/a';
  }
}

/** Celular del asesor responsable (ASSIGNED_BY) del deal, para los botones de llamar/WhatsApp.
 *  Devuelve undefined donde la marca declara que esos numeros no estan al dia: getUsuarios ya no
 *  trae el campo (ver marca.telefonoAsesorVigente) y el bloque de ayuda no se arma. */
async function obtenerTelefonoAsesor(dealId: number, auth: Auth): Promise<string | undefined> {
  try {
    const info = await getDealInfo(dealId, auth);
    if (!info.responsableId) return undefined;
    const [asesor] = await getUsuarios([info.responsableId], auth);
    return asesor?.telefono;
  } catch {
    return undefined;
  }
}

/** Dispara el Proceso de Negocio (bizproc) que manda el correo con el brochure adjunto — lee el
 *  cuerpo/brochure directo de los campos del Deal (ya actualizados por el caller). */
async function dispararEnvioBrochure(dealId: number, auth: Auth): Promise<void> {
  if (!config.bizprocTemplateBrochure) return;
  try {
    await callCrm(
      'bizproc.workflow.start',
      { TEMPLATE_ID: config.bizprocTemplateBrochure, DOCUMENT_ID: ['crm', 'CCrmDocumentDeal', `DEAL_${dealId}`] },
      auth,
    );
  } catch (e) {
    log.warn('dispararEnvioBrochure falló', { err: String(e), dealId });
  }
}

/** Categoría (embudo) codificada en un STAGE_ID de Bitrix ("C3:NEW" → 3); null si no matchea. */
function categoriaDeStage(stageId: string): number | null {
  const m = /^C(\d+):/.exec(stageId);
  return m ? Number(m[1]) : null;
}

/**
 * Si el deal quedó en el embudo EQUIVOCADO para su programa de interés (pasa cuando Bitrix vincula
 * su propio deal por su cuenta: siempre lo deja en un embudo/etapa fijos, sin importar el programa
 * real) lo mueve al embudo y etapa de "Asignación" que corresponden — eso dispara la regla de
 * asignación de asesor por oferta ya configurada en Bitrix24 (fuera de este código).
 *
 * Si el deal YA está en el embudo correcto no basta con no-tocar-nada: puede que haya llegado ahí
 * por otro camino (ej. el mismo auto-CRM nativo de Bitrix, o una campaña de marketing) SIN pasar
 * nunca por la etapa de Asignación — en ese caso la regla de asesor-por-oferta nunca corrió y el
 * deal queda asignado al responsable por defecto (bug real detectado: deal #3490881, quedó en
 * Rodrigo Palma en vez de Joaquín/Eduardo). Por eso, cuando el embudo ya es correcto pero la etapa
 * no, se fuerza el movimiento a la etapa de Asignación UNA VEZ (lock en Redis) — pero SOLO si el
 * deal es reciente (config.asignacionForzarVentanaHoras): un deal viejo en un embudo/etapa distintos
 * a los de Asignación probablemente lo movió a propósito un asesor que ya lo viene trabajando, y no
 * queremos devolverlo hacia atrás. Un deal recién creado, en cambio, casi seguro nunca fue tocado.
 */
/** Solo LEE (no escribe) — devuelve los campos CATEGORY_ID/STAGE_ID a fusionar en el/los `fields`
 *  que el caller ya va a escribir con un único crm.deal.update (evita una llamada de escritura
 *  separada, y que quede "antes" del resto de campos en el registro de llamadas). Objeto vacío si
 *  no aplica, si el deal ya está en el embudo/etapa correctos, si es un deal viejo, o si ya se
 *  forzó una vez antes. */
async function camposAsignacionSiCorresponde(dealId: number, programaInteres: string, auth: Auth): Promise<Record<string, unknown>> {
  const tipo = detectarTipo(programaInteres);
  const stageDestino =
    tipo === 'diplomado' ? config.asignacionStageDiplomado : tipo === 'magister' ? config.asignacionStageMagister : '';
  if (!stageDestino) return {};
  const catDestino = categoriaDeStage(stageDestino);
  if (catDestino === null) return {};
  try {
    const cur: any = await callCrm(
      'crm.deal.get',
      { id: dealId, select: ['CATEGORY_ID', 'STAGE_ID', 'DATE_CREATE', 'CLOSED', 'MOVED_BY_ID', 'MOVED_TIME'] },
      auth,
    );
    // Una negociación cerrada (ganada o perdida) no cambia de embudo ni de etapa: reabrirla borra el
    // desenlace y la saca de los informes de cierre (auditoría BIT-02).
    if (estaCerrada(cur)) {
      log.info('camposAsignacionSiCorresponde: negociación cerrada; no se mueve', { dealId, stage: cur?.STAGE_ID });
      return {};
    }
    const creadoMs = cur?.DATE_CREATE ? new Date(cur.DATE_CREATE).getTime() : NaN;
    const horasDesdeCreacion = Number.isFinite(creadoMs) ? (Date.now() - creadoMs) / 3_600_000 : Infinity;
    if (Number(cur?.CATEGORY_ID) === catDestino) {
      if (cur?.STAGE_ID === stageDestino) return {}; // ya está exactamente donde debe

      // Mismo embudo pero NO en la etapa de Asignación: solo se fuerza si el deal es reciente.
      if (horasDesdeCreacion > config.asignacionForzarVentanaHoras) return {}; // deal viejo: no tocar

      // Fuerza el movimiento SOLO la primera vez que vemos este deal — evita reintentar en cada
      // turno y pisar el avance real de un asesor si se movió por su cuenta después de esta pasada.
      const primeraVez = await once(`asignacion:forzado:deal#${dealId}`, 180 * 24 * 3600);
      if (!primeraVez) return {};
      log.info('camposAsignacionSiCorresponde: mismo embudo pero nunca pasó por Asignación; forzando una vez (deal reciente)', {
        dealId,
        tipo,
        stageActual: cur?.STAGE_ID,
        stageDestino,
        horasDesdeCreacion: Math.round(horasDesdeCreacion * 10) / 10,
      });
      return { STAGE_ID: stageDestino };
    }
    // Embudo distinto. Los mismos resguardos que en el mismo embudo, más uno: el cambio de embudo es
    // para corregir el deal que Bitrix crea solo y deja en un embudo fijo, que es siempre RECIENTE y
    // nadie trabajó todavía. Un deal viejo, o uno cuya etapa movió una persona, está en su embudo a
    // propósito: moverlo lo saca del proceso de su asesor (auditoría BIT-02).
    if (horasDesdeCreacion > config.asignacionForzarVentanaHoras) {
      log.info('camposAsignacionSiCorresponde: embudo distinto pero deal viejo; no se mueve', {
        dealId,
        categoria: cur?.CATEGORY_ID,
        horasDesdeCreacion: Math.round(horasDesdeCreacion),
      });
      return {};
    }
    if (await etapaMovidaPorPersona(cur, auth)) {
      log.info('camposAsignacionSiCorresponde: embudo distinto pero una persona ya movió la etapa; no se mueve', {
        dealId,
        stage: cur?.STAGE_ID,
        movidoPor: cur?.MOVED_BY_ID,
      });
      return {};
    }
    if (!(await once(`asignacion:embudo:deal#${dealId}`, 180 * 24 * 3600))) return {};
    log.info('camposAsignacionSiCorresponde: moviendo deal al embudo/etapa de asignación', { dealId, tipo, stageDestino });
    return { CATEGORY_ID: catDestino, STAGE_ID: stageDestino };
  } catch (e) {
    log.warn('camposAsignacionSiCorresponde falló', { err: String(e), dealId });
    return {};
  }
}

/**
 * Si el chat pasó de nuestro vínculo propio (el lead que creó `ensureLeadForChat`) a una entidad
 * DISTINTA que Bitrix terminó vinculando por su cuenta — pasa porque el auto-CRM nativo de Open
 * Lines sí crea contacto+deal, pero de forma asíncrona/con retraso, después de que ya habíamos
 * creado nuestro propio lead — migra a la nueva entidad los datos que ya se habían guardado en el
 * lead viejo (nombre/email/teléfono), para no perderlos. Sin esto, esos datos quedan huérfanos en
 * un lead que el cliente nunca vuelve a ver.
 */
async function migrarSiCambioDeEntidad(chatId: any, entities: CrmEntities, auth: Auth): Promise<void> {
  if (!chatId) return;
  const previa = await obtenerVinculoChat(chatId);
  if (!previa) return;
  // Destino: preferimos el contacto (tiene NAME/EMAIL/PHONE); si no hay, el lead.
  const destino: CrmEntity | null = entities.contact
    ? { type: 'contact', id: entities.contact }
    : entities.lead
      ? { type: 'lead', id: entities.lead }
      : null;
  const cambioDeEntidad = !!destino && !(destino.type === previa.type && destino.id === previa.id);

  try {
    if (cambioDeEntidad && destino) {
      const origen: any = await callCrm(`crm.${previa.type}.get`, { id: previa.id }, auth);
      const cur: any = await callCrm(`crm.${destino.type}.get`, { id: destino.id }, auth);
      const fields: any = {};
      if (origen?.NAME && !cur?.NAME) fields.NAME = origen.NAME;
      if (origen?.LAST_NAME && !cur?.LAST_NAME) fields.LAST_NAME = origen.LAST_NAME;
      if (origen?.EMAIL?.[0]?.VALUE) fields.EMAIL = mergeMultifield(cur?.EMAIL, origen.EMAIL[0].VALUE, 'WORK');
      if (origen?.PHONE?.[0]?.VALUE) fields.PHONE = mergeMultifield(cur?.PHONE, origen.PHONE[0].VALUE, 'MOBILE');
      if (Object.keys(fields).length) {
        await callCrm(`crm.${destino.type}.update`, { id: destino.id, fields }, auth);
        log.info('migrarSiCambioDeEntidad: datos migrados', { chatId, previa, destino, campos: Object.keys(fields) });
      }
    }

    // El programa de interés solo puede vivir en un campo UF del DEAL (los leads no tienen ese UF,
    // Bitrix no lo define a nivel de entidad Lead) — si ya lo teníamos guardado a mano y apareció
    // un deal nuevo sin programa, lo migramos ahí.
    if (config.ufPrograma && previa.programaInteres && entities.deal) {
      const dealActual: any = await callCrm('crm.deal.get', { id: entities.deal, select: [config.ufPrograma] }, auth);
      const fieldsDeal: Record<string, unknown> = {};
      if (!dealActual?.[config.ufPrograma]) fieldsDeal[config.ufPrograma] = previa.programaInteres;
      // El deal que Bitrix vinculó por su cuenta siempre cae en un embudo/etapa fijos — corrige al
      // de "Asignación" que corresponde al programa, para que la regla de asignación por oferta corra.
      Object.assign(fieldsDeal, await camposAsignacionSiCorresponde(entities.deal, previa.programaInteres, auth));
      if (Object.keys(fieldsDeal).length) {
        await callCrm('crm.deal.update', { id: entities.deal, fields: fieldsDeal }, auth);
        log.info('migrarSiCambioDeEntidad: programa/embudo migrados al deal', {
          chatId,
          dealId: entities.deal,
          campos: Object.keys(fieldsDeal),
        });
      }
      // Mismo motivo que en actualizarDatosCliente: apenas el deal tiene programa, se asigna al
      // asesor por turno (si es piloto) — no espera a que el bot escale. Se invalida antes la caché
      // "no es del piloto" por si se fijó en un turno anterior sin programa (ver olvidarNoPiloto).
      await olvidarNoPiloto(entities.deal);
      void asignarAsesorPorTurno({ deal: entities.deal }, auth, 'automatico');
    }

    if (cambioDeEntidad) await borrarVinculoChat(chatId);
  } catch (e) {
    log.warn('migrarSiCambioDeEntidad falló', { err: String(e), chatId, previa, destino });
  }
}

/**
 * Toma los datos capturados y actualiza el CONTACTO y el DEAL vinculados al chat
 * (o el lead si esa es la entidad). Email y teléfono se FUSIONAN con los existentes
 * (no se pierde el número de WhatsApp); nombre/apellido se actualizan directo.
 */
export async function actualizarDatosCliente(
  entities: CrmEntities,
  chatId: any,
  data: DatosCliente,
  auth: Auth,
  opts: { soloConsulta?: boolean } = {},
): Promise<{ ok: boolean; actualizado: string[]; error?: string }> {
  let e = entities;
  await migrarSiCambioDeEntidad(chatId, e, auth);
  if (!e.lead && !e.contact && !e.deal) {
    const creado = await ensureLeadForChat(chatId, auth, data);
    if (creado) e = { [creado.type]: creado.id };
  }
  if (!e.lead && !e.contact && !e.deal) {
    return { ok: false, actualizado: [], error: 'No se pudo determinar ni crear la entidad CRM' };
  }

  const actualizado: string[] = [];

  // CONTACTO: nombre/apellido + email/teléfono (fusionados con los existentes).
  if (e.contact) {
    const fields: any = {};
    if (data.nombre) fields.NAME = data.nombre;
    if (data.apellido) fields.LAST_NAME = data.apellido;
    if (data.email || data.telefono) {
      let cur: BitrixContact = {};
      try {
        cur = (await callCrm<BitrixContact>('crm.contact.get', { id: e.contact }, auth)) ?? {};
      } catch (err) {
        log.warn('contact.get para fusionar email/teléfono falló', { err: String(err) });
      }
      if (data.email) fields.EMAIL = mergeMultifield(cur.EMAIL, String(data.email), 'WORK');
      if (data.telefono) fields.PHONE = mergeMultifield(cur.PHONE, String(data.telefono), 'MOBILE');
    }
    try {
      if (Object.keys(fields).length) {
        await callCrm('crm.contact.update', { id: e.contact, fields }, auth);
        actualizado.push(`contact#${e.contact}`);
      }
      await addNota('contact', e.contact, data, auth);
    } catch (err) {
      log.warn('actualizar contacto falló', { err: String(err) });
    }
  }

  // DEAL: título + campo UF "Programa de interés" + nota.
  // Solo si la negociación es de un embudo de esta marca. Bitrix enlaza el chat a la ficha que la
  // persona ya tuviera, y sin este límite una conversación de Carver renombraba una negociación de
  // Postgrados con un programa de Carver (caso real: deal#3160607, embudo Triple Certificación).
  // El CONTACTO sí se actualiza siempre: el nombre y el correo de una persona son suyos, no del
  // embudo, y tenerlos al día no le quita el lead a nadie.
  if (e.deal && !(await esEmbudoPropio(e.deal, auth))) {
    log.info('actualizarDatosCliente: la negociación es de otro embudo; no se modifica', { dealId: e.deal });
    await audit({ type: 'deal_ajeno_no_modificado', crmEntity: `deal#${e.deal}`, detail: { programa: data.programa_interes } }).catch(() => {});
  } else if (e.deal) {
    const fields: any = {};
    let brochureNuevo = false;
    if (data.programa_interes) {
      // El distintivo de urgencia se vuelve a anteponer: este título se reescribe cada vez que
      // cambia el programa de interés, y sin esto la marca se borraba sola en la siguiente
      // actualización de datos, que es justo cuando la conversación va bien.
      const base = `${data.programa_interes}${data.nombre ? ' – ' + data.nombre : ''}`;
      fields.TITLE = (await esUrgente(e.deal)) ? conMarcaUrgente(base) : base;
      // Campo personalizado dedicado, para reportería/filtrado: guarda solo el ÚLTIMO programa
      // mencionado (sin cambios respecto al comportamiento anterior).
      if (config.ufPrograma) fields[config.ufPrograma] = data.programa_interes;
      // Embudo/etapa de asignación por oferta (ver camposAsignacionSiCorresponde) — fusionado en
      // el mismo `fields` para que sea UN solo crm.deal.update, no una llamada de escritura aparte.
      // Solo con un REGISTRO explícito del interés: consultar el detalle o el precio de otro programa
      // (comparar un diplomado con un magíster es habitual) no saca la negociación de su embudo
      // (auditoría BIT-02).
      if (!opts.soloConsulta) {
        Object.assign(fields, await camposAsignacionSiCorresponde(e.deal, data.programa_interes, auth));
      }
      // Asigna al asesor por turno apenas se conoce el programa (si es uno de los 2 piloto) — no
      // espera a que el bot escale: sin esto, un deal que el cliente conversa con el bot sin pedir
      // nunca un humano se queda con el responsable por defecto (no es un asesor real). Fire-and-
      // forget: no bloquea la captura de datos, e idempotente (una sola vez por deal).
      // Antes se invalida la caché "no es del piloto": si se fijó en un turno previo (sin programa
      // aún), bloqueaba esta asignación 24 h justo cuando el programa recién capturado SÍ es piloto.
      await olvidarNoPiloto(e.deal);
      void asignarAsesorPorTurno({ deal: e.deal }, auth, 'automatico');
      // Brochure(s) del/los programa(s) de interés — se ACUMULAN durante toda la conversación: si
      // la persona menciona un programa nuevo, se manda UN correo con TODOS los brochures juntos,
      // cada uno en su propio archivo (slots UF dedicados; si sobran programas respecto a slots,
      // los que sobran se fusionan en el último slot).
      if (config.ufBrochureFile) {
        const { programas, esNuevo } = await agregarProgramaAcumulado(e.deal, data.programa_interes);
        if (esNuevo) {
          const pares = await Promise.all(
            programas.map(async (p) => ({ programa: p, brochure: await buscarBrochureDrive(p, auth) })),
          );
          const encontrados = pares.filter(
            (x): x is { programa: string; brochure: BrochureEncontrado } => !!x.brochure,
          );
          if (encontrados.length) {
            const slots = [config.ufBrochureFile, config.ufBrochureFile2, config.ufBrochureFile3].filter(Boolean);
            for (let i = 0; i < slots.length && i < encontrados.length; i++) {
              const esUltimoSlot = i === slots.length - 1;
              const grupo = esUltimoSlot ? encontrados.slice(i) : [encontrados[i]];
              const merged = await fusionarBrochures(grupo.map((x) => Buffer.from(x.brochure.contenidoBase64, 'base64')));
              const nombreArchivo = grupo.length > 1 ? 'Brochures.pdf' : grupo[0].brochure.fileName;
              fields[slots[i]] = { fileData: [nombreArchivo, merged.toString('base64')] };
              if (esUltimoSlot) break;
            }
            brochureNuevo = true;

            if (config.ufCuerpoBrochureHtml) {
              const [nombre, telefonoAsesor] = await Promise.all([
                obtenerNombreContacto(e.contact, data.nombre, auth),
                obtenerTelefonoAsesor(e.deal, auth),
              ]);
              fields[config.ufCuerpoBrochureHtml] = renderCuerpoBrochureEmail({
                nombre,
                programas: encontrados.map((x) => x.programa),
                telefonoAsesor,
              });
            }
          }
        }
      }
    }
    if (data.comentario) fields.COMMENTS = data.comentario;
    try {
      if (Object.keys(fields).length) {
        await callCrm('crm.deal.update', { id: e.deal, fields }, auth);
      }
      // Dispara el envío del correo (bizproc) DESPUÉS del update, para que el flujo lea el
      // programa/brochure ya actualizados en el Deal.
      if (brochureNuevo) await dispararEnvioBrochure(e.deal, auth);
      await addNota('deal', e.deal, data, auth);
      actualizado.push(`deal#${e.deal}`);
    } catch (err) {
      log.warn('actualizar deal falló', { err: String(err) });
    }
  }

  // LEAD: solo si no hay contacto/deal (modo "lead" del canal).
  if (e.lead && !e.contact && !e.deal) {
    const fields: any = {};
    if (data.nombre) fields.NAME = data.nombre;
    if (data.apellido) fields.LAST_NAME = data.apellido;
    if (data.email || data.telefono) {
      let cur: BitrixLead = {};
      try {
        cur = (await callCrm<BitrixLead>('crm.lead.get', { id: e.lead }, auth)) ?? {};
      } catch (err) {
        log.warn('lead.get para fusionar email/teléfono falló', { err: String(err) });
      }
      if (data.email) fields.EMAIL = mergeMultifield(cur.EMAIL, String(data.email), 'WORK');
      if (data.telefono) fields.PHONE = mergeMultifield(cur.PHONE, String(data.telefono), 'MOBILE');
    }
    if (data.programa_interes) {
      fields.TITLE = `Interés: ${data.programa_interes}${data.nombre ? ' – ' + data.nombre : ''}`;
      // Un lead no tiene el UF de programa (solo existe en Deal) — se guarda en el vínculo propio
      // para poder migrarlo si más tarde Bitrix vincula un deal (ver migrarSiCambioDeEntidad).
      await guardarVinculoChat(chatId, { type: 'lead', id: e.lead, programaInteres: data.programa_interes }).catch(
        (err) => log.warn('guardarVinculoChat (lead) falló', { err: String(err) }),
      );
    }
    try {
      if (Object.keys(fields).length) {
        await callCrm('crm.lead.update', { id: e.lead, fields }, auth);
      }
      await addNota('lead', e.lead, data, auth);
      actualizado.push(`lead#${e.lead}`);
    } catch (err) {
      log.warn('actualizar lead falló', { err: String(err) });
    }
  }

  return { ok: actualizado.length > 0, actualizado };
}

/** Texto de la nota con los datos de otra persona (ver registrarOtraPersona). */
export function notaOtraPersona(o: OtraPersona): string {
  return (
    '👥 Otra persona interesada — datos que dio el cliente en el chat. NO son los de esta ficha.\n' +
    [
      o.nombre || o.apellido ? `Nombre: ${[o.nombre, o.apellido].filter(Boolean).join(' ')}` : '',
      o.relacion ? `Relación con el cliente: ${o.relacion}` : '',
      o.email ? `Email: ${o.email}` : '',
      o.telefono ? `Teléfono: ${o.telefono}` : '',
      o.programa_interes ? `Programa de interés: ${o.programa_interes}` : '',
      o.comentario ? `Nota: ${o.comentario}` : '',
    ]
      .filter(Boolean)
      .join('\n')
  );
}

/**
 * Deja los datos de OTRA persona (alguien a quien el cliente quiere inscribir, un familiar, un
 * referido) como nota en la ficha del chat, sin tocar su nombre, correo ni teléfono. Antes iban por
 * actualizarDatosCliente y la ficha del cliente pasaba a llamarse como el tercero
 * (08-12-2026). Ver core/datosDeOtraPersona.ts.
 */
export async function registrarOtraPersona(
  entities: CrmEntities,
  chatId: any,
  otra: OtraPersona,
  auth: Auth,
): Promise<{ ok: boolean; actualizado: string[]; error?: string }> {
  let e = entities;
  if (!e.lead && !e.contact && !e.deal) {
    // La ficha que se crea es la de quien escribe: sin los datos del tercero.
    const creado = await ensureLeadForChat(chatId, auth);
    if (creado) e = { [creado.type]: creado.id };
  }
  const destinos: CrmEntity[] = [];
  if (e.contact) destinos.push({ type: 'contact', id: e.contact });
  if (e.deal && (await esEmbudoPropio(e.deal, auth))) destinos.push({ type: 'deal', id: e.deal });
  if (e.lead && !e.contact && !e.deal) destinos.push({ type: 'lead', id: e.lead });
  if (!destinos.length) return { ok: false, actualizado: [], error: 'No se pudo determinar ni crear la entidad CRM' };

  const COMMENT = notaOtraPersona(otra);
  const actualizado: string[] = [];
  for (const d of destinos) {
    try {
      await callCrm('crm.timeline.comment.add', { fields: { ENTITY_ID: d.id, ENTITY_TYPE: d.type, COMMENT } }, auth);
      actualizado.push(`${d.type}#${d.id}`);
    } catch (err) {
      log.warn('nota de otra persona falló', { err: String(err), entidad: `${d.type}#${d.id}` });
    }
  }
  return { ok: actualizado.length > 0, actualizado };
}

export type ContextoLlamada = { nombre?: string; programa?: string };

/** Datos ya conocidos del cliente (nombre + programa de interés) para que la llamada de voz
 *  abra CON contexto en vez de volver a pedirlos (contacto.NAME + UF programa del deal). */
export async function obtenerContextoLlamada(entities: CrmEntities, auth: Auth): Promise<ContextoLlamada> {
  const ctx: ContextoLlamada = {};
  try {
    if (entities.contact) {
      const c = await callCrm<BitrixContact>('crm.contact.get', { id: entities.contact }, auth);
      const nombre = [c?.NAME, c?.LAST_NAME].filter(Boolean).join(' ').trim();
      if (nombre) ctx.nombre = nombre;
    }
    if (entities.deal && config.ufPrograma) {
      const d = await callCrm<any>('crm.deal.get', { id: entities.deal }, auth);
      const programa = d?.[config.ufPrograma];
      if (programa) ctx.programa = String(programa);
    }
  } catch (e) {
    log.warn('obtenerContextoLlamada falló', { err: String(e) });
  }
  return ctx;
}

/** Devuelve el primer teléfono guardado del cliente (contacto → lead). Para llamarlo por voz. */
export async function getTelefonoCliente(entities: CrmEntities, auth: Auth): Promise<string | null> {
  const readPhone = (r: BitrixContact | BitrixLead): string | null => {
    const arr = r?.PHONE;
    if (Array.isArray(arr) && arr.length) {
      const v = String(arr[0]?.VALUE ?? '').trim();
      return v || null;
    }
    return null;
  };
  try {
    if (entities.contact) {
      const c = await callCrm<BitrixContact>('crm.contact.get', { id: entities.contact }, auth);
      const p = readPhone(c);
      if (p) return p;
    }
    if (entities.lead) {
      const l = await callCrm<BitrixLead>('crm.lead.get', { id: entities.lead }, auth);
      const p = readPhone(l);
      if (p) return p;
    }
  } catch (e) {
    log.warn('getTelefonoCliente falló', { err: String(e) });
  }
  return null;
}

/** Cuenta cuántos de los 3 datos de contacto (nombre/email/teléfono) ya están guardados en el
 *  contacto/lead vinculado — null si no hay CRM que leer o falló la consulta. Compartido por
 *  capturaDeDatosEnCurso (0<n<3) y datosDeContactoCompletos (n===3, ver moverEtapaPorScore). */
async function completitudDatosContacto(entities: CrmEntities, auth: Auth): Promise<number | null> {
  const leerCompletitud = (r: BitrixContact | BitrixLead) => ({
    nombre: !!r?.NAME,
    email: Array.isArray(r?.EMAIL) && r.EMAIL.length > 0,
    telefono: Array.isArray(r?.PHONE) && r.PHONE.length > 0,
  });
  try {
    let datos: { nombre: boolean; email: boolean; telefono: boolean } | null = null;
    if (entities.contact) {
      datos = leerCompletitud(await callCrm<BitrixContact>('crm.contact.get', { id: entities.contact }, auth));
    } else if (entities.lead) {
      datos = leerCompletitud(await callCrm<BitrixLead>('crm.lead.get', { id: entities.lead }, auth));
    }
    if (!datos) return null;
    return [datos.nombre, datos.email, datos.telefono].filter(Boolean).length;
  } catch (e) {
    log.warn('completitudDatosContacto falló', { err: String(e) });
    return null;
  }
}

/** ¿Hay una captura de datos de contacto EN CURSO (nombre/email/teléfono con algunos ya guardados
 *  pero no todos)? Se usa para no interrumpir con una auto-escalación justo cuando el bot está a
 *  mitad de pedir los datos (score alto + secuencia de captura sin terminar → cortaba antes de
 *  llegar al teléfono). Sin captura empezada (0 de 3) o ya completa (3 de 3), no bloquea nada. */
export async function capturaDeDatosEnCurso(entities: CrmEntities, auth: Auth): Promise<boolean> {
  const n = await completitudDatosContacto(entities, auth);
  return n != null && n > 0 && n < 3;
}

/** ¿Ya se capturaron los 3 datos de contacto (nombre/email/teléfono)? Se usa para decidir si un
 *  score alto llega a "Postulante" (datos completos) o se queda en "Interesado" (score alto pero
 *  todavía sin cómo contactarlo) — ver moverEtapaPorScore. Ante duda (falló la consulta) asume que
 *  NO están completos: no arriesga marcar como postulante a alguien sin datos reales. */
export async function datosDeContactoCompletos(entities: CrmEntities, auth: Auth): Promise<boolean> {
  return (await completitudDatosContacto(entities, auth)) === 3;
}

/** Guarda la evaluación del lead (score/intención/sentimiento) en el CRM: campos UF (si están
 *  configurados) en deal/contacto/lead, y opcionalmente una nota en el timeline. */
export async function guardarEvaluacionCrm(
  entities: CrmEntities,
  evalData: LeadEval,
  auth: Auth,
  opts: { writeNote: boolean },
): Promise<void> {
  const primary: CrmEntity | null = entities.deal
    ? { type: 'deal', id: entities.deal }
    : entities.contact
      ? { type: 'contact', id: entities.contact }
      : entities.lead
        ? { type: 'lead', id: entities.lead }
        : null;
  if (!primary) return;

  // Los campos UF de scoring están en el Deal (Negociación) → solo se actualizan ahí.
  if (entities.deal) {
    const ufFields: any = {};
    if (config.ufScore) ufFields[config.ufScore] = evalData.score;
    if (config.ufIntent) ufFields[config.ufIntent] = evalData.intencion;
    if (config.ufSentiment) ufFields[config.ufSentiment] = evalData.sentimiento;
    if (config.ufResumen && evalData.resumen) ufFields[config.ufResumen] = evalData.resumen;
    if (Object.keys(ufFields).length) {
      try {
        await callCrm('crm.deal.update', { id: entities.deal, fields: ufFields }, auth);
      } catch (e) {
        log.warn('guardarEvaluacion: UF update falló', { err: String(e) });
      }
    }
  }

  if (opts.writeNote) {
    const nota =
      `🎯 Evaluación IA — Score ${evalData.score}/100 · Intención: ${evalData.intencion} · ` +
      `Sentimiento: ${evalData.sentimiento}\n${evalData.justificacion}`;
    await callCrm(
      'crm.timeline.comment.add',
      { fields: { ENTITY_ID: primary.id, ENTITY_TYPE: primary.type, COMMENT: nota } },
      auth,
    );
  }
}

/** Mueve el deal a una etapa (STAGE_ID) del embudo. */
export async function moverEtapaDeal(dealId: number, stageId: string, auth: Auth): Promise<void> {
  await callCrm('crm.deal.update', { id: dealId, fields: { STAGE_ID: stageId } }, auth);
}

/**
 * Agrega un comentario de texto libre al timeline de la entidad principal (deal → contact → lead).
 * Lo usan las acciones de la campaña de VOZ SALIENTE (no interesado, objeción, callback, no titular)
 * para dejar registro visible al asesor sin duplicar la lógica de selección de entidad.
 */
export async function comentarTimeline(entities: CrmEntities, texto: string, auth: Auth): Promise<boolean> {
  const primary: CrmEntity | null = entities.deal
    ? { type: 'deal', id: entities.deal }
    : entities.contact
      ? { type: 'contact', id: entities.contact }
      : entities.lead
        ? { type: 'lead', id: entities.lead }
        : null;
  if (!primary) return false;
  try {
    await callCrm(
      'crm.timeline.comment.add',
      { fields: { ENTITY_ID: primary.id, ENTITY_TYPE: primary.type, COMMENT: texto } },
      auth,
    );
    return true;
  } catch (e) {
    log.warn('comentarTimeline falló', { err: String(e) });
    return false;
  }
}
