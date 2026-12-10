import { test, mock } from 'node:test';
import assert from 'node:assert/strict';

// Integración con el CRM de Carver contra un Bitrix SIMULADO en memoria (auditoría oct-2026):
// identidad (hallazgo 1), derivación (7), equipo (9), estudiantes (10) y fee (5). Los IDs de
// departamentos y embudos son los reales verificados en el portal; los usuarios y fichas, sintéticos.
process.env.MARCA = 'carver';
process.env.NODE_ENV = 'test';
process.env.REDIS_URL = '';
process.env.BITRIX_DERIVAR_A = '1313';
process.env.BITRIX_EMBUDOS_PROPIOS = '73,135';
process.env.BITRIX_UF_PROGRAMA = 'UF_PROG';

type Llamada = { method: string; params: any };
const llamadas: Llamada[] = [];
const usuarios: Record<number, any> = {
  1313: { NAME: 'Punto', LAST_NAME: 'Entrada', EMAIL: 'entrada@carver.university', ACTIVE: true, UF_DEPARTMENT: [49] },
  479297: { NAME: 'Advisor', LAST_NAME: 'Uno', EMAIL: 'advisor.uno@carver.university', ACTIVE: true, UF_DEPARTMENT: [193] },
  // Advisor de licenciaturas en data/carver/advisors.json. El teléfono se mueve en las pruebas para
  // comprobar de dónde sale: la ficha de Bitrix manda sobre el número del archivo.
  479681: { NAME: 'Advisor', LAST_NAME: 'Dos', EMAIL: 'advisor.dos@carver.university', ACTIVE: true, UF_DEPARTMENT: [193] },
  685357: { NAME: 'Ejecutiva', LAST_NAME: 'Carver', EMAIL: 'ejecutiva@gmail.com', ACTIVE: true, UF_DEPARTMENT: [511] },
  9: { NAME: 'Ejecutivo', LAST_NAME: 'Postgrados', EMAIL: 'ejecutivo@uautonoma.cl', ACTIVE: true, UF_DEPARTMENT: [5] },
  45: { NAME: 'Resp.', LAST_NAME: 'Autom.', EMAIL: 'robot@uautonoma.cl', ACTIVE: true, UF_DEPARTMENT: [7] },
};
let deals: Record<number, any> = {};
let dealsPorContacto: Record<number, any[]> = {};
let dealsPorLead: Record<number, any[]> = {};
let crmCaido = false;
let rechazaTraspaso = false;

async function crm(method: string, params: any) {
  llamadas.push({ method, params });
  if (crmCaido) throw new Error('Bitrix no responde (simulado)');
  if (method === 'imopenlines.bot.session.transfer' && rechazaTraspaso) throw new Error('OPERATOR_WRONG You cannot redirect to this operator');
  if (method === 'user.get') return [usuarios[params.ID]].filter(Boolean);
  if (method === 'crm.deal.get') return deals[params.id] ?? {};
  if (method === 'crm.deal.list') return params.filter?.LEAD_ID ? (dealsPorLead[params.filter.LEAD_ID] ?? []) : (dealsPorContacto[params.filter?.CONTACT_ID] ?? []);
  if (method === 'tasks.task.add') return { task: { id: 77 } };
  return {};
}
mock.module('../src/bitrix/client.ts', {
  namedExports: {
    callBitrix: crm,
    callCrm: crm,
    callBitrixEnvelope: async () => ({ result: {} }),
    callCrmEnvelope: async () => ({ result: [], total: 0, next: null }),
    callWebhook: async () => ({}),
  },
});
const auditorias: any[] = [];
mock.module('../src/obs/audit.ts', { namedExports: { audit: async (e: any) => void auditorias.push(e) } });

const { getIdentidadAsesor } = await import('../src/crm/directory');
const { derivarAResponsableFijo } = await import('../src/crm/asignacionAsesores');
const { consultarEstadoEstudiante } = await import('../src/crm/estudiantes');
const { getUsuarios, _vaciarCacheUsuarios } = await import('../src/crm/directory');
const { executeTool } = await import('../src/ai/toolRunner');
const { WHATSAPP_PROFILE } = await import('../src/core/channel');
const auth = { domain: 'test.bitrix24.com', access_token: 'tok' } as any;

function reset() {
  llamadas.length = 0;
  auditorias.length = 0;
  deals = {};
  dealsPorContacto = {};
  dealsPorLead = {};
  crmCaido = false;
  rechazaTraspaso = false;
  // Las pruebas cambian la ficha de una misma Advisor (activa, correo, móvil): sin esto, getUsuarios
  // devolvería la que recordó de la prueba anterior.
  _vaciarCacheUsuarios();
}
const de = (m: string) => llamadas.filter((c) => c.method === m);

