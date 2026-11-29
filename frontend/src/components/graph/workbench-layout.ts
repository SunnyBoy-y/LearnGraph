import type { Edge } from "@xyflow/react";
import type { KnowledgeNode } from "./knowledge-graph";
import { buildStructuralTreeHierarchy } from "./knowledge-graph-layout";

export type GraphPoint = { x: number; y: number };
export type CardBox = GraphPoint & { width: number; height: number; column: number; row: number };
export type WorkbenchView = "route" | "relations" | "catalog";
export type StructuralNode = { id: string; root: boolean; type: string };
export type RelationCategory = "prerequisite" | "contains" | "association";

export const CARD = { width: 224, goalWidth: 248, height: 146, column: 346, row: 184 };
export const EDGE_CORNER_RADIUS = 10;

const TREE_ROW_GAP = 22;
const TREE_BAND_GAP = 34;
const TREE_LEVEL_GAP = 82;
const TREE_ROOT_GAP = 38;

export function classifyRelation(edge: Pick<Edge, "data">): RelationCategory {
  const relation = edge.data?.relation;
  if (relation === "prerequisite") return "prerequisite";
  if (relation === "contains") return "contains";
  return "association";
}

export function filterWorkbenchEdges(
  edges: Edge[],
  view: WorkbenchView,
  options?: {
    activeNodeIds?: ReadonlySet<string>;
    showAllRelations?: boolean;
    planEdgeIds?: ReadonlySet<string>;
  },
): Edge[] {
  if (view === "catalog") return [];
  if (view === "relations" || options?.showAllRelations) return edges;
  const active = options?.activeNodeIds;
  const planEdgeIds = options?.planEdgeIds;
  return edges.filter((edge) => {
    if (planEdgeIds?.has(edge.id)) return true;
    const category = classifyRelation(edge);
    if (category === "prerequisite" || category === "contains") return true;
    return Boolean(active && (active.has(edge.source) || active.has(edge.target)));
  });
}

export function structuralNodes(nodes: KnowledgeNode[]): StructuralNode[] {
  const explicit = nodes.find((node) => node.data.nodeType === "root") ?? nodes.find((node) => node.data.root);
  return nodes.map((node) => ({ id: node.id, root: node.id === explicit?.id, type: node.data.nodeType ?? "concept" }));
}

export function graphBounds(boxes: Iterable<Pick<CardBox, "x" | "y" | "width" | "height">>) {
  let x = Infinity, y = Infinity, right = -Infinity, bottom = -Infinity;
  for (const box of boxes) {
    x = Math.min(x, box.x); y = Math.min(y, box.y);
    right = Math.max(right, box.x + box.width); bottom = Math.max(bottom, box.y + box.height);
  }
  return Number.isFinite(x) ? { x, y, width: right - x, height: bottom - y } : undefined;
}

// Condense cycles into one stage; longest paths on the resulting DAG account
// for all prerequisites, not just the first parent. Other relations never rank cards.
export function prerequisiteStages(ids: string[], edges: Edge[]) {
  const outgoing = new Map(ids.map((id) => [id, new Set<string>()]));
  const incoming = new Map(ids.map((id) => [id, new Set<string>()]));
  for (const edge of edges) {
    if (edge.data?.relation === "prerequisite" && outgoing.has(edge.source) && incoming.has(edge.target)) {
      outgoing.get(edge.source)!.add(edge.target);
      incoming.get(edge.target)!.add(edge.source);
    }
  }
  const visited = new Set<string>();
  const finish: string[] = [];
  for (const id of ids) {
    const stack: [string, boolean][] = [[id, false]];
    while (stack.length) {
      const [next, exit] = stack.pop()!;
      if (exit) { finish.push(next); continue; }
      if (visited.has(next)) continue;
      visited.add(next);
      stack.push([next, true]);
      for (const child of outgoing.get(next)!) stack.push([child, false]);
    }
  }
  const component = new Map<string, number>();
  const members: string[][] = [];
  for (const id of finish.reverse()) {
    if (component.has(id)) continue;
    const index = members.length;
    const group: string[] = [];
    const pending = [id];
    component.set(id, index);
    for (let i = 0; i < pending.length; i++) {
      const next = pending[i];
      group.push(next);
      for (const parent of incoming.get(next)!) {
        if (!component.has(parent)) {
          component.set(parent, index);
          pending.push(parent);
        }
      }
    }
    members.push(group);
  }
  const ranks = members.map(() => 0);
  for (const [index, group] of members.entries()) {
    for (const id of group) {
      for (const child of outgoing.get(id)!) {
        const to = component.get(child)!;
        if (to !== index) ranks[to] = Math.max(ranks[to], ranks[index] + 1);
      }
    }
  }
  return new Map(ids.map((id) => [id, ranks[component.get(id)!]]));
}

/** Order nodes within each column using weighted barycenter sweeps + adjacent-transpose crossing refinement. */
function orderColumnsByBarycenter(
  columns: StructuralNode[][],
  edges: Edge[],
) {
  if (columns.length <= 1) return;
  const colOf = new Map<string, number>();
  const origIdx = new Map<string, number>();
  columns.forEach((col, cIdx) => {
    col.forEach((n, rIdx) => {
      colOf.set(n.id, cIdx);
      origIdx.set(n.id, rIdx);
    });
  });

  type Neighbor = { id: string; weight: number };
  const neighbors = new Map<string, Neighbor[]>();
  const addNeighbor = (a: string, b: string, weight: number) => {
    const list = neighbors.get(a) ?? [];
    list.push({ id: b, weight });
    neighbors.set(a, list);
  };
  for (const edge of edges) {
    if (!colOf.has(edge.source) || !colOf.has(edge.target) || edge.source === edge.target) continue;
    const w = classifyRelation(edge) === "association" ? 0.5 : 2.0;
    addNeighbor(edge.source, edge.target, w);
    addNeighbor(edge.target, edge.source, w);
  }

  const indexOf = new Map<string, number>();
  const refresh = () => columns.forEach((col) => col.forEach((n, idx) => indexOf.set(n.id, idx)));
  refresh();

  const barycenter = (id: string, targetCol: number, fallbackCol: number): number => {
    const list = neighbors.get(id) ?? [];
    let sum = 0;
    let totalW = 0;
    for (const nb of list) {
      if (colOf.get(nb.id) === targetCol) {
        sum += indexOf.get(nb.id)! * nb.weight;
        totalW += nb.weight;
      }
    }
    if (totalW > 0) return sum / totalW;
    for (const nb of list) {
      if (colOf.get(nb.id) === fallbackCol) {
        sum += indexOf.get(nb.id)! * nb.weight;
        totalW += nb.weight;
      }
    }
    return totalW > 0 ? sum / totalW : indexOf.get(id)!;
  };

  for (let pass = 0; pass < 8; pass++) {
    for (let c = 1; c < columns.length; c++) {
      columns[c].sort((a, b) => {
        const diff = barycenter(a.id, c - 1, c + 1) - barycenter(b.id, c - 1, c + 1);
        return Math.abs(diff) > 1e-6 ? diff : origIdx.get(a.id)! - origIdx.get(b.id)!;
      });
      refresh();
    }
    for (let c = columns.length - 2; c >= 0; c--) {
      columns[c].sort((a, b) => {
        const diff = barycenter(a.id, c + 1, c - 1) - barycenter(b.id, c + 1, c - 1);
        return Math.abs(diff) > 1e-6 ? diff : origIdx.get(a.id)! - origIdx.get(b.id)!;
      });
      refresh();
    }
  }

  // Adjacent-transpose crossing minimization + same-column adjacency refinement.
  const crossEdgesBetween = (cA: number, cB: number) => {
    const pairs: Array<[number, number, number]> = [];
    for (const edge of edges) {
      const ca = colOf.get(edge.source);
      const cb = colOf.get(edge.target);
      if (ca === undefined || cb === undefined) continue;
      const w = classifyRelation(edge) === "association" ? 0.5 : 1.0;
      if (ca === cA && cb === cB) pairs.push([indexOf.get(edge.source)!, indexOf.get(edge.target)!, w]);
      else if (ca === cB && cb === cA) pairs.push([indexOf.get(edge.target)!, indexOf.get(edge.source)!, w]);
    }
    let crossings = 0;
    for (let i = 0; i < pairs.length; i++) {
      for (let j = i + 1; j < pairs.length; j++) {
        const [u1, v1, w1] = pairs[i];
        const [u2, v2, w2] = pairs[j];
        if ((u1 < u2 && v1 > v2) || (u1 > u2 && v1 < v2)) {
          crossings += Math.min(w1, w2);
        }
      }
    }
    return crossings;
  };

  const sameColSpan = (c: number) => {
    let span = 0;
    for (const edge of edges) {
      if (colOf.get(edge.source) === c && colOf.get(edge.target) === c) {
        span += Math.abs(indexOf.get(edge.source)! - indexOf.get(edge.target)!);
      }
    }
    return span;
  };

  for (let sweep = 0; sweep < 4; sweep++) {
    let improved = false;
    for (let c = 0; c < columns.length; c++) {
      const col = columns[c];
      for (let i = 0; i < col.length - 1; i++) {
        const beforeCross = (c > 0 ? crossEdgesBetween(c - 1, c) : 0) + (c + 1 < columns.length ? crossEdgesBetween(c, c + 1) : 0);
        const beforeSpan = sameColSpan(c);
        [col[i], col[i + 1]] = [col[i + 1], col[i]];
        indexOf.set(col[i].id, i);
        indexOf.set(col[i + 1].id, i + 1);
        const afterCross = (c > 0 ? crossEdgesBetween(c - 1, c) : 0) + (c + 1 < columns.length ? crossEdgesBetween(c, c + 1) : 0);
        const afterSpan = sameColSpan(c);
        if (afterCross < beforeCross - 1e-6 || (Math.abs(afterCross - beforeCross) < 1e-6 && afterSpan < beforeSpan)) {
          improved = true;
        } else {
          [col[i], col[i + 1]] = [col[i + 1], col[i]];
          indexOf.set(col[i].id, i);
          indexOf.set(col[i + 1].id, i + 1);
        }
      }
    }
    if (!improved) break;
  }
}

/** Project target Y positions onto non-overlapping sorted positions via weighted isotonic regression (PAVA). */
function projectNonOverlappingY(targets: number[], weights: number[], minGap: number): number[] {
  const n = targets.length;
  if (n === 0) return [];
  if (n === 1) return [targets[0]];
  const blocks: Array<{ sumW: number; sumWZ: number; count: number }> = [];
  for (let i = 0; i < n; i++) {
    const z = targets[i] - i * minGap;
    const w = weights[i];
    blocks.push({ sumW: w, sumWZ: w * z, count: 1 });
    while (blocks.length >= 2) {
      const curr = blocks[blocks.length - 1];
      const prev = blocks[blocks.length - 2];
      if (prev.sumWZ / prev.sumW > curr.sumWZ / curr.sumW) {
        prev.sumW += curr.sumW;
        prev.sumWZ += curr.sumWZ;
        prev.count += curr.count;
        blocks.pop();
      } else {
        break;
      }
    }
  }
  const result = new Array<number>(n);
  let idx = 0;
  for (const block of blocks) {
    const val = block.sumWZ / block.sumW;
    for (let k = 0; k < block.count; k++) {
      result[idx] = val + idx * minGap;
      idx += 1;
    }
  }
  return result;
}

