import type { FlowNode, ProcessModel } from '@bpmn-flow/core';
import { readProcess, type EvidenceRule } from './spec.js';
import type { SessionEvent } from './session.js';

export interface ConformOptions {
  /**
   * Uma sessão longa costuma passar pelo processo várias vezes. Com `true`
   * (padrão), terminar o processo permite começá-lo de novo.
   */
  repeat?: boolean;
}

export interface ConformanceStep {
  event: SessionEvent;
  nodeId: string;
  /** `continued`: a atividade já estava em andamento. */
  status: 'started' | 'continued' | 'deviation';
}

/** Uma atividade que aconteceu quando o diagrama não permitia. */
export interface Deviation {
  nodeId: string;
  events: SessionEvent[];
  /** O que o diagrama permitia naquele momento. */
  expected: string[];
}

export interface Conformance {
  steps: ConformanceStep[];
  deviations: Deviation[];
  /** Quantas vezes o processo começou. */
  cases: number;
  /** A sessão parou num ponto em que o processo podia terminar. */
  complete: boolean;
  /** Quando não terminou: o que faltava acontecer. */
  pending: string[];
  /** Ações que nenhuma atividade do diagrama descreve. */
  unmatched: number;
}

/**
 * Onde o processo pode estar: um conjunto de lugares ocupados.
 *
 * `flow:<id>` é um token num fluxo; `in:<id>`, uma atividade em andamento.
 * Vazio é o processo terminado, e `start` é antes de começar.
 */
type Marking = readonly string[];

/** Limite de situações simultâneas. Um diagrama real fica em dezenas. */
const MAX_MARKINGS = 5_000;

const START = 'start';

/** Atividade pode ser vista na sessão; o resto do diagrama anda sozinho. */
interface Net {
  nodes: Map<string, FlowNode>;
  target: Map<string, string>;
  boundary: Map<string, FlowNode[]>;
  starts: FlowNode[];
  observed: ReadonlySet<string>;
  /** Para cada junção inclusiva, os nós de onde ainda se chega nela. */
  upstream: Map<string, ReadonlySet<string>>;
}

/**
 * Compara uma sessão gravada com o diagrama.
 *
 * O diagrama diz só o que importa: cada `ebb:evidence` liga ações da sessão a
 * uma atividade, e o resto da sessão é contado e ignorado. Gateways, eventos e
 * atividades sem evidência avançam sozinhos, por todos os caminhos possíveis
 * ao mesmo tempo — nunca se acusa um desvio que algum caminho do desenho
 * explicaria. Num desvio, a comparação continua de onde estava.
 */
export function conform(
  process: ProcessModel,
  events: SessionEvent[],
  options: ConformOptions = {},
): Conformance {
  const { evidence } = readProcess(process);
  if (evidence.size === 0) {
    throw new Error('Nenhuma atividade do diagrama tem ebb:evidence: não há o que comparar.');
  }
  const net = buildNet(process, new Set(evidence.keys()));
  const repeat = options.repeat ?? true;
  const steps: ConformanceStep[] = [];
  const deviations: Deviation[] = [];
  let unmatched = 0;
  let current = new Map([[START, { marking: [START] as Marking, cases: 1 }]]);
  let reach = closure(net, current, repeat);
  let lastDeviation: Deviation | undefined;

  for (const event of events) {
    const activities = matches(evidence, event);
    if (activities.length === 0) unmatched += 1;
    for (const nodeId of activities) {
      const next: States = new Map();
      let continued = false;
      // Quem já está na atividade continua nela: vinte edições seguidas são uma só.
      for (const [key, state] of current) {
        if (state.marking.includes(`in:${nodeId}`)) {
          next.set(key, state);
          continued = true;
        }
      }
      for (const state of reach.values()) {
        for (const flowId of net.nodes.get(nodeId)?.incoming ?? []) {
          const place = `flow:${flowId}`;
          if (state.marking.includes(place)) {
            keep(next, move(state.marking, place, [`in:${nodeId}`]), state.cases);
          }
        }
      }

      if (next.size > 0) {
        steps.push({ event, nodeId, status: continued ? 'continued' : 'started' });
        current = next;
        reach = closure(net, current, repeat);
        lastDeviation = undefined;
        continue;
      }
      steps.push({ event, nodeId, status: 'deviation' });
      // A mesma atividade insistindo fora de hora é um desvio só, com várias ações.
      if (lastDeviation?.nodeId === nodeId) lastDeviation.events.push(event);
      else {
        lastDeviation = { nodeId, events: [event], expected: possible(net, reach) };
        deviations.push(lastDeviation);
      }
    }
  }

  const complete = reach.has('');
  const started = steps.some((step) => step.status !== 'deviation');
  return {
    steps,
    deviations,
    cases: started ? Math.min(...[...current.values()].map((state) => state.cases)) : 0,
    complete,
    pending: complete ? [] : possible(net, reach),
    unmatched,
  };
}