// ── Hallazgos 1 y 9: con qué nombre se presenta el bot ───────────────────────────────────────────
test('identidad: adopta al asesor de Carver de una negociación propia', async () => {
  reset();
  deals[9001] = { CATEGORY_ID: '135', ASSIGNED_BY_ID: '685357' };
  const id = await getIdentidadAsesor({ deal: 9001 }, auth);
  assert.equal(id?.nombre, 'Ejecutiva Carver');
});

test('identidad: NO se presenta como un ejecutivo de otro equipo (hallazgo 9)', async () => {
  reset();
  deals[9002] = { CATEGORY_ID: '135', ASSIGNED_BY_ID: '9' };
  assert.equal(await getIdentidadAsesor({ deal: 9002 }, auth), null);
});

test('identidad: NO adopta al responsable de una negociación de otro embudo', async () => {
  reset();
  deals[9003] = { CATEGORY_ID: '1', ASSIGNED_BY_ID: '685357' };
  assert.equal(await getIdentidadAsesor({ deal: 9003 }, auth), null);
});

test('identidad: NO se presenta como el robot "Resp. Autom."', async () => {
  reset();
  deals[9004] = { CATEGORY_ID: '73', ASSIGNED_BY_ID: '45' };
  assert.equal(await getIdentidadAsesor({ deal: 9004 }, auth), null);
});

// ── Hallazgos 7 y 9: a quién va la derivación ────────────────────────────────────────────────────
test('derivación: el asesor vigente de Carver conserva el lead y recibe la tarea', async () => {
  reset();
  deals[8001] = { CATEGORY_ID: '135', ASSIGNED_BY_ID: '685357', TITLE: 'Maestría en Psicología – Ana' };
  assert.deepEqual(await derivarAResponsableFijo({ deal: 8001 }, auth), { asesor: 685357, alPuntoDeEntrada: false });
  assert.equal(de('crm.deal.update').length, 0, 'no se le quita el lead');
  assert.equal(de('tasks.task.add')[0].params.fields.RESPONSIBLE_ID, 685357);
  assert.ok(auditorias.some((a) => a.type === 'derivacion' && a.detail.decision === 'tarea_al_asesor_vigente'));
});

test('derivación: un lead en manos de otro equipo pasa al punto de entrada, con constancia del anterior', async () => {
  reset();
  deals[8002] = { CATEGORY_ID: '135', ASSIGNED_BY_ID: '9', TITLE: 'Licenciatura en Psicología – Luis' };
  assert.deepEqual(await derivarAResponsableFijo({ deal: 8002 }, auth), { asesor: 1313, alPuntoDeEntrada: true });
  assert.equal(de('crm.deal.update')[0].params.fields.ASSIGNED_BY_ID, 1313);
  assert.equal(de('tasks.task.add')[0].params.fields.RESPONSIBLE_ID, 1313, 'la tarea NO va al ejecutivo ajeno');
  const nota = de('crm.timeline.comment.add')[0].params.fields.COMMENT;
  assert.match(nota, /Responsable anterior: usuario 9 \(no pertenece al equipo de esta marca\)/);
  assert.ok(auditorias.some((a) => a.type === 'derivacion' && a.detail.motivo === 'otro_equipo' && a.detail.antes === 9));
});

test('derivación: una negociación de otro embudo no se toca', async () => {
  reset();
  deals[8003] = { CATEGORY_ID: '1', ASSIGNED_BY_ID: '9' };
  assert.equal(await derivarAResponsableFijo({ deal: 8003 }, auth), false);
  assert.equal(de('crm.deal.update').length, 0);
  assert.equal(de('tasks.task.add').length, 0);
});

test('derivación: sin negociación en el chat, busca SOLO en los embudos propios del contacto', async () => {
  reset();
  await derivarAResponsableFijo({ contact: 555 }, auth);
  assert.deepEqual(de('crm.deal.list')[0].params.filter['@CATEGORY_ID'], [73, 135]);
  assert.equal(de('crm.deal.list')[0].params.filter.CLOSED, 'N', 'una negociación perdida no es la del chat de hoy');
});

