import { anthropic, CLASSIFIER } from './client';
import { getHistory, setHistory } from './memory';
import { transcript } from './briefing';
import { getSession, traspasoVigente } from '../session';
import { asesoresDisponibles, proximoFueraDeHorario } from '../core/horarioAsesores';
import { marca } from '../marca';
import { guardarRespuesta, detectarTuteo, detectarUsted, detectarVoseo } from '../core/guardRespuesta';
import { URLS_OFICIALES_CARVER } from '../core/promptObjeciones';
import { callBitrix } from '../bitrix/client';
import { getRedisClient, getJson, setJson, kvDel } from '../store/kv';
import { getState } from '../store';
import { config } from '../config';
import { horarios } from '../core/ajustes';
import { recordTokens, inc } from '../obs/metrics';
import { audit } from '../obs/audit';
import { log } from '../log';
import { asignarAsesorPorTurno, derivarAResponsableFijo } from '../crm/asignacionAsesores';
import { derivacionYaGestionada } from '../crm/embudos';
import { estaExcluido, pideNoMolestar, prometioNoEscribir } from '../crm/exclusion';
import { programaFueraDeOferta, esTipoComercializable } from '../core/oferta';
import { matchProgramaCarver } from '../core/condicionesCarver';
import { RIESGO_KEY } from '../core/riesgo';
import { asesorSinBotACargo } from '../crm/asesorSinBot';
import { listaBlancaActiva, puedeResponder } from '../core/listaBlanca';
import type { Auth } from '../store';
import { vigilarDerivacion, barrerVigilanciaDerivaciones } from '../crm/vigilanciaDerivaciones';
import { primaryEntity, type CrmEntities } from '../crm/entities';
import { getIdentidadAsesor } from '../crm/directory';
import { respuestaAPlantilla } from '../core/ecos';
import { preguntaPorTrabajo } from '../core/preguntasRepetidas';
import { soloMensajeDelAnuncio } from '../core/ruidoInternacional';
import { avisarInteresadoParado } from '../core/consultasInternacionales';
import { clienteEscribeEnIngles, pasarRecordatorioAlIngles } from './recordatorioIngles';

// Seguimiento automático (WhatsApp/Open Lines) en 3 etapas, si el bot respondió y el cliente quedó
// en silencio — las TRES ancladas a la MISMA última respuesta del bot (no una después de la otra):
//  1) A las SEGUIMIENTO_HORAS (ej. 3h): se le manda UN mensaje de seguimiento (generado por IA a
//     partir de la propia conversación) — ver barrerSeguimientosVencidos.
//  2) A las SEGUIMIENTO_TRANSFERENCIA_HORAS (más tarde, ej. 4h): si el cliente SIGUE sin responder
//     (ni siquiera al recordatorio), se deriva el lead al asesor asignado por turno + se crea una
//     tarea — ver barrerTransferenciasVencidas. NO es una transferencia urgente (no se silencia al
//     bot ni se toma la sesión de Open Lines): es solo para que un humano pueda contactarlo temprano
//     por su cuenta; si el cliente vuelve a escribir, el bot le sigue respondiendo normal.
//  3) A las SEGUIMIENTO_SEGUNDO_HORAS (ej. 10h): ÚLTIMO recordatorio por IA, con otro tono (cierra
//     dejando la puerta abierta en vez de volver a preguntar lo mismo) — ver
//     barrerSegundosRecordatoriosVencidos. Va después de la derivación a propósito: el asesor ya
//     tiene el lead, pero el bot le da una última oportunidad de retomar por su cuenta.
// Si el cliente responde en cualquier momento, botEvents.ts vuelve a llamar a programarSeguimiento
// tras la respuesta del bot, lo que reprograma (o cancela, ver más abajo) ambas etapas desde cero.
//
// Se agenda con 3 ZSETs en Redis (dialogId -> vencimiento) que un barrido periódico recorre — mismo
// patrón que store/db.ts:startRetentionSweep. Solo WhatsApp: es el único canal donde el bot puede
// escribirle a alguien por iniciativa propia (Web Chat/Instagram/Messenger no tienen una forma de
// "empujar" un mensaje al visitante fuera de una respuesta), y el único con deals reales a los que
// asignar un asesor por turno.
//
// SECUENCIA POR ETAPAS (SEGUIMIENTO_ETAPAS_HORAS; Carver desde el 03-11-2026). En vez de los dos
// recordatorios fijos, N mensajes: el primero retoma el hilo, los del medio buscan una respuesta
// fácil (sí, no, una palabra) y el último cierra con el WhatsApp y el correo del asesor a cargo, para
// que si después lo contacta por fuera no le escriba un desconocido. Cada chat tiene UN solo paso
// pendiente a la vez (PASOS_KEY) y su plan guardado (PLAN_KEY): dos pasos no pueden dispararse en el
// mismo barrido, que es como llegaban dos recordatorios con un minuto de diferencia.

const DUE_KEY = 'seguimiento:due';
const SEGUNDO_KEY = 'seguimiento:segundo:due';
const TRANSFER_KEY = 'seguimiento:transferencia:due';
const ENTITIES_TTL_SEC = 2 * 24 * 3600; // cubre holgado el plazo de la transferencia (la única etapa que los usa)
const TIMEZONE = 'America/Santiago';

const ENTITIES_KEY = (dialogId: string) => `seguimiento:entidades:${dialogId}`;
// Instantánea de la conversación al programar la secuencia. La memoria del chat (ai/memory.ts) vence
// a las 6 h y el último recordatorio se programa a las 10: sin esta copia lo encontraba vacía y se
// descartaba EN SILENCIO. En el piloto de Carver se enviaron 100+ primeros recordatorios y CERO
// segundos (logs del 10 al 13 de octubre de 2026), aunque el segundo estaba configurado.
const SNAPSHOT_KEY = (dialogId: string) => `seguimiento:snapshot:${dialogId}`;
const SNAPSHOT_TTL_SEC = 2 * 24 * 3600;
// Último recordatorio enviado, para saber si la persona RESPONDIÓ a él (no basta con haberlo enviado).
const ULTIMO_KEY = (dialogId: string) => `seguimiento:ultimo:${dialogId}`;
// Envíos proactivos de las últimas 24 h, para el tope diario.
const ENVIADOS_KEY = (dialogId: string) => `seguimiento:enviados:${dialogId}`;
// WhatsApp solo admite mensajes libres dentro de las 24 h desde el último mensaje del cliente. Se deja
// margen: un recordatorio que sale después no llega, aunque Bitrix lo acepte.
const VENTANA_WHATSAPP_MS = 23.5 * 3600_000;

const PASOS_KEY = 'seguimiento:pasos:due';
const PLAN_KEY = (dialogId: string) => `seguimiento:plan:${dialogId}`;
const PLAN_TTL_SEC = 2 * 24 * 3600;
// Entre dos recordatorios de la secuencia, como mínimo. Cuando la noche corre varios a la mañana,
// sin esto saldrían todos juntos a las 9:00.
const SEPARACION_MIN_MS = 2 * 3600_000;
// Si la noche ya corrió un recordatorio a la mañana, los que siguen van más separados: con 2 h, a quien
// escribió de madrugada le llegaban cuatro entre las 9:05 y las 15:05 (chat 1661001, 08-12-2026).
export const SEPARACION_TRAS_LA_NOCHE_MS = 4 * 3600_000;

type Snapshot = { transcript: string; clienteAt: number; sesion: string | null };
/** `id` es el instante en que se programó: distingue esta secuencia de la que la reemplace si el
 *  cliente responde mientras un paso se está enviando. */
type Plan = { id: number; pasos: number[]; siguiente: number; intl?: true };

// Modo internacional (piloto de India): la secuencia va en inglés y en la hora de la persona.
const TIMEZONE_INTERNACIONAL = 'Asia/Kolkata';
type TipoRecordatorio = 'primero' | 'intermedio' | 'cierre';

function tipoDeEtapa(etapa: number, total: number): TipoRecordatorio {
  if (etapa === 1) return 'primero';
  return etapa >= total ? 'cierre' : 'intermedio';
}

const TONO_SEGUIMIENTO = `Escribe en español de Chile, tratando siempre de "usted" (nunca tuteas ni voseas). No inventes datos ni programas, no uses un saludo formal tipo "Estimado/a", y no empieces con "Oye" ni otras muletillas informales similares ("Ey", "Oiga"). NUNCA uses voseo chileno ("cómo estai", "cachai", "teni") ni jerga de calle: representas a una universidad — cercano pero profesional, como corresponde a una asesora. Devuelve SOLO el mensaje, sin comillas ni explicación.`;

// La identidad del recordatorio sale de la marca. Estaba fija en "Sofía, asesora de Postgrados de la
// Universidad Autónoma de Chile" también para Carver: el seguimiento le hablaba al cliente con otra
// identidad y en el mismo chat nombraba al asesor en tercera persona ("coordinar con Ignacio").
// La reunión de Carver del 02-11-2026 marcó "veo que quedamos en…" como la frase que delata a la IA.
// Lo demás salió de leer 255 recordatorios del 25-10 al 03-11: tuteaban (44), abrían con "Veo que" o
// "Entiendo que" (casi la mitad), afirmaban cosas que no habían pasado ("ya revisé con el área
// académica", "el formulario que le enviamos al correo", un audio que nunca existió) y reprochaban
// el silencio ("varios intentos de contacto sin respuesta de su parte").
// Carver tutea desde el 13-11-2026 (pedido de Ignacio).
const TONO_SEGUIMIENTO_ASESOR =
  `Escribe en ${marca.espanol}, TUTEANDO siempre a la persona (tú; nunca usted ni voseo). Sin saludo formal tipo "Estimado/a", ` +
  'sin negritas, sin enlaces y sin cifras ni costos. Habla directo, como una persona: no empieces con "Veo que", "Noto que" ' +
  'ni "Entiendo que", y nada de fórmulas como "retomando nuestra conversación" o "te escribo para hacer seguimiento". Usa ' +
  'SOLO lo que está en la conversación: no digas que revisaste o consultaste algo, que le enviaste un correo o un ' +
  'formulario, ni que quedan pocos cupos, y no menciones audios ni archivos que no aparezcan en ella. No agregues datos del ' +
  'programa que no estén escritos en la conversación (duración, días u horarios de clase, ritmo de estudio). Nunca le reproches ' +
  'que no ha respondido ni cuentes cuántas veces le escribiste. No marques tu género ("atento", "atenta"). No inventes ' +
  'datos ni programas. Devuelve SOLO el mensaje, sin comillas ni explicación.';

const recordatorios = (n: number) => (n === 1 ? 'UN recordatorio' : `${n} recordatorios`);

// Pedido de Ignacio (11-11-2026): que los seguimientos suenen más humanos. Lo que mostraron los 327
// recordatorios del 09 al 11-11: casi todos eran una pregunta («¿Hay algo específico del programa que
// le gustaría aclarar…?» abría 31), en un mismo chat salió tres veces seguidas «¿Cuál de las tres
// formas de pago…?», y el cierre repetía la frase de ejemplo del prompt («sigo por acá cuando quiera
// retomarlo», 32 de 42). Ahora cada recordatorio del medio tiene un ENFOQUE distinto dentro de la
// misma secuencia, el prompt ya no trae frases entre comillas para copiar, y el código revisa que no
// empiece ni hable igual que los anteriores.

/** Número estable a partir de un texto (FNV-1a): reparte enfoques y variantes sin azar en las pruebas. */
export function semillaDe(texto: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < texto.length; i++) {
    h ^= texto.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  // Mezcla final (la de MurmurHash3): sin ella, textos que solo cambian en la última letra daban
  // números parecidos y casi todos los chats caían en el mismo orden.
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return h >>> 0;
}

/** Formas que puede tomar un recordatorio del medio. En una misma secuencia no se repite ninguna. */
const ENFOQUES_MEDIO = [
  {
    id: 'pregunta',
    texto: 'Haz UNA pregunta corta y concreta sobre lo que quedó pendiente en la conversación, que se conteste con sí, no o una palabra.',
  },
  {
    id: 'opciones',
    texto: 'Ofrécele elegir entre dos cosas concretas que puedes hacer por ella, sacadas de la conversación (por ejemplo, contarle los requisitos o las fechas del próximo ingreso), en una sola pregunta del tipo "¿prefieres… o…?".',
  },
  {
    id: 'dato',
    // En la simulación del 11-11 el modelo agregó «dura dos años» y «clases dos noches a la semana»,
    // que nadie había dicho: el dato tiene que salir de lo que el bot ya escribió.
    texto: 'Retoma con otras palabras UN dato que TÚ YA le diste en la conversación y que le sirva para decidir, como lo comentaría una persona de pasada, y termina con una invitación corta a escribirte. NO agregues datos nuevos: nada de duración, días, horarios, horas de clase ni ritmo de estudio que no estén escritos arriba. Este mensaje NO es una pregunta, o lleva a lo más una muy breve al final.',
  },
  {
    id: 'ofrecer',
    texto: 'Ofrécele hacer UNA cosa concreta que le ahorre trabajo (explicarle en dos líneas cómo postular, contarle qué documentos necesita o resolverle la duda que quedó), dicho como un ofrecimiento amable, no como una pregunta de encuesta. SOLO lo ofreces: no des la información en este mensaje (no enumeres requisitos, documentos ni fechas).',
  },
] as const;

/** Intenciones posibles del último mensaje; se elige una por secuencia. */
const ENFOQUES_CIERRE = [
  'reconoce en pocas palabras que puede no ser el momento o que anda con poco tiempo, y deja claro que puede escribirte cuando le acomode',
  'agradécele el interés en el programa y deja claro que puede escribirte cuando quiera, sin presión',
  'recuérdale en una frase qué pueden hacer juntos cuando retome (por ejemplo, ver la postulación o resolver la duda que quedó), sin apuro',
] as const;

/** El enfoque del recordatorio del medio número `etapa` (2, 3, 4…): una permutación por secuencia, así
 *  que dos recordatorios seguidos nunca tienen la misma forma. */
export function enfoqueDelMedio(semilla: string, etapa: number): (typeof ENFOQUES_MEDIO)[number] {
  const orden = ENFOQUES_MEDIO.map((e, i) => ({ e, k: semillaDe(`${semilla}:${i}`) })).sort((a, b) => a.k - b.k);
  return orden[(etapa - 2 + orden.length) % orden.length].e;
}

const enfoqueDeCierre = (semilla: string) => ENFOQUES_CIERRE[semillaDe(`${semilla}:cierre`) % ENFOQUES_CIERRE.length];

// Frases que delatan una plantilla: salieron decenas de veces en tres días. «Quería dejarle saber»
// (calco del inglés) y «apetecer» (de España) salieron en la simulación del 11-11.
const FRASES_GASTADAS =
  /hay algo (espec[ií]fico|en particular)|(le|te) gustar[ií]a (aclarar|resolver)|se (ajusta|acomoda|adapta) mejor a (su|tu) situaci[oó]n|cuando (usted )?quieras? retomarlo|quer[ií]a dejar(le|lo|la|te)? saber|\bapetezc\w*|\bapetec\w*/i;