type States = Map<string, { marking: Marking; cases: number }>;

function keep(states: States, marking: Marking, cases: number): boolean {
  const key = marking.join(' ');
  const known = states.get(key);
  if (known && known.cases <= cases) return false;
  states.set(key, { marking, cases });
  return true;
}

/** Tira `from` e põe `to`. Lugar já ocupado não acumula: é o que mantém o conjunto finito. */
function move(marking: Marking, from: string | string[], to: string[]): Marking {
  const leaving = typeof from === 'string' ? [from] : from;
  return [...new Set([...marking.filter((place) => !leaving.includes(place)), ...to])].sort();
}

function buildNet(process: ProcessModel, observed: ReadonlySet<string>): Net {
  const net: Net = {
    nodes: new Map(process.flowNodes.map((node) => [node.id, node])),
    target: new Map(process.sequenceFlows.map((flow) => [flow.id, flow.targetRef])),
    boundary: new Map(),
    starts: process.flowNodes.filter(
      (node) => node.incoming.length === 0 && node.kind !== 'boundaryEvent',
    ),
    observed,
    upstream: new Map(),
  };
  for (const node of process.flowNodes) {
    if (node.kind !== 'boundaryEvent' || !node.attachedToRef) continue;
    net.boundary.set(node.attachedToRef, [...(net.boundary.get(node.attachedToRef) ?? []), node]);
  }
  for (const node of process.flowNodes) {
    if (waitsForOthers(node)) net.upstream.set(node.id, upstreamOf(process, node.id));
  }
  for (const id of observed) {
    if (!net.nodes.has(id)) {
      throw new Error(`"${id}" está num subprocesso: ebb:evidence só vale no nível de cima.`);
    }
  }
  return net;
}

/** Com condição de ativação, é o diagrama que diz quando já chegou gente bastante. */
function waitsForOthers(node: FlowNode): boolean {
  if (node.incoming.length < 2 || node.activationCondition) return false;
  return node.kind === 'inclusiveGateway' || node.kind === 'complexGateway';
}

/** De onde se chega em `id` pelos fluxos, como o motor calcula: sem contar eventos de borda. */
function upstreamOf(process: ProcessModel, id: string): ReadonlySet<string> {
  const found = new Set<string>();
  const queue = [id];
  for (let to = queue.pop(); to !== undefined; to = queue.pop()) {
    for (const { sourceRef, targetRef } of process.sequenceFlows) {
      if (targetRef !== to || sourceRef === id || found.has(sourceRef)) continue;
      found.add(sourceRef);
      queue.push(sourceRef);
    }
  }
  return found;
}

const flows = (ids: string[]): string[] => ids.map((id) => `flow:${id}`);

/** Todos os subconjuntos não vazios. Só para as saídas de um gateway inclusivo. */
function subsets(items: string[]): string[][] {
  return items.reduce<string[][]>(
    (all, item) => [...all, ...all.map((some) => [...some, item]), [item]],
    [],
  );
}

/** Tudo o que se alcança sem nenhuma atividade observada começar. */
function closure(net: Net, from: States, repeat: boolean): States {
  const seen: States = new Map(from);
  const queue = [...from.values()];
  for (let state = queue.pop(); state; state = queue.pop()) {
    if (seen.size > MAX_MARKINGS) {
      throw new Error('O diagrama tem caminhos paralelos demais para comparar com uma sessão.');
    }
    const { marking, cases } = state;
    if (marking.length === 0 && repeat && keep(seen, [START], cases + 1)) {
      queue.push({ marking: [START], cases: cases + 1 });
    }
    for (const following of silentMoves(net, marking)) {
      if (keep(seen, following, cases)) queue.push({ marking: following, cases });
    }
  }
  return seen;
}