test('derivación: con una negociación cerrada, la tarea va al punto de entrada y nadie se reasigna', async () => {
  // Chat 1460101 (31-10): la negociación del contacto estaba perdida (C73:APOLOGY) y la tarea le
  // llegó al responsable de entonces como si fuera su caso vigente.
  reset();
  deals[8004] = { CATEGORY_ID: '73', ASSIGNED_BY_ID: '685357', TITLE: 'Maestría en Psicología – Eva', CLOSED: 'Y', STAGE_ID: 'C73:APOLOGY' };
  assert.deepEqual(await derivarAResponsableFijo({ deal: 8004 }, auth), { asesor: 1313, alPuntoDeEntrada: true });
  assert.equal(de('crm.deal.update').length, 0, 'ni responsable ni etapa');
  assert.equal(de('tasks.task.add')[0].params.fields.RESPONSIBLE_ID, 1313);
  assert.ok(auditorias.some((a) => a.type === 'derivacion' && a.detail.decision === 'tarea_al_punto_de_entrada_negociacion_cerrada'));
});

// ── Hallazgo 10: estudiantes matriculados ────────────────────────────────────────────────────────
test('estudiante: con negociación de acompañamiento y Advisor verificada, entrega su correo institucional', async () => {
  reset();
  dealsPorContacto[700] = [{ ID: '6001', CATEGORY_ID: '107', STAGE_ID: 'C107:UC_7J3HFK', ASSIGNED_BY_ID: '479297', UF_PROG: 'Maestría en Psicología' }];
  const r: any = await consultarEstadoEstudiante({ contact: 700 }, auth);
  assert.equal(r.matriculado, true);
  assert.equal(r.advisor.email, 'advisor.uno@carver.university');
  assert.equal(r.programa, 'Maestría en Psicología');
  assert.deepEqual(de('crm.deal.list')[0].params.filter['@CATEGORY_ID'].sort(), [107, 135, 73].sort());
});

test('estudiante: sin saber su programa no se inventa una Advisor, se le pregunta', async () => {
  reset();
  dealsPorContacto[701] = [{ ID: '6002', CATEGORY_ID: '107', STAGE_ID: 'C107:NEW', ASSIGNED_BY_ID: '45' }];
  const r: any = await consultarEstadoEstudiante({ contact: 701 }, auth);
  assert.equal(r.matriculado, true);
  assert.equal(r.advisor, null);
  assert.equal(r.motivoSinAdvisor, 'sin_programa');
});

// ── Advisor según el tipo de programa ────────────────────────────────────────────────────────────
// En el embudo 107 el responsable casi nunca es una persona: de 1.030 negociaciones, 968 tienen
// Advisor y el resto quedó con el robot. Sin respaldo por tipo de programa, esos estudiantes
// recibían "no pude verificar quién te acompaña", que es cierto pero no les sirve de nada.
test('estudiante: con el robot a cargo, la Advisor sale del tipo de programa', async () => {
  reset();
  dealsPorContacto[710] = [{ ID: '6010', CATEGORY_ID: '107', STAGE_ID: 'C107:NEW', ASSIGNED_BY_ID: '45', UF_PROG: 'Maestría en Inteligencia Artificial' }];
  const maestria: any = await consultarEstadoEstudiante({ contact: 710 }, auth);
  assert.equal(maestria.advisor.id, 479297, 'las maestrías van a la Advisor de maestrías');

  dealsPorContacto[711] = [{ ID: '6011', CATEGORY_ID: '107', STAGE_ID: 'C107:NEW', ASSIGNED_BY_ID: '45', UF_PROG: 'Licenciatura en Psicología' }];
  const licenciatura: any = await consultarEstadoEstudiante({ contact: 711 }, auth);
  assert.equal(licenciatura.advisor.id, 479681, 'las licenciaturas van a la otra');

  // Los nombres en inglés son los mismos programas: "Bachelor of Science in Psychology".
  dealsPorContacto[712] = [{ ID: '6012', CATEGORY_ID: '107', STAGE_ID: 'C107:NEW', ASSIGNED_BY_ID: '45', UF_PROG: 'Bachelor of Science in Psychology' }];
  assert.equal(((await consultarEstadoEstudiante({ contact: 712 }, auth)) as any).advisor.id, 479681);
});

