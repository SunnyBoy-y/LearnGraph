import type { Viewport } from "@xyflow/react";
import type { GraphPoint, WorkbenchView } from "./workbench-layout";

export type WorkbenchCanvasState = {
  positionsByView: Partial<Record<Exclude<WorkbenchView, "catalog">, Record<string, GraphPoint>>>;
  viewport?: Viewport;
};

const STORAGE_PREFIX = "learngraph:wb-canvas-v2:";

function getStorage(): Storage | null {
  try {
    if (typeof window !== "undefined" && window.localStorage) {
      return window.localStorage;
    }
  } catch {
    // Ignore storage access errors in restricted environments.
  }
  return null;
}

function parsePositions(raw: unknown): Record<string, GraphPoint> | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const positions: Record<string, GraphPoint> = {};
  for (const [id, pt] of Object.entries(raw as Record<string, unknown>)) {
    if (
      pt &&
      typeof pt === "object" &&
      typeof (pt as GraphPoint).x === "number" &&
      Number.isFinite((pt as GraphPoint).x) &&
      typeof (pt as GraphPoint).y === "number" &&
      Number.isFinite((pt as GraphPoint).y)
    ) {
      positions[id] = { x: (pt as GraphPoint).x, y: (pt as GraphPoint).y };
    }
  }
  return Object.keys(positions).length ? positions : undefined;
}

export function loadWorkbenchCanvasState(graphId?: string): WorkbenchCanvasState | null {
  if (!graphId) return null;
  const storage = getStorage();
  if (!storage) return null;
  try {
    const raw = storage.getItem(`${STORAGE_PREFIX}${graphId}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object") return null;
    const obj = parsed as Record<string, unknown>;
    const positionsByView: WorkbenchCanvasState["positionsByView"] = {};
    if (obj.positionsByView && typeof obj.positionsByView === "object") {
      const views = obj.positionsByView as Record<string, unknown>;
      const route = parsePositions(views.route);
      const relations = parsePositions(views.relations);
      if (route) positionsByView.route = route;
      if (relations) positionsByView.relations = relations;
    }
    let viewport: Viewport | undefined;
    if (
      obj.viewport &&
      typeof obj.viewport === "object" &&
      typeof (obj.viewport as Viewport).x === "number" &&
      typeof (obj.viewport as Viewport).y === "number" &&
      typeof (obj.viewport as Viewport).zoom === "number"
    ) {
      viewport = obj.viewport as Viewport;
    }
    if (!positionsByView.route && !positionsByView.relations && !viewport) return null;
    return { positionsByView, viewport };
  } catch {
    return null;
  }
}

export function saveWorkbenchCanvasState(graphId: string | undefined, state: WorkbenchCanvasState): void {
  if (!graphId) return;
  const storage = getStorage();
  if (!storage) return;
  try {
    storage.setItem(`${STORAGE_PREFIX}${graphId}`, JSON.stringify(state));
  } catch {
    // Ignore quota or serialization errors.
  }
}
