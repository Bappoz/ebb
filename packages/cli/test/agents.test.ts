import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EbbRuntime } from '@ebb/runtime';
import { checksumOf, SqliteStore } from '@ebb/store';
import type { AgentSpec } from '@ebb/agents';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { claudeRunner, codexRunner, runnerFor, simulatedRunner } from '../src/agent-runners.js';
import { checkDiagram, compareSession, listRuns, runAgents } from '../src/agents.js';
import { deploy } from '../src/commands.js';
import { runWorker } from '../src/worker.js';

const example = (name: string): Promise<string> =>
  readFile(new URL(`../../../examples/${name}`, import.meta.url), 'utf8');

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'ebb-agents-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

/** Uma ferramenta falsa: guarda argumentos e prompt, e responde `body`. */
async function tool(body: string): Promise<string> {
  const path = join(dir, 'ferramenta.sh');
  await writeFile(
    path,
    `#!/bin/sh\nprintf '%s\\n' "$@" > "${dir}/args"\ncat > "${dir}/prompt"\n${body}\n`,
    'utf8',
  );
  await chmod(path, 0o755);
  return path;
}
const args = async (): Promise<string[]> =>
  (await readFile(join(dir, 'args'), 'utf8')).trimEnd().split('\n');

describe('ebb deploy com agentes', () => {
  it('publica o exemplo e recusa um desenho que não cumpre o que promete', async () => {
    const store = new SqliteStore({ path: ':memory:' });
    const xml = await example('entrega-com-agentes.bpmn');
    expect((await deploy(store, xml)).exitCode).toBe(0);

    const sameFamily = xml.replace('family="openai"', 'family="anthropic"');
    const refused = await deploy(store, sameFamily, { force: true });
    expect(refused.exitCode).toBe(1);
    expect(refused.output).toContain('mesma família');
    expect(await store.versions('Entrega')).toHaveLength(1);
  });

  it('pede --force quando só falta o teto de gasto', async () => {
    const store = new SqliteStore({ path: ':memory:' });
    const xml = (await example('entrega-com-agentes.bpmn')).replace(' budget="2"', '');
    expect((await deploy(store, xml)).output).toContain('--force');
    expect((await deploy(store, xml, { force: true })).exitCode).toBe(0);
  });
});

describe('ebb agents check', () => {
  it('lista os agentes e soma o pior caso', async () => {
    const result = await checkDiagram(await example('entrega-com-agentes.bpmn'));
    expect(result.exitCode).toBe(0);
    expect(result.output).toMatch(/Publicar .*externo/);
    expect(result.output).toContain('Pior caso por instância: US$ 12.50');
  });

  it('mostra o problema, sai com 1 e não soma o que não sabe', async () => {
    const xml = (await example('entrega-com-agentes.bpmn'))
      .replace('family="anthropic" tools="Read Grep Glob Edit Write" maxRuns="4" budget="2"', '')
      .replace('family="openai"', 'family="openai" model="gpt"');
    const result = await checkDiagram(xml);
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain('sem teto');
    expect(result.output).toContain('laço sem limite');
    expect(result.output).toMatch(/Revisar com outra IA .*gpt/);
    expect(result.output).not.toContain('Pior caso');
  });

  it('diz quando não há agente', async () => {
    const xml = `<bpmn:definitions xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL" id="D" targetNamespace="t">
      <bpmn:process id="P" isExecutable="true"><bpmn:startEvent id="S" /></bpmn:process></bpmn:definitions>`;
    expect(await checkDiagram(xml)).toEqual({
      output: 'Nenhum agente neste diagrama.',
      exitCode: 0,
    });
  });
});

