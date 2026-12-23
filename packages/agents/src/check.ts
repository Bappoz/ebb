import type { FlowNode, ProcessModel } from '@bpmn-flow/core';
import { maySkip, Routes } from './routes.js';
import { AGENT_JOB, readProcess, type AgentSpec } from './spec.js';

export type AgentRule =
  'spec' | 'job' | 'independent-review' | 'human-gate' | 'bounded-loop' | 'budget';

export interface AgentIssue {
  severity: 'error' | 'warning';
  rule: AgentRule;
  nodeId: string;
  message: string;
  /** O caminho no diagrama que prova o problema, quando há um. */
  path?: string[];
}

/**
 * Confere o que um diagrama com agentes promete.
 *
 * As regras valem para o desenho, antes de gastar um token: revisão por outra
 * família de modelo, pessoa antes de qualquer efeito externo, laço com limite.
 * Diagrama sem agente não tem o que conferir.
 */
export function checkAgents(process: ProcessModel): AgentIssue[] {
  const { agents, problems } = readProcess(process);
  const routes = new Routes(process);
  const repeats = repeatedNodes(process);
  const label = (id: string): string => routes.nodes.get(id)?.name ?? id;
  const issues: AgentIssue[] = problems.map(({ nodeId, message }) => ({
    severity: 'error',
    rule: 'spec',
    nodeId,
    message: `"${label(nodeId)}" ${message}`,
  }));

  for (const agent of agents.values()) {
    const error = (rule: AgentRule, message: string, path?: string[]): void => {
      issues.push({
        severity: 'error',
        rule,
        nodeId: agent.nodeId,
        message: `"${agent.name}" ${message}`,
        ...(path ? { path } : {}),
      });
    };

    if (routes.nodes.get(agent.nodeId)?.job?.type !== AGENT_JOB) {
      error('job', `precisa de <zeebe:taskDefinition type="${AGENT_JOB}" /> para um worker pegar.`);
    }
    checkReviews(agent, agents, routes, label, error);
    checkHumanGate(agent, agents, routes, label, error);

    const loop = routes.path([agent.nodeId], agent.nodeId);
    if (loop && agent.maxRuns === undefined) {
      error(
        'bounded-loop',
        `está num laço sem limite (${loop.map(label).join(' → ')}). Declare maxRuns.`,
        loop,
      );
    }
    const repeated = repeats.get(agent.nodeId);
    if (!loop && repeated && agent.maxRuns === undefined) {
      error(
        'bounded-loop',
        `se repete (${label(repeated)} está marcada para rodar várias vezes) sem limite. Declare maxRuns.`,
        [repeated],
      );
    }
    if (agent.budget === undefined) {
      issues.push({
        severity: 'warning',
        rule: 'budget',
        nodeId: agent.nodeId,
        message: `"${agent.name}" não tem teto de gasto. Declare budget, em dólares.`,
      });
    }
  }
  return issues;
}

type ReportError = (rule: AgentRule, message: string, path?: string[]) => void;

function checkReviews(
  reviewer: AgentSpec,
  agents: Map<string, AgentSpec>,
  routes: Routes,
  label: (id: string) => string,
  error: ReportError,
): void {
  for (const id of reviewer.reviews) {
    const author = agents.get(id);
    if (!author) {
      error('independent-review', `revisa "${id}", que não é uma atividade de agente.`);
      continue;
    }
    if (!routes.path([id], reviewer.nodeId)) {
      error('independent-review', `revisa "${label(id)}", mas nunca roda depois dela.`);
    }
    if (!author.family || !reviewer.family) {
      error(
        'independent-review',
        `e "${author.name}" precisam declarar family para a revisão ser independente.`,
      );
    } else if (author.family === reviewer.family) {
      error(
        'independent-review',
        `revisa "${author.name}" com a mesma família de modelo (${author.family}): os dois erram do mesmo jeito.`,
      );
    }
  }
}

/** Cada nó que se repete por marcação, sua ou de um subprocesso em volta, e quem traz a marcação. */
function repeatedNodes(
  process: ProcessModel,
  around?: string,
  found = new Map<string, string>(),
): Map<string, string> {
  for (const node of process.flowNodes) {
    const origin = node.loop ? node.id : around;
    if (origin) found.set(node.id, origin);
    if (node.process) repeatedNodes(node.process, origin, found);
  }
  return found;
}

/**
 * Só tarefa de usuário espera alguém: o motor atravessa `manualTask` sozinho.
 * Uma que pode se repetir zero vezes também não garante que alguém foi ouvido.
 */
function isHuman(node: FlowNode): boolean {
  return node.kind === 'userTask' && !maySkip(node.loop);
}

/**
 * Nada que um agente produziu pode sair sem uma pessoa no caminho.
 *
 * Não basta haver uma aprovação em algum lugar: se depois dela outro agente
 * ainda mexe no trabalho, o que sai não é o que a pessoa viu. Por isso a
 * procura começa em cada agente, e não só no início do processo. Quem já é
 * externo não conta como origem: ele próprio passou pela aprovação.
 */
function checkHumanGate(
  agent: AgentSpec,
  agents: Map<string, AgentSpec>,
  routes: Routes,
  label: (id: string) => string,
  error: ReportError,
): void {
  if (agent.effect !== 'external') return;
  const origins = [...agents.values()].filter((other) => other.effect === 'none');
  for (const from of [routes.starts, ...origins.map((other) => [other.nodeId])]) {
    const path = routes.path(from, agent.nodeId, isHuman);
    if (!path) continue;
    error(
      'human-gate',
      `tem efeito externo e dá para chegar nele sem passar por uma pessoa: ${path.map(label).join(' → ')}.`,
      path,
    );
    return;
  }
}

/**
 * O máximo que uma instância pode gastar sem ninguém autorizar mais, em
 * dólares. Sem `maxRuns`, quem executa para na primeira volta. `undefined`
 * quando algum agente não tem teto: a soma do resto seria um número enganoso.
 */
export function worstCaseCost(process: ProcessModel): number | undefined {
  let total = 0;
  for (const agent of readProcess(process).agents.values()) {
    if (agent.budget === undefined) return undefined;
    total += agent.budget * (agent.maxRuns ?? 1);
  }
  return total;
}