const NUMEROS: Record<string, string> = { un: '1', una: '1', uno: '1', dos: '2', tres: '3', cuatro: '4', cinco: '5', seis: '6', siete: '7', ocho: '8', nueve: '9', diez: '10', doce: '12' };
const DATO_CON_MEDIDA = /\b(\d+|un|una|uno|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|doce)\s+(a[nñ]os?|semestres?|meses|mes|semanas?|noches?|d[ií]as?|horas?)\b/gi;
// También requisitos que nadie mencionó: en la simulación salió «un ensayo corto sobre por qué quiere
// estudiar la maestría».
const AFIRMACIONES_DE_RITMO =
  /a su (propio )?ritmo|sin horarios? fijos?|la mayor[ií]a de (nuestros|los) estudiantes|(noches|d[ií]as) a la semana|carga (de trabajo|horaria|semanal)|horas (a la semana|semanales|de dedicaci[oó]n)|me encargo de|grabad[ao]s?|ensayo|carta de (motivaci[oó]n|recomendaci[oó]n)|entrevista|t[ií]tulo de (grado|bachiller)|c[eé]dula|pasaporte|certificado de notas|curr[ií]culum/i;

/** Datos del programa que el recordatorio agrega y que no están en la conversación: la duración, los
 *  días u horas de clase, «a su ritmo». El recordatorio no consulta nada, así que solo puede repetir. */
export function datosQueNoEstan(texto: string, conversacion: string): string[] {
  const conv = conversacion.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
  const aNumero = (s: string) => s.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/\b(un|una|uno|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|doce)\b/g, (w) => NUMEROS[w] ?? w);
  const convNum = aNumero(conv);
  const p: string[] = [];
  for (const m of texto.matchAll(DATO_CON_MEDIDA)) {
    const [cant, unidad] = aNumero(m[0]).split(/\s+/);
    const raiz = unidad.slice(0, 3);
    if (!new RegExp(`\\b${cant}\\s+${raiz}`).test(convNum)) p.push(`dice «${m[0]}», que no está en la conversación`);
  }
  const ritmo = AFIRMACIONES_DE_RITMO.exec(texto);
  if (ritmo && !conv.includes(ritmo[0].toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, ''))) {
    p.push(`dice «${ritmo[0]}», que no está en la conversación`);
  }
  // Un mes que nadie nombró: «cómo podría comenzar en febrero», y no hay inicio en febrero (chat
  // 1045696, 12-11-2026). Las fechas salen del calendario y el recordatorio no lo consulta.
  for (const m of texto.matchAll(/\b(enero|febrero|marzo|abril|mayo|junio|julio|agosto|septiembre|setiembre|octubre|noviembre|diciembre)\b/gi)) {
    if (!new RegExp(`\\b${m[1].toLowerCase()}\\b`).test(conv)) {
      p.push(`nombra «${m[1]}», un mes que no está en la conversación`);
      break;
    }
  }
  return p.length ? [`${p.join('; ')}: usa solo lo que ya se dijo`] : [];
}

const normalizarPalabras = (s: string) =>
  s
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9ñ\s]/g, ' ')
    .split(/\s+/)
    .filter(Boolean);

// El nombre del programa se repite con razón en todos: no cuenta como frase copiada.
const sinNombresDePrograma = (s: string) =>
  s.replace(/\b(Maestr[ií]a|Licenciatura|Diplomado|Doctorado|MBA)\b(\s+(en|de|y|del|la|las|los)?\s*[A-ZÁÉÍÓÚÑ][\p{L}]*)*/gu, ' ');

/** Lo que hace que un recordatorio suene igual a los anteriores, explicado para pedirlo de nuevo.
 *  `anteriores` son los mensajes del bot en la conversación, del más antiguo al más reciente. */
export function repiteLoAnterior(texto: string, anteriores: string[]): string[] {
  const p: string[] = [];
  const { igual, copiada } = coincidenciasConAnteriores(texto, anteriores);
  if (igual) p.push(`empieza igual que un mensaje que ya le enviaste («${igual.slice(0, 60)}»); empieza de otra forma`);
  const gastada = FRASES_GASTADAS.exec(texto);
  if (gastada) p.push(`usa la frase gastada «${gastada[0]}»; dilo con otras palabras`);
  // «¿Sigue interesado…?» salió 12 veces en tres días: no se sabe si la persona es hombre o mujer.
  const genero = /\b(est[aá]s?|sigues?|sigas?|quedas?|qued[oó]|quedaste|se sienta|te sientas|est[eé]s?) (interesad|list|segur|convencid|decidid)[oa]s?\b/i.exec(texto);
  if (genero) p.push(`dice «${genero[0]}», que le asigna un género a la persona; usa "te interesa", "cuando puedas" o algo neutro`);
  if (copiada) p.push(`repite una frase de un mensaje anterior («${copiada}»)`);
  return p;
}

/** Si el texto empieza con las mismas tres palabras que un mensaje anterior (`igual`: ese mensaje) o
 *  copia cinco palabras seguidas de alguno (`copiada`: esas palabras). Sirve en cualquier idioma con
 *  alfabeto latino. */
function coincidenciasConAnteriores(texto: string, anteriores: string[]): { igual?: string; copiada?: string } {
  const inicio = (s: string) => normalizarPalabras(s).slice(0, 3).join(' ');
  const propio = inicio(texto);
  const igual = propio.split(' ').length === 3 ? anteriores.find((a) => inicio(a) === propio) : undefined;
  const grams = (s: string) => {
    const w = normalizarPalabras(sinNombresDePrograma(s));
    const g = new Set<string>();
    for (let i = 0; i + 5 <= w.length; i++) g.add(w.slice(i, i + 5).join(' '));
    return g;
  };
  const propios = grams(texto);
  let copiada: string | undefined;
  for (const a of anteriores) {
    copiada = [...grams(a)].find((g) => propios.has(g));
    if (copiada) break;
  }
  return { igual, copiada };
}

// Herramientas y marcas que el recordatorio del modo internacional podría nombrar sin que estén en la
// conversación: «the no-code path uses tools like Zapier and Make» (simulación del 16-11; el programa
// usa otras). El recordatorio no consulta la ficha, así que solo puede repetir lo ya dicho.
const HERRAMIENTAS = /\b(zapier|make\.com|n8n|power automate|power bi|langchain|llamaindex|bedrock|aws|azure|openai|chatgpt|gemini|copilot|tableau|coursera|google|ibm|deeplearning\.ai|python|excel|sql)\b/gi;

/** Herramientas o marcas que el texto nombra y la conversación no, explicado en inglés. */
export function herramientasQueNoEstan(texto: string, conversacion: string): string[] {
  const conv = conversacion.toLowerCase();
  const faltan = [...new Set([...texto.matchAll(HERRAMIENTAS)].map((m) => m[0].toLowerCase()))].filter((h) => !conv.includes(h));
  // «Make» solo cuenta junto a otra herramienta: «Make sure…» es otra cosa.
  if (/\bMake\b(?=\s*(,|and|or|\)))|(,|and|or)\s*\bMake\b/.test(texto) && !/\bmake\b(?=\s*(,|and|or|\)))/i.test(conversacion)) faltan.push('make');
  // Afirmaciones sobre el programa que no se dijeron (simulación del 16-11): «para inscribirse basta un
  // formulario» (no hay formulario) y «a tu propio ritmo» (las clases son en vivo, con día y hora).
  for (const [re, dato] of [
    [/\bform\b/i, 'a form'],
    [/\b(own|your) pace\b|\bon your (own )?(schedule|time)\b|\bchoose when\b|\bwhenever (they|it) suits? you\b/i, 'that they learn at their own pace'],
  ] as const) {
    if (re.test(texto) && !re.test(conversacion)) faltan.push(dato);
  }
  return faltan.length ? [`it mentions ${faltan.join(', ')}, which the conversation does not; only repeat what was said`] : [];
}

/** Lo mismo que repiteLoAnterior, explicado en inglés para el modo internacional. */
export function repiteLoAnteriorInternacional(texto: string, anteriores: string[]): string[] {
  const { igual, copiada } = coincidenciasConAnteriores(texto, anteriores);
  const p: string[] = [];
  if (igual) p.push(`it starts like a message you already sent («${igual.slice(0, 60)}»); start differently`);
  if (copiada) p.push(`it repeats a phrase from an earlier message («${copiada}»)`);
  return p;
}

/** Los recordatorios de esta secuencia que ya salieron: los últimos `etapa - 1` mensajes del bot,
 *  porque la persona no ha escrito desde entonces. */
const yaEnviadosEnLaSecuencia = (previas: string[], etapa: number) => (etapa > 1 ? previas.slice(-(etapa - 1)) : []);

/** Lo que un recordatorio no puede decir, explicado para pedírselo al modelo de nuevo. Vacío si está
 *  bien. El prompt ya lo prohíbe; esto lo comprueba, porque en una semana se escapó igual. */