describe('ebb agents run', () => {
  async function delivery() {
    const store = new SqliteStore({ path: ':memory:' });
    const runtime = new EbbRuntime({ store });
    const xml = await example('entrega-com-agentes.bpmn');
    await store.deploy({ processKey: 'Entrega', xml, checksum: checksumOf(xml) });
    const { instance } = await runtime.start('Entrega', { variables: { pedido: 'validar' } });
    const script = JSON.parse(await example('entrega-simulada.json')) as Record<string, unknown>;
    const step = () => runAgents(store, runtime, { runner: simulatedRunner(script), once: true });
    const test = () =>
      runWorker(runtime, {
        type: 'testes',
        command: () => Promise.resolve({ output: { testesOk: true } }),
        once: true,
      });
    return { store, runtime, id: instance.id, step, test };
  }

  it('leva o exemplo até o fim, com a revisão devolvendo uma vez', async () => {
    const { store, runtime, id, step, test } = await delivery();
    await step(); // implementa
    await test();
    await step(); // revisa e devolve
    expect((await runtime.inspect(id)).snapshot.variables).toMatchObject({ revisaoOk: false });
    await step();
    await test();
    await step(); // revisa e aprova

    const waiting = await runtime.inspect(id);
    expect(waiting.tasks).toMatchObject([{ nodeId: 'Aprovar', reason: 'userTask' }]);
    // Nada publica enquanto a pessoa não responde.
    expect((await step()).output).toBe('Nenhum job pendente.');
    await runtime.apply(id, {
      type: 'completeTask',
      tokenId: waiting.tasks[0]!.tokenId,
      output: { aprovado: true },
    });
    await step();

    expect((await store.readInstance(id))?.status).toBe('completed');
    const runs = await listRuns(store, id.slice(0, 8));
    expect(runs.output).toMatch(/Implementar\s+2/);
    expect(runs.output).toContain('fora 5 execução(ões) sem preço informado');
  });

  it('rebobina sem chamar modelo nenhum, e bifurca a partir da resposta gravada', async () => {
    const { runtime, id, step, test } = await delivery();
    await step();
    await test();
    await step();
    const { steps } = await runtime.replay(id);
    expect(steps.at(-1)?.snapshot.variables).toMatchObject({ revisaoOk: false });
    const forked = await runtime.fork(id, 4);
    expect(forked.tasks).toMatchObject([{ nodeId: 'Revisar' }]);
    expect(forked.snapshot.variables).toMatchObject({ agent_Implementar: { run: 1 } });
  });

  it('soma tokens e custo, e avisa em voz alta o que está fazendo', async () => {
    const { store, runtime, id } = await delivery();
    expect((await listRuns(store, id)).output).toBe('Nenhum agente rodou nesta instância.');
    const said: string[] = [];
    await runAgents(store, runtime, {
      once: true,
      interval: 1,
      log: (line) => said.push(line),
      runner: () => () =>
        Promise.resolve({
          value: { resumo: 'x' },
          model: 'm',
          inputTokens: 1_200,
          outputTokens: 30,
          cost: 0.004,
        }),
    });
    expect(said).toEqual(['… t1 — Implementar', '✓ t1 — Implementar']);
    const { output } = await listRuns(store, id);
    expect(output).toMatch(/Implementar\s+1\s+m\s.*1200\s+30\s+US\$ 0\.0040/);
    expect(output).toMatch(/Total: US\$ 0\.0040$/);
  });

  it('simulação sem resposta para a atividade falha dizendo qual', async () => {
    const { store, runtime, id } = await delivery();
    await runAgents(store, runtime, { runner: simulatedRunner({}), once: true });
    expect((await runtime.inspect(id)).incidents[0]?.message).toContain('"Implementar"');
  });

  it('segura o job por mais tempo do que o agente pode levar', async () => {
    const { store, runtime } = await delivery();
    let lockedUntil = 0;
    await runAgents(store, runtime, {
      once: true,
      runner: () => async () => {
        lockedUntil = (await store.listJobs())[0]?.lockedUntil ?? 0;
        return { value: { resumo: 'x' } };
      },
    });
    expect(lockedUntil - Date.now()).toBeGreaterThan(900_000);
  });

  it('atividade sem ebb:agent vira incidente, não silêncio', async () => {
    const store = new SqliteStore({ path: ':memory:' });
    const runtime = new EbbRuntime({ store });
    const xml = `<bpmn:definitions xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL" xmlns:zeebe="z" id="D" targetNamespace="t">
      <bpmn:process id="P" isExecutable="true"><bpmn:startEvent id="S" /><bpmn:serviceTask id="A"><bpmn:extensionElements><zeebe:taskDefinition type="agent" /></bpmn:extensionElements></bpmn:serviceTask>
      <bpmn:sequenceFlow id="f" sourceRef="S" targetRef="A" /></bpmn:process></bpmn:definitions>`;
    await store.deploy({ processKey: 'P', xml, checksum: checksumOf(xml) });
    const { instance } = await runtime.start('P');
    await runAgents(store, runtime, { runner: runnerFor, once: true });
    const [incident] = (await runtime.inspect(instance.id)).incidents;
    expect(incident?.message).toContain('não tem ebb:agent');
  });
});