test('estudiante: manda el TIPO DE PROGRAMA, no quien figure como responsable', async () => {
  // El embudo 107 guarda a los matriculados pero nadie lo trabaja desde Bitrix: las Advisor los
  // atienden desde el ERP. Entonces el responsable de esas negociaciones es un campo que nadie
  // mantiene, y elegir por ahi es creerle a un dato viejo. El tipo de programa es un hecho del
  // estudiante, no una convencion del CRM.
  reset();
  dealsPorContacto[713] = [{ ID: '6013', CATEGORY_ID: '107', STAGE_ID: 'C107:NEW', ASSIGNED_BY_ID: '479297', UF_PROG: 'Licenciatura en Psicologia' }];
  const r: any = await consultarEstadoEstudiante({ contact: 713 }, auth);
  assert.equal(r.advisor.id, 479681, 'la Advisor de licenciaturas, aunque el deal diga otra cosa');
});

test('estudiante: una maestria va a la Advisor de maestrias aunque el deal diga otra', async () => {
  reset();
  dealsPorContacto[730] = [{ ID: '6030', CATEGORY_ID: '107', STAGE_ID: 'C107:NEW', ASSIGNED_BY_ID: '479681', UF_PROG: 'Maestria en Psicologia' }];
  const r: any = await consultarEstadoEstudiante({ contact: 730 }, auth);
  assert.equal(r.advisor.id, 479297);
});

test('estudiante: si su ficha no trae el programa, sirve el que declara la persona', async () => {
  // El campo viene vacio a menudo en el embudo 107. Preguntarselo y volver a consultar es mejor que
  // dejarlo sin respuesta; ya esta verificado como matriculado, asi que lo peor que puede pasar es
  // que reciba el contacto de la otra Advisor.
  reset();
  dealsPorContacto[731] = [{ ID: '6031', CATEGORY_ID: '107', STAGE_ID: 'C107:NEW', ASSIGNED_BY_ID: '45' }];
  const sinDecir: any = await consultarEstadoEstudiante({ contact: 731 }, auth);
  assert.equal(sinDecir.motivoSinAdvisor, 'sin_programa');

  const declarado: any = await consultarEstadoEstudiante({ contact: 731 }, auth, 'Maestria en Inteligencia Artificial');
  assert.equal(declarado.advisor.id, 479297);
  assert.equal(declarado.programa, 'Maestria en Inteligencia Artificial');
});

test('estudiante: lo que diga la persona NO le gana al programa de su ficha', async () => {
  reset();
  dealsPorContacto[732] = [{ ID: '6032', CATEGORY_ID: '107', STAGE_ID: 'C107:NEW', ASSIGNED_BY_ID: '45', UF_PROG: 'Licenciatura en Psicologia' }];
  const r: any = await consultarEstadoEstudiante({ contact: 732 }, auth, 'Maestria en Psicologia');
  assert.equal(r.advisor.id, 479681, 'manda la ficha');
  assert.equal(r.programa, 'Licenciatura en Psicologia');
});

test('estudiante: un programa sin Advisor asignada no se adivina', async () => {
  // Los cursos de educación continua y los diplomados no tienen Advisor en el embudo 107. Mandar al
  // estudiante con alguien que no lo acompaña es peor que decirle el canal oficial.
  reset();
  dealsPorContacto[714] = [{ ID: '6014', CATEGORY_ID: '107', STAGE_ID: 'C107:NEW', ASSIGNED_BY_ID: '45', UF_PROG: 'Curso de Educación Continua en Hacking Ético' }];
  const r: any = await consultarEstadoEstudiante({ contact: 714 }, auth);
  assert.equal(r.advisor, null);
  assert.equal(r.motivoSinAdvisor, 'programa_sin_advisor');
});

test('estudiante: una Advisor de la tabla que ya no está activa no se entrega', async () => {
  // El archivo dice QUIÉN; Bitrix dice SI TODAVÍA. Si alguien se va de Carver, su nombre deja de
  // salir sin que haya que acordarse de editar el archivo.
  reset();
  usuarios[479681].ACTIVE = false;
  dealsPorContacto[715] = [{ ID: '6015', CATEGORY_ID: '107', STAGE_ID: 'C107:NEW', ASSIGNED_BY_ID: '45', UF_PROG: 'Licenciatura en Ingeniería Informática' }];
  const r: any = await consultarEstadoEstudiante({ contact: 715 }, auth);
  usuarios[479681].ACTIVE = true;
  assert.equal(r.advisor, null);
  assert.match(r.motivoSinAdvisor, /^advisor_de_tabla_/);
});

