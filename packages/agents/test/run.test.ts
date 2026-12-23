import { describe, expect, it } from 'vitest';
import {
  outputSchema,
  readOutput,
  readProcess,
  renderPrompt,
  runAgent,
  type AgentReply,
  type AgentRequest,
  type AgentSpec,
} from '../src/index.js';
import { DELIVERY, load } from './fixtures.js';

async function reviewer(): Promise<AgentSpec> {
  return readProcess(await load(DELIVERY)).agents.get('Revisar')!;
}
const reply: AgentReply = {
  value: { revisaoOk: true, revisaoProblemas: '' },
  model: 'm',
  session: 's1',
  inputTokens: 10,
  outputTokens: 5,
  cost: 0.25,
};
const variables = { pedido: 'arrumar login', resumo: 'feito' };

describe('renderPrompt', () => {
  it('troca variáveis, campos e objetos', () => {
    expect(renderPrompt('{{a}} {{ b.c }} {{b}}', { a: 1, b: { c: 'x' } })).toBe('1 x {"c":"x"}');
  });
  it('recusa variável que falta, a não ser que seja opcional', () => {
    expect(() => renderPrompt('{{nada}}', {})).toThrow(/\{\{nada\}\}/);
    expect(renderPrompt('[{{nada?}}]', {})).toBe('[]');
  });
  it('não lê o que vem do protótipo nem troca o texto já trocado', () => {
    expect(() => renderPrompt('{{constructor}}', {})).toThrow();
    expect(renderPrompt('{{a}}', { a: '{{b}} $&', b: 'não' })).toBe('{{b}} $&');
  });
});

describe('saída', () => {
  it('descreve o que o diagrama declara', async () => {
    expect(outputSchema((await reviewer()).outputs)).toMatchObject({
      required: ['revisaoOk', 'revisaoProblemas'],
      properties: { revisaoOk: { type: 'boolean' } },
      additionalProperties: false,
    });
  });
  it.each([
    ['texto no lugar de booleano', { revisaoOk: 'false', revisaoProblemas: '' }, /como string/],
    ['campo que falta', { revisaoOk: true }, /como nada/],
    ['lista', [], /não devolveu um objeto/],
    ['texto solto', 'tudo certo', /não devolveu um objeto/],
  ])('recusa %s', async (_name, value, message) => {
    const { outputs } = await reviewer();
    expect(() => readOutput(outputs, value)).toThrow(message);
  });
  it('descarta campo que o diagrama não declarou', async () => {
    const value = { revisaoOk: true, revisaoProblemas: '', aprovado: true };
    expect(readOutput((await reviewer()).outputs, value)).not.toHaveProperty('aprovado');
  });
});

describe('runAgent', () => {
  it('manda o pedido pronto e devolve saída com o registro', async () => {
    const requests: AgentRequest[] = [];
    let clock = 1_000;
    const outcome = await runAgent(
      await reviewer(),
      variables,
      (request) => {
        requests.push(request);
        clock += 40;
        return Promise.resolve(reply);
      },
      () => clock,
    );
    expect(requests[0]).toMatchObject({ budget: 1, timeout: 600, tools: [] });
    expect(requests[0]?.prompt).toContain('O pedido era: arrumar login.');
    expect(outcome).toMatchObject({
      output: {
        revisaoOk: true,
        agent_Revisar: {
          run: 1,
          family: 'openai',
          ms: 40,
          model: 'm',
          session: 's1',
          cost: 0.25,
          totalCost: 0.25,
        },
      },
    });
    // Tem de caber no journal.
    expect(JSON.parse(JSON.stringify(outcome))).toEqual(outcome);
  });

  it('soma o custo entre voltas e para no limite sem chamar o modelo', async () => {
    const spec = await reviewer();
    let state: Record<string, unknown> = { ...variables };
    for (let turn = 1; turn <= 4; turn += 1) {
      const outcome = await runAgent(spec, state, () => Promise.resolve(reply));
      if (!('output' in outcome)) throw new Error('deveria ter rodado');
      state = { ...state, ...outcome.output };
    }
    expect(state.agent_Revisar).toMatchObject({ run: 4, totalCost: 1 });
    const outcome = await runAgent(spec, state, () => {
      throw new Error('não era para chamar');
    });
    expect('error' in outcome && outcome.error.message).toContain('já rodou 4');
  });

  it('não inventa custo quando a ferramenta não informa', async () => {
    const { cost: _cost, ...silent } = reply;
    const first = await runAgent(await reviewer(), variables, () => Promise.resolve(silent));
    if (!('output' in first)) throw new Error('deveria ter rodado');
    expect(first.run).not.toHaveProperty('totalCost');
    const second = await runAgent(await reviewer(), { ...variables, ...first.output }, () =>
      Promise.resolve(reply),
    );
    expect('run' in second && second.run).not.toHaveProperty('totalCost');
  });

  it.each([
    ['o executor falha', () => Promise.reject(new Error('sem cota')), 'sem cota'],
    ['a resposta não serve', () => Promise.resolve({ value: 'ok' }), 'não devolveu um objeto'],
  ])('vira falha do job quando %s', async (_name, runner, message) => {
    const outcome = await runAgent(await reviewer(), variables, runner);
    expect('error' in outcome && outcome.error.message).toContain(message);
  });

  it('vira falha quando falta variável no prompt', async () => {
    const outcome = await runAgent(await reviewer(), {}, () => Promise.resolve(reply));
    expect('error' in outcome && outcome.error.message).toContain('{{pedido}}');
  });
});
