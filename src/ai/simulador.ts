import { runConversation, aplicarGuardian, reemplazarUltimaRespuesta, bloqueIdentidad } from './agentLoop';
import { asegurarPresentacion } from '../core/presentacion';
import { fichaParaElTurno, bloqueFichaDelEquipo } from '../core/fichaPostulacion';
import { brochureComoEnlace, RESULTADO_ESCALADO_COMO_ASESOR } from './toolRunner';
import { resultadoParaElModelo } from '../crm/correoInformacion';
import { mensajeDeRiesgo, BLOQUE_RIESGO } from '../core/riesgo';
import { detectarIdioma, bloqueIdioma, idiomaCarver, idiomaInternacional } from './idioma';
import { WHATSAPP_PROFILE } from '../core/channel';
import { consultarProgramas, detallePrograma } from '../core/catalogTool';
import { buscarCondiciones } from '../core/condicionesComerciales';
import { conAvisoDeVigencia } from '../core/vigencia';
import { preguntaPorCostosAdicionales } from '../core/guardRespuesta';
import { obtenerBrochure } from '../core/brochures';
import { consultarInformacionInstitucional, INSTRUCCION_SIN_DATO } from '../core/conocimientoComercial';
import { enlaceDePago } from '../core/mediosPago';
import { bloqueMomento } from '../core/momento';
import { fichaInternacional, mencionaPalabraInternacional, perfilInternacional, urlsPermitidasInternacional } from '../core/internacional';
import { bloqueNoRepetirPreguntaPorTrabajo } from '../core/preguntasRepetidas';
import { resultadoConsultaParaElModelo } from '../core/consultasInternacionales';
import { BLOQUE_PRIMER_MENSAJE_B } from '../core/pruebaPrimerMensaje';
import { marca } from '../marca';
import { separarFueraDeTema } from '../core/fueraDeTema';

/**
 * Chat simulado del panel de configuración: conversar con el bot antes de publicar un cambio.
 *
 * Usa el mismo motor que la conversación real (runConversation), el mismo perfil de canal que el Live
 * Chat de Carver (Open Lines → WHATSAPP_PROFILE), el mismo bloque de idioma y el mismo guardián del
 * texto final. Lo que cambia es QUÉ PASA AFUERA:
 * - Las herramientas que solo leen (programas, precios, brochure, conocimiento, enlaces de pago) se
 *   ejecutan de verdad, así que la prueba ve los datos —y los borradores— que vería el bot.
 * - Las que escriben (registrar en el CRM, derivar, consultar la ficha del estudiante) NO se ejecutan:
 *   se responde lo que respondería la real y se le muestra a quien prueba lo que habría pasado.
 * - Nada queda en la auditoría: las métricas de conversaciones siguen contando solo las reales.
 *
 * El horario de asesores no aplica: esa puerta está en el adaptador de Open Lines, no en el motor.
 */

export type HerramientaUsada = { nombre: string; descripcion: string; simulada: boolean };

const SOLO_LECTURA = new Set([
  'consultar_programas',
  'detalle_programa',
  'consultar_condiciones_comerciales',
  'obtener_brochure',
  'consultar_informacion_institucional',
  'obtener_enlace_de_pago',
]);

// Los campos de registrar_interes_crm, como los nombra una persona.
const CAMPOS_CRM: Record<string, string> = {
  nombre: 'nombre',
  apellido: 'apellido',
  email: 'correo',
  telefono: 'teléfono',
  programa_interes: 'programa',
  profesion: 'profesión',
  direccion: 'dirección',
  comentario: 'comentario',
};

const TEMAS: Record<string, string> = {
  calendario_ingresos: 'Calendario de ingresos',
  argumentos_venta: 'Argumentos de venta',
  proceso_admision: 'Proceso de admisión',
  medios_de_pago: 'Medios de pago',
  reconocimiento_titulo: 'Reconocimiento del título',
  datos_operativos: 'Datos operativos',
  prueba_social: 'Testimonios',
};

