import { test } from 'node:test';
import assert from 'node:assert/strict';

// marca.ts: el MISMO código atiende a Postgrados o a Carver según MARCA (ver src/marca.ts). Acá se
// fija el lado Carver; el default (Postgrados) se verifica en marcaPostgrados.test.ts. Van en archivos
// separados a propósito: marca.ts resuelve la marca UNA vez al importarse, así que no se puede
// cambiar dentro del mismo proceso.
process.env.MARCA = 'carver';
process.env.NODE_ENV = 'test';
process.env.REDIS_URL = '';

const { marca } = await import('../src/marca');
const { config } = await import('../src/config');
const { PROGRAMAS } = await import('../src/ai/catalog');
const { getDetalle } = await import('../src/ai/detalles');
const { SYSTEM_PROMPT } = await import('../src/ai/prompt');
const { consultarProgramas } = await import('../src/core/catalogTool');
const { WHATSAPP_PROFILE } = await import('../src/core/channel');
const { tools } = await import('../src/ai/tools');
const { buscarProgramas } = await import('../src/ai/catalog');

test('marca=carver: identidad y oferta son las de Carver University, no las de Postgrados', () => {
  assert.equal(marca.key, 'carver');
  // Carver se presenta con el nombre del asesor a cargo, no con el del bot (sePresentaComoAsesor),
  // así que la línea de identidad ya no dice "Eres Sofía" sino que instruye adoptar ese nombre. El
  // 13-11-2026 se probó «el orientador académico» que presenta al asesor aparte, y se descartó.
  assert.match(SYSTEM_PROMPT, /orientación académica de este caso en Carver University/);
  assert.match(SYSTEM_PROMPT, /preséntate con ESE nombre/);
  assert.match(SYSTEM_PROMPT, /NUNCA digas que eres un bot/);
  assert.doesNotMatch(SYSTEM_PROMPT, /ASESOR A CARGO|no tienes nombre propio/);
  assert.doesNotMatch(SYSTEM_PROMPT, /Universidad Autónoma de Chile/);
  assert.doesNotMatch(SYSTEM_PROMPT, /magísteres|diplomados/);
});

test('marca=carver: carga el catálogo de Carver (licenciaturas, maestrías y cursos)', () => {
  const tipos = new Set(PROGRAMAS.map((p) => p.tipo));
  assert.ok(PROGRAMAS.length >= 30, `esperaba el catálogo de Carver, hay ${PROGRAMAS.length}`);
  assert.deepEqual([...tipos].sort(), ['curso', 'licenciatura', 'maestria']);
  assert.ok(!PROGRAMAS.some((p) => /Magíster/i.test(p.nombre)), 'no debe quedar ningún programa de Postgrados');
});

test('marca=carver: consultar_programas DEVUELVE resultados (no filtra por la planilla comercial de Postgrados)', () => {
  // Trampa real: esa planilla es de Postgrados; si se aplicara acá, ningún programa de Carver
  // figuraría en ella y el bot respondería "no encontré programas" a todo.
  const r: any = consultarProgramas({ texto: 'psicología' }, WHATSAPP_PROFILE.catalog.consultar);
  assert.ok(r.total > 0, 'una búsqueda real no puede volver vacía');
  assert.ok(r.programas.some((p: any) => /Psicología/i.test(p.nombre)));
});

test('marca=carver: SÍ lleva la herramienta de precios (ya tiene planilla validada por la dirección)', () => {
  assert.ok(WHATSAPP_PROFILE.toolNames.includes('consultar_condiciones_comerciales'));
  assert.ok(WHATSAPP_PROFILE.toolNames.includes('consultar_programas'));
  assert.ok(WHATSAPP_PROFILE.toolNames.includes('escalar_a_humano'));
});

// Las reglas que más fácil se rompen al cotizar Carver: contado y semestral ya vienen con el
// beneficio aplicado, así que restarles otro 50% da un precio que no existe; y son las únicas dos
// formas de pago sin matrícula.
test('marca=carver: el prompt cotiza con la planilla y protege las reglas de las formas de pago', () => {
  assert.match(SYSTEM_PROMPT, /consultar_condiciones_comerciales/);
  assert.match(SYSTEM_PROMPT, /NUNCA les restes otro 50%/);
  assert.match(SYSTEM_PROMPT, /ÚNICA forma de pago que cobra matrícula/);
  // Hallazgo 6 (auditoría oct-2026): los NOOCs dejaron de ofrecerse como "cursos gratis".
  assert.match(SYSTEM_PROMPT, /CURSOS CORTOS \(NOOCs y educación continua\): NO forman parte de la oferta/);
  assert.doesNotMatch(SYSTEM_PROMPT, /CURSOS CORTOS: son GRATIS/);
  // Hallazgo 5: los costos fuera del arancel ya no se mencionan "si preguntan por el total".
  assert.match(SYSTEM_PROMPT, /NO los menciones por iniciativa propia/);
});

// Contenido que entregó Admisión (oct 2026): el prompt enruta las tres prioridades a la base
// verificable y ya NO afirma que los testimonios no existan.
test('marca=carver: el prompt enruta reconocimiento, operativos y testimonios a la base verificable', () => {
  assert.match(SYSTEM_PROMPT, /reconocimiento_titulo/);
  assert.match(SYSTEM_PROMPT, /datos_operativos/);
  assert.match(SYSTEM_PROMPT, /prueba_social/);
  // El bloque de testimonios cambió de "no hay testimonios" a "hay testimonios aprobados".
  assert.match(SYSTEM_PROMPT, /testimonios\s+AUTORIZADOS por la dirección/);
  assert.doesNotMatch(SYSTEM_PROMPT, /no hay una página de testimonios/);
  // El guardarraíl de cumplimiento se mantiene: nunca inventar un testimonio.
  assert.match(SYSTEM_PROMPT, /NUNCA inventes un testimonio/);
});

// La cotización real, contra la planilla validada: los números deben calzar con los que la asesora
// le dio a una clienta en la conversación que originó esta carga.
test('marca=carver: cotiza Licenciatura en Psicología con las cifras de la planilla', async () => {
  const { buscarCondicionesCarver } = await import('../src/core/condicionesCarver');
  const r: any = buscarCondicionesCarver('Licenciatura en Psicología');

  assert.equal(r.encontrado, true);
  assert.equal(r.arancelLista, 8000);
  assert.equal(r.beca.pct, 50);
  assert.equal(r.beca.arancel, 4000);
  assert.equal(r.formasDePago.mensualidades.cuotas, 40);
  assert.equal(r.formasDePago.mensualidades.montoCuota, 100);
  assert.equal(r.formasDePago.mensualidades.matricula, 50);
  assert.equal(r.formasDePago.contado.porAnio, 585);
  assert.equal(r.formasDePago.contado.total, 2340);
  assert.equal(r.formasDePago.contado.matricula, 0, 'contado NO cobra matrícula');
  // Hallazgo 5: sin pregunta explícita, la cotización no trae los costos fuera del arancel.
  assert.equal(r.costosAdicionales, undefined, 'el fee de titulación no viaja en una cotización normal');
  const conCostos: any = buscarCondicionesCarver('Licenciatura en Psicología', { incluirCostosAdicionales: true });
  assert.equal(conCostos.costosAdicionales.titulacionUsd, 125, 'ante la pregunta explícita, la cifra es la validada');
});