test('estudiante: el telefono es el institucional de las Advisor, nunca su movil personal', async () => {
  // Correccion de la direccion: hay UN numero por el que se escribe a las Advisor. El movil que
  // algunas tienen cargado en Bitrix es un dato del empleado, no un canal de atencion: repartirlo a
  // los estudiantes es dar el celular de alguien que no dio permiso.
  reset();
  usuarios[479681].PERSONAL_MOBILE = '+51900846196';
  dealsPorContacto[716] = [{ ID: '6016', CATEGORY_ID: '107', STAGE_ID: 'C107:NEW', ASSIGNED_BY_ID: '45', UF_PROG: 'Licenciatura en Psicologia' }];
  const r: any = await consultarEstadoEstudiante({ contact: 716 }, auth);
  delete usuarios[479681].PERSONAL_MOBILE;
  assert.equal(r.advisor.telefono, '+14073165413');
  assert.notEqual(r.advisor.telefono, '+51900846196', 'el movil personal de Bitrix no se entrega');
});

test('estudiante: la Advisor real del caso tambien entrega el telefono institucional', async () => {
  reset();
  usuarios[479297].PERSONAL_MOBILE = '+56911112222';
  dealsPorContacto[717] = [{ ID: '6017', CATEGORY_ID: '107', STAGE_ID: 'C107:NEW', ASSIGNED_BY_ID: '479297', UF_PROG: 'Maestria en Psicologia' }];
  const r: any = await consultarEstadoEstudiante({ contact: 717 }, auth);
  delete usuarios[479297].PERSONAL_MOBILE;
  assert.equal(r.advisor.telefono, '+14073165413');
  assert.equal(r.advisor.email, 'advisor.uno@carver.university');
});

test('getUsuarios: en Carver NO trae el movil de la ficha, aunque Bitrix lo tenga', async () => {
  // Los numeros del equipo de Carver estan desactualizados. Se corta aca, en el unico punto que lee
  // PERSONAL_MOBILE, para que ningun consumidor nuevo pueda volver a entregarlo por descuido.
  reset();
  usuarios[479297].PERSONAL_MOBILE = '+56999998888';
  const [u] = await getUsuarios([479297], auth);
  delete usuarios[479297].PERSONAL_MOBILE;
  assert.equal(u.telefono, undefined);
  assert.equal(u.email, 'advisor.uno@carver.university', 'el resto de la ficha sigue llegando');
});

test('advisors.json: correos institucionales y UN telefono en formato internacional', async () => {
  const { readFileSync } = await import('node:fs');
  const j = JSON.parse(readFileSync(new URL('../data/carver/advisors.json', import.meta.url), 'utf8'));
  assert.ok(j.advisors.length >= 2);
  assert.match(j.telefonoAdvisors, /^\+[1-9]\d{7,14}$/, 'el telefono de las Advisor, en formato internacional');
  for (const a of j.advisors) {
    assert.ok(Number.isInteger(a.userId) && a.userId > 0, `${a.nombre} sin userId`);
    assert.match(a.email, /@carver\.university$/, `${a.nombre} con correo no institucional`);
    assert.ok(a.tipos.length, `${a.nombre} sin tipos de programa`);
    // Un numero por Advisor volveria a abrir la puerta a cargar ahi un movil personal.
    assert.equal(a.telefono, undefined, `${a.nombre} no debe tener telefono propio`);
  }
});

test('estudiante: un correo que no es institucional no se entrega', async () => {
  reset();
  const antes = usuarios[479297].EMAIL;
  usuarios[479297].EMAIL = 'advisor.uno@gmail.com';
  dealsPorContacto[702] = [{ ID: '6003', CATEGORY_ID: '107', STAGE_ID: 'C107:NEW', ASSIGNED_BY_ID: '45', UF_PROG: 'Maestria en Psicologia' }];
  const r: any = await consultarEstadoEstudiante({ contact: 702 }, auth);
  usuarios[479297].EMAIL = antes;
  assert.equal(r.advisor, null);
  assert.equal(r.motivoSinAdvisor, 'advisor_de_tabla_correo_no_institucional');
});

test('estudiante: matriculado por etapa ganada, aunque todavía no tenga negociación de acompañamiento', async () => {
  reset();
  dealsPorContacto[703] = [{ ID: '6004', CATEGORY_ID: '73', STAGE_ID: 'C73:WON', ASSIGNED_BY_ID: '685357' }];
  const r: any = await consultarEstadoEstudiante({ contact: 703 }, auth);
  assert.equal(r.matriculado, true);
  assert.equal(r.advisor, null);
});

test('estudiante: sin fichas de estudiante → no matriculado; retirado → no matriculado', async () => {
  reset();
  assert.equal(((await consultarEstadoEstudiante({ contact: 704 }, auth)) as any).matriculado, false);
  dealsPorContacto[705] = [{ ID: '6005', CATEGORY_ID: '107', STAGE_ID: 'C107:LOSE', ASSIGNED_BY_ID: '479297' }];
  assert.equal(((await consultarEstadoEstudiante({ contact: 705 }, auth)) as any).matriculado, false);
});

