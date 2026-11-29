import type { Edge } from "@xyflow/react";

import type { KnowledgeNode } from "./knowledge-graph";

/** Knowledge-tree geometry (px). */
export const TREE_CARD_W = 220;
export const TREE_MAIN_W = 236;
export const TREE_ROOT_SIZE = 44;
export const TREE_NODE_H = 168;
export const TREE_ROW_GAP = 18;
export const TREE_BRANCH_EDGE_GAP = 56;
export const TREE_LEVEL_GAP = TREE_CARD_W + TREE_BRANCH_EDGE_GAP;
export const TREE_MAIN_LEVEL_GAP = (TREE_MAIN_W + TREE_CARD_W) / 2 + TREE_BRANCH_EDGE_GAP;
export const TREE_MAIN_GAP = 26;
export const TREE_SUBTREE_GAP = 22;
export const TREE_ROOT_GAP = 36;
export const TREE_MAIN_BAND_FLOOR = TREE_NODE_H;

function visualCharUnits(text: string): number {
  let units = 0;
  for (const ch of text) {
    units += ch.charCodeAt(0) > 127 ? 1 : 0.56;
  }
  return units;
}

/**
 * Estimate the real rendered height of an original `.knowledge-node.is-tree-card`
 * without shrinking fonts or cards. Matches the CSS `min-height: 168px` floor
 * and adds room when 2-line titles, 2-line summaries, or achievement badges wrap.
 */
export function estimateTreeNodeHeight(node: KnowledgeNode, isRoot: boolean): number {
  if (isRoot) return TREE_ROOT_SIZE;
  const label = typeof node.data.label === "string" ? node.data.label.trim() : "";
  const description = typeof node.data.description === "string" ? node.data.description.trim() : "";
  const labelLines = label ? Math.min(2, Math.max(1, Math.ceil(visualCharUnits(label) / 13))) : 1;
  const summaryLines = description ? Math.min(2, Math.max(1, Math.ceil(visualCharUnits(description) / 16))) : 0;
  const hasAchievement = node.data.achievementScore != null;
  const estimated =
    27 + // vertical padding (13 + 14)
    18 + // meta row
    labelLines * 19 + // title (14px * 1.3)
    (hasAchievement ? 24 : 0) +
    (summaryLines > 0 ? 2 + summaryLines * 18 : 0) + // summary (12px * 1.45)
    26 + // status row
    30 + // hover CTA slot
    12; // grid gaps
  return Math.max(TREE_NODE_H, Math.ceil(estimated));
}

export type TreeNodeKind = "root" | "main" | "branch-left" | "branch-right";

export type TreeLayoutItem = {
  id: string;
  x: number;
  y: number;
  width: number;
  height: number;
  depth: number;
  kind: TreeNodeKind;
  branchSide?: "left" | "right";
  step?: number;
  stepTotal?: number;
  parentId?: string;
};

export type TreeLayoutEdge = {
  id: string;
  source: string;
  target: string;
  spine: boolean;
  side?: "left" | "right";
  active: boolean;
};

export type KnowledgeTreeLayout = {
  items: TreeLayoutItem[];
  edges: TreeLayoutEdge[];
  positions: Record<string, { x: number; y: number }>;
  depths: Record<string, number>;
  maxDepth: number;
  parentByChild: Map<string, string>;
  childrenByParent: Map<string, string[]>;
};

function relationOf(edge: Edge) {
  const data = edge.data;
  if (!data || typeof data !== "object") return undefined;
  const relation = (data as Record<string, unknown>).relation;
  return typeof relation === "string" ? relation : undefined;
}

export type StructuralTreeNode = { id: string; root: boolean };

/**
 * Shared structural hierarchy builder for tree layouts.
 * Prefers explicit `contains` edges for parent-child structure, then optionally
 * attaches remaining parentless nodes via `prerequisite` edges so prerequisite-
 * chained graphs still form a coherent tree without duplicating nodes or cycles.
 */
