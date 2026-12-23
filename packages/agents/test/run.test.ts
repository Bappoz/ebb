import { describe, expect, it } from 'vitest';
import {
  AgentFailure,
  countRuns,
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

  it('no limite não chama o modelo', async () => {
    const never = () => {
      throw new Error('não era para chamar');
    };
    const refused = await runAgent(await reviewer(), variables, never, {
      begin: () => Promise.resolve(undefined),
    });
    expect('error' in refused && refused.error.message).toContain('limite de voltas');
    expect('error' in refused && refused.error.message).toContain('(4)');
  });

  it('não registra começo quando o prompt não fecha', async () => {
    let began = 0;
    const begin = () => Promise.resolve((began += 1));
    await runAgent(await reviewer(), {}, () => Promise.resolve(reply), { begin });
    expect(began).toBe(0);
  });

  it('registra o que gastou quando a resposta não serve', async () => {
    const outcome = await runAgent(await reviewer(), variables, () =>
      Promise.resolve({ ...reply, value: { revisaoOk: 'true' } }),
    );
    expect(runsRecorded({ error: 'error' in outcome && outcome.error })).toMatchObject([
      { nodeId: 'Revisar', run: { run: 1, cost: 0.25, failed: true } },
    ]);
  });

  it('conta começos, devolve o que não gastou e soma o que uma pessoa autorizou', async () => {
    const start = (tokenId: string) => ({
      type: 'startJob',
      payload: { nodeId: 'Revisar', tokenId },
    });
    const retry = (tokenId: string) => ({ type: 'retryTask', payload: { tokenId } });
    const outcome = await runAgent(await reviewer(), variables, () =>
      Promise.reject(new AgentFailure('não instalado', {}, false)),
    );
    if (!('error' in outcome)) throw new Error('deveria ter falhado');
    const missing = { type: 'failJob', payload: { ...outcome } };
    expect(runsRecorded(missing.payload)).toEqual([]);
    const count = (...entries: Parameters<typeof countRuns>[0]) =>
      countRuns(entries, 'Revisar', 't3');
    expect(count(start('t1'), missing)).toEqual({ runs: 0, allowed: 0 });
    const forged = { type: 'completeTask', payload: { output: outcome.error.details } };
    expect(count(start('t1'), forged)).toEqual({ runs: 1, allowed: 0 });
    // Cortada no meio: tem começo e não tem fim, e conta.
    expect(count(start('t1'), start('t2'))).toEqual({ runs: 2, allowed: 0 });
    expect(count(start('t1'), retry('t2'), start('t2'), retry('t3'), retry('outro'))).toEqual({
      runs: 2,
      allowed: 2,
    });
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
