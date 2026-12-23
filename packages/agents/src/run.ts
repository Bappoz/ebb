import { readOutput, outputSchema } from './output.js';
import { renderPrompt } from './prompt.js';
import type { AgentSpec } from './spec.js';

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

export interface AgentReply {
  /** A resposta estruturada, ou o texto quando não há esquema. */
  value: unknown;
  model?: string;
  /** Id da sessão na ferramenta, para abrir a conversa depois. */
  session?: string;
  inputTokens?: number;
  outputTokens?: number;
  /** Só quando a própria ferramenta informa: preço não se adivinha. */
  cost?: number;
}

export type AgentRunner = (request: AgentRequest) => Promise<AgentReply>;

/** O registro de uma execução. Vai para o journal junto com a saída. */
export interface AgentRun {
  run: number;
  family: string;
  ms: number;
  model?: string;
  session?: string;
  inputTokens?: number;
  outputTokens?: number;
  cost?: number;
  /** Soma das execuções desta atividade, quando todas informaram o custo. */
  totalCost?: number;
}

export type AgentOutcome =
  { output: Record<string, unknown>; run: AgentRun } | { error: { message: string } };

/**
 * Variável em que o registro de uma atividade fica guardado. Uma por
 * atividade: agentes em paralelo gravariam por cima um do outro numa só.
 */
export function agentVariable(nodeId: string): string {
  return `agent_${nodeId}`;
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
  const prefix = agentVariable('');
  return Object.entries(variables).flatMap(([name, value]) =>
    name.startsWith(prefix) && isRun(value)
      ? [{ nodeId: name.slice(prefix.length), run: value }]
      : [],
  );
}

export function familyOf(spec: AgentSpec): string {
  return spec.family ?? 'anthropic';
}

function previousRun(
  variables: Record<string, unknown>,
  nodeId: string,
): { run: number; totalCost?: number } {
  const value = variables[agentVariable(nodeId)];
  return isRun(value) ? value : { run: 0, totalCost: 0 };
}

/**
 * Executa uma atividade de agente e devolve o que o worker deve gravar.
 *
 * Tudo o que decide o resto do processo volta em `output`, e portanto no
 * journal: rebobinar ou bifurcar a instância lê a resposta gravada e não chama
 * modelo nenhum. O limite de voltas conta pelo mesmo registro, então vale
 * também numa bifurcação.
 */
export async function runAgent(
  spec: AgentSpec,
  variables: Record<string, unknown>,
  runner: AgentRunner,
  now: () => number = Date.now,
): Promise<AgentOutcome> {
  const previous = previousRun(variables, spec.nodeId);
  const run = previous.run + 1;
  if (spec.maxRuns !== undefined && run > spec.maxRuns) {
    return {
      error: {
        message: `"${spec.name}" já rodou ${spec.maxRuns} vez(es), o limite do diagrama. Alguém precisa decidir.`,
      },
    };
  }

  const startedAt = now();
  try {
    const reply = await runner({
      prompt: renderPrompt(spec.prompt, variables),
      tools: spec.tools,
      ...(spec.outputs.length > 0 ? { schema: outputSchema(spec.outputs) } : {}),
      ...(spec.model ? { model: spec.model } : {}),
      ...(spec.budget === undefined ? {} : { budget: spec.budget }),
      ...(spec.timeout === undefined ? {} : { timeout: spec.timeout }),
    });
    const { value, ...usage } = reply;
    const record: AgentRun = {
      run,
      family: familyOf(spec),
      ms: now() - startedAt,
      ...usage,
      ...(usage.cost === undefined || previous.totalCost === undefined
        ? {}
        : { totalCost: previous.totalCost + usage.cost }),
    };
    return {
      output: { ...readOutput(spec.outputs, value), [agentVariable(spec.nodeId)]: record },
      run: record,
    };
  } catch (error) {
    return { error: { message: error instanceof Error ? error.message : String(error) } };
  }
}
