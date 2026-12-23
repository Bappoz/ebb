import { describe, expect, it } from 'vitest';
import {
  AgentFailure,
  outputSchema,
  readOutput,
  readProcess,
  renderPrompt,
  runAgent,
  runsRecorded,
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
      { now: () => clock },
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
        },
      },
    });
    // Tem de caber no journal.
    expect(JSON.parse(JSON.stringify(outcome))).toEqual(outcome);
  });

  it('para no limite sem chamar o modelo, e uma pessoa pode autorizar mais uma', async () => {
    const never = () => {
      throw new Error('não era para chamar');
    };
    const refused = await runAgent(await reviewer(), variables, never, { previous: 4 });
    expect('error' in refused && refused.error.message).toContain('já rodou 4');
    const again = await runAgent(await reviewer(), variables, () => Promise.resolve(reply), {
      previous: 4,
      allowed: 1,
    });
    expect('run' in again && again.run.run).toBe(5);
  });

  it('sem maxRuns, uma volta é o limite que o pior caso promete', async () => {
    const { maxRuns: _maxRuns, ...spec } = await reviewer();
    const outcome = await runAgent(spec, variables, () => Promise.resolve(reply), { previous: 1 });
    expect('error' in outcome && outcome.error.message).toContain('já rodou 1');
  });

  it('registra o que gastou quando a resposta não serve', async () => {
    const outcome = await runAgent(await reviewer(), variables, () =>
      Promise.resolve({ ...reply, value: { revisaoOk: 'true' } }),
    );
    expect(runsRecorded({ error: 'error' in outcome && outcome.error })).toMatchObject([
      { nodeId: 'Revisar', run: { run: 1, cost: 0.25, failed: true } },
    ]);
  });

  it('não conta tentativa em que o modelo nem foi chamado', async () => {
    const outcome = await runAgent(await reviewer(), variables, () =>
      Promise.reject(new AgentFailure('não instalado', {}, false)),
    );
    expect(outcome).toEqual({ error: { message: 'não instalado' } });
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
