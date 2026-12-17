import { test, mock } from 'node:test';
import assert from 'node:assert/strict';

// Clic a WhatsApp, traspaso a las 3 interacciones (core/retencionCtwa.ts): el turno en que el chat pasa al asesor no
// se evaluaba, así que el «Resumen» de la negociación llegaba con un turno de atraso y el resumen largo para el asesor
// no se generaba nunca. evaluarAlTraspaso deja la ficha al día SIN mover la etapa, escalar ni llamar: el chat ya es de
// una persona.
process.env.NODE_ENV = 'test';
process.env.REDIS_URL = '';
process.env.SCORE_ESCALAR = '80';
process.env.BITRIX_UF_RESUMEN = 'UF_CRM_RESUMEN';
process.env.BITRIX_UF_SCORE = 'UF_CRM_SCORE';

const llamadas: Array<{ method: string; params: any }> = [];
const registrar = async (method: string, params: any) => {
  llamadas.push({ method, params });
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
let scoreDelModelo = 92;
let llamadasAlModelo = 0;
mock.module('../src/ai/client.ts', {
  namedExports: {
    anthropic: {
      messages: {
        create: async (p: any) => {
          llamadasAlModelo++;
          const esBriefing = String(p.system).includes('RESUMEN BREVE');
          return {
            content: [
              {
                type: 'text',
                text: esBriefing
                  ? '- Programa: MBA\n- Dudas: cuotas\n- Próximo paso: llamar'
                  : `{"score": ${scoreDelModelo}, "intencion": "alta", "sentimiento": "positivo", "justificacion": "quiere matricularse", "resumen": "Quiere el MBA; preguntó por cuotas."}`,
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

const { evaluarAlTraspaso } = await import('../src/ai/scoring');
const { setHistory } = await import('../src/ai/memory');
const { getSession, saveSession } = await import('../src/session');
const auth = { domain: 't', access_token: 't' } as any;

const conversacion = [
  { role: 'user', content: 'Hola, quiero información del MBA' },
  { role: 'assistant', content: 'Con gusto, ¿qué le gustaría saber?' },
  { role: 'user', content: '¿Tiene cuotas?' },
  { role: 'assistant', content: 'Sí, en 4 cuotas.' },
];
const actualizaciones = () => llamadas.filter((l) => l.method === 'crm.deal.update');
const briefings = () =>
  llamadas.filter((l) => l.method === 'crm.timeline.comment.add' && String(l.params.fields.COMMENT).includes('Resumen para el asesor'));

test('al traspaso, la negociación recibe el resumen y el puntaje con la conversación completa', async () => {
  llamadas.length = 0;
  await setHistory('chat-traspaso-1', conversacion);
  await evaluarAlTraspaso({ dialogId: 'chat-traspaso-1', crmEntities: { deal: 555 }, auth });
  const upd = actualizaciones();
  assert.equal(upd.length, 1);
  assert.equal(upd[0].params.id, 555);
  assert.equal(upd[0].params.fields.UF_CRM_RESUMEN, 'Quiere el MBA; preguntó por cuotas.');
  assert.equal(upd[0].params.fields.UF_CRM_SCORE, 92);
  assert.equal((await getSession('chat-traspaso-1')).lastScore, 92);
});

test('deja además el resumen largo para el asesor, una sola vez por conversación', async () => {
  llamadas.length = 0;
  await setHistory('chat-traspaso-2', conversacion);
  await evaluarAlTraspaso({ dialogId: 'chat-traspaso-2', crmEntities: { deal: 556 }, auth });
  assert.equal(briefings().length, 1);
  assert.equal(briefings()[0].params.fields.ENTITY_ID, 556);
  assert.equal(briefings()[0].params.fields.ENTITY_TYPE, 'deal');
  assert.equal((await getSession('chat-traspaso-2')).briefingDone, true);
  // Si se vuelve a llamar (el traspaso se reintentó), el resumen de la ficha se actualiza pero el largo no se duplica.
  await evaluarAlTraspaso({ dialogId: 'chat-traspaso-2', crmEntities: { deal: 556 }, auth });
  assert.equal(briefings().length, 1);
});

test('si el bot ya había dejado el resumen largo al derivar, no se repite', async () => {
  llamadas.length = 0;
  await setHistory('chat-traspaso-3', conversacion);
  await saveSession('chat-traspaso-3', { briefingDone: true });
  await evaluarAlTraspaso({ dialogId: 'chat-traspaso-3', crmEntities: { deal: 557 }, auth });
  assert.equal(briefings().length, 0);
  assert.equal(actualizaciones().length, 1, 'el resumen de la ficha sí se actualiza');
});

test('aunque el puntaje sea altísimo, no mueve la etapa, no escala, no manda mensajes ni entrega el chat', async () => {
  llamadas.length = 0;
  scoreDelModelo = 99;
  await setHistory('chat-traspaso-4', conversacion);
  await evaluarAlTraspaso({ dialogId: 'chat-traspaso-4', crmEntities: { deal: 558, contact: 9 }, auth });
  assert.ok(
    actualizaciones().every((u) => !('STAGE_ID' in u.params.fields) && !('ASSIGNED_BY_ID' in u.params.fields)),
    'ni etapa ni responsable',
  );
  assert.equal(llamadas.filter((l) => l.method === 'imbot.message.add').length, 0, 'el bot no le escribe a la persona');
  assert.equal(llamadas.filter((l) => /imopenlines\./.test(l.method)).length, 0, 'no toca la sesión');
  assert.ok(!(await getSession('chat-traspaso-4')).escalatedByScore, 'no se marca como escalado por puntaje');
  scoreDelModelo = 92;
});

test('sin negociación, contacto ni prospecto, no hace nada y no falla', async () => {
  llamadas.length = 0;
  await setHistory('chat-traspaso-5', conversacion);
  await evaluarAlTraspaso({ dialogId: 'chat-traspaso-5', crmEntities: {}, auth });
  assert.equal(actualizaciones().length, 0);
  assert.equal(briefings().length, 0);
});

test('con una conversación vacía no llama al modelo ni deja nada en la ficha', async () => {
  llamadas.length = 0;
  llamadasAlModelo = 0;
  await setHistory('chat-traspaso-6', []);
  await evaluarAlTraspaso({ dialogId: 'chat-traspaso-6', crmEntities: { deal: 560 }, auth });
  assert.equal(actualizaciones().length, 0);
  assert.equal(briefings().length, 0);
  assert.equal(llamadasAlModelo, 0);
});