async function ejecutar(nombre: string, input: any, mensajeCliente: string, internacional: boolean): Promise<any> {
  const catalogo = WHATSAPP_PROFILE.catalog;
  // Lo que respondería la real en el modo internacional: la consulta va a quien la revisa y el bot sigue
  // atendiendo (core/consultasInternacionales.ts).
  if (internacional && nombre === 'escalar_a_humano') {
    return { ok: true, consultado: true, mensaje: resultadoConsultaParaElModelo(/pago informado/i.test(String(input?.motivo ?? ''))) };
  }
  switch (nombre) {
    case 'consultar_programas':
      return consultarProgramas(input, catalogo.consultar);
    case 'detalle_programa':
      return detallePrograma(input, catalogo.detalle);
    case 'consultar_condiciones_comerciales':
      return conAvisoDeVigencia(
        buscarCondiciones(input?.programa, input?.sede, { incluirCostosAdicionales: preguntaPorCostosAdicionales(mensajeCliente) }) as Record<string, any>,
      );
    case 'obtener_brochure':
      // En la prueba no hay a quién mandarle el PDF por WhatsApp: se entrega como enlace, que es lo que
      // pasa en el Live Chat.
      return brochureComoEnlace(await obtenerBrochure({ programa: input?.programa }));
    case 'consultar_informacion_institucional': {
      const r = consultarInformacionInstitucional(String(input?.tema ?? ''));
      return r.ok ? r : { ...r, instruccion: INSTRUCCION_SIN_DATO };
    }
    case 'obtener_enlace_de_pago':
      return enlaceDePago(String(input?.programa ?? ''), String(input?.concepto ?? '') as any);
    case 'registrar_interes_crm':
      return { ok: true, actualizado: Object.keys(input ?? {}).filter((k) => input[k]) };
    case 'registrar_ficha_postulacion_completada':
      // En la prueba no se mueve ninguna negociación: se responde lo que respondería la real.
      return {
        ok: true,
        movidoAPendienteDeFirma: true,
        mensaje:
          'Quedó registrado que completó la ficha. Agradécele y sigue con el pago: si todavía no eligió cómo pagar, ' +
          'pregúntale si prefiere mensualidades, semestral o contado. No le cuentes nada sobre etapas internas.',
      };
    case 'enviar_informacion_por_correo':
      // En la prueba no sale ningún correo: se responde lo que respondería un envío exitoso.
      return resultadoParaElModelo({ ok: true, enviadoA: 'correo-de-prueba@ejemplo.com', conBrochure: true });
    case 'escalar_a_humano':
      return marca.sePresentaComoAsesor
        ? { ...RESULTADO_ESCALADO_COMO_ASESOR }
        : { ok: true, escalado: true, asesor: null, mensaje: 'Conversación derivada a un asesor. Informa al cliente que un asesor lo contactará a la brevedad.' };
    case 'consultar_estado_estudiante':
      return {
        ok: true,
        matriculado: false,
        nota: 'No figura como estudiante matriculado en el CRM. No lo contradigas: si insiste en que es estudiante, indícale el canal oficial y ofrece derivar.',
      };
    default:
      return { ok: false, error: 'NO_DISPONIBLE_EN_PRUEBA', mensaje: 'Esta acción no se puede probar acá; sigue la conversación con normalidad.' };
  }
}

