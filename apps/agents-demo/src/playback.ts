import type { ProcessModel } from '@bpmn-flow/core';
import type { Conformance, SessionEvent } from '@ebb/agents';

export type Lamp = 'off' | 'now' | 'done' | 'danger';

/** O painel depois de uma ação da sessão. */
export interface Moment {
  event?: SessionEvent;
  lamps: Map<string, Lamp>;
  /** Fluxos percorridos para chegar na atividade desta ação, na ordem. */
  route: string[];
  /** A última atividade que começou dentro do combinado. */
  at?: string;
  /** Posição, em `deviations`, do desvio que esta ação comete. */
  deviation?: number;
}

interface Hop {
  flow: string;
  target: string;
}

/**
 * O caminho mais curto entre duas atividades sem passar por outra observada:
 * é por onde o trem anda na tela. `undefined` em `from` parte do início.
 */
export function routeBetween(
  process: ProcessModel,
  observed: ReadonlySet<string>,
  from: string | undefined,
  to: string,
): string[] {
  const hops = new Map<string, Hop[]>();
  for (const flow of process.sequenceFlows) {
    const list = hops.get(flow.sourceRef) ?? [];
    list.push({ flow: flow.id, target: flow.targetRef });
    hops.set(flow.sourceRef, list);
  }
  const starts = from
    ? [from]
    : process.flowNodes.filter((node) => node.incoming.length === 0).map((node) => node.id);
  const queue = starts.map((id) => ({ id, path: [] as string[] }));
  const seen = new Set<string>();
  for (let next = queue.shift(); next; next = queue.shift()) {
    for (const { flow, target } of hops.get(next.id) ?? []) {
      const path = [...next.path, flow];
      if (target === to) return path;
      if (seen.has(target) || observed.has(target)) continue;
      seen.add(target);
      queue.push({ id: target, path });
    }
  }
  return [];
}

/**
 * O painel em cada ação da sessão, da nenhuma à última.
 *
 * `order` diz quem vem depois no desenho. Voltar a uma atividade apaga as
 * luzes à frente dela: teste que passou antes da última edição não vale mais.
 */
export function playback(
  process: ProcessModel,
  events: SessionEvent[],
  result: Conformance,
  order: (id: string) => number,
): Moment[] {
  const observed = new Set(
    process.flowNodes
      .filter((node) => node.extensions?.some((extension) => extension.type === 'ebb:evidence'))
      .map((node) => node.id),
  );
  const steps = new Map<number, Conformance['steps']>();
  for (const step of result.steps) {
    steps.set(step.event.index, [...(steps.get(step.event.index) ?? []), step]);
  }
  const deviationOf = new Map(
    result.deviations.flatMap((deviation, index) =>
      deviation.events.map((event) => [`${deviation.nodeId}@${event.index}`, index] as const),
    ),
  );

  let lamps = new Map<string, Lamp>([...observed].map((id) => [id, 'off']));
  let at: string | undefined;
  const moments: Moment[] = [{ lamps, route: [] }];
  for (const event of events) {
    const moment: Moment = { event, lamps, route: [] };
    for (const { nodeId, status } of steps.get(event.index) ?? []) {
      lamps = new Map(lamps);
      // O vermelho é do instante: some quando a sessão volta ao trilho.
      for (const [id, lamp] of lamps) if (lamp === 'danger') lamps.set(id, 'off');
      if (status === 'deviation') {
        lamps.set(nodeId, 'danger');
        const index = deviationOf.get(`${nodeId}@${event.index}`);
        if (index !== undefined) moment.deviation = index;
      } else {
        if (status === 'started') {
          moment.route.push(...routeBetween(process, observed, at, nodeId));
          for (const [id, lamp] of lamps) {
            if (order(id) > order(nodeId)) lamps.set(id, 'off');
            else if (lamp === 'now') lamps.set(id, 'done');
          }
          at = nodeId;
        }
        lamps.set(nodeId, 'now');
      }
      moment.lamps = lamps;
    }
    if (at) moment.at = at;
    moments.push(moment);
  }
  return moments;
}