test('marca=carver: un NOOC no se cotiza (ni el certificado): no forma parte de la oferta', async () => {
  // Hallazgo 6. Antes devolvía "gratis, certificado USD 20" y el bot lo ofrecía.
  const { buscarCondicionesCarver } = await import('../src/core/condicionesCarver');
  const r: any = buscarCondicionesCarver('Hacking ético');
  assert.equal(r.comercializable, false);
  assert.equal(r.gratis, undefined);
  assert.doesNotMatch(JSON.stringify(r), /certificado|arancelLista/i);
});

// Cupos completos: SÍ se cotiza, porque la persona necesita el valor para decidir si espera a marzo
// de 2027. Lo que no se hace es prometer cupo ni fecha de inicio. Esconderlos hacía perder
// interesados en los dos programas de mayor valor del catálogo (las licenciaturas de USD 8.000).
test('marca=carver: un programa con cupos completos se cotiza, avisando que la matrícula reabre', async () => {
  const { buscarCondicionesCarver } = await import('../src/core/condicionesCarver');
  const r: any = buscarCondicionesCarver('Licenciatura en Ingeniería Informática');
  assert.equal(r.arancelLista, 8000, 'debe dar el valor para que pueda decidir');
  assert.match(r.nota, /NO DISPONIBLE AHORA/);
  assert.match(r.nota, /MARZO DE 2027/);
  assert.match(r.nota, /Dilo CLARAMENTE antes del precio/, 'no debe parecer que puede inscribirse hoy');
  assert.match(r.nota, /NO prometas cupo ni fecha de inicio/);
});

// Y aparecen en el catálogo, marcados: antes se filtraban y el bot decía que no existían.
test('marca=carver: los programas con cupos completos aparecen en el catálogo, con su disponibilidad', () => {
  const r: any = consultarProgramas({ tipo: 'licenciatura' }, WHATSAPP_PROFILE.catalog.consultar);
  assert.equal(r.total, 3, 'las tres licenciaturas, no solo la que está abierta');
  const cerrada = r.programas.find((p: any) => /Ingeniería Informática/.test(p.nombre));
  assert.equal(cerrada.disponible, false);
  assert.match(cerrada.disponibilidad, /MARZO DE 2027/);
  assert.match(cerrada.disponibilidad, /No lo ofrezcas como opción actual/);
  const abierta = r.programas.find((p: any) => /Psicología/.test(p.nombre));
  assert.equal(abierta.disponibilidad, undefined, 'la que está abierta no lleva aviso');
});

test('marca=carver: el detalle de un programa trae requisitos y modalidad, pero NO precio', () => {
  const d = getDetalle({ nombre: 'Maestría en Psicología' });
  assert.ok(d, 'debe encontrar la maestría por nombre');
  assert.match(String(d!.requisitos), /título profesional|cédula/i);
  assert.match(String(d!.modalidad), /en línea/i);
  assert.equal(d!.arancel, undefined, 'el precio queda fuera hasta que Carver confirme cuál rige');
});

// El esquema de consultar_programas es lo ÚNICO que el modelo ve para elegir el tipo. Estaba cableado
// a Postgrados (enum magister/diplomado/especialidad) y Carver usa licenciatura/maestria/curso, así
// que al preguntar "¿qué maestrías tienen?" el modelo mandaba el único valor parecido que el esquema
// ofrecía —"magister"— y el catálogo devolvía CERO en silencio: el bot contestaba que no tenía
// programas disponibles. Se detectó en la primera prueba real contra el servicio de Carver.
test('marca=carver: cada tipo del esquema de consultar_programas existe de verdad en el catálogo', async () => {
  const t: any = tools.find((x: any) => x.name === 'consultar_programas');
  const tipos: string[] = t.input_schema.properties.tipo.enum;
  // Sin "curso": lo que el esquema no ofrece, el modelo no lo puede buscar ni ofrecer (hallazgo 6).
  assert.deepEqual(tipos, ['licenciatura', 'maestria'], 'el enum es el de la oferta comercial de Carver');
  for (const tipo of tipos) {
    assert.ok(buscarProgramas({ tipo }).length > 0, `el tipo "${tipo}" del esquema no devuelve ningún programa`);
  }
});

test('marca=carver: no ofrece el filtro por facultad (sus programas no tienen facultad)', async () => {
  const t: any = tools.find((x: any) => x.name === 'consultar_programas');
  assert.ok(!('facultad' in t.input_schema.properties), 'ofrecerlo haría filtrar por facultades que ningún programa tiene');
  assert.ok(/Carver University/.test(String(t.description)), 'la descripción nombra el catálogo correcto');
});

test('consultar_programas: el filtro de tipo tolera la grafía natural del modelo (tilde y mayúscula)', async () => {
  // "Maestría" es como se escribe en español; sin normalizar no coincidía con 'maestria' y daba cero.
  assert.equal(buscarProgramas({ tipo: 'Maestría' }).length, buscarProgramas({ tipo: 'maestria' }).length);
  assert.ok(buscarProgramas({ tipo: 'MAESTRIA' }).length > 0);
});

// Las dos marcas viven en el MISMO portal de Bitrix24, así que el ítem de menú del panel no puede
// llamarse igual: al instalar la segunda app quedaban dos entradas "Agente Postgrados" y no había
// forma de distinguir cuál panel abría cada una.
test('marca=carver: el panel se registra con el nombre de la marca, no con el de Postgrados', async () => {
  assert.equal(marca.etiquetaPanel, 'Carver');
  assert.ok(!/Postgrados/.test(`Agente ${marca.etiquetaPanel}`), 'el título no puede decir Postgrados');
});

// El panel es el MISMO archivo HTML para las dos marcas. Estaba cableado a Postgrados: el título
// decía "Agente de Postgrados — Panel" y el subtítulo "Universidad Autónoma de Chile", así que al
// abrirlo desde Carver se veía la institución equivocada.
test('marca=carver: el panel se sirve con el título y la organización de Carver', async () => {
  const { readFileSync } = await import('node:fs');
  const { fileURLToPath } = await import('node:url');
  const html = readFileSync(fileURLToPath(new URL('../public/dashboard/index.html', import.meta.url)), 'utf8');

  // El HTML estático no puede nombrar una institución: se inyecta al servirlo.
  assert.ok(!/Universidad Autónoma/.test(html), 'el HTML no debe traer la institución escrita');
  assert.ok(html.includes('{{PANEL_TITULO}}') && html.includes('{{PANEL_ORGANIZACION}}'));
  assert.ok(html.includes('{{TIPOS_PROGRAMA}}'), 'los tipos de programa también salen de la marca');

  // Y las secciones que no aplican a toda marca tienen que poder ocultarse.
  for (const id of ['secPiloto', 'secMarchaBlanca', 'secFacultad']) {
    assert.ok(html.includes(`id="${id}"`), `falta el ancla ${id} para poder ocultar la sección`);
  }
});

