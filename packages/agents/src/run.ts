import { readOutput, outputSchema } from './output.js';
import { renderPrompt } from './prompt.js';
import { AGENT_VARIABLE, type AgentSpec } from './spec.js';

/** O pedido que chega a um executor, já sem nada do BPMN. */
export interface AgentRequest {
  prompt: string;
  /** Qual volta desta atividade é esta, a partir de 1. */
  run?: number;
  /** `undefined` quando o diagrama não declara saída. */
  schema?: Record<string, unknown>;
  tools: string[];
  model?: string;
  budget?: number;
  timeout?: number;
}

export interface AgentUsage {
  model?: string;
  /** Id da sessão na ferramenta, para abrir a conversa depois. */
  session?: string;
  inputTokens?: number;
  outputTokens?: number;
  /** Só quando a própria ferramenta informa: preço não se adivinha. */
  cost?: number;
}

export interface AgentReply extends AgentUsage {
  /** A resposta estruturada, ou o texto quando não há esquema. */
  value: unknown;
}

/** Quem executa. Um erro qualquer conta como execução: o modelo pode ter sido chamado. */
export type AgentRunner = (request: AgentRequest) => Promise<AgentReply>;

/** Falha que sabe dizer o que gastou, ou que o modelo nem chegou a ser chamado. */
export class AgentFailure extends Error {
  constructor(
    message: string,
    readonly usage: AgentUsage = {},
    readonly started = true,
  ) {
    super(message);
    this.name = 'AgentFailure';
  }
}

/** O registro de uma execução. Vai para o journal junto com a saída, ou com a falha. */
export interface AgentRun extends AgentUsage {
  run: number;
  family: string;
  ms: number;
  /** Gastou e não serviu: caiu, passou do tempo ou respondeu fora do combinado. */
  failed?: true;
  /** Falhou antes de chamar o modelo: não gastou e não conta como volta. */
  notStarted?: true;
}

export type AgentOutcome =
  | { output: Record<string, unknown>; run: AgentRun }
  /** `details` leva o registro da tentativa, e tem de ir para o journal. */
  | { error: { message: string; details?: Record<string, unknown> } };

/**
 * Variável em que o registro de uma atividade fica guardado. Uma por
 * atividade: agentes em paralelo gravariam por cima um do outro numa só.
 */
export function agentVariable(nodeId: string): string {
  return `${AGENT_VARIABLE}${nodeId}`;
}

function isRun(value: unknown): value is AgentRun {
  return (
    typeof value === 'object' &&
    value !== null &&
    'run' in value &&
    typeof value.run === 'number' &&
    'family' in value &&
    typeof value.family === 'string'
  );
}

/** Os registros de execução entre variáveis de processo ou na saída de um comando. */
export function runsIn(variables: unknown): { nodeId: string; run: AgentRun }[] {
  if (typeof variables !== 'object' || variables === null) return [];
  return Object.entries(variables).flatMap(([name, value]) =>
    name.startsWith(AGENT_VARIABLE) && isRun(value)
      ? [{ nodeId: name.slice(AGENT_VARIABLE.length), run: value }]
      : [],
  );
}

interface Recorded {
  nodeId: string;
  run: AgentRun;
}

function recorded({ output, error }: { output?: unknown; error?: unknown }): Recorded[] {
  const details =
    typeof error === 'object' && error !== null && 'details' in error ? error.details : undefined;
  return [...runsIn(output), ...runsIn(details)];
}

/** As execuções que um comando do journal registrou, tenham dado certo ou não. */
export function runsRecorded(command: { output?: unknown; error?: unknown }): Recorded[] {
  return recorded(command).filter(({ run }) => !run.notStarted);
}

/** Uma entrada do journal, só com o que a contagem lê. */
interface Entry {
  type: string;
  payload: Record<string, unknown>;
}

/**
 * Quantas voltas uma atividade já deu e quantas a mais uma pessoa autorizou
 * com `ebb retry`.
 *
 * Conta os começos, não os fins: uma execução cortada por um prazo, ou pela
 * queda da máquina, não tem fim e gastou do mesmo jeito.
 */
export function countRuns(
  entries: Entry[],
  nodeId: string,
  tokenId: string,
): { runs: number; allowed: number } {
  const started = entries.filter(
    ({ type, payload }) => type === 'startJob' && payload.nodeId === nodeId,
  );
  const tokens = new Set([tokenId, ...started.map(({ payload }) => payload.tokenId)]);
  // Só uma falha de job devolve a volta: variável chamada agent_X qualquer um grava.
  const unspent = entries
    .filter(({ type }) => type === 'failJob')
    .flatMap(({ payload }) => recorded(payload))
    .filter((each) => each.nodeId === nodeId && each.run.notStarted);
  const allowed = entries.filter(
    ({ type, payload }) => type === 'retryTask' && tokens.has(payload.tokenId),
  );
  return { runs: started.length - unspent.length, allowed: allowed.length };
}

export function familyOf(spec: AgentSpec): string {
  return spec.family ?? 'anthropic';
}

export interface RunOptions {
  /**
   * Chamado logo antes do modelo: registra o começo e devolve o número da
   * volta, ou `undefined` quando o limite acabou.
   */
  begin?: () => Promise<number | undefined>;
  now?: () => number;
}

/** Sem `maxRuns`, uma volta: é o que `worstCaseCost` promete. */
export function runLimit(spec: AgentSpec): number {
  return spec.maxRuns ?? 1;
}

/**
 * Executa uma atividade de agente e devolve o que o worker deve gravar.
 *
 * Tudo o que decide o resto do processo volta em `output`, e portanto no
 * journal: rebobinar ou bifurcar a instância lê a resposta gravada e não chama
 * modelo nenhum.
 */
export async function runAgent(
  spec: AgentSpec,
  variables: Record<string, unknown>,
  runner: AgentRunner,
  { begin = () => Promise.resolve(1), now = Date.now }: RunOptions = {},
): Promise<AgentOutcome> {
  let prompt: string;
  try {
    prompt = renderPrompt(spec.prompt, variables);
  } catch (error) {
    return { error: { message: messageOf(error) } };
  }
  const run = await begin();
  if (run === undefined) {
    return {
      error: {
        message: `"${spec.name}" chegou ao limite de voltas do diagrama (${runLimit(spec)}). Alguém precisa decidir: ebb retry autoriza mais uma.`,
      },
    };
  }

  const startedAt = now();
  const record = (usage: AgentUsage): AgentRun => ({
    run,
    family: familyOf(spec),
    ms: now() - startedAt,
    ...usage,
  });
  let usage: AgentUsage = {};
  try {
    const { value, ...used } = await runner({
      prompt,
      run,
      tools: spec.tools,
      ...(spec.outputs.length > 0 ? { schema: outputSchema(spec.outputs) } : {}),
      ...(spec.model ? { model: spec.model } : {}),
      ...(spec.budget === undefined ? {} : { budget: spec.budget }),
      ...(spec.timeout === undefined ? {} : { timeout: spec.timeout }),
    });
    usage = used;
    const output = readOutput(spec.outputs, value);
    const done = record(usage);
    return { output: { ...output, [agentVariable(spec.nodeId)]: done }, run: done };
  } catch (error) {
    const known = error instanceof AgentFailure;
    const failed: AgentRun = {
      ...record(known ? error.usage : usage),
      failed: true,
      ...(known && !error.started ? { notStarted: true } : {}),
    };
    return {
      error: { message: messageOf(error), details: { [agentVariable(spec.nodeId)]: failed } },
    };
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
