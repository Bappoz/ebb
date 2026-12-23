import { describe, expect, it } from 'vitest';
import { conform, type ConformOptions, type SessionEvent } from '../src/index.js';
import { bpmn, commands, DELIVERY, load, seen } from './fixtures.js';

/** Compara comandos `a b c` com um fluxo em que toda letra observada é um id. */
async function run(flows: string, trace: string, observed: string, options?: ConformOptions) {
  const bodies = Object.fromEntries([...observed].map((id) => [id, seen(id)]));
  const process = await load(bpmn(flows, bodies));
  return conform(process, trace === '' ? [] : commands(...trace.split(' ')), options);
}
const LINE = 'S>A A>B B>C C>E';

describe('conform', () => {
  it('aceita a ordem do diagrama', async () => {
    expect(await run(LINE, 'a b c', 'ABC')).toMatchObject({
      deviations: [],
      cases: 1,
      complete: true,
      pending: [],
      unmatched: 0,
    });
  });

  it('acusa a atividade pulada e diz o que era esperado', async () => {
    const result = await run(LINE, 'a c', 'ABC', { repeat: false });
    expect(result.deviations).toMatchObject([{ nodeId: 'C', expected: ['B'] }]);
    expect(result).toMatchObject({ complete: false, pending: ['B'] });
  });

  it('continua de onde estava depois de um desvio', async () => {
    const result = await run(LINE, 'a c b c', 'ABC');
    expect(result.steps.map((step) => step.status)).toEqual([
      'started',
      'deviation',
      'started',
      'started',
    ]);
    expect(result.complete).toBe(true);
  });

  it('junta a mesma atividade insistindo fora de hora num desvio só', async () => {
    const { deviations } = await run(LINE, 'a c c c', 'ABC');
    expect(deviations).toHaveLength(1);
    expect(deviations[0]?.events).toHaveLength(3);
  });

  it('trata ações seguidas da mesma atividade como uma', async () => {
    const result = await run(LINE, 'a a a b c', 'ABC');
    expect(result.steps.map((step) => step.status).slice(0, 3)).toEqual([
      'started',
      'continued',
      'continued',
    ]);
    expect(result.cases).toBe(1);
  });

  it('ignora e conta o que o diagrama não descreve', async () => {
    expect(await run(LINE, 'x a y b c', 'ABC')).toMatchObject({ deviations: [], unmatched: 2 });
  });

  it('atravessa atividade sem evidência', async () => {
    expect((await run(LINE, 'a c', 'AC')).deviations).toEqual([]);
  });

  it('separa duas atividades num comando só, na ordem em que aparecem', async () => {
    const bodies = { A: seen('A'), B: seen('B') };
    const process = await load(bpmn('S>A A>B B>E', bodies));
    expect(conform(process, commands('a && b')).deviations).toEqual([]);
    expect(conform(process, commands('b && a')).deviations).toMatchObject([{ nodeId: 'B' }]);
  });

  it('recomeça o processo por padrão, e não com repeat: false', async () => {
    expect(await run(LINE, 'a b c a b c', 'ABC')).toMatchObject({ deviations: [], cases: 2 });
    expect((await run(LINE, 'a b c a', 'ABC', { repeat: false })).deviations).toMatchObject([
      { nodeId: 'A', expected: [] },
    ]);
  });

  it('volta por um laço sem contar outro processo', async () => {
    const result = await run('S>A A>B B>X X>A X>E', 'a b a b', 'AB', { repeat: false });
    expect(result).toMatchObject({ deviations: [], complete: true, cases: 1 });
  });

  describe('gateways', () => {
    it('exclusivo deixa passar um lado só', async () => {
      const flows = 'S>X X>A X>B A>E B>E';
      expect((await run(flows, 'b', 'AB', { repeat: false })).deviations).toEqual([]);
      expect((await run(flows, 'a b', 'AB', { repeat: false })).deviations).toHaveLength(1);
    });
    it('paralelo aceita qualquer ordem, intercalada, e espera todos na junção', async () => {
      const flows = 'S>P1 P1>A P1>B A>P2 B>P2 P2>C C>E';
      for (const trace of ['a b c', 'b a c', 'a b a b c']) {
        expect((await run(flows, trace, 'ABC')).deviations).toEqual([]);
      }
      const early = await run(flows, 'a c', 'ABC', { repeat: false });
      expect(early.deviations).toMatchObject([{ nodeId: 'C', expected: ['B'] }]);
    });
    it('inclusivo aceita um lado ou os dois', async () => {
      const flows = 'S>I1 I1>A I1>B A>I2 B>I2 I2>C C>E';
      for (const trace of ['a c', 'b c', 'a b c']) {
        expect((await run(flows, trace, 'ABC', { repeat: false })).deviations).toEqual([]);
      }
    });
  });

  it('junção inclusiva espera quem ainda está a caminho', async () => {
    const flows = 'S>P1 P1>A P1>B A>I B>I I>C C>E';
    const early = await run(flows, 'a c b c', 'ABC', { repeat: false });
    expect(early.deviations).toMatchObject([{ nodeId: 'C', expected: ['B'] }]);
    expect(early.complete).toBe(true);
    expect((await run(flows, 'b a c', 'ABC', { repeat: false })).deviations).toEqual([]);
  });

  it('duas junções inclusivas não ficam uma esperando a outra', async () => {
    const flows = 'S>P1 P1>A P1>B A>I1 B>I2 I1>C I2>G C>X1 G>X2 X1>I2 X2>I1 X1>E1 X2>E2';
    const result = await run(flows, 'a b c g', 'ABCG', { repeat: false });
    expect(result.deviations).toEqual([]);
    expect(result.complete).toBe(true);
  });

  it('junção inclusiva na boca de um laço não espera por si mesma', async () => {
    const result = await run('S>I I>A A>X X>I X>E', 'a a', 'A', { repeat: false });
    expect(result.deviations).toEqual([]);
    expect(result.complete).toBe(true);
  });

  it('exige alguma evidência', async () => {
    await expect(run(LINE, 'a', '')).rejects.toThrow(/ebb:evidence/);
  });

  it('não trava num laço com paralelismo', async () => {
    const result = await run('S>P1 P1>A P1>P1b P1b>P1 A>E', 'a a a', 'A');
    expect(result.steps).toHaveLength(3);
  });
});