export function problemasDelRecordatorio(texto: string): string[] {
  const t = texto.trim();
  const p: string[] = [];
  if (marca.trato === 'tu' ? detectarUsted(t).length : detectarTuteo(t).length) {
    p.push(marca.trato === 'tu' ? 'trata de "usted"; hay que tutear' : 'tutea; hay que tratar de "usted"');
  }
  // Voseo: 306 de 1.665 recordatorios entre el 17 y el 24-11-2026 («podés», «querés», «escribime»).
  if (marca.trato === 'tu' && detectarVoseo(t).length) {
    p.push('usa voseo («podés», «querés», «escribime»); tutea con tú: «puedes», «quieres», «escríbeme»');
  }
  if (/^\W*(veo|noto|entiendo) que\b/i.test(t)) p.push('empieza con "Veo que", "Noto que" o "Entiendo que"');
  // Revisión de los chats de los anuncios (09-12-2026): «cuando tengas las notas, me avisan» (plural, a
  // una sola persona) y «Revisé el brochure que te envié» (el bot no revisa nada entre un mensaje y otro).
  if (marca.trato === 'tu' && /\b(me|nos) (avisan|escriben|cuentan|confirman|dicen|comentan)\b/i.test(t)) {
    p.push('habla en plural («me avisan»); es una sola persona: «me avisas», «me escribes»');
  }
  // «Revisé» con tilde (primera persona); «Revise el programa» es otra cosa. Sin \b al final: en
  // JavaScript \b no trata la «é» como letra.
  if (/(^|[^a-záéíóúñ])revisé(?![a-záéíóúñ])|\b(estuve|estaba) revisando\b|\bvolv[ií] a revisar\b/i.test(t)) {
    p.push('dice que revisó algo; es un recordatorio: no cuentes lo que hiciste, retoma la conversación');
  }
  if (/\b(el|la) cliente\b|aqu[ií] (va|est[aá]) (el|un) (mensaje|seguimiento)|mensaje de seguimiento|seguimiento:/i.test(t)) {
    p.push('habla de la persona en tercera persona o deja ver instrucciones internas');
  }
  // Razonamiento interno que llegó al cliente: «No hay mensaje que escribir. Francisca pidió no ser
  // contactada…» (chat 1612515) y «Ahí va el mensaje:» (chat 1319127). 17–24-11-2026.
  if (/\bno hay (ning[uú]n )?(mensaje|recordatorio)\b|\bpidi[oó] no ser contactad|\bno (corresponde|debo|voy a) (enviar|escribir|mandar)\b|\b(ah[ií]|ac[aá]|aqu[ií]) va (el|un|tu|otro) (mensaje|recordatorio)\b/i.test(t)) {
    p.push('deja ver razonamiento o instrucciones internas');
  }
  // Un recordatorio no responde a nadie: «Tienes razón, disculpa. Aquí va de nuevo:», «Perfecto, revisé y
  // tienes razón» salieron sin que la persona hubiera reclamado nada (chats 1620727, 1617181, 1623211).
  if (
    /^\W*(tienes raz[oó]n|disc[uú]lpame|disculpa|perd[oó]n|lamento)\b/i.test(t) ||
    /\baqu[ií] va de nuevo\b|\bde nuevo:\s*$|\brevis[eé] la conversaci[oó]n\b|\b(perfecto|claro),? (revis[eé]|tienes raz[oó]n)\b|\bsi,? tienes raz[oó]n\b/i.test(t)
  ) {
    p.push('suena a respuesta a algo que la persona no dijo; es un recordatorio: no pidas disculpas ni confirmes nada');
  }
  // Un texto que termina en «:» anuncia algo que no trae («Aquí va:», «Te dejo el detalle:»).
  if (/:\s*$/.test(t)) p.push('termina en dos puntos: anuncia algo que no trae');
  // Prometen contenido que un recordatorio no puede adjuntar: «te dejo el detalle», «aquí está el
  // desglose», «te paso el paso a paso» (más de 30 chats del 17 al 24-11-2026; chat 1613101: «No me
  // llegó ningún link»). Ofrecerlo con una pregunta o con un «si quieres» sí vale.
  const promesaVacia = t
    .split(/(?<=[.!?])\s+|\n+/)
    .find(
      (f) =>
        !/\?/.test(f) &&
        !/^\W*si\b|\b(si|cuando) (quieres|prefieres|te sirve|te interesa|gustas|necesitas|puedas|tengas)\b/i.test(f) &&
        // El correo y el teléfono sí se pueden dejar escritos: es la línea de contacto del cierre.
        /\b(te|le) (dejo|paso|comparto|adjunto|mando|env[ií]o) (?!(?:mi|nuestro|nuestra|el) (?:correo|whatsapp|tel[eé]fono|contacto|n[uú]mero|mail))(el|la|los|las|un|una|unos|unas|este|esta|mi|nuestro|nuestra|tu|su)\b|\b(aqu[ií]|ac[aá]|ah[ií]) (est[aá]|tienes|va|te dejo)(?![a-záéíóúñ])/i.test(f),
    );
  if (promesaVacia) p.push('promete algo que no incluye («te dejo…», «aquí está…»): un recordatorio no adjunta nada; haz una pregunta u ofrécelo con «si quieres»');
  if (
    /\b(revis[eé]|consult[eé]|verifiqu[eé]) con\b|tengo la informaci[oó]n lista|(le|te) (enviamos|envi[eé]|mandamos|mand[eé])\b[^.?!]{0,40}\b(correo|formulario)|se est[aá]n (completando|agotando)|(pocos|[uú]ltimos) cupos|cupos[^.?!]{0,25}\blimitad|\baudio\b/i.test(t)
  ) {
    p.push('afirma algo que no está en la conversación');
  }
  // Gestiones que nunca ocurrieron: «Como le prometí, le confirmo que hablé con admisión… no tenemos
  // casos documentados» (chat 1584077, 08-11-2026). El recordatorio no habla con nadie.
  // «Le tengo la respuesta sobre dónde consultar el programa», sin que nadie hubiera respondido
  // (chat 1587709, 10-11-2026).
  if (/\bhabl[eé] con\b|\bme (confirmaron|dijeron|indicaron|informaron)\b|\b(le|te) confirmo que\b|\bcomo (le|te) promet[ií]\b|\bya (lo )?(confirm[eé]|consult[eé]|averig[uü][eé]|gestion[eé])\b|\b((le|te) )?(tengo|traigo) (la|una|su|tu) respuesta\b|\btengo (novedades|noticias)\b/i.test(t)) {
    p.push('dice que consultó o confirmó algo con alguien, o que ya tiene la respuesta, y eso no pasó');
  }
  // Más gestiones que nadie hizo (17–24-11-2026): «ya procesé tu solicitud de eliminación» (1621051), «ya
  // confirmamos tu matrícula» (1611639), «revisé tu perfil» (1621759), «vi que descargaste el brochure»
  // (1615255), «el equipo me confirmó que…» (1614275), «ya debería estar visible» (698117). Y llamadas
  // que el bot no puede hacer (1622425, 1621459): «¿te llamo el lunes?».
  if (
    /\bya (te |lo |la )?(proces[eé]|registr[eé]|actualic[eé]|agend[eé]|coordin[eé])(?![a-záéíóúñ])|\bya (confirmamos|procesamos|registramos|recibimos|revisamos|gestionamos|validamos)\b|\bacabo de (revisar|hablar|confirmar|verificar|consultar)\b|\bvi que (descargaste|escribiste|abriste|revisaste|completaste|respondiste)\b|\brevis[eé] (tu|su) (perfil|solicitud|caso|ficha)\b|\bya (debe|deber[ií]a|deber[ií]as) (estar|haber|ver)\b|\bel equipo (me )?(confirm[oó]|indic[oó]|dijo|avis[oó]|respondi[oó])(?![a-záéíóúñ])|\bvoy a (contactar|llamar|hablar con|consultar|escalar)\b|\b(te|le) (llamo|llamar[eé]|voy a llamar)(?![a-záéíóúñ])|\bllamarte\b|\b(agendar|coordinar)(te)? (una )?(llamada|cita)\b|\bagendamos (una )?(llamada|cita)\b|\bya (est[aá]|qued[oó]) (confirmad|registrad|aprobad|validad)/i.test(
      t,
    )
  ) {
    p.push('dice que hizo una gestión, una llamada o una confirmación que no ocurrió, o promete llamar; el recordatorio no gestiona nada ni llama');
  }
  // Dice tener algo a mano que no entrega, o promete hacerlo «ahora»: «Ya tengo el enlace de tu ficha»
  // (chat 1112243, que nunca la recibió), «Te preparo el enlace de pago ahora mismo» (1561653), «Te
  // confirmo en un momento si el correo llegó» (1611639). El recordatorio es un solo mensaje: no hay
  // un «ahora» ni un «en un momento» detrás.
  if (
    /\b(ya )?(te )?(tengo|tenemos) (el|la|los|las|un|una|tu|tus) (enlace|link|ficha|formulario|brochure|detalle|plan|desglose|informaci[oó]n|documento|respuesta|datos)\b|\b(te|le) (preparo|armo|consigo|busco|gestiono|averiguo|verifico|reviso|confirmo|aviso|respondo|paso|mando|env[ií]o)\b[^.?!¿]{0,30}\b(ahora mismo|ahorita|enseguida|en un momento|en unos minutos|en breve|en un rato)\b/i.test(t)
  ) {
    p.push('dice tener algo a mano que no entrega, o promete hacerlo «ahora» o «en un momento»; un recordatorio es un solo mensaje: pregunta o invita, no prometas');
  }
  // La beca y los requisitos no cambian por país: «¿Cuál es su país de residencia para confirmar si
  // puede acceder a la beca?» salió en tres recordatorios de un mismo chat (1599155, 12-11-2026).
  // Puede ir en dos frases: «¿Cuál es su país de residencia? Así le confirmo los requisitos» (1593681).
  if (/\bpa[ií]s\b[\s\S]{0,100}\b(beca|requisitos)\b|\b(beca|requisitos)\b[\s\S]{0,100}\bpa[ií]s\b/i.test(t)) {
    p.push('hace depender la beca o los requisitos del país, y no dependen del país');
  }
  // La única beca es la del 50 %: «su beca del 90%» salió cuatro veces en un mismo chat (1065861,
  // 10-11-2026). «100% en línea» no es un porcentaje de beca.
  if (marca.catalogo === 'carver') {
    const otro = [...t.matchAll(/(\d{1,3}(?:[.,]\d+)?)\s?(%|por ?ciento)/gi)].find((m) => !['50', '100'].includes(m[1]));
    if (otro) p.push(`dice «${otro[0]}»; el recordatorio no lleva porcentajes (la beca es del 50 %)`);
  }
  // "Sin cifras ni costos" ya está en el prompt; igual salieron "18 cuotas de USD 100" y "una beca para
  // egresados" que no existen en la planilla (chats 1566309 y 1576381).
  // El 50 % de la beca no cuenta: es real y se nombra igual en el chat.
  if (/\bUSD\b|US\$|\$\s?\d|\b\d+\s*cuotas\b/i.test(t)) p.push('da cifras o cuotas; el recordatorio no lleva montos');
  // "El contado tiene un descuento adicional" es cierto (está en la planilla): no se marca.
  if (/beneficio (adicional|especial|exclusivo)|descuento (especial|exclusivo)|beca (para|de) egresad/i.test(t)) {
    p.push('ofrece un beneficio o descuento que no está en la conversación');
  }
  if (marca.catalogo === 'carver') {
    const fuera = programaFueraDeOferta(t, (nombre) => matchProgramaCarver(nombre).some((x) => esTipoComercializable(x.tipo)));
    if (fuera) p.push(`nombra «${fuera}», que no está en la oferta; habla del programa sin nombrarlo`);
  }
  if (/sin respuesta de (su|tu) parte|no (me )?has? respondido|varios intentos|no (hemos|he) tenido respuesta/i.test(t)) p.push('le reprocha que no responde');
  if (/\batent[oa]s?\b/i.test(t)) p.push('marca el género ("atento" o "atenta")');
  // Salió en un cierre real: el modelo dejó «WhatsApp:» y «Correo:» para rellenar (chat 1219149).
  if (/^\s*(whatsapp|correo|tel[eé]fono)\s*:/im.test(t)) p.push('deja etiquetas de contacto como "WhatsApp:" o "Correo:"; el contacto se agrega aparte');
  return p;
}

// Lo que sale si el modelo no logra un recordatorio aceptable en dos intentos: mejor un texto sencillo
// que uno que se sale del trato o inventa. Varios para el medio, para no repetir el mismo dos veces
// seguidas. Solo los usa Carver (con guardRespuesta), que tutea desde el 13-11-2026.
const RECORDATORIO_SEGURO: Record<TipoRecordatorio, string[]> = {
  primero: [
    '¿Pudiste revisar lo que te comenté? Si te quedó alguna duda, te la resuelvo por aquí.',
    'Te escribo por si te quedó alguna duda de lo que conversamos; te la resuelvo por aquí.',
  ],
  intermedio: [
    '¿Sigues con interés en el programa? Con un sí o un no me basta para saber cómo ayudarte.',
    '¿Te sirve que te cuente cuándo cierra la postulación del próximo ciclo?',
    'Si te acomoda, te explico en dos líneas cómo es la postulación.',
    'Cuando tengas un momento, me cuentas qué te falta para decidir y lo vemos.',
  ],
  cierre: [
    'Quizá no es el momento, y está bien; me puedes escribir cuando te acomode.',
    'Gracias por tu interés en el programa. Cuando quieras seguir, me escribes por aquí.',
  ],
};
/** El texto sencillo para cuando el modelo no logra uno aceptable. `evitar`: los mensajes que ya
 *  salieron, para no mandar el mismo dos veces. */
export const recordatorioSeguro = (tipo: TipoRecordatorio, etapa: number, evitar: string[] = []): string => {
  const lista = RECORDATORIO_SEGURO[tipo];
  for (let i = 0; i < lista.length; i++) {
    const t = lista[(etapa + i) % lista.length];
    if (!evitar.includes(t)) return t;
  }
  return lista[etapa % lista.length];
};

/** Lo que un recordatorio del modo internacional no puede decir, en inglés para pedírselo de nuevo al
 *  modelo. Las reglas del modo (core/internacional.ts) más las de cualquier recordatorio: sin montos,
 *  sin urgencia, sin reproches, sin datos que no estén en la conversación. */