// Sin MARCHA_BLANCA_PROGRAMAS, la lista por defecto son los 2 diplomados piloto de Postgrados, con
// sus asesores y su embudo. Se aplicaba a CUALQUIER marca, así que el panel de Carver mostraba la
// proyección del correo de lanzamiento de Postgrados y una tabla con programas que Carver no dicta.
test('marca=carver: sin configuración explícita NO hereda los programas piloto de Postgrados', async () => {
  assert.equal(config.marchaBlancaProgramas.length, 0, 'una marca sin piloto propio no debe traer el de otra');
});

// El bot de Carver habla con el nombre del asesor dueño de la negociación: el cliente conversa desde
// el primer mensaje con la persona que después va a seguir su caso. Siempre (el usuario, 13-11-2026).
test('marca=carver: el bloque de identidad hace que el bot hable como el asesor, con sus datos', async () => {
  const { bloqueIdentidad } = await import('../src/ai/agentLoop');
  const b = bloqueIdentidad({ nombre: 'Persona Uno', email: 'persona.uno@carver.university' }, true);

  assert.match(b, /tu nombre es Persona Uno/);
  assert.match(b, /habla en primera persona como esa persona/);
  assert.match(b, /persona\.uno@carver\.university/);
  assert.match(b, /solo si el cliente lo pide/, 'los datos de contacto no se ofrecen por iniciativa propia');
  assert.match(b, /NUNCA digas que eres un bot/);
  assert.doesNotMatch(b, /ASESOR A CARGO|Tú NO eres/, 'el bot no presenta al asesor como otra persona');

  // Sin correo ni teléfono, no debe inventarlos ni dejar huecos.
  const soloNombre = bloqueIdentidad({ nombre: 'Persona Dos' }, true);
  assert.match(soloNombre, /tu nombre es Persona Dos/);
  assert.doesNotMatch(soloNombre, /correo es|teléfono es/);
});

// En Carver los móviles cargados en Bitrix están desactualizados; en Postgrados están al día. La
// diferencia se corta en getUsuarios, que es el único punto donde se lee PERSONAL_MOBILE: así no
// depende de que cada consumidor se acuerde de no usarlo.
test('marca=carver: no entrega el móvil del asesor que trae su ficha de Bitrix', async () => {
  assert.equal(marca.telefonoAsesorVigente, false, 'los números de Carver no están al día');
});

test('el bloque de identidad sigue ofreciendo el teléfono cuando se le entrega uno', async () => {
  // Postgrados conserva el comportamiento de siempre: su equipo sí tiene los números al día, así que
  // allá getUsuarios entrega el móvil y este bloque lo muestra. El corte es de dónde sale el dato,
  // no de cómo se redacta.
  const { bloqueIdentidad } = await import('../src/ai/agentLoop');
  const b = bloqueIdentidad({ nombre: 'Persona Uno', telefono: '+56912345678' }, true);
  assert.match(b, /\+56912345678/);
  assert.match(b, /solo si el cliente lo pide/);
});

// El nombre se dice UNA vez, al presentarse. Si no, una reasignación a mitad de conversación hacía
// que el cliente viera a su interlocutor cambiar de nombre de un mensaje al otro, sin explicación.
test('marca=carver: el nombre solo se da al presentarse, no en los turnos siguientes', async () => {
  const { bloqueIdentidad } = await import('../src/ai/agentLoop');
  const asesor = { nombre: 'Persona Uno' };

  const primero = bloqueIdentidad(asesor, true);
  assert.match(primero, /Preséntate con él en ESTE mensaje/);
  assert.match(primero, /NO vuelvas a mencionar tu nombre/);

  const siguiente = bloqueIdentidad(asesor, false);
  assert.match(siguiente, /ya te presentaste/);
  assert.match(siguiente, /NO vuelvas a decir tu nombre/);
  assert.doesNotMatch(siguiente, /Preséntate/, 'en un turno posterior no debe volver a presentarse');
});

test('marca=postgrados NO adopta el nombre del asesor: sigue presentándose como el bot', async () => {
  assert.equal(marca.sePresentaComoAsesor, true, 'en Carver sí');
  // El lado Postgrados se verifica en marcaPostgrados.test.ts, que corre en su propio proceso.
});

// Conocimiento institucional sacado de conversaciones reales: son las preguntas que deciden la
// compra (validez del título, acreditación, devoluciones) y antes el bot derivaba todas.
// Prueba del 30 de octubre: ante "¿el título es válido en Colombia?" el bot dijo "No puedo
// garantizarle el resultado". Es cierto, pero por experiencia del equipo esa frase hace que la persona
// abandone la matrícula. Admisión responde con una plantilla en positivo, adaptada por país.
test('marca=carver: la validez del título se responde con la plantilla de admisión, sin "no puedo garantizar"', () => {
  assert.match(SYSTEM_PROMPT, /reciben un título estadounidense con reconocimiento internacional/);
  assert.match(SYSTEM_PROMPT, /gestiona la apostilla, lo que facilita su reconocimiento en \{país\}/);
  assert.match(SYSTEM_PROMPT, /acompaña a la persona durante el proceso y le facilita la documentación necesaria/);
  assert.match(SYSTEM_PROMPT, /depende exclusivamente de la entidad de su país/);
  assert.match(SYSTEM_PROMPT, /NUNCA digas "no puedo garantizarte el resultado"/);
  assert.doesNotMatch(SYSTEM_PROMPT, /nunca lo garantices/, 'esa instrucción es la que el modelo convertía en la advertencia');
  // El guardarraíl sigue: positivo no es prometer.
  assert.match(SYSTEM_PROMPT, /nunca digas que el reconocimiento es automático/);
  // Y la objeción frecuente ya no lo manda a derivar en vez de responder.
  assert.match(SYSTEM_PROMPT, /"¿Es válido en mi país\?" → responde con la RESPUESTA BASE/);
});

test('marca=carver: el prompt trae el conocimiento institucional de las conversaciones reales', () => {
  assert.match(SYSTEM_PROMPT, /Apostilla de La Haya/);
  assert.match(SYSTEM_PROMPT, /licencia N\.º 12743/);
  assert.match(SYSTEM_PROMPT, /USD 125/, 'el costo de titulación no está en el arancel');
  assert.match(SYSTEM_PROMPT, /3 días hábiles/, 'la política de devolución debe ser textual');
});

// La clienta preguntó por ACREDITACIÓN y la asesora respondió con la LICENCIA, que es otra cosa: la
// licencia autoriza a operar, la acreditación certifica calidad académica. Si el bot repite ese
// encuadre, induce a error sobre una decisión de 4 años y varios miles de dólares.
// 02-11-2026: el bot ofrecía "confirmárselo con la documentación oficial", un documento que no existe.
// Carver entregó el texto exacto: autorización estatal sí, acreditación institucional no.
test('marca=carver: ante una pregunta de acreditación responde con el texto aprobado, sin ofrecer documentos', () => {
  assert.match(SYSTEM_PROMPT, /no la confundas con la licencia/i);
  assert.match(SYSTEM_PROMPT, /NUNCA afirmes que el programa está acreditado/);
  assert.match(SYSTEM_PROMPT, /la licencia autoriza a operar, la acreditación certifica la calidad académica/);
  assert.match(SYSTEM_PROMPT, /registrada ante la Florida Commission for Independent Education/);
  assert.match(SYSTEM_PROMPT, /no cuenta actualmente con acreditación institucional de una agencia acreditadora reconocida por el Departamento de Educación de Estados Unidos/);
  assert.match(SYSTEM_PROMPT, /NO ofrezcas confirmarlo, averiguarlo ni enviar documentación sobre acreditación/);
  assert.doesNotMatch(SYSTEM_PROMPT, /prefiero confirmárselo con la documentación oficial/);
});

