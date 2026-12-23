import type { ExecutionSnapshot } from '@bpmn-flow/core';
import { agentVariable, runsIn, runsRecorded } from '@ebb/agents';
import type { ReplayView } from '@ebb/runtime';
import type { InstanceRecord } from '@ebb/store';

/** Quanto de um id aparece na lista — o mesmo corte do CLI. */
const SHORT = 8;

export type Route =
  | { view: 'dashboard' }
  | { view: 'tasks'; instanceId?: string; tokenId?: string }
  | { view: 'incidents'; instanceId?: string; tokenId?: string }
  | { view: 'instance'; id: string; step?: number };

/** A rota que o hash descreve. Qualquer coisa que não seja `#/i/<id>` é a lista. */
export function parseRoute(hash: string): Route {
  const task = /^#\/(tasks|incidents)(?:\/([^/]+)\/([^?]+))?$/.exec(hash);
  if (task?.[1] === 'tasks' || task?.[1] === 'incidents') {
    if (!task[2] || !task[3]) return { view: task[1] };
    try {
      return {
        view: task[1],
        instanceId: decodeURIComponent(task[2]),
        tokenId: decodeURIComponent(task[3]),
      };
    } catch {
      return { view: task[1] };
    }
  }
  const match = /^#\/i\/([^?]+)(?:\?(.*))?$/.exec(hash);
  if (!match?.[1]) return { view: 'dashboard' };
  let id: string;
  try {
    id = decodeURIComponent(match[1]);
  } catch {
    // Escape malformado colado na barra: melhor a lista que uma exceção.
    return { view: 'dashboard' };
  }
  const raw = new URLSearchParams(match[2] ?? '').get('step');
  const step = raw === null ? Number.NaN : Number(raw);
  return Number.isNaN(step) ? { view: 'instance', id } : { view: 'instance', id, step };
}

export function routeTo(route: Route): string {
  if (route.view === 'dashboard') return '#/';
  if (route.view === 'tasks' || route.view === 'incidents') {
    if (!route.instanceId || !route.tokenId) return `#/${route.view}`;
    return `#/${route.view}/${encodeURIComponent(route.instanceId)}/${encodeURIComponent(route.tokenId)}`;
  }
  const step = route.step === undefined ? '' : `?step=${route.step}`;
  return `#/i/${encodeURIComponent(route.id)}${step}`;
}

/**
 * O passo a mostrar. Qualquer coisa fora de `[1, total]` vira o último: a URL
 * é do próprio console, e cair num estado válido serve mais que uma tela de erro.
 */
export function clampStep(step: number | undefined, total: number): number {
  return step !== undefined && Number.isInteger(step) && step >= 1 && step <= total ? step : total;
}

export interface ListRow {
  id: string;
  short: string;
  process: string;
  version: string;
  status: string;
  commands: string;
  origin: string;
}

export function listRows(instances: InstanceRecord[]): ListRow[] {
  return instances.map((instance) => ({
    id: instance.id,
    short: instance.id.slice(0, SHORT),
    process: instance.processKey,
    version: `v${instance.version}`,
    status: instance.status,
    commands: `${instance.seq}`,
    origin:
      instance.forkedFrom === undefined
        ? ''
        : `${instance.forkedFrom.slice(0, SHORT)}@${instance.forkedAt ?? '?'}`,
  }));
}

export interface GatewayView {
  nodeId: string;
  name: string;
  options: { flowId: string; targetId: string; label: string; taken: boolean }[];
  variables: [string, string][];
}

export interface TaskView {
  tokenId: string;
  nodeId: string;
  name: string;
  reason: string;
}

export interface Frame {
  step: number;
  total: number;
  title: string;
  /** O payload do comando, sem o tipo, indentado. */
  payload: string;
  status: string;
  snapshot: ExecutionSnapshot;
  /** Fluxos tomados do passo 1 até este, sem repetição, na ordem em que aconteceram. */
  flows: string[];
  variables: [string, string][];
  entered: string[];
  gateways: GatewayView[];
  tasks: TaskView[];
  /** As execuções de agentes de IA até este passo, da primeira à última. */
  agents: AgentRunView[];
  /** Quanto elas custaram, quando houve alguma. */
  agentCost?: string;
}