export function problemasDelRecordatorioInternacional(texto: string): string[] {
  const t = texto.trim();
  const p: string[] = [];
  // Emojis solo en el saludo, y un recordatorio nunca es el saludo (14-11-2026: una persona leyó los
  // 😊 como burla).
  if (/\p{Extended_Pictographic}/u.test(t)) p.push('it has an emoji; reminders carry no emojis');
  // Se escribe en el idioma de la persona, que en este modo nunca es español: el resto del bot es
  // español y el modelo a veces se va para allá.
  if (/[¿¡ñ]|\b(hola|gracias|usted|puedes|quieres|programa|curso|escr[ií]beme|cuando|tambi[eé]n)\b/i.test(t)) {
    p.push('it is in Spanish; write in the language the person used (English by default)');
  }
  if (/\bUSD\b|US\$|\$\s?\d|₹|\brs\.?\s?\d|\brupees?\b|\binstal+ments?\b|\bEMI\b/i.test(t)) p.push('it gives amounts or instalments; reminders carry no prices');
  if (/\b(degree|diploma|UGC|placement|guaranteed|job guarantee|salary|promotion)\b/i.test(t)) {
    p.push('it mentions a degree, a job, a salary or a guarantee; reminders talk about the programme only');
  }
  if (/\b(seats?|spots?) (are )?(left|filling|limited)|\blimited seats\b|\blast chance\b|\bhurry\b|\bdeadline\b|\bonly today\b|\bdiscount\b|\boffer ends\b/i.test(t)) {
    p.push('it pushes with urgency, seats, deadlines or discounts');
  }
  if (/\b(haven'?t|have not|didn'?t|did not) (heard|replied|responded|answered)|\bno (reply|response)\b|\bseveral (times|messages)\b|\bagain and again\b/i.test(t)) {
    p.push('it reproaches the person for not replying');
  }
  if (/\bthe (client|customer|lead|prospect)\b|\bfollow[- ]up message\b|\bhere(?:'s| is) (the|a|your) (message|reminder)\b/i.test(t)) {
    p.push('it talks about the person in the third person or shows internal instructions');
  }
  // 16-11-2026 (chat1604707): al corregir, el modelo mandó su razonamiento antes del mensaje: «The
  // conversation ended naturally with closure. A follow-up should simply re-engage on what mattered to
  // them… without reproach or internal language. Here's the corrected follow-up: …».
  if (
    /\bfollow[- ]?ups?\b|\bre-?engag\w*|\breproach\w*|\binternal language\b|\bcorrected\b|\brevised (version|message)\b|\bhere(?:'s| is) (the|a|my|your) (corrected|revised|new|updated|improved|final)\b|\bthe conversation (ended|was|is|has)\b|\bwhat mattered to them\b|\b(they|them) (flagged|mentioned|said|asked|wanted)\b/i.test(
      t,
    )
  ) {
    p.push('it describes the conversation or how to write the reminder instead of writing to the person; return only the message itself');
  }
  if (/^\W*(just )?(following up|checking in|i noticed|i see that|i understand that)\b/i.test(t)) {
    p.push('it opens with a stock phrase like "Just following up" or "I noticed"');
  }
  if (/\b(i|we) (checked|confirmed|spoke|talked) with\b|\b(they|the team) (told|confirmed to) me\b|\bi have (the|an) (answer|update)\b/i.test(t)) {
    p.push('it says you checked or confirmed something with someone, and that did not happen');
  }
  if (/\bdear\b|\bsir\b|\bma'?am\b/i.test(t)) p.push('it uses "Dear", "Sir" or "Ma\'am"; keep it warm and simple');
  // 16-11-2026: con «no prices» el modelo entendía que el precio dado antes había sido un error y lo
  // «corregía»: «I realised I shared pricing details that aren't meant for WhatsApp», «I can't provide
  // pricing… like that», y uno contó sus instrucciones en voz alta («the previous message mentions
  // pricing… that I shouldn't have shared based on my instructions»).
  if (
    /\b((i need to|let me|i must|i want to|just to) clarify|i reali[sz]ed?|i shouldn['’]?t have|should not have (shared|said|sent)|not meant for|(can['’]?t|cannot|not able to|unable to) (provide|share|give|discuss) (the )?(pric|payment|scholarship|fee)|transcri\w*|instructions?|previous message|conversation thread|the bot\b|as an ai\b)/i.test(t)
  ) {
    p.push('it comments on or corrects earlier messages, its instructions or what it can share; everything said before was correct, just write the reminder');
  }
  // No hay llamadas en el piloto: todo pasa en este chat.
  if (/\b(a |quick |short |phone |video )?call\b|\bzoom\b|\bgoogle meet\b|\bmeeting\b/i.test(t)) p.push('it offers a call or a meeting; there are none, everything happens in this chat');
  // El saludo ya preguntó a qué se dedica; el recordatorio no vuelve a hacerlo.
  if (preguntaPorTrabajo(t)) {
    p.push('it asks again about their work, field or background; offer a next step instead');
  }
  if (t.length > 400) p.push('it is too long: one or two short sentences');
  // En la simulación del 16-11 ofreció «the detailed syllabus», que no hay cómo enviar.
  if (/\b(send|share|email) (you )?(the |a |our )?(full |detailed |complete )?(syllabus|brochure|course details|curriculum|document|pdf)\b/i.test(t)) {
    p.push('it offers to send a document, syllabus or brochure; you cannot send any');
  }
  // «How the three tracks work» (chat1604697, 16-11): son dos.
  if (/\b(three|four|five|3|4|5) (tracks|paths)\b/i.test(t)) p.push('it gives a wrong number of tracks; do not count or describe them');
  // Inventaba tracks: «one focused on AI tools…, the other on automation strategy» (simulación del 16-11).
  if (/\b(strategy|implementation|management|leadership)\b[^.?!]{0,40}\b(track|path)s?\b|\b(track|path)s?\b[^.?!]{0,80}\b(strategy|implementation|leadership)\b/i.test(t)) {
    p.push('it describes the tracks in a way that is not in the conversation; do not describe them');
  }
  return p;
}

// Lo que sale si el modelo no logra un recordatorio aceptable en el modo internacional.
const RECORDATORIO_SEGURO_INTERNACIONAL: Record<TipoRecordatorio, string[]> = {
  primero: [
    'Did you get a chance to look at what I shared? If any question came up, I can answer it here.',
    'If anything about the programme is still unclear, just ask me here.',
  ],
  intermedio: [
    'Would it help if I explained in two lines how enrolment works?',
    'Is the programme still of interest to you? A simple yes or no helps me know how to help.',
    'Would you like me to tell you which track fits your work best?',
    'Whenever you have a moment, tell me what you would need to decide and we can look at it.',
  ],
  cierre: [
    'Maybe now is not the right time, and that is fine; you can write to me here whenever it suits you.',
    'Thanks for your interest in the programme. Whenever you would like to continue, just write here.',
  ],
};
export const recordatorioSeguroInternacional = (tipo: TipoRecordatorio, etapa: number, evitar: string[] = []): string => {
  const lista = RECORDATORIO_SEGURO_INTERNACIONAL[tipo];
  for (let i = 0; i < lista.length; i++) {
    const t = lista[(etapa + i) % lista.length];
    if (!evitar.includes(t)) return t;
  }
  return lista[etapa % lista.length];
};

/** ¿La persona dijo que no le interesa? Entonces la secuencia se corta. Un "no" suelto no cuenta:
 *  puede ser la respuesta a "¿le quedó alguna duda?". De la respuesta a una plantilla se mira solo
 *  lo que contestó: la plantilla de cierre de admisión trae el botón «Ya no estoy interesado/a» y
 *  quien elegía «Quiero matricularme ahora» parecía un rechazo. */
export function esRechazo(texto: string): boolean {
  const t = (respuestaAPlantilla(texto) ?? texto)
    // Un audio llega con el enlace delante de su transcripción.
    .replace(/\[url=[^\]]*\][^[]*\[\/url\]/gi, ' ')
    .trim()
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '');
  return (
    /\b(ya no me interesa|no me interesa|no estoy interesad|no por ahora|por ahora no|no deseo (continuar|seguir|recibir)|no me (escriban|contacten|molesten|llamen)|dejen de (escribir|enviar)|ya (me matricule|me inscribi|estoy estudiando) en otr)/.test(t) ||
    // «No, no, no, muchas gracias» a secas también es un no (chat 1595887). Con algo más que muestre
    // interés («no gracias, prefiero la licenciatura») no lo es.
    (/^(no[\s,.!]+)+(muchas |mil )?gracias\b/.test(t) && !/prefier|me interesa|quiero|cuanto|cuesta|precio|informaci|\?/.test(t)) ||
    // En inglés, para el modo internacional (piloto de India, 15-11-2026).
    /\b(not interested|no longer interested|not for me|don['’]?t want (it|this|the course|the program)|do not want (it|this))\b/.test(t) ||
    (/^(no[\s,.!]+)+thanks?( you)?\b/.test(t) && !/interest|want|how|price|fee|cost|\?/.test(t)) ||
    // «Not now» es el botón de la plantilla que se manda a India («Yes, I have a question» / «Not now»):
    // el 24-11-2026 cuatro personas lo apretaron y recibieron cuatro recordatorios y un cierre cada una.
    // Solo en mensajes cortos y sin una pregunta o un interés detrás («Not now, how much is it?»).
    (/\b(not (right )?now|not at the moment|abhi nahi|nahi chahiye|interested nahi)\b/.test(t) &&
      t.split(/\s+/).length <= 8 &&
      !/\?|how|price|fee|cost|but|interested in|tell me|detail/.test(t)) ||
    // Bajas escritas que se escapaban entre el 17 y el 24-11-2026, con erratas y a la chilena: «Ya no
    // gracias» (1621633), «Pero no gracias» , «No gracia Ya dije q no» (1613315), «No me entresa
    // gracias» (1621871), «No me mande más mensaje» (1542531), «mejor que no me manden nada»
    // (1622403), «Pueden dejar de mandar tantos mensajes» (1603735), «para que nome manden maa
    // mensaje» (1612515), «X ahora no amiga» (1622425), «hasta aquí quedamos» (1621051), «Esta
    // equivocada» (1623211), «Disculpa me equivoqué de datos» (1616145).
    (REGEX_NO_GRACIAS.test(t) && !CON_INTERES.test(t)) ||
    (REGEX_YA_NO_GRACIAS.test(t) && !CON_INTERES.test(t)) ||
    /\bya (le |les |te )?(dije|dijo|comente|aclare|mencione)\b[^.?!]{0,25}\b(que|q) no\b/.test(t) ||
    /\bno me (entresa|ineresa|intereza)\b|\bninguna? me (interesa|interesan|entresa|ineresa|intereza)\b/.test(t) ||
    /\bme (siguen?|sigue) (enviando|mandando|escribiendo|insistiendo)\b|\bno me (siga|sigan) (insistiendo|escribiendo|enviando|mandando)\b|\bno insist(an|as|a)\b/.test(t) ||
    /\bno ?me (manden|mande|mandes|envien|envie|envies|escriba|escribas|escriban|llame|llames|molestes|contacte|contactes)\b/.test(t) ||
    /\bno me (este|esten|estes) (mandando|enviando|escribiendo|molestando|insistiendo)\b/.test(t) ||
    /\bno (escribir|enviar|mandar|molestar|llamar|contactar)(me|nos)? (mas|nada|mensajes)\b/.test(t) ||
    /\b(x|por|pr) ahora no\b/.test(t) ||
    /\bhasta aqui quedamos\b/.test(t) ||
    // Fastidio por la insistencia: «Qué fastidio» a los recordatorios (chat 1660963, 08-12-2026).
    (t.split(/\s+/).length <= 8 && /\b(que (fastidio|lata|molestia|pesad[oa]s?|insistencia|cansancio|hostigamiento)|ya basta|basta ya|que insistentes?)\b/.test(t)) ||
    (t.split(/\s+/).length <= 8 &&
      /\b(esta|estan) equivocad[oa]s?\b|\bnumero equivocado\b|\bme equivoque\b|\bno soy (esa|la) persona\b|\bpersona equivocada\b|\bwrong (number|person)\b/.test(t)) ||
    // Corto: «No quiero estudiar mucho tiempo, ya tengo 55 años» es una condición, no una baja (1626191).
    (t.split(/\s+/).length <= 8 && /\bno (quiero|queria) (estudiar|nada|continuar|seguir|recibir|mas|informacion|ningun)/.test(t)) ||
    // Una baja explícita también corta: después de «Voy a bloquearlos» salieron cinco recordatorios más
    // (chat 1577067, 06-11-2026).
    pideNoMolestar(t)
  );
}

const GRACIAS = '(?:muchas |mil )?(?:gracias?|garcias?|grasias|grcias|gracais)';
// «No gracias», «Pero no gracias», «Ya no, gracias», con algún «sí», «bueno» o «ok» delante.
const REGEX_NO_GRACIAS = new RegExp(String.raw`^(?:(?:si|bueno|ok|pero|ah|a bueno|hola)[\s,.!]+)*(?:ya[\s,.!]+)?no[\s,.!]+(?:ya[\s,.!]+)?${GRACIAS}\b`);
// «Sí, gracias, pero ya no, ya gracias»: la baja viene después.
const REGEX_YA_NO_GRACIAS = new RegExp(String.raw`\bya no[\s,.!]+(?:ya[\s,.!]+)?${GRACIAS}\b`);
// Con algo que muestre interés detrás, el «no gracias» no es una baja: «no gracias, prefiero la licenciatura».
const CON_INTERES = /prefier|me interesa|quiero|cuanto|cuesta|precio|informaci|\?/;
// Lo que muestra que la persona volvió a hablar del programa después de un no.
const MUESTRA_INTERES = /\?|me interesa|\bquiero\b|cuanto|cuesta|precio|valor|informacion|requisitos|matricul|ficha|beca|cuando|como (funciona|es|puedo|se)|\bprograma\b|maestria|licenciatura|diplomado|brochure/;

// Mensajes que solo cierran la conversación: no dicen nada nuevo sobre el interés de la persona.
const CORTESIA = new Set(
  ('ok okay oki vale listo bueno buena perfecto dale gracias muchas mil igualmente de nada saludos bendiciones chao adios hasta luego pronto buen buenas buenos dia dias tarde tardes noche noches amen igual usted ud a ' +
    // En inglés, para el modo internacional.
    'thanks thank thankyou thx tq ty you welcome bye fine sure noted great nice cool good morning evening night').split(' '),
);

/** ¿El mensaje es solo cortesía («gracias», «ok, igualmente») o un audio que no se pudo transcribir? */
export function esSoloCortesia(mensaje: string): boolean {
  const t = mensaje
    .replace(/\[url=[^\]]*\][^[]*\[\/url\]/gi, ' ')
    .replace(/\(el cliente envi[oó] un audio[^)]*\)/gi, ' ')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-zñ\s]/g, ' ')
    .split(/\s+/)
    .filter(Boolean);
  return t.every((w) => CORTESIA.has(w));
}

/**
 * ¿La persona dijo cuándo retoma la conversación? «hablamos el miércoles», «mañana te escribo», «la
 * próxima semana te confirmo». Andrea lo dijo y le siguieron llegando recordatorios; contestó «Qué
 * fastidio… mañana es miércoles y no entienden» (chat 1660963, 08-12-2026). Además, pasado mañana ya
 * está fuera de la ventana de 24 h de WhatsApp: el recordatorio no le llegaría ese día. Un «lo pienso»
 * sin fecha no cuenta: ahí el recordatorio sí ayuda.
 */
export function dijoCuandoRetoma(texto: string): boolean {
  const t = (respuestaAPlantilla(texto) ?? texto)
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
  if (/\?/.test(t)) return false;
  const VERBO =
    /\b(hablamos|conversamos|seguimos|retomamos|nos (hablamos|vemos|escribimos|comunicamos)|(te|le|les) (escribo|escribire|aviso|avisare|confirmo|confirmare|cuento|contare|llamo|llamare|respondo|respondere|hablo)|lo (veo|reviso|converso|hablo|decido|pienso)|(yo )?(escribo|aviso|confirmo|llamo|contacto|reviso))\b/;
  const CUANDO =
    /\b(manana|pasado manana|el (lunes|martes|miercoles|jueves|viernes|sabado|domingo)|(este|el proximo|el otro) (lunes|martes|miercoles|jueves|viernes|sabado|domingo|fin de semana|mes)|la (proxima|otra) semana|el fin de semana|fin de mes|a fin de mes|en (unos|un par de|dos|tres|algunos) dias|despues de (las fiestas|fin de ano|navidad|ano nuevo)|en (enero|febrero|marzo)|mas adelante|en la semana)\b/;
  return VERBO.test(t) && CUANDO.test(t);
}

/** Los mensajes de la persona y del bot en la conversación, en orden. Se corta solo antes de
 *  "Cliente:" o "Bot:", porque un mensaje puede tener varias líneas (la respuesta a una plantilla). */
function turnosDe(conversacion: string): Array<{ quien: 'Cliente' | 'Bot'; texto: string }> {
  return conversacion
    .split(/\n(?=(?:Cliente|Bot): )/)
    .filter((x) => /^(Cliente|Bot): /.test(x))
    .map((x) => (x.startsWith('Cliente: ') ? { quien: 'Cliente' as const, texto: x.slice(9) } : { quien: 'Bot' as const, texto: x.slice(5) }));
}

/**
 * Por qué no seguir escribiéndole, mirando lo conversado, o null si no hay motivo.
 * - 'baja_prometida': uno de los últimos mensajes del bot le promete que no le escribe más.
 * - 'rechazo' (solo con `conRechazo`): lo último que dijo la persona, sin contar los «gracias» u «ok»
 *   que vienen después, es un no. Antes se miraba solo el último mensaje: «no estoy interesado» y
 *   luego «Gracias» dejaba pasar los cinco recordatorios (chat 1595779, 10-11-2026).
 */
export function motivoPorLoConversado(
  conversacion: string,
  conRechazo: boolean,
): 'baja_prometida' | 'rechazo' | 'retoma_despues' | null {
  const turnos = turnosDe(conversacion);
  if (turnos.filter((x) => x.quien === 'Bot').slice(-3).some((x) => prometioNoEscribir(x.texto))) return 'baja_prometida';
  if (!conRechazo) return null;
  const delCliente = turnos.filter((x) => x.quien === 'Cliente').map((x) => x.texto);
  for (const m of delCliente.slice(-4).reverse()) {
    if (esSoloCortesia(m)) continue;
    if (esRechazo(m)) return 'rechazo';
    if (dijoCuandoRetoma(m)) return 'retoma_despues';
    // Un mensaje que vuelve a hablar del programa, o largo, reabre la conversación: manda lo último.
    // Uno corto y neutro («Thanks for the information, bye», un enlace suelto) no borra el no que lo
    // precede: «No Gracias» y después «Thanks You for information… Bye» recibió cinco recordatorios
    // (chat 1621221, 17–24-11-2026).
    const propio = (respuestaAPlantilla(m) ?? m)
      .toLowerCase()
      .normalize('NFD')
      .replace(/[̀-ͯ]/g, '');
    if (MUESTRA_INTERES.test(propio) || propio.split(/\s+/).filter(Boolean).length > 12) return null;
  }
  return null;
}

/** Prompt del recordatorio según su lugar en la secuencia: el primero retoma el hilo, los del medio
 *  buscan una respuesta fácil y el último cierra dejando la puerta abierta — si mandara otra vez
 *  "¿te quedaron dudas?" se leería como insistencia, que es justo lo que molesta a alguien que ya
 *  decidió no responder. `conContacto`: al cierre se le agregan después el WhatsApp y el correo del
 *  asesor, así que el modelo no debe escribirlos (ni inventarlos). */