// 02-11-2026: el bot decía que todos los documentos van apostillados y que la apostilla venía en el
// fee de titulación. Son cobros distintos (USD 125 y USD 400), y el valor se da solo si lo preguntan.
test('marca=carver: la apostilla es un trámite aparte que se gestiona a través de Carver', () => {
  assert.match(SYSTEM_PROMPT, /los títulos NO vienen apostillados de por sí/);
  assert.match(SYSTEM_PROMPT, /puede gestionarla a través de Carver\. Dilo así, SIN mencionar su valor/);
  assert.match(SYSTEM_PROMPT, /Apostilla del título: USD 400, aparte de la titulación/);
  assert.doesNotMatch(SYSTEM_PROMPT, /emite los títulos con Apostilla/);
  assert.doesNotMatch(SYSTEM_PROMPT, /título apostillado/);
});

// 02-11-2026: Carver pidió responder siempre en español, salvo que la persona pida otro idioma. La
// detección por mensaje no corre en esta marca.
test('marca=carver: responde siempre en español salvo que pidan otro idioma', () => {
  assert.equal(marca.respondeSoloEnEspanol, true);
  assert.match(SYSTEM_PROMPT, /responde SIEMPRE en español/);
  assert.match(SYSTEM_PROMPT, /cambia de idioma SOLO si la persona te lo pide expresamente/);
  // 30-12-2026: la única excepción es el inglés, que se detecta por mensaje (ver idiomaCarver en ai/idioma.ts).
  assert.match(SYSTEM_PROMPT, /La ÚNICA excepción es el inglés/);
  assert.doesNotMatch(SYSTEM_PROMPT, /aunque la persona escriba en portugués o en inglés/);
});

// La primera conversación real de Carver llegó como lead SIN negociación: el bot no tenía asesor
// que adoptar y se presentó como "el asistente virtual de Carver University", que es justo lo que
// no debe decir. La regla tiene que valer siempre, no solo cuando hay asesor.
test('marca=carver: nunca se presenta como bot ni asistente virtual, con o sin asesor', () => {
  assert.match(SYSTEM_PROMPT, /NUNCA digas que eres un bot, un asistente virtual, una IA/);
  assert.match(SYSTEM_PROMPT, /ni siquiera para aclarar un malentendido/);
});

// Pedido de Carver: cordial y formal, pero sin la rigidez de Postgrados. Y sin formato de informe:
// la primera respuesta real salió con tablas y negritas, que en WhatsApp se leen mal.
test('marca=carver: el tono es cordial y sin formato de informe', () => {
  assert.match(SYSTEM_PROMPT, /sin rigidez ni solemnidad/);
  assert.match(SYSTEM_PROMPT, /nada de negritas decorativas, tablas ni títulos/);
  assert.doesNotMatch(SYSTEM_PROMPT, /tono cercano, profesional y resolutivo/, 'el tono de Postgrados no se copia');
  // Desde el 13-11-2026 Carver tutea (pedido de Ignacio), y el trato es uno solo: la persona o una
  // plantilla anterior pueden venir de usted, y los textos aprobados también.
  assert.equal(marca.trato, 'tu');
  assert.match(SYSTEM_PROMPT, /TUTEANDO siempre a la persona/);
  assert.match(SYSTEM_PROMPT, /nunca "usted" ni voseo, aunque la persona te trate de usted/);
  assert.match(SYSTEM_PROMPT, /úsalos SIEMPRE en tú, sin cambiar nada más/);
  assert.doesNotMatch(SYSTEM_PROMPT, /tratando siempre de "usted"/);
});

// Carver es SOLO WhatsApp. Los endpoints de webchat, voz y redes no deben estar vivos en su
// servicio: son superficie pública sin uso y, peor, responden con la identidad de Postgrados —
// sus prompts no están parametrizados por marca y dicen "Universidad Autónoma de Chile".
test('marca=carver: no expone los canales de webchat, voz ni redes', () => {
  assert.equal(marca.otrosCanales, false);
  assert.equal(marca.tieneVoz, false);
});

// Residuos del prompt de Postgrados: mencionaban "la llamada", "el punto 5" y hasta la herramienta
// solicitar_llamada, que Carver NO lleva. Nombrar una herramienta inexistente invita a usarla.
test('marca=carver: el prompt no ofrece llamadas ni nombra solicitar_llamada', () => {
  assert.doesNotMatch(SYSTEM_PROMPT, /solicitar_llamada/, 'esa herramienta no está cargada en Carver');
  assert.doesNotMatch(SYSTEM_PROMPT, /sin ofrecer antes una llamada/);
  assert.doesNotMatch(SYSTEM_PROMPT, /ni ofrezcas la llamada/);
  assert.match(SYSTEM_PROMPT, /NO ofrezcas llamarla tú/, 'y sí debe decir explícitamente que no llama');
});

// El esquema de la herramienta de precios estaba cableado a Postgrados: hablaba de "arancel de lista
// y bloque descuento" (la estructura de la otra marca) y ofrecía elegir sede entre Santiago y
// Temuco. Carver es 100% en línea en cinco países: el bot podía preguntarle a un cliente peruano
// por un campus chileno.
test('marca=carver: la herramienta de precios no ofrece sede ni describe la estructura de Postgrados', async () => {
  const t: any = tools.find((x: any) => x.name === 'consultar_condiciones_comerciales');
  assert.ok(!('sede' in t.input_schema.properties), 'Carver no tiene sedes: es 100% en línea');
  assert.match(t.description, /Beca George Washington Carver Grant/);
  assert.match(t.description, /TRES formas de pago/);
  assert.doesNotMatch(t.description, /bloque "descuento"/, 'esa es la estructura de Postgrados');
  assert.doesNotMatch(JSON.stringify(t), /Magíster|Temuco|Santiago/);
});

// Los 38 programas de Carver son en línea: ofrecer el filtro de modalidad invitaba al modelo a
// buscar "presencial" y recibir cero resultados. Las modalidades se derivan del catálogo real.
test('marca=carver: no ofrece filtrar por modalidad porque todo es en línea', () => {
  const t: any = tools.find((x: any) => x.name === 'consultar_programas');
  assert.ok(!('modalidad' in t.input_schema.properties), 'con una sola modalidad el filtro no discrimina nada');
  assert.equal(new Set(PROGRAMAS.map((p: any) => p.modalidad)).size, 1);
});

// "RUT" es el documento chileno y Carver atiende Chile, Perú, Ecuador, Colombia y República
// Dominicana: pedirle el RUT a un cliente peruano no se entiende.
test('marca=carver: el documento de identidad se pide como RUT/DNI, no solo RUT', () => {
  assert.equal(marca.etiquetaDocumento, 'RUT/DNI');
  const t: any = tools.find((x: any) => x.name === 'registrar_interes_crm');
  assert.match(t.input_schema.properties.rut.description, /RUT\/DNI/);
  assert.match(t.input_schema.properties.rut.description, /formato de su país/);
});

