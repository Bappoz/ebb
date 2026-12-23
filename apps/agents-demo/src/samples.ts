/**
 * Sessões inventadas, no formato que o Claude Code grava, para a página
 * mostrar algo antes de alguém abrir a sua. Passam pelo mesmo leitor.
 */
type Action =
  { user: string } | { edit: string } | { read: string } | { run: string; fails?: boolean };

function record(actions: Action[]): string {
  const start = Date.UTC(2026, 11, 22, 13, 0, 0);
  const lines: unknown[] = [];
  actions.forEach((action, index) => {
    const timestamp = new Date(start + index * 47_000).toISOString();
    if ('user' in action) {
      lines.push({ type: 'user', timestamp, message: { content: action.user } });
      return;
    }
    const id = `call_${index}`;
    const [name, input] =
      'edit' in action
        ? ['Edit', { file_path: action.edit }]
        : 'read' in action
          ? ['Read', { file_path: action.read }]
          : ['Bash', { command: action.run }];
    lines.push({
      type: 'assistant',
      timestamp,
      message: { content: [{ type: 'tool_use', id, name, input }] },
    });
    lines.push({
      type: 'user',
      timestamp,
      message: {
        content: [
          {
            type: 'tool_result',
            tool_use_id: id,
            is_error: 'run' in action && action.fails === true,
          },
        ],
      },
    });
  });
  return lines.map((line) => JSON.stringify(line)).join('\n');
}

const BEGINNING: Action[] = [
  { user: 'O cadastro aceita e-mail inválido. Corrige?' },
  { run: 'git status --short' },
  { read: 'src/conta.ts' },
  { run: 'grep -rn "email" src' },
  { read: 'test/conta.test.ts' },
  { edit: 'src/conta.ts' },
  { edit: 'test/conta.test.ts' },
  { run: 'npm test', fails: true },
  { read: 'src/conta.ts' },
  { edit: 'src/conta.ts' },
];

/** Segue o desenho, com um teste vermelho e uma revisão que devolve. */
export const CAREFUL = record([
  ...BEGINNING,
  { run: 'npm test' },
  { run: 'git diff' },
  { run: 'codex exec "revise as mudanças sem commit"' },
  { read: 'src/conta.ts' },
  { edit: 'src/conta.ts' },
  { edit: 'test/conta.test.ts' },
  { run: 'npm test' },
  { run: 'codex exec "revise de novo"' },
  { run: 'git diff --stat' },
  { user: 'Pode publicar.' },
  { run: 'git add -A && git commit -m "fix: valida e-mail"' },
  { run: 'git push' },
]);

/** Publica sem revisão, e mexe no código depois do "ok". */
export const HURRIED = record([
  ...BEGINNING,
  { run: 'npm test' },
  { run: 'git add -A && git commit -m "fix: valida e-mail"' },
  { run: 'git push' },
  { user: 'Espera, ninguém revisou isso.' },
  { run: 'codex exec "revise o último commit"' },
  { read: 'src/conta.ts' },
  { user: 'Ok, segue.' },
  { edit: 'src/conta.ts' },
  { run: 'git commit -am "fix: espaço no fim"' },
  { run: 'git push' },
]);