function sistemaSeguimiento(tipo: TipoRecordatorio, etapa: number, conContacto = false, semilla = ''): string {
  if (marca.sePresentaComoAsesor) {
    // "La persona" y no "el cliente": el modelo copiaba la palabra y salió un recordatorio que decía
    // «Entiendo que el cliente ya recibió información… aquí va el seguimiento:» (chat 1566183).
    const baseAsesor =
      `Eres el asesor a cargo de esta conversación en ${marca.organizacion}; ya te presentaste antes. La persona no ha ` +
      'respondido desde tu último mensaje. NO vuelvas a presentarte ni digas tu nombre, y NO nombres a otras personas del ' +
      'equipo: el seguimiento lo haces tú, en primera persona, y le hablas directamente a ella.';
    // Lo que hace que una secuencia suene a persona y no a plantilla (pedido de Ignacio, 11-11-2026).
    const natural =
      'Escribe como lo haría una persona real por WhatsApp: natural, sencillo, sin sonar a plantilla. Si ya le enviaste ' +
      'recordatorios, el nuevo tiene que sonar DISTINTO a todos: otra forma de empezar, otra forma de frase (si el anterior ' +
      'fue una pregunta, que este no lo sea, o al revés) y otro tema si ya insististe en uno. Evita frases de manual como ' +
      '"hay algo específico", "te gustaría aclarar" o "se ajusta mejor a tu situación". No le asignes género a la persona ' +
      '("interesado", "lista", "la frena"): usa formas neutras como "te interesa" o "cuando puedas".';
    if (tipo === 'primero') {
      // El que mejor funcionó ofrecía un paso concreto: «¿Le envío el formulario de inscripción…?» tuvo
      // un "Sí" en 6 minutos (chat 1438855).
      return `${baseAsesor} Escribe UN mensaje de seguimiento breve (1 a 2 frases), cálido y natural: retoma el hilo (el programa o tema del que hablaban) y ofrece UN paso concreto que se conteste con sí o no, según en qué quedó la conversación (por ejemplo, resolverle la duda que quedó pendiente, enviarle el brochure o contarle cuándo cierra la postulación). No repitas algo que ya dijiste. ${natural} ${TONO_SEGUIMIENTO_ASESOR}`;
    }
    if (tipo === 'intermedio') {
      const enfoque = enfoqueDelMedio(semilla, etapa);
      return `${baseAsesor} Ya le escribiste ${recordatorios(etapa - 1)} y sigue sin responder. Escribe UN mensaje breve (una frase, máximo dos). ENFOQUE de este mensaje: ${enfoque.texto} NO presiones con urgencia, cupos ni descuentos. ${natural} ${TONO_SEGUIMIENTO_ASESOR}`;
    }
    const contacto = conContacto
      ? ' NO escribas teléfonos ni correos: tu WhatsApp y tu correo se agregan al final del mensaje.'
      : '';
    return `${baseAsesor} Ya le escribiste ${recordatorios(etapa - 1)} y tampoco respondió: este es el ÚLTIMO mensaje. Escribe UNA sola frase corta (no más de 25 palabras) que cierre con elegancia: ${enfoqueDeCierre(semilla)}.${contacto} NO insistas, NO repitas los recordatorios anteriores y NO presiones con urgencia, cupos ni descuentos. ${natural} ${TONO_SEGUIMIENTO_ASESOR}`;
  }
  const base = 'Eres Sofía, asesora comercial de Postgrados de la Universidad Autónoma de Chile. El cliente no ha respondido desde tu último mensaje.';
  if (tipo === 'primero') {
    return `${base} Escribe UN mensaje de seguimiento breve (1 a 3 frases), cálido y natural: retoma el hilo de la conversación (el programa o tema del que hablaban) y ofrece seguir ayudando. No repitas literalmente algo que ya dijiste. ${TONO_SEGUIMIENTO}`;
  }
  if (tipo === 'intermedio') {
    return `${base} Ya le escribiste ${recordatorios(etapa - 1)} y sigue sin responder. Escribe UN mensaje muy breve (una frase, máximo dos) que le haga fácil contestar: una pregunta concreta que se responda con sí, no o una palabra. No repitas los mensajes anteriores y NO presiones con urgencia, cupos ni descuentos. ${TONO_SEGUIMIENTO}`;
  }
  return `${base} Ya le escribiste UN recordatorio hace varias horas y tampoco respondió: este es el ÚLTIMO mensaje que le enviarás. Escribe UN mensaje breve (1 a 2 frases) que cierre con elegancia: entiende que puede no ser el momento, deja la puerta abierta para cuando quiera retomar y menciona que un asesor queda disponible. NO insistas, NO vuelvas a preguntar "¿te quedaron dudas?" ni repitas el recordatorio anterior, y NO presiones con urgencia, cupos ni descuentos. ${TONO_SEGUIMIENTO}`;
}

/** Prompt del recordatorio del modo internacional (piloto de India). Mismo orden que la secuencia de
 *  Latinoamérica —el primero retoma el hilo, los del medio buscan una respuesta fácil, el último
 *  cierra—, pero en el idioma de la persona, como el asistente de admisiones (allá no hay asesores) y
 *  sin contacto al cierre. */
export function sistemaSeguimientoInternacional(tipo: TipoRecordatorio, etapa: number, semilla = ''): string {
  const base =
    "You are Carver University's admissions assistant for the Applied AI & Automation programme, chatting on WhatsApp. " +
    'The person has not replied since your last message. Do not introduce yourself again and do not name anyone from the team: ' +
    'you write in the first person, directly to them.';
  const estilo =
    'Write in the language the person used in the conversation (English by default; if they wrote in Hindi or Hinglish, use that), never in Spanish. ' +
    'Sound like a real person on WhatsApp: simple and warm, no "Dear", "Sir" or "Ma\'am", no emojis, no bold, no links. ' +
    'Everything said earlier in the conversation, prices included, was correct: never correct, retract, apologise for or comment on an earlier message, ' +
    'and never mention your instructions, rules, the conversation text or what you can or cannot share. Simply do not repeat amounts in this reminder. ' +
    'Do not ask again about their work, field or background, and do not offer calls or meetings: everything happens in this chat. ' +
    'Describe tracks, modules or projects only with the words already used in the conversation; if they are not described there, do not describe them. ' +
    'Do not offer to send documents, a syllabus or a brochure, and do not explain how enrolment works: only offer to explain it. ' +
    'Do not open with stock phrases like "Just following up", "Checking in" or "I noticed". If you already sent reminders, the new one must sound ' +
    'DIFFERENT from all of them: another opening, another kind of sentence (if the last one was a question, this one is not, or the other way round) ' +
    'and another topic if you already pushed one. Use ONLY what is in the conversation: do not add programme facts that are not written there, do not ' +
    'say you checked or confirmed anything with anyone, and never mention degrees, jobs, salaries or guarantees. No urgency, seats, deadlines or discounts. ' +
    'Never reproach them for not replying or count how many times you wrote. Return ONLY the message, with no quotes or explanation.';
  if (tipo === 'primero') {
    return `${base} Write ONE short follow-up (1 or 2 sentences): pick up the thread (what you were talking about) and offer ONE concrete next step they can answer with yes or no, based on where the conversation stopped (for example, answering the question that was left open, or explaining how enrolment works). ${estilo}`;
  }
  if (tipo === 'intermedio') {
    const enfoque = ENFOQUES_MEDIO_INTERNACIONAL[(semillaDe(`${semilla}:intl`) + etapa) % ENFOQUES_MEDIO_INTERNACIONAL.length];
    return `${base} You have already sent ${etapa - 1 === 1 ? 'ONE reminder' : `${etapa - 1} reminders`} and they still have not replied. Write ONE short message (one sentence, two at most). FOCUS of this message: ${enfoque} ${estilo}`;
  }
  return `${base} You have already sent ${etapa - 1} reminders and they did not reply: this is the LAST message. Write ONE short sentence (no more than 25 words) that closes gracefully: ${ENFOQUES_CIERRE_INTERNACIONAL[semillaDe(`${semilla}:cierre`) % ENFOQUES_CIERRE_INTERNACIONAL.length]}. Do not insist and do not repeat earlier reminders. ${estilo}`;
}

const ENFOQUES_MEDIO_INTERNACIONAL = [
  'ask ONE short, concrete question about what was left open in the conversation, answerable with yes, no or one word.',
  'offer them a choice between two concrete things you can do for them, taken from the conversation, in a single "would you prefer… or…?" question.',
  'bring back, in other words, ONE fact YOU ALREADY gave them in the conversation that helps them decide, the way a person would mention it in passing, and end with a short invitation to write. Do not add new facts. This message is NOT a question, or has at most a very short one at the end.',
  'offer to do ONE concrete thing that saves them effort (explaining in two lines how enrolment works, or answering the question that was left open), as a friendly offer. Only offer it: do not give the information in this message.',
] as const;

const ENFOQUES_CIERRE_INTERNACIONAL = [
  'acknowledge in a few words that it may not be the right time, and make clear they can write here whenever it suits them',
  'thank them for their interest in the programme and make clear they can write here whenever they like, with no pressure',
  'remind them in one sentence what you could do together when they come back (for example, choosing their track or answering their question), with no rush',
] as const;

/** +56912345678 → "+56 9 1234 5678", como se escribe un celular chileno; los demás quedan igual. */
export function formatearTelefono(e164: string): string {
  const m = /^\+569(\d{4})(\d{4})$/.exec(e164);
  return m ? `+56 9 ${m[1]} ${m[2]}` : e164;
}

/** La frase con el WhatsApp y el correo del asesor a cargo, para el último recordatorio. Solo lo que
 *  la coordinación entregó (crm/contactoAsesores.ts) o un correo del dominio oficial: el Gmail
 *  personal de la ficha de Bitrix no se le da a un cliente. Sin asesor de la marca a cargo, o sin
 *  nada que dar de él, va el contacto institucional: del 03 al 06-11-2026, 12 de 61 cierres salieron
 *  sin ningún contacto. Vacía si la marca no habla como el asesor (Postgrados habla como Sofía: "mi
 *  WhatsApp" no sería de nadie). */
export async function contactoParaElCierre(dialogId: string, auth: Auth): Promise<string> {
  if (!marca.sePresentaComoAsesor) return '';
  const ents = await getJson<CrmEntities>(ENTITIES_KEY(dialogId));
  const a = ents && (ents.deal || ents.lead || ents.contact) ? await getIdentidadAsesor(ents, auth).catch(() => null) : null;
  const dominio = config.dominioCorreoOficial ? `@${config.dominioCorreoOficial}` : '';
  const email = a?.email && (!dominio || a.email.toLowerCase().endsWith(dominio)) ? a.email : '';
  const whatsapp = a?.telefono ? formatearTelefono(a.telefono) : '';
  if (!whatsapp && !email) return marca.contactoCierreSinAsesor;
  return fraseDeContacto(whatsapp, email, dialogId);
}

/** La misma frase en 33 de 42 cierres se notaba copiada: se elige una de varias por chat. En tú desde
 *  el 13-11-2026. */
export function fraseDeContacto(whatsapp: string, email: string, semilla: string): string {
  const variantes =
    whatsapp && email
      ? [
          `Te dejo mi WhatsApp ${whatsapp} y mi correo ${email}, por si te acomoda más escribirme por ahí.`,
          `Si te resulta más cómodo, me puedes escribir directo a mi WhatsApp ${whatsapp} o a mi correo ${email}.`,
          `Cualquier cosa, también me encuentras en WhatsApp al ${whatsapp} y en el correo ${email}.`,
        ]
      : whatsapp
        ? [
            `Te dejo mi WhatsApp ${whatsapp}, por si te acomoda más escribirme por ahí.`,
            `Si te resulta más cómodo, me puedes escribir directo a mi WhatsApp ${whatsapp}.`,
            `Cualquier cosa, también me encuentras en WhatsApp al ${whatsapp}.`,
          ]
        : [
            `Te dejo mi correo ${email}, por si te acomoda más escribirme por ahí.`,
            `Si te resulta más cómodo, me puedes escribir directo a mi correo ${email}.`,
            `Cualquier cosa, también me encuentras en el correo ${email}.`,
          ];
  return variantes[semillaDe(`${semilla}:contacto`) % variantes.length];
}

/** Las horas de la secuencia con unos minutos de diferencia por chat (0 a 45), salvo la última, que
 *  ya va lo más tarde posible dentro de la ventana de WhatsApp. Salían a las 14:24, 16:24 y 18:24 en
 *  punto: en el teléfono de la persona eso se ve como una máquina. */
export function horasConHolgura(horas: number[], semilla: string): number[] {
  return horas.map((h, i) => (i === horas.length - 1 ? h : h + (semillaDe(`${semilla}:${i}`) % 46) / 60));
}

/** Hora local (0-23) de Chile para un instante dado — usa Intl.DateTimeFormat en vez de aritmética
 *  manual de offset para que el cambio de horario de verano/invierno quede resuelto solo. */
export function horaEnChile(fecha: Date): number {
  return horaEn(fecha, TIMEZONE);
}

/** Hora local (0-23) en una zona horaria dada. */
export function horaEn(fecha: Date, timeZone: string): number {
  return Number(new Intl.DateTimeFormat('en-US', { timeZone, hour: 'numeric', hour12: false }).format(fecha));
}

/** Como proximoHorarioPermitido, para el modo internacional: la franja va en hora de India (9:00 a
 *  21:00 por defecto) y no mira el horario de los asesores de Chile, que allá no existen. Con la franja
 *  de Chile, el recordatorio de las 9:00 llegaba a las 17:30 de India y el de las 21:00, a las 5:30. */
export function proximoHorarioInternacional(fecha: Date): Date {
  const ini = config.seguimientoInternacionalHoraInicio;
  const fin = config.seguimientoInternacionalHoraFin;
  let t = fecha;
  for (let i = 0; i < 24; i++) {
    const h = horaEn(t, TIMEZONE_INTERNACIONAL);
    if (h >= ini && h < fin) return t;
    t = new Date(t.getTime() + 3600_000);
  }
  return t;
}

/** Si `fecha` cae dentro de la franja de mensajes automáticos (ajustes.horarios(), hora Chile), la
 *  devuelve tal cual. Si no, avanza hora a hora hasta la próxima hora permitida — evita
 *  mandar el seguimiento proactivo de madrugada (esto NO afecta las respuestas normales del bot a
 *  mensajes del cliente, que son inmediatas a cualquier hora). */
export function proximoHorarioPermitido(fecha: Date): Date {
  let t = fecha;
  const { automaticosHoraInicio, automaticosHoraFin } = horarios();
  // Dos condiciones a la vez: la ventana de seguimiento (no escribir de madrugada) y el horario de
  // asesores (no escribir mientras ellos atienden). Se alternan hasta que se cumplen las dos,
  // porque corregir una puede volver a romper la otra: salir de la jornada a las 18:30 cae dentro
  // de la ventana, pero correr al día siguiente a las 9:00 vuelve a caer en jornada.
  for (let vuelta = 0; vuelta < 10; vuelta++) {
    let movido = false;
    for (let i = 0; i < 24; i++) {
      const h = horaEnChile(t);
      if (h >= automaticosHoraInicio && h < automaticosHoraFin) break;
      t = new Date(t.getTime() + 3600_000);
      movido = true;
    }
    const fuera = proximoFueraDeHorario(t);
    if (fuera.getTime() === t.getTime() && !movido) return t;
    if (fuera.getTime() !== t.getTime()) {
      t = fuera;
      continue;
    }
    if (!asesoresDisponibles(t)) return t;
  }
  return t;
}

/** El último instante en que se puede escribir, sin pasar de `hasta` ni llegar a `desde`; null si no
 *  hay ninguno. Es proximoHorarioPermitido al revés, en pasos de 10 minutos. */
function ultimoHorarioPermitidoHasta(hasta: number, desde: number, permitir: (d: Date) => Date = proximoHorarioPermitido): number | null {
  for (let t = hasta; t > desde; t -= 10 * 60_000) {
    if (permitir(new Date(t)).getTime() === t) return t;
  }
  return null;
}

