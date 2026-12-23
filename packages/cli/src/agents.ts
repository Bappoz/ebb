import { executableProcess, parseBpmn } from '@bpmn-flow/core';
import {
  AGENT_JOB,
  checkAgents,
  conform,
  countRuns,
  readProcess,
  readSession,
  runAgent,
  runLimit,
  runsRecorded,
  worstCaseCost,
  type AgentRunner,
  type AgentSpec,
  type ConformOptions,
} from '@ebb/agents';
import type { EbbRuntime } from '@ebb/runtime';
import { ConflictError, type JobRecord, type Store } from '@ebb/store';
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
  /** Quem executa cada agente. */
  runner: (spec: AgentSpec) => AgentRunner;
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
    return runAgent({ ...spec, timeout: seconds }, job.variables, options.runner(spec), {
      begin: () => begin(store, runtime, spec, job),
    });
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
 * Registra o começo da volta e devolve o seu número, ou `undefined` no limite.
 *
 * Contar e registrar são um passo só: se outro worker gravou entre a leitura e
 * a escrita, a escrita é recusada e a conta recomeça.
 */
async function begin(
  store: Store,
  runtime: EbbRuntime,
  spec: AgentSpec,
  job: JobRecord,
): Promise<number | undefined> {
  for (;;) {
    const journal = await store.journal(job.instanceId);
    // Quem ficou parado além da trava perdeu o job: outro worker pode estar com ele.
    const [held] = (await store.listJobs({ instanceId: job.instanceId })).filter(
      ({ tokenId }) => tokenId === job.tokenId,
    );
    if (held?.worker !== job.worker || (held?.lockedUntil ?? 0) <= Date.now()) {
      throw new Error('a trava venceu antes de começar; outro worker assume.');
    }
    const { runs, allowed } = countRuns(journal, job.nodeId, job.tokenId);
    if (runs >= runLimit(spec) + allowed) return undefined;
    try {
      await runtime.startJob(job.instanceId, job.tokenId, job.nodeId, journal.length);
      return runs + 1;
    } catch (error) {
      if (!(error instanceof ConflictError)) throw error;
    }
  }
}

/** O agente como estava na versão com que a instância nasceu. */
async function specOf(store: Store, job: JobRecord): Promise<AgentSpec | undefined> {
  const instance = await store.readInstance(job.instanceId);
  const deployment = instance && (await store.read(instance.processKey, instance.version));
  if (!deployment) return undefined;
  const process = executableProcess(await parseBpmn(deployment.xml));
  return readProcess(process).agents.get(job.nodeId);
}

const ENDLESS = 'sem fim';

/** Começou e não terminou: ainda roda, ou foi cortado. Gastou, só não se sabe quanto. */
function endless({ seq, nodeId }: { seq: number; nodeId: string }): string[] {
  return [String(seq), nodeId, ENDLESS, '', '', '', '', 'não informado'];
}

/** `ebb agents runs <id>` — o que cada agente fez na instância, lido do journal. */
export async function listRuns(store: Store, prefix: string): Promise<CommandResult> {
  return withInstance(store, prefix, async (instance) => {
    const rows: string[][] = [];
    let cost = 0;
    let silent = 0;
    const open = new Map<unknown, { seq: number; nodeId: string }>();
    for (const { seq, type, payload } of await store.journal(instance.id)) {
      if (type === 'startJob') {
        const again = open.get(payload.tokenId);
        if (again) rows.push(endless(again));
        open.set(payload.tokenId, { seq, nodeId: String(payload.nodeId) });
        continue;
      }
      if (type !== 'completeJob' && type !== 'failJob') continue;
      open.delete(payload.tokenId);
      for (const { nodeId, run } of runsRecorded(payload)) {
        if (run.cost === undefined) silent += 1;
        cost += run.cost ?? 0;
        rows.push([
          String(seq),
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
    rows.push(...[...open.values()].map(endless));
    silent += rows.filter((row) => row[2] === ENDLESS).length;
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
