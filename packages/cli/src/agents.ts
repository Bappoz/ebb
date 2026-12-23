import { executableProcess, parseBpmn } from '@bpmn-flow/core';
import {
  AGENT_JOB,
  checkAgents,
  conform,
  readProcess,
  readSession,
  runAgent,
  runsRecorded,
  worstCaseCost,
  type AgentRunner,
  type AgentSpec,
  type ConformOptions,
} from '@ebb/agents';
import type { EbbRuntime } from '@ebb/runtime';
import type { JobRecord, Store } from '@ebb/store';
import { DEFAULT_TIMEOUT_SECONDS } from './agent-runners.js';
import { agentIssueLines, type CommandResult } from './commands.js';
import { withInstance } from './instances.js';
import { CHECK, CROSS, table } from './output.js';
import { runWorker, type Outcome } from './worker.js';

function dollars(value: number): string {
  return `US$ ${value.toFixed(value < 0.1 ? 4 : 2)}`;
}

/** `ebb agents check <arquivo.bpmn>` — os agentes do diagrama e o que ele promete. */
export async function checkDiagram(xml: string): Promise<CommandResult> {
  const process = executableProcess(await parseBpmn(xml));
  const { agents } = readProcess(process);
  if (agents.size === 0) return { output: 'Nenhum agente neste diagrama.', exitCode: 0 };

  const rows = [...agents.values()].map((agent) => [
    agent.name,
    agent.family ?? '',
    agent.model ?? 'padrão da ferramenta',
    agent.tools.join(' ') || 'só leitura',
    agent.effect === 'external' ? 'externo' : '',
    agent.maxRuns === undefined ? '' : String(agent.maxRuns),
    agent.budget === undefined ? 'sem teto' : dollars(agent.budget),
  ]);
  const issues = checkAgents(process);
  const errors = issues.filter((issue) => issue.severity === 'error');
  const worst = worstCaseCost(process);
  return {
    output: [
      table(['AGENTE', 'FAMÍLIA', 'MODELO', 'FERRAMENTAS', 'EFEITO', 'VOLTAS', 'TETO'], rows),
      '',
      ...(issues.length === 0 ? [`${CHECK} nenhum problema`] : agentIssueLines(issues)),
      ...(worst === undefined ? [] : [`Pior caso por instância: ${dollars(worst)}`]),
    ].join('\n'),
    exitCode: errors.length > 0 ? 1 : 0,
  };
}

export interface RunAgentsOptions {
  /** Quem executa cada agente. `run` é o número da volta, a partir de 1. */
  runner: (spec: AgentSpec, run: number) => AgentRunner;
  once?: boolean;
  interval?: number;
  log?: (line: string) => void;
}

/**
 * `ebb agents run` — o worker que executa os agentes dos diagramas.
 *
 * A trava dura mais que a execução mais longa permitida. Com o lease curto
 * dos outros workers, um segundo worker pegaria o mesmo job no meio e dois
 * agentes escreveriam nos mesmos arquivos.
 */
export async function runAgents(
  store: Store,
  runtime: EbbRuntime,
  options: RunAgentsOptions,
): Promise<CommandResult> {
  const execute = async (job: JobRecord): Promise<Outcome> => {
    const spec = await specOf(store, job);
    if (!spec) return { error: { message: `"${job.nodeId}" não tem ebb:agent no diagrama.` } };
    const seconds = Math.min(spec.timeout ?? DEFAULT_TIMEOUT_SECONDS, LEASE_SECONDS - 60);
    options.log?.(`… ${job.tokenId} — ${spec.name}`);
    const { previous, allowed } = await countRuns(store, job);
    return runAgent(
      { ...spec, timeout: seconds },
      job.variables,
      options.runner(spec, previous + 1),
      { previous, allowed },
    );
  };
  return runWorker(runtime, {
    type: AGENT_JOB,
    command: execute,
    lease: LEASE_SECONDS * 1_000,
    ...(options.once === undefined ? {} : { once: options.once }),
    ...(options.interval === undefined ? {} : { interval: options.interval }),
    ...(options.log === undefined ? {} : { log: options.log }),
  });
}

const LEASE_SECONDS = 2 * 60 * 60;

/**
 * Quantas voltas a atividade já deu, contando as que falharam, e quantas a
 * mais uma pessoa autorizou com `ebb retry`.
 *
 * Cópias da atividade que outro worker executa agora contam como dadas. A
 * trava vem antes desta contagem, então de duas simultâneas ao menos uma vê a
 * outra: no pior caso as duas param no limite, nunca passam dele.
 */