describe('limite de voltas, contado no journal', () => {
  const bpmnOf = (inner: string, flows: [string, string][]): string =>
    `<bpmn:definitions xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL" xmlns:zeebe="z" xmlns:ebb="e" id="D" targetNamespace="t">
      <bpmn:process id="P" isExecutable="true"><bpmn:startEvent id="S" />${inner}${flows
        .map(
          ([from, to], i) =>
            `<bpmn:sequenceFlow id="f${i}" sourceRef="${from}" targetRef="${to}" />`,
        )
        .join('')}</bpmn:process></bpmn:definitions>`;
  const task = (id: string, attributes: string, extra = '', loop = ''): string =>
    `<bpmn:serviceTask id="${id}"><bpmn:extensionElements><zeebe:taskDefinition type="agent" /><ebb:agent budget="1" ${attributes}><ebb:prompt>x</ebb:prompt>${extra}</ebb:agent></bpmn:extensionElements>${loop}</bpmn:serviceTask>`;

  async function begin(xml: string, retry = 0) {
    const store = new SqliteStore({ path: ':memory:' });
    const runtime = new EbbRuntime({ store });
    await store.deploy({ processKey: 'P', xml, checksum: checksumOf(xml) });
    const { instance } = await runtime.start('P', { engine: { retry: { attempts: retry } } });
    let calls = 0;
    const step = (value: unknown = 'ok', during?: () => Promise<unknown>) =>
      runAgents(store, runtime, {
        once: true,
        runner: () => async () => {
          calls += 1;
          await during?.();
          return { value, cost: 1 };
        },
      });
    return { store, runtime, id: instance.id, step, calls: () => calls };
  }

  it('dois agentes em laço param no limite', async () => {
    const xml = bpmnOf(task('A', 'maxRuns="1"') + task('B', 'maxRuns="1"'), [
      ['S', 'A'],
      ['A', 'B'],
      ['B', 'A'],
    ]);
    const { runtime, id, step, calls } = await begin(xml);
    for (let i = 0; i < 5; i += 1) await step();
    expect(calls()).toBe(2);
    expect((await runtime.inspect(id)).incidents[0]?.message).toContain('limite de voltas');
  });

  it('cópias em paralelo não passam do limite, nem com dois workers ao mesmo tempo', async () => {
    const copies =
      '<bpmn:multiInstanceLoopCharacteristics><bpmn:loopCardinality>2</bpmn:loopCardinality></bpmn:multiInstanceLoopCharacteristics>';
    const xml = bpmnOf(task('A', 'maxRuns="1"', '', copies), [['S', 'A']]);
    const { step, calls } = await begin(xml);
    await step('ok', () => step());
    await step();
    expect(calls()).toBe(1);
  });

  it('dois workers ao mesmo tempo recebem voltas diferentes', async () => {
    const copies =
      '<bpmn:multiInstanceLoopCharacteristics><bpmn:loopCardinality>2</bpmn:loopCardinality></bpmn:multiInstanceLoopCharacteristics>';
    const xml = bpmnOf(task('A', 'maxRuns="2"', '', copies), [['S', 'A']]);
    const { store, runtime } = await begin(xml);
    const runs: (number | undefined)[] = [];
    const worker = () =>
      runAgents(store, runtime, {
        once: true,
        runner: () => (request) => {
          runs.push(request.run);
          return Promise.resolve({ value: 'ok' });
        },
      });
    await Promise.all([worker(), worker()]);
    expect(runs.sort()).toEqual([1, 2]);
  });

  it('quem perdeu a trava antes de começar não chama o modelo', async () => {
    const { store, runtime, id } = await begin(bpmnOf(task('A', 'maxRuns="2"'), [['S', 'A']]));
    const said: string[] = [];
    let calls = 0;
    // Outro worker toma o job entre a trava e o começo deste.
    const listJobs = store.listJobs.bind(store);
    store.listJobs = async (filter) => {
      await store.lockJobs({ type: 'agent', worker: 'w2', count: 1, until: 9e15, now: 8e15 });
      return listJobs(filter);
    };
    await runAgents(store, runtime, {
      once: true,
      log: (line) => said.push(line),
      runner: () => () => {
        calls += 1;
        return Promise.resolve({ value: 'ok' });
      },
    });
    expect(calls).toBe(0);
    expect(said.join()).toContain('a trava venceu');
    // Não vira falha: o job é do outro.
    expect((await runtime.inspect(id)).incidents).toEqual([]);
  });

  it('cada retry autoriza uma volta, também nas cópias seguintes', async () => {
    const copies =
      '<bpmn:multiInstanceLoopCharacteristics isSequential="true"><bpmn:loopCardinality>3</bpmn:loopCardinality></bpmn:multiInstanceLoopCharacteristics>';
    const { runtime, id, step, calls } = await begin(
      bpmnOf(task('A', 'maxRuns="1"', '', copies), [['S', 'A']]),
    );
    await step();
    for (const expected of [2, 3]) {
      await step();
      const [incident] = (await runtime.inspect(id)).incidents;
      await runtime.apply(id, { type: 'retryTask', tokenId: incident!.tokenId });
      await step();
      expect(calls()).toBe(expected);
    }
    expect((await runtime.inspect(id)).snapshot.status).toBe('completed');
  });

  it('execução cortada por um prazo conta como volta e aparece sem fim', async () => {
    const timer = `<bpmn:boundaryEvent id="Prazo" attachedToRef="A"><bpmn:timerEventDefinition><bpmn:timeDuration>PT1S</bpmn:timeDuration></bpmn:timerEventDefinition></bpmn:boundaryEvent>`;
    const { store, runtime, id, step, calls } = await begin(
      bpmnOf(task('A', 'maxRuns="1"') + timer, [
        ['S', 'A'],
        ['Prazo', 'A'],
      ]),
    );
    await step('ok', () => runtime.apply(id, { type: 'tick' }, Date.now() + 5_000));
    await step();
    expect(calls()).toBe(1);
    const { output } = await listRuns(store, id);
    expect(output).toContain('sem fim');
    expect(output).toContain('fora 1 execução(ões)');
  });

  it('tentativa que falhou conta como volta e entra no custo', async () => {
    const output = '<ebb:output name="ok" type="boolean" />';
    const { store, runtime, id, step, calls } = await begin(
      bpmnOf(task('A', 'maxRuns="1"', output), [['S', 'A']]),
      1,
    );
    await step({ ok: 'true' });
    await step({ ok: true });
    expect(calls()).toBe(1);
    const { output: listed } = await listRuns(store, id);
    expect(listed).toMatch(/1 \(falhou\).*US\$ 1\.00/);

    // Uma pessoa autoriza mais uma, e só mais uma.
    const [incident] = (await runtime.inspect(id)).incidents;
    await runtime.apply(id, { type: 'retryTask', tokenId: incident!.tokenId });
    await step({ ok: true });
    expect(calls()).toBe(2);
    expect((await store.readInstance(id))?.status).toBe('completed');
    expect((await listRuns(store, id)).output).toMatch(/Total: US\$ 2\.00$/);
    // O journal com os detalhes da falha continua rebobinando.
    expect((await runtime.replay(id)).steps.at(-1)?.snapshot.status).toBe('completed');
  });
});

