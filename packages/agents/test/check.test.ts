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

  describe('laço com limite', () => {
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
