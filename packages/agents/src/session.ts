/** Uma ação do agente, igual para qualquer ferramenta que gravou a sessão. */
export interface SessionEvent {
  /** Posição na sessão, a partir de 0. */
  index: number;
  /** ISO-8601, quando a sessão registra. */
  at?: string;
  /** `Bash`, `Edit`, `Read`... `User` é uma mensagem da pessoa. */
  tool: string;
  command?: string;
  paths: string[];
  text?: string;
  /** `undefined` quando a sessão acabou antes do resultado. */
  ok?: boolean;
}

export interface Session {
  source: 'claude' | 'codex';
  events: SessionEvent[];
  /** Linhas que não são JSON: sessão cortada ou arquivo errado. */
  skipped: number;
}

type Json = Record<string, unknown>;

function isRecord(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function list(value: unknown): Json[] {
  return Array.isArray(value) ? value.filter(isRecord) : [];
}

/** Caminho relativo à pasta da sessão, para a regra do diagrama valer em qualquer máquina. */
function relative(path: string, cwd: string | undefined): string {
  return cwd && path.startsWith(`${cwd}/`) ? path.slice(cwd.length + 1) : path;
}

/** Marcações que a ferramenta injeta na vez da pessoa: não é a pessoa falando. */
function isInjected(text: string): boolean {
  return /^\s*<[a-z][\w-]*>/i.test(text) || text.trim() === '';
}

/**
 * Lê uma sessão gravada pelo Claude Code ou pelo Codex (JSONL).
 *
 * Só o que é ação entra: ferramenta usada, comando, arquivo, mensagem da
 * pessoa e se deu certo. Raciocínio, resposta e conteúdo de arquivo ficam de
 * fora — a comparação com o diagrama não precisa deles, e eles não devem
 * viajar para um relatório.
 */
export function readSession(jsonl: string): Session {
  const lines: Json[] = [];
  let skipped = 0;
  for (const line of jsonl.split('\n')) {
    if (line.trim() === '') continue;
    try {
      const parsed: unknown = JSON.parse(line);
      if (isRecord(parsed)) lines.push(parsed);
      else skipped += 1;
    } catch {
      skipped += 1;
    }
  }
  if (lines.some((line) => line.type === 'session_meta')) {
    return { source: 'codex', events: readCodex(lines), skipped };
  }
  if (lines.some((line) => (line.type === 'assistant' || line.type === 'user') && line.message)) {
    return { source: 'claude', events: readClaude(lines), skipped };
  }
  throw new Error('Não reconheci a sessão: esperava o JSONL do Claude Code ou do Codex.');
}

function readClaude(lines: Json[]): SessionEvent[] {
  const events: SessionEvent[] = [];
  const byCall = new Map<string, SessionEvent>();
  const push = (event: Omit<SessionEvent, 'index'>): SessionEvent => {
    const entry = { index: events.length, ...event };
    events.push(entry);
    return entry;
  };

  for (const line of lines) {
    // Outros tipos de linha repetem o mesmo conteúdo para depuração.
    if ((line.type !== 'assistant' && line.type !== 'user') || !isRecord(line.message)) continue;
    const at = str(line.timestamp);
    const cwd = str(line.cwd);
    const { content } = line.message;
    const blocks = typeof content === 'string' ? [{ type: 'text', text: content }] : list(content);

    for (const block of blocks) {
      if (line.type === 'assistant' && block.type === 'tool_use') {
        const id = str(block.id) ?? '';
        if (byCall.has(id)) continue;
        const input = isRecord(block.input) ? block.input : {};
        const path = str(input.file_path) ?? str(input.notebook_path) ?? str(input.path);
        const command = str(input.command);
        byCall.set(
          id,
          push({
            tool: str(block.name) ?? 'desconhecida',
            paths: path ? [relative(path, cwd)] : [],
            ...(command ? { command } : {}),
            ...(at ? { at } : {}),
          }),
        );
      } else if (block.type === 'tool_result') {
        const event = byCall.get(str(block.tool_use_id) ?? '');
        if (event) event.ok = block.is_error !== true;
      } else if (line.type === 'user' && line.isMeta !== true && block.type === 'text') {
        const text = str(block.text) ?? '';
        if (!isInjected(text)) push({ tool: 'User', paths: [], text, ok: true, ...(at && { at }) });
      }
    }
  }
  return events;
}

function readCodex(lines: Json[]): SessionEvent[] {
  const events: SessionEvent[] = [];
  let cwd: string | undefined;
  for (const line of lines) {
    const payload = isRecord(line.payload) ? line.payload : {};
    if (line.type === 'session_meta') cwd = str(payload.cwd);
    if (line.type !== 'event_msg' || payload.type !== 'item_completed') continue;
    if (!isRecord(payload.item)) continue;
    const { item } = payload;
    const at = str(line.timestamp);
    const push = (event: Omit<SessionEvent, 'index' | 'at'>): void => {
      events.push({ index: events.length, ...event, ...(at ? { at } : {}) });
    };

    if (item.type === 'CommandExecution') {
      const parts = Array.isArray(item.command) ? item.command.filter((p) => str(p)) : [];
      // `["bash", "-lc", "npm test"]`: o que interessa é o último.
      const command = str(parts.at(-1)) ?? str(item.command);
      const ok = typeof item.exit_code === 'number' ? item.exit_code === 0 : undefined;
      push({
        tool: 'Bash',
        paths: [],
        ...(command ? { command } : {}),
        ...(ok === undefined ? {} : { ok }),
      });
    } else if (item.type === 'FileChange') {
      const paths = isRecord(item.changes) ? Object.keys(item.changes) : [];
      push({
        tool: 'Edit',
        paths: paths.map((path) => relative(path, cwd)),
        ok: item.status === 'completed',
      });
    } else if (item.type === 'UserMessage') {
      const text = list(item.content)
        .map((part) => str(part.text) ?? '')
        .join('\n');
      if (!isInjected(text)) push({ tool: 'User', paths: [], text, ok: true });
    }
  }
  return events;
}