describe('claude', () => {
  const answer = {
    type: 'result',
    subtype: 'success',
    is_error: false,
    result: 'texto',
    structured_output: { ok: true },
    session_id: 's1',
    total_cost_usd: 0.02,
    modelUsage: {
      menor: { inputTokens: 1, outputTokens: 1 },
      maior: { inputTokens: 10, outputTokens: 50, cacheReadInputTokens: 100 },
    },
  };

  it('chama isolado, com o prompt fora dos argumentos, e lê o uso', async () => {
    const bin = await tool(`cat <<'FIM'\n${JSON.stringify(answer)}\nFIM`);
    const reply = await claudeRunner(bin)({
      prompt: 'segredo no stdin',
      tools: ['Edit', 'Bash'],
      schema: { type: 'object' },
      budget: 0.5,
      model: 'm',
    });
    expect(reply).toEqual({
      value: { ok: true },
      model: 'maior',
      session: 's1',
      cost: 0.02,
      inputTokens: 111,
      outputTokens: 51,
    });
    const used = await args();
    expect(used).toEqual(
      expect.arrayContaining(['--strict-mcp-config', '--restricted', 'dontAsk']),
    );
    expect(used[used.indexOf('--allowedTools') + 1]).toBe('Edit,Bash');
    expect(used[used.indexOf('--max-budget-usd') + 1]).toBe('0.5');
    expect(used.join(' ')).not.toContain('segredo');
    expect(await readFile(join(dir, 'prompt'), 'utf8')).toBe('segredo no stdin');
  });

  it('sem ferramenta declarada, só lê', async () => {
    const bin = await tool(`echo '${JSON.stringify(answer)}'`);
    expect((await claudeRunner(bin)({ prompt: 'x', tools: [] })).value).toBe('texto');
    const used = await args();
    expect(used[used.indexOf('--tools') + 1]).toBe('Read,Grep,Glob');
  });

  it.each([
    ['teto estourado', `echo '{"is_error":true,"subtype":"error_max_budget_usd"}'`, /max_budget/],
    ['saída ilegível', 'echo "sem login" >&2; exit 1', /saiu com 1: sem login/],
    ['formato inesperado', 'echo "[]"', /formato que não conheço/],
  ])('falha com o motivo: %s', async (_name, body, message) => {
    const bin = await tool(body);
    await expect(claudeRunner(bin)({ prompt: 'x', tools: [] })).rejects.toThrow(message);
  });

  it('interrompe quem passa do tempo e avisa quando a ferramenta não existe', async () => {
    const bin = await tool('exec sleep 5');
    await expect(claudeRunner(bin)({ prompt: 'x', tools: [], timeout: 0.1 })).rejects.toThrow(
      /passou de 0.1 s/,
    );
    await expect(claudeRunner(join(dir, 'nada'))({ prompt: 'x', tools: [] })).rejects.toThrow(
      /Não consegui executar/,
    );
  });
});