async function countRuns(
  store: Store,
  job: JobRecord,
): Promise<{ previous: number; allowed: number }> {
  const running = (await store.listJobs({ type: job.type, instanceId: job.instanceId })).filter(
    (other) =>
      other.nodeId === job.nodeId &&
      other.tokenId !== job.tokenId &&
      other.state === 'locked' &&
      (other.lockedUntil ?? 0) > Date.now(),
  );
  const journal = await store.journal(job.instanceId);
  const recorded = journal
    .flatMap(({ payload }) => runsRecorded(payload))
    .filter(({ nodeId }) => nodeId === job.nodeId);
  const allowed = journal.filter(
    ({ type, payload }) => type === 'retryTask' && payload.tokenId === job.tokenId,
  );
  return { previous: recorded.length + running.length, allowed: allowed.length };
}

/** O agente como estava na versão com que a instância nasceu. */
async function specOf(store: Store, job: JobRecord): Promise<AgentSpec | undefined> {
  const instance = await store.readInstance(job.instanceId);
  const deployment = instance && (await store.read(instance.processKey, instance.version));
  if (!deployment) return undefined;
  const process = executableProcess(await parseBpmn(deployment.xml));
  return readProcess(process).agents.get(job.nodeId);
}

/** `ebb agents runs <id>` — o que cada agente fez na instância, lido do journal. */
export async function listRuns(store: Store, prefix: string): Promise<CommandResult> {
  return withInstance(store, prefix, async (instance) => {
    const rows: string[][] = [];
    let cost = 0;
    let silent = 0;
    for (const entry of await store.journal(instance.id)) {
      for (const { nodeId, run } of runsRecorded(entry.payload)) {
        if (run.cost === undefined) silent += 1;
        cost += run.cost ?? 0;
        rows.push([
          String(entry.seq),
          nodeId,
          run.failed ? `${run.run} (falhou)` : String(run.run),
          run.model ?? run.family,
          `${(run.ms / 1_000).toFixed(1)} s`,
          run.inputTokens === undefined ? '' : String(run.inputTokens),
          run.outputTokens === undefined ? '' : String(run.outputTokens),
          run.cost === undefined ? 'não informado' : dollars(run.cost),
        ]);
      }
    }
    if (rows.length === 0) return { output: 'Nenhum agente rodou nesta instância.', exitCode: 0 };
    const total = `Total: ${dollars(cost)}${silent > 0 ? `, fora ${silent} execução(ões) sem preço informado` : ''}`;
    return {
      output: [
        table(['PASSO', 'AGENTE', 'VOLTA', 'MODELO', 'TEMPO', 'ENTRADA', 'SAÍDA', 'CUSTO'], rows),
        '',
        total,
      ].join('\n'),
      exitCode: 0,
    };
  });
}

/** `ebb agents compare <arquivo.bpmn> <sessão.jsonl>` — a sessão seguiu o diagrama? */
export async function compareSession(
  xml: string,
  jsonl: string,
  options: ConformOptions = {},
): Promise<CommandResult> {
  const process = executableProcess(await parseBpmn(xml));
  const session = readSession(jsonl);
  const result = conform(process, session.events, options);
  const names = new Map(process.flowNodes.map((node) => [node.id, node.name ?? node.id]));
  const name = (id: string): string => names.get(id) ?? id;

  const lines = [
    `${session.events.length} ações na sessão (${session.source}), ${session.events.length - result.unmatched} no diagrama, ${result.cases} passagem(ns)`,
  ];
  if (session.skipped > 0) lines.push(`${session.skipped} linha(s) ilegível(is) ficaram de fora.`);
  lines.push('');
  for (const { nodeId, events, expected } of result.deviations) {
    const [first] = events;
    const when = first?.at ? ` às ${first.at.slice(11, 16)} (UTC)` : '';
    const again = events.length > 1 ? ` e mais ${events.length - 1} vez(es)` : '';
    lines.push(
      `${CROSS} "${name(nodeId)}" fora de hora na ação ${(first?.index ?? 0) + 1}${when}${again}`,
      expected.length > 0
        ? `    o diagrama esperava: ${expected.map(name).join(' ou ')}`
        : '    o diagrama já tinha terminado',
    );
  }
  if (result.deviations.length === 0) lines.push(`${CHECK} a sessão seguiu o diagrama`);
  if (!result.complete) {
    lines.push(`Parou antes do fim. Faltava: ${result.pending.map(name).join(' ou ')}`);
  }
  return { output: lines.join('\n'), exitCode: result.deviations.length > 0 ? 1 : 0 };
}