/** Cuándo sale cada recordatorio de la secuencia por etapas, contando desde `desde` (la última
 *  respuesta del bot, que abre la ventana de 24 h de WhatsApp):
 *  - El último va a la hora de su etapa o ANTES, si a esa hora no se puede escribir: corrido hacia
 *    adelante quedaría fuera de la ventana y WhatsApp no lo entregaría, y es el que lleva el
 *    contacto del asesor.
 *  - Los anteriores van a su hora o, si cae de noche, a la mañana siguiente, siempre a
 *    SEPARACION_MIN_MS del anterior.
 *  - El que ya no cabe antes del último se omite: mejor cuatro mensajes que dos pegados.
 *  Con una sola etapa es el recordatorio de siempre: a su hora o a la próxima permitida.
 *  `permitir`: la franja en que se puede escribir (en el modo internacional, la de India). */
export function planDeRecordatorios(
  desde: number,
  horas: number[],
  permitir: (d: Date) => Date = proximoHorarioPermitido,
  /** Separación después de un recordatorio que la noche corrió a la mañana. Latinoamérica usa
   *  SEPARACION_TRAS_LA_NOCHE_MS; el modo internacional, la de siempre. */
  separacionTrasLaNoche = SEPARACION_MIN_MS,
): number[] {
  if (!horas.length) return [];
  const horaFinal = Math.min(horas[horas.length - 1], VENTANA_WHATSAPP_MS / 3600_000);
  if (horas.length === 1) return [permitir(new Date(desde + horaFinal * 3600_000)).getTime()];
  const ultimo = ultimoHorarioPermitidoHasta(desde + horaFinal * 3600_000, desde, permitir);
  const pasos: number[] = [];
  let previo = Number.NEGATIVE_INFINITY;
  let separacion = SEPARACION_MIN_MS;
  for (const h of horas.slice(0, -1)) {
    const nominal = Math.max(desde + h * 3600_000, previo + separacion);
    const t = permitir(new Date(nominal)).getTime();
    if (ultimo === null ? t - desde > VENTANA_WHATSAPP_MS : t > ultimo - separacion) break;
    pasos.push(t);
    previo = t;
    // Corrido más de una hora por el horario: desde aquí, más aire entre uno y otro.
    if (t - nominal > 3600_000) separacion = Math.max(separacion, separacionTrasLaNoche);
  }
  if (ultimo !== null && ultimo > Math.max(previo, desde)) pasos.push(ultimo);
  return pasos;
}

/** Programa (o reprograma) las 3 etapas del seguimiento de un diálogo, todas desde AHORA (se llama
 *  tras cada respuesta del bot, así que el plazo siempre corre desde la ÚLTIMA vez que el bot
 *  habló): el recordatorio a SEGUIMIENTO_HORAS, la transferencia al asesor a
 *  SEGUIMIENTO_TRANSFERENCIA_HORAS y el último recordatorio a SEGUIMIENTO_SEGUNDO_HORAS. Si esos
 *  plazos caen fuera del horario permitido, se corren al inicio de la próxima ventana. Con
 *  SEGUIMIENTO_ETAPAS_HORAS, en cambio, programa la secuencia por etapas (ver planDeRecordatorios).
 *  `entities` (si se pasa) queda guardado para que la transferencia sepa a qué deal/lead asignar, y
 *  el último paso de la secuencia de quién es el contacto — normalmente ya lo tiene resuelto quien
 *  llama (ver botEvents.ts). No hace nada si la regla está desactivada, si no hay Redis, o si un
 *  humano ya tomó la conversación. */
export async function programarSeguimiento(
  dialogId: string,
  entities?: CrmEntities,
  sesionActual?: string | null,
  /** Al reactivar una derivación que nadie tomó (ai/retomarChat.ts): cuándo escribió la persona por
   *  última vez —de ahí corre la ventana de 24 h, no de ahora— y la conversación leída del chat,
   *  porque la memoria del bot ya venció. Solo la secuencia por etapas los usa. */
  opts: { clienteAt?: number; transcript?: string } = {},
): Promise<void> {
  const r = getRedisClient();
  if (!r || config.seguimientoHoras <= 0) return;
  try {
    const sess = await getSession(dialogId);
    if (sess.humanTookOver) return;
    const ahora = Date.now();
    // Se programa justo después de que el bot respondió a un mensaje del cliente: este instante marca
    // también el inicio de la ventana de 24 h de WhatsApp.
    const desde = config.seguimientoEtapasHoras.length && opts.clienteAt ? Math.min(opts.clienteAt, ahora) : ahora;
    const t = opts.transcript ?? (config.seguimientoInstantanea ? transcript(await getHistory(dialogId)) : '');
    if (t.length >= 5) {
      await setJson(SNAPSHOT_KEY(dialogId), { transcript: t, clienteAt: desde, sesion: sesionActual ?? null } satisfies Snapshot, SNAPSHOT_TTL_SEC);
    }
    inc('seguimiento_programado');
    if (config.seguimientoEtapasHoras.length) {
      // Secuencia por etapas: se guarda el plan entero y queda pendiente solo el primer paso; cada
      // envío agenda el siguiente (ver avanzarPlan). Las colas de los dos recordatorios fijos no
      // corren junto a ella: limpiarlas aquí también vacía lo que quedó agendado antes del cambio.
      // Al reactivar, los pasos cuya hora ya pasó se saltan: no salen todos de golpe.
      const horas = marca.guardRespuesta ? horasConHolgura(config.seguimientoEtapasHoras, `${dialogId}:${ahora}`) : config.seguimientoEtapasHoras;
      const pasos = planDeRecordatorios(desde, horas, proximoHorarioPermitido, SEPARACION_TRAS_LA_NOCHE_MS).filter((p) => desde === ahora || p > ahora);
      await r.zrem(DUE_KEY, dialogId).catch(() => {});
      await r.zrem(SEGUNDO_KEY, dialogId).catch(() => {});
      // El último paso lleva el contacto del asesor a cargo: hace falta saber de qué negociación es,
      // haya o no derivación por silencio.
      if (entities && Object.keys(entities).length) await setJson(ENTITIES_KEY(dialogId), entities, ENTITIES_TTL_SEC);
      if (pasos.length) {
        await setJson(PLAN_KEY(dialogId), { id: ahora, pasos, siguiente: 0 } satisfies Plan, PLAN_TTL_SEC);
        await r.zadd(PASOS_KEY, pasos[0], dialogId);
      } else {
        await r.zrem(PASOS_KEY, dialogId).catch(() => {});
      }
      if (config.seguimientoTransferenciaHoras > 0 && pasos.length) {
        const deltaHoras = Math.max(config.seguimientoTransferenciaHoras - config.seguimientoEtapasHoras[0], 0);
        await r.zadd(TRANSFER_KEY, proximoHorarioPermitido(new Date(pasos[0] + deltaHoras * 3600_000)).getTime(), dialogId);
      } else {
        await r.zrem(TRANSFER_KEY, dialogId).catch(() => {});
      }
      return;
    }
    const vencimientoRecordatorio = proximoHorarioPermitido(new Date(ahora + config.seguimientoHoras * 3600_000));
    await r.zadd(DUE_KEY, vencimientoRecordatorio.getTime(), dialogId);
    if (config.seguimientoTransferenciaHoras > 0) {
      // Se calcula relativo al recordatorio YA resuelto (no de nuevo desde "ahora"): si ambos
      // plazos caen de noche, redondear cada uno por separado a "la próxima ventana" los dejaría
      // EMPATADOS en el mismo horario del día siguiente (el recordatorio y la transferencia
      // disparándose juntos) — esto preserva que la transferencia sea siempre estrictamente
      // posterior al recordatorio, dándole al cliente el tiempo real de responder entre ambos.
      const deltaHoras = Math.max(config.seguimientoTransferenciaHoras - config.seguimientoHoras, 0);
      const vencimientoTransferencia = proximoHorarioPermitido(
        new Date(vencimientoRecordatorio.getTime() + deltaHoras * 3600_000),
      );
      await r.zadd(TRANSFER_KEY, vencimientoTransferencia.getTime(), dialogId);
      if (entities && Object.keys(entities).length) {
        await setJson(ENTITIES_KEY(dialogId), entities, ENTITIES_TTL_SEC);
      }
    } else {
      await r.zrem(TRANSFER_KEY, dialogId).catch(() => {});
    }
    if (config.seguimientoSegundoHoras > 0) {
      // Mismo cuidado que con la transferencia: relativo al recordatorio YA resuelto, para que el
      // último mensaje quede siempre estrictamente después del primero aunque ambos plazos caigan
      // de noche y se corran a la misma ventana del día siguiente.
      const deltaHoras = Math.max(config.seguimientoSegundoHoras - config.seguimientoHoras, 0);
      const vencimientoSegundo = proximoHorarioPermitido(
        new Date(vencimientoRecordatorio.getTime() + deltaHoras * 3600_000),
      );
      await r.zadd(SEGUNDO_KEY, vencimientoSegundo.getTime(), dialogId);
    } else {
      await r.zrem(SEGUNDO_KEY, dialogId).catch(() => {});
    }
  } catch (e) {
    log.warn('programarSeguimiento falló', { err: String(e), dialogId });
  }
}

/** La secuencia del modo internacional (piloto de India), pedida por el usuario el 15-11-2026: los
 *  mismos cinco recordatorios que en Latinoamérica, pero en el idioma de la persona, en la franja de
 *  India, sin derivación por silencio y sin contacto de asesor al cierre (allá no hay asesores).
 *  Después de 24 h sin respuesta solo se le puede escribir con plantilla: eso no lo hace el bot. */
export async function programarSeguimientoInternacional(
  dialogId: string,
  entities?: CrmEntities,
  sesionActual?: string | null,
): Promise<void> {
  const r = getRedisClient();
  const horasBase = config.seguimientoInternacionalHoras;
  if (!r || config.seguimientoHoras <= 0 || !horasBase.length) return;
  try {
    const sess = await getSession(dialogId);
    if (sess.humanTookOver) return;
    const ahora = Date.now();
    const historial = await getHistory(dialogId);
    const t = config.seguimientoInstantanea ? transcript(historial) : '';
    if (t.length >= 5) {
      await setJson(SNAPSHOT_KEY(dialogId), { transcript: t, clienteAt: ahora, sesion: sesionActual ?? null } satisfies Snapshot, SNAPSHOT_TTL_SEC);
    }
    inc('seguimiento_programado');
    // A quien solo mandó el mensaje del anuncio (o enlaces y emojis), dos recordatorios y no cinco: el
    // primero y el de cierre. Del 13 al 17-11-2026 salieron 369 y ninguna respuesta trajo interés.
    const delCliente = historial.filter((m: any) => m?.role === 'user').map((m: any) => transcript([m]).replace(/^Cliente: /, ''));
    const horas = soloMensajeDelAnuncio(delCliente) && horasBase.length > 2 ? [horasBase[0], horasBase.at(-1)!] : horasBase;
    const pasos = planDeRecordatorios(ahora, horasConHolgura(horas, `${dialogId}:${ahora}`), proximoHorarioInternacional);
    await r.zrem(DUE_KEY, dialogId).catch(() => {});
    await r.zrem(SEGUNDO_KEY, dialogId).catch(() => {});
    await r.zrem(TRANSFER_KEY, dialogId).catch(() => {});
    // Para revisar la baja por contacto antes de cada envío (motivoParaNoEnviar).
    if (entities && Object.keys(entities).length) await setJson(ENTITIES_KEY(dialogId), entities, ENTITIES_TTL_SEC);
    if (pasos.length) {
      await setJson(PLAN_KEY(dialogId), { id: ahora, pasos, siguiente: 0, intl: true } satisfies Plan, PLAN_TTL_SEC);
      await r.zadd(PASOS_KEY, pasos[0], dialogId);
    } else {
      await r.zrem(PASOS_KEY, dialogId).catch(() => {});
    }
  } catch (e) {
    log.warn('programarSeguimientoInternacional falló', { err: String(e), dialogId });
  }
}

/** Cuándo escribió la persona por última vez según la instantánea de la secuencia (la hora en que el bot
 *  le contestó, que abre la ventana de 24 h); null si no hay. Para las respuestas del equipo en chats
 *  anteriores al registro propio de core/consultasInternacionales.ts. */
export async function ultimoMensajeDelClienteSegunSeguimiento(dialogId: string): Promise<number | null> {
  return (await getJson<Snapshot>(SNAPSHOT_KEY(dialogId)))?.clienteAt ?? null;
}

/** De qué negociación, lead o contacto es este chat, según lo guardado al programar la secuencia. */
export async function entidadesDelSeguimiento(dialogId: string): Promise<CrmEntities | null> {
  return getJson<CrmEntities>(ENTITIES_KEY(dialogId));
}

/** Cancela el seguimiento pendiente de un diálogo (un humano tomó la conversación, o el cliente
 *  respondió — ver botEvents.ts, que reprograma en vez de cancelar en ese caso). Cancela las 3
 *  etapas: no tiene sentido recordarle nada ni transferir si ya hay un humano a cargo. */
export async function cancelarSeguimiento(dialogId: string): Promise<void> {
  const r = getRedisClient();
  if (!r) return;
  try {
    await r.zrem(DUE_KEY, dialogId);
    await r.zrem(SEGUNDO_KEY, dialogId);
    await r.zrem(TRANSFER_KEY, dialogId);
    await r.zrem(PASOS_KEY, dialogId);
    await kvDel(PLAN_KEY(dialogId));
  } catch (e) {
    log.warn('cancelarSeguimiento falló', { err: String(e), dialogId });
  }
}

/** `contacto` (solo en el cierre) se pega DESPUÉS del texto del modelo y de las reglas de
 *  respuesta: un número o un correo escrito por el modelo puede salir con un dígito cambiado.
 *  Exportada para simular secuencias con el modelo real antes de desplegar. */
