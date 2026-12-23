import { executableProcess, parseBpmn, type ProcessModel } from '@bpmn-flow/core';
import {
  checkAgents,
  conform,
  readProcess,
  readSession,
  type Conformance,
  type Session,
} from '@ebb/agents';
import EXAMPLE from '../../../examples/entrega-com-agentes.bpmn?raw';
import { Board } from './board.js';
import { readLayout, type Layout } from './diagram.js';
import { playback, type Moment } from './playback.js';
import { CAREFUL, HURRIED } from './samples.js';
import { ENGLISH_ACTIONS, ENGLISH_NAMES, text, type Language } from './text.js';
import './style.css';

function find<T extends HTMLElement>(id: string, type: new () => T): T {
  const element = document.getElementById(id);
  if (!(element instanceof type)) throw new Error(`#${id} ausente do index.html.`);
  return element;
}
const slider = find('position', HTMLInputElement);
const play = find('play', HTMLButtonElement);
const ticks = find('ticks', HTMLCanvasElement);
const container = find('board', HTMLDivElement);
const list = find('deviations', HTMLOListElement);
const breaks = [...document.querySelectorAll<HTMLInputElement>('#breaks input')];
const still = matchMedia('(prefers-reduced-motion: reduce)').matches;

/** Quanto dura uma ação na tela: as que contam para o desenho ficam mais tempo. */
const PASSING = 160;
const STOPPING = 1_150;

let language: Language = (
  new URLSearchParams(location.search).get('lang') ?? navigator.language
).startsWith('pt')
  ? 'pt'
  : 'en';
let xml = EXAMPLE;
let own = false;
let sessionText = HURRIED;

/** As sessões inventadas também mudam de idioma na tela; a de alguém fica como veio. */
const said = (line: string): string =>
  language === 'en' && [CAREFUL, HURRIED].includes(sessionText)
    ? (ENGLISH_ACTIONS[line] ?? line)
    : line;

interface Scene {
  process: ProcessModel;
  layout: Layout;
  board: Board;
  /** Ausentes quando o diagrama não tem evidência ou foi recusado. */
  session?: Session;
  result?: Conformance;
  moments: Moment[];
}
let scene: Scene | undefined;
let position = 0;
let timer: number | undefined;

const words = (): (typeof text)[Language] => text[language];
const translate = (name: string): string =>
  language === 'en' && !own ? (ENGLISH_NAMES[name] ?? name) : name;
function nameOf(id: string): string {
  const node = scene?.process.flowNodes.find((candidate) => candidate.id === id);
  return translate(node?.name ?? id);
}

