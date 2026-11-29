import { describe, expect, it } from "vitest";
import {
  buildRoundedOrthogonalPath,
  CARD,
  computeAlignmentGuides,
  filterWorkbenchEdges,
  frameWorkbench,
  layoutWorkbench,
  placeNewNodesAroundExisting,
  routeWorkbenchEdges,
  selectBestPorts,
  structuralNodes,
  workbenchIsClipped,
} from "./workbench-layout";
import { layoutWorkbenchWithElk } from "./workbench-elk";
import { graphLayoutFixture } from "./workbench-layout-fixture";

const sizes = [7, 20, 50, 100];

describe("workbench geometry", () => {
  it.each(sizes)("places, indexes and safely routes %i nodes", count => {
    const { nodes, edges } = graphLayoutFixture(count);
    const structure = structuralNodes(nodes);
    for (const mode of ["route", "relations"] as const) {
      const layout = layoutWorkbench(structure, edges, mode);
      const all = [...layout.boxes];
      expect(all).toHaveLength(count);
      expect(layout.boxes.get("n0")?.width).toBe(CARD.goalWidth);
      expect(layout.bounds?.x).toBeGreaterThan(-9999);
      for (const [index, [, a]] of all.entries()) for (const [, b] of all.slice(index + 1)) {
        expect(a.x >= b.x + b.width || b.x >= a.x + a.width || a.y >= b.y + b.height || b.y >= a.y + a.height).toBe(true);
      }
      const actual = routeWorkbenchEdges(layout.boxes, edges, undefined, { treeMeta: mode === "route" ? layout.treeMeta : undefined });
      expect(actual.length).toBeGreaterThanOrEqual(mode === "route" ? count - 1 : edges.length);
      for (const { edge, points, isTreeEdge } of actual) {
        if (mode === "route" && !isTreeEdge) continue;
        for (let i = 1; i < points.length; i++) {
          const [a, b] = [points[i - 1], points[i]];
          for (const [id, box] of all) {
            if (id === edge.source || id === edge.target) continue;
            const midX = (a.x + b.x) / 2;
            const midY = (a.y + b.y) / 2;
            const crosses = midX > box.x && midX < box.x + box.width && midY > box.y && midY < box.y + box.height;
            if (crosses) throw new Error(`Edge ${edge.id} enters card ${id}`);
          }
        }
      }
    }
    const catalog = layoutWorkbench(structure, edges, "catalog");
    expect(catalog.groups.flatMap(group => group.ids)).toHaveLength(count - 1);
    expect(catalog.boxes.size).toBe(0);
  });

  it("fits seven cards at desktop and resized dimensions without a minimap, and frames a readable portion of large graphs", () => {
    for (const mode of ["route", "relations"] as const) for (const count of [7, 100]) {
      const { nodes, edges } = graphLayoutFixture(count);
      const { bounds, boxes } = layoutWorkbench(structuralNodes(nodes), edges, mode);
      for (const size of [{ width: 1440, height: 790 }, { width: 1050, height: 550 }]) {
        const frame = frameWorkbench(bounds!, size, mode, boxes.get("n0"));
        expect(frame.zoom).toBeGreaterThanOrEqual(count === 7 ? .55 : .48);
        expect(workbenchIsClipped(bounds, size, frame)).toBe(count > 7);
      }
    }
  });

  it("ranks prerequisites for stage groups without letting semantic edges distort tree structure", () => {
    const { nodes, edges } = graphLayoutFixture(20);
    const structure = structuralNodes(nodes);
    const route = layoutWorkbench(structure, edges, "route");
    const get = (id: string) => route.boxes.get(id)!;
    expect(get("n1").column).toBe(get("n2").column);
    expect(Math.abs(get("n5").column)).toBeGreaterThan(Math.abs(get("n1").column));
    expect(get("n19")).toBeDefined();
    const filtered = layoutWorkbench(structure, edges.filter(edge => edge.data?.relation !== "prerequisite"), "route");
    expect(filtered.groups).toHaveLength(1);
    expect(layoutWorkbench(structure, edges, "relations").headings.some(h => h.label === "未建立关系")).toBe(true);
  });

  it("routes root-to-main spine vertically and keeps distinct parallel relation curves", () => {
    const { nodes, edges } = graphLayoutFixture(7);
    const layout = layoutWorkbench(structuralNodes(nodes.slice(0, 5)), edges, "route");
    const edge = edges.find(edge => edge.id === "1-4-prerequisite")!;
    const routes = routeWorkbenchEdges(
      layout.boxes,
      [...edges, { ...edge, id: "copy" }, { ...edge, id: "semantic", data: { relation: "related" } }],
      undefined,
      { treeMeta: layout.treeMeta },
    );
    const spineRoutes = routes.filter(r => r.isSpine);
    expect(spineRoutes).toHaveLength(3);
    expect(spineRoutes.every(r => r.points[0].x === r.points[1].x)).toBe(true);
    const treeRoute = routes.find(r => r.edge.id === "1-4-prerequisite")!;
    const semanticRoute = routes.find(r => r.edge.id === "semantic")!;
    expect(treeRoute.isTreeEdge).toBe(true);
    expect(semanticRoute.isTreeEdge).toBe(false);
  });

  it("filters association edges in route view unless revealed by selection/hover or toggle, while keeping all in relations view", () => {
    const { edges } = graphLayoutFixture(20);
    const hasRelated = edges.some(e => e.data?.relation === "related");
    expect(hasRelated).toBe(true);

    const routeDefault = filterWorkbenchEdges(edges, "route");
    expect(routeDefault.some(e => e.data?.relation === "related")).toBe(false);
    expect(routeDefault.some(e => e.data?.relation === "prerequisite")).toBe(true);
    expect(routeDefault.some(e => e.data?.relation === "contains")).toBe(true);

    const sampleRelated = edges.find(e => e.data?.relation === "related")!;
    const routeHovered = filterWorkbenchEdges(edges, "route", { activeNodeIds: new Set([sampleRelated.source]) });
    expect(routeHovered.some(e => e.id === sampleRelated.id)).toBe(true);

    const routeShowAll = filterWorkbenchEdges(edges, "route", { showAllRelations: true });
    expect(routeShowAll.length).toBe(edges.length);

    expect(filterWorkbenchEdges(edges, "relations").length).toBe(edges.length);
    expect(filterWorkbenchEdges(edges, "catalog").length).toBe(0);
  });

  it("produces rounded orthogonal paths and obstacle-free ELK layered layout for route view", async () => {
    const rounded = buildRoundedOrthogonalPath([{ x: 0, y: 0 }, { x: 100, y: 0 }, { x: 100, y: 100 }], 7);
    expect(rounded).toContain("Q100.0,0.0");

    const { nodes, edges } = graphLayoutFixture(7);
    const elk = await layoutWorkbenchWithElk(structuralNodes(nodes), edges, "route");
    expect(elk).not.toBeNull();
    const all = [...elk!.boxes];
    expect(all).toHaveLength(7);
    expect(elk!.headings).toEqual([]);
    expect(elk!.groups.map(g => g.label)).toEqual(["阶段 01", "阶段 02", "阶段 03"]);
    for (const [index, [, a]] of all.entries()) for (const [, b] of all.slice(index + 1)) {
      expect(a.x >= b.x + b.width || b.x >= a.x + a.width || a.y >= b.y + b.height || b.y >= a.y + a.height).toBe(true);
    }
    const routes = routeWorkbenchEdges(elk!.boxes, edges, elk!.elkEdgePoints);
    for (const { edge, points } of routes) {
      for (let i = 1; i < points.length; i++) {
        const [a, b] = [points[i - 1], points[i]];
        for (const [id, box] of all) {
          const crosses = Math.max(a.x, b.x) > box.x && Math.min(a.x, b.x) < box.x + box.width && Math.max(a.y, b.y) > box.y && Math.min(a.y, b.y) < box.y + box.height;
          if (crosses) throw new Error(`ELK Edge ${edge.id} enters card ${id}`);
        }
      }
    }
  });

  it("selects 4-way ports dynamically and routes around obstacles without crossing cards", () => {
    const boxes = new Map([
      ["a", { x: 0, y: 0, width: 220, height: 134, column: 0, row: 0 }],
      ["blocker", { x: 320, y: 0, width: 220, height: 134, column: 1, row: 0 }],
      ["b", { x: 640, y: 0, width: 220, height: 134, column: 2, row: 0 }],
      ["below", { x: 0, y: 240, width: 220, height: 134, column: 0, row: 1 }],
      ["left", { x: -320, y: 0, width: 220, height: 134, column: -1, row: 0 }],
    ]);

    expect(selectBestPorts(boxes.get("a")!, boxes.get("b")!)).toEqual({ srcSide: "right", tgtSide: "left" });
    expect(selectBestPorts(boxes.get("a")!, boxes.get("below")!)).toEqual({ srcSide: "bottom", tgtSide: "top" });
    expect(selectBestPorts(boxes.get("a")!, boxes.get("left")!)).toEqual({ srcSide: "left", tgtSide: "right" });

    const routes = routeWorkbenchEdges(boxes, [
      { id: "a-b", source: "a", target: "b", data: { relation: "prerequisite" } },
      { id: "a-below", source: "a", target: "below", data: { relation: "contains" } },
      { id: "a-left", source: "a", target: "left", data: { relation: "related" } },
    ]);
    expect(routes).toHaveLength(3);
    for (const { edge, points } of routes) {
      for (let i = 1; i < points.length; i++) {
        const [p1, p2] = [points[i - 1], points[i]];
        for (const [id, box] of boxes) {
          const crosses = Math.max(p1.x, p2.x) > box.x && Math.min(p1.x, p2.x) < box.x + box.width && Math.max(p1.y, p2.y) > box.y && Math.min(p1.y, p2.y) < box.y + box.height;
          if (crosses) throw new Error(`Route ${edge.id} enters card ${id}`);
        }
      }
    }
  });

  it("places newly added nodes around existing nodes without moving existing coordinates and computes alignment guides", () => {
    const { nodes, edges } = graphLayoutFixture(7);
    const structure = structuralNodes(nodes);
    const base = layoutWorkbench(structure.slice(0, 6), edges, "route");
    const existing = { n0: { x: 100, y: 200 }, n1: { x: 450, y: 200 }, n2: { x: 450, y: 380 } };
    const merged = placeNewNodesAroundExisting(structure, edges, existing, base.boxes);
    expect(merged.n0).toEqual(existing.n0);
    expect(merged.n1).toEqual(existing.n1);
    expect(merged.n2).toEqual(existing.n2);
    expect(merged.n6).toBeDefined();

    const boxes = new Map([
      ["n0", { x: 100, y: 200, width: 246, height: 134, column: 0, row: 0 }],
      ["n1", { x: 450, y: 203, width: 220, height: 134, column: 1, row: 0 }],
    ]);
    const snap = computeAlignmentGuides("n1", { x: 450, y: 203 }, boxes, 6);
    expect(snap.snappedY).toBe(200);
    expect(snap.guides.some(g => g.orientation === "horizontal" && g.pos === 200)).toBe(true);
  });

  it("builds a bidirectional tidy knowledge tree with vertical spine, local sibling alignment, and natural curves", () => {
    const nodes = [
      { id: "os", root: true, type: "root" },
      { id: "proc", root: false, type: "concept" },
      { id: "sync", root: false, type: "concept" },
      { id: "mem", root: false, type: "concept" },
      { id: "pcb", root: false, type: "concept" },
      { id: "thread", root: false, type: "concept" },
      { id: "sched", root: false, type: "concept" },
      { id: "mutex", root: false, type: "concept" },
      { id: "deadlock", root: false, type: "concept" },
      { id: "sem", root: false, type: "concept" },
      { id: "monitor", root: false, type: "concept" },
      { id: "vm", root: false, type: "concept" },
    ];
    const edges = [
      { id: "e1", source: "os", target: "proc", data: { relation: "contains" } },
      { id: "e2", source: "os", target: "sync", data: { relation: "contains" } },
      { id: "e3", source: "os", target: "mem", data: { relation: "contains" } },
      { id: "e4", source: "proc", target: "pcb", data: { relation: "contains" } },
      { id: "e5", source: "proc", target: "thread", data: { relation: "contains" } },
      { id: "e6", source: "proc", target: "sched", data: { relation: "contains" } },
      { id: "e7", source: "sync", target: "mutex", data: { relation: "contains" } },
      { id: "e8", source: "sync", target: "deadlock", data: { relation: "contains" } },
      { id: "e9", source: "sync", target: "sem", data: { relation: "contains" } },
      { id: "e10", source: "sync", target: "monitor", data: { relation: "contains" } },
      { id: "e11", source: "mem", target: "vm", data: { relation: "contains" } },
      { id: "rel1", source: "thread", target: "mutex", data: { relation: "related" } },
    ];

    const layout = layoutWorkbench(nodes, edges, "route");
    const box = (id: string) => layout.boxes.get(id)!;
    const centerX = (id: string) => box(id).x + box(id).width / 2;

    // Root and L1 main topics align along the central vertical spine
    expect(centerX("os")).toBeCloseTo(0, 1);
    expect(centerX("proc")).toBeCloseTo(0, 1);
    expect(centerX("sync")).toBeCloseTo(0, 1);
    expect(centerX("mem")).toBeCloseTo(0, 1);
    expect(box("os").y).toBeLessThan(box("proc").y);
    expect(box("proc").y).toBeLessThan(box("sync").y);
    expect(box("sync").y).toBeLessThan(box("mem").y);

    // Children of proc and sync expand bidirectionally to left and right
    const procChildren = ["pcb", "thread", "sched"].map(id => box(id).x);
    expect(procChildren.some(x => x < box("proc").x)).toBe(true);
    expect(procChildren.some(x => x > box("proc").x)).toBe(true);

    // Local sibling alignment: siblings on the same side share the same X
    expect(box("mutex").x).toBe(box("deadlock").x);
    expect(box("sem").x).toBe(box("monitor").x);

    // Non-tree association edges do not alter tree layout
    const withoutRel = layoutWorkbench(nodes, edges.filter(e => e.id !== "rel1"), "route");
    expect([...withoutRel.boxes.entries()]).toEqual([...layout.boxes.entries()]);

    // Natural curve routing: vertical spine + cubic Bezier branch curves + cross-link
    const routes = routeWorkbenchEdges(layout.boxes, edges, undefined, { treeMeta: layout.treeMeta });
    expect(routes.filter(r => r.isSpine)).toHaveLength(3);
    const branchRoutes = routes.filter(r => r.isTreeEdge && !r.isSpine);
    expect(branchRoutes.length).toBe(8);
    expect(branchRoutes.some(r => r.path.includes("C"))).toBe(true);
    const crossRoute = routes.find(r => r.edge.id === "rel1")!;
    expect(crossRoute.isTreeEdge).toBe(false);

    // Collapsing sync hides only sync's 4 descendants and keeps os/proc stable
    const collapsed = layoutWorkbench(nodes, edges, "route", { collapsedIds: new Set(["sync"]) });
    expect(collapsed.boxes.has("sync")).toBe(true);
    expect(collapsed.boxes.has("mutex")).toBe(false);
    expect(collapsed.boxes.has("deadlock")).toBe(false);
    expect(collapsed.boxes.has("sem")).toBe(false);
    expect(collapsed.boxes.has("monitor")).toBe(false);
    expect(collapsed.treeMeta?.hiddenCountById.get("sync")).toBe(4);
    expect(collapsed.boxes.get("proc")).toEqual(layout.boxes.get("proc"));
    expect(collapsed.boxes.get("pcb")).toEqual(layout.boxes.get("pcb"));
  });
});
