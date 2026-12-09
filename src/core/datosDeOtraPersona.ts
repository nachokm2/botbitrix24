import type { DatosCliente } from '../crm/crmWrite';

/**
 * Datos de OTRA persona que da quien escribe: alguien a quien quiere inscribir, un familiar, un
 * referido. Nunca son los de la ficha del chat.
 */
export type OtraPersona = {
  nombre?: string;
  apellido?: string;
  email?: string;
  telefono?: string;
  relacion?: string;
  programa_interes?: string;
  comentario?: string;
};

const CAMPOS_OTRA: (keyof OtraPersona)[] = ['nombre', 'apellido', 'email', 'telefono', 'relacion', 'programa_interes', 'comentario'];

/** Campos personales que, en el respaldo, se mueven enteros a la nota de la otra persona. */
const CAMPOS_PERSONALES = ['nombre', 'apellido', 'email', 'telefono', 'rut', 'profesion', 'direccion', 'programa_interes', 'comentario'] as const;

const norm = (s: unknown) =>
  String(s ?? '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9@.\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

/** El comentario que el modelo escribe al registrar dice que los datos son de otra persona. */
const TERCERO =
  /\b(referid[oa]s?|recomendad[oa]s?) (por|de)\b|\botra persona\b|\bterceros?\b|\b(inscribir|matricular|registrar) (tambien )?a (otra|otro|su|un|una)\b|\b(su|el|la) (espos[oa]|herman[oa]|hij[oa]|amig[oa]|pareja|novi[oa]|mama|papa|madre|padre|colega|companer[oa]|prim[oa]|ti[oa]|sobrin[oa]|cunad[oa]|conocid[oa]|familiar|jef[ea]) (de|del)\b/;

function limpiar(o: unknown): OtraPersona | null {
  if (!o || typeof o !== 'object') return null;
  const r: OtraPersona = {};
  for (const k of CAMPOS_OTRA) {
    const v = String((o as any)[k] ?? '').trim();
    if (v) r[k] = v;
  }
  return r.nombre || r.apellido || r.email || r.telefono ? r : null;
}

/**
 * ¿El nombre que llega es de otra persona y no de quien escribe? Solo se infiere con dos señales a
 * la vez: el nombre no tiene nada que ver con el de la ficha, Y el comentario dice que es un tercero
 * («Referida por Pedro Soto…»). Con una sola, se trata como la misma persona corrigiendo su nombre:
 * el perfil de WhatsApp muchas veces trae un apodo y la persona da el real.
 */
export function pareceDeOtraPersona(d: DatosCliente, nombreConocido?: string): boolean {
  const conocido = norm(nombreConocido).split(' ').filter((p) => p.length >= 2);
  const nuevo = norm(`${d.nombre ?? ''} ${d.apellido ?? ''}`).split(' ').filter(Boolean);
  if (!conocido.length || !nuevo.length) return false;
  // Mismo primer nombre, o el primer nombre de la ficha aparece en el nuevo: es la misma persona.
  if (nuevo.includes(conocido[0]) || conocido.includes(nuevo[0])) return false;
  const comentario = norm(d.comentario);
  if (!comentario) return false;
  if (TERCERO.test(comentario)) return true;
  // «… esposa de Pedro», «se inscribe con Pedro»: el comentario nombra a quien escribe como otro.
  return new RegExp(`\\b(por|de|con) ${conocido[0]}\\b`).test(comentario);
}

/**
 * Separa los datos de OTRA persona de los de quien escribe, antes de tocar el CRM.
 *
 * Caso del 08-12-2026: un cliente quiso inscribir también a una conocida, el bot le pidió
 * el nombre y el correo de ella y los guardó con registrar_interes_crm… en la ficha de él, que
 * pasó a llamarse como ella. La herramienta escribe siempre en la ficha del chat: los datos de un
 * tercero van a una nota, nunca al nombre, el correo ni el teléfono.
 *
 * Dos caminos: el modelo los manda en `otra_persona` (lo que pide la herramienta), o —respaldo, por
 * si no lo hace— pareceDeOtraPersona() los reconoce y todo lo personal del llamado pasa a la nota.
 */
export function separarDatosDeOtraPersona(
  input: unknown,
  nombreConocido?: string,
): { propios: DatosCliente; otra: OtraPersona | null; inferida: boolean } {
  const { otra_persona, ...resto } = ((input && typeof input === 'object' ? input : {}) as any) ?? {};
  const propios = resto as DatosCliente;
  const otra = limpiar(otra_persona);
  if (otra) {
    // Si además repitió los datos del tercero arriba, esos no son de quien escribe: fuera.
    for (const k of ['nombre', 'apellido', 'email', 'telefono'] as const) {
      if (propios[k] && otra[k] && norm(propios[k]) === norm(otra[k])) delete propios[k];
    }
    // Un comentario suelto en un llamado que solo trae al tercero habla de él: va a su nota, no a la
    // negociación del cliente.
    const soloComentario = Object.entries(propios).every(([k, v]) => k === 'comentario' || !String(v ?? '').trim());
    if (soloComentario && propios.comentario && !otra.comentario) {
      otra.comentario = String(propios.comentario).trim();
      delete propios.comentario;
    }
    return { propios, otra, inferida: false };
  }
  if (!pareceDeOtraPersona(propios, nombreConocido)) return { propios, otra: null, inferida: false };

  const movida: Record<string, unknown> = {};
  const quedan: Record<string, unknown> = { ...propios };
  for (const k of CAMPOS_PERSONALES) {
    if (quedan[k] !== undefined) {
      movida[k] = quedan[k];
      delete quedan[k];
    }
  }
  // rut/profesión/dirección no tienen campo propio en la nota: viajan dentro del comentario.
  const extra = (['rut', 'profesion', 'direccion'] as const)
    .filter((k) => movida[k])
    .map((k) => `${k === 'rut' ? 'documento' : k === 'profesion' ? 'profesión' : 'dirección'}: ${movida[k]}`);
  const nota = limpiar({
    ...movida,
    comentario: [movida.comentario, ...extra].filter(Boolean).join(' · ') || undefined,
  });
  return { propios: quedan as DatosCliente, otra: nota, inferida: !!nota };
}

/** ¿Queda algo que escribir en la ficha de quien escribe? */
export function hayDatosPropios(d: DatosCliente): boolean {
  return Object.values(d ?? {}).some((v) => String(v ?? '').trim() !== '');
}
