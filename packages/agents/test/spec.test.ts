import { describe, expect, it } from 'vitest';
import { readProcess } from '../src/index.js';
import { agent, bpmn, DELIVERY, load } from './fixtures.js';

async function problems(body: string): Promise<string[]> {
  const process = await load(bpmn('S>A A>E', { A: body }));
  return readProcess(process).problems.map((problem) => problem.message);
}

describe('readProcess', () => {
  it('lê o exemplo publicado sem nenhum problema', async () => {
    const { agents, evidence, problems: found } = readProcess(await load(DELIVERY));
    expect(found).toEqual([]);
    expect([...agents.keys()]).toEqual(['Implementar', 'Revisar', 'Publicar']);
    expect([...evidence.keys()]).toEqual([
      'Implementar',
      'Testar',
      'Revisar',
      'Aprovar',
      'Publicar',
    ]);
    expect(agents.get('Revisar')).toMatchObject({
      family: 'openai',
      reviews: ['Implementar'],
      tools: [],
      effect: 'none',
      maxRuns: 4,
      budget: 1,
      timeout: 600,
      outputs: [
        { name: 'revisaoOk', type: 'boolean' },
        { name: 'revisaoProblemas', type: 'string' },
      ],
    });
  });

  it('entra em subprocessos', async () => {
    const inner = `<bpmn:subProcess id="Sub"><bpmn:serviceTask id="Dentro">
      <bpmn:extensionElements>${agent()}</bpmn:extensionElements></bpmn:serviceTask></bpmn:subProcess>`;
    const process = await load(bpmn('S>E', {}, inner));
    expect([...readProcess(process).agents.keys()]).toEqual(['Dentro']);
  });

  it.each([
    ['atributo digitado errado', agent('maxRun="3"'), /não conhece o atributo "maxRun"/],
    ['limite que não é inteiro', agent('maxRuns="1.5"'), /maxRuns="1.5" tem de ser um inteiro/],
    ['tempo negativo', agent('timeout="-1"'), /timeout="-1"/],
    ['sem prompt', agent('', ''), /falta ebb:prompt/],
    ['efeito inventado', agent('effect="talvez"'), /effect="talvez" não existe/],
    ['dois agentes', agent() + agent(), /mais de um ebb:agent/],
    [
      'saída que apagaria o registro das execuções',
      agent('', '<ebb:prompt>x</ebb:prompt><ebb:output name="agent_B" />'),
      'agent_',
    ],
    [
      'saída sem nome utilizável',
      agent('', '<ebb:prompt>x</ebb:prompt><ebb:output name="a b" />'),
      /nome inválido: "a b"/,
    ],
    [
      'saída de tipo desconhecido',
      agent('', '<ebb:prompt>x</ebb:prompt><ebb:output name="a" type="data" />'),
      /tipo desconhecido: "data"/,
    ],
    ['evidência com regex quebrada', '<ebb:evidence command="(" />', /expressão inválida/],
    ['evidência vazia', '<ebb:evidence result="ok" />', /precisa de tool, command, path ou text/],
    ['resultado inventado', '<ebb:evidence tool="Bash" result="bom" />', /result="bom" não existe/],
  ])('acusa %s', async (_name, body, message) => {
    expect((await problems(body)).join('\n')).toMatch(message);
  });

  it('trata efeito desconhecido como externo, o lado seguro', async () => {
    const process = await load(bpmn('S>A A>E', { A: agent('effect="talvez"') }));
    expect(readProcess(process).agents.get('A')?.effect).toBe('external');
  });
});