export function buildStructuralTreeHierarchy(
  nodes: StructuralTreeNode[],
  edges: Edge[],
  options?: { fallbackToPrerequisite?: boolean; fallbackToAnyEdge?: boolean },
) {
  const ids = new Set(nodes.map((node) => node.id));
  const nodeOrder = new Map(nodes.map((node, index) => [node.id, index]));
  const children = new Map<string, string[]>();
  const parentByChild = new Map<string, string>();
  const treeEdgeIds = new Set<string>();
  nodes.forEach((node) => {
    children.set(node.id, []);
  });

  const usableEdges = edges.filter(
    (edge) =>
      ids.has(edge.source) &&
      ids.has(edge.target) &&
      edge.source !== edge.target,
  );
  const explicitRootIds = new Set(
    nodes.filter((node) => node.root).map((node) => node.id),
  );
  const sortEdges = (list: Edge[]) =>
    [...list].sort(
      (left, right) =>
        (nodeOrder.get(left.source) ?? 0) - (nodeOrder.get(right.source) ?? 0) ||
        (nodeOrder.get(left.target) ?? 0) - (nodeOrder.get(right.target) ?? 0),
    );

  const components = new Map(nodes.map((node) => [node.id, node.id]));
  const componentOf = (id: string): string => {
    let root = id;
    while (components.get(root) !== root) root = components.get(root)!;
    while (id !== root) {
      const next = components.get(id)!;
      components.set(id, root);
      id = next;
    }
    return root;
  };
  const attachPass = (passEdges: Edge[]) => {
    for (const edge of sortEdges(passEdges)) {
      if (
        explicitRootIds.has(edge.target) ||
        parentByChild.has(edge.target) ||
        componentOf(edge.source) === componentOf(edge.target)
      ) {
        continue;
      }
      children.get(edge.source)?.push(edge.target);
      parentByChild.set(edge.target, edge.source);
      treeEdgeIds.add(edge.id);
      components.set(componentOf(edge.target), componentOf(edge.source));
    }
  };

  const containmentEdges = usableEdges.filter((edge) => relationOf(edge) === "contains");
  if (containmentEdges.length) {
    attachPass(containmentEdges);
    if (options?.fallbackToPrerequisite) {
      attachPass(usableEdges.filter((edge) => relationOf(edge) === "prerequisite"));
    }
  } else if (options?.fallbackToAnyEdge !== false) {
    attachPass(usableEdges.filter((edge) => relationOf(edge) === "prerequisite"));
    attachPass(usableEdges);
  }

  for (const childIds of children.values()) {
    childIds.sort(
      (left, right) =>
        (nodeOrder.get(left) ?? 0) - (nodeOrder.get(right) ?? 0),
    );
  }

  const roots = [
    ...nodes.filter((node) => explicitRootIds.has(node.id)).map((node) => node.id),
    ...nodes.filter((node) => !explicitRootIds.has(node.id) && !parentByChild.has(node.id)).map((node) => node.id),
  ];

  return { children, parentByChild, treeEdgeIds, rootId: roots[0] ?? nodes[0]?.id, nodeOrder };
}

/**
 * Build the containment hierarchy used for teaching-tree layout.
 * Prefer explicit `contains` edges; fall back to all edges for legacy graphs.
 */
export function buildKnowledgeTreeHierarchy(
  nodes: KnowledgeNode[],
  edges: Edge[],
) {
  const ids = new Set(nodes.map((node) => node.id));
  const nodeOrder = new Map(nodes.map((node, index) => [node.id, index]));
  const children = new Map<string, string[]>();
  const parentByChild = new Map<string, string>();
  nodes.forEach((node) => {
    children.set(node.id, []);
  });

  const usableEdges = edges.filter(
    (edge) =>
      ids.has(edge.source) &&
      ids.has(edge.target) &&
      edge.source !== edge.target,
  );
  const containmentEdges = usableEdges.filter(
    (edge) => relationOf(edge) === "contains",
  );
  const hierarchyEdges = containmentEdges.length
    ? containmentEdges
    : usableEdges;
  const explicitRootIds = new Set(
    nodes.filter((node) => node.data.root).map((node) => node.id),
  );
  const orderedEdges = [...hierarchyEdges].sort(
    (left, right) =>
      (nodeOrder.get(left.source) ?? 0) - (nodeOrder.get(right.source) ?? 0) ||
      (nodeOrder.get(left.target) ?? 0) - (nodeOrder.get(right.target) ?? 0),
  );

  // With at most one parent per node, a forest union detects cycles without
  // walking the whole ancestor chain for every edge.
  const components = new Map(nodes.map(node => [node.id, node.id]));
  const componentOf = (id: string): string => {
    let root = id;
    while (components.get(root) !== root) root = components.get(root)!;
    while (id !== root) { const next = components.get(id)!; components.set(id, root); id = next; }
    return root;
  };
  const wouldCreateCycle = (parentId: string, childId: string) =>
    componentOf(parentId) === componentOf(childId);

  for (const edge of orderedEdges) {
    // One node gets one layout parent. Extra semantic edges stay visible but
    // do not duplicate a card or make the drawing cyclic.
    if (
      explicitRootIds.has(edge.target) ||
      parentByChild.has(edge.target) ||
      wouldCreateCycle(edge.source, edge.target)
    ) {
      continue;
    }
    children.get(edge.source)?.push(edge.target);
    parentByChild.set(edge.target, edge.source);
    components.set(componentOf(edge.target), componentOf(edge.source));
  }

  for (const childIds of children.values()) {
    childIds.sort(
      (left, right) =>
        (nodeOrder.get(left) ?? 0) - (nodeOrder.get(right) ?? 0),
    );
  }

  const roots = [
    ...nodes
      .filter((node) => explicitRootIds.has(node.id))
      .map((node) => node.id),
    ...nodes
      .filter(
        (node) =>
          !explicitRootIds.has(node.id) && !parentByChild.has(node.id),
      )
      .map((node) => node.id),
  ];

  return {
    children,
    parentByChild,
    rootId: roots[0] ?? nodes[0]?.id,
    nodeOrder,
  };
}