/** O exemplo com os estragos escolhidos. */
function damaged(): string {
  let result = xml;
  for (const { checked, value } of breaks) {
    if (!checked) continue;
    if (value === 'family') {
      result = result.replace('family="openai" reviews', 'family="anthropic" reviews');
    } else if (value === 'loop') {
      result = result.replace(/(family="anthropic" tools="Read Grep[^>]*?) maxRuns="\d+"/, '$1');
    } else {
      result = result
        .replace(
          '</bpmn:process>',
          '<bpmn:sequenceFlow id="f_urgente" name="urgente" sourceRef="RevisaoOk" targetRef="Publicar" /></bpmn:process>',
        )
        .replace(
          '</bpmndi:BPMNPlane>',
          `<bpmndi:BPMNEdge id="f_urgente_di" bpmnElement="f_urgente">
            <di:waypoint x="950" y="265" /><di:waypoint x="950" y="345" /><di:waypoint x="1470" y="345" /><di:waypoint x="1470" y="280" />
            <bpmndi:BPMNLabel><dc:Bounds x="1050" y="328" width="60" height="14" /></bpmndi:BPMNLabel></bpmndi:BPMNEdge></bpmndi:BPMNPlane>`,
        );
    }
  }
  return result;
}

function verdict(bad: boolean, title: string, body: string, items: HTMLElement[] = []): void {
  find('verdict-title', HTMLHeadingElement).textContent = title;
  find('verdict-text', HTMLParagraphElement).textContent = body;
  list.replaceChildren(...items);
  list.parentElement?.classList.toggle('bad', bad);
}

function item(title: string, detail: string, click: () => void): HTMLLIElement {
  const li = document.createElement('li');
  const button = document.createElement('button');
  button.type = 'button';
  const strong = document.createElement('strong');
  strong.textContent = title;
  const small = document.createElement('span');
  small.textContent = detail;
  button.append(strong, small);
  button.addEventListener('click', click);
  li.append(button);
  return li;
}

async function build(): Promise<void> {
  stop();
  const source = damaged();
  const process = executableProcess(await parseBpmn(source));
  const layout = readLayout(source);
  const { evidence } = readProcess(process);
  const board = new Board(container, process, layout, new Set(evidence.keys()), translate);
  scene = { process, layout, board, moments: [] };

  const issues = checkAgents(process).filter((issue) => issue.severity === 'error');
  if (issues.length > 0) {
    refuse(scene, issues);
  } else if (evidence.size === 0) {
    verdict(false, words().noEvidenceTitle, words().noEvidence);
  } else {
    compare(scene);
  }
  const ready = scene.moments.length > 0;
  slider.max = String(Math.max(0, scene.moments.length - 1));
  slider.disabled = play.disabled = !ready;
  document.body.classList.toggle('refused', !ready);
  if (ready) go(Math.min(position, scene.moments.length - 1), 0);
  else find('action', HTMLParagraphElement).textContent = '';
  paintTicks();
}

function refuse(target: Scene, issues: ReturnType<typeof checkAgents>): void {
  const { process, board } = target;
  const flow = (from: string, to: string): string | undefined =>
    process.sequenceFlows.find((f) => f.sourceRef === from && f.targetRef === to)?.id;
  const paths = issues.map((issue) => {
    const reviewed = readProcess(process).agents.get(issue.nodeId)?.reviews ?? [];
    return issue.path ?? [issue.nodeId, ...reviewed];
  });
  verdict(
    true,
    words().refused,
    words().refusedText,
    issues.map((issue, index) =>
      item(
        words().rules[issue.rule](nameOf(issue.nodeId)),
        issue.path ? issue.path.map(nameOf).join(' → ') : '',
        () => board.accuse([paths[index] ?? []], flow),
      ),
    ),
  );
  board.accuse(paths, flow);
}

function compare(target: Scene): void {
  const session = readSession(sessionText);
  const result = conform(target.process, session.events);
  const x = (id: string): number => target.layout.shapes.get(id)?.x ?? 0;
  target.session = session;
  target.result = result;
  target.moments = playback(target.process, session.events, result, x);

  const { deviations } = result;
  const pending =
    result.complete || result.pending.length === 0
      ? ''
      : words().unfinished(result.pending.map(nameOf));
  if (deviations.length === 0) {
    const total = session.events.length;
    verdict(false, words().good, words().goodText(total - result.unmatched, total) + pending);
    return;
  }
  verdict(
    true,
    words().bad(deviations.length),
    words().badText + pending,
    deviations.map((deviation) => {
      const index = deviation.events[0]?.index ?? 0;
      return item(
        words().outOfTurn(nameOf(deviation.nodeId), index + 1),
        words().expected(deviation.expected.map(nameOf)),
        () => {
          stop();
          go(index + 1, 0);
          container.scrollIntoView({ block: 'nearest', behavior: still ? 'auto' : 'smooth' });
        },
      );
    }),
  );
}

function go(next: number, travel: number): void {
  if (!scene) return;
  const moment = scene.moments[next];
  if (!moment) return;
  position = next;
  slider.value = String(next);
  scene.board.show(moment, travel);
  const { event } = moment;
  const total = scene.moments.length - 1;
  let line = words().before;
  if (event) {
    const what = said(event.command ?? event.text ?? event.paths[0] ?? '');
    line = [
      words().action(next, total),
      event.tool === 'User' ? words().person : event.tool,
      `${what.replace(/\s+/g, ' ').slice(0, 220)}${event.ok === false ? ` (${words().failed})` : ''}`,
    ].join(' · ');
  }
  find('action', HTMLParagraphElement).textContent = line;
  slider.setAttribute('aria-valuetext', line);
  label();
}

function matters(index: number): boolean {
  const moment = scene?.moments[index];
  return (
    moment !== undefined &&
    (moment.deviation !== undefined || moment.lamps !== scene?.moments[index - 1]?.lamps)
  );
}

function label(): void {
  const end = position >= Number(slider.max);
  play.textContent = timer !== undefined ? words().pause : end ? words().again : words().play;
}

function stop(): void {
  window.clearTimeout(timer);
  timer = undefined;
  label();
}

function advance(): void {
  if (!scene || position >= scene.moments.length - 1) return stop();
  const next = position + 1;
  const pause = matters(next) ? STOPPING : PASSING;
  timer = window.setTimeout(advance, pause);
  go(next, still ? 0 : pause * 0.7);
}

/** A fita: traço curto para o que não conta, longo para o que conta, vermelho para desvio. */
function paintTicks(): void {
  const ratio = Math.min(window.devicePixelRatio || 1, 2);
  const { width, height } = ticks.getBoundingClientRect();
  ticks.width = Math.round(width * ratio);
  ticks.height = Math.round(height * ratio);
  const c = ticks.getContext('2d');
  if (!c || !scene) return;
  c.scale(ratio, ratio);
  const last = Math.max(1, scene.moments.length - 1);
  const bar = Math.max(1.5, Math.min(6, (width / last) * 0.4));
  scene.moments.forEach((moment, index) => {
    if (index === 0) return;
    const danger = moment.deviation !== undefined;
    const tall = matters(index);
    c.fillStyle = danger ? '#ff5a3c' : tall ? '#f3edda' : '#7d9c8f';
    const size = danger ? height : tall ? height * 0.62 : height * 0.24;
    c.fillRect((index / last) * width - bar / 2, (height - size) / 2, danger ? bar + 1 : bar, size);
  });
}

function dress(): void {
  document.documentElement.lang = language === 'pt' ? 'pt-BR' : 'en';
  document.title = words().title;
  for (const element of document.querySelectorAll<HTMLElement>('[data-t]')) {
    const value = words()[element.dataset.t as keyof (typeof text)[Language]];
    if (typeof value === 'string') element.textContent = value;
  }
  const button = find('language', HTMLButtonElement);
  button.textContent = words().language;
  button.lang = language === 'pt' ? 'en' : 'pt-BR';
  slider.setAttribute('aria-label', words().position);
  container.setAttribute('aria-label', words().board);
}

function press(name: string | undefined): void {
  for (const button of document.querySelectorAll<HTMLButtonElement>('[data-session]')) {
    button.setAttribute('aria-pressed', String(button.dataset.session === name));
  }
}

/** Abre um arquivo e, se ele não servir, volta ao que estava na tela. */
async function open(input: HTMLInputElement, accept: (content: string) => () => void) {
  const file = input.files?.[0];
  input.value = '';
  if (!file) return;
  const undo = accept(await file.text());
  position = 0;
  try {
    await build();
  } catch (error) {
    undo();
    await build();
    const why = error instanceof Error ? error.message : '';
    const message =
      why === 'no-layout'
        ? words().noLayout
        : input.id === 'session-file'
          ? words().badFile
          : words().badDiagram;
    verdict(true, file.name, message);
  }
}

play.addEventListener('click', () => {
  if (timer !== undefined) return stop();
  if (position >= Number(slider.max)) go(0, 0);
  advance();
  label();
});
slider.addEventListener('input', () => {
  stop();
  go(Number(slider.value), 0);
});
for (const button of document.querySelectorAll<HTMLButtonElement>('[data-session]')) {
  button.addEventListener('click', () => {
    sessionText = button.dataset.session === 'careful' ? CAREFUL : HURRIED;
    for (const box of breaks) box.checked = false;
    press(button.dataset.session);
    position = 0;
    void build().then(() => {
      if (!still) play.click();
    });
  });
}
for (const box of breaks) box.addEventListener('change', () => void build());
find('session-file', HTMLInputElement).addEventListener('change', (event) => {
  void open(event.target as HTMLInputElement, (content) => {
    const previous = sessionText;
    sessionText = content;
    press(undefined);
    return () => {
      sessionText = previous;
    };
  });
});
find('diagram-file', HTMLInputElement).addEventListener('change', (event) => {
  void open(event.target as HTMLInputElement, (content) => {
    const previous = { xml, own };
    xml = content;
    own = true;
    for (const box of breaks) {
      box.checked = false;
      box.disabled = true;
    }
    return () => {
      ({ xml, own } = previous);
      for (const box of breaks) box.disabled = own;
    };
  });
});
find('language', HTMLButtonElement).addEventListener('click', () => {
  language = language === 'pt' ? 'en' : 'pt';
  dress();
  void build();
});
window.addEventListener('resize', paintTicks);

dress();
press('hurried');
void build().then(() => {
  position = 0;
  go(0, 0);
  if (!still) play.click();
});
