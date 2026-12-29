import { test, mock } from 'node:test';
import assert from 'node:assert/strict';

// Un chat nuevo de WhatsApp queda pegado al LEAD aunque un robot lo convierta en negociación unos segundos después: en
// 87 de 95 turnos el bot no veía la negociación y la ficha (puntaje, intención, «Resumen AI», nota de evaluación y
// resumen largo) no llegaba a donde mira el asesor. La ficha ahora busca la negociación del lead, pero las demás reglas
// de scoring (mover la etapa, escalar, llamar, vigilar) siguen viendo solo lo que Bitrix vinculó al chat.
process.env.NODE_ENV = 'test';
process.env.MARCA = 'carver'; // marca.fichaEnLaNegociacion (Postgrados no: ver fichaEnLaNegociacionPostgrados.test.ts)
process.env.REDIS_URL = '';
process.env.DATABASE_URL = '';
process.env.SCORE_ESCALAR = '80';
process.env.BITRIX_EMBUDOS_PROPIOS = '73';
process.env.BITRIX_UF_RESUMEN = 'UF_CRM_RESUMEN';
process.env.BITRIX_UF_SCORE = 'UF_CRM_SCORE';

const llamadas: Array<{ method: string; params: any }> = [];
let busquedasDeNegociacion = 0;
const registrar = async (method: string, params: any) => {
  llamadas.push({ method, params });
  if (method === 'crm.deal.list') {
    busquedasDeNegociacion++;
    const lead = Number(params?.filter?.LEAD_ID);
    if (lead === 700) return [{ ID: '9001', ASSIGNED_BY_ID: '45', CATEGORY_ID: '73', CLOSED: 'N' }];
    if (lead === 703) return [{ ID: '9003', ASSIGNED_BY_ID: '45', CATEGORY_ID: '73', CLOSED: 'N' }];
    if (lead === 702) throw new Error('Bitrix caído');
    return [];
  }
  return {};
};
mock.module('../src/bitrix/client.ts', {
  namedExports: {
    callBitrix: registrar,
    callCrm: registrar,
    callBitrixEnvelope: async () => ({ result: {} }),
    callCrmEnvelope: async () => ({ result: {} }),
    callWebhook: async () => ({}),
  },
});
const auditorias: any[] = [];
mock.module('../src/obs/audit.ts', { namedExports: { audit: async (e: any) => void auditorias.push(e) } });
mock.module('../src/ai/client.ts', {
  namedExports: {
    anthropic: {
      messages: {
        create: async (p: any) => {
          const esBriefing = String(p.system).includes('RESUMEN BREVE');
          return {
            content: [
              {
                type: 'text',
                text: esBriefing
                  ? '- Programa: MBA\n- Dudas: cuotas\n- Próximo paso: llamar'
                  : '{"score": 92, "intencion": "alta", "sentimiento": "positivo", "justificacion": "quiere matricularse", "resumen": "Quiere el MBA; preguntó por cuotas."}',
              },
            ],
            usage: {},
          };
        },
      },
    },
    REASONER: 'x',
    CLASSIFIER: 'y',
  },
});

const { evaluarAlTraspaso, procesarScoring } = await import('../src/ai/scoring');
const { conNegociacionParaFicha } = await import('../src/crm/entregaChat');
const { setHistory } = await import('../src/ai/memory');
const auth = { domain: 't', access_token: 't' } as any;

const conversacion = [
  { role: 'user', content: 'Hola, quiero información del MBA' },
  { role: 'assistant', content: 'Con gusto, ¿qué le gustaría saber?' },
  { role: 'user', content: '¿Tiene cuotas?' },
  { role: 'assistant', content: 'Sí, en 4 cuotas.' },
];
const actualizaciones = () => llamadas.filter((l) => l.method === 'crm.deal.update');
const notas = (texto: string) =>
  llamadas.filter((l) => l.method === 'crm.timeline.comment.add' && String(l.params.fields.COMMENT).includes(texto));

test('al traspaso, el chat pegado solo al lead deja puntaje y resumen en la negociación del lead', async () => {
  llamadas.length = 0;
  await setHistory('chat-ficha-1', conversacion);
  await evaluarAlTraspaso({ dialogId: 'chat-ficha-1', crmEntities: { lead: 700 }, auth });
  const upd = actualizaciones();
  assert.equal(upd.length, 1);
  assert.equal(upd[0].params.id, 9001);
  assert.equal(upd[0].params.fields.UF_CRM_RESUMEN, 'Quiere el MBA; preguntó por cuotas.');
  assert.equal(upd[0].params.fields.UF_CRM_SCORE, 92);
});

