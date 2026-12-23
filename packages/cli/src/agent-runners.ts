import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  AgentFailure,
  familyOf,
  type AgentReply,
  type AgentRequest,
  type AgentRunner,
  type AgentSpec,
} from '@ebb/agents';
import { decodeUtf8 } from './worker.js';

/** Teto de uma execução quando o diagrama não declara `timeout`. */
export const DEFAULT_TIMEOUT_SECONDS = 1_800;

const READ_ONLY = ['Read', 'Grep', 'Glob'];
const WRITERS: ReadonlySet<string> = new Set([
  'Edit',
  'Write',
  'MultiEdit',
  'NotebookEdit',
  'Bash',
]);

interface Finished {
  code: number;
  stdout: string;
  stderr: string;
}

/** Roda a ferramenta com o prompt no stdin: assim ele não aparece na lista de processos. */
function launch(bin: string, args: string[], request: AgentRequest): Promise<Finished> {
  const seconds = request.timeout ?? DEFAULT_TIMEOUT_SECONDS;
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { stdio: ['pipe', 'pipe', 'pipe'] });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let late = false;
    const timer = setTimeout(() => {
      late = true;
      child.kill('SIGTERM');
      // Quem ignora o pedido educado não segura o worker.
      setTimeout(() => child.kill('SIGKILL'), 5_000).unref();
    }, seconds * 1_000);
    child.stdout.on('data', (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => stderr.push(chunk));
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(new AgentFailure(`Não consegui executar "${bin}": ${error.message}`, {}, false));
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (late) reject(new Error(`"${bin}" passou de ${seconds} s e foi interrompido.`));
      else resolve({ code: code ?? 1, stdout: decodeUtf8(stdout), stderr: decodeUtf8(stderr) });
    });
    child.stdin.on('error', () => {});
    child.stdin.end(request.prompt);
  });
}

type Json = Record<string, unknown>;