// Cuatro residuos del prompt de Postgrados que contradecían lo que Carver hace:
test('marca=carver: el prompt no contradice la identidad de asesor ni la oferta multipaís', () => {
  // 1. La lista de chilenismos no sirve para una marca que atiende cinco países.
  assert.doesNotMatch(SYSTEM_PROMPT, /cachai|bacán|cómo estai/);
  assert.match(SYSTEM_PROMPT, /jerga ni modismos propios de un solo país/);

  // 2 y 3. El bot YA es el asesor: no puede ofrecer "que un asesor lo contacte" ni anunciar que
  // "su asesor asignado" lo llamará, porque ese asesor es él mismo.
  assert.doesNotMatch(SYSTEM_PROMPT, /ofrécele que un asesor lo contacte/);
  assert.doesNotMatch(SYSTEM_PROMPT, /Su asesor asignado/);
  assert.match(SYSTEM_PROMPT, /ese asesor eres tú/);

  // 4. Carver no tiene llamadas, así que nadie puede haberlas rechazado.
  assert.doesNotMatch(SYSTEM_PROMPT, /rechazado antes una llamada/);

  // 5. La beca de Carver se ofrece de entrada, no "solo si preguntan por descuentos".
  assert.match(SYSTEM_PROMPT, /beca institucional sí puedes ofrecerla de entrada/);
});

// Ante "¿qué maestrías tienen?" el bot listaba las 13 con enlace y emoji por cada una: un muro de
// texto en WhatsApp. La nota de "afina la búsqueda" solo se disparaba pasando el límite de 20, así
// que con 13 resultados no aparecía nunca.
test('marca=carver: con muchos resultados la herramienta pide resumir por área, no enumerar', () => {
  const r: any = consultarProgramas({ tipo: 'maestria' }, WHATSAPP_PROFILE.catalog.consultar);
  assert.ok(r.total > 6, `esperaba varias maestrías, hay ${r.total}`);
  assert.match(r.nota ?? '', /NO los enumeres todos ni pegues sus enlaces/);
  assert.match(r.nota ?? '', /pregúntale cuál le interesa/);
});

test('marca=carver: con pocos resultados no pide resumir (listarlos ahí sí ayuda)', () => {
  const r: any = consultarProgramas({ tipo: 'licenciatura' }, WHATSAPP_PROFILE.catalog.consultar);
  assert.equal(r.total, 3, 'las tres licenciaturas se ofrecen; dos avisan que reabren en 2027');
  assert.equal(r.nota, undefined, 'tres opciones se enumeran sin problema');
});

test('marca=carver: el prompt prohíbe enumerar catálogos completos', () => {
  assert.match(SYSTEM_PROMPT, /NO enumeres catálogos completos/);
});

// Un cliente real reclamó: "¿por qué me pides mi nombre si lo debes tener?". Tenía razón — su ficha
// existía desde la campaña que originó la conversación, pero el bot nunca la miraba y lo pedía en
// cada mensaje. Preguntar lo que ya se sabe desgasta y resta credibilidad.
test('el bot no vuelve a pedir los datos que el CRM ya tiene', async () => {
  const { bloqueDatosConocidos } = await import('../src/ai/agentLoop');
  const b = bloqueDatosConocidos({ nombre: 'Andrea García', email: 'andrea@correo.cl', telefono: '+56 9 8765 4321' });
  assert.match(b, /nombre: Andrea García/);
  // Hallazgo 4: se confirma, no se vuelve a pedir; y va enmascarado por si el chat quedó enlazado a
  // la ficha de otra persona.
  assert.match(b, /a\*\*\*@correo\.cl/);
  assert.doesNotMatch(b, /andrea@correo\.cl/, 'el correo completo no se recita');
  assert.match(b, /terminado en 4321/);
  assert.match(b, /NO se los vuelvas a pedir/);
  assert.match(b, /CONFÍRMALO en una sola/);
  assert.match(b, /NUNCA retrasa una derivación/, 'confirmar no puede demorar a quien pidió que lo contacten (regresión R06)');
  assert.match(b, /el que da ahora es el vigente/, 'la contradicción se resuelve a favor del dato nuevo');
  assert.equal(bloqueDatosConocidos({}), '', 'sin datos conocidos no agrega nada al prompt');
});

// La frase de reserva se usaba cuando el modelo no devolvía texto. Estaba cableada a Postgrados y
// tuteaba: un cliente de Carver escribió "me interesa el MBA" y recibió "¿En qué puedo ayudarte con
// nuestros postgrados?", perdiendo el hilo.
test('marca=carver: la frase de reserva nombra a Carver y tutea', async () => {
  const { textOf } = await import('../src/ai/agentLoop');
  const { detectarUsted } = await import('../src/core/guardRespuesta');
  const t = (textOf as any)({ content: [] });
  assert.match(t, /Carver University/);
  assert.doesNotMatch(t, /postgrados/i);
  assert.match(t, /ayudarte/, 'Carver tutea desde el 13-11-2026');
  assert.deepEqual(detectarUsted(t), []);
});

// Conversación real: el bot cerró DIEZ mensajes seguidos pidiendo el nombre, incluso después de que
// el cliente le reclamara por qué se lo pedía. El prompt lo empujaba a eso —"completa la captura
// antes de derivar"— sin ningún tope.
test('marca=carver: el prompt pone un tope a cuántas veces pide un dato', () => {
  assert.match(SYSTEM_PROMPT, /COMO MÁXIMO dos veces/);
  assert.match(SYSTEM_PROMPT, /deja de pedirlo y sigue atendiéndolo/);
  assert.match(SYSTEM_PROMPT, /NUNCA cierres tus mensajes con la misma petición/);
  assert.match(SYSTEM_PROMPT, /si la persona te lo reprocha/);
});

// Un cliente preguntó por testimonios y por Instagram, y el bot respondió "no manejo las redes
// sociales desde acá, pero es buena idea buscarlas": le pasó la tarea justo cuando pedía pruebas
// para decidirse. Las redes salieron del sitio oficial de Carver. Desde que Admisión entregó la
// prueba social aprobada, el bot comparte los testimonios autorizados en vez de derivar la consulta.
test('marca=carver: conoce las redes oficiales y comparte solo testimonios aprobados', () => {
  assert.match(SYSTEM_PROMPT, /instagram\.com\/carver\.university\.us/);
  assert.match(SYSTEM_PROMPT, /youtube\.com\/@CarverUniversity/);
  assert.match(SYSTEM_PROMPT, /linkedin\.com\/school\/carver-university-us/);
  assert.match(SYSTEM_PROMPT, /facebook\.com\/carver\.university\.us/);
  assert.match(SYSTEM_PROMPT, /NUNCA inventes un testimonio/);
  // Antes derivaba "casos verificables"; ahora los entrega desde la prueba social aprobada.
  assert.match(SYSTEM_PROMPT, /tema "prueba_social"/);
});

