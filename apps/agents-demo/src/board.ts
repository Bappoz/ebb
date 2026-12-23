import type { ProcessModel } from '@bpmn-flow/core';
import type { Layout, Shape } from './diagram.js';
import type { Moment } from './playback.js';

const SVG = 'http://www.w3.org/2000/svg';

function draw<K extends keyof SVGElementTagNameMap>(
  tag: K,
  attributes: Record<string, string | number>,
  parent: SVGElement,
): SVGElementTagNameMap[K] {
  const element = document.createElementNS(SVG, tag);
  for (const [name, value] of Object.entries(attributes)) element.setAttribute(name, `${value}`);
  parent.append(element);
  return element;
}

/** Quebra um nome em linhas que cabem na placa. */
function lines(name: string, limit = 13): string[] {
  const result: string[] = [];
  for (const word of name.split(/\s+/)) {
    const last = result.at(-1);
    if (last !== undefined && `${last} ${word}`.length <= limit) {
      result[result.length - 1] = `${last} ${word}`;
    } else result.push(word);
  }
  return result.slice(0, 3);
}

/** O painel de sinalização: trilhos, placas e luzes desenhados a partir do BPMN. */
export class Board {
  private readonly tracks = new Map<string, SVGPathElement>();
  private readonly stations = new Map<string, SVGGElement>();
  private readonly train: SVGGElement;
  private trip = 0;

  constructor(
    private readonly container: HTMLElement,
    process: ProcessModel,
    private readonly layout: Layout,
    observed: ReadonlySet<string>,
    name: (name: string) => string,
  ) {
    const { x, y, width, height } = layout.box;
    const svg = document.createElementNS(SVG, 'svg');
    svg.setAttribute('viewBox', `${x} ${y} ${width} ${height}`);
    const rails = draw('g', {}, svg);
    const plates = draw('g', {}, svg);
    const names = draw('g', {}, svg);
    this.train = draw('g', { class: 'train', visibility: 'hidden' }, svg);
    draw('rect', { x: -17, y: -8, width: 34, height: 16, rx: 5 }, this.train);

    for (const flow of process.sequenceFlows) {
      const edge = layout.edges.get(flow.id);
      if (!edge || edge.points.length < 2) continue;
      const d = `M${edge.points.map(([px, py]) => `${px} ${py}`).join('L')}`;
      this.tracks.set(flow.id, draw('path', { d, class: 'track' }, rails));
      if (flow.name) {
        const [[ax, ay] = [0, 0], [bx, by] = [0, 0]] = edge.points;
        // No trecho deitado, o nome vai no meio dele; senão, onde o arquivo mandou.
        const flat = edge.points.length === 2 && ay === by;
        const at =
          flat || !edge.label
            ? { x: (ax + bx) / 2, y: (ay + by) / 2 - 10 }
            : { x: edge.label.x, y: edge.label.y + 8 };
        const label = draw('text', { x: at.x, y: at.y, class: 'small' }, names);
        if (!flat && edge.label) label.style.textAnchor = 'start';
        label.textContent = name(flow.name);
      }
    }
    for (const node of process.flowNodes) {
      const shape = layout.shapes.get(node.id);
      if (!shape) continue;
      const group = draw('g', { class: observed.has(node.id) ? 'seen' : 'silent' }, plates);
      this.stations.set(node.id, group);
      this.plate(group, shape, node.kind, name(node.name ?? node.id), observed.has(node.id));
    }
    container.replaceChildren(svg);
  }

  private plate(
    group: SVGGElement,
    { x, y, width, height }: Shape,
    kind: string,
    name: string,
    observed: boolean,
  ): void {
    const [cx, cy] = [x + width / 2, y + height / 2];
    if (kind.endsWith('Gateway')) {
      const r = width / 2;
      const d = `M${cx} ${cy - r}L${cx + r} ${cy}L${cx} ${cy + r}L${cx - r} ${cy}Z`;
      draw('path', { d, class: 'plate' }, group);
    } else if (kind.endsWith('Event')) {
      draw('circle', { cx, cy, r: width / 2, class: 'plate' }, group);
    } else {
      draw('rect', { x, y, width, height, rx: 4, class: 'plate' }, group);
      const parts = lines(name);
      const middle = cy + (observed ? 12 : 0);
      parts.forEach((part, index) => {
        const label = draw(
          'text',
          { x: cx, y: middle + 6 + (index - (parts.length - 1) / 2) * 19 },
          group,
        );
        label.textContent = part;
      });
      if (observed) draw('circle', { cx, cy: y, r: 13, class: 'lamp' }, group);
      return;
    }
    if (name === '') return;
    // O nome de desvio e evento fica do lado em que o arquivo o pôs: em cima ou embaixo.
    const below = kind.endsWith('Event') || this.hasTrackAbove(cx, y);
    const label = draw(
      'text',
      { x: cx, y: below ? y + height + 22 : y - 12, class: 'small' },
      group,
    );
    label.textContent = name;
  }