export async function generarMensajeSeguimiento(
  dialogId: string,
  tipo: TipoRecordatorio,
  etapa: number,
  contacto = '',
  semilla = dialogId,
  /** Modo internacional (piloto de India): prompt, revisión y texto seguro en inglés. */
  internacional = false,
): Promise<string | null> {
  const t = await conversacionDe(dialogId);
  if (t.length < 5) return null;
  const sistema = internacional ? sistemaSeguimientoInternacional(tipo, etapa, semilla) : sistemaSeguimiento(tipo, etapa, Boolean(contacto), semilla);
  const previas = t.split('\n').filter((l) => l.startsWith('Bot: ')).map((l) => l.slice(5));
  const yaEnviados = marca.sePresentaComoAsesor || internacional ? yaEnviadosEnLaSecuencia(previas, etapa) : [];
  // Los recordatorios anteriores se le muestran aparte: en la conversación se confunden con las
  // respuestas, y el modelo volvía a preguntar lo mismo con otras palabras.
  const lista = yaEnviados.map((m, i) => `${i + 1}. ${m}`).join('\n');
  const anteriores = !yaEnviados.length
    ? ''
    : internacional
      ? `\n\nReminders you already sent in this sequence, with no reply (the new one must not resemble any of them, neither in how it starts nor in its topic):\n${lista}`
      : `\n\nRecordatorios que ya le enviaste en esta secuencia, sin respuesta (el nuevo NO puede parecerse a ninguno, ni en cómo empieza ni en el tema):\n${lista}`;
  const pedido = {
    role: 'user' as const,
    content: internacional
      ? `Conversation ("Cliente" is the person, "Bot" is you):\n${t}${anteriores}\n\nWrite the follow-up message.`
      : `Conversación:\n${t}${anteriores}\n\nEscribe el mensaje de seguimiento.`,
  };
  let texto = await redactarRecordatorio(sistema, [pedido], previas);
  if (texto && (marca.guardRespuesta || internacional)) {
    // Lo que no puede salir se corrige UNA vez, diciéndole al modelo qué estuvo mal. Si sigue mal, sale
    // un texto sencillo y seguro: un recordatorio que tutea o inventa hace más daño que uno simple.
    const revisar = (x: string) =>
      internacional
        ? [
            ...problemasDelRecordatorioInternacional(x),
            ...repiteLoAnteriorInternacional(x, previas),
            ...herramientasQueNoEstan(x, t),
            ...(tipo === 'cierre' && x.length > 220 ? ['it is too long: the closing message is ONE short sentence'] : []),
          ]
        : [
            ...problemasDelRecordatorio(x),
            ...(marca.sePresentaComoAsesor ? [...repiteLoAnterior(x, previas), ...datosQueNoEstan(x, t)] : []),
            // El cierre lleva además la línea de contacto: largo, se lee como un correo.
            ...(marca.sePresentaComoAsesor && tipo === 'cierre' && x.length > 220 ? ['es muy largo: el cierre es UNA frase corta'] : []),
          ];
    const problemas = revisar(texto);
    if (problemas.length) {
      // Con las revisiones de repetición y de datos nuevos, una sola corrección dejaba el texto seguro
      // en 4 de 6 primeros recordatorios simulados (11-11-2026): Carver tiene una más.
      const correcciones = marca.sePresentaComoAsesor || internacional ? 2 : 1;
      let mensajes: Array<{ role: 'user' | 'assistant'; content: string }> = [pedido];
      let actual = texto;
      let pendientes = problemas;
      for (let i = 0; i < correcciones && pendientes.length; i++) {
        const correccion = internacional
          ? `That message does not work: ${pendientes.join('; ')}. Write it again without that.`
          : `Ese mensaje no sirve: ${pendientes.join('; ')}. Escríbelo de nuevo sin eso.`;
        mensajes = [...mensajes, { role: 'assistant', content: actual }, { role: 'user', content: correccion }];
        actual = await redactarRecordatorio(sistema, mensajes, previas);
        pendientes = actual ? revisar(actual) : ['vacío'];
      }
      const corregido = !pendientes.length;
      inc(corregido ? 'seguimiento_corregido' : 'seguimiento_texto_seguro');
      log.info('seguimiento: recordatorio corregido', { dialogId, etapa, problemas, resultado: corregido ? 'reescrito' : 'texto_seguro' });
      texto = corregido ? actual : internacional ? recordatorioSeguroInternacional(tipo, etapa, previas) : recordatorioSeguro(tipo, etapa, previas);
    }
  }
  if (!texto) return null;
  // El modelo escribe «escribame» o «escribeme» sin tilde con frecuencia.
  texto = texto.replace(/\b([Ee])scribame\b/g, '$1scríbame').replace(/\b([Ee])scribeme\b/g, '$1scríbeme');
  const completo = contacto ? `${texto} ${contacto}` : texto;
  // Carver, desde el 30-12-2026: a quien le escribe en inglés, el recordatorio (ya revisado en español) se le
  // manda en inglés, con la línea de contacto incluida. Si la traducción no sirve, sale en español.
  if (marca.respondeSoloEnEspanol && !internacional && clienteEscribeEnIngles(t)) {
    const ingles = await pasarRecordatorioAlIngles(completo, async (system, x) => {
      const resp = await anthropic.messages.create({ model: CLASSIFIER, max_tokens: 400, temperature: 0, system, messages: [{ role: 'user', content: x }] });
      recordTokens((resp as any).usage);
      return (resp.content as any[]).filter((b) => b.type === 'text').map((b) => b.text).join('');
    });
    inc(ingles ? 'seguimiento_en_ingles' : 'seguimiento_ingles_fallido');
    if (!ingles) log.warn('seguimiento: no se pudo pasar el recordatorio al inglés; sale en español', { dialogId, etapa });
    if (ingles) return ingles;
  }
  return completo;
}

/** Instrucciones para decidir si a alguien del modo internacional le sirven los recordatorios. */
export const CLASIFICADOR_PROSPECTO_INTERNACIONAL =
  'You read a WhatsApp conversation between the admissions assistant of an online AI course ("Bot") and a person who ' +
  'came from an ad ("Cliente"). Decide whether it makes sense to keep sending this person reminders about the course. ' +
  'Answer "NO_REMINDERS: <reason in Spanish, at most 12 words>" if the person is looking for a job or offering work or ' +
  'services; asks for money, a loan, donations or financial help; says they cannot read or write, says they do not ' +
  'understand English, or asks for the course in another language (writing in Hindi, Bengali or another language is NOT ' +
  'enough by itself: the message from the ad comes in the language of their phone); only sends links, reels, images or ' +
  'unrelated content without ever ' +
  'asking about the course; says they are not interested; or is a business, an automatic reply or a bot. The message ' +
  'the ad leaves written ("Can I get more info on this?" with a link, in any language, even sent twice) DOES count as ' +
  'asking about the course. Otherwise answer "REMINDERS". One line only.';

/** Por qué no mandarle recordatorios (en español), o null si sí. Se decide una vez por estado de la
 *  conversación; si el modelo falla, se manda como siempre. Exportada para simular. */
export async function noEsProspectoInternacional(dialogId: string, conversacion?: string): Promise<string | null> {
  const t = conversacion ?? (await conversacionDe(dialogId));
  if (t.length < 5) return null;
  const clave = `seguimiento:prospecto:${dialogId}`;
  const previo = conversacion ? null : await getJson<{ largo: number; motivo: string | null }>(clave);
  if (previo && previo.largo === t.length) return previo.motivo;
  try {
    const resp = await anthropic.messages.create({
      model: CLASSIFIER,
      max_tokens: 60,
      temperature: 0,
      system: CLASIFICADOR_PROSPECTO_INTERNACIONAL,
      messages: [{ role: 'user', content: `Conversation:\n${t.slice(-6000)}` }],
    });
    recordTokens((resp as any).usage);
    const linea = (resp.content as any[]).filter((b) => b.type === 'text').map((b) => b.text).join('').trim();
    const m = /^NO_REMINDERS\s*:?\s*(.*)$/i.exec(linea);
    const motivo = m ? m[1].trim() || 'no viene por el programa' : null;
    if (!conversacion) await setJson(clave, { largo: t.length, motivo }, 3 * 86400);
    return motivo;
  } catch (e) {
    log.warn('seguimiento: no se pudo revisar si es prospecto', { dialogId, err: String(e) });
    return null;
  }
}

/** La conversación del chat; si su memoria ya venció, la instantánea guardada al programar. */
async function conversacionDe(dialogId: string): Promise<string> {
  const t = transcript(await getHistory(dialogId));
  if (t.length >= 5 || !config.seguimientoInstantanea) return t;
  return (await getJson<Snapshot>(SNAPSHOT_KEY(dialogId)))?.transcript ?? '';
}

async function redactarRecordatorio(system: string, messages: Array<{ role: 'user' | 'assistant'; content: string }>, previas: string[]): Promise<string> {
  const resp = await anthropic.messages.create({ model: CLASSIFIER, max_tokens: 200, system, messages });
  recordTokens((resp as any).usage);
  const texto: string = (resp.content as any[]).filter((b) => b.type === 'text').map((b) => b.text).join('').trim();
  if (!texto || !marca.guardRespuesta) return texto;
  // Las mismas reglas que una respuesta normal: sin markdown, sin fee, sin enlaces no verificados y
  // sin repetir lo que ya se dijo.
  return guardarRespuesta(texto, {
    mensajeCliente: '',
    respuestasPrevias: previas,
    urlsPermitidas: URLS_OFICIALES_CARVER,
    maxCaracteres: Number.MAX_SAFE_INTEGER,
  }).texto;
}

/** Motivo por el que un recordatorio vencido NO debe enviarse, o null si se puede enviar. Cada uno
 *  queda auditado: antes estos casos se descartaban sin dejar rastro y no había forma de saber si la
 *  secuencia se cumplía. */
async function motivoParaNoEnviar(dialogId: string, auth?: Auth): Promise<string | null> {
  // Modo prueba primero: si hay lista blanca, el bot no le escribe a nadie fuera de ella, ni
  // siquiera para retomar una conversación que ya venía atendiendo. Este camino no pasa por el
  // manejador de mensajes, así que el filtro de allá no lo cubre.
  if (listaBlancaActiva() && auth) {
    const chatId = /^chat(\d+)$/.exec(dialogId)?.[1];
    if (!(await puedeResponder(chatId, auth))) return 'modo_prueba';
  }
  const sess = await getSession(dialogId);
  if (sess.humanTookOver) return 'humano_a_cargo';
  // Un recordatorio después de un "no me interesa" se lee como que nadie leyó lo que contestó (pasó
  // en 3 chats entre el 25-10 y el 03-11-2026). Y si el bot ya le prometió no escribirle más, no se
  // le escribe (ver motivoPorLoConversado).
  const porLoConversado = motivoPorLoConversado(await conversacionDe(dialogId), Boolean(marca.guardRespuesta));
  if (porLoConversado) return porLoConversado;
  // Tras un mensaje que puede indicar riesgo no se le vende nada (ver core/riesgo.ts y ai/agentLoop.ts).
  if (await getJson<number>(RIESGO_KEY(dialogId))) return 'riesgo';
  // Respeta la baja ("no me escriban más"): si el contacto de este chat pidió que no le escriban, no
  // se le manda el recordatorio. La baja se registra por contacto (ver crm/exclusion.ts) al detectar
  // la frase en el mensaje; aquí se consulta por el contacto que quedó en las entidades del diálogo.
  // (La derivación por silencio —barrerTransferenciasVencidas— es otra vía y se trata aparte.)
  const ents = await getJson<CrmEntities>(ENTITIES_KEY(dialogId));
  if (ents?.contact && (await estaExcluido({ contactId: ents.contact }))) return 'excluido';
  // La negociación pudo quedar con un asesor que atiende sin el bot después de programar este paso.
  if (auth && (await asesorSinBotACargo(ents, auth))) return 'asesor_sin_bot';
  const snap = await getJson<Snapshot>(SNAPSHOT_KEY(dialogId));
  if (await traspasoVigente(dialogId, snap?.sesion ?? null)) return 'traspaso_a_persona';
  if (snap && Date.now() - snap.clienteAt > VENTANA_WHATSAPP_MS) return 'fuera_ventana_24h';
  if (config.seguimientoMaxPorDia > 0) {
    const enviados = ((await getJson<number[]>(ENVIADOS_KEY(dialogId))) ?? []).filter((x) => Date.now() - x < 24 * 3600_000);
    if (enviados.length >= config.seguimientoMaxPorDia) return 'tope_diario';
  }
  return null;
}

async function registrarEnvio(dialogId: string, etapa: number): Promise<void> {
  const enviados = ((await getJson<number[]>(ENVIADOS_KEY(dialogId))) ?? []).filter((x) => Date.now() - x < 24 * 3600_000);
  await setJson(ENVIADOS_KEY(dialogId), [...enviados, Date.now()], 24 * 3600);
  await setJson(ULTIMO_KEY(dialogId), { etapa, at: Date.now() }, 3 * 24 * 3600);
}

/** El cliente escribió: si lo último que recibió fue un recordatorio, ese recordatorio fue RESPONDIDO.
 *  Separa "enviado" de "contacto efectivo", que es lo que importa medir. */
export async function registrarRespuestaASeguimiento(dialogId: string): Promise<void> {
  try {
    const u = await getJson<{ etapa: number; at: number }>(ULTIMO_KEY(dialogId));
    if (!u) return;
    await kvDel(ULTIMO_KEY(dialogId));
    inc('seguimiento_respondido');
    await audit({
      type: 'seguimiento_respondido',
      dialogId,
      detail: { etapa: u.etapa, horasDesdeEnvio: Math.round(((Date.now() - u.at) / 3600_000) * 10) / 10 },
    });
  } catch (e) {
    log.warn('registrarRespuestaASeguimiento falló', { err: String(e), dialogId });
  }
}

type RedisCliente = NonNullable<ReturnType<typeof getRedisClient>>;

/** Agenda el paso siguiente del plan, o lo da por terminado si era el último. No toca un plan que ya
 *  no es el vigente: si el cliente respondió mientras este paso se enviaba, manda la secuencia nueva. */
async function avanzarPlan(r: RedisCliente, dialogId: string, plan: Plan): Promise<void> {
  const vigente = await getJson<Plan>(PLAN_KEY(dialogId));
  if (!vigente || vigente.id !== plan.id) return;
  const siguiente = plan.siguiente + 1;
  if (siguiente >= plan.pasos.length) {
    await kvDel(PLAN_KEY(dialogId));
    return;
  }
  await setJson(PLAN_KEY(dialogId), { ...plan, siguiente } satisfies Plan, PLAN_TTL_SEC);
  // Si el barrido se atrasó, el paso siguiente no sale pegado a este.
  await r.zadd(PASOS_KEY, Math.max(plan.pasos[siguiente], Date.now() + 15 * 60_000), dialogId);
}

async function terminarPlan(dialogId: string, plan: Plan): Promise<void> {
  const vigente = await getJson<Plan>(PLAN_KEY(dialogId));
  if (vigente?.id === plan.id) await kvDel(PLAN_KEY(dialogId));
}

/** Suma el recordatorio a la instantánea de la conversación. La memoria del chat vence a las 6 h y el
 *  paso siguiente puede salir a la mañana siguiente: sin esto se escribiría sin saber qué dijeron los
 *  anteriores, y los repetiría. */
async function sumarAInstantanea(dialogId: string, mensaje: string): Promise<void> {
  const snap = await getJson<Snapshot>(SNAPSHOT_KEY(dialogId));
  if (!snap) return;
  await setJson(SNAPSHOT_KEY(dialogId), { ...snap, transcript: `${snap.transcript}\nBot: ${mensaje}` } satisfies Snapshot, SNAPSHOT_TTL_SEC);
}