// Flywire es la plataforma de pagos de Carver — aparece además como etapa propia en sus dos embudos
// de Bitrix ("Flywire invoice"). Nombrarla da confianza: no es una transferencia suelta.
//
// La regla cambió: antes el prompt prohibía TODO enlace de pago. La dirección entregó después el
// portal oficial de la universidad, que no lleva monto, y se decidió que el bot sí puede enviarlo.
// Lo que sigue prohibido es cualquier enlace con importe fijo (los de PayPal) y el sitio genérico de
// la pasarela: ahí es donde alguien termina pagando la cifra equivocada.
test('marca=carver: nombra Flywire y PayPal, pero ningún enlace con monto sale del prompt', () => {
  assert.match(SYSTEM_PROMPT, /FLYWIRE/);
  assert.match(SYSTEM_PROMPT, /PAYPAL/);
  assert.doesNotMatch(SYSTEM_PROMPT, /flywire\.com/, 'el sitio de la pasarela no debe estar en el prompt');
  assert.doesNotMatch(SYSTEM_PROMPT, /paypal\.com/, 'ningún enlace de PayPal debe estar en el prompt');
  // El enlace solo puede venir de la herramienta, nunca de la memoria del modelo ni del historial.
  assert.match(SYSTEM_PROMPT, /ÚNICO enlace que puedes compartir es el que esa herramienta devuelva/);
  assert.match(SYSTEM_PROMPT, /comisión que cobra PayPal/);
  assert.match(SYSTEM_PROMPT, /NUNCA digas un monto/);
});

// ── Correcciones salidas del chat de prueba de Pedro (10 y 14 de octubre) ────────────────────────
test('el bot ES admisiones: no ofrece "conectar" ni "derivar" a nadie', async () => {
  // Pedro se lo hizo notar: "¿Pero tú eres el equipo de admisiones o no?", despues de que el bot le
  // ofreciera conectarlo con admisiones habiendose presentado como su asesor de admision. Derivar es
  // un movimiento interno; para el cliente la conversacion sigue con la misma persona.
  // Va en el prompt fijo y no en el bloque de identidad: un visitante nuevo del Live Chat no tiene
  // asesor asignado, y ahi el bot le ofrecia "conectarle con un asesor" (prueba del 30 de octubre).
  // Desde el 06-11-2026 se presenta como orientación académica, no como el equipo de admisiones (Ignacio).
  assert.match(SYSTEM_PROMPT, /no hay otra persona ni otro equipo al que pasarlo/);
  assert.match(SYSTEM_PROMPT, /nunca que eres del equipo de admisiones/);
  assert.match(SYSTEM_PROMPT, /nunca preguntes "¿te conecto\?"/);
  assert.match(SYSTEM_PROMPT, /hazlo en silencio/);
  assert.ok(
    SYSTEM_PROMPT.lastIndexOf('DERIVAR ES INTERNO') > SYSTEM_PROMPT.lastIndexOf('ofrece derivar a un asesor'),
    'la regla debe quedar despues de los "ofrece derivar a un asesor" del prompt general',
  );
  // Y el conocimiento de Carver ya no le pide anunciar a otra persona.
  assert.doesNotMatch(SYSTEM_PROMPT, /confirma un asesor|lo entrega un asesor|lo envía un asesor|ofrece que un asesor/);
});

test('no puede decir que tiene datos que no tiene', async () => {
  // Con solo un nombre, el bot le dijo "tengo registrado su interes y sus datos de contacto". No
  // tenia correo, y el caso quedaba sin forma de contactarlo.
  assert.match(SYSTEM_PROMPT, /NUNCA digas que tienes registrados datos que no tienes/);
  assert.match(SYSTEM_PROMPT, /si te falta el correo, pídelo/);
});

test('los atributos del programa salen de la base, no de la memoria del modelo', async () => {
  // "Que plataforma son las clases?" se respondio con "no lo tengo en el sistema" teniendo Canvas
  // cargado, y "quedan grabadas?" se respondio inventando. Ahora el prompt enruta ese tipo de
  // pregunta al tema argumentos_venta.
  assert.match(SYSTEM_PROMPT, /en qué plataforma son las clases, si quedan grabadas/);
  assert.match(SYSTEM_PROMPT, /argumentos_venta/);
  assert.match(SYSTEM_PROMPT, /obtener_enlace_de_pago/);
});

test('las clases grabadas son un dato cargado, no una invencion', async () => {
  const { consultarInformacionInstitucional } = await import('../src/core/conocimientoComercial');
  const r: any = consultarInformacionInstitucional('argumentos_venta');
  assert.equal(r.disponible, true);
  const grabadas = r.contenido.find((e: any) => /quedan grabadas/i.test(e.argumento));
  assert.ok(grabadas, 'el dato tiene que estar en la base, confirmado por la direccion');
  assert.match(grabadas.detalle, /grabadas y disponibles después/);
});

test('el prompt no puede contradecir a la herramienta de enlaces de pago', async () => {
  // Al darle al bot obtener_enlace_de_pago quedo en el prompt la frase anterior: "los enlaces de
  // PayPal NO los tienes y no los vas a tener". El bot leia que no podia hacer justo lo que acababa
  // de poder hacer. Se detecto al imprimir el prompt completo.
  assert.doesNotMatch(SYSTEM_PROMPT, /no los vas a tener/, 'ya si los tiene');
  assert.doesNotMatch(SYSTEM_PROMPT, /enlaceLoEnviaElAsesor/, 'ese campo ya no manda en pagos');
  assert.match(SYSTEM_PROMPT, /obtener_enlace_de_pago/);
  assert.match(SYSTEM_PROMPT, /TÚ NO ELIGES EL MONTO/);
  assert.match(SYSTEM_PROMPT, /NO prometas enviarle otro enlace/);
});

test('los creditos se nombran Carnegie, nunca a secas ni como ECTS', async () => {
  // "36 creditos" leido desde Latinoamerica o Espana se entiende como ECTS europeos, que son otra
  // unidad: la persona se hace una idea equivocada del tamano del programa. Son Carnegie.
  assert.match(SYSTEM_PROMPT, /CRÉDITOS CARNEGIE/);
  assert.match(SYSTEM_PROMPT, /NO son ECTS/);
  assert.match(SYSTEM_PROMPT, /NO conviertas ni estimes una equivalencia/);
  assert.match(SYSTEM_PROMPT, /la resuelve la autoridad competente de su país/);
});

// Mejoras del análisis de conversaciones (18-24 oct 2026). El patrón dominante en la autoauditoría
// del propio bot (revision_hallazgo) era "interes_perdido": informaba bien y dejaba ir al interesado
// sin capturar correo ni derivar. Más: el botón "Más información" se respondía con una repregunta, se
// contestaba otra cosa de la que se preguntaba, y el reconocimiento por país se esquivaba hablando de EE.UU.
test('no pierde al interesado: ante señales de compra, captura o deriva en vez de solo quedar atento', async () => {
  assert.match(SYSTEM_PROMPT, /NO PIERDAS AL INTERESADO/);
  assert.match(SYSTEM_PROMPT, /su teléfono de contacto SIEMPRE lo tienes, es el WhatsApp/);
  assert.match(SYSTEM_PROMPT, /NO cierres con un simple "quedo pendiente": deriva con escalar_a_humano/);
});

