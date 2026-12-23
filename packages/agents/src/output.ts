import type { AgentOutput } from './spec.js';

/** JSON Schema do que o agente tem de devolver. */
export function outputSchema(outputs: AgentOutput[]): Record<string, unknown> {
  return {
    type: 'object',
    properties: Object.fromEntries(
      outputs.map((output) => [
        output.name,
        {
          type: output.type,
          ...(output.description ? { description: output.description } : {}),
        },
      ]),
    ),
    required: outputs.map((output) => output.name),
    additionalProperties: false,
  };
}

/**
 * Confere a resposta contra o que o diagrama declarou.
 *
 * O esquema já vai para o modelo, mas quem decide o caminho do processo é um
 * gateway que lê estas variáveis: `"false"` como texto seria verdadeiro.
 */
export function readOutput(outputs: AgentOutput[], reply: unknown): Record<string, unknown> {
  if (outputs.length === 0) return {};
  if (typeof reply !== 'object' || reply === null || Array.isArray(reply)) {
    throw new Error('O agente não devolveu um objeto com as saídas declaradas.');
  }
  const values = reply as Record<string, unknown>;
  const result: Record<string, unknown> = {};
  for (const { name, type } of outputs) {
    const value = Object.hasOwn(values, name) ? values[name] : undefined;
    if (typeof value !== type || (type === 'number' && !Number.isFinite(value))) {
      throw new Error(
        `O agente devolveu "${name}" como ${value === undefined ? 'nada' : typeof value}, e o diagrama declara ${type}.`,
      );
    }
    result[name] = value;
  }
  return result;
}