  private hasTrackAbove(x: number, top: number): boolean {
    return [...this.layout.edges.values()].some(({ points }) =>
      points.some(([px, py], index) => {
        const [qx, qy] = points[index + 1] ?? [Number.NaN, Number.NaN];
        return px === x && qx === x && Math.min(py, qy) < top - 5;
      }),
    );
  }

  /** Acende o momento. Com `travel`, o trem percorre o caminho até a atividade. */
  show(moment: Moment, travel: number): void {
    this.trip += 1;
    this.clearBroken();
    for (const [id, group] of this.stations) {
      const lamp = moment.lamps.get(id);
      if (lamp) group.dataset.lamp = lamp;
      else delete group.dataset.lamp;
    }
    for (const [id, track] of this.tracks) {
      track.classList.toggle('lit', moment.route.includes(id));
    }
    const target = moment.at ? this.layout.shapes.get(moment.at) : undefined;
    // No desvio, o que interessa ver é a atividade fora de hora, não onde o trem parou.
    const [danger] = [...moment.lamps].find(([, lamp]) => lamp === 'danger') ?? [];
    const focus = (danger ? this.layout.shapes.get(danger) : undefined) ?? target;
    if (focus) this.follow(focus);
    if (!target) {
      this.train.setAttribute('visibility', 'hidden');
      return;
    }
    this.train.setAttribute('visibility', 'visible');
    const parked = [target.x + target.width / 2, target.y + target.height + 14] as const;
    const paths = moment.route.flatMap((id) => this.tracks.get(id) ?? []);
    if (travel <= 0 || paths.length === 0) {
      this.place(...parked, 0);
      return;
    }
    this.run(paths, travel, () => this.place(...parked, 0));
  }

  private place(x: number, y: number, angle: number): void {
    this.train.setAttribute('transform', `translate(${x} ${y}) rotate(${angle})`);
  }

  private run(paths: SVGPathElement[], duration: number, done: () => void): void {
    const { trip } = this;
    const lengths = paths.map((path) => path.getTotalLength());
    const total = lengths.reduce((sum, length) => sum + length, 0);
    const started = performance.now();
    const frame = (now: number): void => {
      if (trip !== this.trip) return;
      const progress = Math.min(1, (now - started) / duration);
      if (progress === 1) return done();
      let left = total * progress;
      let index = 0;
      while (index < paths.length - 1 && left > (lengths[index] ?? 0)) {
        left -= lengths[index] ?? 0;
        index += 1;
      }
      const path = paths[index]!;
      const here = path.getPointAtLength(left);
      const ahead = path.getPointAtLength(left + 2);
      const angle = (Math.atan2(ahead.y - here.y, ahead.x - here.x) * 180) / Math.PI;
      this.place(here.x, here.y, angle);
      requestAnimationFrame(frame);
    };
    requestAnimationFrame(frame);
  }

  /** Em tela estreita o painel rola de lado para acompanhar o trem. */
  private follow(shape: Shape): void {
    const { container, layout } = this;
    if (container.scrollWidth <= container.clientWidth) return;
    const scale = container.scrollWidth / layout.box.width;
    const center = (shape.x + shape.width / 2 - layout.box.x) * scale;
    container.scrollTo({ left: center - container.clientWidth / 2, behavior: 'smooth' });
  }

  private clearBroken(): void {
    for (const element of [...this.tracks.values(), ...this.stations.values()]) {
      element.classList.remove('broken');
    }
  }

  /** Mostra, em vermelho, os caminhos que fazem o desenho ser recusado. */
  accuse(nodes: string[][], flows: (from: string, to: string) => string | undefined): void {
    this.clearBroken();
    for (const path of nodes) {
      path.forEach((id, index) => {
        this.stations.get(id)?.classList.add('broken');
        const next = path[index + 1];
        const flow = next === undefined ? undefined : flows(id, next);
        if (flow) this.tracks.get(flow)?.classList.add('broken');
      });
    }
    const last = nodes[0]?.at(-1);
    const shape = last ? this.layout.shapes.get(last) : undefined;
    if (shape) this.follow(shape);
  }
}