test('la nota de evaluación y el resumen largo para el asesor quedan en la negociación, no en el lead', async () => {
  llamadas.length = 0;
  await setHistory('chat-ficha-2', conversacion);
  await evaluarAlTraspaso({ dialogId: 'chat-ficha-2', crmEntities: { lead: 700 }, auth });
  const evaluacion = notas('Evaluación IA');
  const resumenLargo = notas('Resumen para el asesor');
  assert.equal(evaluacion.length, 1);
  assert.equal(resumenLargo.length, 1);
  for (const n of [...evaluacion, ...resumenLargo]) {
    assert.equal(n.params.fields.ENTITY_TYPE, 'deal');
    assert.equal(n.params.fields.ENTITY_ID, 9001);
  }
  assert.ok(auditorias.some((a) => a.type === 'briefing' && a.crmEntity === 'deal#9001'));
});

test('sin negociación todavía (el robot no convirtió el lead) la ficha va al lead, como antes, y no falla', async () => {
  llamadas.length = 0;
  await setHistory('chat-ficha-3', conversacion);
  await evaluarAlTraspaso({ dialogId: 'chat-ficha-3', crmEntities: { lead: 701 }, auth });
  assert.equal(actualizaciones().length, 0);
  const n = notas('Resumen para el asesor');
  assert.equal(n.length, 1);
  assert.equal(n[0].params.fields.ENTITY_TYPE, 'lead');
  assert.equal(n[0].params.fields.ENTITY_ID, 701);
});

test('si Bitrix falla al buscar la negociación, la ficha va al lead y el turno no se cae', async () => {
  llamadas.length = 0;
  await setHistory('chat-ficha-4', conversacion);
  await evaluarAlTraspaso({ dialogId: 'chat-ficha-4', crmEntities: { lead: 702 }, auth });
  assert.equal(actualizaciones().length, 0);
  assert.equal(notas('Resumen para el asesor')[0].params.fields.ENTITY_TYPE, 'lead');
});

test('con la negociación ya en las entidades no busca nada', async () => {
  llamadas.length = 0;
  busquedasDeNegociacion = 0;
  const r = await conNegociacionParaFicha({ deal: 123, lead: 700 }, auth);
  assert.deepEqual(r, { deal: 123, lead: 700 });
  assert.equal(busquedasDeNegociacion, 0);
});

test('la negociación del lead se busca una sola vez por un rato, no en cada turno', async () => {
  llamadas.length = 0;
  busquedasDeNegociacion = 0;
  const a = await conNegociacionParaFicha({ lead: 703 }, auth);
  const b = await conNegociacionParaFicha({ lead: 703 }, auth);
  assert.equal(a.deal, 9003);
  assert.equal(b.deal, 9003);
  assert.equal(busquedasDeNegociacion, 1);
  // Que todavía no exista no se recuerda: al turno siguiente se vuelve a buscar.
  busquedasDeNegociacion = 0;
  await conNegociacionParaFicha({ lead: 704 }, auth);
  await conNegociacionParaFicha({ lead: 704 }, auth);
  assert.equal(busquedasDeNegociacion, 2);
});

// Todo lo que el turno hace salvo dejar la ficha: la búsqueda de la negociación, su actualización y las notas.
const ordenesDelTurno = () =>
  llamadas.filter((l) => !['crm.deal.list', 'crm.deal.update', 'crm.timeline.comment.add'].includes(l.method)).map((l) => l.method);

test('en un turno del bot la ficha va a la negociación y NADA más cambia: mismas órdenes que sin la negociación a la vista', async () => {
  // Puntaje alto a propósito: es el caso en que el turno mueve etapas, escala y entrega el chat si ve la negociación.
  llamadas.length = 0;
  await setHistory('chat-ficha-5', conversacion);
  await procesarScoring({ dialogId: 'chat-ficha-5', chatId: 1701, botId: 1, crmEntities: { lead: 700 }, auth });
  const conNegociacion = ordenesDelTurno();
  const upd = actualizaciones();
  assert.equal(upd.length, 1, 'solo la ficha: ni etapa ni responsable');
  assert.equal(upd[0].params.id, 9001);
  assert.equal(upd[0].params.fields.UF_CRM_RESUMEN, 'Quiere el MBA; preguntó por cuotas.');
  assert.ok(!('STAGE_ID' in upd[0].params.fields) && !('ASSIGNED_BY_ID' in upd[0].params.fields));
  assert.ok(auditorias.some((a) => a.type === 'lead_score' && a.dialogId === 'chat-ficha-5' && a.crmEntity === 'deal#9001'));

  // El mismo turno con un lead sin negociación (así se comportaba siempre, y así siguen los demás chats).
  llamadas.length = 0;
  await setHistory('chat-ficha-6', conversacion);
  await procesarScoring({ dialogId: 'chat-ficha-6', chatId: 1702, botId: 1, crmEntities: { lead: 701 }, auth });
  assert.deepEqual(conNegociacion, ordenesDelTurno());
});