/** Recorre los diálogos vencidos de una cola de recordatorios y envía el mensaje (una sola vez cada
 *  uno — ZREM es el reclamo atómico: si hay más de una réplica corriendo el barrido, solo una logra
 *  "borrar y procesar"). En las colas fijas la etapa la da la cola (`etapaFija`); en la secuencia por
 *  etapas, el plan del chat. La etapa decide el tono del mensaje (ver sistemaSeguimiento) y queda en
 *  la auditoría, para poder separar después cuántos respondieron a cada uno. */
async function barrerRecordatorios(key: string, etapaFija?: 1 | 2): Promise<void> {
  const r = getRedisClient();
  if (!r) return;
  let vencidos: string[] = [];
  try {
    vencidos = await r.zrangebyscore(key, '-inf', Date.now());
  } catch (e) {
    log.warn('barrerRecordatorios: zrangebyscore falló', { err: String(e), key });
    return;
  }
  if (!vencidos.length) return;

  const st = await getState();
  const auth = st.auth;
  const botId = st.botId ?? config.botId;
  if (!auth || !botId) return; // sin auth/bot no se puede enviar nada todavía

  for (const dialogId of vencidos) {
    const reclamado = await r.zrem(key, dialogId).catch(() => 0);
    if (!reclamado) continue; // otra réplica ya lo tomó

    let etapa: number = etapaFija ?? 1;
    let plan: Plan | null = null;
    try {
      // Chequeo defensivo: el plazo se calcula ya respetando el horario (ver programarSeguimiento),
      // pero puede llegar acá fuera de ventana si el barrido se atrasó, o si el recordatorio quedó
      // programado ANTES de que cambiara la regla de horario. Se reprograma en vez de enviarlo.
      //
      // Antes esta condición solo miraba la ventana de seguimiento y no el horario de asesores, así
      // que un recordatorio vencido a las 13:00 salía igual, en plena jornada. Este camino NO pasa
      // por el manejador de mensajes, así que la regla de allá no lo cubría: el bot seguía hablando
      // aunque las respuestas estuvieran apagadas. Ahora se consulta la misma función que programa,
      // que ya contempla las dos ventanas (en el modo internacional, la franja de India).
      if (!etapaFija) {
        plan = await getJson<Plan>(PLAN_KEY(dialogId));
        if (!plan) continue; // la secuencia se canceló mientras este paso esperaba
      }
      const internacional = Boolean(plan?.intl);
      const ahora = new Date();
      const permitido = (internacional ? proximoHorarioInternacional : proximoHorarioPermitido)(ahora);
      if (permitido.getTime() !== ahora.getTime()) {
        await r.zadd(key, permitido.getTime(), dialogId);
        continue;
      }

      if (plan) etapa = plan.siguiente + 1;
      const total = plan ? plan.pasos.length : etapa;
      const tipo = tipoDeEtapa(etapa, total);
      const detalleEtapa = plan ? { etapa, de: total, ...(internacional ? { internacional: true } : {}) } : { etapa };

      // SEGUIMIENTO_INTERNACIONAL_HORAS=0 apaga también lo ya agendado, no solo las secuencias nuevas:
      // es el interruptor si los recordatorios de India salen mal (16-11-2026).
      const motivo = internacional && !config.seguimientoInternacionalHoras.length ? 'internacional_apagado' : await motivoParaNoEnviar(dialogId, auth);
      if (motivo) {
        inc(`seguimiento_omitido:${motivo}`);
        await audit({ type: 'seguimiento_omitido', dialogId, detail: { ...detalleEtapa, motivo } });
        // El tope diario frena solo este paso. Lo demás (una persona a cargo, la baja, la ventana de
        // WhatsApp vencida, el modo prueba) vale igual para los que siguen.
        if (plan) await (motivo === 'tope_diario' ? avanzarPlan(r, dialogId, plan) : terminarPlan(dialogId, plan));
        continue;
      }

      // A quien no viene por el programa no se le insiste: busca trabajo, pide dinero, no lee inglés o solo
      // manda enlaces (17-11-2026: recordatorios a quien pedía 20.000 rupias y a quien no sabe leer).
      if (internacional) {
        const noProspecto = await noEsProspectoInternacional(dialogId);
        if (noProspecto) {
          inc('seguimiento_omitido:no_es_prospecto');
          await audit({ type: 'seguimiento_omitido', dialogId, detail: { ...detalleEtapa, motivo: 'no_es_prospecto', detalle: noProspecto } });
          if (plan) await terminarPlan(dialogId, plan);
          continue;
        }
      }

      // Quien dejó su correo o recibió el enlace de pago y no contestó al primer recordatorio es de los pocos que
      // llegan al final del embudo: se le avisa al equipo para que le escriba a mano (25-11-2026).
      if (internacional && etapa === 1) {
        const ents = await entidadesDelSeguimiento(dialogId).catch(() => null);
        void avisarInteresadoParado({ dialogId, dealId: ents?.deal, botId }, auth).catch(() => {});
      }

      inc('seguimiento_ejecutado');
      // En el modo internacional no hay asesor cuyo contacto dar.
      const contacto = tipo === 'cierre' && !internacional ? await contactoParaElCierre(dialogId, auth) : '';
      const mensaje = await generarMensajeSeguimiento(dialogId, tipo, etapa, contacto, plan ? `${dialogId}:${plan.id}` : dialogId, internacional);
      if (!mensaje) {
        inc('seguimiento_omitido:sin_conversacion');
        await audit({ type: 'seguimiento_omitido', dialogId, detail: { ...detalleEtapa, motivo: 'sin_conversacion' } });
        if (plan) await terminarPlan(dialogId, plan);
        continue;
      }

      // "Enviado" acá significa ENTREGADO A BITRIX (imbot.message.add aceptó el mensaje). La entrega
      // en el teléfono la confirma el conector de WhatsApp y no vuelve por esta vía.
      await callBitrix('imbot.message.add', { BOT_ID: botId, DIALOG_ID: dialogId, MESSAGE: mensaje }, auth);
      await registrarEnvio(dialogId, etapa);
      const history = await getHistory(dialogId);
      await setHistory(dialogId, [...history, { role: 'assistant', content: mensaje }]);
      if (plan) await sumarAInstantanea(dialogId, mensaje);
      inc('seguimiento');
      await audit({
        type: 'seguimiento',
        dialogId,
        detail: plan ? { mensaje, ...detalleEtapa, conContacto: Boolean(contacto) } : { mensaje, etapa },
      });
      log.info('seguimiento enviado', { dialogId, etapa });
      if (plan) await avanzarPlan(r, dialogId, plan);
    } catch (e) {
      // Un recordatorio que no se envía es un cliente al que el bot cree haber contactado y no lo
      // hizo. Antes solo quedaba este log y nada en el panel: la auditoría de 'seguimiento' se
      // escribe DESPUÉS del envío, así que los fallos no dejaban ninguna fila (mismo punto ciego que
      // dejó a 3 clientes sin respuesta, ver fix 748885f).
      inc('errors');
      await audit({
        type: 'error',
        dialogId,
        detail: { etapa: `recordatorio_${etapa}`, err: String(e) },
      }).catch(() => {});
      log.warn('barrerRecordatorios: falló para un diálogo', { err: String(e), dialogId, key });
      // «CANCELED No puede enviar mensajes al chat especificado»: el chat ya lo tiene una persona en
      // Bitrix y el bot no puede escribir ahí. Los pasos siguientes fallarían igual: 9 intentos en 4
      // chats entre el 09 y el 10-12-2026. La secuencia se corta.
      if (/\bCANCELED\b|No puede enviar mensajes al chat/i.test(String(e))) {
        await cancelarSeguimiento(dialogId).catch(() => {});
        await audit({ type: 'seguimiento_omitido', dialogId, detail: { etapa, motivo: 'chat_con_una_persona' } }).catch(() => {});
        continue;
      }
      // Cualquier otro fallo no corta la secuencia: el paso siguiente lo vuelve a intentar.
      if (plan) await avanzarPlan(r, dialogId, plan).catch(() => {});
    }
  }
}

/** Secuencia por etapas (SEGUIMIENTO_ETAPAS_HORAS): el paso que le toca a cada chat. */
export async function barrerPasosVencidos(): Promise<void> {
  await barrerRecordatorios(PASOS_KEY);
}

/** Primer recordatorio (SEGUIMIENTO_HORAS): retoma el hilo de la conversación. */
export async function barrerSeguimientosVencidos(): Promise<void> {
  await barrerRecordatorios(DUE_KEY, 1);
}

/** Último recordatorio (SEGUIMIENTO_SEGUNDO_HORAS): cierra dejando la puerta abierta. */
export async function barrerSegundosRecordatoriosVencidos(): Promise<void> {
  if (config.seguimientoSegundoHoras <= 0) return;
  await barrerRecordatorios(SEGUNDO_KEY, 2);
}

/** Recorre los diálogos cuyo plazo de TRANSFERENCIA venció (el cliente no respondió ni al
 *  recordatorio) y deriva el lead al asesor asignado por turno (Norte/Sur) + crea una tarea de
 *  contacto temprano — ver crm/asignacionAsesores.ts. A propósito NO llama a markHumanTakeover ni a
 *  imopenlines.bot.session.operator: no es una transferencia urgente, el bot sigue respondiendo si
 *  el cliente vuelve a escribir (mismo reclamo atómico por ZREM que barrerSeguimientosVencidos). */
export async function barrerTransferenciasVencidas(): Promise<void> {
  const r = getRedisClient();
  if (!r) return;
  let vencidos: string[] = [];
  try {
    vencidos = await r.zrangebyscore(TRANSFER_KEY, '-inf', Date.now());
  } catch (e) {
    log.warn('barrerTransferenciasVencidas: zrangebyscore falló', { err: String(e) });
    return;
  }
  if (!vencidos.length) return;

  const st = await getState();
  const auth = st.auth;
  if (!auth) return; // sin auth no se puede leer/escribir el deal todavía

  for (const dialogId of vencidos) {
    const reclamado = await r.zrem(TRANSFER_KEY, dialogId).catch(() => 0);
    if (!reclamado) continue; // otra réplica ya lo tomó
    // Apagada (Carver, 03-11-2026): lo que quedó agendado antes de apagarla vence sin derivar.
    // Con DERIVACION_APAGADA el bot no deriva ni reasigna nada (config.ts).
    if (config.seguimientoTransferenciaHoras <= 0 || config.derivacionApagada) continue;

    try {
      const sess = await getSession(dialogId);
      if (sess.humanTookOver) continue; // ya hay un humano a cargo por otra vía

      const entities = await getJson<CrmEntities>(ENTITIES_KEY(dialogId));
      if (!entities || !(entities.deal || entities.lead || entities.contact)) continue;
      if (await asesorSinBotACargo(entities, auth)) continue;

      // El asesor pudo tomar el caso en el CRM mientras esta transferencia esperaba su turno: mueve
      // la etapa, llama, manda un correo. Nada de eso pasa por el chat, así que `humanTookOver`
      // sigue en false y antes se derivaba igual, devolviendo la negociación a "Derivados Bot" sin
      // que el cliente hubiera escrito una palabra.
      if (entities.deal && (await derivacionYaGestionada(entities.deal, auth))) {
        log.info('seguimiento: un asesor ya trabajó esta derivación; no se vuelve a derivar', { dialogId, deal: entities.deal });
        continue;
      }

      // Solo cuenta como "derivado" si REALMENTE asignó (deal real de uno de los 2 programas piloto,
      // no asignado antes) — antes se registraba igual aunque no aplicara (ej. sin deal todavía, o
      // programa fuera del piloto), inflando el conteo sin que pasara nada. Además, antes el audit
      // no dejaba `crmEntity` (top-level, la columna que cruza con el panel), quedaba siempre NULL.
      // Con punto de entrada único, la derivación por silencio también va ahí. Sin esto, en una
      // marca sin programas piloto configurados asignarAsesorPorTurno devolvía false y el caso se
      // descartaba: nadie recibía al cliente que había quedado en silencio.
      const asignado =
        (await derivarAResponsableFijo(entities, auth)) || (await asignarAsesorPorTurno(entities, auth, 'silencio'));
      if (!asignado) continue;
      inc('seguimiento_transferencia');
      const entity = primaryEntity(entities);
      await audit({
        type: 'seguimiento_transferencia',
        dialogId,
        crmEntity: entity ? `${entity.type}#${entity.id}` : undefined,
        detail: { entities },
      });
      if (entities.deal) void vigilarDerivacion(entities.deal, dialogId);
      log.info('seguimiento: derivado al asesor por falta de respuesta', { dialogId, entities });
    } catch (e) {
      // Si falla, el lead queda sin asesor asignado y sin tarea, y nadie se entera: el ZREM de más
      // arriba ya lo sacó de la cola, así que no se reintenta nunca.
      inc('errors');
      await audit({ type: 'error', dialogId, detail: { etapa: 'derivacion_por_silencio', err: String(e) } }).catch(() => {});
      log.warn('barrerTransferenciasVencidas: falló para un diálogo', { err: String(e), dialogId });
    }
  }
}

let intervalo: ReturnType<typeof setInterval> | null = null;

/** Arranca el barrido periódico (cada SEGUIMIENTO_INTERVALO_MIN minutos): los 2 recordatorios y la
 *  transferencia corren en el mismo tick. No-op sin Redis o con la regla desactivada
 *  (SEGUIMIENTO_HORAS=0), y no se vuelve a arrancar si ya está corriendo. */
export function iniciarBarridoSeguimientos(): void {
  // La vigilancia de derivaciones vive en el mismo tick, pero es independiente del seguimiento al
  // cliente: una marca puede querer avisarle al asesor sin perseguir al cliente.
  if (!getRedisClient() || intervalo) return;
  if (config.seguimientoHoras <= 0 && config.derivacionAlertaHoras <= 0) return;
  intervalo = setInterval(() => {
    barrerSeguimientosVencidos().catch((e) => log.warn('barrerSeguimientosVencidos (intervalo) falló', { err: String(e) }));
    barrerPasosVencidos().catch((e) => log.warn('barrerPasosVencidos (intervalo) falló', { err: String(e) }));
    barrerSegundosRecordatoriosVencidos().catch((e) => log.warn('barrerSegundosRecordatoriosVencidos (intervalo) falló', { err: String(e) }));
    barrerTransferenciasVencidas().catch((e) => log.warn('barrerTransferenciasVencidas (intervalo) falló', { err: String(e) }));
    barrerVigilanciaDerivaciones().catch((e) => log.warn('barrerVigilanciaDerivaciones (intervalo) falló', { err: String(e) }));
  }, config.seguimientoIntervaloMin * 60_000);
  intervalo.unref();
  log.info('seguimiento: barrido activo', {
    horas: config.seguimientoHoras,
    etapasHoras: config.seguimientoEtapasHoras,
    segundoHoras: config.seguimientoSegundoHoras,
    transferenciaHoras: config.seguimientoTransferenciaHoras,
    intervaloMin: config.seguimientoIntervaloMin,
    derivacionAlertaHoras: config.derivacionAlertaHoras,
  });
}
