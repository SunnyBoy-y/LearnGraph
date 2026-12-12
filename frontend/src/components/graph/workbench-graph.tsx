import { tx as translateUi, useI18n as useUiLocale } from '@/lib/i18n'
import { memo, useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { Background, BackgroundVariant, MiniMap, ReactFlow, ViewportPortal, type Edge, type NodeProps, type ReactFlowInstance, type Viewport } from "@xyflow/react";
import { Box, Download, GitFork, LayoutDashboard, Lock, Maximize2, Minus, Plus, RotateCcw, Sparkles, ZoomIn, ZoomOut } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useContextMenu } from "@/components/shared/context-menu";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Progress } from "@/components/ui/progress";
import { cn } from "@/lib/utils";
import { toast } from "@/lib/notifications";
import { buildGraphSvg, downloadPngFile, downloadSvgFile, sanitizeFilename } from "./graph-export";
import type { KnowledgeGraphProps, KnowledgeNode } from "./knowledge-graph";
import { GraphLegend } from "./graph-legend";
import { graphLevelLabel, NODE_PRIMARY_ACTIONS, nodeExecutionLabel, resolveLearningStatus, resolveNodeTypeProfile, type NodeLearningStatusId, type NodeTypeId } from "./node-presentation";
import {
  buildRoundedOrthogonalPath,
  computeAlignmentGuides,
  filterWorkbenchEdges,
  frameWorkbench,
  graphBounds,
  layoutWorkbench,
  routeWorkbenchEdgesWithJunctions,
  structuralNodes,
  workbenchIsClipped,
  WORKBENCH_MIN_ZOOM,
  type AlignmentGuide,
  type CardBox,
  type EdgeRoute,
  type GraphPoint,
  type TrunkJunction,
  type WorkbenchLayoutResult,
  type WorkbenchView,
} from "./workbench-layout";
import { loadWorkbenchCanvasState, saveWorkbenchCanvasState, type WorkbenchCanvasState } from "./workbench-layout-storage";
import { useWorkbenchLayoutMotion } from "./use-workbench-layout-motion";
import { apiClient } from '@/api/client';
import { useUserPreference, type Preference } from '@/lib/user-preferences';
import "./workbench-graph.css";

const MIN_ZOOM = WORKBENCH_MIN_ZOOM;
const MODES = [{ id: "route", label: "学习路线", icon: GitFork }, { id: "relations", label: "知识关系", icon: Box }, { id: "catalog", label: "节点总览", icon: LayoutDashboard }] as const;
const EMPTY_EDGES: Edge[] = [];
const INITIAL_VIEWPORT = { x: 0, y: 0, zoom: 1 };

type CardLod = "far" | "compact" | "normal";
type CardProps = {
  node: KnowledgeNode;
  active?: boolean;
  lod: CardLod;
  depth?: number;
  hasChildren?: boolean;
  childCount?: number;
  collapsed?: boolean;
  hiddenCount?: number;
  branchSide?: -1 | 0 | 1;
  onSelect?: () => void;
  onStudy?: () => void;
  onExplore?: () => void;
  onToggleCollapse?: () => void;
};
const statusOf = (node: KnowledgeNode) => resolveLearningStatus({ stars: node.data.stars, retrievalState: node.data.state, blockedByPrerequisite: node.data.blockedByPrerequisite, attentionState: node.data.attention_state as string | undefined });