describe('o exemplo publicado contra uma sessão', () => {
  const edit: Omit<SessionEvent, 'index'> = { tool: 'Edit', paths: ['src/a.ts'], ok: true };
  const bash = (command: string, ok = true): Omit<SessionEvent, 'index'> => ({
    tool: 'Bash',
    command,
    paths: [],
    ok,
  });
  const says = (text: string): Omit<SessionEvent, 'index'> => ({ tool: 'User', paths: [], text });
  const check = async (...events: Omit<SessionEvent, 'index'>[]) =>
    conform(
      await load(DELIVERY),
      events.map((event, index) => ({ index, ...event })),
    );

  it('aceita uma entrega que seguiu o combinado', async () => {
    const result = await check(
      says('arruma o login'),
      edit,
      bash('npm test', false),
      edit,
      bash('npm test'),
      bash('codex exec "revise"'),
      says('Pode publicar'),
      bash('git push'),
    );
    expect(result).toMatchObject({ deviations: [], complete: true, cases: 1 });
  });

  it('acusa mudança depois da revisão', async () => {
    const result = await check(
      edit,
      bash('npm test'),
      bash('codex exec x'),
      edit,
      says('ok'),
      bash('git push'),
    );
    expect(result.deviations.map((deviation) => deviation.nodeId)).toEqual(['Aprovar', 'Publicar']);
    expect(result.deviations[0]?.expected).toEqual(['Testar']);
  });

  it('não aceita teste vermelho como teste', async () => {
    const result = await check(edit, bash('npm test', false), bash('git push'));
    expect(result.deviations).toMatchObject([{ nodeId: 'Publicar', expected: ['Testar'] }]);
  });
});
