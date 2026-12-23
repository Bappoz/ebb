import type { FlowNode, LoopCharacteristics, ProcessModel } from '@bpmn-flow/core';

/** Com zero itens, ou a condição já falsa, o motor pula a atividade inteira. */
export function maySkip(loop: LoopCharacteristics | undefined): boolean {
  if (!loop) return false;
  if (loop.kind === 'standard') return loop.testBefore === true;
  return !(Number(loop.cardinality) >= 1);
}

/**
 * O processo como grafo simples de "depois de X pode vir Y".
 *
 * Subprocesso entra achatado: entrar nele leva aos inícios de dentro, e o fim
 * de dentro leva a quem vem depois dele. Evento de borda é um caminho que sai
 * da atividade em que está preso.
 */
export class Routes {
  readonly nodes = new Map<string, FlowNode>();
  private readonly next = new Map<string, Set<string>>();
  private readonly escapes = new Map<string, string[]>();
  readonly starts: string[];

  constructor(process: ProcessModel) {
    this.starts = this.add(process, [], []);
  }

  /**
   * Acrescenta um escopo e devolve os nós por onde ele começa. `around` são os
   * eventos de borda dos subprocessos em volta: podem disparar a qualquer
   * momento, com o de dentro pela metade.
   */
  private add(process: ProcessModel, exits: string[], around: string[]): string[] {
    const target = new Map(process.sequenceFlows.map((flow) => [flow.id, flow.targetRef]));
    for (const node of process.flowNodes) this.nodes.set(node.id, node);
    const boundaries = new Map<string, string[]>();
    for (const node of process.flowNodes) {
      if (node.kind !== 'boundaryEvent' || !node.attachedToRef) continue;
      boundaries.set(node.attachedToRef, [...(boundaries.get(node.attachedToRef) ?? []), node.id]);
    }
    for (const node of process.flowNodes) {
      const after = node.outgoing.flatMap((id) => target.get(id) ?? []);
      const following = after.length > 0 ? after : exits;
      const escapes = [...(boundaries.get(node.id) ?? []), ...around];
      this.escapes.set(node.id, escapes);
      if (node.process && node.process.flowNodes.length > 0) {
        this.link(node.id, this.add(node.process, following, escapes));
        if (maySkip(node.loop)) this.link(node.id, following);
      } else {
        this.link(node.id, following);
      }
      this.link(node.id, escapes);
    }
    return process.flowNodes
      .filter((node) => node.incoming.length === 0 && node.kind !== 'boundaryEvent')
      .map((node) => node.id);
  }

  private link(from: string, to: string[]): void {
    const known = this.next.get(from) ?? new Set<string>();
    for (const id of to) known.add(id);
    this.next.set(from, known);
  }

  after(id: string): string[] {
    return [...(this.next.get(id) ?? [])];
  }

  /**
   * O caminho mais curto de um dos nós `from` até `to` sem passar por um nó
   * que `blocked` recusa. `from` faz parte do caminho e não é testado.
   *
   * De um nó recusado ainda se sai por evento de borda: uma aprovação com
   * prazo que vence segue em frente sem ninguém ter aprovado.
   */
  path(
    from: string[],
    to: string,
    blocked: (node: FlowNode) => boolean = () => false,
  ): string[] | undefined {
    const cameFrom = new Map<string, string | undefined>();
    const queue: string[] = [];
    const visit = (id: string, origin: string): boolean => {
      if (cameFrom.has(id) && id !== to) return false;
      if (id === to) {
        cameFrom.set(`${to}#end`, origin);
        return true;
      }
      cameFrom.set(id, origin);
      queue.push(id);
      return false;
    };
    const build = (): string[] => {
      const route = [to];
      let at = cameFrom.get(`${to}#end`);
      while (at !== undefined) {
        route.unshift(at);
        at = cameFrom.get(at);
      }
      return route;
    };

    for (const id of from) {
      cameFrom.set(id, undefined);
      queue.push(id);
    }
    for (let id = queue.shift(); id !== undefined; id = queue.shift()) {
      const node = this.nodes.get(id);
      const stopped = node !== undefined && !from.includes(id) && blocked(node);
      const following = stopped ? (this.escapes.get(id) ?? []) : this.after(id);
      for (const next of following) if (visit(next, id)) return build();
    }
    return undefined;
  }
}
