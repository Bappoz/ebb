import { readFileSync } from 'node:fs';
import { executableProcess, parseBpmn } from '@bpmn-flow/core';
import { checkAgents, conform, readSession } from '@ebb/agents';
import { describe, expect, it } from 'vitest';
import { playback, routeBetween } from '../src/playback.js';
import { CAREFUL, HURRIED } from '../src/samples.js';

const process = executableProcess(
  await parseBpmn(
    readFileSync(new URL('../../../examples/entrega-com-agentes.bpmn', import.meta.url), 'utf8'),
  ),
);
const ORDER = ['Implementar', 'Testar', 'Revisar', 'Aprovar', 'Publicar'];

function play(sample: string) {
  const { events } = readSession(sample);
  const result = conform(process, events);
  return { result, events, moments: playback(process, events, result, (id) => ORDER.indexOf(id)) };
}

describe('sessões de exemplo', () => {
  it('a calma segue o desenho até o fim', () => {
    const { result, moments, events } = play(CAREFUL);
    expect(result.deviations).toEqual([]);
    expect(moments).toHaveLength(events.length + 1);
    expect(moments.at(-1)?.at).toBe('Publicar');
  });
  it('a apressada publica duas vezes fora de hora', () => {
    const { result, moments } = play(HURRIED);
    expect(result.deviations.map(({ nodeId }) => nodeId)).toEqual(['Publicar', 'Publicar']);
    const red = moments.filter((moment) => moment.deviation !== undefined);
    expect(red.map(({ deviation }) => deviation)).toEqual([0, 1]);
    expect(red.every(({ lamps }) => lamps.get('Publicar') === 'danger')).toBe(true);
  });
  it('o desenho de exemplo passa na conferência', () => {
    expect(checkAgents(process)).toEqual([]);
  });
});

describe('painel', () => {
  it('começa apagado e, ao voltar, apaga o que estava à frente', () => {
    const { moments } = play(CAREFUL);
    expect([...(moments[0]?.lamps.values() ?? [])]).toEqual(ORDER.map(() => 'off'));
    const back = moments.findIndex(
      ({ at }, index) => at === 'Implementar' && moments[index - 1]?.at === 'Revisar',
    );
    expect(moments[back - 1]?.lamps.get('Testar')).toBe('done');
    expect(moments[back]?.lamps.get('Testar')).toBe('off');
    expect(moments[back]?.route).not.toEqual([]);
  });
  it('acha o caminho sem atravessar outra atividade observada', () => {
    const observed = new Set(ORDER);
    expect(routeBetween(process, observed, undefined, 'Implementar')).toHaveLength(1);
    expect(routeBetween(process, observed, 'Implementar', 'Publicar')).toEqual([]);
  });
});
