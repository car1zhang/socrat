import type { Edge, PublicNode } from "@socrat/shared";

/**
 * Layered DAG layout, flowing top → down: layer = longest path from the
 * roots (roots in the top row, the consolidation finale at the bottom);
 * within-layer (horizontal) order is settled with a few barycenter-of-
 * parents passes to cheaply reduce crossings.
 */

export const NODE_W = 168;
export const NODE_H = 56;
export const CAPSULE_W = 118;
export const CAPSULE_H = 62;
const GAP_X = 44; // between siblings in a row
const GAP_Y = 88; // between layers
const PAD = 40;

export interface LaidNode {
  node: PublicNode;
  x: number;
  y: number;
  w: number;
  h: number;
  layer: number;
}

export interface LaidEdge {
  fromId: string;
  toId: string;
  path: string;
}

export interface DagLayout {
  nodes: LaidNode[];
  edges: LaidEdge[];
  width: number;
  height: number;
}

export function layoutDag(nodes: PublicNode[], edges: Edge[]): DagLayout {
  if (nodes.length === 0) return { nodes: [], edges: [], width: 0, height: 0 };

  const ids = new Set(nodes.map((n) => n.id));
  const validEdges = edges.filter((e) => ids.has(e.fromId) && ids.has(e.toId));

  const parents = new Map<string, string[]>();
  const children = new Map<string, string[]>();
  for (const n of nodes) {
    parents.set(n.id, []);
    children.set(n.id, []);
  }
  for (const e of validEdges) {
    parents.get(e.toId)?.push(e.fromId);
    children.get(e.fromId)?.push(e.toId);
  }

  // longest path from roots via Kahn's algorithm
  const layer = new Map<string, number>();
  const indegree = new Map<string, number>();
  const queue: string[] = [];
  for (const n of nodes) {
    const d = parents.get(n.id)?.length ?? 0;
    indegree.set(n.id, d);
    layer.set(n.id, 0);
    if (d === 0) queue.push(n.id);
  }
  let head = 0;
  while (head < queue.length) {
    const id = queue[head++]!;
    const l = layer.get(id) ?? 0;
    for (const c of children.get(id) ?? []) {
      layer.set(c, Math.max(layer.get(c) ?? 0, l + 1));
      const d = (indegree.get(c) ?? 1) - 1;
      indegree.set(c, d);
      if (d === 0) queue.push(c);
    }
  }
  // any nodes not reached (shouldn't happen in a valid DAG) stay at layer 0

  // group by layer, initial order by recommendedOrder
  const byLayer = new Map<number, PublicNode[]>();
  for (const n of nodes) {
    const l = layer.get(n.id) ?? 0;
    const arr = byLayer.get(l) ?? [];
    arr.push(n);
    byLayer.set(l, arr);
  }
  const maxLayer = Math.max(...Array.from(byLayer.keys()));
  const layers: PublicNode[][] = [];
  for (let l = 0; l <= maxLayer; l++) {
    const arr = byLayer.get(l) ?? [];
    arr.sort(
      (a, b) =>
        (a.recommendedOrder ?? Number.MAX_SAFE_INTEGER) -
        (b.recommendedOrder ?? Number.MAX_SAFE_INTEGER),
    );
    layers.push(arr);
  }

  // barycenter-of-parents ordering passes, left to right
  const orderIndex = new Map<string, number>();
  const reindex = (arr: PublicNode[]) =>
    arr.forEach((n, i) => orderIndex.set(n.id, i));
  layers.forEach(reindex);
  for (let pass = 0; pass < 2; pass++) {
    for (let l = 1; l <= maxLayer; l++) {
      const arr = layers[l]!;
      const bary = new Map<string, number>();
      for (const n of arr) {
        const ps = parents.get(n.id) ?? [];
        const scores = ps
          .map((p) => orderIndex.get(p))
          .filter((v): v is number => v !== undefined);
        bary.set(
          n.id,
          scores.length > 0
            ? scores.reduce((a, b) => a + b, 0) / scores.length
            : orderIndex.get(n.id) ?? 0,
        );
      }
      arr.sort((a, b) => (bary.get(a.id) ?? 0) - (bary.get(b.id) ?? 0));
      reindex(arr);
    }
  }

  // positions: rows top → down, each row horizontally centered
  const dims = (n: PublicNode) =>
    n.kind === "consolidation"
      ? { w: CAPSULE_W, h: CAPSULE_H }
      : { w: NODE_W, h: NODE_H };
  const rowWidth = (arr: PublicNode[]) =>
    arr.reduce((sum, n) => sum + dims(n).w, 0) + GAP_X * Math.max(0, arr.length - 1);
  const widest = Math.max(...layers.map(rowWidth));

  const laid = new Map<string, LaidNode>();
  const out: LaidNode[] = [];
  let y = PAD;
  layers.forEach((arr, l) => {
    const rowH = Math.max(NODE_H, ...arr.map((n) => dims(n).h));
    let x = PAD + (widest - rowWidth(arr)) / 2;
    for (const n of arr) {
      const { w, h } = dims(n);
      const ln: LaidNode = {
        node: n,
        x,
        y: y + (rowH - h) / 2,
        w,
        h,
        layer: l,
      };
      laid.set(n.id, ln);
      out.push(ln);
      x += w + GAP_X;
    }
    y += rowH + GAP_Y;
  });
  const height = y - GAP_Y + PAD;

  const laidEdges: LaidEdge[] = validEdges.flatMap((e) => {
    const from = laid.get(e.fromId);
    const to = laid.get(e.toId);
    if (!from || !to) return [];
    // bottom center of the prerequisite → top center of the dependent
    const x1 = from.x + from.w / 2;
    const y1 = from.y + from.h;
    const x2 = to.x + to.w / 2;
    const y2 = to.y;
    const mid = y1 + (y2 - y1) / 2;
    return [
      {
        fromId: e.fromId,
        toId: e.toId,
        path: `M ${x1} ${y1} C ${x1} ${mid}, ${x2} ${mid}, ${x2} ${y2}`,
      },
    ];
  });

  return {
    nodes: out,
    edges: laidEdges,
    width: PAD * 2 + widest,
    height,
  };
}
