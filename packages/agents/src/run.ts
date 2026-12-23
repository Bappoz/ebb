import { readOutput, outputSchema } from './output.js';
import { renderPrompt } from './prompt.js';
import { AGENT_VARIABLE, type AgentSpec } from './spec.js';

/** O pedido que chega a um executor, já sem nada do BPMN. */
export interface AgentRequest {
  prompt: string;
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
}

export type AgentOutcome =
  | { output: Record<string, unknown>; run: AgentRun }
  /** `details` só existe quando o modelo foi chamado, e tem de ir para o journal. */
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

/** As execuções que um comando do journal registrou, tenham dado certo ou não. */
export function runsRecorded(command: { output?: unknown; error?: unknown }): {
  nodeId: string;
  run: AgentRun;
}[] {
  const { output, error } = command;
  const details =
    typeof error === 'object' && error !== null && 'details' in error ? error.details : undefined;
  return [...runsIn(output), ...runsIn(details)];
}

export function familyOf(spec: AgentSpec): string {
  return spec.family ?? 'anthropic';
}

export interface RunOptions {
  /**
   * Quantas vezes a atividade já rodou nesta instância, contando as que
   * falharam. Vem do journal: uma variável pode ser apagada, ou lida antes de
   * outra cópia da atividade terminar.
   */
  previous?: number;
  /** Voltas além do limite que uma pessoa autorizou. */
  allowed?: number;
  now?: () => number;
}

/**
 * Executa uma atividade de agente e devolve o que o worker deve gravar.
 *
 * Tudo o que decide o resto do processo volta em `output`, e portanto no
 * journal: rebobinar ou bifurcar a instância lê a resposta gravada e não chama
 * modelo nenhum. Sem `maxRuns` o limite é uma volta, que é o que
 * `worstCaseCost` promete.
 */
export async function runAgent(
  spec: AgentSpec,
  variables: Record<string, unknown>,
  runner: AgentRunner,
  { previous = 0, allowed = 0, now = Date.now }: RunOptions = {},
): Promise<AgentOutcome> {
  const run = previous + 1;
  if (run > (spec.maxRuns ?? 1) + allowed) {
    return {
      error: {
        message: `"${spec.name}" já rodou ${previous} vez(es), o limite do diagrama. Alguém precisa decidir: ebb retry autoriza mais uma.`,
      },
    };
  }

  let prompt: string;
  try {
    prompt = renderPrompt(spec.prompt, variables);
  } catch (error) {
    return { error: { message: messageOf(error) } };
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
    const message = messageOf(error);
    if (error instanceof AgentFailure) {
      if (!error.started) return { error: { message } };
      usage = error.usage;
    }
    const failed: AgentRun = { ...record(usage), failed: true };
    return { error: { message, details: { [agentVariable(spec.nodeId)]: failed } } };
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