/** Qué hizo el bot con cada herramienta, dicho para quien prueba (no para el modelo). */
function describir(nombre: string, input: any, r: any): string {
  switch (nombre) {
    case 'consultar_programas':
      return `Buscó programas${input?.texto ? ` sobre «${input.texto}»` : ''}: ${r?.total ?? 0} resultado${r?.total === 1 ? '' : 's'}.`;
    case 'detalle_programa':
      return r?.ok === false ? `Pidió el detalle de «${input?.nombre ?? ''}», sin resultado.` : `Leyó el detalle de ${r?.detalle?.nombre ?? r?.nombre ?? input?.nombre}.`;
    case 'consultar_condiciones_comerciales':
      return r?.encontrado ? `Consultó el precio de ${r.programa ?? input?.programa}.` : `Consultó el precio de «${input?.programa ?? ''}», sin encontrarlo.`;
    case 'obtener_brochure':
      return r?.ok ? `Entregaría el brochure de ${r.programa} (enlace verificado).` : `Pidió el brochure de ${input?.programa ?? 'un programa'}: no se pudo entregar (${r?.motivo}).`;
    case 'consultar_informacion_institucional':
      return `Consultó «${TEMAS[input?.tema] ?? input?.tema}»${r?.disponible === false ? `: no disponible (${r.motivo})` : ''}.`;
    case 'obtener_enlace_de_pago':
      return r?.ok
        ? `Pidió el enlace de pago de ${r.programa} (${input?.concepto}): ${r.medio === 'paypal' ? 'PayPal' : 'Flywire'} por USD ${r.montoUsd}.`
        : `Pidió un enlace de pago, sin resultado (${r?.motivo}).`;
    case 'registrar_interes_crm': {
      const { otra_persona: otra, ...propios } = input ?? {};
      const datos = Object.entries(propios)
        .filter(([, v]) => v)
        .map(([k, v]) => `${CAMPOS_CRM[k] ?? k.replace(/_/g, ' ')}: ${v}`)
        .join(', ');
      const deOtra = otra && typeof otra === 'object' ? [otra.nombre, otra.apellido].filter(Boolean).join(' ') || 'otra persona' : '';
      const tercero = deOtra ? ` Anotaría a ${deOtra} en una nota, sin cambiar la ficha del cliente.` : '';
      return datos || !tercero ? `Registraría en el CRM${datos ? ` — ${datos}` : ''}.${tercero}` : tercero.trim();
    }
    case 'registrar_ficha_postulacion_completada':
      return 'Movería la negociación a «Pendiente de Firma»: la persona dice que completó la ficha de postulación.';
    case 'enviar_informacion_por_correo':
      return `Enviaría al correo de la persona la información de ${input?.programa ?? 'su programa'}: valor con la beca, formas de pago, próximo ingreso y brochure (en la prueba no sale ningún correo).`;
    case 'escalar_a_humano':
      return `Derivaría el caso a una persona${input?.motivo ? ` («${input.motivo}»)` : ''}. Es interno: el cliente no se entera.`;
    case 'consultar_estado_estudiante':
      return 'Consultaría en el CRM si es estudiante (en la prueba se responde que no figura).';
    default:
      return `Usaría «${nombre}», que no se puede probar acá.`;
  }
}

/** Lo que escribió la persona en los turnos anteriores (para saber si mencionó el programa internacional). */
function textosDelCliente(historial: any[]): string[] {
  return historial.filter((m) => m?.role === 'user' && typeof m.content === 'string').map((m) => m.content as string);
}

/** Un turno de la conversación de prueba. `historial` son los mensajes de turnos anteriores tal como
 *  los devolvió esta misma función: así el bot recuerda lo que consultó antes, como en la real.
 *
 *  El modo internacional (core/internacional.ts) entra como en la real: si la conversación menciona una
 *  de sus palabras. `internacional: true` lo fuerza, para probar a quien escribe desde uno de sus países.
 *  `asesor` simula una negociación con asesor a cargo (su nombre, su cargo y su ficha de postulación),
 *  como el bloque que la real arma desde el CRM: el bot habla como esa persona y el primer mensaje se
 *  presenta con su nombre, igual que en la real (core/presentacion.ts). Sin él, la prueba es la de un
 *  visitante nuevo. */
