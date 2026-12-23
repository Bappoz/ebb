import type { ExtensionElement, FlowNode, ProcessModel } from '@bpmn-flow/core';

/** Tipo de job de toda atividade de agente: um worker só atende todas. */
export const AGENT_JOB = 'agent';

/** Prefixo das variáveis com o registro das execuções, uma por atividade. */
export const AGENT_VARIABLE = 'agent_';

/** `external`: o que o agente faz sai do repositório e não dá para desfazer. */
export type AgentEffect = 'none' | 'external';

export type OutputType = 'string' | 'number' | 'boolean';

export interface AgentOutput {
  name: string;
  type: OutputType;
  description?: string;
}

/** O que `ebb:agent` declara numa atividade. */
export interface AgentSpec {
  nodeId: string;
  name: string;
  prompt: string;
  /** Quem treinou o modelo: `anthropic`, `openai`, `google`... É o que torna uma revisão independente. */
  family?: string;
  model?: string;
  /** Ferramentas liberadas. Vazio é só leitura. */
  tools: string[];
  effect: AgentEffect;
  /** Ids das atividades cujo resultado este agente revisa. */
  reviews: string[];
  /** Quantas vezes a atividade pode rodar na mesma instância. */
  maxRuns?: number;
  /** Teto de gasto de uma execução, em dólares. */
  budget?: number;
  /** Teto de tempo de uma execução, em segundos. */
  timeout?: number;
  outputs: AgentOutput[];
}

/** O que conta, numa sessão gravada, como a atividade ter acontecido. */
export interface EvidenceRule {
  /** Nome da ferramenta; `User` é uma mensagem da pessoa. */
  tool?: RegExp;
  command?: RegExp;
  path?: RegExp;
  text?: RegExp;
  result?: 'ok' | 'error';
}

export interface SpecProblem {
  nodeId: string;
  message: string;
}

export interface ProcessAgents {
  agents: Map<string, AgentSpec>;
  evidence: Map<string, EvidenceRule[]>;
  /** O que está escrito errado no diagrama. Nada aqui é ignorado em silêncio. */
  problems: SpecProblem[];
}

const AGENT_ATTRIBUTES: ReadonlySet<string> = new Set([
  'family',
  'model',
  'tools',
  'effect',
  'reviews',
  'maxRuns',
  'budget',
  'timeout',
]);
const EVIDENCE_ATTRIBUTES: ReadonlySet<string> = new Set([
  'tool',
  'command',
  'path',
  'text',
  'result',
]);
const OUTPUT_TYPES: ReadonlySet<string> = new Set(['string', 'number', 'boolean']);

/** Lista separada por espaço ou vírgula, como as ferramentas de linha de comando aceitam. */
function words(value: string | undefined): string[] {
  return (value ?? '').split(/[\s,]+/).filter((word) => word !== '');
}

/** Todos os nós, inclusive os de dentro de subprocessos. */
export function allNodes(process: ProcessModel): FlowNode[] {
  return process.flowNodes.flatMap((node) =>
    node.process ? [node, ...allNodes(node.process)] : [node],
  );
}

/** Lê os agentes e as evidências de um processo. */
export function readProcess(process: ProcessModel): ProcessAgents {
  const result: ProcessAgents = { agents: new Map(), evidence: new Map(), problems: [] };
  for (const node of allNodes(process)) {
    const report = (message: string): void => {
      result.problems.push({ nodeId: node.id, message });
    };
    const extensions = node.extensions ?? [];
    const declared = extensions.filter((extension) => extension.type === 'ebb:agent');
    if (declared.length > 1) report('declara mais de um ebb:agent.');
    if (declared[0]) result.agents.set(node.id, readAgent(node, declared[0], report));

    const rules = extensions
      .filter((extension) => extension.type === 'ebb:evidence')
      .map((extension) => readEvidence(extension, report))
      .filter((rule) => rule !== undefined);
    if (rules.length > 0) result.evidence.set(node.id, rules);
  }
  return result;
}

type Report = (message: string) => void;