/**
 * Knowledge tree layout:
 * - muted L0 root anchor sits at the bottom of a central vertical spine
 * - L1 main topics climb the spine upward with compact vertical spacing
 * - deeper branches alternate left / right and pack via per-depth contours so
 *   left and right subtrees share vertical space without overlapping
 * - collapsed subtrees collapse into the parent height
 */
export function buildKnowledgeTreeLayout(
  nodes: KnowledgeNode[],
  edges: Edge[],
  options: {
    collapsedIds?: Set<string>;
    activePathIds?: Set<string>;
    reservedTrunkHeight?: number;
    measuredHeights?: Record<string, number>;
  } = {},
): KnowledgeTreeLayout {
  if (!nodes.length) {
    return {
      items: [],
      edges: [],
      positions: {},
      depths: {},
      maxDepth: 0,
      parentByChild: new Map(),
      childrenByParent: new Map(),
    };
  }

  const collapsedIds = options.collapsedIds ?? new Set<string>();
  const activePathIds = options.activePathIds ?? new Set<string>();
  const reservedFloor =
    options.reservedTrunkHeight ?? TREE_MAIN_BAND_FLOOR;
  const measuredHeights = options.measuredHeights;
  const { children, parentByChild, rootId } = buildKnowledgeTreeHierarchy(
    nodes,
    edges,
  );
  if (!rootId) {
    return {
      items: [],
      edges: [],
      positions: {},
      depths: {},
      maxDepth: 0,
      parentByChild,
      childrenByParent: children,
    };
  }

  const nodeById = new Map(nodes.map((node) => [node.id, node]));
  const nodeHeightOf = (id: string, isRoot = false): number => {
    if (isRoot) return TREE_ROOT_SIZE;
    const measured = measuredHeights?.[id];
    if (typeof measured === "number" && Number.isFinite(measured) && measured > 0) {
      return Math.max(TREE_NODE_H, Math.ceil(measured));
    }
    const node = nodeById.get(id);
    return node ? estimateTreeNodeHeight(node, false) : TREE_NODE_H;
  };

  // Relative subtree layout for branch nodes (depth >= 2):
  // Each node gets a relative Y offset from its subtree root, plus exact
  // per-depth [minY, maxY] contours so sibling subtrees pack tightly without
  // ever overlapping at any depth.
  type SubtreeBox = {
    offsets: Map<string, number>;
    topByDepth: Map<number, number>;
    bottomByDepth: Map<number, number>;
  };

  const buildBranchSubtree = (nodeId: string, depth: number): SubtreeBox => {
    const h = nodeHeightOf(nodeId);
    const childIds = collapsedIds.has(nodeId) ? [] : (children.get(nodeId) ?? []);
    if (!childIds.length) {
      return {
        offsets: new Map([[nodeId, 0]]),
        topByDepth: new Map([[depth, -h / 2]]),
        bottomByDepth: new Map([[depth, h / 2]]),
      };
    }

    const childBoxes = childIds.map((childId) => buildBranchSubtree(childId, depth + 1));
    // Pack child subtrees top-to-bottom (increasing Y) using per-depth contours.
    const childShifts: number[] = [];
    const mergedTop = new Map<number, number>();
    const mergedBottom = new Map<number, number>();

    childBoxes.forEach((box, idx) => {
      let shift = 0;
      if (idx > 0) {
        let requiredShift = -Infinity;
        for (const [d, childTop] of box.topByDepth) {
          const prevBottom = mergedBottom.get(d);
          if (prevBottom !== undefined) {
            requiredShift = Math.max(requiredShift, prevBottom + TREE_ROW_GAP - childTop);
          }
        }
        if (!Number.isFinite(requiredShift)) {
          const prevSiblingBottom = mergedBottom.get(depth + 1) ?? 0;
          requiredShift = prevSiblingBottom + TREE_ROW_GAP - (box.topByDepth.get(depth + 1) ?? 0);
        }
        shift = requiredShift;
      }
      childShifts.push(shift);
      for (const [d, top] of box.topByDepth) {
        const shiftedTop = top + shift;
        const existing = mergedTop.get(d);
        mergedTop.set(d, existing === undefined ? shiftedTop : Math.min(existing, shiftedTop));
      }
      for (const [d, bottom] of box.bottomByDepth) {
        const shiftedBottom = bottom + shift;
        const existing = mergedBottom.get(d);
        mergedBottom.set(d, existing === undefined ? shiftedBottom : Math.max(existing, shiftedBottom));
      }
    });

    // Center the parent vertically on the span of its immediate children.
    const firstChildCenter = childShifts[0]!;
    const lastChildCenter = childShifts[childShifts.length - 1]!;
    const centerOffset = (firstChildCenter + lastChildCenter) / 2;

    const offsets = new Map<string, number>([[nodeId, 0]]);
    const topByDepth = new Map<number, number>([[depth, -h / 2]]);
    const bottomByDepth = new Map<number, number>([[depth, h / 2]]);

    childBoxes.forEach((box, idx) => {
      const delta = childShifts[idx]! - centerOffset;
      for (const [id, relY] of box.offsets) {
        offsets.set(id, relY + delta);
      }
      for (const [d, top] of box.topByDepth) {
        const shiftedTop = top + delta;
        const existing = topByDepth.get(d);
        topByDepth.set(d, existing === undefined ? shiftedTop : Math.min(existing, shiftedTop));
      }
      for (const [d, bottom] of box.bottomByDepth) {
        const shiftedBottom = bottom + delta;
        const existing = bottomByDepth.get(d);
        bottomByDepth.set(d, existing === undefined ? shiftedBottom : Math.max(existing, shiftedBottom));
      }
    });

    return { offsets, topByDepth, bottomByDepth };
  };

  const xForDepth = (depth: number, side: 1 | -1): number => {
    if (depth <= 1) return 0;
    return side * (TREE_MAIN_LEVEL_GAP + (depth - 2) * TREE_LEVEL_GAP);
  };

  const items: TreeLayoutItem[] = [];
  const layoutEdges: TreeLayoutEdge[] = [];
  const positions: Record<string, { x: number; y: number }> = {};
  const depths: Record<string, number> = {};
  const placed = new Set<string>();

  // Root anchor at the bottom of the spine; main trunk climbs upward (-y).
  const rootX = 0;
  const rootY = 0;
  positions[rootId] = { x: rootX, y: rootY };
  depths[rootId] = 0;
  placed.add(rootId);
  items.push({
    id: rootId,
    x: rootX,
    y: rootY,
    width: TREE_ROOT_SIZE,
    height: TREE_ROOT_SIZE,
    depth: 0,
    kind: "root",
  });

  const mainIds = children.get(rootId) ?? [];
  // Track vertical occupancy independently for the central spine and each side's
  // per-depth contours (trunk climbs toward -y, so smaller Y = higher up).
  let spineTop = rootY - TREE_ROOT_SIZE / 2 - TREE_ROOT_GAP + TREE_MAIN_GAP;
  const leftContourTop = new Map<number, number>();
  const rightContourTop = new Map<number, number>();
  let previousMainId = rootId;
  let previousMainY = rootY;

  const placeSubtreeNodes = (
    parentId: string,
    parentDepth: number,
    mainY: number,
    side: 1 | -1,
    offsets: Map<string, number>,
  ) => {
    const childIds = (children.get(parentId) ?? []).filter(
      (childId) => !placed.has(childId) && offsets.has(childId),
    );
    const sideLabel: "left" | "right" = side > 0 ? "right" : "left";
    for (const childId of childIds) {
      const depth = parentDepth + 1;
      const x = xForDepth(depth, side);
      const y = mainY + offsets.get(childId)!;
      const h = nodeHeightOf(childId);
      const kind: TreeNodeKind = side > 0 ? "branch-right" : "branch-left";
      positions[childId] = { x, y };
      depths[childId] = depth;
      placed.add(childId);
      items.push({
        id: childId,
        x,
        y,
        width: TREE_CARD_W,
        height: h,
        depth,
        kind,
        branchSide: sideLabel,
        parentId,
      });
      layoutEdges.push({
        id: `${parentId}->${childId}`,
        source: parentId,
        target: childId,
        spine: false,
        side: sideLabel,
        active: activePathIds.has(parentId) && activePathIds.has(childId),
      });
      if (!collapsedIds.has(childId)) {
        placeSubtreeNodes(childId, depth, mainY, side, offsets);
      }
    }
  };

  mainIds.forEach((mainId, index) => {
    const mainH = Math.max(reservedFloor, nodeHeightOf(mainId));
    const side: 1 | -1 = index % 2 === 0 ? 1 : -1;
    const sideLabel: "left" | "right" = side > 0 ? "right" : "left";
    const sideContour = side > 0 ? rightContourTop : leftContourTop;

    const hasVisibleChildren =
      !collapsedIds.has(mainId) && (children.get(mainId)?.length ?? 0) > 0;
    const subtree = hasVisibleChildren ? buildBranchSubtree(mainId, 1) : null;

    // 1. Spine clearance: sit cleanly above the previous trunk card.
    let y = spineTop - TREE_MAIN_GAP - mainH / 2;

    // 2. Same-side contour clearance: prevent this subtree from touching any
    // earlier subtree on the SAME side, while freely sharing vertical space
    // with subtrees on the OPPOSITE side.
    if (subtree) {
      for (const [d, relBottom] of subtree.bottomByDepth) {
        if (d < 2) continue;
        const prevTop = sideContour.get(d);
        if (prevTop !== undefined) {
          y = Math.min(y, prevTop - TREE_SUBTREE_GAP - relBottom);
        }
      }
    }

    positions[mainId] = { x: rootX, y };
    depths[mainId] = 1;
    placed.add(mainId);
    items.push({
      id: mainId,
      x: rootX,
      y,
      width: TREE_MAIN_W,
      height: mainH,
      depth: 1,
      kind: "main",
      branchSide: sideLabel,
      step: index + 1,
      stepTotal: mainIds.length,
      parentId: rootId,
    });
    layoutEdges.push({
      id: `spine-${previousMainId}->${mainId}`,
      source: previousMainId,
      target: mainId,
      spine: true,
      active: activePathIds.has(mainId),
    });

    if (subtree) {
      placeSubtreeNodes(mainId, 1, y, side, subtree.offsets);
      for (const [d, relTop] of subtree.topByDepth) {
        if (d < 2) continue;
        const absTop = y + relTop;
        const existing = sideContour.get(d);
        sideContour.set(d, existing === undefined ? absTop : Math.min(existing, absTop));
      }
    }

    spineTop = y - mainH / 2;
    previousMainId = mainId;
    previousMainY = y;
  });

  // Descendants of collapsed nodes are intentionally omitted from the stage.
  // Mark them so they do not fall into orphans.
  const isUnderCollapsedAncestor = (nodeId: string) => {
    let cursor = parentByChild.get(nodeId);
    while (cursor) {
      if (collapsedIds.has(cursor)) return true;
      cursor = parentByChild.get(cursor);
    }
    return false;
  };
  nodes.forEach((node) => {
    if (placed.has(node.id)) return;
    if (isUnderCollapsedAncestor(node.id)) {
      placed.add(node.id);
    }
  });

  // True orphans / cyclic leftovers sit in an auxiliary column so the graph
  // stays inspectable instead of silently dropping facts.
  const orphanDepth =
    (Object.values(depths).length
      ? Math.max(...Object.values(depths))
      : 0) + 1;
  const topmostPlaced = Math.min(
    spineTop,
    ...[...leftContourTop.values()],
    ...[...rightContourTop.values()],
  );
  let orphanY = Math.min(previousMainY - TREE_NODE_H, topmostPlaced) - TREE_SUBTREE_GAP - TREE_NODE_H / 2;
  nodes.forEach((node) => {
    if (placed.has(node.id)) return;
    const h = nodeHeightOf(node.id);
    const orphanX = xForDepth(2, 1);
    positions[node.id] = { x: orphanX, y: orphanY };
    depths[node.id] = orphanDepth;
    items.push({
      id: node.id,
      x: orphanX,
      y: orphanY,
      width: TREE_CARD_W,
      height: h,
      depth: orphanDepth,
      kind: "branch-right",
      branchSide: "right",
    });
    placed.add(node.id);
    orphanY -= h + TREE_ROW_GAP;
  });

  const depthValues = Object.values(depths);
  return {
    items,
    edges: layoutEdges,
    positions,
    depths,
    maxDepth: depthValues.length ? Math.max(...depthValues) : 0,
    parentByChild,
    childrenByParent: children,
  };
}