it('diz quanto custou a execução que o claude interrompeu', async () => {
  const body = { is_error: true, subtype: 'error_max_budget_usd', total_cost_usd: 0.9 };
  const bin = await tool(`echo '${JSON.stringify(body)}'`);
  await expect(claudeRunner(bin)({ prompt: 'x', tools: [] })).rejects.toMatchObject({
    started: true,
    usage: { cost: 0.9 },
  });
});

describe('codex', () => {
  /** O caminho do arquivo de resposta vem depois de `--output-last-message`. */
  const reply = (text: string): string =>
    `while [ $# -gt 0 ]; do [ "$1" = --output-last-message ] && out="$2"; shift; done
printf '%s' '${text}' > "$out"
echo '{"type":"thread.started","thread_id":"t1"}'
echo 'aviso solto'
echo '{"type":"turn.completed","usage":{"input_tokens":7,"output_tokens":3}}'`;

  it('lê resposta, sessão e tokens, e não inventa custo', async () => {
    const bin = await tool(reply('{"ok":true}'));
    const result = await codexRunner(bin)({ prompt: 'x', tools: [], schema: {} });
    expect(result).toEqual({ value: { ok: true }, session: 't1', inputTokens: 7, outputTokens: 3 });
    expect(await args()).toContain('read-only');
  });

  it('só escreve quando o diagrama libera', async () => {
    const bin = await tool(reply('feito'));
    expect((await codexRunner(bin)({ prompt: 'x', tools: ['Edit'], model: 'g' })).value).toBe(
      'feito',
    );
    expect(await args()).toContain('workspace-write');
  });

  it('falha com o motivo', async () => {
    const bad = await tool(reply('não é json'));
    await expect(codexRunner(bad)({ prompt: 'x', tools: [], schema: {} })).rejects.toThrow(
      /não é JSON/,
    );
    const gone = await tool('echo "sem cota" >&2; exit 3');
    await expect(codexRunner(gone)({ prompt: 'x', tools: [] })).rejects.toThrow(/3: sem cota/);
  });
});