export async function simularTurno(
  historial: any[],
  mensaje: string,
  opts: {
    internacional?: boolean;
    asesor?: { nombre: string; email?: string; telefono?: string; formulario?: string; cargo?: string };
    /** Prueba A/B del primer mensaje del modo internacional (core/pruebaPrimerMensaje.ts). */
    variantePrimerMensaje?: 'A' | 'B';
  } = {},
): Promise<{ texto: string; historial: any[]; herramientas: HerramientaUsada[]; internacional: boolean; fueraDeTema?: boolean }> {
  const messages = [...historial, { role: 'user', content: mensaje }];
  const inicioTurno = messages.length;
  const ficha = fichaInternacional();
  const internacional =
    !!ficha && (!!opts.internacional || [mensaje, ...textosDelCliente(historial)].some((t) => mencionaPalabraInternacional(t)));
  const herramientas: HerramientaUsada[] = [];
  const exec = async (nombre: string, input: any) => {
    const r = await ejecutar(nombre, input, mensaje, internacional);
    herramientas.push({
      nombre,
      descripcion: internacional && nombre === 'escalar_a_humano' ? describirAvisoInternacional(input) : describir(nombre, input, r),
      simulada: !SOLO_LECTURA.has(nombre),
    });
    return r;
  };
  const base = ficha && internacional ? perfilInternacional(WHATSAPP_PROFILE, ficha) : WHATSAPP_PROFILE;
  const conAsesor = marca.sePresentaComoAsesor && !internacional && opts.asesor ? opts.asesor : null;
  // Igual que en la conversación real (ai/agentLoop.ts): sin ficha propia, la del equipo.
  const fichaDelEquipo = !internacional && !conAsesor?.formulario ? fichaParaElTurno(conAsesor) : undefined;
  const perfil = {
    ...base,
    systemPrompt:
      base.systemPrompt +
      (conAsesor ? bloqueIdentidad(conAsesor, historial.length === 0) : '') +
      (fichaDelEquipo ? bloqueFichaDelEquipo(fichaDelEquipo) : '') +
      // Igual que en ai/agentLoop.ts: el modo internacional conserva el idioma que venía ante un mensaje corto;
      // Carver, español siempre salvo a quien escribe en inglés.
      bloqueIdioma(
        internacional
          ? idiomaInternacional(mensaje, textosDelCliente(historial).reverse())
          : marca.respondeSoloEnEspanol
            ? idiomaCarver(mensaje)
            : detectarIdioma(mensaje),
      ) +
      (marca.respaldaPromesas && !internacional ? bloqueMomento() : '') +
      // Igual que en la conversación real (ai/agentLoop.ts): un mensaje de riesgo no se responde vendiendo.
      (marca.protocoloRiesgo && !internacional && mensajeDeRiesgo(mensaje) ? BLOQUE_RIESGO : '') +
      (internacional ? bloqueNoRepetirPreguntaPorTrabajo(historial) : '') +
      (internacional && opts.variantePrimerMensaje === 'B' && historial.length === 0 ? BLOQUE_PRIMER_MENSAJE_B : ''),
  };
  const { text: textoModelo, messages: finales } = await runConversation({ profile: perfil, auditId: 'simulacion', simulacion: true }, messages, exec);
  // Igual que en la real (ai/agentLoop.ts): la marca de «fuera de tema» no la lee nadie.
  const marcado = internacional ? separarFueraDeTema(textoModelo) : { texto: textoModelo, fuera: false };
  const text = marcado.texto;
  let texto = marca.guardRespuesta
    ? await aplicarGuardian(text, {
        mensajeCliente: mensaje,
        history: historial,
        mensajesDelTurno: finales.slice(inicioTurno),
        simulacion: true,
        urlsDelAsesor:
          ficha && internacional
            ? urlsPermitidasInternacional(ficha)
            : [...(conAsesor?.formulario ? [conAsesor.formulario] : []), ...(fichaDelEquipo ? [fichaDelEquipo] : [])],
        internacional,
      })
    : text;
  if (conAsesor && historial.length === 0) {
    texto = asegurarPresentacion(texto, conAsesor.nombre, marca.organizacion, undefined, conAsesor.cargo);
  }
  if (texto !== textoModelo && !(marcado.fuera && !texto.trim())) reemplazarUltimaRespuesta(finales, texto);
  return { texto, historial: finales, herramientas, internacional, fueraDeTema: marcado.fuera };
}

function describirAvisoInternacional(input: any): string {
  return `Le consultaría a quien revisa el programa internacional por el chat privado del bot, sin entregar el chat${input?.motivo ? `: «${input.motivo}»` : ''}. La respuesta le llegaría a la persona por el bot.`;
}