export function getKnowledgeGraphTreeDepths(
  nodes: KnowledgeNode[],
  edges: Edge[],
) {
  if (!nodes.length) return new Map<string, number>();
  const {children, rootId} = buildKnowledgeTreeHierarchy(nodes, edges);
  const depths = new Map<string, number>();
  if (!rootId) return depths;
  const queue = [rootId];
  depths.set(rootId, 0);
  let maximum = 0;
  for (let index = 0; index < queue.length; index++) {
    const id = queue[index]!;
    const depth = depths.get(id)!;
    maximum = Math.max(maximum, depth);
    for (const child of children.get(id) ?? []) {
      if (depths.has(child)) continue;
      depths.set(child, depth + 1);
      queue.push(child);
    }
  }
  // Match the tree renderer's auxiliary column for disconnected nodes.
  for (const node of nodes) if (!depths.has(node.id)) depths.set(node.id, maximum + 1);
  return depths;
}

export function getKnowledgeGraphTreeDepth(
  nodes: KnowledgeNode[],
  edges: Edge[],
) {
  const depths = getKnowledgeGraphTreeDepths(nodes, edges);
  return depths.size ? Math.max(...depths.values()) : 0;
}

/** Active path = selected node + all ancestors up to root. */
export function getTreeActivePath(
  nodeId: string | undefined,
  parentByChild: Map<string, string>,
) {
  const path = new Set<string>();
  let cursor = nodeId;
  while (cursor) {
    path.add(cursor);
    cursor = parentByChild.get(cursor);
  }
  return path;
}

