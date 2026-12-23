import { describe, expect, it } from 'vitest';
import { checkAgents, worstCaseCost } from '../src/index.js';
import { agent, bpmn, DELIVERY, load } from './fixtures.js';

async function check(flows: string, bodies: Record<string, string>, extra = '') {
  return checkAgents(await load(bpmn(flows, bodies, extra)));
}
const external = agent('effect="external"');

describe('checkAgents', () => {
  it('aprova o exemplo publicado e soma o pior caso', async () => {
    const process = await load(DELIVERY);
    expect(checkAgents(process)).toEqual([]);
    expect(worstCaseCost(process)).toBe(12.5);
  });

  it('não tem o que dizer de um processo sem agentes', async () => {
    expect(await check('S>A A>E', {})).toEqual([]);
  });

  it('exige o job que o worker procura', async () => {
    const body = '<ebb:agent budget="1"><ebb:prompt>x</ebb:prompt></ebb:agent>';
    expect(await check('S>A A>E', { A: body })).toMatchObject([{ rule: 'job', nodeId: 'A' }]);
  });

  it('avisa quando falta teto de gasto, e não inventa a soma', async () => {
    const body =
      '<zeebe:taskDefinition type="agent" /><ebb:agent><ebb:prompt>x</ebb:prompt></ebb:agent>';
    expect(await check('S>A A>E', { A: body })).toMatchObject([
      { rule: 'budget', severity: 'warning' },
    ]);
    expect(worstCaseCost(await load(bpmn('S>A A>E', { A: body })))).toBeUndefined();
  });

  describe('revisão independente', () => {
    const review = (author: string, reviewer: string, flows = 'S>A A>B B>E') =>
      check(flows, { A: agent(author), B: agent(`${reviewer} reviews="A"`) });

    it('aceita famílias diferentes', async () => {
      expect(await review('family="anthropic"', 'family="openai"')).toEqual([]);
    });
    it('recusa a mesma família, sem se importar com maiúscula', async () => {
      const [issue] = await review('family="openai"', 'family="OpenAI"');
      expect(issue).toMatchObject({ rule: 'independent-review', nodeId: 'B' });
      expect(issue?.message).toContain('mesma família');
    });
    it('recusa família não declarada', async () => {
      expect((await review('', 'family="openai"'))[0]?.message).toContain('declarar family');
    });
    it('recusa revisor que roda antes do autor', async () => {
      const [issue] = await review('family="google"', 'family="openai"', 'S>B B>A A>E');
      expect(issue?.message).toContain('nunca roda depois');
    });
    it('recusa revisar o que não é agente', async () => {
      const [issue] = await check('S>B B>E', { B: agent('reviews="Fantasma"') });
      expect(issue?.message).toContain('"Fantasma"');
    });
  });

  describe('pessoa antes de efeito externo', () => {
    it('aceita quando todo caminho passa por uma pessoa', async () => {
      expect(await check('S>A A>U U>B B>E', { A: agent(), B: external })).toEqual([]);
    });
    it('mostra o atalho que escapa da pessoa', async () => {
      const [issue] = await check('S>A A>X X>U X>B U>B B>E', { A: agent(), B: external });
      expect(issue).toMatchObject({ rule: 'human-gate', path: ['S', 'A', 'X', 'B'] });
    });
    it('recusa agente que mexe no trabalho depois da aprovação', async () => {
      const [issue] = await check('S>U U>A A>B B>E', { A: agent(), B: external });
      expect(issue).toMatchObject({ rule: 'human-gate', path: ['A', 'B'] });
    });
    it('aceita dois efeitos seguidos com uma aprovação só', async () => {
      expect(await check('S>U U>A A>B B>E', { A: external, B: external })).toEqual([]);
    });
    it('enxerga o caminho por evento de borda', async () => {
      const boundary = `<bpmn:boundaryEvent id="Borda" attachedToRef="A"><bpmn:timerEventDefinition /></bpmn:boundaryEvent>
        <bpmn:sequenceFlow id="fb" sourceRef="Borda" targetRef="B" />`;
      const [issue] = await check('S>A A>U U>B B>E', { A: agent(), B: external }, boundary);
      expect(issue).toMatchObject({ rule: 'human-gate', path: ['S', 'A', 'Borda', 'B'] });
    });
  });

  describe('caminhos que parecem ter uma pessoa', () => {
    const publish = { B: external };
    it('recusa tarefa manual: o motor passa direto por ela', async () => {
      const xml = bpmn('S>U U>B B>E', publish).replaceAll('bpmn:userTask', 'bpmn:manualTask');
      expect(checkAgents(await load(xml))).toMatchObject([
        { rule: 'human-gate', path: ['S', 'U', 'B'] },
      ]);
    });
    it('recusa aprovação com prazo que, vencido, publica', async () => {
      const timer = `<bpmn:boundaryEvent id="Prazo" attachedToRef="U"><bpmn:timerEventDefinition /></bpmn:boundaryEvent>
        <bpmn:sequenceFlow id="fp" sourceRef="Prazo" targetRef="B" />`;
      expect(await check('S>U U>B B>E', publish, timer)).toMatchObject([
        { rule: 'human-gate', path: ['S', 'U', 'Prazo', 'B'] },
      ]);
    });
    it('aceita prazo que leva a outra pessoa ou ao fim', async () => {
      const timer = (to: string): string =>
        `<bpmn:boundaryEvent id="Prazo" attachedToRef="U"><bpmn:timerEventDefinition /></bpmn:boundaryEvent>
        <bpmn:sequenceFlow id="fp" sourceRef="Prazo" targetRef="${to}" />`;
      expect(await check('S>U U>B B>E U2>B', publish, timer('U2'))).toEqual([]);
      expect(await check('S>U U>B B>E', publish, timer('E'))).toEqual([]);
    });
    const sub = (inner: string, tail: string): string => `<bpmn:definitions
      xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL" xmlns:zeebe="z" xmlns:ebb="e" id="D" targetNamespace="t">
      <bpmn:process id="P" isExecutable="true"><bpmn:startEvent id="S" /><bpmn:userTask id="U1" /><bpmn:subProcess id="Sub">${inner}</bpmn:subProcess>
      <bpmn:serviceTask id="B"><bpmn:extensionElements>${external}</bpmn:extensionElements></bpmn:serviceTask>${tail}
      <bpmn:sequenceFlow id="f1" sourceRef="S" targetRef="U1" /><bpmn:sequenceFlow id="f2" sourceRef="U1" targetRef="Sub" />
      <bpmn:sequenceFlow id="f3" sourceRef="Sub" targetRef="B" /></bpmn:process></bpmn:definitions>`;
    const edit = `<bpmn:serviceTask id="A"><bpmn:extensionElements>${agent('maxRuns="2"')}</bpmn:extensionElements></bpmn:serviceTask>`;
    const approve =
      '<bpmn:userTask id="U2" /><bpmn:sequenceFlow id="g" sourceRef="A" targetRef="U2" />';
    it('recusa prazo do subprocesso que corta a aprovação de dentro', async () => {
      const timer = `<bpmn:boundaryEvent id="Prazo" attachedToRef="Sub"><bpmn:timerEventDefinition /></bpmn:boundaryEvent>
        <bpmn:sequenceFlow id="fp" sourceRef="Prazo" targetRef="B" />`;
      expect(checkAgents(await load(sub(edit + approve, '')))).toEqual([]);
      expect(checkAgents(await load(sub(edit + approve, timer)))).toMatchObject([
        { rule: 'human-gate', path: ['A', 'Prazo', 'B'] },
      ]);
    });
    it('recusa aprovação dentro de um subprocesso que pode rodar zero vezes', async () => {
      const times = (n: string): string =>
        sub(
          `<bpmn:multiInstanceLoopCharacteristics><bpmn:loopCardinality>${n}</bpmn:loopCardinality></bpmn:multiInstanceLoopCharacteristics><bpmn:userTask id="U2" />`,
          '',
        ).replace('sourceRef="S" targetRef="U1"', 'sourceRef="S" targetRef="Sub"');
      expect(checkAgents(await load(times('n')))).toMatchObject([
        { rule: 'human-gate', path: ['S', 'Sub', 'B'] },
      ]);
      expect(checkAgents(await load(times('2')))).toEqual([]);
    });
    it('recusa aprovação que pode se repetir zero vezes', async () => {
      const xml = bpmn('S>U U>B B>E', publish).replace(
        '<bpmn:userTask id="U" name="U">',
        '<bpmn:userTask id="U" name="U"><bpmn:multiInstanceLoopCharacteristics><bpmn:loopCardinality>n</bpmn:loopCardinality></bpmn:multiInstanceLoopCharacteristics>',
      );
      expect(checkAgents(await load(xml))).toMatchObject([{ rule: 'human-gate' }]);
    });
  });

  describe('laço com limite', () => {
    const LOOP = '<bpmn:standardLoopCharacteristics loopMaximum="3" />';
    it('recusa agente marcado para se repetir sem maxRuns', async () => {
      const xml = (attributes: string): string =>
        bpmn('S>A A>E', { A: agent(attributes) }).replace(
          '</bpmn:serviceTask>',
          `${LOOP}</bpmn:serviceTask>`,
        );
      expect(checkAgents(await load(xml('')))).toMatchObject([
        { rule: 'bounded-loop', nodeId: 'A', path: ['A'] },
      ]);
      const limited = await load(xml('maxRuns="3"'));
      expect(checkAgents(limited)).toEqual([]);
      expect(worstCaseCost(limited)).toBe(3);
    });
    it('recusa agente dentro de um subprocesso que se repete', async () => {
      const inner = `<bpmn:subProcess id="Sub">${LOOP}<bpmn:serviceTask id="A"><bpmn:extensionElements>${agent()}</bpmn:extensionElements></bpmn:serviceTask></bpmn:subProcess>
        <bpmn:sequenceFlow id="fs" sourceRef="T" targetRef="Sub" />`;
      expect(await check('S>T', {}, inner)).toMatchObject([
        { rule: 'bounded-loop', nodeId: 'A', path: ['Sub'] },
      ]);
    });
    it('recusa agente em laço sem maxRuns e mostra a volta', async () => {
      const [issue] = await check('S>A A>X X>A X>E', { A: agent() });
      expect(issue).toMatchObject({ rule: 'bounded-loop', path: ['A', 'X', 'A'] });
    });
    it('aceita com maxRuns, e fora de laço não pede nada', async () => {
      expect(await check('S>A A>X X>A X>B B>E', { A: agent('maxRuns="3"'), B: agent() })).toEqual(
        [],
      );
    });
  });

  it('segue o caminho por dentro de um subprocesso', async () => {
    const xml = `<bpmn:definitions xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL"
      xmlns:zeebe="z" xmlns:ebb="e" id="D" targetNamespace="t"><bpmn:process id="P" isExecutable="true">
      <bpmn:startEvent id="S" /><bpmn:subProcess id="Sub"><bpmn:serviceTask id="A"><bpmn:extensionElements>${agent()}</bpmn:extensionElements></bpmn:serviceTask></bpmn:subProcess>
      <bpmn:serviceTask id="B"><bpmn:extensionElements>${external}</bpmn:extensionElements></bpmn:serviceTask>
      <bpmn:sequenceFlow id="f1" sourceRef="S" targetRef="Sub" /><bpmn:sequenceFlow id="f2" sourceRef="Sub" targetRef="B" />
      </bpmn:process></bpmn:definitions>`;
    expect(checkAgents(await load(xml))).toMatchObject([
      { rule: 'human-gate', path: ['S', 'Sub', 'A', 'B'] },
    ]);
  });
});