function WorkbenchCard({
  node,
  active,
  lod,
  depth,
  hasChildren,
  childCount,
  collapsed,
  hiddenCount,
  branchSide = 0,
  onSelect,
  onStudy,
  onExplore,
  onToggleCollapse,
}: CardProps) {
  useUiLocale();
  const { data } = node;
  const profile = resolveNodeTypeProfile(data.nodeType, { root: data.root });
  const status = statusOf(node);
  const locked = status.id === "locked";
  const Icon = profile.icon;
  const goalProgress = data.goalProgress as { completed: number; total: number } | undefined;
  const execution = nodeExecutionLabel(profile.id, typeof data.executionState === "string" ? data.executionState : null);
  const statusLabel = goalProgress ? `完成 ${goalProgress.completed}/${goalProgress.total} 个下级节点` : execution ?? status.label;
  const levelLabel = depth !== undefined ? graphLevelLabel(depth) : undefined;
  const pointerDownPos = useRef<GraphPoint | null>(null);
  const contextMenu = useContextMenu();
  const menuProps = contextMenu.bind(onSelect || onExplore || (onStudy && !locked) || (hasChildren && onToggleCollapse) ? {
    kind: "node", id: node.id, title: data.label, description: statusLabel,
    actions: () => [
      ...(onSelect ? [{ id: "open", label: "查看节点", run: onSelect }] : []),
      ...(onStudy && !locked ? [{ id: "study", label: NODE_PRIMARY_ACTIONS[profile.id], run: onStudy }] : []),
      ...(onExplore && !data.root ? [{ id: "explore", label: translateUi("深挖", "Explore deeper"), run: onExplore }] : []),
      ...(hasChildren && onToggleCollapse ? [{ id: "collapse", label: collapsed ? "展开子节点" : "折叠子节点", run: onToggleCollapse }] : []),
    ],
  } : undefined);
  return <article
    {...menuProps}
    className={cn(
      "wb-card",
      data.root && "wb-card--goal",
      depth === 1 && !data.root && "wb-card--main",
      locked && "wb-card--locked",
      active && "wb-card--active",
      data.matched && "wb-card--matched",
      collapsed && hasChildren && "wb-card--collapsed",
    )}
    data-lod={lod}
    data-depth={depth}
    data-status={status.id}
    data-card-id={node.id}
  >
    <button
      type="button"
      className="wb-card__select"
      aria-label={`${data.label}，${profile.label}，${status.label}`}
      aria-pressed={Boolean(active)}
      onPointerDown={event => {
        pointerDownPos.current = { x: event.clientX, y: event.clientY };
      }}
      onClick={event => {
        event.stopPropagation();
        const start = pointerDownPos.current;
        pointerDownPos.current = null;
        if (start && Math.hypot(event.clientX - start.x, event.clientY - start.y) > 5) return;
        onSelect?.();
      }}
      title={data.label}
    />
    <div className="wb-card__meta">
      <span className={cn("wb-card__type", `knowledge-node__type--${profile.tone}`)}><Icon aria-hidden="true" />{lod !== "far" && profile.label}</span>
      {levelLabel && <span className="wb-card__level" title={translateUi("知识层级", "Knowledge level")}>{levelLabel}</span>}
      {data.hasLearningPage && lod !== "far" && <Sparkles aria-label={translateUi("已生成交互页", "Interactive page ready")} />}
      {locked && <Lock aria-label={translateUi("未解锁", "Locked")} />}
      {data.planMarker && lod !== "far" && <span className="wb-card__plan">{data.planMarker.label}</span>}
    </div>
    <strong className="wb-card__label">{data.label}</strong>
    {lod !== "far" && data.description && <p className="wb-card__summary" title={data.description}>{data.description}</p>}
    {lod !== "far" && !data.description && childCount ? <p className="wb-card__summary">{childCount} {translateUi("个子概念", " child concepts")}</p> : null}
    <div className="wb-card__footer">
      <span className={cn("wb-card__status", `is-${status.tone}`)} title={statusLabel}>
        <i aria-hidden="true" className="wb-card__status-dot" />
        {lod !== "far" && <span>{statusLabel}</span>}
      </span>
      {lod === "normal" && (
      <div className="wb-card__actions">
        {!data.root && onExplore && <button type="button" className="wb-card__study nodrag nopan" onClick={event => { event.stopPropagation(); onExplore(); }}>{translateUi("深挖", "Explore deeper")}</button>}
        {onStudy && !locked && <button type="button" className="wb-card__study nodrag nopan" onClick={event => { event.stopPropagation(); onStudy(); }}>{NODE_PRIMARY_ACTIONS[profile.id]}</button>}
      </div>
      )}
    </div>
    {hasChildren && onToggleCollapse && (
      <button
        type="button"
        className={cn(
          "wb-card__collapse nodrag nopan",
          branchSide < 0 && "wb-card__collapse--left",
          branchSide > 0 && "wb-card__collapse--right",
        )}
        aria-label={collapsed ? `展开 ${data.label} 的 ${hiddenCount ?? childCount ?? 0} 个子节点` : `折叠 ${data.label} 的子树`}
        aria-expanded={!collapsed}
        title={collapsed ? `展开隐藏的 ${hiddenCount ?? childCount ?? 0} 个子节点` : "折叠子树"}
        onPointerDown={event => event.stopPropagation()}
        onClick={event => {
          event.stopPropagation();
          onToggleCollapse();
        }}
      >
        {collapsed ? (
          <>
            <Plus className="size-3" />
            {(hiddenCount ?? 0) > 0 && <span>{hiddenCount}</span>}
          </>
        ) : (
          <Minus className="size-3" />
        )}
      </button>
    )}
  </article>;
}

const FlowCard = memo(function FlowCard({ id, data, selected }: NodeProps<KnowledgeNode>) {
  return (
    <WorkbenchCard
      node={{ id, data, type: "knowledge", position: { x: 0, y: 0 } }}
      active={selected}
      lod={data.lod as CardProps["lod"]}
      depth={typeof data.depth === "number" ? data.depth : undefined}
      hasChildren={Boolean(data.hasChildren)}
      childCount={typeof data.childCount === "number" ? data.childCount : undefined}
      collapsed={Boolean(data.collapsed)}
      hiddenCount={typeof data.hiddenCount === "number" ? data.hiddenCount : undefined}
      branchSide={(data.branchSide as -1 | 0 | 1 | undefined) ?? 0}
      onSelect={() => (data.selectCard as (() => void) | undefined)?.()}
      onStudy={data.onStudy ? () => data.onStudy?.(id) : undefined}
      onExplore={data.onOpenExplore ? () => data.onOpenExplore?.(id) : undefined}
      onToggleCollapse={data.onToggleCollapse ? () => data.onToggleCollapse?.(id) : undefined}
    />
  );
});
const nodeTypes = { knowledge: FlowCard };

type WorkbenchRoutesResult = EdgeRoute[];