export function countTreeDescendants(
  nodeId: string,
  childrenByParent: Map<string, string[]>,
) {
  let count = 0;
  const queue = [...(childrenByParent.get(nodeId) ?? [])];
  while (queue.length) {
    const next = queue.shift()!;
    count += 1;
    for (const child of childrenByParent.get(next) ?? []) {
      queue.push(child);
    }
  }
  return count;
}

/** Card size used when packing free (non-tree) layouts. */
export const FREE_NODE_W = 150;
export const FREE_NODE_H = 96;

/**
 * Spatial layout: radial rings around the root so relations read as an
 * organic knowledge map (distinct from the ordered flat grid).
 */
export function buildSpatialLayout(
  nodes: KnowledgeNode[],
  edges: Edge[],
): Record<string, { x: number; y: number }> {
  if (!nodes.length) return {};

  const { children, rootId, nodeOrder } =
    buildKnowledgeTreeHierarchy(nodes, edges);
  const originId = rootId ?? nodes[0]!.id;
  const positions: Record<string, { x: number; y: number }> = {};
  const depths: Record<string, number> = { [originId]: 0 };
  positions[originId] = { x: 0, y: 0 };

  // BFS depths from the teaching hierarchy.
  const queue = [originId];
  while (queue.length) {
    const current = queue.shift()!;
    const depth = depths[current] ?? 0;
    for (const childId of children.get(current) ?? []) {
      if (depths[childId] !== undefined) continue;
      depths[childId] = depth + 1;
      queue.push(childId);
    }
  }

  // Group by depth; fall back unplaced nodes into a trailing ring.
  const byDepth = new Map<number, string[]>();
  for (const node of nodes) {
    const depth = depths[node.id] ?? -1;
    if (depth < 0) continue;
    const bucket = byDepth.get(depth) ?? [];
    bucket.push(node.id);
    byDepth.set(depth, bucket);
  }
  for (const bucket of byDepth.values()) {
    bucket.sort(
      (left, right) =>
        (nodeOrder.get(left) ?? 0) - (nodeOrder.get(right) ?? 0),
    );
  }

  const ringGap = 210;
  const cardClearance = Math.hypot(FREE_NODE_W, FREE_NODE_H) + 28;
  let outerRadius = 0;
  for (const [depth, ids] of [...byDepth].sort(([a], [b]) => a - b)) {
    if (depth === 0) continue;
    const count = ids.length;
    const packingRadius = count > 1 ? cardClearance / (2 * Math.sin(Math.PI / count)) : 0;
    const radius = Math.max(depth * ringGap, outerRadius + cardClearance + 24, packingRadius);
    outerRadius = radius + 24;
    // Slight phase offset per ring so spokes do not stack perfectly.
    const phase = (depth % 2 === 0 ? 0 : Math.PI / count) - Math.PI / 2;
    ids.forEach((id, index) => {
      const angle = phase + (index / count) * Math.PI * 2;
      // Mild radius jitter by sibling index keeps dense rings readable.
      const r = radius + (index % 3) * 12;
      positions[id] = {
        x: Math.cos(angle) * r,
        y: Math.sin(angle) * r,
      };
    });
  }

  // Orphans / cycles that never joined the hierarchy sit in an outer arc.
  const orphans = nodes
    .filter((node) => positions[node.id] === undefined)
    .sort(
      (left, right) =>
        (nodeOrder.get(left.id) ?? 0) - (nodeOrder.get(right.id) ?? 0),
    );
  if (orphans.length) {
    const maxDepth = Math.max(0, ...Object.values(depths));
    const packingRadius = orphans.length > 1 ? cardClearance / (2 * Math.sin(Math.PI / orphans.length)) : 0;
    const radius = Math.max((maxDepth + 1) * ringGap, outerRadius + cardClearance, packingRadius);
    orphans.forEach((node, index) => {
      const angle =
        -Math.PI / 2 + ((index + 0.5) / orphans.length) * Math.PI * 2;
      positions[node.id] = {
        x: Math.cos(angle) * radius,
        y: Math.sin(angle) * radius,
      };
    });
  }

  // Convert center points to React Flow top-left positions.
  const halfW = FREE_NODE_W / 2;
  const halfH = FREE_NODE_H / 2;
  for (const id of Object.keys(positions)) {
    const point = positions[id]!;
    positions[id] = { x: point.x - halfW, y: point.y - halfH };
  }
  // Root emphasis circle is larger — center it the same way.
  if (positions[originId]) {
    positions[originId] = {
      x: -FREE_NODE_W / 2,
      y: -FREE_NODE_H / 2,
    };
  }

  return positions;
}

