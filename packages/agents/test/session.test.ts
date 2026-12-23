import { describe, expect, it } from 'vitest';
import { readSession } from '../src/index.js';

const jsonl = (...lines: unknown[]): string => lines.map((line) => JSON.stringify(line)).join('\n');

const call = (id: string, name: string, input: unknown): unknown => ({
  type: 'assistant',
  timestamp: '2026-12-22T10:00:00Z',
  cwd: '/casa/projeto',
  message: { content: [{ type: 'tool_use', id, name, input }] },
});
const result = (id: string, is_error = false): unknown => ({
  type: 'user',
  message: { content: [{ type: 'tool_result', tool_use_id: id, is_error, content: 'segredo' }] },
});

describe('sessão do Claude Code', () => {
  it('guarda ferramenta, comando, arquivo e resultado, na ordem', () => {
    const session = readSession(
      jsonl(
        { type: 'user', message: { content: 'arruma o login' } },
        call('1', 'Edit', { file_path: '/casa/projeto/src/a.ts', new_string: 'segredo' }),
        result('1'),
        call('2', 'Bash', { command: 'npm test' }),
        result('2', true),
        call('3', 'Bash', { command: 'npm test' }),
      ),
    );
    expect(session).toMatchObject({ source: 'claude', skipped: 0 });
    expect(session.events).toEqual([
      { index: 0, tool: 'User', paths: [], text: 'arruma o login', ok: true },
      { index: 1, tool: 'Edit', paths: ['src/a.ts'], ok: true, at: '2026-12-22T10:00:00Z' },
      {
        index: 2,
        tool: 'Bash',
        command: 'npm test',
        paths: [],
        ok: false,
        at: '2026-12-22T10:00:00Z',
      },
      { index: 3, tool: 'Bash', command: 'npm test', paths: [], at: '2026-12-22T10:00:00Z' },
    ]);
  });

  it('não carrega conteúdo de arquivo nem saída de comando', () => {
    const session = readSession(
      jsonl(call('1', 'Write', { file_path: '/x', content: 'segredo' }), result('1')),
    );
    expect(JSON.stringify(session)).not.toContain('segredo');
  });

  it('ignora cópias de depuração, chamada repetida e texto injetado pela ferramenta', () => {
    const edit = call('1', 'Edit', { file_path: '/fora/b.ts' });
    const session = readSession(
      jsonl(
        edit,
        edit,
        { type: 'api-request-blob', message: { content: [{ type: 'tool_use', id: '9' }] } },
        { type: 'user', message: { content: '<system-reminder>oi</system-reminder>' } },
        { type: 'user', isMeta: true, message: { content: 'resumo automático' } },
      ),
    );
    expect(session.events).toEqual([
      { index: 0, tool: 'Edit', paths: ['/fora/b.ts'], at: '2026-12-22T10:00:00Z' },
    ]);
  });

  it('conta linhas cortadas em vez de desistir', () => {
    expect(readSession(`${jsonl(call('1', 'Read', {}))}\n{"type":"assis`).skipped).toBe(1);
  });
});

describe('sessão do Codex', () => {
  const item = (value: unknown): unknown => ({
    type: 'event_msg',
    timestamp: '2026-12-22T11:00:00Z',
    payload: { type: 'item_completed', item: value },
  });

  it('traduz comandos, arquivos e mensagens para o mesmo formato', () => {
    const session = readSession(
      jsonl(
        { type: 'session_meta', payload: { cwd: '/casa/projeto' } },
        item({ type: 'UserMessage', content: [{ type: 'text', text: 'pode publicar' }] }),
        item({ type: 'Reasoning', summary_text: ['segredo'] }),
        item({
          type: 'FileChange',
          status: 'completed',
          changes: { '/casa/projeto/src/a.ts': {} },
        }),
        item({ type: 'CommandExecution', command: ['bash', '-lc', 'npm test'], exit_code: 1 }),
      ),
    );
    expect(session.source).toBe('codex');
    expect(session.events.map(({ at: _at, ...event }) => event)).toEqual([
      { index: 0, tool: 'User', paths: [], text: 'pode publicar', ok: true },
      { index: 1, tool: 'Edit', paths: ['src/a.ts'], ok: true },
      { index: 2, tool: 'Bash', paths: [], command: 'npm test', ok: false },
    ]);
  });
});

it('recusa um arquivo que não é sessão', () => {
  expect(() => readSession('{"a":1}')).toThrow(/Não reconheci/);
  expect(() => readSession('isto é texto')).toThrow(/Não reconheci/);
});