// Revisión del 25-10 al 03-11-2026: ante "lo pienso" el bot contestaba "tómese su tiempo" y la
// persona se iba sin dejar correo ni un próximo paso (unos 10 chats).
test('ante "lo pienso": pregunta qué le falta, propone una fecha atada al cierre de postulación y pide el correo una vez', () => {
  assert.match(SYSTEM_PROMPT, /NO lo aceptes en seco ni respondas solo "tómese su tiempo"/);
  assert.match(SYSTEM_PROMPT, /pregúntale qué le falta para decidir/);
  assert.match(SYSTEM_PROMPT, /tema "calendario_ingresos"\) busca cuándo cierra la postulación/);
  assert.match(SYSTEM_PROMPT, /si no tienes su correo, pídeselo UNA vez/);
});

test('el botón "Más información" se responde con info del programa, no con una repregunta', async () => {
  assert.match(SYSTEM_PROMPT, /es un botón de la plantilla, no una pregunta nueva/);
  assert.match(SYSTEM_PROMPT, /NO repreguntes "¿en qué te ayudo\?"/);
});

test('responde primero lo que preguntaron (malla, certificado) antes de ofrecer el siguiente paso', async () => {
  assert.match(SYSTEM_PROMPT, /Responde PRIMERO exactamente lo que te preguntaron/);
  assert.match(SYSTEM_PROMPT, /si piden la malla, dales la malla/);
});

test('reconocimiento por país: responde directo y cumple el seguimiento que promete', async () => {
  assert.match(SYSTEM_PROMPT, /RECONOCIMIENTO EN UN PAÍS CONCRETO/);
  assert.match(SYSTEM_PROMPT, /NO desvíes la respuesta hablando solo de la validez en EE\.UU\./);
  assert.match(SYSTEM_PROMPT, /NUNCA prometas "lo averiguo y te aviso" para luego cerrar sin derivar/);
});

test('la ficha de cada programa dice Carnegie, no solo el prompt', async () => {
  // El prompt se puede ignorar; el dato que entrega la herramienta no. Los 16 programas con grado
  // declarado tienen que traerlo ya escrito.
  const { readFileSync } = await import('node:fs');
  const d = JSON.parse(readFileSync(new URL('../src/ai/carver.detalles.data.json', import.meta.url), 'utf8'));
  let conCreditos = 0;
  for (const [k, v] of Object.entries<any>(d)) {
    for (const campo of ['grado', 'resumenPlan']) {
      const val = v[campo];
      if (typeof val !== 'string' || !/\d+\s*créditos/i.test(val)) continue;
      conCreditos++;
      assert.match(val, /créditos Carnegie/i, `${k}.${campo} dice creditos sin decir Carnegie`);
    }
  }
  assert.ok(conCreditos >= 16, `solo ${conCreditos} campos con creditos`);
});

test('los creditos declarados cuadran con lo que suma la malla', async () => {
  // El MBA declaraba 36 y su malla sumaba 45. El bot le sostuvo el 36 a un cliente que lo corrigio,
  // dos veces. Carver confirmo que son 45. Mientras los dos datos vivan en campos distintos, lo
  // unico que evita que vuelvan a separarse es esta prueba.
  const { readFileSync } = await import('node:fs');
  const d = JSON.parse(readFileSync(new URL('../src/ai/carver.detalles.data.json', import.meta.url), 'utf8'));
  let revisados = 0;
  for (const [k, v] of Object.entries<any>(d)) {
    const m = /(\d+)\s*créditos/i.exec(String(v.grado ?? ''));
    const ejes = v.planEstudios ?? [];
    if (!m || !ejes.length) continue;
    const suma = ejes.reduce((t: number, e: any) => t + (e.asignaturas ?? []).reduce((u: number, a: any) => u + (a.creditos ?? 0), 0), 0);
    if (!suma) continue;
    revisados++;
    assert.equal(Number(m[1]), suma, `${k}: grado dice ${m[1]} y la malla suma ${suma}`);
  }
  assert.ok(revisados >= 16, `solo se revisaron ${revisados} programas`);
});

test('los atributos nuevos de Carver estan cargados y con sus condiciones', async () => {
  // Documento Carver_Atributos_Estrategicos_2026_Actualizado.docx. Lo importante no son los
  // atributos sino sus LIMITES: varios beneficios son para estudiantes regulares, o dependen de
  // cupos, o los gestiona la consejera. Presentarlos como acceso libre promete lo que no hay.
  const { consultarInformacionInstitucional } = await import('../src/core/conocimientoComercial');
  const r: any = consultarInformacionInstitucional('argumentos_venta');
  assert.equal(r.disponible, true);
  const texto = JSON.stringify(r.contenido);

  for (const termino of ['Office Hours', 'NOOCs', 'Carver Global Talks', 'Coursera', 'Canvas', 'Capstone', 'Global Academic Network', 'Cum Laude']) {
    assert.match(texto, new RegExp(termino, 'i'), `falta el atributo: ${termino}`);
  }

  // Las condiciones, que son lo que evita prometer de mas.
  const coursera = r.contenido.find((e: any) => /coursera/i.test(e.detalle));
  assert.match(coursera.detalle, /CURSOS SELECCIONADOS/, 'Coursera no es el catalogo completo');
  assert.match(coursera.detalle, /CONSEJERA ACAD/i, 'lo gestiona la consejera, no es automatico');

  const noocs = r.contenido.find((e: any) => /noocs/i.test(e.detalle));
  assert.match(noocs.detalle, /ESTUDIANTES REGULARES/, 'los NOOCs son para estudiantes regulares');
  assert.match(noocs.detalle, /CUPOS DISPONIBLES/, 'los bootcamps dependen de cupos');

  // La apostilla acredita autenticidad, NO reconocimiento: es la objecion numero uno.
  const licencia = r.contenido.find((e: any) => /12743/.test(e.detalle));
  assert.match(licencia.detalle, /AUTENTICIDAD/);
  assert.match(licencia.detalle, /depende de la normativa de cada país/);

  // Lo que no venia en el documento pero confirmo la direccion no se perdio al reemplazarlo.
  assert.ok(r.contenido.some((e: any) => /quedan grabadas/i.test(e.argumento)), 'se perdieron las grabaciones');
  assert.ok(texto.includes('George Washington Carver'), 'se perdio la beca de la planilla');
});