/**
 * Flat layout: compact left-to-right grid ordered by depth then source
 * order — a clean, scannable board distinct from the radial spatial map.
 */
export function buildFlatLayout(
  nodes: KnowledgeNode[],
  edges: Edge[],
): Record<string, { x: number; y: number }> {
  if (!nodes.length) return {};

  const { children, rootId, nodeOrder } = buildKnowledgeTreeHierarchy(
    nodes,
    edges,
  );
  const originId = rootId ?? nodes[0]!.id;
  const depths: Record<string, number> = { [originId]: 0 };
  const queue = [originId];
  while (queue.length) {
    const current = queue.shift()!;
    const depth = depths[current] ?? 0;
    for (const childId of children.get(current) ?? []) {
      if (depths[childId] !== undefined) continue;
      depths[childId] = depth + 1;
      queue.push(childId);
    }
  }

  const ordered = [...nodes].sort((left, right) => {
    const depthDelta =
      (depths[left.id] ?? Number.MAX_SAFE_INTEGER) -
      (depths[right.id] ?? Number.MAX_SAFE_INTEGER);
    if (depthDelta !== 0) return depthDelta;
    return (nodeOrder.get(left.id) ?? 0) - (nodeOrder.get(right.id) ?? 0);
  });

  const columns = Math.max(3, Math.ceil(Math.sqrt(ordered.length)));
  const gapX = FREE_NODE_W + 48;
  const gapY = FREE_NODE_H + 42;
  const positions: Record<string, { x: number; y: number }> = {};
  ordered.forEach((node, index) => {
    const col = index % columns;
    const row = Math.floor(index / columns);
    positions[node.id] = {
      x: col * gapX,
      y: row * gapY,
    };
  });
  return positions;
}