/** Atributo desconhecido é quase sempre erro de digitação, e `maxRun="3"` ignorado é um laço sem fim. */
function reportUnknown(
  extension: ExtensionElement,
  known: ReadonlySet<string>,
  report: Report,
): void {
  for (const name of Object.keys(extension.attributes)) {
    if (!known.has(name)) report(`${extension.type} não conhece o atributo "${name}".`);
  }
}

function readAgent(node: FlowNode, extension: ExtensionElement, report: Report): AgentSpec {
  const { attributes, children } = extension;
  reportUnknown(extension, AGENT_ATTRIBUTES, report);

  const positive = (name: string, integer: boolean): number | undefined => {
    const raw = attributes[name];
    if (raw === undefined) return undefined;
    const value = Number(raw);
    if (Number.isFinite(value) && value > 0 && (!integer || Number.isInteger(value))) return value;
    report(`${name}="${raw}" tem de ser um ${integer ? 'inteiro' : 'número'} maior que zero.`);
    return undefined;
  };

  const prompt = children.find((child) => child.type === 'ebb:prompt')?.text ?? '';
  if (prompt === '') report('não diz o que o agente deve fazer: falta ebb:prompt.');

  const effect = attributes.effect ?? 'none';
  if (effect !== 'none' && effect !== 'external') {
    report(`effect="${effect}" não existe: use "none" ou "external".`);
  }

  const spec: AgentSpec = {
    nodeId: node.id,
    name: node.name ?? node.id,
    prompt,
    tools: words(attributes.tools),
    // Um valor desconhecido conta como o mais restrito dos dois.
    effect: effect === 'none' ? 'none' : 'external',
    reviews: words(attributes.reviews),
    outputs: children
      .filter((child) => child.type === 'ebb:output')
      .flatMap((child) => readOutputSpec(child, report)),
  };
  const family = attributes.family?.trim().toLowerCase();
  if (family) spec.family = family;
  const model = attributes.model?.trim();
  if (model) spec.model = model;
  const maxRuns = positive('maxRuns', true);
  if (maxRuns !== undefined) spec.maxRuns = maxRuns;
  const budget = positive('budget', false);
  if (budget !== undefined) spec.budget = budget;
  const timeout = positive('timeout', false);
  if (timeout !== undefined) spec.timeout = timeout;
  return spec;
}

function readOutputSpec(extension: ExtensionElement, report: Report): AgentOutput[] {
  const name = extension.attributes.name?.trim() ?? '';
  const type = extension.attributes.type ?? 'string';
  // O nome vira variável de processo, e uma condição só enxerga identificadores.
  if (!/^[A-Za-z_]\w*$/.test(name)) {
    report(`ebb:output com nome inválido: "${name}".`);
    return [];
  }
  if (name.startsWith(AGENT_VARIABLE)) {
    report(`ebb:output "${name}": nomes com "${AGENT_VARIABLE}" guardam o registro das execuções.`);
    return [];
  }
  if (!OUTPUT_TYPES.has(type)) {
    report(`ebb:output "${name}" com tipo desconhecido: "${type}".`);
    return [];
  }
  return [
    {
      name,
      type: type as OutputType,
      ...(extension.text ? { description: extension.text } : {}),
    },
  ];
}

function readEvidence(extension: ExtensionElement, report: Report): EvidenceRule | undefined {
  reportUnknown(extension, EVIDENCE_ATTRIBUTES, report);
  const { attributes } = extension;
  const rule: EvidenceRule = {};
  const pattern = (name: 'tool' | 'command' | 'path' | 'text', whole: boolean): void => {
    const source = attributes[name];
    if (source === undefined) return;
    try {
      rule[name] = new RegExp(whole ? `^(?:${source})$` : source, name === 'text' ? 'iu' : 'u');
    } catch {
      report(`ebb:evidence com expressão inválida em ${name}: "${source}".`);
    }
  };
  pattern('tool', true);
  pattern('command', false);
  pattern('path', false);
  pattern('text', false);
  if (attributes.result === 'ok' || attributes.result === 'error') rule.result = attributes.result;
  else if (attributes.result !== undefined) {
    report(`result="${attributes.result}" não existe: use "ok" ou "error".`);
  }
  if (!rule.tool && !rule.command && !rule.path && !rule.text) {
    report('ebb:evidence precisa de tool, command, path ou text.');
    return undefined;
  }
  return rule;
}