export interface AgentRunView {
  title: string;
  model: string;
  detail: string;
  /** Terminou exatamente neste passo. */
  current: boolean;
}

const COUNT = new Intl.NumberFormat('pt-BR');

function dollars(value: number): string {
  return `US$ ${value.toFixed(value < 0.1 ? 4 : 2).replace('.', ',')}`;
}

function agentRuns(
  view: ReplayView,
  step: number,
  names: Map<string, string>,
): Pick<Frame, 'agents' | 'agentCost'> {
  const agents: AgentRunView[] = [];
  let cost = 0;
  let silent = 0;
  for (const each of view.steps.slice(0, step)) {
    if (each.command.type !== 'completeJob' && each.command.type !== 'failJob') continue;
    for (const { nodeId, run } of runsRecorded(each.command)) {
      cost += run.cost ?? 0;
      if (run.cost === undefined) silent += 1;
      agents.push({
        title: `${names.get(nodeId) ?? nodeId}${run.run > 1 ? `, volta ${run.run}` : ''}${run.failed ? ' (falhou)' : ''}`,
        model: run.model ?? run.family,
        detail: [
          `${COUNT.format(Math.round(run.ms / 100) / 10)} s`,
          ...(run.inputTokens === undefined
            ? []
            : [`${COUNT.format(run.inputTokens + (run.outputTokens ?? 0))} tokens`]),
          run.cost === undefined ? 'custo não informado' : dollars(run.cost),
        ].join(' · '),
        current: each.seq === step,
      });
    }
  }
  if (agents.length === 0) return { agents };
  return { agents, agentCost: `${dollars(cost)}${silent > 0 ? `, fora ${silent} sem preço` : ''}` };
}

/** O registro dos agentes tem seção própria; entre as variáveis só atrapalharia a leitura. */
function rows(variables: Record<string, unknown>): [string, string][] {
  const hidden = new Set(runsIn(variables).map(({ nodeId }) => agentVariable(nodeId)));
  return Object.entries(variables)
    .filter(([key]) => !hidden.has(key))
    .map(([key, value]) => [key, JSON.stringify(value) ?? 'undefined']);
}

/**
 * Tudo que a tela precisa para o passo `step`. Os fluxos são recalculados de
 * 1 até `step` a cada chamada, porque a pintura é sempre do zero — é o que
 * faz voltar um passo desfazer o que ele pintou.
 */
export function frameAt(view: ReplayView, step: number): Frame {
  const current = view.steps[step - 1];
  if (!current) throw new RangeError(`Passo ${step} fora do replay [1, ${view.steps.length}].`);
  const { type, ...payload } = current.command;
  // O nome de quem já esperou por worker está nas tarefas dos passos anteriores.
  const names = new Map(
    view.steps.flatMap((each) => each.tasks.map((task) => [task.nodeId, task.name ?? task.nodeId])),
  );
  return {
    step,
    total: view.steps.length,
    title: `passo ${step} de ${view.steps.length} — ${type} em ${new Date(current.at).toISOString()}`,
    payload: JSON.stringify(payload, null, 2),
    status: current.snapshot.status,
    snapshot: current.snapshot,
    flows: [...new Set(view.steps.slice(0, step).flatMap((each) => each.flows))],
    variables: rows(current.snapshot.variables),
    ...agentRuns(view, step, names),
    entered: current.entered
      .filter((entry) => entry.event === 'enter')
      .map((entry) => entry.nodeId),
    gateways: current.decisions.map((decision) => ({
      nodeId: decision.nodeId,
      name: decision.name ?? decision.nodeId,
      options: decision.options.map((option) => ({
        flowId: option.flowId,
        targetId: option.targetId,
        label: option.condition ?? (option.isDefault ? 'default' : '—'),
        taken: decision.taken.includes(option.flowId),
      })),
      variables: rows(decision.variables),
    })),
    tasks: current.tasks.map((task) => ({
      tokenId: task.tokenId,
      nodeId: task.nodeId,
      name: task.name ?? '',
      reason: task.reason,
    })),
  };
}
