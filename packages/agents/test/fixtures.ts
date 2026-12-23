import { readFileSync } from 'node:fs';
import { parseBpmn, type ProcessModel } from '@bpmn-flow/core';
import type { SessionEvent } from '../src/index.js';

/** O exemplo publicado: os testes garantem que ele continua válido. */
export const DELIVERY = readFileSync(
  new URL('../../../examples/entrega-com-agentes.bpmn', import.meta.url),
  'utf8',
);

export async function load(xml: string): Promise<ProcessModel> {
  return (await parseBpmn(xml)).processes[0]!;
}

/**
 * Monta um processo a partir de `A>B` e do miolo de cada nó. O tipo sai do
 * prefixo do id: S início, E fim, X exclusivo, P paralelo, I inclusivo, U pessoa.
 */
export function bpmn(flows: string, bodies: Record<string, string> = {}, extra = ''): string {
  const pairs = flows.split(/\s+/).map((pair) => pair.split('>') as [string, string]);
  const kinds: Record<string, string> = {
    S: 'startEvent',
    E: 'endEvent',
    X: 'exclusiveGateway',
    P: 'parallelGateway',
    I: 'inclusiveGateway',
    U: 'userTask',
  };
  const nodes = [...new Set(pairs.flat())].map((id) => {
    const kind = kinds[id[0]!] ?? 'serviceTask';
    const body = bodies[id] ? `<bpmn:extensionElements>${bodies[id]}</bpmn:extensionElements>` : '';
    return `<bpmn:${kind} id="${id}" name="${id}">${body}</bpmn:${kind}>`;
  });
  return `<bpmn:definitions xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL"
    xmlns:zeebe="z" xmlns:ebb="e" id="Definicoes" targetNamespace="t">
    <bpmn:process id="Processo" isExecutable="true">${nodes.join('')}${pairs
      .map(
        ([from, to], i) => `<bpmn:sequenceFlow id="f${i}" sourceRef="${from}" targetRef="${to}" />`,
      )
      .join('')}${extra}</bpmn:process></bpmn:definitions>`;
}

export function agent(attributes = '', inner = '<ebb:prompt>Faça.</ebb:prompt>'): string {
  return `<zeebe:taskDefinition type="agent" /><ebb:agent budget="1" ${attributes}>${inner}</ebb:agent>`;
}

/** Atividade observada por um comando igual ao id, em minúsculas. */
export function seen(id: string): string {
  return `<ebb:evidence tool="Bash" command="\\b${id.toLowerCase()}\\b" />`;
}

export function commands(...lines: string[]): SessionEvent[] {
  return lines.map((command, index) => ({ index, tool: 'Bash', command, paths: [], ok: true }));
}
