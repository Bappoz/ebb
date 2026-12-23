/** O desenho de um BPMN: só posições. O significado vem do `@bpmn-flow/core`. */
export interface Shape {
  id: string;
  x: number;
  y: number;
  width: number;
  height: number;
}
export interface Edge {
  id: string;
  points: [number, number][];
  label?: { x: number; y: number };
}
export interface Layout {
  shapes: Map<string, Shape>;
  edges: Map<string, Edge>;
  box: { x: number; y: number; width: number; height: number };
}

const DI = 'http://www.omg.org/spec/BPMN/20100524/DI';
const DC = 'http://www.omg.org/spec/DD/20100524/DC';
const DD = 'http://www.omg.org/spec/DD/20100524/DI';

function numbers(element: Element, ...names: string[]): number[] {
  return names.map((name) => Number(element.getAttribute(name)) || 0);
}

/** Lê as posições com o parser do navegador. */
export function readLayout(xml: string): Layout {
  const document = new DOMParser().parseFromString(xml, 'application/xml');
  const shapes = new Map<string, Shape>();
  const edges = new Map<string, Edge>();
  for (const element of document.getElementsByTagNameNS(DI, 'BPMNShape')) {
    const id = element.getAttribute('bpmnElement');
    const bounds = [...element.children].find((child) => child.namespaceURI === DC);
    if (!id || !bounds) continue;
    const [x = 0, y = 0, width = 0, height = 0] = numbers(bounds, 'x', 'y', 'width', 'height');
    shapes.set(id, { id, x, y, width, height });
  }
  for (const element of document.getElementsByTagNameNS(DI, 'BPMNEdge')) {
    const id = element.getAttribute('bpmnElement');
    if (!id) continue;
    const points = [...element.getElementsByTagNameNS(DD, 'waypoint')].map(
      (point): [number, number] => {
        const [x = 0, y = 0] = numbers(point, 'x', 'y');
        return [x, y];
      },
    );
    const label = element.getElementsByTagNameNS(DC, 'Bounds')[0];
    const [lx = 0, ly = 0] = label ? numbers(label, 'x', 'y') : [];
    edges.set(id, { id, points, ...(label ? { label: { x: lx, y: ly } } : {}) });
  }
  if (shapes.size === 0) throw new Error('no-layout');

  const xs = [...shapes.values()].flatMap((s) => [s.x, s.x + s.width]);
  const ys = [...shapes.values()].flatMap((s) => [s.y, s.y + s.height]);
  for (const edge of edges.values()) {
    for (const [x, y] of edge.points) {
      xs.push(x);
      ys.push(y);
    }
  }
  const [left, top] = [Math.min(...xs) - 72, Math.min(...ys) - 44];
  return {
    shapes,
    edges,
    box: {
      x: left,
      y: top,
      width: Math.max(...xs) + 72 - left,
      height: Math.max(...ys) + 40 - top,
    },
  };
}