function silentMoves(net: Net, marking: Marking): Marking[] {
  const result: Marking[] = [];
  for (const place of marking) {
    if (place === START) {
      for (const start of net.starts) {
        result.push(move(marking, START, flows(start.outgoing)));
      }
    } else if (place.startsWith('in:')) {
      const id = place.slice('in:'.length);
      result.push(...leaving(net, marking, place, net.nodes.get(id)));
    } else {
      const flowId = place.slice('flow:'.length);
      const node = net.nodes.get(net.target.get(flowId) ?? '');
      if (node && !net.observed.has(node.id)) result.push(...passing(net, marking, place, node));
    }
  }
  return result;
}

/** Terminar uma atividade: pelas saídas normais ou por um evento de borda. */
function leaving(net: Net, marking: Marking, place: string, node?: FlowNode): Marking[] {
  if (!node) return [];
  return [
    move(marking, place, flows(node.outgoing)),
    ...(net.boundary.get(node.id) ?? []).map((event) =>
      move(marking, place, flows(event.outgoing)),
    ),
  ];
}

function passing(net: Net, marking: Marking, place: string, node: FlowNode): Marking[] {
  switch (node.kind) {
    case 'exclusiveGateway':
    case 'eventBasedGateway':
      return node.outgoing.map((id) => move(marking, place, flows([id])));
    case 'parallelGateway': {
      const incoming = flows(node.incoming);
      return incoming.every((flow) => marking.includes(flow))
        ? [move(marking, incoming, flows(node.outgoing))]
        : [];
    }
    case 'inclusiveGateway':
    case 'complexGateway': {
      const arrived = flows(node.incoming).filter((flow) => marking.includes(flow));
      const upstream = net.upstream.get(node.id);
      const coming = marking.some(
        (other) =>
          !arrived.includes(other) && upstream?.has(nodeAt(net, other)) && !isParked(net, other),
      );
      if (coming) return [];
      return subsets(node.outgoing).map((some) => move(marking, arrived, flows(some)));
    }
    default:
      return leaving(net, marking, place, node);
  }
}

/** O nó em que um lugar está, ou para onde o fluxo leva. */
function nodeAt(net: Net, place: string): string {
  return place.startsWith('in:')
    ? place.slice('in:'.length)
    : (net.target.get(place.slice('flow:'.length)) ?? '');
}

/** Parado noutra junção inclusiva. O motor não espera por esses: duas junções se travariam. */
function isParked(net: Net, place: string): boolean {
  const node = place.startsWith('flow:') ? net.nodes.get(nodeAt(net, place)) : undefined;
  if (node?.kind !== 'inclusiveGateway' && node?.kind !== 'complexGateway') return false;
  return node.incoming.length > 1;
}

/** As atividades observadas que poderiam acontecer agora. */
function possible(net: Net, reach: States): string[] {
  const ids = new Set<string>();
  for (const { marking } of reach.values()) {
    for (const place of marking) {
      if (!place.startsWith('flow:')) continue;
      const target = net.target.get(place.slice('flow:'.length));
      if (target && net.observed.has(target)) ids.add(target);
    }
  }
  return [...ids];
}

/**
 * As atividades que uma ação comprova, na ordem em que aparecem no comando:
 * `npm test && git push` são duas, e a ordem entre elas é o que se confere.
 */
function matches(evidence: Map<string, EvidenceRule[]>, event: SessionEvent): string[] {
  const found: { nodeId: string; position: number }[] = [];
  for (const [nodeId, rules] of evidence) {
    const positions = rules
      .map((rule) => matchRule(rule, event))
      .filter((position) => position !== undefined);
    if (positions.length > 0) found.push({ nodeId, position: Math.min(...positions) });
  }
  return found.sort((a, b) => a.position - b.position).map(({ nodeId }) => nodeId);
}

function matchRule(rule: EvidenceRule, event: SessionEvent): number | undefined {
  if (rule.tool && !rule.tool.test(event.tool)) return undefined;
  if (rule.path && !event.paths.some((path) => rule.path?.test(path))) return undefined;
  if (rule.text && !rule.text.test(event.text ?? '')) return undefined;
  if (rule.result && event.ok !== (rule.result === 'ok')) return undefined;
  if (!rule.command) return 0;
  const position = (event.command ?? '').search(rule.command);
  return position < 0 ? undefined : position;
}
