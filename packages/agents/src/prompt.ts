/** O prompt pede uma variável que a instância não tem. */
export class MissingVariableError extends Error {
  constructor(readonly variable: string) {
    super(`O prompt usa {{${variable}}}, que não existe nesta instância.`);
    this.name = 'MissingVariableError';
  }
}

function lookup(variables: Record<string, unknown>, path: string): unknown {
  let value: unknown = variables;
  for (const key of path.split('.')) {
    if (typeof value !== 'object' || value === null || !Object.hasOwn(value, key)) return undefined;
    value = (value as Record<string, unknown>)[key];
  }
  return value;
}

/**
 * Troca `{{variavel}}` e `{{objeto.campo}}` pelos valores da instância.
 *
 * `{{variavel?}}` vira texto vazio quando não existe, para o que só aparece da
 * segunda volta de um laço em diante. Sem o `?`, faltar é erro: um agente que
 * recebe "corrija: undefined" gasta dinheiro para inventar o problema.
 */
export function renderPrompt(template: string, variables: Record<string, unknown>): string {
  return template.replace(
    /\{\{\s*([\w.]+)(\?)?\s*\}\}/g,
    (_match, path: string, optional?: string) => {
      const value = lookup(variables, path);
      if (value === undefined || value === null) {
        if (optional) return '';
        throw new MissingVariableError(path);
      }
      return typeof value === 'string' ? value : JSON.stringify(value);
    },
  );
}