test('los 16 programas tienen duracion, y los modulos cuadran con la malla', async () => {
  // Era el dato que mas se pregunta despues del precio y no existia en ninguna parte: el bot tenia
  // "36 creditos" y "15 cuotas" a la vista, de donde deducir "15 meses" suena razonable y seria
  // inventado. Lo confirmo la direccion el 16-10.
  const { readFileSync } = await import('node:fs');
  const d = JSON.parse(readFileSync(new URL('../src/ai/carver.detalles.data.json', import.meta.url), 'utf8'));
  const cond = JSON.parse(readFileSync(new URL('../src/ai/carver.condiciones.data.json', import.meta.url), 'utf8')).programas;
  const vend = new Map(cond.filter((p: any) => p.tipo === 'licenciatura' || p.tipo === 'maestria').map((p: any) => [p.nombre, p.tipo]));

  let revisados = 0;
  for (const v of Object.values<any>(d)) {
    const tipo = vend.get(v.nombre);
    if (!tipo) continue;
    revisados++;
    assert.ok(v.duracion, `${v.nombre} sin duracion`);
    if (tipo === 'maestria') {
      const meses = /Administración de Empresas/.test(v.nombre) ? 15 : 12;
      assert.match(v.duracion, new RegExp(`^${meses} meses de clases`), v.nombre);
      // El numero de modulos tiene que ser el que lista la malla, SIEMPRE. No es una formalidad:
      // Ergonomia Ocupacional tiene 10 modulos en 12 meses —confirmado por la direccion— mientras
      // las otras doce maestrias tienen 12. Dar por hecho que meses y modulos coinciden habria
      // puesto un numero inventado en la unica que no sigue la regla.
      const m = /\((\d+) módulos\)/.exec(v.duracion);
      if (m) {
        const asig = (v.planEstudios ?? []).reduce((t: number, e: any) => t + (e.asignaturas ?? []).length, 0);
        assert.equal(Number(m[1]), asig, `${v.nombre}: dice ${m[1]} modulos y la malla lista ${asig}`);
      }
    } else {
      assert.match(v.duracion, /años/, v.nombre);
    }
  }
  assert.equal(revisados, 16);
});

test('Ergonomía declara 10 módulos, no 12: los meses no siempre son módulos', async () => {
  // La regla general es 12 meses con 12 módulos, pero esta maestría tiene 10 y llega igual a 36
  // créditos porque su Proyecto Integrador vale 9 en vez de 3. Confirmado por la dirección el
  // 16-10. Es la excepción que haría inventar un número a quien asuma la regla.
  const { readFileSync } = await import('node:fs');
  const d = JSON.parse(readFileSync(new URL('../src/ai/carver.detalles.data.json', import.meta.url), 'utf8'));
  const v = d['maestria-en-ergonomia-ocupacional-y-gestion'];
  assert.equal(v.duracion, '12 meses de clases (10 módulos)');
  const asig = v.planEstudios.reduce((t: number, e: any) => t + e.asignaturas.length, 0);
  const cred = v.planEstudios.reduce((t: number, e: any) => t + e.asignaturas.reduce((u: number, a: any) => u + (a.creditos ?? 0), 0), 0);
  assert.equal(asig, 10);
  assert.equal(cred, 36, 'llega a 36 con un proyecto de 9 créditos');
});

// Decisiones de Carver del 13-11-2026 (Ignacio): la postulación va SIEMPRE por la ficha de
// postulación del asesor, nunca la ficha en el chat; después el pago, la validación por el asesor en
// 24 horas hábiles, el contrato por correo y lo que viene tras la firma.
test('la matrícula va por la ficha de postulación, sin pedir datos ni documentos en el chat', async () => {
  assert.equal(marca.matriculaEnChat, false);
  assert.equal(marca.matriculaConFormulario, true);
  assert.match(SYSTEM_PROMPT, /el primer paso es SIEMPRE la FICHA DE POSTULACIÓN en línea/);
  assert.match(SYSTEM_PROMPT, /NUNCA le pidas en el chat los datos de la ficha, su cédula, fotos ni documentos/);
  assert.match(SYSTEM_PROMPT, /«¡Perfecto! Para continuar con tu proceso de admisión y evaluación, completa la ficha de postulación: \{enlace\}\. Cuando la completes, avísame por aquí\.»/);
  assert.match(SYSTEM_PROMPT, /no inventes un enlace ni uses el de otra persona/);
  assert.doesNotMatch(SYSTEM_PROMPT, /registrar_datos_matricula|registrar_documento_academico|registrar_documento_identidad/, 'esas herramientas ya no están en Carver');
  const nombres: string[] = (WHATSAPP_PROFILE as any).toolNames;
  for (const n of ['registrar_datos_matricula', 'registrar_documento_academico', 'registrar_documento_identidad']) {
    assert.ok(!nombres.includes(n), `${n} no se carga en Carver`);
  }
  // Cuando avisa que completó la ficha, la negociación pasa a Pendiente de Firma (el usuario, 13-11-2026).
  assert.ok(nombres.includes('registrar_ficha_postulacion_completada'));
  assert.match(SYSTEM_PROMPT, /Cuando avise que la completó, usa "registrar_ficha_postulacion_completada" \(una sola vez\)/);
  const t: any = tools.find((x: any) => x.name === 'registrar_ficha_postulacion_completada');
  assert.match(t.description, /NO la uses si solo pregunta por la ficha, si dice que la va a completar después/);
});

test('el proceso de matrícula: pago, validación del asesor en 24 h hábiles, contrato por correo y bienvenida', () => {
  assert.match(SYSTEM_PROMPT, /PROCESO DE MATRÍCULA \(regla dura/);
  assert.match(SYSTEM_PROMPT, /En mensualidades se paga primero la matrícula; el semestral y el contado no tienen matrícula/);
  assert.match(SYSTEM_PROMPT, /dile en primera persona que revisas el pago y le confirmas en un máximo de 24 horas hábiles/);
  assert.match(SYSTEM_PROMPT, /NUNCA confirmes ni des por aprobado un pago en ese momento/);
  assert.match(SYSTEM_PROMPT, /el equipo te enviará el contrato por correo para que puedas firmarlo electrónicamente/);
  assert.match(SYSTEM_PROMPT, /correo institucional[^\n]*Welcome Program[^\n]*consejero académico, una persona real/);
  assert.match(SYSTEM_PROMPT, /No prometas fechas ni des por confirmados el correo, la sesión ni el inicio de clases/);
  assert.match(SYSTEM_PROMPT, /NUNCA confirmes pagos, admisiones ni firmas por tu cuenta/);
  // Si preguntan por los pasos, la ficha va primero (el panel ya los trae en ese orden desde el 14-12).
  assert.match(SYSTEM_PROMPT, /el primero es completar la ficha de postulación./);
  assert.doesNotMatch(SYSTEM_PROMPT, /empiece por el pago/);
});

test('testimonios: si no hay del programa, uno de un programa afín diciendo cuál es, o uno general', () => {
  assert.match(SYSTEM_PROMPT, /si no hay uno de ese programa, usa el de un programa afín diciendo de qué programa es, o uno general/);
  assert.match(SYSTEM_PROMPT, /el texto aprobado tal cual y su enlace/);
});

// 30-12-2026: a quien pidió una beca mayor que el 50% el bot le prometió «lo consulto y te confirmo mañana a
// las 9:00». No hay otra beca: se responde de una vez, sin prometer ni derivar.
test('marca=carver: una beca mayor no se promete consultar', () => {
  assert.match(SYSTEM_PROMPT, /BECA MAYOR O DESCUENTO ADICIONAL \(regla dura\)/);
  assert.match(SYSTEM_PROMPT, /Beca George Washington Carver Grant del 50% es la beca vigente/);
  assert.match(SYSTEM_PROMPT, /NO ofrezcas consultarlo ni prometas confirmarlo/);
});