const WorkbenchViewportLayer = memo(function WorkbenchViewportLayer({
  regions,
  headings,
  routes,
  junctions,
  alignmentGuides,
  activeFocusIds,
  hoveredEdgeId,
  selectedEdgeId,
  onEdgeHover,
  onEdgeSelect,
  planEdgeIds,
  lod,
  markerId,
}: {
  regions: WorkbenchLayoutResult["regions"];
  headings: WorkbenchLayoutResult["headings"];
  routes: WorkbenchRoutesResult;
  junctions: TrunkJunction[];
  alignmentGuides: AlignmentGuide[];
  activeFocusIds: ReadonlySet<string>;
  hoveredEdgeId: string | null;
  selectedEdgeId: string | null;
  onEdgeHover: (id: string | null) => void;
  onEdgeSelect: (id: string) => void;
  planEdgeIds: ReadonlySet<string>;
  lod: CardProps["lod"];
  markerId: string;
}) {
  const hasFocus = activeFocusIds.size > 0;
  const activeEdgeIds = useMemo(() => {
    const set = new Set<string>();
    if (!hasFocus) return set;
    for (const { edge } of routes) {
      if (activeFocusIds.has(edge.source) || activeFocusIds.has(edge.target)) {
        set.add(edge.id);
      }
    }
    return set;
  }, [activeFocusIds, hasFocus, routes]);

  return (
    <ViewportPortal>
      {regions.map(({ tone, ...region }) => <div key={tone} className={`wb-graph__region wb-graph__region--${tone}`} style={{ left: region.x, top: region.y, width: region.width, height: region.height }} />)}
      <svg className="wb-graph__relations" width="1" height="1" aria-hidden="true">
        <defs>
          <marker id={markerId} viewBox="0 0 10 10" refX="10" refY="5" markerWidth="6" markerHeight="6" orient="auto"><path d="M0,0 L10,5 L0,10 Z" fill="var(--wb-edge-prereq)" /></marker>
          <marker id={`${markerId}-active`} viewBox="0 0 10 10" refX="10" refY="5" markerWidth="6" markerHeight="6" orient="auto"><path d="M0,0 L10,5 L0,10 Z" fill="var(--wb-edge-active)" /></marker>
          <marker id={`${markerId}-plan`} viewBox="0 0 10 10" refX="10" refY="5" markerWidth="6" markerHeight="6" orient="auto"><path d="M0,0 L10,5 L0,10 Z" fill="var(--wb-edge-plan)" /></marker>
        </defs>
        {routes.map(({ edge, path, label, relationCategory, suppressLabel, isTreeEdge, isSpine }) => {
          const isHovered = hoveredEdgeId === edge.id;
          const isSelected = selectedEdgeId === edge.id;
          const strong = activeEdgeIds.has(edge.id) || isSelected;
          const dim = hasFocus && !strong && !isHovered;
          const prerequisite = relationCategory === "prerequisite";
          const plan = planEdgeIds.has(edge.id);
          const arrowId = plan ? `${markerId}-plan` : strong || isHovered ? `${markerId}-active` : markerId;
          const showLabel = lod !== "far" && edge.label != null && (isHovered || isSelected || (!suppressLabel && strong));
          return <g key={edge.id} className={cn("wb-edge", `wb-edge--${relationCategory}`, isSpine && "wb-edge--spine", isTreeEdge && "wb-edge--tree", isTreeEdge === false && "wb-edge--cross", strong && "wb-edge--active", isHovered && "wb-edge--hovered", dim && "wb-edge--dim", plan && "wb-edge--plan")}>
            <path d={path} markerEnd={(!isTreeEdge && prerequisite) || plan ? `url(#${arrowId})` : undefined} />
            <path
              d={path}
              className="wb-edge__hit"
              onMouseEnter={() => onEdgeHover(edge.id)}
              onMouseLeave={() => onEdgeHover(null)}
              onClick={event => {
                event.stopPropagation();
                onEdgeSelect(edge.id);
              }}
            />
            {showLabel && <text x={label.x} y={label.y}>{String(edge.label)}</text>}
          </g>;
        })}
        {junctions.map((junction) => {
          const anyActive = junction.edgeIds.some((id) => activeEdgeIds.has(id) || hoveredEdgeId === id || selectedEdgeId === id);
          const allDim = hasFocus && !anyActive;
          return (
            <circle
              key={junction.id}
              cx={junction.x}
              cy={junction.y}
              r={anyActive ? 3.5 : 3}
              className={cn(
                "wb-edge-junction",
                `wb-edge-junction--${junction.relationCategory}`,
                anyActive && "wb-edge-junction--active",
                allDim && "wb-edge-junction--dim",
              )}
            />
          );
        })}
        {alignmentGuides.map((guide, idx) =>
          guide.orientation === "vertical" ? (
            <line key={`v-${idx}`} x1={guide.pos} y1={guide.start} x2={guide.pos} y2={guide.end} className="wb-graph__guide" />
          ) : (
            <line key={`h-${idx}`} x1={guide.start} y1={guide.pos} x2={guide.end} y2={guide.pos} className="wb-graph__guide" />
          ),
        )}
      </svg>
      {headings.map(heading => <div key={`${heading.x}:${heading.y}`} className="wb-graph__heading" style={{ left: heading.x, top: heading.y }}>{heading.label}</div>)}
    </ViewportPortal>
  );
});

const lodForZoom = (zoom: number): CardProps["lod"] => (zoom < 0.34 ? "far" : zoom < 0.5 ? "compact" : "normal");

type WorkbenchGraphProps = Pick<KnowledgeGraphProps, "currentId" | "edges" | "matchIds" | "multiple" | "onCanvasApi" | "onSelect" | "onSelectionChange" | "onStudy" | "onOpenExplore" | "planEdges" | "selectedId" | "selectedIds" | "title"> & {
  nodes: KnowledgeNode[];
  graphId?: string;
  legend?: React.ReactNode;
  maxDepth?: number;
  depthById?: ReadonlyMap<string, number>;
};