function isRecord(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function num(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

function lastLine(text: string): string {
  return text.trim().split('\n').at(-1)?.slice(0, 300) ?? '';
}

/**
 * Claude Code sem ninguém no terminal.
 *
 * Isolado de propósito da configuração de quem roda: sem isso, os servidores
 * MCP e as skills da pessoa entram em cada chamada — medimos meio milhão de
 * tokens para responder "ok" — e o mesmo diagrama daria resultado diferente
 * em cada máquina. O `CLAUDE.md` do projeto continua valendo.
 */
export function claudeRunner(bin = 'claude'): AgentRunner {
  return async (request) => {
    const tools = (request.tools.length > 0 ? request.tools : READ_ONLY).join(',');
    const { code, stdout, stderr } = await launch(
      bin,
      [
        '--print',
        '--output-format',
        'json',
        '--restricted',
        '--strict-mcp-config',
        '--disable-slash-commands',
        // O que não está liberado é negado, em vez de esperar uma resposta que não vem.
        '--permission-mode',
        'dontAsk',
        '--tools',
        tools,
        '--allowedTools',
        tools,
        ...(request.model ? ['--model', request.model] : []),
        ...(request.budget === undefined ? [] : ['--max-budget-usd', String(request.budget)]),
        ...(request.schema ? ['--json-schema', JSON.stringify(request.schema)] : []),
      ],
      request,
    );
    let result: unknown;
    try {
      result = JSON.parse(stdout) as unknown;
    } catch {
      throw new Error(`claude saiu com ${code}: ${lastLine(stderr) || lastLine(stdout)}`);
    }
    if (!isRecord(result)) throw new Error('claude respondeu num formato que não conheço.');
    if (result.is_error === true) {
      const why = typeof result.subtype === 'string' ? result.subtype : 'erro';
      const detail = typeof result.result === 'string' ? `: ${lastLine(result.result)}` : '';
      const { value: _value, ...usage } = readClaude(result, request);
      throw new AgentFailure(`claude parou com ${why}${detail}`, usage);
    }
    return readClaude(result, request);
  };
}

function readClaude(result: Json, request: AgentRequest): AgentReply {
  const models = isRecord(result.modelUsage) ? result.modelUsage : {};
  const usages = Object.values(models).filter(isRecord);
  const total = (...keys: string[]): number =>
    usages.reduce((sum, usage) => sum + keys.reduce((some, key) => some + num(usage[key]), 0), 0);
  // Um modelo menor pode ajudar por baixo; quem respondeu é o que mais escreveu.
  const [model] = Object.entries(models).sort(
    ([, a], [, b]) => num(isRecord(b) && b.outputTokens) - num(isRecord(a) && a.outputTokens),
  )[0] ?? [undefined];
  return {
    value: request.schema ? result.structured_output : result.result,
    inputTokens: total('inputTokens', 'cacheReadInputTokens', 'cacheCreationInputTokens'),
    outputTokens: total('outputTokens'),
    ...(model ? { model } : {}),
    ...(typeof result.session_id === 'string' ? { session: result.session_id } : {}),
    ...(typeof result.total_cost_usd === 'number' ? { cost: result.total_cost_usd } : {}),
  };
}

/**
 * Codex sem ninguém no terminal. Ele não informa preço nem aceita teto de
 * gasto: aqui, quem limita é o `timeout`.
 */
export function codexRunner(bin = 'codex'): AgentRunner {
  return async (request) => {
    const dir = await mkdtemp(join(tmpdir(), 'ebb-codex-'));
    const answer = join(dir, 'resposta.txt');
    const schema = join(dir, 'esquema.json');
    try {
      if (request.schema) await writeFile(schema, JSON.stringify(request.schema), 'utf8');
      const { code, stdout, stderr } = await launch(
        bin,
        [
          'exec',
          '--json',
          '--sandbox',
          request.tools.some((tool) => WRITERS.has(tool)) ? 'workspace-write' : 'read-only',
          ...(request.model ? ['--model', request.model] : []),
          ...(request.schema ? ['--output-schema', schema] : []),
          '--output-last-message',
          answer,
          '-',
        ],
        request,
      );
      if (code !== 0) throw new Error(`codex saiu com ${code}: ${lastLine(stderr)}`);
      const text = await readFile(answer, 'utf8');
      return readCodex(stdout, text, request);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  };
}

function readCodex(stdout: string, text: string, request: AgentRequest): AgentReply {
  const reply: AgentReply = { value: text };
  if (request.model) reply.model = request.model;
  for (const line of stdout.split('\n')) {
    let event: unknown;
    try {
      event = JSON.parse(line) as unknown;
    } catch {
      continue; // aviso solto no meio dos eventos
    }
    if (!isRecord(event)) continue;
    if (event.type === 'thread.started' && typeof event.thread_id === 'string') {
      reply.session = event.thread_id;
    }
    if (event.type === 'turn.completed' && isRecord(event.usage)) {
      reply.inputTokens = (reply.inputTokens ?? 0) + num(event.usage.input_tokens);
      reply.outputTokens = (reply.outputTokens ?? 0) + num(event.usage.output_tokens);
    }
  }
  if (request.schema) {
    try {
      reply.value = JSON.parse(text) as unknown;
    } catch {
      const { value: _value, ...usage } = reply;
      throw new AgentFailure(`codex respondeu algo que não é JSON: ${text.slice(0, 200)}`, usage);
    }
  }
  return reply;
}

/** Quem executa um agente, pela família que o diagrama declara. */
export function runnerFor(spec: AgentSpec): AgentRunner {
  const family = familyOf(spec);
  if (family === 'anthropic') return claudeRunner();
  if (family === 'openai') return codexRunner();
  return () =>
    Promise.reject(
      new AgentFailure(
        `Não sei executar a família "${family}". Conheço anthropic (claude) e openai (codex).`,
        {},
        false,
      ),
    );
}

/**
 * Respostas prontas, por atividade e na ordem das voltas: para ensaiar um
 * diagrama sem gastar nada. A última resposta se repete.
 */
export function simulatedRunner(script: Record<string, unknown>): (spec: AgentSpec) => AgentRunner {
  return (spec) =>
    ({ run = 1 }) => {
      const replies = script[spec.nodeId];
      if (!Array.isArray(replies) || replies.length === 0) {
        return Promise.reject(
          new AgentFailure(`A simulação não tem resposta para "${spec.nodeId}".`, {}, false),
        );
      }
      return Promise.resolve({
        value: replies[Math.min(run, replies.length) - 1] as unknown,
        model: 'simulado',
      });
    };
}