/**
 * Continuously optimize node Y coordinates across ordered columns:
 * - Align 1-to-1 connections on the same horizontal axis (0-bend straight lines)
 * - Center multi-to-1 convergence nodes at the midpoint of their upstream parents
 * - Center 1-to-N fan-out nodes at the midpoint of their downstream children
 * - Guarantee minimum vertical spacing with zero overlaps
 */
function assignColumnYCoordinates(
  columns: StructuralNode[][],
  edges: Edge[],
  boxes: Map<string, CardBox>,
  options?: { pinFirstColumn?: boolean },
) {
  if (!columns.length) return;
  const colOf = new Map<string, number>();
  columns.forEach((col, c) => col.forEach((n) => colOf.set(n.id, c)));

  const structLeft = new Map<string, string[]>();
  const structRight = new Map<string, string[]>();
  const assocLeft = new Map<string, string[]>();
  const assocRight = new Map<string, string[]>();

  const link = (map: Map<string, string[]>, k: string, v: string) => {
    const list = map.get(k) ?? [];
    if (!list.includes(v)) list.push(v);
    map.set(k, list);
  };

  for (const edge of edges) {
    const cs = colOf.get(edge.source);
    const ct = colOf.get(edge.target);
    if (cs === undefined || ct === undefined || cs === ct) continue;
    const isAssoc = classifyRelation(edge) === "association";
    const [leftNode, rightNode] = cs < ct ? [edge.source, edge.target] : [edge.target, edge.source];
    if (isAssoc) {
      link(assocLeft, rightNode, leftNode);
      link(assocRight, leftNode, rightNode);
    } else {
      link(structLeft, rightNode, leftNode);
      link(structRight, leftNode, rightNode);
    }
  }

  const getLeft = (id: string) => structLeft.get(id) ?? assocLeft.get(id) ?? [];
  const getRight = (id: string) => structRight.get(id) ?? assocRight.get(id) ?? [];

  const minGap = CARD.row;
  const centerY = new Map<string, number>();
  for (const col of columns) {
    col.forEach((n, idx) => {
      centerY.set(n.id, (idx - (col.length - 1) / 2) * minGap);
    });
  }

  const midpoint = (ids: string[]) => {
    let minY = Infinity;
    let maxY = -Infinity;
    for (const id of ids) {
      const y = centerY.get(id)!;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
    return (minY + maxY) / 2;
  };

  const applyColumn = (col: StructuralNode[], targets: number[], weights: number[]) => {
    const ys = projectNonOverlappingY(targets, weights, minGap);
    col.forEach((n, idx) => centerY.set(n.id, ys[idx]));
  };

  for (let pass = 0; pass < 4; pass++) {
    for (let c = 1; c < columns.length; c++) {
      const col = columns[c];
      const targets: number[] = [];
      const weights: number[] = [];
      for (const n of col) {
        const parents = getLeft(n.id);
        if (parents.length === 1) {
          targets.push(centerY.get(parents[0])!);
          weights.push(getRight(parents[0]).length === 1 ? 10 : 4);
        } else if (parents.length >= 2) {
          targets.push(midpoint(parents));
          weights.push(2);
        } else {
          targets.push(centerY.get(n.id)!);
          weights.push(1);
        }
      }
      applyColumn(col, targets, weights);
    }

    for (let c = columns.length - 2; c >= (options?.pinFirstColumn ? 1 : 0); c--) {
      const col = columns[c];
      const targets: number[] = [];
      const weights: number[] = [];
      for (const n of col) {
        const children = getRight(n.id);
        const parents = getLeft(n.id);
        if (children.length >= 1) {
          const childMid = midpoint(children);
          if (parents.length === 0) {
            targets.push(childMid);
            weights.push(4);
          } else if (parents.length === 1 && getRight(parents[0]).length === 1) {
            targets.push(centerY.get(parents[0])!);
            weights.push(10);
          } else {
            targets.push((midpoint(parents) + childMid) / 2);
            weights.push(2);
          }
        } else {
          targets.push(centerY.get(n.id)!);
          weights.push(1);
        }
      }
      applyColumn(col, targets, weights);
    }
  }

  // Final forward alignment polish so 1-to-1 downstream nodes stay snapped to parent centerY.
  for (let c = 1; c < columns.length; c++) {
    const col = columns[c];
    const targets: number[] = [];
    const weights: number[] = [];
    for (const n of col) {
      const parents = getLeft(n.id);
      if (parents.length === 1) {
        targets.push(centerY.get(parents[0])!);
        weights.push(getRight(parents[0]).length === 1 ? 10 : 4);
      } else if (parents.length >= 2) {
        targets.push(midpoint(parents));
        weights.push(2);
      } else {
        targets.push(centerY.get(n.id)!);
        weights.push(1);
      }
    }
    applyColumn(col, targets, weights);
  }

  for (const col of columns) {
    for (const n of col) {
      const box = boxes.get(n.id);
      if (box) box.y = centerY.get(n.id)! - box.height / 2;
    }
  }
}

export type WorkbenchTreeMeta = {
  parentByChild: Map<string, string>;
  childrenByParent: Map<string, string[]>;
  depthById: Map<string, number>;
  sideById: Map<string, -1 | 0 | 1>;
  treeEdgeIds: Set<string>;
  spineEdges: Array<{ id: string; source: string; target: string }>;
  hiddenCountById: Map<string, number>;
};

export type WorkbenchLayoutOptions = {
  collapsedIds?: ReadonlySet<string>;
};

export type WorkbenchLayoutResult = {
  boxes: Map<string, CardBox>;
  headings: { x: number; y: number; label: string }[];
  regions: { x: number; y: number; width: number; height: number; tone: "knowledge" | "practice" }[];
  bounds: ReturnType<typeof graphBounds>;
  groups: { label: string; ids: string[] }[];
  rootId?: string;
  elkEdgePoints?: Map<string, GraphPoint[]>;
  treeMeta?: WorkbenchTreeMeta;
};

/**
 * Split a main topic's direct children into left (-1) and right (+1) groups while
 * keeping adjacent siblings together and balancing the two sides' bounding heights.
 */
function splitBidirectionalChildren(
  childIds: string[],
  heightOf: (id: string) => number,
  singleSide: -1 | 1,
): { left: string[]; right: string[] } {
  if (childIds.length === 0) return { left: [], right: [] };
  if (childIds.length === 1) {
    return singleSide < 0 ? { left: childIds, right: [] } : { left: [], right: childIds };
  }
  const groupHeight = (list: string[]) =>
    list.length
      ? list.reduce((sum, id) => sum + heightOf(id), 0) + (list.length - 1) * TREE_ROW_GAP
      : 0;
  let bestSplit = 1;
  let bestCost = Infinity;
  for (let i = 1; i < childIds.length; i++) {
    const leftH = groupHeight(childIds.slice(0, i));
    const rightH = groupHeight(childIds.slice(i));
    const cost = Math.max(leftH, rightH) * 1000 + Math.abs(leftH - rightH);
    if (cost < bestCost) {
      bestCost = cost;
      bestSplit = i;
    }
  }
  return {
    left: childIds.slice(0, bestSplit),
    right: childIds.slice(bestSplit),
  };
}

export function layoutWorkbench(
  nodes: StructuralNode[],
  edges: Edge[],
  view: WorkbenchView,
  options?: WorkbenchLayoutOptions,
): WorkbenchLayoutResult {
  const ids = new Set(nodes.map((node) => node.id));
  const valid = edges.filter((edge) => ids.has(edge.source) && ids.has(edge.target) && edge.source !== edge.target);
  const ranks = prerequisiteStages([...ids], valid);
  const root = nodes.find((node) => node.root);
  const related = new Set(valid.flatMap((edge) => [edge.source, edge.target]));
  const prereq = new Set(valid.filter((edge) => edge.data?.relation === "prerequisite").flatMap((edge) => [edge.source, edge.target]));
  const structuralRelated = new Set(
    valid.filter((edge) => classifyRelation(edge) !== "association").flatMap((edge) => [edge.source, edge.target]),
  );
  // Pull association-only nodes (no prerequisite/contains edges) into their neighbor's stage so they connect directly.
  const effectiveRanks = new Map(ranks);
  for (const node of nodes) {
    if ((node.root && !prereq.has(node.id)) || structuralRelated.has(node.id)) continue;
    let bestRank: number | undefined;
    for (const edge of valid) {
      const other = edge.source === node.id ? edge.target : edge.target === node.id ? edge.source : null;
      if (!other) continue;
      if (other === root?.id && !prereq.has(root.id)) continue;
      const r = ranks.get(other);
      if (r !== undefined && (bestRank === undefined || r < bestRank)) bestRank = r;
    }
    if (bestRank !== undefined) effectiveRanks.set(node.id, bestRank);
  }

  const stages = new Map<number, StructuralNode[]>();
  for (const node of nodes) {
    if (node.root && !prereq.has(node.id)) continue;
    const rank = effectiveRanks.get(node.id)!;
    const group = stages.get(rank) ?? [];
    group.push(node);
    stages.set(rank, group);
  }
  const orderedStages = [...stages].sort(([a], [b]) => a - b);
  const groups = orderedStages.map(([rank, members]) => ({
    label: `阶段 ${String(rank + 1).padStart(2, "0")}`,
    ids: members.filter((node) => !node.root).map((node) => node.id),
  })).filter((group) => group.ids.length);
  const boxes = new Map<string, CardBox>();
  const headings: { x: number; y: number; label: string }[] = [];
  const regions: { x: number; y: number; width: number; height: number; tone: "knowledge" | "practice" }[] = [];
  const place = (node: StructuralNode, column: number, row: number) => {
    const width = node.root ? CARD.goalWidth : CARD.width;
    boxes.set(node.id, { column, row, x: column * CARD.column + (CARD.goalWidth - width) / 2, y: row * CARD.row, width, height: CARD.height });
  };
  const rowLimit = nodes.length <= 9 ? 3 : Math.max(4, Math.ceil(Math.sqrt(nodes.length)));

  if (view === "relations") {
    if (root) place(root, 0, 0);
    const parents = new Map(valid.filter((edge) => edge.data?.relation === "contains").map((edge) => [edge.target, edge.source]));
    const positions = new Map(nodes.map((node, i) => [node.id, i]));
    const sort = (a: StructuralNode, b: StructuralNode) => (positions.get(parents.get(a.id) ?? a.id)! - positions.get(parents.get(b.id) ?? b.id)!);
    const knowledge: StructuralNode[] = [], practice: StructuralNode[] = [], isolated: StructuralNode[] = [];
    for (const node of nodes) {
      if (node.root) continue;
      (valid.length && !related.has(node.id) ? isolated : ["practice", "assessment", "open_task"].includes(node.type) ? practice : knowledge).push(node);
    }
    const batchColumns = (members: StructuralNode[], start: number, direction: number) => {
      const cols: { column: number; nodes: StructuralNode[] }[] = [];
      for (let offset = 0; offset < members.length; offset += rowLimit) {
        cols.push({
          column: start + direction * Math.floor(offset / rowLimit),
          nodes: members.slice(offset, offset + rowLimit),
        });
      }
      return cols;
    };
    const leftCols = batchColumns(knowledge.sort(sort), -1, -1);
    const rightCols = batchColumns(practice.sort(sort), 1, 1);
    const orderedCols = [
      ...[...leftCols].reverse().map((c) => c.nodes),
      ...(root ? [[root]] : []),
      ...rightCols.map((c) => c.nodes),
    ];
    orderColumnsByBarycenter(orderedCols, valid);

    for (const col of leftCols) col.nodes.forEach((node, idx) => place(node, col.column, idx));
    for (const col of rightCols) col.nodes.forEach((node, idx) => place(node, col.column, idx));
    if (root && leftCols.length) {
      assignColumnYCoordinates([[root], ...leftCols.map((c) => c.nodes)], valid, boxes, { pinFirstColumn: true });
    }
    if (root && rightCols.length) {
      assignColumnYCoordinates([[root], ...rightCols.map((c) => c.nodes)], valid, boxes, { pinFirstColumn: true });
    }
    if (!root) {
      assignColumnYCoordinates(orderedCols, valid, boxes);
    }

    const left = leftCols.length;
    const right = rightCols.length;
    for (const [members, label] of [[knowledge, "知识理解"], [practice, "实践与测评"]] as const) {
      const col = members === knowledge ? leftCols[0] : rightCols[0];
      if (!col) continue;
      const b = graphBounds(col.nodes.map((node) => boxes.get(node.id)!));
      if (b) headings.push({ x: col.column * CARD.column + 13, y: b.y - 11, label });
    }
    for (const [members, tone] of [[knowledge, "knowledge"], [practice, "practice"]] as const) {
      const bounds = graphBounds(members.map((node) => boxes.get(node.id)!));
      if (bounds) regions.push({ x: bounds.x - 15, y: bounds.y - 36, width: bounds.width + 30, height: bounds.height + 49, tone });
    }
    if (isolated.length) {
      const mainBounds = graphBounds(boxes.values());
      const baseTop = mainBounds ? mainBounds.y + mainBounds.height + 52 : (Math.floor(rowLimit / 2) + 1) * CARD.row;
      const columns = Math.max(1, left + right + 1, Math.ceil(Math.sqrt(isolated.length)));
      const first = -Math.floor(columns / 2);
      isolated.forEach((node, i) => {
        const col = first + (i % columns);
        const r = Math.floor(i / columns);
        const width = node.root ? CARD.goalWidth : CARD.width;
        boxes.set(node.id, { column: col, row: r, x: col * CARD.column + (CARD.goalWidth - width) / 2, y: baseTop + r * CARD.row, width, height: CARD.height });
      });
      headings.push({ x: first * CARD.column + 13, y: baseTop - 11, label: "未建立关系" });
    }
  } else if (view === "route") {
    const collapsedIds = options?.collapsedIds ?? new Set<string>();
    const byId = new Map(nodes.map((node) => [node.id, node]));
    const { children, parentByChild, treeEdgeIds, rootId } = buildStructuralTreeHierarchy(nodes, valid, {
      fallbackToPrerequisite: true,
      fallbackToAnyEdge: true,
    });

    const depthById = new Map<string, number>();
    const sideById = new Map<string, -1 | 0 | 1>();
    const spineEdges: Array<{ id: string; source: string; target: string }> = [];
    const hiddenCountById = new Map<string, number>();
    const placed = new Set<string>();

    const countDescendants = (nodeId: string): number => {
      let count = 0;
      const stack = [...(children.get(nodeId) ?? [])];
      while (stack.length) {
        const next = stack.pop()!;
        count += 1;
        for (const c of children.get(next) ?? []) stack.push(c);
      }
      return count;
    };

    for (const node of nodes) {
      if (collapsedIds.has(node.id)) {
        const hidden = countDescendants(node.id);
        if (hidden > 0) hiddenCountById.set(node.id, hidden);
      }
    }

    const subtreeHeightCache = new Map<string, number>();
    const subtreeHeight = (nodeId: string): number => {
      const cached = subtreeHeightCache.get(nodeId);
      if (cached !== undefined) return cached;
      const childIds = collapsedIds.has(nodeId) ? [] : (children.get(nodeId) ?? []);
      if (!childIds.length) {
        subtreeHeightCache.set(nodeId, CARD.height);
        return CARD.height;
      }
      const total =
        childIds.reduce((sum, childId) => sum + subtreeHeight(childId), 0) +
        (childIds.length - 1) * TREE_ROW_GAP;
      const value = Math.max(CARD.height, total);
      subtreeHeightCache.set(nodeId, value);
      return value;
    };

    const placeBranchList = (
      _parentId: string,
      parentBox: CardBox,
      childIds: string[],
      depth: number,
      side: -1 | 1,
    ) => {
      if (!childIds.length) return;
      const heights = childIds.map((id) => subtreeHeight(id));
      const totalHeight =
        heights.reduce((sum, h) => sum + h, 0) + Math.max(0, childIds.length - 1) * TREE_ROW_GAP;
      const parentCenterY = parentBox.y + parentBox.height / 2;
      let cursor = parentCenterY - totalHeight / 2;

      childIds.forEach((childId, idx) => {
        if (placed.has(childId)) return;
        const childNode = byId.get(childId);
        if (!childNode) return;
        const width = childNode.root ? CARD.goalWidth : CARD.width;
        const bandH = heights[idx];
        const centerY = cursor + bandH / 2;
        const x = side > 0
          ? parentBox.x + parentBox.width + TREE_LEVEL_GAP
          : parentBox.x - TREE_LEVEL_GAP - width;
        const box: CardBox = {
          x,
          y: centerY - CARD.height / 2,
          width,
          height: CARD.height,
          column: side * depth,
          row: idx,
        };
        boxes.set(childId, box);
        depthById.set(childId, depth);
        sideById.set(childId, side);
        placed.add(childId);

        if (!collapsedIds.has(childId)) {
          const grandChildren = (children.get(childId) ?? []).filter((id) => !placed.has(id));
          placeBranchList(childId, box, grandChildren, depth + 1, side);
        }
        cursor += bandH + TREE_ROW_GAP;
      });
    };

    if (rootId && byId.has(rootId)) {
      const rootNode = byId.get(rootId)!;
      const rootW = rootNode.root ? CARD.goalWidth : CARD.width;
      const rootBox: CardBox = {
        x: -rootW / 2,
        y: 0,
        width: rootW,
        height: CARD.height,
        column: 0,
        row: 0,
      };
      boxes.set(rootId, rootBox);
      depthById.set(rootId, 0);
      sideById.set(rootId, 0);
      placed.add(rootId);

      const mainIds = collapsedIds.has(rootId) ? [] : (children.get(rootId) ?? []);
      let cursorY = rootBox.y + rootBox.height + TREE_ROOT_GAP;
      let previousSpineId = rootId;
      let leftCumulative = 0;
      let rightCumulative = 0;

      mainIds.forEach((mainId, index) => {
        if (placed.has(mainId)) return;
        const mainNode = byId.get(mainId);
        if (!mainNode) return;
        const directChildren = collapsedIds.has(mainId)
          ? []
          : (children.get(mainId) ?? []).filter((id) => !placed.has(id));
        const preferredSingleSide: -1 | 1 = leftCumulative <= rightCumulative ? -1 : 1;
        const { left, right } = splitBidirectionalChildren(directChildren, subtreeHeight, preferredSingleSide);
        const leftH = left.length
          ? left.reduce((sum, id) => sum + subtreeHeight(id), 0) + (left.length - 1) * TREE_ROW_GAP
          : 0;
        const rightH = right.length
          ? right.reduce((sum, id) => sum + subtreeHeight(id), 0) + (right.length - 1) * TREE_ROW_GAP
          : 0;
        leftCumulative += leftH;
        rightCumulative += rightH;
        const bandHeight = Math.max(CARD.height, leftH, rightH);
        const centerY = cursorY + bandHeight / 2;
        const mainW = mainNode.root ? CARD.goalWidth : CARD.width;
        const mainBox: CardBox = {
          x: -mainW / 2,
          y: centerY - CARD.height / 2,
          width: mainW,
          height: CARD.height,
          column: 0,
          row: index + 1,
        };
        boxes.set(mainId, mainBox);
        depthById.set(mainId, 1);
        sideById.set(mainId, 0);
        placed.add(mainId);
        spineEdges.push({
          id: `spine-${previousSpineId}->${mainId}`,
          source: previousSpineId,
          target: mainId,
        });
        previousSpineId = mainId;

        placeBranchList(mainId, mainBox, left, 2, -1);
        placeBranchList(mainId, mainBox, right, 2, 1);
        cursorY += bandHeight + TREE_BAND_GAP;
      });

      // Mark descendants of collapsed ancestors as intentionally hidden (not orphans).
      const isUnderCollapsed = (nodeId: string) => {
        let cur = parentByChild.get(nodeId);
        while (cur) {
          if (collapsedIds.has(cur)) return true;
          cur = parentByChild.get(cur);
        }
        return false;
      };
      for (const node of nodes) {
        if (!placed.has(node.id) && isUnderCollapsed(node.id)) {
          placed.add(node.id);
        }
      }

      // Place truly disconnected/orphan nodes in a compact centered band below the tree.
      const orphans = nodes.filter((node) => !placed.has(node.id));
      if (orphans.length) {
        const cols = Math.min(orphans.length, Math.max(2, Math.ceil(Math.sqrt(orphans.length))));
        const rowGap = TREE_ROW_GAP;
        const colGap = 40;
        const totalW = cols * CARD.width + (cols - 1) * colGap;
        const startX = -totalW / 2;
        const startY = cursorY + 12;
        orphans.forEach((node, i) => {
          const col = i % cols;
          const row = Math.floor(i / cols);
          const width = node.root ? CARD.goalWidth : CARD.width;
          boxes.set(node.id, {
            x: startX + col * (CARD.width + colGap),
            y: startY + row * (CARD.height + rowGap),
            width,
            height: CARD.height,
            column: col,
            row: mainIds.length + 1 + row,
          });
          depthById.set(node.id, 1);
          sideById.set(node.id, 0);
          placed.add(node.id);
        });
      }
    }

    const bounds = graphBounds(boxes.values());
    return {
      boxes,
      headings,
      regions,
      bounds,
      groups,
      rootId: rootId ?? root?.id,
      treeMeta: {
        parentByChild,
        childrenByParent: children,
        depthById,
        sideById,
        treeEdgeIds,
        spineEdges,
        hiddenCountById,
      },
    };
  }
  const bounds = graphBounds(boxes.values());
  return { boxes, headings, regions, bounds, groups, rootId: root?.id };
}

export const WORKBENCH_MIN_ZOOM = 0.06;

export function frameWorkbench(bounds: NonNullable<ReturnType<typeof graphBounds>>, size: { width: number; height: number }, mode: WorkbenchView, first?: CardBox) {
  const padX = Math.min(50, size.width * 0.08);
  const padY = Math.min(78, size.height * 0.19);
  const zoom = Math.max(WORKBENCH_MIN_ZOOM, Math.min(1, (size.width - padX * 2) / bounds.width, (size.height - padY * 2) / bounds.height));
  if (zoom < 0.48 && first) {
    const focusZoom = 0.56;
    return {
      zoom: focusZoom,
      x: size.width / 2 - (first.x + first.width / 2) * focusZoom,
      y: mode === "route" ? padY - first.y * focusZoom : size.height / 2 - (first.y + first.height / 2) * focusZoom,
    };
  }
  return { zoom, x: (size.width - bounds.width * zoom) / 2 - bounds.x * zoom, y: (size.height - bounds.height * zoom) / 2 - bounds.y * zoom };
}

export function workbenchIsClipped(bounds: ReturnType<typeof graphBounds>, size: { width: number; height: number }, camera: GraphPoint & { zoom: number }) {
  if (!bounds || size.width <= 0 || size.height <= 0) return false;
  const x = bounds.x * camera.zoom + camera.x;
  const y = bounds.y * camera.zoom + camera.y;
  return x < -2 || y < -2 || x + bounds.width * camera.zoom > size.width + 2 || y + bounds.height * camera.zoom > size.height + 2;
}

export type EdgeRoute = {
  edge: Edge;
  points: GraphPoint[];
  path: string;
  label: GraphPoint;
  relationCategory: RelationCategory;
  sharedTrunk?: boolean;
  suppressLabel?: boolean;
  isTreeEdge?: boolean;
  isSpine?: boolean;
};

export type TrunkJunction = {
  id: string;
  x: number;
  y: number;
  source: string;
  relationCategory: RelationCategory;
  edgeIds: string[];
};

/** Remove redundant collinear intermediate points from an orthogonal polyline. */
function simplifyOrthogonalPoints(points: GraphPoint[]): GraphPoint[] {
  if (points.length <= 2) return points;
  const deduped: GraphPoint[] = [points[0]];
  for (let i = 1; i < points.length; i++) {
    const prev = deduped[deduped.length - 1];
    if (Math.hypot(points[i].x - prev.x, points[i].y - prev.y) > 0.5) {
      deduped.push(points[i]);
    }
  }
  if (deduped.length <= 2) return deduped;
  const result: GraphPoint[] = [deduped[0]];
  for (let i = 1; i < deduped.length - 1; i++) {
    const a = result[result.length - 1];
    const b = deduped[i];
    const c = deduped[i + 1];
    const sameX = Math.abs(a.x - b.x) < 0.5 && Math.abs(b.x - c.x) < 0.5;
    const sameY = Math.abs(a.y - b.y) < 0.5 && Math.abs(b.y - c.y) < 0.5;
    if (!sameX && !sameY) result.push(b);
  }
  result.push(deduped[deduped.length - 1]);
  return result;
}

/** Convert orthogonal polyline into an SVG path with 6-8px rounded corners. */
export function buildRoundedOrthogonalPath(rawPoints: GraphPoint[], radius = EDGE_CORNER_RADIUS): string {
  const points = simplifyOrthogonalPoints(rawPoints);
  if (!points.length) return "";
  if (points.length === 1) return `M${points[0].x},${points[0].y}`;
  if (points.length === 2 || radius <= 0) {
    return points.map((p, i) => `${i ? "L" : "M"}${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(" ");
  }
  const parts: string[] = [`M${points[0].x.toFixed(1)},${points[0].y.toFixed(1)}`];
  for (let i = 1; i < points.length - 1; i++) {
    const prev = points[i - 1];
    const curr = points[i];
    const next = points[i + 1];
    const dx1 = curr.x - prev.x;
    const dy1 = curr.y - prev.y;
    const dx2 = next.x - curr.x;
    const dy2 = next.y - curr.y;
    const len1 = Math.hypot(dx1, dy1);
    const len2 = Math.hypot(dx2, dy2);
    const r = Math.min(radius, len1 / 2, len2 / 2);
    if (r < 1) {
      parts.push(`L${curr.x.toFixed(1)},${curr.y.toFixed(1)}`);
      continue;
    }
    const startX = curr.x - (dx1 / len1) * r;
    const startY = curr.y - (dy1 / len1) * r;
    const endX = curr.x + (dx2 / len2) * r;
    const endY = curr.y + (dy2 / len2) * r;
    parts.push(`L${startX.toFixed(1)},${startY.toFixed(1)}`);
    parts.push(`Q${curr.x.toFixed(1)},${curr.y.toFixed(1)} ${endX.toFixed(1)},${endY.toFixed(1)}`);
  }
  const last = points[points.length - 1];
  parts.push(`L${last.x.toFixed(1)},${last.y.toFixed(1)}`);
  return parts.join(" ");
}

function segmentIntersectsBox(a: GraphPoint, b: GraphPoint, box: CardBox, pad = 2): boolean {
  const minX = Math.min(a.x, b.x);
  const maxX = Math.max(a.x, b.x);
  const minY = Math.min(a.y, b.y);
  const maxY = Math.max(a.y, b.y);
  return maxX > box.x - pad && minX < box.x + box.width + pad && maxY > box.y - pad && minY < box.y + box.height + pad;
}

function polylineIntersectsAnyBox(points: GraphPoint[], boxes: Map<string, CardBox>, skipIds?: ReadonlySet<string>): boolean {
  for (let i = 1; i < points.length; i++) {
    for (const [id, box] of boxes) {
      if (skipIds?.has(id)) continue;
      if (segmentIntersectsBox(points[i - 1], points[i], box, 0)) return true;
    }
  }
  return false;
}

/** Find a clear horizontal Y coordinate outside all card boxes between minX and maxX. */
function findClearCorridorY(
  preferredY: number,
  minX: number,
  maxX: number,
  boxes: Map<string, CardBox>,
  laneIndex: number,
): number {
  const blocking = [...boxes.values()].filter((b) => b.x + b.width > minX - 8 && b.x < maxX + 8);
  if (!blocking.length) return preferredY;
  const gaps: number[] = [];
  const sortedTops = [...new Set(blocking.map((b) => b.y))].sort((a, b) => a - b);
  const sortedBottoms = [...new Set(blocking.map((b) => b.y + b.height))].sort((a, b) => a - b);
  gaps.push(sortedTops[0] - 20 - laneIndex * 10);
  gaps.push(sortedBottoms[sortedBottoms.length - 1] + 20 + laneIndex * 10);
  for (let i = 0; i < sortedBottoms.length - 1; i++) {
    const low = sortedBottoms[i];
    const high = sortedTops.find((t) => t > low + 12);
    if (high !== undefined && high - low >= 16) {
      const mid = (low + high) / 2;
      if (!blocking.some((b) => mid >= b.y - 2 && mid <= b.y + b.height + 2)) {
        gaps.push(mid + ((laneIndex % 3) - 1) * 5);
      }
    }
  }
  return gaps.reduce((best, candidate) =>
    Math.abs(candidate - preferredY) < Math.abs(best - preferredY) ? candidate : best,
  );
}

export type PortSide = "top" | "bottom" | "left" | "right";

export type AlignmentGuide = {
  orientation: "vertical" | "horizontal";
  pos: number;
  start: number;
  end: number;
};

/** Compute unified left/right port Y offsets per relation category on a card. */
function computeSidePortY(box: CardBox, category: RelationCategory, presentCategories: RelationCategory[]): number {
  if (presentCategories.length <= 1) return box.y + box.height / 2;
  const order: RelationCategory[] = ["contains", "prerequisite", "association"];
  const active = order.filter((c) => presentCategories.includes(c));
  const idx = Math.max(0, active.indexOf(category));
  if (active.length === 2) {
    return box.y + box.height * (idx === 0 ? 0.42 : 0.58);
  }
  return box.y + box.height * (idx === 0 ? 0.36 : idx === 1 ? 0.5 : 0.64);
}

/** Compute unified top/bottom port X offsets per relation category on a card. */
function computeSidePortX(box: CardBox, category: RelationCategory, presentCategories: RelationCategory[]): number {
  if (presentCategories.length <= 1) return box.x + box.width / 2;
  const order: RelationCategory[] = ["contains", "prerequisite", "association"];
  const active = order.filter((c) => presentCategories.includes(c));
  const idx = Math.max(0, active.indexOf(category));
  if (active.length === 2) {
    return box.x + box.width * (idx === 0 ? 0.42 : 0.58);
  }
  return box.x + box.width * (idx === 0 ? 0.36 : idx === 1 ? 0.5 : 0.64);
}

/** Select the most natural connection ports based on relative node bounding boxes. */
export function selectBestPorts(src: CardBox, tgt: CardBox): { srcSide: PortSide; tgtSide: PortSide } {
  const gapRight = tgt.x - (src.x + src.width);
  const gapLeft = src.x - (tgt.x + tgt.width);
  const gapBottom = tgt.y - (src.y + src.height);
  const gapTop = src.y - (tgt.y + tgt.height);
  const dx = tgt.x + tgt.width / 2 - (src.x + src.width / 2);
  const dy = tgt.y + tgt.height / 2 - (src.y + src.height / 2);

  if (gapRight >= 20) {
    if (gapBottom >= 28 && Math.abs(dy) > Math.abs(dx) * 1.8) return { srcSide: "bottom", tgtSide: "top" };
    if (gapTop >= 28 && Math.abs(dy) > Math.abs(dx) * 1.8) return { srcSide: "top", tgtSide: "bottom" };
    return { srcSide: "right", tgtSide: "left" };
  }
  if (gapLeft >= 20) {
    if (gapBottom >= 28 && Math.abs(dy) > Math.abs(dx) * 1.8) return { srcSide: "bottom", tgtSide: "top" };
    if (gapTop >= 28 && Math.abs(dy) > Math.abs(dx) * 1.8) return { srcSide: "top", tgtSide: "bottom" };
    return { srcSide: "left", tgtSide: "right" };
  }
  if (gapBottom >= 8) return { srcSide: "bottom", tgtSide: "top" };
  if (gapTop >= 8) return { srcSide: "top", tgtSide: "bottom" };
  return dx >= 0 ? { srcSide: "right", tgtSide: "left" } : { srcSide: "left", tgtSide: "right" };
}

function portPoint(
  box: CardBox,
  side: PortSide,
  category: RelationCategory,
  presentCategories: RelationCategory[],
): GraphPoint {
  switch (side) {
    case "right":
      return { x: box.x + box.width, y: computeSidePortY(box, category, presentCategories) };
    case "left":
      return { x: box.x, y: computeSidePortY(box, category, presentCategories) };
    case "bottom":
      return { x: computeSidePortX(box, category, presentCategories), y: box.y + box.height };
    case "top":
      return { x: computeSidePortX(box, category, presentCategories), y: box.y };
  }
}

function portNormal(side: PortSide): GraphPoint {
  switch (side) {
    case "right": return { x: 1, y: 0 };
    case "left": return { x: -1, y: 0 };
    case "bottom": return { x: 0, y: 1 };
    case "top": return { x: 0, y: -1 };
  }
}

function cubicPoint(p0: GraphPoint, p1: GraphPoint, p2: GraphPoint, p3: GraphPoint, t: number): GraphPoint {
  const u = 1 - t;
  const tt = t * t;
  const uu = u * u;
  const uuu = uu * u;
  const ttt = tt * t;
  return {
    x: uuu * p0.x + 3 * uu * t * p1.x + 3 * u * tt * p2.x + ttt * p3.x,
    y: uuu * p0.y + 3 * uu * t * p1.y + 3 * u * tt * p2.y + ttt * p3.y,
  };
}

function quadPoint(p0: GraphPoint, p1: GraphPoint, p2: GraphPoint, t: number): GraphPoint {
  const u = 1 - t;
  return {
    x: u * u * p0.x + 2 * u * t * p1.x + t * t * p2.x,
    y: u * u * p0.y + 2 * u * t * p1.y + t * t * p2.y,
  };
}

function curvePointsIntersectAnyBox(
  pts: GraphPoint[],
  boxes: Map<string, CardBox>,
  skipIds: ReadonlySet<string>,
  pad = 4,
): boolean {
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1];
    const b = pts[i];
    for (const [id, box] of boxes) {
      if (skipIds.has(id)) continue;
      // Sample midpoint too for accurate curve-vs-AABB hit check
      const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
      if (
        (mid.x > box.x - pad && mid.x < box.x + box.width + pad && mid.y > box.y - pad && mid.y < box.y + box.height + pad) ||
        segmentIntersectsBox(a, b, box, pad)
      ) {
        return true;
      }
    }
  }
  return false;
}

function buildSmoothTreeBranchRoute(src: CardBox, tgt: CardBox): { path: string; points: GraphPoint[]; label: GraphPoint } {
  const srcCenterX = src.x + src.width / 2;
  const tgtCenterX = tgt.x + tgt.width / 2;
  const toRight = tgtCenterX >= srcCenterX;
  const from: GraphPoint = {
    x: toRight ? src.x + src.width : src.x,
    y: src.y + src.height / 2,
  };
  const to: GraphPoint = {
    x: toRight ? tgt.x : tgt.x + tgt.width,
    y: tgt.y + tgt.height / 2,
  };
  if (Math.abs(from.y - to.y) < 2) {
    const path = `M${from.x.toFixed(1)},${from.y.toFixed(1)} L${to.x.toFixed(1)},${to.y.toFixed(1)}`;
    return { path, points: [from, to], label: { x: (from.x + to.x) / 2, y: (from.y + to.y) / 2 } };
  }
  const dx = to.x - from.x;
  const c1: GraphPoint = { x: from.x + dx * 0.46, y: from.y };
  const c2: GraphPoint = { x: from.x + dx * 0.54, y: to.y };
  const path = `M${from.x.toFixed(1)},${from.y.toFixed(1)} C${c1.x.toFixed(1)},${c1.y.toFixed(1)} ${c2.x.toFixed(1)},${c2.y.toFixed(1)} ${to.x.toFixed(1)},${to.y.toFixed(1)}`;
  const points = [0, 0.25, 0.5, 0.75, 1].map((t) => cubicPoint(from, c1, c2, to, t));
  return { path, points, label: points[2] };
}

function buildSpineRoute(src: CardBox, tgt: CardBox): { path: string; points: GraphPoint[]; label: GraphPoint } {
  const from: GraphPoint = { x: src.x + src.width / 2, y: src.y + src.height };
  const to: GraphPoint = { x: tgt.x + tgt.width / 2, y: tgt.y };
  if (Math.abs(from.x - to.x) < 12) {
    const path = `M${from.x.toFixed(1)},${from.y.toFixed(1)} L${to.x.toFixed(1)},${to.y.toFixed(1)}`;
    return { path, points: [from, to], label: { x: (from.x + to.x) / 2, y: (from.y + to.y) / 2 } };
  }
  const midY = (from.y + to.y) / 2;
  const c1: GraphPoint = { x: from.x, y: midY };
  const c2: GraphPoint = { x: to.x, y: midY };
  const path = `M${from.x.toFixed(1)},${from.y.toFixed(1)} C${c1.x.toFixed(1)},${c1.y.toFixed(1)} ${c2.x.toFixed(1)},${c2.y.toFixed(1)} ${to.x.toFixed(1)},${to.y.toFixed(1)}`;
  const points = [0, 0.25, 0.5, 0.75, 1].map((t) => cubicPoint(from, c1, c2, to, t));
  return { path, points, label: points[2] };
}

function buildNaturalCrossRoute(
  edge: Edge,
  src: CardBox,
  tgt: CardBox,
  boxes: Map<string, CardBox>,
  cat: RelationCategory,
  srcCats: RelationCategory[],
  tgtCats: RelationCategory[],
): { path: string; points: GraphPoint[]; label: GraphPoint } {
  if (edge.source === edge.target) {
    const from: GraphPoint = { x: src.x + src.width, y: src.y + src.height * 0.4 };
    const to: GraphPoint = { x: src.x + src.width, y: src.y + src.height * 0.65 };
    const c1: GraphPoint = { x: from.x + 52, y: from.y - 34 };
    const c2: GraphPoint = { x: to.x + 52, y: to.y + 34 };
    const path = `M${from.x.toFixed(1)},${from.y.toFixed(1)} C${c1.x.toFixed(1)},${c1.y.toFixed(1)} ${c2.x.toFixed(1)},${c2.y.toFixed(1)} ${to.x.toFixed(1)},${to.y.toFixed(1)}`;
    const points = [0, 0.25, 0.5, 0.75, 1].map((t) => cubicPoint(from, c1, c2, to, t));
    return { path, points, label: points[2] };
  }

  const { srcSide, tgtSide } = selectBestPorts(src, tgt);
  const from = portPoint(src, srcSide, cat, srcCats);
  const to = portPoint(tgt, tgtSide, cat, tgtCats);
  const sNorm = portNormal(srcSide);
  const tNorm = portNormal(tgtSide);
  const dist = Math.hypot(to.x - from.x, to.y - from.y);
  const handle = Math.min(110, Math.max(34, dist * 0.36));
  const c1: GraphPoint = { x: from.x + sNorm.x * handle, y: from.y + sNorm.y * handle };
  const c2: GraphPoint = { x: to.x + tNorm.x * handle, y: to.y + tNorm.y * handle };
  const steps = Array.from({ length: 17 }, (_, i) => i / 16);
  const directSamples = steps.map((t) =>
    cubicPoint(from, c1, c2, to, t),
  );
  const skipIds = new Set([edge.source, edge.target]);

  if (!curvePointsIntersectAnyBox(directSamples, boxes, skipIds, 2) && !polylineIntersectsAnyBox(directSamples, boxes, skipIds)) {
    const path = `M${from.x.toFixed(1)},${from.y.toFixed(1)} C${c1.x.toFixed(1)},${c1.y.toFixed(1)} ${c2.x.toFixed(1)},${c2.y.toFixed(1)} ${to.x.toFixed(1)},${to.y.toFixed(1)}`;
    return { path, points: directSamples, label: directSamples[8] };
  }

  // Gently arc around blocking cards without rectangular detours.
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const len = Math.max(1, Math.hypot(dx, dy));
  const nx = -dy / len;
  const ny = dx / len;
  const midX = (from.x + to.x) / 2;
  const midY = (from.y + to.y) / 2;
  for (const offset of [90, -90, 170, -170, 270, -270, 390, -390, 540, -540, 740, -740]) {
    const ctrl: GraphPoint = { x: midX + nx * offset, y: midY + ny * offset };
    const samples = steps.map((t) =>
      quadPoint(from, ctrl, to, t),
    );
    if (!curvePointsIntersectAnyBox(samples, boxes, skipIds, 2) && !polylineIntersectsAnyBox(samples, boxes, skipIds)) {
      const path = `M${from.x.toFixed(1)},${from.y.toFixed(1)} Q${ctrl.x.toFixed(1)},${ctrl.y.toFixed(1)} ${to.x.toFixed(1)},${to.y.toFixed(1)}`;
      return { path, points: samples, label: samples[8] };
    }
  }

  // Dense graph fallback: smooth outer cubic arc above/below or left/right of the graph bounds.
  const bounds = graphBounds(boxes.values());
  if (bounds) {
    const sideArcs: Array<[GraphPoint, GraphPoint, GraphPoint, GraphPoint]> = [
      // Same-column / adjacent-gutter smooth C-arcs (right-to-right / left-to-left)
      [{ x: src.x + src.width, y: src.y + src.height / 2 }, { x: src.x + src.width + 52, y: src.y + src.height / 2 }, { x: tgt.x + tgt.width + 52, y: tgt.y + tgt.height / 2 }, { x: tgt.x + tgt.width, y: tgt.y + tgt.height / 2 }],
      [{ x: src.x, y: src.y + src.height / 2 }, { x: src.x - 52, y: src.y + src.height / 2 }, { x: tgt.x - 52, y: tgt.y + tgt.height / 2 }, { x: tgt.x, y: tgt.y + tgt.height / 2 }],
      // Outer perimeter smooth cubic arcs
      [from, { x: from.x, y: bounds.y - 54 }, { x: to.x, y: bounds.y - 54 }, to],
      [from, { x: from.x, y: bounds.y + bounds.height + 54 }, { x: to.x, y: bounds.y + bounds.height + 54 }, to],
      [from, { x: bounds.x - 54, y: from.y }, { x: bounds.x - 54, y: to.y }, to],
      [from, { x: bounds.x + bounds.width + 54, y: from.y }, { x: bounds.x + bounds.width + 54, y: to.y }, to],
    ];
    for (const [p0, oc1, oc2, p3] of sideArcs) {
      const samples = steps.map((t) => cubicPoint(p0, oc1, oc2, p3, t));
      if (!curvePointsIntersectAnyBox(samples, boxes, skipIds, 0)) {
        const path = `M${p0.x.toFixed(1)},${p0.y.toFixed(1)} C${oc1.x.toFixed(1)},${oc1.y.toFixed(1)} ${oc2.x.toFixed(1)},${oc2.y.toFixed(1)} ${p3.x.toFixed(1)},${p3.y.toFixed(1)}`;
        return { path, points: samples, label: samples[8] };
      }
    }
  }

  const fallbackPts = routeOrthogonalSmart(from, to, srcSide, tgtSide, boxes, skipIds, 0, 0);
  const midIdx = Math.floor(fallbackPts.length / 2);
  return {
    path: buildRoundedOrthogonalPath(fallbackPts, EDGE_CORNER_RADIUS),
    points: fallbackPts,
    label: fallbackPts[midIdx] ?? directSamples[8],
  };
}

export type RouteEdgesOptions = {
  treeMeta?: WorkbenchTreeMeta;
  style?: "curve" | "orthogonal";
};

/**
 * Route edges with:
 * - Natural vertical spine + smooth cubic Bezier tree branches in tree mode
 * - Direct, obstacle-clearing curves for non-tree cross-links and relation views
 * - Optional orthogonal routing when explicitly requested (e.g. ELK compatibility)
 * - Non-overlapping label placement
 */
export function routeWorkbenchEdgesWithJunctions(
  boxes: Map<string, CardBox>,
  edges: Edge[],
  elkEdgePoints?: Map<string, GraphPoint[]>,
  options?: RouteEdgesOptions,
): { routes: EdgeRoute[]; junctions: TrunkJunction[] } {
  const style = options?.style ?? (elkEdgePoints ? "orthogonal" : "curve");
  if (style === "curve") {
    const treeMeta = options?.treeMeta;
    const seen = new Set<string>();
    const valid = edges.filter((edge) => {
      const key = JSON.stringify([edge.source, edge.target, edge.data?.relation]);
      if (seen.has(key) || !boxes.has(edge.source) || !boxes.has(edge.target)) return false;
      seen.add(key);
      return true;
    });

    const routes: EdgeRoute[] = [];
    const spineTargets = new Set<string>();
    if (treeMeta?.spineEdges.length) {
      for (const spine of treeMeta.spineEdges) {
        const src = boxes.get(spine.source);
        const tgt = boxes.get(spine.target);
        if (!src || !tgt) continue;
        spineTargets.add(spine.target);
        const geom = buildSpineRoute(src, tgt);
        routes.push({
          edge: {
            id: spine.id,
            source: spine.source,
            target: spine.target,
            label: "包含",
            data: { relation: "contains" },
          },
          points: geom.points,
          path: geom.path,
          label: geom.label,
          relationCategory: "contains",
          isTreeEdge: true,
          isSpine: true,
          suppressLabel: true,
        });
      }
    }

    const sideCats = new Map<string, Set<RelationCategory>>();
    for (const edge of valid) {
      const cat = classifyRelation(edge);
      const src = boxes.get(edge.source)!;
      const tgt = boxes.get(edge.target)!;
      const ports = edge.source === edge.target ? { srcSide: "right" as const, tgtSide: "left" as const } : selectBestPorts(src, tgt);
      const sKey = `${edge.source}:${ports.srcSide}`;
      const tKey = `${edge.target}:${ports.tgtSide}`;
      if (!sideCats.has(sKey)) sideCats.set(sKey, new Set());
      if (!sideCats.has(tKey)) sideCats.set(tKey, new Set());
      sideCats.get(sKey)!.add(cat);
      sideCats.get(tKey)!.add(cat);
    }

    for (const edge of valid) {
      const cat = classifyRelation(edge);
      const isTreeEdge = Boolean(treeMeta?.treeEdgeIds.has(edge.id));
      // Root -> L1 main topic containment is already rendered cleanly along the central vertical spine.
      if (isTreeEdge && spineTargets.has(edge.target) && treeMeta?.depthById.get(edge.source) === 0) {
        continue;
      }
      const src = boxes.get(edge.source)!;
      const tgt = boxes.get(edge.target)!;
      if (isTreeEdge) {
        const geom = buildSmoothTreeBranchRoute(src, tgt);
        routes.push({
          edge,
          points: geom.points,
          path: geom.path,
          label: geom.label,
          relationCategory: cat,
          isTreeEdge: true,
          isSpine: false,
          suppressLabel: cat === "contains",
        });
      } else {
        const ports = edge.source === edge.target ? { srcSide: "right" as const, tgtSide: "left" as const } : selectBestPorts(src, tgt);
        const srcCats = [...(sideCats.get(`${edge.source}:${ports.srcSide}`) ?? [cat])];
        const tgtCats = [...(sideCats.get(`${edge.target}:${ports.tgtSide}`) ?? [cat])];
        const geom = buildNaturalCrossRoute(edge, src, tgt, boxes, cat, srcCats, tgtCats);
        routes.push({
          edge,
          points: geom.points,
          path: geom.path,
          label: geom.label,
          relationCategory: cat,
          isTreeEdge: false,
          isSpine: false,
        });
      }
    }

    const placedLabels: { x: number; y: number; w: number; h: number }[] = [];
    for (const route of routes) {
      if (route.suppressLabel || route.edge.label == null) continue;
      const text = String(route.edge.label);
      const w = Math.max(26, text.length * 12 + 10);
      const h = 18;
      const lx = route.label.x;
      let ly = route.label.y - 6;
      const overlaps = (cx: number, cy: number) => {
        for (const box of boxes.values()) {
          if (cx + w / 2 > box.x - 4 && cx - w / 2 < box.x + box.width + 4 && cy + h / 2 > box.y - 4 && cy - h / 2 < box.y + box.height + 4) {
            return true;
          }
        }
        for (const placed of placedLabels) {
          if (Math.abs(cx - placed.x) < (w + placed.w) / 2 + 4 && Math.abs(cy - placed.y) < (h + placed.h) / 2 + 2) {
            return true;
          }
        }
        return false;
      };
      if (overlaps(lx, ly)) {
        for (const dy of [-16, 16, -28, 28]) {
          if (!overlaps(lx, ly + dy)) {
            ly += dy;
            break;
          }
        }
      }
      route.label = { x: lx, y: ly };
      placedLabels.push({ x: lx, y: ly, w, h });
    }

    return { routes, junctions: [] };
  }

  const seen = new Set<string>();
  const valid = edges.filter((edge) => {
    const key = JSON.stringify([edge.source, edge.target, edge.data?.relation]);
    if (seen.has(key) || !boxes.has(edge.source) || !boxes.has(edge.target)) return false;
    seen.add(key);
    return true;
  });

  // Track which relation categories connect to each side of each node for port distribution.
  const sideCats = new Map<string, Set<RelationCategory>>();
  const edgePorts = new Map<string, { srcSide: PortSide; tgtSide: PortSide }>();
  for (const edge of valid) {
    const cat = classifyRelation(edge);
    const src = boxes.get(edge.source)!;
    const tgt = boxes.get(edge.target)!;
    const ports = edge.source === edge.target ? { srcSide: "right" as const, tgtSide: "left" as const } : selectBestPorts(src, tgt);
    edgePorts.set(edge.id, ports);
    const sKey = `${edge.source}:${ports.srcSide}`;
    const tKey = `${edge.target}:${ports.tgtSide}`;
    if (!sideCats.has(sKey)) sideCats.set(sKey, new Set());
    if (!sideCats.has(tKey)) sideCats.set(tKey, new Set());
    sideCats.get(sKey)!.add(cat);
    sideCats.get(tKey)!.add(cat);
  }

  // Group same-source (1-to-N) and same-target (N-to-1) right-to-left forward edges for clean shared trunks.
  const outTrunkGroups = new Map<string, Edge[]>();
  const inTrunkGroups = new Map<string, Edge[]>();
  for (const edge of valid) {
    if (edge.source === edge.target) continue;
    const ports = edgePorts.get(edge.id)!;
    if (ports.srcSide !== "right" || ports.tgtSide !== "left") continue;
    const src = boxes.get(edge.source)!;
    const tgt = boxes.get(edge.target)!;
    if (src.x + src.width + 24 <= tgt.x) {
      const cat = classifyRelation(edge);
      const outKey = `out::${edge.source}::${cat}::${Math.round(tgt.x / 40)}`;
      const outList = outTrunkGroups.get(outKey) ?? [];
      outList.push(edge);
      outTrunkGroups.set(outKey, outList);

      const inKey = `in::${edge.target}::${cat}::${Math.round((src.x + src.width) / 40)}`;
      const inList = inTrunkGroups.get(inKey) ?? [];
      inList.push(edge);
      inTrunkGroups.set(inKey, inList);
    }
  }

  const outGroupOfEdge = new Map<string, string>();
  for (const [k, list] of outTrunkGroups) {
    if (list.length >= 2) list.forEach((e) => outGroupOfEdge.set(e.id, k));
  }
  const inGroupOfEdge = new Map<string, string>();
  for (const [k, list] of inTrunkGroups) {
    if (list.length >= 2) list.forEach((e) => inGroupOfEdge.set(e.id, k));
  }

  // Resolve edges that belong to both a 1-to-N and N-to-1 group by keeping them in the larger group.
  const assignedOut = new Map<string, Edge[]>();
  const assignedIn = new Map<string, Edge[]>();
  for (const edge of valid) {
    const outK = outGroupOfEdge.get(edge.id);
    const inK = inGroupOfEdge.get(edge.id);
    if (!outK && !inK) continue;
    if (outK && (!inK || outTrunkGroups.get(outK)!.length >= inTrunkGroups.get(inK)!.length)) {
      const list = assignedOut.get(outK) ?? [];
      list.push(edge);
      assignedOut.set(outK, list);
    } else if (inK) {
      const list = assignedIn.get(inK) ?? [];
      list.push(edge);
      assignedIn.set(inK, list);
    }
  }

  const edgeTrunkInfo = new Map<string, { busX: number; groupKey: string; count: number; isFirst: boolean; kind: "out" | "in" }>();
  const junctions: TrunkJunction[] = [];
  let trunkIndex = 0;

  for (const [groupKey, groupEdges] of assignedOut) {
    if (groupEdges.length < 2) continue;
    const src = boxes.get(groupEdges[0].source)!;
    const minTargetX = Math.min(...groupEdges.map((e) => boxes.get(e.target)!.x));
    const gutterWidth = minTargetX - (src.x + src.width);
    if (gutterWidth < 24) continue;
    const cat = classifyRelation(groupEdges[0]);
    const catOffset = cat === "contains" ? -10 : cat === "association" ? 10 : 0;
    const busX = src.x + src.width + Math.max(18, Math.min(gutterWidth - 18, gutterWidth * 0.46 + catOffset + ((trunkIndex % 3) - 1) * 6));
    trunkIndex += 1;

    const sorted = [...groupEdges].sort((a, b) => boxes.get(a.target)!.y - boxes.get(b.target)!.y);
    const fromY = computeSidePortY(src, cat, [...(sideCats.get(`${groupEdges[0].source}:right`) ?? [cat])]);
    junctions.push({
      id: `junction-${groupKey}`,
      x: busX,
      y: fromY,
      source: groupEdges[0].source,
      relationCategory: cat,
      edgeIds: sorted.map((e) => e.id),
    });
    sorted.forEach((e, idx) => {
      edgeTrunkInfo.set(e.id, { busX, groupKey, count: sorted.length, isFirst: idx === 0, kind: "out" });
    });
  }

  for (const [groupKey, groupEdges] of assignedIn) {
    if (groupEdges.length < 2) continue;
    const tgt = boxes.get(groupEdges[0].target)!;
    const maxSourceRight = Math.max(...groupEdges.map((e) => boxes.get(e.source)!.x + boxes.get(e.source)!.width));
    const gutterWidth = tgt.x - maxSourceRight;
    if (gutterWidth < 24) continue;
    const cat = classifyRelation(groupEdges[0]);
    const catOffset = cat === "contains" ? -10 : cat === "association" ? 10 : 0;
    const busX = tgt.x - Math.max(18, Math.min(gutterWidth - 18, gutterWidth * 0.46 - catOffset + ((trunkIndex % 3) - 1) * 6));
    trunkIndex += 1;

    const sorted = [...groupEdges].sort((a, b) => boxes.get(a.source)!.y - boxes.get(b.source)!.y);
    const toY = computeSidePortY(tgt, cat, [...(sideCats.get(`${groupEdges[0].target}:left`) ?? [cat])]);
    junctions.push({
      id: `junction-${groupKey}`,
      x: busX,
      y: toY,
      source: groupEdges[0].target,
      relationCategory: cat,
      edgeIds: sorted.map((e) => e.id),
    });
    sorted.forEach((e, idx) => {
      edgeTrunkInfo.set(e.id, { busX, groupKey, count: sorted.length, isFirst: idx === 0, kind: "in" });
    });
  }

  let corridorLane = 0;
  let gutterLane = 0;

  const routes: EdgeRoute[] = valid.map((edge) => {
    const src = boxes.get(edge.source)!;
    const tgt = boxes.get(edge.target)!;
    const cat = classifyRelation(edge);
    const { srcSide, tgtSide } = edgePorts.get(edge.id)!;
    const from = portPoint(src, srcSide, cat, [...(sideCats.get(`${edge.source}:${srcSide}`) ?? [cat])]);
    const to = portPoint(tgt, tgtSide, cat, [...(sideCats.get(`${edge.target}:${tgtSide}`) ?? [cat])]);

    const trunk = edgeTrunkInfo.get(edge.id);
    let points: GraphPoint[];

    if (edge.source === edge.target) {
      const outX = src.x + src.width + 24;
      const loopY = src.y - 18;
      const inX = src.x - 24;
      points = [from, { x: outX, y: from.y }, { x: outX, y: loopY }, { x: inX, y: loopY }, { x: inX, y: to.y }, to];
    } else if (trunk) {
      const candidate = simplifyOrthogonalPoints([
        from,
        { x: trunk.busX, y: from.y },
        { x: trunk.busX, y: to.y },
        to,
      ]);
      const skipIds = new Set([edge.source, edge.target]);
      if (!polylineIntersectsAnyBox(candidate, boxes, skipIds)) {
        points = candidate;
      } else {
        const lane = corridorLane++;
        const cy = findClearCorridorY((from.y + to.y) / 2, from.x, to.x, boxes, lane);
        const endX = to.x - 20 - (lane % 3) * 6;
        const trunkCorridor = simplifyOrthogonalPoints([
          from,
          { x: trunk.busX, y: from.y },
          { x: trunk.busX, y: cy },
          { x: endX, y: cy },
          { x: endX, y: to.y },
          to,
        ]);
        points = !polylineIntersectsAnyBox(trunkCorridor, boxes, skipIds)
          ? trunkCorridor
          : routeOrthogonalSmart(from, to, srcSide, tgtSide, boxes, skipIds, corridorLane++, gutterLane++);
      }
    } else {
      const elkPts = elkEdgePoints?.get(edge.id);
      const skipIds = new Set([edge.source, edge.target]);
      if (elkPts && elkPts.length >= 2 && srcSide === "right" && tgtSide === "left") {
        const snapped = simplifyOrthogonalPoints([from, ...elkPts.slice(1, -1), to]);
        if (!polylineIntersectsAnyBox(snapped, boxes, skipIds)) {
          points = snapped;
        } else {
          points = routeOrthogonalSmart(from, to, srcSide, tgtSide, boxes, skipIds, corridorLane++, gutterLane++);
        }
      } else {
        points = routeOrthogonalSmart(from, to, srcSide, tgtSide, boxes, skipIds, corridorLane++, gutterLane++);
      }
    }

    const bestSeg = points.slice(1).map((point, i) => ({
      x: (point.x + points[i].x) / 2,
      y: (point.y + points[i].y) / 2,
      horizontal: Math.abs(point.y - points[i].y) < 1,
      length: Math.abs(point.x - points[i].x) + Math.abs(point.y - points[i].y),
    })).reduce((best, seg) => {
      const scoreA = seg.length + (seg.horizontal ? 24 : 0);
      const scoreB = best.length + (best.horizontal ? 24 : 0);
      return scoreA > scoreB ? seg : best;
    });

    return {
      edge,
      points,
      path: buildRoundedOrthogonalPath(points, EDGE_CORNER_RADIUS),
      label: { x: bestSeg.x, y: bestSeg.y },
      relationCategory: cat,
      sharedTrunk: Boolean(trunk),
      suppressLabel: Boolean(trunk && !trunk.isFirst && cat === "contains"),
    };
  });

  // Deduplicate / nudge labels so they never overlap cards or each other.
  const placedLabels: { x: number; y: number; w: number; h: number }[] = [];
  for (const route of routes) {
    if (route.suppressLabel || route.edge.label == null) continue;
    const text = String(route.edge.label);
    const w = Math.max(26, text.length * 12 + 10);
    const h = 18;
    let lx = route.label.x;
    let ly = route.label.y - 6;
    const overlaps = (cx: number, cy: number) => {
      for (const box of boxes.values()) {
        if (cx + w / 2 > box.x - 4 && cx - w / 2 < box.x + box.width + 4 && cy + h / 2 > box.y - 4 && cy - h / 2 < box.y + box.height + 4) {
          return true;
        }
      }
      for (const placed of placedLabels) {
        if (Math.abs(cx - placed.x) < (w + placed.w) / 2 + 4 && Math.abs(cy - placed.y) < (h + placed.h) / 2 + 2) {
          return true;
        }
      }
      return false;
    };
    if (overlaps(lx, ly)) {
      const offsets = [-16, 16, -28, 28];
      for (const dy of offsets) {
        if (!overlaps(lx, ly + dy)) {
          ly += dy;
          break;
        }
      }
    }
    route.label = { x: lx, y: ly };
    placedLabels.push({ x: lx, y: ly, w, h });
  }

  return { routes, junctions };
}

function routeOrthogonalSmart(
  from: GraphPoint,
  to: GraphPoint,
  srcSide: PortSide,
  tgtSide: PortSide,
  boxes: Map<string, CardBox>,
  skipIds: ReadonlySet<string>,
  corridorLane: number,
  gutterLane: number,
): GraphPoint[] {
  const sNorm = portNormal(srcSide);
  const tNorm = portNormal(tgtSide);
  const isHorizSrc = sNorm.x !== 0;
  const isHorizTgt = tNorm.x !== 0;

  // 1. Try 0-bend straight line if ports are aligned and facing each other
  if (isHorizSrc && isHorizTgt && sNorm.x === -tNorm.x) {
    const facing = sNorm.x > 0 ? to.x > from.x : to.x < from.x;
    if (facing && Math.abs(from.y - to.y) < 2) {
      const straight = [from, { x: to.x, y: from.y }];
      if (!polylineIntersectsAnyBox(straight, boxes, skipIds)) return straight;
    }
    // 2. Try 2-bend Z-shape if facing each other
    if (facing) {
      const span = Math.abs(to.x - from.x);
      const jitter = span > 64 ? ((gutterLane % 5) - 2) * 6 : 0;
      const midX = (from.x + to.x) / 2 + jitter;
      const zShape = simplifyOrthogonalPoints([from, { x: midX, y: from.y }, { x: midX, y: to.y }, to]);
      if (!polylineIntersectsAnyBox(zShape, boxes, skipIds)) return zShape;
    }
  } else if (!isHorizSrc && !isHorizTgt && sNorm.y === -tNorm.y) {
    const facing = sNorm.y > 0 ? to.y > from.y : to.y < from.y;
    if (facing && Math.abs(from.x - to.x) < 2) {
      const straight = [from, { x: from.x, y: to.y }];
      if (!polylineIntersectsAnyBox(straight, boxes, skipIds)) return straight;
    }
    if (facing) {
      const span = Math.abs(to.y - from.y);
      const jitter = span > 64 ? ((gutterLane % 5) - 2) * 6 : 0;
      const midY = (from.y + to.y) / 2 + jitter;
      const zShape = simplifyOrthogonalPoints([from, { x: from.x, y: midY }, { x: to.x, y: midY }, to]);
      if (!polylineIntersectsAnyBox(zShape, boxes, skipIds)) return zShape;
    }
  } else if (isHorizSrc !== isHorizTgt) {
    // 3. Try 1-bend L-shape when orthogonal ports face each other
    const corner = isHorizSrc ? { x: to.x, y: from.y } : { x: from.x, y: to.y };
    const validSrc = isHorizSrc ? (corner.x - from.x) * sNorm.x > 4 : (corner.y - from.y) * sNorm.y > 4;
    const validTgt = isHorizTgt ? (corner.x - to.x) * tNorm.x > 4 : (corner.y - to.y) * tNorm.y > 4;
    if (validSrc && validTgt) {
      const lShape = simplifyOrthogonalPoints([from, corner, to]);
      if (!polylineIntersectsAnyBox(lShape, boxes, skipIds)) return lShape;
    }
  }

  // 4. Obstacle-avoiding Hanan grid A* search
  const astar = routeOrthogonalAStar(from, to, srcSide, tgtSide, boxes, skipIds);
  if (astar) return astar;

  // 5. Guaranteed clear outer corridor fallback
  return routeOrthogonalFallback(from, to, srcSide, tgtSide, boxes, skipIds, corridorLane, gutterLane);
}

function routeOrthogonalAStar(
  from: GraphPoint,
  to: GraphPoint,
  srcSide: PortSide,
  tgtSide: PortSide,
  boxes: Map<string, CardBox>,
  skipIds: ReadonlySet<string>,
): GraphPoint[] | null {
  const sNorm = portNormal(srcSide);
  const tNorm = portNormal(tgtSide);
  const stub = 18;
  const fromStub = { x: from.x + sNorm.x * stub, y: from.y + sNorm.y * stub };
  const toStub = { x: to.x + tNorm.x * stub, y: to.y + tNorm.y * stub };

  // Only include boxes near the bounding region of fromStub..toStub for O(1)-ish speed on large graphs.
  const regionPad = 240;
  const rMinX = Math.min(fromStub.x, toStub.x) - regionPad;
  const rMaxX = Math.max(fromStub.x, toStub.x) + regionPad;
  const rMinY = Math.min(fromStub.y, toStub.y) - regionPad;
  const rMaxY = Math.max(fromStub.y, toStub.y) + regionPad;

  const allBoxes = [...boxes.entries()].filter(
    ([, b]) => b.x + b.width >= rMinX && b.x <= rMaxX && b.y + b.height >= rMinY && b.y <= rMaxY,
  );
  // If stubs themselves land inside a foreign box, bail to fallback.
  for (const [id, b] of boxes) {
    if (skipIds.has(id)) continue;
    if (fromStub.x > b.x && fromStub.x < b.x + b.width && fromStub.y > b.y && fromStub.y < b.y + b.height) return null;
    if (toStub.x > b.x && toStub.x < b.x + b.width && toStub.y > b.y && toStub.y < b.y + b.height) return null;
  }

  const margin = 16;
  const xsSet = new Set<number>([fromStub.x, toStub.x]);
  const ysSet = new Set<number>([fromStub.y, toStub.y]);
  for (const [, b] of allBoxes) {
    xsSet.add(b.x - margin);
    xsSet.add(b.x + b.width + margin);
    ysSet.add(b.y - margin);
    ysSet.add(b.y + b.height + margin);
  }
  const xs = [...xsSet].sort((a, b) => a - b);
  const ys = [...ysSet].sort((a, b) => a - b);
  const nx = xs.length;
  const ny = ys.length;
  if (nx * ny > 2500) return null;

  const startIx = xs.indexOf(fromStub.x);
  const startIy = ys.indexOf(fromStub.y);
  const goalIx = xs.indexOf(toStub.x);
  const goalIy = ys.indexOf(toStub.y);
  if (startIx < 0 || startIy < 0 || goalIx < 0 || goalIy < 0) return null;

  const segmentClear = (ax: number, ay: number, bx: number, by: number) => {
    const minX = Math.min(ax, bx);
    const maxX = Math.max(ax, bx);
    const minY = Math.min(ay, by);
    const maxY = Math.max(ay, by);
    for (const [, b] of allBoxes) {
      if (maxX > b.x - 2 && minX < b.x + b.width + 2 && maxY > b.y - 2 && minY < b.y + b.height + 2) {
        return false;
      }
    }
    return true;
  };

  // State key: (ix * ny + iy) * 4 + dir (0=R, 1=L, 2=D, 3=U)
  const totalStates = nx * ny * 4;
  const gScore = new Float64Array(totalStates).fill(Infinity);
  const parent = new Int32Array(totalStates).fill(-1);
  const closed = new Uint8Array(totalStates);

  const initDir = sNorm.x > 0 ? 0 : sNorm.x < 0 ? 1 : sNorm.y > 0 ? 2 : 3;
  const startState = (startIx * ny + startIy) * 4 + initDir;
  gScore[startState] = 0;

  const open: number[] = [startState];
  const fScore = new Float64Array(totalStates).fill(Infinity);
  fScore[startState] = Math.abs(toStub.x - fromStub.x) + Math.abs(toStub.y - fromStub.y);

  const dirs = [
    [1, 0],
    [-1, 0],
    [0, 1],
    [0, -1],
  ] as const;

  let bestGoalState = -1;
  let iterations = 0;
  const maxIterations = 2400;

  while (open.length > 0 && iterations++ < maxIterations) {
    let bestIdx = 0;
    let bestF = fScore[open[0]];
    for (let i = 1; i < open.length; i++) {
      const f = fScore[open[i]];
      if (f < bestF) {
        bestF = f;
        bestIdx = i;
      }
    }
    const curr = open[bestIdx];
    open[bestIdx] = open[open.length - 1];
    open.pop();

    if (closed[curr]) continue;
    closed[curr] = 1;

    const dir = curr % 4;
    const cell = (curr - dir) / 4;
    const iy = cell % ny;
    const ix = (cell - iy) / ny;

    if (ix === goalIx && iy === goalIy) {
      bestGoalState = curr;
      break;
    }

    const cx = xs[ix];
    const cy = ys[iy];

    for (let nd = 0; nd < 4; nd++) {
      const nix = ix + dirs[nd][0];
      const niy = iy + dirs[nd][1];
      if (nix < 0 || nix >= nx || niy < 0 || niy >= ny) continue;
      const nState = (nix * ny + niy) * 4 + nd;
      if (closed[nState]) continue;

      const nxp = xs[nix];
      const nyp = ys[niy];
      if (!segmentClear(cx, cy, nxp, nyp)) continue;

      const dist = Math.abs(nxp - cx) + Math.abs(nyp - cy);
      const bendCost = nd !== dir ? 65 : 0;
      const tentativeG = gScore[curr] + dist + bendCost;

      if (tentativeG < gScore[nState]) {
        gScore[nState] = tentativeG;
        parent[nState] = curr;
        fScore[nState] = tentativeG + Math.abs(toStub.x - nxp) + Math.abs(toStub.y - nyp);
        open.push(nState);
      }
    }
  }

  if (bestGoalState === -1) return null;

  const gridPoints: GraphPoint[] = [];
  let trace = bestGoalState;
  while (trace !== -1) {
    const d = trace % 4;
    const c = (trace - d) / 4;
    const iy = c % ny;
    const ix = (c - iy) / ny;
    gridPoints.push({ x: xs[ix], y: ys[iy] });
    trace = parent[trace];
  }
  gridPoints.reverse();

  const full = simplifyOrthogonalPoints([from, ...gridPoints, to]);
  if (polylineIntersectsAnyBox(full, boxes, skipIds)) return null;
  return full;
}

function routeOrthogonalFallback(
  from: GraphPoint,
  to: GraphPoint,
  srcSide: PortSide,
  tgtSide: PortSide,
  boxes: Map<string, CardBox>,
  skipIds: ReadonlySet<string>,
  corridorLane: number,
  gutterLane: number,
): GraphPoint[] {
  const sNorm = portNormal(srcSide);
  const tNorm = portNormal(tgtSide);
  const stub = 18 + (gutterLane % 4) * 6;
  const fromStub = { x: from.x + sNorm.x * stub, y: from.y + sNorm.y * stub };
  const toStub = { x: to.x + tNorm.x * stub, y: to.y + tNorm.y * stub };

  if (srcSide === "right" && tgtSide === "left" && from.x + 24 <= to.x) {
    if (Math.abs(from.y - to.y) < 2) {
      const straight = [from, { x: to.x, y: from.y }];
      if (!polylineIntersectsAnyBox(straight, boxes)) return straight;
    }
    const midX = (from.x + to.x) / 2 + ((gutterLane % 5) - 2) * 8;
    const zShape = simplifyOrthogonalPoints([from, { x: midX, y: from.y }, { x: midX, y: to.y }, to]);
    if (!polylineIntersectsAnyBox(zShape, boxes)) return zShape;
  }

  const minX = Math.min(fromStub.x, toStub.x);
  const maxX = Math.max(fromStub.x, toStub.x);
  const preferredCorridorY = findClearCorridorY((fromStub.y + toStub.y) / 2, minX, maxX, boxes, corridorLane);
  const candidate = simplifyOrthogonalPoints([
    from,
    fromStub,
    { x: fromStub.x, y: preferredCorridorY },
    { x: toStub.x, y: preferredCorridorY },
    toStub,
    to,
  ]);
  if (!polylineIntersectsAnyBox(candidate, boxes)) return candidate;

  let minY = Infinity;
  let maxY = -Infinity;
  for (const box of boxes.values()) {
    minY = Math.min(minY, box.y);
    maxY = Math.max(maxY, box.y + box.height);
  }
  const outerTop = minY - 24 - (corridorLane % 6) * 10;
  const outerBottom = maxY + 24 + (corridorLane % 6) * 10;
  const outerY = Math.abs(outerTop - (from.y + to.y) / 2) <= Math.abs(outerBottom - (from.y + to.y) / 2) ? outerTop : outerBottom;

  const srcLead: GraphPoint[] = [from, fromStub];
  if (sNorm.y !== 0 && (outerY - fromStub.y) * sNorm.y < 0) {
    const sideX = fromStub.x + 130 + (gutterLane % 4) * 8;
    srcLead.push({ x: sideX, y: fromStub.y }, { x: sideX, y: outerY });
  } else {
    srcLead.push({ x: fromStub.x, y: outerY });
  }

  const tgtLead: GraphPoint[] = [];
  if (tNorm.y !== 0 && (outerY - toStub.y) * tNorm.y < 0) {
    const sideX = toStub.x - 130 - (gutterLane % 4) * 8;
    tgtLead.push({ x: sideX, y: outerY }, { x: sideX, y: toStub.y });
  } else {
    tgtLead.push({ x: toStub.x, y: outerY });
  }

  const outerPath = simplifyOrthogonalPoints([...srcLead, ...tgtLead, toStub, to]);
  if (!polylineIntersectsAnyBox(outerPath, boxes, skipIds)) return outerPath;

  return simplifyOrthogonalPoints([
    from,
    fromStub,
    { x: fromStub.x, y: outerY },
    { x: toStub.x, y: outerY },
    toStub,
    to,
  ]);
}

export function routeWorkbenchEdges(
  boxes: Map<string, CardBox>,
  edges: Edge[],
  elkEdgePoints?: Map<string, GraphPoint[]>,
  options?: RouteEdgesOptions,
): EdgeRoute[] {
  return routeWorkbenchEdgesWithJunctions(boxes, edges, elkEdgePoints, options).routes;
}

/**
 * Place newly added nodes near connected existing nodes without moving any existing node.
 */
export function placeNewNodesAroundExisting(
  nodes: StructuralNode[],
  edges: Edge[],
  existingPositions: Record<string, GraphPoint>,
  fallbackBoxes: Map<string, CardBox>,
): Record<string, GraphPoint> {
  const result: Record<string, GraphPoint> = {};
  const placedBoxes: Array<{ x: number; y: number; width: number; height: number }> = [];

  for (const node of nodes) {
    const saved = existingPositions[node.id];
    if (saved) {
      result[node.id] = saved;
      placedBoxes.push({
        x: saved.x,
        y: saved.y,
        width: node.root ? CARD.goalWidth : CARD.width,
        height: CARD.height,
      });
    }
  }

  const overlapsAny = (x: number, y: number, w: number, h: number, pad = 24) =>
    placedBoxes.some(
      (b) => x + w + pad > b.x && x - pad < b.x + b.width && y + h + pad > b.y && y - pad < b.y + b.height,
    );

  for (const node of nodes) {
    if (result[node.id]) continue;
    const width = node.root ? CARD.goalWidth : CARD.width;
    const height = CARD.height;

    const candidates: GraphPoint[] = [];
    for (const edge of edges) {
      if (edge.target === node.id && result[edge.source]) {
        const anchor = result[edge.source];
        candidates.push(
          { x: anchor.x + CARD.column, y: anchor.y },
          { x: anchor.x + CARD.column, y: anchor.y + CARD.row },
          { x: anchor.x + CARD.column, y: anchor.y - CARD.row },
          { x: anchor.x, y: anchor.y + CARD.row },
        );
      } else if (edge.source === node.id && result[edge.target]) {
        const anchor = result[edge.target];
        candidates.push(
          { x: anchor.x - CARD.column, y: anchor.y },
          { x: anchor.x - CARD.column, y: anchor.y + CARD.row },
          { x: anchor.x, y: anchor.y - CARD.row },
        );
      }
    }

    const fb = fallbackBoxes.get(node.id);
    if (fb) candidates.push({ x: fb.x, y: fb.y });

    let chosen: GraphPoint | undefined = candidates.find((pt) => !overlapsAny(pt.x, pt.y, width, height));
    if (!chosen) {
      const base = fb ?? { x: 0, y: 0 };
      for (let step = 1; step <= 24 && !chosen; step++) {
        for (const [dx, dy] of [[0, step], [step, 0], [0, -step], [-step, 0], [step, step]]) {
          const cx = base.x + dx * (CARD.width + 40);
          const cy = base.y + dy * (CARD.height + 36);
          if (!overlapsAny(cx, cy, width, height)) {
            chosen = { x: cx, y: cy };
            break;
          }
        }
      }
    }

    const finalPos = chosen ?? { x: fb?.x ?? 0, y: fb?.y ?? 0 };
    result[node.id] = finalPos;
    placedBoxes.push({ x: finalPos.x, y: finalPos.y, width, height });
  }

  return result;
}

/**
 * Compute lightweight alignment snap & visual guide lines while dragging a node.
 */
export function computeAlignmentGuides(
  draggedId: string,
  candidatePos: GraphPoint,
  boxes: Map<string, CardBox>,
  threshold = 6,
): { snappedX: number; snappedY: number; guides: AlignmentGuide[] } {
  const draggedBox = boxes.get(draggedId);
  if (!draggedBox) return { snappedX: candidatePos.x, snappedY: candidatePos.y, guides: [] };

  const w = draggedBox.width;
  const h = draggedBox.height;
  let bestDx = threshold + 1;
  let bestDy = threshold + 1;
  let snappedX = candidatePos.x;
  let snappedY = candidatePos.y;
  let vGuide: AlignmentGuide | null = null;
  let hGuide: AlignmentGuide | null = null;

  const dragXs = [
    { val: candidatePos.x, offset: 0 },
    { val: candidatePos.x + w / 2, offset: w / 2 },
    { val: candidatePos.x + w, offset: w },
  ];
  const dragYs = [
    { val: candidatePos.y, offset: 0 },
    { val: candidatePos.y + h / 2, offset: h / 2 },
    { val: candidatePos.y + h, offset: h },
  ];

  for (const [id, box] of boxes) {
    if (id === draggedId) continue;
    const otherXs = [box.x, box.x + box.width / 2, box.x + box.width];
    const otherYs = [box.y, box.y + box.height / 2, box.y + box.height];

    for (const dx of dragXs) {
      for (const ox of otherXs) {
        const diff = Math.abs(dx.val - ox);
        if (diff <= threshold && diff < bestDx) {
          bestDx = diff;
          snappedX = ox - dx.offset;
          vGuide = {
            orientation: "vertical",
            pos: ox,
            start: Math.min(candidatePos.y, box.y) - 16,
            end: Math.max(candidatePos.y + h, box.y + box.height) + 16,
          };
        }
      }
    }

    for (const dy of dragYs) {
      for (const oy of otherYs) {
        const diff = Math.abs(dy.val - oy);
        if (diff <= threshold && diff < bestDy) {
          bestDy = diff;
          snappedY = oy - dy.offset;
          hGuide = {
            orientation: "horizontal",
            pos: oy,
            start: Math.min(candidatePos.x, box.x) - 16,
            end: Math.max(candidatePos.x + w, box.x + box.width) + 16,
          };
        }
      }
    }
  }

  const guides: AlignmentGuide[] = [];
  if (vGuide) guides.push(vGuide);
  if (hGuide) guides.push(hGuide);
  return { snappedX, snappedY, guides };
}