test('estudiante: sin contacto no se presume nada; con Bitrix caído se informa el error', async () => {
  reset();
  assert.equal(((await consultarEstadoEstudiante({}, auth)) as any).motivo, 'sin_contacto_para_verificar');
  crmCaido = true;
  assert.deepEqual(await consultarEstadoEstudiante({ contact: 706 }, auth), { ok: false, error: 'CRM_NO_DISPONIBLE' });
});

// ── Herramientas de punta a punta ────────────────────────────────────────────────────────────────
const ctx = (extra: any = {}) => ({
  profile: WHATSAPP_PROFILE,
  auth,
  conversationId: `chat-${Math.random().toString(36).slice(2)}`,
  crmEntities: {},
  chatId: '123',
  ...extra,
});

// El numero de las Advisor es para ESTUDIANTES MATRICULADOS. La compuerta esta en que
// consultarEstadoEstudiante solo arma el bloque con datos de contacto cuando matriculado es true;
// para cualquier otro caso la herramienta devuelve el canal oficial y nada mas.
test('el numero de las Advisor NO sale si la persona no es estudiante matriculado', async () => {
  reset();
  // Un prospecto: negociacion comercial abierta, sin ficha en el embudo de acompanamiento (107).
  dealsPorContacto[720] = [{ ID: '6020', CATEGORY_ID: '73', STAGE_ID: 'C73:UC_KY8NN7', ASSIGNED_BY_ID: '479297', UF_PROG: 'Maestria en Psicologia' }];
  const prospecto: any = await executeTool('consultar_estado_estudiante', {}, ctx({ crmEntities: { contact: 720 } }) as any);
  assert.equal(prospecto.matriculado, false);
  assert.doesNotMatch(JSON.stringify(prospecto), /4073165413/, 'ni el numero ni nada parecido');

  // Alguien de quien no se puede verificar la identidad tampoco lo recibe.
  const sinContacto: any = await executeTool('consultar_estado_estudiante', {}, ctx() as any);
  assert.equal(sinContacto.matriculado, false);
  assert.doesNotMatch(JSON.stringify(sinContacto), /4073165413/);

  // Y una ficha retirada del embudo de acompanamiento deja de ser estudiante.
  dealsPorContacto[721] = [{ ID: '6021', CATEGORY_ID: '107', STAGE_ID: 'C107:LOSE', ASSIGNED_BY_ID: '479297', UF_PROG: 'Maestria en Psicologia' }];
  const retirado: any = await executeTool('consultar_estado_estudiante', {}, ctx({ crmEntities: { contact: 721 } }) as any);
  assert.equal(retirado.matriculado, false);
  assert.doesNotMatch(JSON.stringify(retirado), /4073165413/);
});

test('el numero SI sale para un estudiante matriculado verificado', async () => {
  reset();
  dealsPorContacto[722] = [{ ID: '6022', CATEGORY_ID: '107', STAGE_ID: 'C107:NEW', ASSIGNED_BY_ID: '45', UF_PROG: 'Maestria en Psicologia' }];
  const r: any = await executeTool('consultar_estado_estudiante', {}, ctx({ crmEntities: { contact: 722 } }) as any);
  assert.equal(r.matriculado, true);
  assert.equal(r.advisor.telefono, '+14073165413');
  assert.match(r.nota, /WhatsApp \+14073165413/);
});

test('herramienta de precio: el fee viaja SOLO si el cliente lo preguntó (hallazgo 5)', async () => {
  reset();
  const sinPregunta: any = await executeTool('consultar_condiciones_comerciales', { programa: 'Maestría en Salud Mental' }, ctx({ ultimoMensajeCliente: '¿Cuánto cuesta?' }) as any);
  assert.equal(sinPregunta.costosAdicionales, undefined);
  const conPregunta: any = await executeTool(
    'consultar_condiciones_comerciales',
    { programa: 'Maestría en Salud Mental' },
    ctx({ ultimoMensajeCliente: '¿Hay que pagar algo por la titulación?' }) as any,
  );
  assert.equal(conPregunta.costosAdicionales.titulacionUsd, 125);
});