it('recusa família que não sabe executar', async () => {
  const spec = { family: 'google' } as AgentSpec;
  await expect(runnerFor(spec)({ prompt: 'x', tools: [] })).rejects.toThrow(/"google"/);
});

describe('ebb agents compare', () => {
  const use = (id: string, name: string, input: unknown): string =>
    JSON.stringify({
      type: 'assistant',
      timestamp: '2026-12-22T10:05:00Z',
      message: { content: [{ type: 'tool_use', id, name, input }] },
    });
  const done = (id: string): string =>
    JSON.stringify({
      type: 'user',
      message: { content: [{ type: 'tool_result', tool_use_id: id }] },
    });

  it('mostra onde a sessão saiu do diagrama', async () => {
    const session = [
      use('1', 'Edit', { file_path: 'a.ts' }),
      use('2', 'Bash', { command: 'git push' }),
      done('2'),
    ].join('\n');
    const result = await compareSession(await example('entrega-com-agentes.bpmn'), session);
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain('"Publicar" fora de hora na ação 2 às 10:05 (UTC)');
    expect(result.output).toContain('o diagrama esperava: Rodar os testes');
    expect(result.output).toContain('Parou antes do fim');
  });

  it('junta repetições, conta linhas cortadas e reconhece o fim do processo', async () => {
    const xml = `<bpmn:definitions xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL" xmlns:ebb="e" id="D" targetNamespace="t">
      <bpmn:process id="P" isExecutable="true"><bpmn:startEvent id="S" />
      <bpmn:task id="A"><bpmn:extensionElements><ebb:evidence command="aa" /></bpmn:extensionElements></bpmn:task>
      <bpmn:task id="B"><bpmn:extensionElements><ebb:evidence command="bb" /></bpmn:extensionElements></bpmn:task>
      <bpmn:sequenceFlow id="f1" sourceRef="S" targetRef="A" /><bpmn:sequenceFlow id="f2" sourceRef="A" targetRef="B" />
      </bpmn:process></bpmn:definitions>`;
    const session = ['aa', 'bb', 'aa', 'aa']
      .map((command, index) => use(String(index), 'Bash', { command }))
      .concat('{cortada')
      .join('\n');
    const { output } = await compareSession(xml, session, { repeat: false });
    expect(output).toContain('1 linha(s) ilegível(is)');
    expect(output).toContain('"A" fora de hora na ação 3 às 10:05 (UTC) e mais 1 vez(es)');
    expect(output).toContain('o diagrama já tinha terminado');
  });

  it('sai com zero quando a sessão seguiu', async () => {
    const session = `${use('1', 'Edit', { file_path: 'a.ts' })}\n`;
    const result = await compareSession(await example('entrega-com-agentes.bpmn'), session);
    expect(result.exitCode).toBe(0);
    expect(result.output).toContain('✓ a sessão seguiu o diagrama');
  });
});