export function WorkbenchGraph({ nodes: sourceNodes, edges = EMPTY_EDGES, planEdges = EMPTY_EDGES, currentId, matchIds, multiple, onCanvasApi, onSelect, onSelectionChange, onStudy, onOpenExplore, selectedId, selectedIds, title, graphId, legend, maxDepth = Infinity, depthById }: WorkbenchGraphProps) {
  useUiLocale();
  const nodes = useMemo(() => sourceNodes.filter(node => (depthById?.get(node.id) ?? 0) <= maxDepth), [sourceNodes, depthById, maxDepth]);
  const [view, setView] = useState<WorkbenchView>("route");
  const [flow, setFlow] = useState<ReactFlowInstance<KnowledgeNode> | null>(null);
  const viewportRef = useRef<Viewport>(INITIAL_VIEWPORT);
  const zoomOutputRef = useRef<HTMLOutputElement>(null);
  const [lod, setLod] = useState<CardProps["lod"]>(() => lodForZoom(INITIAL_VIEWPORT.zoom));
  const [clipped, setClipped] = useState(false);
  const [dimensions, setDimensions] = useState({ width: 0, height: 0 });
  const frame = useRef<HTMLDivElement>(null);
  const catalog = useRef<HTMLDivElement>(null);
  const requestedFocus = useRef<{ id: string; neighbors?: boolean } | null>(null);
  const markerId = `workbench-${useId().replace(/[^a-zA-Z0-9-]/g, "")}`;
  const [hoveredId, setHoveredId] = useState<string | null>(null);
  const [hoveredEdgeId, setHoveredEdgeId] = useState<string | null>(null);
  const [selectedEdgeId, setSelectedEdgeId] = useState<string | null>(null);
  const [alignmentGuides, setAlignmentGuides] = useState<AlignmentGuide[]>([]);
  const [showAllRelations, setShowAllRelations] = useState(false);
  const [collapsedIds, setCollapsedIds] = useState<Set<string>>(() => new Set());
  const collapseAnchorRef = useRef<{ id: string; box: CardBox } | null>(null);
  const positionsPath = `/graphs/${encodeURIComponent(graphId ?? '')}/canvas-positions`;
  const positions = useUserPreference<WorkbenchCanvasState['positionsByView']>(positionsPath, undefined, !!graphId);
  const saveChain = useRef(Promise.resolve());
  const savePosition = (payload: { view: 'route' | 'relations'; node_id?: string; position?: GraphPoint }) => {
    if (!graphId || !positions.scope.enabled) return;
    saveChain.current = saveChain.current.then(async () => {
      try {
        positions.accept(await apiClient.patch<Preference<WorkbenchCanvasState['positionsByView']>>(positionsPath, payload, { headers: positions.scope.headers }));
      } catch {
        toast.error('图谱布局保存失败，请重试。');
        await positions.refetch();
      }
    });
  };
  const [canvasState, setCanvasState] = useState<WorkbenchCanvasState>(() => ({ positionsByView: {}, viewport: loadWorkbenchCanvasState(graphId)?.viewport }));
  const initialFitDoneRef = useRef<string | undefined>(undefined);
  const canvasStateRef = useRef(canvasState);
  canvasStateRef.current = canvasState;

  useEffect(() => {
    setCanvasState({ positionsByView: {}, viewport: loadWorkbenchCanvasState(graphId)?.viewport });
    setCollapsedIds(new Set());
    initialFitDoneRef.current = undefined;
  }, [graphId, positions.scope.userId]);
  useEffect(() => {
    if (positions.data?.value) {
      const saved = positions.data.value;
      setCanvasState(current => ({ ...current, positionsByView: saved }));
    }
  }, [positions.data]);

  const parsedNodes = useMemo(() => structuralNodes(nodes), [nodes]);
  const structure = useMemo(() => JSON.stringify(parsedNodes), [parsedNodes]);
  const structuralEdges = useMemo(
    () => JSON.stringify(edges.map(({ id, source, target, label, data }) => ({ id, source, target, label, data: { relation: data?.relation } }))),
    [edges],
  );
  const layoutKey = `${view}:${structure}:${structuralEdges}`;
  const autoLayout = useMemo(
    () => layoutWorkbench(JSON.parse(structure), JSON.parse(structuralEdges), view, view === "route" ? { collapsedIds } : undefined),
    [collapsedIds, structure, structuralEdges, view],
  );

  const activeViewKey = view === "catalog" ? null : view;
  const savedViewPositions = activeViewKey ? canvasState.positionsByView[activeViewKey] : undefined;
  const hasCustomPositions = Boolean(savedViewPositions && Object.keys(savedViewPositions).length > 0);

  const resolvedPositions = hasCustomPositions ? savedViewPositions : undefined;

  const effectiveBoxes = useMemo(() => {
    if (!resolvedPositions) return autoLayout.boxes;
    const boxes = new Map<string, CardBox>();
    for (const [id, autoBox] of autoLayout.boxes) {
      const pos = resolvedPositions[id];
      boxes.set(id, pos ? { ...autoBox, x: pos.x, y: pos.y } : autoBox);
    }
    return boxes;
  }, [autoLayout.boxes, resolvedPositions]);

  const effectiveBounds = useMemo(
    () => (resolvedPositions ? graphBounds(effectiveBoxes.values()) : autoLayout.bounds),
    [autoLayout.bounds, effectiveBoxes, resolvedPositions],
  );
  const [dragging, setDragging] = useState(false);
  const motionScope = JSON.stringify([graphId, view, positions.scope.userId, [...collapsedIds].sort()]);
  const displayBoxes = useWorkbenchLayoutMotion(effectiveBoxes, motionScope, layoutKey, view !== "catalog" && !dragging);

  const layout = useMemo(
    () => ({
      ...autoLayout,
      boxes: effectiveBoxes,
      bounds: effectiveBounds,
      elkEdgePoints: hasCustomPositions ? undefined : autoLayout.elkEdgePoints,
    }),
    [autoLayout, effectiveBounds, effectiveBoxes, hasCustomPositions],
  );
  const planEdgeIds = useMemo(() => new Set(planEdges.map(edge => edge.id)), [planEdges]);
  const chosen = useMemo(() => new Set(multiple ? selectedIds : selectedId ? [selectedId] : []), [multiple, selectedId, selectedIds]);
  const activeFocusIds = useMemo(() => {
    if (!hoveredId) return chosen;
    const next = new Set(chosen);
    next.add(hoveredId);
    return next;
  }, [chosen, hoveredId]);
  const allOrderedEdges = useMemo(() => {
    const links: Edge[] = JSON.parse(structuralEdges);
    return [...links, ...planEdges].sort((a, b) => Number(b.data?.relation === "prerequisite") - Number(a.data?.relation === "prerequisite"));
  }, [structuralEdges, planEdges]);
  const hasAssociationEdges = useMemo(
    () => allOrderedEdges.some(edge => {
      const rel = edge.data?.relation;
      return rel !== "prerequisite" && rel !== "contains" && !planEdgeIds.has(edge.id);
    }),
    [allOrderedEdges, planEdgeIds],
  );
  const visibleEdges = useMemo(
    () => filterWorkbenchEdges(allOrderedEdges, view, { activeNodeIds: activeFocusIds, showAllRelations, planEdgeIds }),
    [activeFocusIds, allOrderedEdges, planEdgeIds, showAllRelations, view],
  );
  const treeMeta = view === "route" ? layout.treeMeta : undefined;
  const { routes, junctions } = useMemo(
    () => routeWorkbenchEdgesWithJunctions(displayBoxes, visibleEdges, displayBoxes === layout.boxes ? layout.elkEdgePoints : undefined, { treeMeta }),
    [displayBoxes, layout.boxes, layout.elkEdgePoints, treeMeta, visibleEdges],
  );
  const routeOrder = allOrderedEdges;
  const catalogItems = useMemo(() => new Map(nodes.map(node => [node.id, node])), [nodes]);
  const legendCounts = useMemo(() => {
    const typeCounts = new Map<NodeTypeId, number>();
    const statusCounts = new Map<NodeLearningStatusId, number>();
    let pageCount = 0;
    for (const node of nodes) {
      const type = resolveNodeTypeProfile(node.data.nodeType, { root: node.id === layout.rootId }).id;
      const status = statusOf(node).id;
      typeCounts.set(type, (typeCounts.get(type) ?? 0) + 1);
      statusCounts.set(status, (statusCounts.get(status) ?? 0) + 1);
      pageCount += Number(Boolean(node.data.hasLearningPage));
    }
    return { typeCounts, statusCounts, pageCount };
  }, [layout.rootId, nodes]);
  const relationIds = useMemo(() => new Set(routeOrder.flatMap(edge => activeFocusIds.has(edge.source) || activeFocusIds.has(edge.target) ? [edge.source, edge.target] : [])), [activeFocusIds, routeOrder]);
  const syncViewport = useCallback((next: Viewport) => {
    viewportRef.current = next;
    const output = zoomOutputRef.current;
    if (output) output.textContent = `${Math.round(next.zoom * 100)}%`;
    const nextLod = lodForZoom(next.zoom);
    setLod(current => (current === nextLod ? current : nextLod));
    const nextClipped = workbenchIsClipped(layout.bounds, dimensions, next);
    setClipped(current => (current === nextClipped ? current : nextClipped));
  }, [dimensions, layout.bounds]);
  useEffect(() => {
    const nextClipped = workbenchIsClipped(layout.bounds, dimensions, viewportRef.current);
    setClipped(current => (current === nextClipped ? current : nextClipped));
  }, [dimensions, layout.bounds]);
  const fit = useCallback(() => {
    const bounds = layout.bounds;
    if (view === "catalog") { catalog.current?.scrollTo?.({ top: 0 }); return; }
    if (!flow || !bounds || !dimensions.width || !dimensions.height) return;
    const first = layout.rootId ? layout.boxes.get(layout.rootId) : layout.boxes.values().next().value;
    const nextViewport = frameWorkbench(bounds, dimensions, view, first);
    void flow.setViewport(nextViewport);
    syncViewport(nextViewport);
  }, [dimensions, flow, layout, syncViewport, view]);

  useEffect(() => {
    const element = frame.current;
    if (!element) return;
    let rafId = 0;
    const resize = () => {
      const nextWidth = element.clientWidth;
      const nextHeight = element.clientHeight;
      setDimensions(previous => previous.width === nextWidth && previous.height === nextHeight ? previous : { width: nextWidth, height: nextHeight });
    };
    const scheduleResize = () => {
      if (rafId) return;
      rafId = requestAnimationFrame(() => {
        rafId = 0;
        resize();
      });
    };
    resize();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(scheduleResize);
    observer.observe(element);
    return () => {
      observer.disconnect();
      if (rafId) cancelAnimationFrame(rafId);
    };
  }, []);
  useEffect(() => {
    if (view === "catalog" || !flow || !dimensions.width || !dimensions.height || !layout.bounds) return;
    const initKey = `${graphId ?? "anon"}:${view}:${hasCustomPositions ? "custom" : "sync"}`;
    if (initialFitDoneRef.current === initKey) return;
    // If we already fitted custom positions for this graphId+view, don't re-fit.
    if (hasCustomPositions && initialFitDoneRef.current?.startsWith(`${graphId ?? "anon"}:${view}:`)) return;
    initialFitDoneRef.current = initKey;
    const id = requestAnimationFrame(() => {
      if (canvasStateRef.current.viewport && hasCustomPositions) {
        void flow.setViewport(canvasStateRef.current.viewport);
        syncViewport(canvasStateRef.current.viewport);
      } else {
        fit();
      }
    });
    return () => cancelAnimationFrame(id);
  }, [dimensions.height, dimensions.width, fit, flow, graphId, hasCustomPositions, layout.bounds, layoutKey, syncViewport, view]);

  const organizeLayout = useCallback(() => {
    if (view === "catalog") return;
    const nextPositionsByView = { ...canvasStateRef.current.positionsByView };
    delete nextPositionsByView[view];
    const nextState: WorkbenchCanvasState = {
      ...canvasStateRef.current,
      positionsByView: nextPositionsByView,
    };
    setCanvasState(nextState);
    savePosition({ view });
    initialFitDoneRef.current = undefined;
    requestAnimationFrame(() => {
      const bounds = autoLayout.bounds;
      if (!flow || !bounds || !dimensions.width || !dimensions.height) return;
      const first = autoLayout.rootId ? autoLayout.boxes.get(autoLayout.rootId) : autoLayout.boxes.values().next().value;
      const nextViewport = frameWorkbench(bounds, dimensions, view, first);
      void flow.setViewport(nextViewport);
      syncViewport(nextViewport);
    });
  }, [autoLayout.bounds, autoLayout.boxes, autoLayout.rootId, dimensions, flow, graphId, syncViewport, view]);

  const toggleCollapse = useCallback((nodeId: string) => {
    const currentBox = effectiveBoxes.get(nodeId);
    if (currentBox) collapseAnchorRef.current = { id: nodeId, box: currentBox };
    setCollapsedIds(prev => {
      const next = new Set(prev);
      if (next.has(nodeId)) next.delete(nodeId);
      else next.add(nodeId);
      return next;
    });
  }, [effectiveBoxes]);

  // Keep the toggled node anchored at the exact same viewport pixel when its subtree folds/unfolds.
  useEffect(() => {
    const anchor = collapseAnchorRef.current;
    if (!anchor || !flow) return;
    collapseAnchorRef.current = null;
    const nextBox = effectiveBoxes.get(anchor.id);
    if (!nextBox) return;
    const dx = nextBox.x - anchor.box.x;
    const dy = nextBox.y - anchor.box.y;
    if (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5) return;
    const vp = viewportRef.current;
    const adjusted: Viewport = {
      x: vp.x - dx * vp.zoom,
      y: vp.y - dy * vp.zoom,
      zoom: vp.zoom,
    };
    void flow.setViewport(adjusted);
    syncViewport(adjusted);
  }, [effectiveBoxes, flow, syncViewport]);

  const focusNode = useCallback((id: string, options?: { neighbors?: boolean }) => {
      if (view === "catalog") {
        const card = Array.from(catalog.current?.querySelectorAll<HTMLElement>("[data-card-id]") ?? []).find(element => element.dataset.cardId === id);
        if (!card) { requestedFocus.current = { id, neighbors: options?.neighbors }; return; }
        requestedFocus.current = null;
        card.scrollIntoView?.({ block: "nearest" });
        return;
      }
      // If target node is hidden under a collapsed ancestor, expand those ancestors first.
      if (treeMeta && !layout.boxes.has(id)) {
        const toExpand: string[] = [];
        let cur = treeMeta.parentByChild.get(id);
        while (cur) {
          if (collapsedIds.has(cur)) toExpand.push(cur);
          cur = treeMeta.parentByChild.get(cur);
        }
        if (toExpand.length) {
          requestedFocus.current = { id, neighbors: options?.neighbors };
          setCollapsedIds(prev => {
            const next = new Set(prev);
            for (const ancestor of toExpand) next.delete(ancestor);
            return next;
          });
          return;
        }
      }
      const box = layout.boxes.get(id);
      if (!box || !flow) { requestedFocus.current = { id, neighbors: options?.neighbors }; return; }
      requestedFocus.current = null;
      if (!options?.neighbors) {
        void flow.setCenter(box.x + box.width / 2, box.y + box.height / 2, { zoom: Math.max(.78, flow.getZoom()) });
        return;
      }
      const ids = new Set([id]);
      for (const { edge } of routes) {
        if (edge.source === id) ids.add(edge.target);
        if (edge.target === id) ids.add(edge.source);
      }
      const bounds = graphBounds([...ids].flatMap(key => layout.boxes.get(key) ?? []));
      if (bounds) void flow.fitBounds(bounds, { padding: .20 });
  }, [collapsedIds, flow, layout.boxes, routes, treeMeta, view]);
  useEffect(() => { onCanvasApi?.({ fit, focusNode }); }, [fit, focusNode, onCanvasApi]);
  useEffect(() => {
    const id = requestAnimationFrame(() => {
      const pending = requestedFocus.current;
      if (pending) focusNode(pending.id, pending);
    });
    return () => cancelAnimationFrame(id);
  }, [fit, focusNode]);

  const select = useCallback((node: KnowledgeNode) => {
    if (multiple) {
      if (node.data.nodeType === "root") return;
      const next = new Set(chosen);
      if (next.has(node.id)) next.delete(node.id);
      else next.add(node.id);
      onSelectionChange?.([...next].flatMap(id => {
        const candidate = sourceNodes.find(item => item.id === id);
        return candidate ? [{ ...candidate.data, id }] : [];
      }));
    } else onSelect?.({ ...node.data, id: node.id });
  }, [chosen, multiple, sourceNodes, onSelect, onSelectionChange]);
  const present = useCallback((node: KnowledgeNode) => ({ ...node, data: { ...node.data, root: node.id === layout.rootId, current: node.id === currentId, matched: matchIds?.includes(node.id) } }), [layout.rootId, currentId, matchIds]);
  const renderedNodes = useMemo<KnowledgeNode[]>(() => nodes.flatMap(node => {
    const box = displayBoxes.get(node.id);
    if (!box) return [];
    const item = present(node);
    const depth = treeMeta?.depthById.get(node.id) ?? depthById?.get(node.id);
    const directChildren = treeMeta?.childrenByParent.get(node.id) ?? [];
    const hasChildren = Boolean(treeMeta && directChildren.length > 0 && node.id !== layout.rootId);
    const collapsed = collapsedIds.has(node.id);
    const hiddenCount = treeMeta?.hiddenCountById.get(node.id) ?? 0;
    const branchSide = treeMeta?.sideById.get(node.id) ?? 0;
    return [{
      ...item,
      position: { x: box.x, y: box.y },
      width: box.width,
      height: box.height,
      style: { width: box.width, height: box.height },
      type: "knowledge",
      selected: chosen.has(node.id),
      draggable: true,
      selectable: false,
      focusable: false,
      data: {
        ...item.data,
        lod,
        depth,
        hasChildren,
        childCount: directChildren.length,
        collapsed,
        hiddenCount,
        branchSide,
        selectCard: () => select(node),
        onStudy: onStudy && (() => onStudy({ ...node.data, id: node.id })),
        onOpenExplore: onOpenExplore && (() => onOpenExplore({ ...node.data, id: node.id })),
        onToggleCollapse: hasChildren ? toggleCollapse : undefined,
      },
    }];
  }), [chosen, collapsedIds, depthById, displayBoxes, layout.rootId, lod, nodes, onOpenExplore, onStudy, present, select, toggleCollapse, treeMeta]);
  const minimapNodeColor = useCallback(
    (node: KnowledgeNode) => (chosen.has(node.id) || relationIds.has(node.id) ? "var(--wb-minimap-active)" : "var(--wb-minimap-node)"),
    [chosen, relationIds],
  );
  const handleNodeClick = useCallback((_: unknown, node: KnowledgeNode) => {
    (node.data.selectCard as (() => void) | undefined)?.();
  }, []);
  const handleNodeDrag = useCallback((_: unknown, draggedNode: KnowledgeNode) => {
    if (!activeViewKey) return;
    const { snappedX, snappedY, guides } = computeAlignmentGuides(draggedNode.id, draggedNode.position, effectiveBoxes);
    setAlignmentGuides(guides);
    setCanvasState(prev => {
      const currentView = prev.positionsByView[activeViewKey] ?? Object.fromEntries([...effectiveBoxes].map(([id, b]) => [id, { x: b.x, y: b.y }]));
      return {
        ...prev,
        positionsByView: {
          ...prev.positionsByView,
          [activeViewKey]: {
            ...currentView,
            [draggedNode.id]: { x: snappedX, y: snappedY },
          },
        },
      };
    });
  }, [activeViewKey, effectiveBoxes]);
  const handleNodeDragStop = useCallback((_: unknown, draggedNode: KnowledgeNode) => {
    setDragging(false);
    setAlignmentGuides([]);
    if (!activeViewKey) return;
    const { snappedX, snappedY } = computeAlignmentGuides(draggedNode.id, draggedNode.position, effectiveBoxes);
    setCanvasState(prev => {
      const currentView = prev.positionsByView[activeViewKey] ?? Object.fromEntries([...effectiveBoxes].map(([id, b]) => [id, { x: b.x, y: b.y }]));
      const nextState: WorkbenchCanvasState = {
        ...prev,
        positionsByView: {
          ...prev.positionsByView,
          [activeViewKey]: {
            ...currentView,
            [draggedNode.id]: { x: snappedX, y: snappedY },
          },
        },
      };
      return nextState;
    });
    savePosition({ view: activeViewKey, node_id: draggedNode.id, position: { x: snappedX, y: snappedY } });
  }, [activeViewKey, effectiveBoxes, savePosition]);
  const handleNodeMouseEnter = useCallback((_: unknown, node: KnowledgeNode) => {
    setHoveredId(node.id);
  }, []);
  const handleNodeMouseLeave = useCallback((_: unknown, node: KnowledgeNode) => {
    setHoveredId(current => (current === node.id ? null : current));
  }, []);
  const handleMove = useCallback((_: unknown, value: Viewport) => {
    syncViewport(value);
  }, [syncViewport]);
  const handleMoveEnd = useCallback((_: unknown, value: Viewport) => {
    syncViewport(value);
    const nextState: WorkbenchCanvasState = {
      ...canvasStateRef.current,
      viewport: value,
    };
    setCanvasState(nextState);
    saveWorkbenchCanvasState(graphId, { positionsByView: {}, viewport: value });
  }, [graphId, syncViewport]);
  const handlePaneClick = useCallback(() => {
    setSelectedEdgeId(null);
  }, []);
  const zoomBy = (difference: number) => {
    if (!flow) return;
    void flow.zoomTo(Math.min(2, Math.max(MIN_ZOOM, flow.getZoom() * difference)));
  };

  async function exportView(format: "svg" | "png") {
    const exportNodes = renderedNodes.map(node => {
      const box = layout.boxes.get(node.id)!;
      return { ...box, id: node.id, label: node.data.label, root: node.data.root, nodeType: node.data.nodeType, typeLabel: resolveNodeTypeProfile(node.data.nodeType, { root: node.data.root }).label, statusId: statusOf(node).id, statusLabel: statusOf(node).label };
    });
    const exportEdges = routes.map(({ edge, points, relationCategory }) => ({ id: edge.id, sourceX: points[0].x, sourceY: points[0].y, targetX: points.at(-1)!.x, targetY: points.at(-1)!.y, targetWidth: 0, targetHeight: 0, points, path: buildRoundedOrthogonalPath(points), directed: relationCategory === "prerequisite" || planEdgeIds.has(edge.id), active: activeFocusIds.has(edge.source) || activeFocusIds.has(edge.target) }));
    const svg = buildGraphSvg(exportNodes, exportEdges, { title });
    const filename = sanitizeFilename(title ?? "学习图谱");
    try {
      if (format === "svg") downloadSvgFile(svg, `${filename}.svg`);
      else await downloadPngFile(svg, `${filename}.png`);
    } catch { toast.error("图谱导出失败"); }
  }

  const goal = layout.rootId ? catalogItems.get(layout.rootId) : undefined;
  const completed = nodes.filter(node => node.id !== layout.rootId && statusOf(node).id === "mastered").length;
  const total = nodes.length - Number(Boolean(goal));
  return <div ref={frame} className="wb-graph" data-graph-view={view}>
    <div className="wb-graph__toolbar" aria-label={translateUi("图谱视图操作", "Graph view actions")}>
      <div className="wb-graph__modes" aria-label={translateUi("切换图谱视图", "Switch graph view")} role="group">
        {MODES.map(({ id, label, icon: Icon }) => <Button key={id} variant={view === id ? "secondary" : "ghost"} aria-label={label} aria-pressed={view === id} size="sm" title={label} onClick={() => setView(id)}><Icon /><span>{label}</span></Button>)}
      </div>
      {view === "route" && hasAssociationEdges && <div className="wb-graph__tools">
        <Button
          aria-pressed={showAllRelations}
          size="sm"
          variant={showAllRelations ? "secondary" : "ghost"}
          title={showAllRelations ? "当前显示全部知识关联，点击切回主要关系" : "当前仅显示主要学习路线关系，点击展开全部知识关联"}
          onClick={() => setShowAllRelations(prev => !prev)}
        >
          {showAllRelations ? "显示全部关系" : "仅显示主要关系"}
        </Button>
      </div>}
      {view !== "catalog" && <div className="wb-graph__tools">
        <Button aria-label={translateUi("缩小图谱", "Zoom out graph")} size="icon-sm" variant="ghost" onClick={() => zoomBy(.8)}><ZoomOut /></Button>
        <output ref={zoomOutputRef} title={translateUi("缩放比例", "Zoom level")}>{Math.round(viewportRef.current.zoom * 100)}%</output>
        <Button aria-label={translateUi("放大图谱", "Zoom in graph")} size="icon-sm" variant="ghost" onClick={() => zoomBy(1.25)}><ZoomIn /></Button>
        <Button aria-label={translateUi("适应画布", "Fit canvas")} size="icon-sm" title={translateUi("适应画布", "Fit canvas")} variant="ghost" onClick={fit}><Maximize2 /></Button>
        <DropdownMenu><DropdownMenuTrigger asChild><Button aria-label={translateUi("导出图谱", "Export graph")} size="icon-sm" variant="ghost"><Download /></Button></DropdownMenuTrigger><DropdownMenuContent align="end"><DropdownMenuItem onSelect={() => void exportView("svg")}>{translateUi("导出为 SVG（矢量）", "Export as SVG (vector)")}</DropdownMenuItem><DropdownMenuItem onSelect={() => void exportView("png")}>{translateUi("导出为 PNG（高清）", "Export as PNG (high resolution)")}</DropdownMenuItem></DropdownMenuContent></DropdownMenu>
        <Button aria-label={translateUi("整理布局", "Arrange layout")} size="sm" title={translateUi("自动整理节点布局", "Auto-arrange node layout")} variant="ghost" onClick={organizeLayout}><RotateCcw /><span>{translateUi("整理布局", "Arrange layout")}</span></Button>
      </div>}
    </div>
    {legend ? <aside className="wb-graph__legend">{legend}</aside> : null}
    {view === "catalog" ? <div ref={catalog} className="wb-catalog">
      <header><h2>{translateUi("全部学习节点", "All learning nodes")}</h2><span>{nodes.length} {translateUi("个节点", " nodes")}</span></header>
      {goal && <div className="wb-catalog__goal"><WorkbenchCard node={present(goal)} active={chosen.has(goal.id)} lod="normal" onSelect={() => select(goal)} /><div><Progress className="h-2 flex-1" value={total > 0 ? Math.min(100, Math.round((completed / total) * 100)) : 0} aria-label={translateUi("已掌握节点", "Mastered nodes")} /> <span>{completed} / {total}</span></div></div>}
      {layout.groups.map(group => <section key={group.label}><h3>{group.label} · {group.ids.length} {translateUi("个节点", " nodes")}</h3><div className="wb-catalog__grid">
        {group.ids.map(id => { const node = catalogItems.get(id)!; return <WorkbenchCard key={id} node={present(node)} active={chosen.has(id)} lod="normal" onSelect={() => select(node)} onStudy={!multiple && onStudy ? () => onStudy({ ...node.data, id }) : undefined} />; })}
      </div></section>)}
    </div> : <>
      {!legend && <aside className="wb-graph__legend"><GraphLegend defaultCollapsed {...legendCounts} /></aside>}
      <ReactFlow<KnowledgeNode> className="wb-flow" nodes={renderedNodes} nodeTypes={nodeTypes} onInit={setFlow} minZoom={MIN_ZOOM} maxZoom={2} nodesDraggable nodesConnectable={false} elementsSelectable={false} panOnDrag onNodeClick={handleNodeClick} onNodeDragStart={() => setDragging(true)} onNodeDrag={handleNodeDrag} onNodeDragStop={handleNodeDragStop} onNodeMouseEnter={handleNodeMouseEnter} onNodeMouseLeave={handleNodeMouseLeave} onMove={handleMove} onMoveEnd={handleMoveEnd} onPaneClick={handlePaneClick} defaultViewport={INITIAL_VIEWPORT} proOptions={{ hideAttribution: true }}>
        <Background color="var(--wb-dot)" gap={30} size={1.4} variant={BackgroundVariant.Dots} />
        <WorkbenchViewportLayer activeFocusIds={activeFocusIds} alignmentGuides={alignmentGuides} headings={layout.headings} hoveredEdgeId={hoveredEdgeId} junctions={junctions} lod={lod} markerId={markerId} onEdgeHover={setHoveredEdgeId} onEdgeSelect={id => setSelectedEdgeId(current => (current === id ? null : id))} planEdgeIds={planEdgeIds} regions={layout.regions} routes={routes} selectedEdgeId={selectedEdgeId} />
        {clipped && <MiniMap pannable zoomable className="wb-graph__minimap" maskColor="var(--wb-minimap-mask)" nodeColor={minimapNodeColor} />}
      </ReactFlow>
    </>}
  </div>;
}