test('escalar_a_humano: el bot que habla como el asesor no se nombra en tercera persona', async () => {
  reset();
  deals[8100] = { CATEGORY_ID: '135', ASSIGNED_BY_ID: '685357', TITLE: 'x' };
  const r: any = await executeTool(
    'escalar_a_humano',
    { motivo: 'quiere avanzar' },
    ctx({ crmEntities: { deal: 8100 }, identidadAsesor: { nombre: 'Ejecutiva Carver' }, sesionOpenLines: '42' }) as any,
  );
  assert.equal(r.asesor, null);
  assert.match(r.mensaje, /primera persona/);
});

test('escalar_a_humano: sin asesor asignado tampoco anuncia que "un asesor lo contactará"', async () => {
  // Visitante nuevo del Live Chat: no hay identidad de asesor que adoptar, el bot se presentó como el
  // equipo de admisiones, y la derivación sigue siendo interna.
  reset();
  deals[8100] = { CATEGORY_ID: '135', ASSIGNED_BY_ID: '685357', TITLE: 'x' };
  const r: any = await executeTool('escalar_a_humano', { motivo: 'quiere avanzar' }, ctx({ crmEntities: { deal: 8100 }, sesionOpenLines: '42' }) as any);
  assert.equal(r.asesor, null);
  assert.match(r.mensaje, /primera persona/);
  assert.doesNotMatch(r.mensaje, /lo contactará/);
});

test('soporte a estudiante: la derivación va a SU Advisor, sin tocar la negociación comercial ni silenciar al bot', async () => {
  reset();
  // El programa define la Advisor, asi que la ficha tiene que traerlo.
  dealsPorContacto[710] = [{ ID: '6010', CATEGORY_ID: '107', STAGE_ID: 'C107:PREPAYMENT_INVOI', ASSIGNED_BY_ID: '479297', UF_PROG: 'Maestria en Psicologia' }];
  const c = ctx({ crmEntities: { contact: 710, deal: 8200 } });
  const estado: any = await executeTool('consultar_estado_estudiante', {}, c as any);
  assert.equal(estado.advisor.email, 'advisor.uno@carver.university');
  assert.match(estado.nota, /NO le ofrezcas programas/);
  const r: any = await executeTool('escalar_a_humano', { motivo: 'no puede entrar a la plataforma', tipo: 'soporte_estudiante' }, c as any);
  assert.equal(r.tipo, 'soporte_estudiante');
  assert.equal(de('tasks.task.add')[0].params.fields.RESPONSIBLE_ID, 479297);
  assert.deepEqual(de('tasks.task.add')[0].params.fields.UF_CRM_TASK, ['D_6010'], 'la tarea cuelga de la ficha de acompañamiento');
  assert.equal(de('crm.deal.update').length, 0, 'no reasigna nada');
  assert.notEqual((c as any).transferirAOperador, true, 'no entrega la sesión a la cola de ventas');
});

// ── A quién va el CHAT al derivar (03-11-2026) ───────────────────────────────────────────────────
// La negociación y la tarea quedaban con el punto de entrada, pero el chat iba a la cola de la línea
// y Bitrix se lo daba a cualquiera de sus operadores. Ahora, sin asesor vigente, va a esa persona.
test('escalar sin asesor vigente: el chat va al punto de entrada; con asesor vigente, a ese asesor', async () => {
  const { config } = await import('../src/config');
  const antes = { dias: config.horarioAsesoresDias, ini: config.horarioAsesoresInicio, fin: config.horarioAsesoresFin };
  // El equipo trabaja a toda hora: así no se retiene el chat por la hora en que corra la prueba.
  Object.assign(config, { horarioAsesoresDias: [0, 1, 2, 3, 4, 5, 6], horarioAsesoresInicio: '00:00', horarioAsesoresFin: '24:00' });
  const escalar = async (crmEntities: any) => {
    const c: any = ctx({ crmEntities });
    await executeTool('escalar_a_humano', { motivo: 'quiere hablar con una persona' }, c);
    assert.equal(c.transferirAOperador, true);
    return c.entregarA;
  };

  reset();
  assert.equal(await escalar({ contact: 556 }), 1313, 'chat con solo un contacto, sin negociación abierta');
  reset();
  deals[8002] = { CATEGORY_ID: '135', ASSIGNED_BY_ID: '9', TITLE: 'x' };
  assert.equal(await escalar({ deal: 8002 }), 1313, 'negociación en manos de otro equipo');
  reset();
  deals[8004] = { CATEGORY_ID: '73', ASSIGNED_BY_ID: '685357', TITLE: 'x', CLOSED: 'Y', STAGE_ID: 'C73:APOLOGY' };
  assert.equal(await escalar({ deal: 8004 }), 1313, 'negociación cerrada');
  reset();
  deals[8001] = { CATEGORY_ID: '135', ASSIGNED_BY_ID: '685357', TITLE: 'x' };
  assert.equal(await escalar({ deal: 8001 }), 685357, 'con asesor vigente, a ese asesor: la cola de la línea 31 es solo la coordinadora (09-12-2026)');

  Object.assign(config, { horarioAsesoresDias: antes.dias, horarioAsesoresInicio: antes.ini, horarioAsesoresFin: antes.fin });
});

test('entregar el chat: a la persona; si Bitrix no lo acepta, a la cola para que no quede sin nadie', async () => {
  const { entregarSesion } = await import('../src/crm/entregaChat');
  reset();
  assert.equal(await entregarSesion('123', 1313, auth), 'persona');
  assert.deepEqual(de('imopenlines.bot.session.transfer')[0].params, { CHAT_ID: '123', USER_ID: 1313, LEAVE: 'N' });
  assert.equal(de('imopenlines.bot.session.operator').length, 0);

  reset();
  rechazaTraspaso = true;
  assert.equal(await entregarSesion('123', 1313, auth), 'cola');
  assert.equal(de('imopenlines.bot.session.operator').length, 1);

  reset();
  assert.equal(await entregarSesion('123', 0, auth), 'cola', 'sin destino, la cola de siempre');
  assert.equal(de('imopenlines.bot.session.transfer').length, 0);
});

test('herramienta de brochure: un NOOC devuelve ok=false sin enlace', async () => {
  reset();
  const r: any = await executeTool('obtener_brochure', { programa: 'Hacking ético' }, ctx() as any);
  assert.equal(r.ok, false);
  assert.equal(r.url, undefined);
  assert.ok(auditorias.some((a) => a.type === 'brochure' && a.detail.motivo === 'programa_no_comercializable'));
});

test('información institucional: toda consulta queda auditada, se tenga o no el dato', async () => {
  // Esta prueba afirmaba que el calendario NO estaba disponible. Era una foto del dato —el tema
  // estaba pendiente— y quedó en rojo al cargarlo con el documento de la dirección. Lo que debe
  // sostenerse es que la consulta se audite siempre: así se ve qué preguntan y qué falta responder.
  reset();
  const r: any = await executeTool('consultar_informacion_institucional', { tema: 'calendario_ingresos' }, ctx() as any);
  assert.equal(r.ok, true);
  const a = auditorias.find((x) => x.type === 'conocimiento' && x.detail.tema === 'calendario_ingresos');
  assert.ok(a, 'la consulta debe quedar auditada');
  assert.equal(a.detail.disponible, r.disponible, 'la auditoría registra si se pudo responder');
});

test('información institucional: un tema que no existe devuelve la instrucción de no inventar', async () => {
  // Antes se probaba con "enlace_postulacion", que estaba cargado pero vacío. Ese tema ya no existe
  // —el bot toma los antecedentes él mismo— así que ahora se prueba con uno inventado, que es el
  // caso que de verdad hay que cubrir: el modelo pidiendo algo que no está.
  reset();
  const r: any = await executeTool('consultar_informacion_institucional', { tema: 'requisitos_visa' }, ctx() as any);
  assert.equal(r.ok, false);
  assert.equal(r.error, 'TEMA_DESCONOCIDO');
  assert.match(r.instruccion, /NO lo inventes/);
});

// En el primer mensaje el chat solo tiene el LEAD (a nombre de la coordinadora), aunque un robot ya lo
// convirtió en negociación y la asignó a un asesor. El bot se presentaba como la coordinadora en 179 de
// 196 chats de los anuncios (07 al 10-12-2026).
test('identidad: con solo el lead, adopta al asesor de la negociación que salió de él', async () => {
  reset();
  dealsPorLead[7001] = [{ ID: '9101', CATEGORY_ID: '73', ASSIGNED_BY_ID: '479297', CLOSED: 'N' }];
  const id = await getIdentidadAsesor({ lead: 7001 }, auth);
  assert.equal(id?.nombre, 'Advisor Uno');
  const busqueda = de('crm.deal.list')[0];
  assert.equal(busqueda.params.filter.LEAD_ID, 7001);
});

test('identidad: sin negociación propia que salga del lead, manda el lead como antes', async () => {
  reset();
  const id = await getIdentidadAsesor({ lead: 7002 }, auth);
  assert.equal(id, null, 'el lead del mock no tiene responsable');
});
