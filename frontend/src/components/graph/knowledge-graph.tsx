import { tx as translateUi, useI18n as useUiLocale } from '@/lib/i18n'
import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from "react";
import {
  Background,
  BackgroundVariant,
  BaseEdge,
  Controls,
  Handle,
  MiniMap,
  Position,
  ReactFlow,
  ViewportPortal,
  applyNodeChanges,
  type Edge,
  type EdgeProps,
  type Node,
  type NodeChange,
  type NodeMouseHandler,
  type NodeProps,
  type ReactFlowInstance,
} from "@xyflow/react";
import {
  Box,
  Check,
  Download,
  GitFork,
  LayoutDashboard,
  Link2,
  Lock,
  Minus,
  MoreHorizontal,
  Paperclip,
  Pencil,
  Plus,
  RotateCcw,
  Sparkles,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { useContextMenu } from "@/components/shared/context-menu";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { cn } from "@/lib/utils";
import { relationNames, type DraftOverlay, type GraphComparison } from '@/api/knowledge';
import { motionDuration } from "@/lib/motion-preferences";
import { graphRelationKey, useGraphRelationFeedback } from "./graph-motion";
import { toast } from '@/lib/notifications';
import {
  TREE_CARD_W,
  TREE_MAIN_W,
  TREE_NODE_H,
  TREE_ROOT_SIZE,
  buildFlatLayout,
  buildKnowledgeTreeLayout,
  buildKnowledgeTreeHierarchy,
  getKnowledgeGraphTreeDepths,
  buildSpatialLayout,
  countTreeDescendants,
  type TreeNodeKind,
} from "./knowledge-graph-layout";
import { NodeExploreChip } from "./node-explore";
import {
  graphLevelLabel,
  resolveLearningStatus,
  NODE_PRIMARY_ACTIONS,
  resolveNodeTypeProfile,
} from "./node-presentation";
import {
  buildGraphSvg,
  downloadPngFile,
  downloadSvgFile,
  sanitizeFilename,
  type GraphExportEdge,
  type GraphExportNode,
} from "./graph-export";

export type KnowledgeNodeData = {
  label: string;
  description?: string;
  nodeType?: string;
  stars?: number;
  achievementScore?: number | null;
  state?: string;
  root?: boolean;
  evidence?: string;
  depth?: number;
  tree?: boolean;
  rootEmphasis?: boolean;
  kind?: TreeNodeKind;
  treeBranchSide?: "left" | "right";
  step?: number;
  stepTotal?: number;
  collapsed?: boolean;
  hasChildren?: boolean;
  hiddenCount?: number;
  /** Local goal importance 1–100 (maps to recommend dots). */
  targetWeight?: number;
  /** Deep-dive round count for this node (conversation evidence). */
  exploreCount?: number;
  /** User-declared mastery; only these enter the capability graph. */
  mastered?: boolean;
  /**
   * 节点学习页（交互页）已经生成。纯装饰标记：它只回答「这里有没有一份
   * 现成的学习页」，学习状态仍由图谱自己的状态位表达。
   */
  hasLearningPage?: boolean;
  /** Node availability: an unsatisfied prerequisite blocks this node. */
  blockedByPrerequisite?: boolean;
  /** Selected-node neighbourhood pass: focus / neighbour / dimmed. */
  highlight?: "none" | "focus" | "neighbor" | "dim";
  /** Search hit: ringed so the learner can find it without losing context. */
  matched?: boolean;
  /**
   * Learning-plan marker (今天 / 明天 / 周三 / 计划中). Light secondary
   * metadata: the canvas stays a knowledge map, the plan only annotates it.
   */
  planMarker?: {
    label: string;
    tone: "today" | "soon" | "later";
    blocked?: boolean;
  };
  onToggleCollapse?: (nodeId: string) => void;
  onOpenExplore?: (nodeId: string) => void;
  onStudy?: (nodeId: string) => void;
  [key: string]: unknown;
};
export type KnowledgeNode = Node<KnowledgeNodeData, "knowledge">;
export type KnowledgeGraphLayout = "spatial" | "flat" | "tree";

function clampGraphZoom(value: number, minimum: number, maximum: number) {
  return Math.min(maximum, Math.max(minimum, Number(value.toFixed(2))));
}

export interface KnowledgeGraphProps {
  nodes?: KnowledgeNode[];
  edges?: Edge[];
  className?: string;
  compact?: boolean;
  grow?: boolean;
  interactive?: boolean;
  layout?: KnowledgeGraphLayout;
  maxDepth?: number;
  rootEmphasis?: boolean;
  minimumZoom?: number;
  narrowDraftView?: boolean;
  maximumZoom?: number;
  showZoomControls?: boolean;
  toolbarMode?: "full" | "minimal";
  onSelect?: (node: KnowledgeNodeData & { id: string }) => void;
  onSelectionChange?: (
    nodes: Array<KnowledgeNodeData & { id: string }>,
  ) => void;
  onStudy?: (node: KnowledgeNodeData & { id: string }) => void;
  onOpenExplore?: (node: KnowledgeNodeData & { id: string }) => void;
  studyOnSelect?: boolean;
  selectedId?: string;
  selectedIds?: string[];
  multiple?: boolean;
  title?: string;
  /** Node the learner is currently working on — marked on the canvas. */
  currentId?: string;
  /** Search hits: ringed on the canvas without hiding anything. */
  matchIds?: string[];
  /** Keep unrelated branches visible in whole-graph overview hosts. */
  highlightNeighborhood?: boolean;
  /**
   * Learning-plan execution order (dashed,极淡) — deliberately a different
   * visual language from the knowledge edges: solid = dependency, dashed =
   * "I plan to do this next". Empty unless the learner turns it on.
   */
  planEdges?: Edge[];
  draftOverlay?: DraftOverlay | null;
  comparison?: GraphComparison;
  selectedChange?: string;
  onSelectChange?: (key: string) => void;
  /** Hide the built-in canvas heading (host renders its own title/legend). */
  showHeading?: boolean;
  /** Allow switching between tree/spatial/flat views in the toolbar. */
  allowLayoutSwitch?: boolean;
  /** Optional floating legend / type filter slot. */
  legend?: ReactNode;
  /** Imperative camera API so a host toolbar can locate / focus a node. */
  onCanvasApi?: (api: KnowledgeGraphCanvasApi) => void;
  /** Host-owned positions for a readable sidebar neighbourhood. */
  nodePositions?: Record<string, { x: number; y: number }>;
  /**
   * Initial camera: `view` fits the whole graph, `focus` centers the opening
   * anchor (or the selected node) at a readable zoom.
   */
  initialFit?: "view" | "focus";
  initialFocusId?: string;
  /** A retained canvas can reapply its opening position when shown again. */
  cameraActive?: boolean;
  /** Persist collapse across remounts (e.g. workbench). */
  collapsedIds?: string[];
  onCollapsedIdsChange?: (ids: string[]) => void;
}

export type KnowledgeGraphCanvasApi = {
  /** Center the node; `neighbors` also frames its first-degree relations. */
  focusNode: (nodeId: string, options?: { neighbors?: boolean }) => void;
  /** Fit the whole graph back into the viewport. */
  fit: () => void;
};

const knowledgeStateLabels: Record<string, string> = {
  get fresh() { return translateUi("掌握稳定", "Stable mastery") },
  get due_soon() { return translateUi("即将复习", "Review soon") },
  get due() { return translateUi("待复习", "Review due") },
  get relearning() { return translateUi("重新学习", "Relearn") },
  unverified: "未学习",
  get none() { return translateUi("暂无证据", "No evidence yet") },
  single: "单条证据",
  multi: "多条证据",
  cross_time: "跨时段证据",
  robust: "证据充分",
  conflicted: "证据冲突",
  interest_only: "仅兴趣记录",
  mastered: "已掌握",
};

/**
 * Legacy 0–5 star ladder. The canvas card no longer renders stars: mastery is
 * communicated by the learning status (未学习 / 学习中 / 已掌握 / 待复习), and
 * the numeric ladder lives in the detail surface (`masteryLevelLabel`).
 */
function knowledgeStateLabel(value: string | undefined, fallback: string) {
  const state = value ?? fallback;
  return knowledgeStateLabels[state] ?? state;
}

const KnowledgeNodeView = memo(function KnowledgeNodeView({
  data,
  selected,
  id,
}: NodeProps<KnowledgeNode>) {
  useUiLocale();
  const contextMenu = useContextMenu();
  if (data.initial)
    return (
      <div aria-label={`${data.label} 根节点`} className="knowledge-seed">
        <Handle
          className="!size-1 !border-0 !bg-transparent opacity-0"
          position={Position.Top}
          type="target"
        />
        <span />
        <Handle
          className="!size-1 !border-0 !bg-transparent opacity-0"
          position={Position.Bottom}
          type="source"
        />
      </div>
    );

  const tree = Boolean(data.tree);
  const isRoot = Boolean(data.root) || data.kind === "root" || data.depth === 0;
  const kind = data.kind ?? (isRoot ? "root" : "branch-right");
  const hasChildren = Boolean(data.hasChildren);
  const collapsed = Boolean(data.collapsed);
  const hiddenCount = data.hiddenCount ?? 0;

  // Tree edges leave/enter from the spine or card sides.
  const targetPosition =
    kind === "root" || kind === "main"
      ? Position.Bottom
      : kind === "branch-left"
        ? Position.Right
        : Position.Left;

  const typeProfile = resolveNodeTypeProfile(data.nodeType, { root: isRoot });
  const TypeIcon = typeProfile.icon;
  const learningStatus = resolveLearningStatus({
    stars: data.stars,
    retrievalState: data.state,
    attentionState: data.attention_state as string | undefined,
    blockedByPrerequisite: Boolean(data.blockedByPrerequisite),
  });
  const isCurrent = Boolean(data.current);
  const exploreCount = Number(data.exploreCount ?? 0);

  const handleCollapse = (event: ReactMouseEvent) => {
    event.stopPropagation();
    event.preventDefault();
    data.onToggleCollapse?.(id);
  };

  const handleStudy = (event: ReactMouseEvent) => {
    event.stopPropagation();
    event.preventDefault();
    data.onStudy?.(id);
  };

  const nodeActions = [
    ...(data.onInspect ? [{ id: "open", label: "查看节点", run: () => (data.onInspect as () => void)() }] : []),
    ...(data.onStudy ? [{ id: "study", label: NODE_PRIMARY_ACTIONS[typeProfile.id], run: () => data.onStudy?.(id) }] : []),
    ...(data.onOpenExplore ? [{ id: "explore", label: translateUi("深挖", "Explore deeper"), run: () => data.onOpenExplore?.(id) }] : []),
    ...(hasChildren && data.onToggleCollapse ? [{ id: "collapse", label: collapsed ? "展开子节点" : "折叠子节点", run: () => data.onToggleCollapse?.(id) }] : []),
  ];
  return (
    <div
      {...contextMenu.bind(nodeActions.length ? { kind: "node", id, title: data.label, actions: () => nodeActions } : undefined)}
      tabIndex={nodeActions.length && contextMenu.open ? 0 : undefined}
      className={cn(
        "knowledge-node",
        selected && "is-selected",
        data.achievementScore != null && "is-verified",
        isRoot && "is-root",
        data.rootEmphasis && "is-root-emphasis",
        Boolean(data.focused) && "is-focused",
        learningStatus.id === "mastered" && "is-mastered",
        learningStatus.id === "due" && "is-due",
        learningStatus.id === "learning" && "is-learning",
        learningStatus.id === "locked" && "is-locked",
        isCurrent && "is-current",
        data.highlight === "dim" && "is-dimmed",
        data.highlight === "neighbor" && "is-neighbor",
        Boolean(data.matched) && "is-match",
        tree && "is-tree-card",
        tree && kind === "main" && "is-tree-main",
        tree && kind === "branch-left" && "is-tree-branch-left",
        tree && kind === "branch-right" && "is-tree-branch-right",
        tree && isRoot && "is-tree-root",
        collapsed && hasChildren && "is-collapsed",
      )}
      data-kind={kind}
      data-depth={data.depth ?? 0}
      data-status={learningStatus.id}
      data-branch-side={data.treeBranchSide}
      data-collapsed-count={
        collapsed && hiddenCount > 0 ? `+${hiddenCount}` : undefined
      }
    >
      <Handle
        className="!size-1 !border-0 !bg-transparent opacity-0"
        position={targetPosition}
        type="target"
      />
      <Handle
        className="!size-1 !border-0 !bg-transparent opacity-0"
        id="cross-in"
        position={Position.Bottom}
        style={{ left: "50%", top: "50%", transform: "translate(-50%, -50%)" }}
        type="target"
      />
      {data.hasLearningPage ? (
        <span
          aria-label={translateUi("已生成交互页", "Interactive page ready")}
          className="knowledge-node__page-badge"
          role="img"
          title={translateUi("已生成交互页：教材、互动实验与闯关测评已就绪", "Interactive page ready: learning materials, experiments and assessments")}
        >
          <Sparkles aria-hidden="true" />
        </span>
      ) : null}
      {!isRoot || !tree ? (
        <div className="knowledge-node__meta">
          <span
            className={cn(
              "knowledge-node__type",
              `knowledge-node__type--${typeProfile.tone}`,
            )}
            title={typeProfile.hint}
          >
            <TypeIcon aria-hidden="true" className="knowledge-node__type-icon" />
            {typeProfile.label}
          </span>
          {tree ? (
            <span className="knowledge-node__level" title={translateUi("图谱层级", "Graph levels")}>
              {graphLevelLabel(data.depth)}
            </span>
          ) : null}
          {data.planMarker ? (
            <span
              className={cn(
                "knowledge-node__plan",
                `is-${data.planMarker.tone}`,
                data.planMarker.blocked && "is-blocked",
              )}
              title={`学习计划：${data.planMarker.label}`}
            >
              {data.planMarker.label}
            </span>
          ) : null}
        </div>
      ) : null}
      <strong>{tree && isRoot ? "根" : data.label}</strong>
      {data.achievementScore != null && <span className="knowledge-node__achievement" title={translateUi("正式测评通过；与自评掌握状态分别记录", "Assessment passed; recorded separately from self-reported mastery")}>{translateUi("✦ 已通关 ·", "✦ Passed · ")} {data.achievementScore} {translateUi("分", " points")}</span>}
      {tree && !isRoot && data.description ? (
        <p className="knowledge-node__summary">{data.description}</p>
      ) : null}
      {tree && !isRoot ? (
        <div className="knowledge-node__status-row">
          <span
            className={cn(
              "knowledge-node__status",
              `is-${learningStatus.tone}`,
            )}
            title={
              learningStatus.id === "locked"
                ? "前置知识尚未完成；仍可直接学习该节点"
                : learningStatus.label
            }
          >
            {learningStatus.id === "locked" ? (
              <Lock aria-hidden="true" className="knowledge-node__status-glyph" />
            ) : (
              <i aria-hidden="true" className="knowledge-node__status-dot" />
            )}
            <span>{learningStatus.label}</span>
          </span>
          {exploreCount > 0 ? (
            <span className="knowledge-node__explore">
              <NodeExploreChip
                count={exploreCount}
                onOpen={data.onOpenExplore ? () => data.onOpenExplore?.(id) : undefined}
              />
            </span>
          ) : null}
        </div>
      ) : null}
      {tree && !isRoot && data.onStudy ? (
        <button
          className="knowledge-node__cta nodrag"
          onClick={handleStudy}
          onPointerDown={(event) => event.stopPropagation()}
          tabIndex={-1}
          title={learningStatus.ctaLabel}
          type="button"
        >
          {learningStatus.ctaLabel}
        </button>
      ) : null}
      {isCurrent && tree && !isRoot ? (
        <span className="knowledge-node__current-badge">{translateUi("当前学习", "Current learning")}</span>
      ) : null}
      {!tree && !isRoot ? (
        <small>
          {data.focused ? "重点关注 · " : ""}
          {learningStatus.label} · {knowledgeStateLabel(data.evidence, "unverified")}
        </small>
      ) : null}
      {isRoot && !tree ? <span className="knowledge-node__root-dot" aria-hidden="true" /> : null}
      {tree && hasChildren ? (
        <button
          aria-label={
            collapsed
              ? `展开 ${data.label} 的 ${hiddenCount} 个子节点`
              : `折叠 ${data.label} 的子树`
          }
          className="knowledge-node__collapse"
          onClick={handleCollapse}
          onPointerDown={(event) => event.stopPropagation()}
          title={
            collapsed
              ? `展开隐藏的 ${hiddenCount} 个子节点`
              : "折叠子树，减少画布干扰"
          }
          type="button"
        >
          {collapsed ? <Plus className="size-3" /> : <Minus className="size-3" />}
        </button>
      ) : null}
      <Handle
        className="!size-1 !border-0 !bg-transparent opacity-0"
        position={Position.Top}
        style={{ left: "50%", top: "50%", transform: "translate(-50%, -50%)" }}
        type="source"
      />
      {tree ? (
        <>
          <Handle
            className="!size-1 !border-0 !bg-transparent opacity-0"
            id="spine-out"
            position={Position.Top}
            type="source"
          />
          <Handle
            className="!size-1 !border-0 !bg-transparent opacity-0"
            id="branch-left-out"
            position={Position.Left}
            type="source"
          />
          <Handle
            className="!size-1 !border-0 !bg-transparent opacity-0"
            id="branch-right-out"
            position={Position.Right}
            type="source"
          />
        </>
      ) : null}
    </div>
  );
});

function KnowledgeTreeEdge({
  id,
  sourceX,
  sourceY,
  targetX,
  targetY,
  style,
  markerEnd,
  data,
  selected,
}: EdgeProps) {
  const spine = Boolean(
    data &&
      typeof data === "object" &&
      (data as Record<string, unknown>).spine,
  );
  const active = Boolean(
    data &&
      typeof data === "object" &&
      (data as Record<string, unknown>).active,
  );
  // Edge path: vertical spine = line; horizontal branch = cubic @ 0.46.
  const dx = targetX - sourceX;
  const path =
    spine || Math.abs(dx) < 16
      ? (() => {
          const x = spine ? (sourceX + targetX) / 2 : targetX;
          return `M ${x} ${sourceY} L ${x} ${targetY}`;
        })()
      : (() => {
          const midX = sourceX + dx * 0.46;
          return `M ${sourceX} ${sourceY} C ${midX} ${sourceY}, ${midX} ${targetY}, ${targetX} ${targetY}`;
        })();
  return (
    <BaseEdge
      id={id}
      markerEnd={markerEnd}
      path={path}
      style={style}
      className={cn(
        "knowledge-tree-edge",
        spine && "is-spine",
        active && "is-active",
        !active && "is-dim",
        selected && "is-selected",
      )}
    />
  );
}

function KnowledgePlanEdge({
  id,
  sourceX,
  sourceY,
  targetX,
  targetY,
  markerEnd,
  selected,
}: EdgeProps) {
  // Plan order is a projection, not a fact: the same soft curve as a branch,
  // but dashed and dim so it can never be mistaken for a knowledge edge.
  const midX = sourceX + (targetX - sourceX) * 0.5;
  const path = `M ${sourceX} ${sourceY} C ${midX} ${sourceY}, ${midX} ${targetY}, ${targetX} ${targetY}`;
  return (
    <BaseEdge
      id={id}
      markerEnd={markerEnd}
      path={path}
      className={cn("knowledge-plan-edge", selected && "is-selected")}
    />
  );
}

function KnowledgeCrossEdge({
  id,
  sourceX,
  sourceY,
  targetX,
  targetY,
  markerEnd,
  data,
  selected,
}: EdgeProps) {
  const active = Boolean(
    data && typeof data === "object" && (data as Record<string, unknown>).active,
  );
  const dx = targetX - sourceX;
  const dy = targetY - sourceY;
  const dist = Math.hypot(dx, dy);
  const bow = Math.min(48, Math.max(16, dist * 0.14));
  const nx = dist > 1 ? -dy / dist : 0;
  const ny = dist > 1 ? dx / dist : 0;
  const cx = (sourceX + targetX) / 2 + nx * bow;
  const cy = (sourceY + targetY) / 2 + ny * bow;
  const path = `M ${sourceX} ${sourceY} Q ${cx} ${cy} ${targetX} ${targetY}`;
  return (
    <BaseEdge
      id={id}
      markerEnd={markerEnd}
      path={path}
      className={cn(
        "knowledge-cross-edge",
        active && "is-active",
        selected && "is-selected",
      )}
    />
  );
}

const nodeTypes = { knowledge: KnowledgeNodeView };
const edgeTypes = {
  knowledgeTree: KnowledgeTreeEdge,
  planSequence: KnowledgePlanEdge,
  crossRelation: KnowledgeCrossEdge,
};
const emptyNodes: KnowledgeNode[] = [];
const emptyEdges: Edge[] = [];
const narrowDraftPadding = { top: '44px', bottom: '8px', x: '12px' } as const;

// Share placement with camera framing without adding temporary nodes to the
// formal hierarchy, export data or learning-state calculations.
function draftBoxes(nodes: KnowledgeNode[], overlay: DraftOverlay) {
  const boxes = new Map(nodes.map(n => [n.id, { ...n.position,
    w: n.measured?.width ?? Number(n.style?.width ?? TREE_CARD_W), h: n.measured?.height ?? Number(n.style?.height ?? TREE_NODE_H) }]))
  const sides = new Map(nodes.map(n => [n.id, n.data.treeBranchSide]))
  const parents = new Map(overlay.edges.filter(e => e.relation === 'contains').map(e => [e.target, e.source]))
  const remaining = new Set(overlay.nodes.filter(n => n.added))
  for (let depth = 0; remaining.size && depth < 13; depth++) {
    for (const node of remaining) {
      const parentId = parents.get(node.id) ?? ''
      const parent = boxes.get(parentId)
      if (!parent) continue
      const left = sides.get(parentId) === 'left'
      sides.set(node.id, left ? 'left' : 'right')
      const box = { x: left ? parent.x - TREE_CARD_W - 56 : parent.x + parent.w + 56, y: parent.y, w: TREE_CARD_W, h: TREE_NODE_H }
      for (const other of Array.from(boxes.values()).sort((a, b) => a.y - b.y)) {
        if (box.x < other.x + other.w + 20 && box.x + box.w + 20 > other.x && box.y < other.y + other.h + 28 && box.y + box.h + 28 > other.y) {
          box.y = other.y + other.h + 28
        }
      }
      boxes.set(node.id, box)
      remaining.delete(node)
    }
  }
  return boxes
}

function DraftLayer({ nodes, replacements, overlay, comparison, selected, select, zoom }: {
  replacements: Set<string>; comparison: GraphComparison
  nodes: KnowledgeNode[]; overlay: DraftOverlay; selected?: string; select: (key: string) => void; zoom: number
}) {
  const boxes = useMemo(()=>draftBoxes(nodes, overlay),[nodes,overlay])
  const occupied = Array.from(boxes.values())
  const references = new Map<string, string[]>()
  for (const item of overlay.materials ?? []) {
    const keys = references.get(item.node) ?? []
    keys.push(item.key)
    references.set(item.node, keys)
  }
  const comparing = comparison === 'diff'
  const labelScale = Math.min(4.5, Math.max(1, .85 / zoom))
  const overview = zoom < .6
  const lineScale = Math.min(4, 1 / zoom)
  const labels: Array<{x:number; y:number}> = []
  return <ViewportPortal>
    <svg width="1" height="1" className="pointer-events-none absolute left-0 top-0 overflow-visible" style={{ zIndex: 2, overflow: 'visible' }}>
      {overlay.edges.map(e => {
        const a = boxes.get(e.source), b = boxes.get(e.target)
        if (!a || !b) return null
        const previous = e.replace_edge_id && replacements.has(e.replace_edge_id) ? e.previous_relation : null
        if (!previous && comparison === 'original') return null
        const vertical = Math.abs(a.x - b.x) < Math.max(a.w, b.w) + 30
        const side = a.x < b.x ? 1 : -1
        const x = a.x + (vertical || side === 1 ? a.w : 0), y = a.y + a.h / 2
        const tx = b.x + (vertical || side === -1 ? b.w : 0), ty = b.y + b.h / 2
        const active = selected === e.key
        if (e.relation === 'contains') {
          const mid = (x+tx)/2
          const path = `M${x},${y} H${mid} V${ty} H${tx}`
          return <g key={e.key} className={comparing ? 'text-emerald-600 dark:text-emerald-400' : 'text-muted-foreground'}
            data-graph-diff={comparing ? 'add' : 'kept'} onClick={()=>select(e.key)}>
            <path d={path} stroke="transparent" strokeWidth={12*lineScale} fill="none" pointerEvents="stroke" className="cursor-pointer" />
            <path d={path} stroke="currentColor" strokeWidth={(active ? 3 : 1.8)*lineScale}
              strokeDasharray={comparing ? `${5*lineScale} ${4*lineScale}` : undefined} fill="none" pointerEvents="stroke" className="cursor-pointer" />
            {comparing && <g transform={`translate(${mid},${ty}) scale(${Math.min(1.55,labelScale)})`} role="button" tabIndex={0}
              aria-label="审阅新增包含" aria-pressed={active} pointerEvents="all" className="cursor-pointer" onKeyDown={event=>{if(event.key==='Enter'||event.key===' '){event.preventDefault();select(e.key)}}}>
              <circle r={11} className="fill-background" stroke="currentColor" strokeWidth={active ? 2.5 : 1}/><Plus x={-8} y={-8} width={16} height={16}/>
            </g>}
          </g>
        }
        let cx = vertical ? Math.max(x, tx) + 64 : (x + tx) / 2
        let cy = vertical ? (y + ty) / 2 : Math.min(a.y, b.y) - 48
        const collides = () => occupied.some(box => cx > box.x - 50 && cx < box.x + box.w + 50 && cy > box.y - 24 && cy < box.y + box.h + 24)
          || labels.some(l => Math.abs(cx - l.x) < 94 && Math.abs(cy - l.y) < 38)
        for (let i=0; i<16 && collides(); i++) {
          if (vertical) cx += 48
          else cy -= 40
        }
        labels.push({ x: cx, y: cy })
        const angle = vertical || side === -1 ? 180 : 0
        const draw = (removed: boolean) => {
          const relation = removed && previous ? previous : e.relation
          const delta = comparing && previous ? (removed ? -1 : 1) * labelScale : 0
          const bend = cx + delta*7
          const inset = side * (20 + delta*4)
          const path = vertical ? `M${x},${y} C${bend},${y} ${bend},${y} ${bend},${cy} S${bend},${ty} ${tx},${ty}`
            : `M${x},${y} h${inset} V${cy} H${tx-inset} V${ty} H${tx}`
          const kind = !comparing ? 'kept' : removed ? 'delete' : 'add'
          const name = `${comparing ? removed ? '删除' : '新增' : ''}${relationNames[relation]}`
          const Icon = removed ? Minus : Plus
          return <g data-graph-diff={kind} transform={`translate(0,${delta*6})`}
            className={`cursor-pointer ${!comparing ? 'text-foreground' : removed ? 'text-rose-600 dark:text-rose-400' : 'text-emerald-600 dark:text-emerald-400'}`}
            onClick={event => { event.stopPropagation(); select(e.key) }}>
          <path d={path} fill="none" stroke="transparent" strokeWidth={12*lineScale} pointerEvents="stroke" />
          <path d={path} fill="none" stroke="currentColor" strokeLinejoin="round" strokeDasharray={comparing && !removed ? `${6*lineScale} ${4*lineScale}` : undefined} strokeWidth={lineScale * (active ? 3 : 2)} />
          <path transform={`translate(${tx},${ty}) rotate(${angle}) scale(${Math.min(3, .85 / zoom)})`} d="M-10 -5 L0 0 L-10 5" fill="none" stroke="currentColor" strokeWidth={2.5} />
          <g transform={`translate(${vertical ? bend : cx+delta*48},${cy+(vertical ? delta*12 : 0)}) scale(${labelScale})`} pointerEvents="all" role="button" tabIndex={0}
            aria-label={`审阅${name}`} aria-pressed={active} onKeyDown={event => { if (event.key === 'Enter' || event.key === ' ') {event.preventDefault();select(e.key)} }}>
            <title>{name}</title>
            <rect x={-44} y={-14} width={88} height={28} rx={5} className="fill-background" stroke="currentColor" strokeWidth={active ? 2.5 : 1} />
            {comparing && <Icon x={-39} y={-8} width={16} height={16} />}
            <text x={comparing ? 7 : 0} y={5} textAnchor="middle" fontSize={14} fontWeight={600} fill="currentColor" textDecoration={removed && comparing ? 'line-through' : undefined}>{relationNames[relation]}</text>
          </g>
        </g>
        }
        return <g key={e.key}>{previous && comparison !== 'preview' && draw(true)}{comparison !== 'original' && draw(false)}</g>
      })}
    </svg>
    {comparison !== 'original' && overlay.nodes.map(n => {
      const box = boxes.get(n.id)
      const before = nodes.find(node => node.id === n.id)?.data.label
      return box && <button key={n.key} data-graph-diff={comparing ? n.added ? 'add' : 'edit' : 'kept'}
        aria-pressed={selected === n.key}
        className={`nodrag nopan pointer-events-auto absolute z-[3] overflow-hidden rounded-lg border-2 bg-background p-3 text-left text-sm aria-pressed:ring-4 aria-pressed:ring-current/30 ${!comparing ? 'border-border' : n.added ? 'border-dashed border-emerald-600 text-emerald-700 dark:text-emerald-400' : 'border-sky-600 text-sky-700 dark:text-sky-400'}`}
        style={{ left: box.x, top: box.y, width: box.w, height: box.h }}
        title={n.label} aria-label={`审阅${n.added ? '新增' : '修改'}节点 ${n.label}`} onClick={() => select(n.key)}>
        {!overview && comparing && !n.added && before !== n.label && <del className="block truncate text-xs text-muted-foreground">{before}</del>}
        <strong className="flex items-center gap-1" style={overview ? { fontSize: Math.min(32, 11 / zoom), lineHeight: 1.2 } : undefined}>
          {comparing && (n.added ? <Plus size="1em" className="shrink-0" /> : <Pencil size="1em" className="shrink-0" />)}
          <span className={overview ? 'line-clamp-2 break-all' : 'truncate'}>{n.label}</span>
        </strong>
        {!overview && <span className="mt-1 line-clamp-3 text-xs text-muted-foreground">{n.description}</span>}
      </button>
    })}
    {comparison !== 'original' && Array.from(references, ([id, keys]) => {
      const box = boxes.get(id)
      return box && <button key={id} aria-pressed={!!selected && keys.includes(selected)} className="nodrag nopan pointer-events-auto absolute z-[1100] flex items-center gap-1 rounded-md border bg-background px-1.5 py-1 text-xs font-medium text-emerald-700 aria-pressed:ring-4 aria-pressed:ring-current/30 dark:text-emerald-400"
        style={{ left: box.x + box.w, top: box.y, transform: `translate(-100%, -60%) scale(${Math.min(2.2,labelScale)})`, transformOrigin:'right' }}
        aria-label={`审阅新增引用 ${keys.length} 处`} onClick={() => select(keys[0])}><Paperclip size={13} />+{keys.length}</button>
    })}
  </ViewportPortal>
}

export function KnowledgeGraph({
  nodes = emptyNodes,
  edges = emptyEdges,
  className,
  compact = false,
  grow = false,
  interactive = true,
  layout = "spatial",
  maxDepth,
  rootEmphasis = false,
  minimumZoom = layout === "tree" || compact ? 0.3 : 0.5,
  narrowDraftView = false,
  maximumZoom = 1.8,
  showZoomControls = false,
  toolbarMode = "full",
  onSelect,
  onSelectionChange,
  onStudy,
  onOpenExplore,
  studyOnSelect = false,
  selectedId,
  selectedIds,
  multiple = false,
  title = "学习图谱",
  currentId,
  matchIds,
  highlightNeighborhood = true,
  planEdges = emptyEdges,
  draftOverlay, comparison = 'diff', selectedChange, onSelectChange,
  showHeading = true,
  allowLayoutSwitch = true,
  legend,
  initialFit = "view",
  initialFocusId,
  cameraActive = true,
  onCanvasApi,
  nodePositions,
  collapsedIds: collapsedIdsProp,
  onCollapsedIdsChange,
}: KnowledgeGraphProps) {
  useUiLocale();
  const relationFeedback = useGraphRelationFeedback(nodes, edges);
  const [view, setView] = useState<KnowledgeGraphLayout>(layout);
  const [showAllCrossRelations, setShowAllCrossRelations] = useState(false);
  const [visibleCount, setVisibleCount] = useState(grow ? 1 : nodes.length);
  const [internalSelectedIds, setInternalSelectedIds] = useState<string[]>(
    selectedIds ?? (selectedId ? [selectedId] : []),
  );
  const [flowInstance, setFlowInstance] =
    useState<ReactFlowInstance<KnowledgeNode>>();
  const [zoom, setZoom] = useState(1);
  const [revealedDepth, setRevealedDepth] = useState<number>();
  const [pendingFocus, setPendingFocus] = useState<{id: string; neighbors?: boolean} | null>(null);
  useEffect(() => setRevealedDepth(undefined), [maxDepth]);
  const [exportOpen, setExportOpen] = useState(false);
  const [exporting, setExporting] = useState<false | "svg" | "png">(false);
  /** Narrow canvas: toolbar buttons collapse into a single "more" menu. */
  const [toolbarNarrow, setToolbarNarrow] = useState(false);
  /** Controlled state avoids the mobile pointer gesture losing Radix's toggle. */
  const [toolbarMenuOpen, setToolbarMenuOpen] = useState(false);
  const [positionOverrides, setPositionOverrides] = useState<
    Record<string, { x: number; y: number }>
  >({});
  const [internalCollapsed, setInternalCollapsed] = useState<Set<string>>(
    () => new Set(collapsedIdsProp ?? []),
  );
  const canvasRef = useRef<HTMLDivElement>(null);
  const lastFocusedId = useRef<string | null>(null);
  const suppressAutoFit = useRef(false);
  /** True once the learner pans/zooms themselves: stop re-framing on resize. */
  const userInteracted = useRef(false);
  const draftRef = useRef(draftOverlay)
  draftRef.current = draftOverlay
  const hasDraft = !!draftOverlay
  const fitDraft = useCallback((duration:number) => {
    const canvas = canvasRef.current
    if (!flowInstance || !canvas || !draftRef.current) return false
    const boxes = Array.from(draftBoxes(flowInstance.getNodes(), draftRef.current).values())
    if (!boxes.length || !canvas.clientWidth || !canvas.clientHeight) return false
    const left = Math.min(...boxes.map(b=>b.x))
    const top = Math.min(...boxes.map(b=>b.y)) - 52
    const width = Math.max(...boxes.map(b=>b.x+b.w)) - left
    const height = Math.max(...boxes.map(b=>b.y+b.h)) - top
    const padTop = narrowDraftView ? 80 : 50
    const z = clampGraphZoom(Math.min((canvas.clientWidth - 36) / width, (canvas.clientHeight - padTop - 24) / height, 1), minimumZoom, maximumZoom)
    void flowInstance.setCenter(left + width/2, top + height/2 - (padTop-24)/(2*z), {zoom:z,duration})
    return true
  }, [flowInstance, minimumZoom, maximumZoom, narrowDraftView])

  // Collapse the header toolbar into a "more" menu when the canvas itself is
  // narrow (the canvas is often narrower than the viewport, e.g. inside a
  // split workbench column), so buttons never overflow or wrap awkwardly.
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(([entry]) => {
      if (!entry) return;
      setToolbarNarrow(entry.contentRect.width < 560);
    });
    observer.observe(canvas);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (!toolbarNarrow) setToolbarMenuOpen(false);
  }, [toolbarNarrow]);
  const focusId =
    internalSelectedIds[0] ?? selectedId ?? selectedIds?.[0] ?? undefined;
  const cameraFocusId = initialFocusId ?? focusId;

  useEffect(() => {
    if (!cameraActive) {
      lastFocusedId.current = null;
      userInteracted.current = false;
      suppressAutoFit.current = false;
    }
  }, [cameraActive]);

  useEffect(() => {
    setInternalSelectedIds(selectedIds ?? (selectedId ? [selectedId] : []));
  }, [selectedId, selectedIds]);

  useEffect(() => {
    if (collapsedIdsProp) {
      setInternalCollapsed(new Set(collapsedIdsProp));
    }
  }, [collapsedIdsProp]);

  useEffect(() => {
    setView(layout);
    setPositionOverrides({});
  }, [layout]);

  useEffect(() => {
    if (!grow) {
      setVisibleCount(nodes.length);
      return;
    }
    setVisibleCount(1);
    const timer = window.setInterval(
      () =>
        setVisibleCount((count) =>
          count >= nodes.length ? count : count + 1,
        ),
      520,
    );
    return () => window.clearInterval(timer);
  }, [grow, nodes.length]);

  useEffect(() => {
    if (!grow || !flowInstance || userInteracted.current) return;
    const timer = window.setTimeout(() => {
      if (userInteracted.current) return;
      void flowInstance.fitView({
        padding: compact ? 0.26 : 0.18,
        duration: motionDuration(240),
      });
    }, 40);
    return () => window.clearTimeout(timer);
  }, [compact, flowInstance, grow, visibleCount]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!cameraActive || !canvas || !flowInstance || typeof ResizeObserver === "undefined")
      return;

    let frame = 0;
    let timer = 0;
    let previousSize = {
      width: canvas.clientWidth,
      height: canvas.clientHeight,
    };
    const resizeCanvas = () => {
      // Opening the inspector changes the canvas width. After the learner has
      // clicked or navigated the map, preserve the existing viewport instead
      // of treating that layout change as a request to recenter and rescale
      // the selected node.
      if (suppressAutoFit.current || userInteracted.current) return;
      window.cancelAnimationFrame(frame);
      frame = window.requestAnimationFrame(() => {
        // A pan/zoom can arrive after the resize debounce queued this frame.
        // Recheck here so stale automatic framing never wins that race.
        if (suppressAutoFit.current || userInteracted.current) return;
        const focusedNode = cameraFocusId ? flowInstance.getNode(cameraFocusId) : undefined;
        if (focusedNode && initialFit === "focus") {
          // Focus mode keeps the reading zoom; overview mode below refits
          // every branch instead of replacing the overview with a selection.
          const targetZoom = clampGraphZoom(
            flowInstance.getZoom(),
            minimumZoom,
            maximumZoom,
          );
          const nodeWidth =
            focusedNode.measured?.width ?? focusedNode.width ?? 0;
          const nodeHeight =
            focusedNode.measured?.height ?? focusedNode.height ?? 0;
          suppressAutoFit.current = true;
          void flowInstance.setCenter(
            focusedNode.position.x + nodeWidth / 2,
            focusedNode.position.y + nodeHeight / 2,
            { zoom: targetZoom, duration: motionDuration(220) },
          );
          window.setTimeout(() => {
            suppressAutoFit.current = false;
          }, 250);
          return;
        }
        if (fitDraft(motionDuration(220))) return
        void flowInstance.fitView({
          padding: narrowDraftView ? narrowDraftPadding : compact ? 0.16 : view === "tree" ? 0.22 : 0.12,
          duration: motionDuration(220),
        });
      });
    };
    const observer = new ResizeObserver(([entry]) => {
      if (!entry) return;
      const { width, height } = entry.contentRect;
      const resized =
        Math.abs(width - previousSize.width) > 1 ||
        Math.abs(height - previousSize.height) > 1;
      previousSize = { width, height };
      if (!resized) return;
      window.clearTimeout(timer);
      if (width > 0 && height > 0) timer = window.setTimeout(resizeCanvas, 120);
    });
    observer.observe(canvas);
    return () => {
      observer.disconnect();
      window.cancelAnimationFrame(frame);
      window.clearTimeout(timer);
    };
  }, [
    cameraActive,
    cameraFocusId,
    fitDraft,
    compact,
    flowInstance,
    initialFit,
    maximumZoom,
    minimumZoom,
    narrowDraftView,
    view,
  ]);

  const collapsedIds = internalCollapsed;

  // Depth LOD: low / mid / high.
  const zoomLevel: "low" | "mid" | "high" =
    zoom < 0.4 ? "low" : zoom < 0.8 ? "mid" : "high";

  /**
   * Neighbourhood pass: selecting a node highlights the node, its ancestors and
   * its direct (first-degree) relations; everything else keeps its place but
   * recedes. Selecting the goal root is the "whole graph" state, so nothing is
   * dimmed there — the canvas then reads as the full map.
   */
  const structureSkeleton = useMemo(() => {
    const hierarchy = buildKnowledgeTreeHierarchy(nodes, edges);
    const depths = getKnowledgeGraphTreeDepths(nodes, edges);
    return { ...buildKnowledgeTreeLayout([], []),
      depths: Object.fromEntries(depths),
      maxDepth: depths.size ? Math.max(...depths.values()) : 0,
      parentByChild: hierarchy.parentByChild,
      childrenByParent: hierarchy.children,
    };
  }, [edges, nodes]);

  const focusIsRoot = useMemo(() => {
    if (!focusId) return false;
    const item = structureSkeleton.items.find((entry) => entry.id === focusId);
    if (item) return item.kind === "root";
    return structureSkeleton.depths[focusId] === 0 || Boolean(nodes.find((node) => node.id === focusId)?.data.root);
  }, [focusId, nodes, structureSkeleton]);

  const neighborhoodHighlight = highlightNeighborhood && Boolean(focusId) && !focusIsRoot;

  const highlightIds = useMemo(() => {
    const set = new Set<string>();
    if (!neighborhoodHighlight || !focusId) return set;
    set.add(focusId);
    // Ancestors (where the learner came from).
    let cursor = structureSkeleton.parentByChild.get(focusId);
    while (cursor) {
      set.add(cursor);
      cursor = structureSkeleton.parentByChild.get(cursor);
    }
    // Direct successors (where to go next).
    for (const childId of structureSkeleton.childrenByParent.get(focusId) ?? []) {
      set.add(childId);
    }
    // Cross relations (prerequisite / related) stay visible too.
    for (const edge of edges) {
      if (edge.source === focusId) set.add(edge.target);
      else if (edge.target === focusId) set.add(edge.source);
    }
    return set;
  }, [edges, focusId, neighborhoodHighlight, structureSkeleton]);

  const highlightStateOf = useCallback(
    (nodeId: string): "none" | "focus" | "neighbor" | "dim" => {
      if (!neighborhoodHighlight) return "none";
      if (nodeId === focusId) return "focus";
      return highlightIds.has(nodeId) ? "neighbor" : "dim";
    },
    [focusId, highlightIds, neighborhoodHighlight],
  );

  const structuredTree = useMemo(() => {
    if (view !== "tree") {
      return structureSkeleton;
    }
    return buildKnowledgeTreeLayout(nodes, edges, {
      collapsedIds,
      activePathIds: highlightIds,
    });
  }, [collapsedIds, edges, highlightIds, nodes, view, structureSkeleton]);

  const freeLayoutPositions = useMemo(() => {
    if (view === "spatial") return buildSpatialLayout(nodes, edges);
    if (view === "flat") return buildFlatLayout(nodes, edges);
    return {} as Record<string, { x: number; y: number }>;
  }, [edges, nodes, view]);

  const treePositionsRef = useRef(structuredTree.positions);
  useEffect(() => { treePositionsRef.current = structuredTree.positions; }, [structuredTree.positions]);
  const toggleCollapse = useCallback(
    (nodeId: string) => {
      setInternalCollapsed((current) => {
        const next = new Set(current);
        if (next.has(nodeId)) next.delete(nodeId);
        else next.add(nodeId);
        onCollapsedIdsChange?.([...next]);
        return next;
      });
      // After collapse/expand, re-center on the toggled card.
      suppressAutoFit.current = true;
      window.setTimeout(() => {
        if (!flowInstance) return;
        const pos = treePositionsRef.current[nodeId];
        if (!pos) return;
        // Tree layout positions are node centers, not top-left coordinates.
        void flowInstance.setCenter(pos.x, pos.y, {
          zoom: flowInstance.getZoom(),
          duration: motionDuration(320),
        });
        window.setTimeout(() => {
          suppressAutoFit.current = false;
        }, 480);
      }, 40);
    },
    [flowInstance, onCollapsedIdsChange],
  );

  const visibleSourceNodes = useMemo(() => {
    const base = nodes.slice(0, visibleCount);
    if (view !== "tree") return base;
    return base.filter((node) => {
      const depth = structureSkeleton.depths[node.id] ?? 0;
      if (maxDepth !== undefined && depth > Math.max(maxDepth, revealedDepth ?? maxDepth)) return false;
      // Hide descendants of collapsed ancestors.
      let cursor = structuredTree.parentByChild.get(node.id);
      while (cursor) {
        if (collapsedIds.has(cursor)) return false;
        cursor = structuredTree.parentByChild.get(cursor);
      }
      return true;
    });
  }, [
    collapsedIds,
    maxDepth,
    revealedDepth,
    nodes,
    structureSkeleton.depths,
    structuredTree.parentByChild,
    view,
    visibleCount,
  ]);

  const visibleIds = useMemo(
    () => new Set(visibleSourceNodes.map((node) => node.id)),
    [visibleSourceNodes],
  );

  const layoutItemById = useMemo(() => {
    const map = new Map(
      structuredTree.items.map((item) => [item.id, item] as const),
    );
    return map;
  }, [structuredTree.items]);

  type LaidOutCacheEntry = {
    source: KnowledgeNode;
    openExplore: KnowledgeGraphProps["onOpenExplore"];
    study: KnowledgeGraphProps["onStudy"];
    built: KnowledgeNode;
  };

  /** Compare derived fields; data.onOpenExplore is guarded by the source/openExplore refs. */
  function sameLaidOutNode(prev: KnowledgeNode, next: KnowledgeNode): boolean {
    if (prev.style !== next.style) {
      if (
        !prev.style ||
        !next.style ||
        prev.style.width !== next.style.width ||
        prev.style.height !== next.style.height
      ) {
        return false;
      }
    }
    return (
      prev.selected === next.selected &&
      prev.draggable === next.draggable &&
      prev.selectable === next.selectable &&
      prev.className === next.className &&
      prev.position.x === next.position.x &&
      prev.position.y === next.position.y &&
      prev.data.depth === next.data.depth &&
      prev.data.kind === next.data.kind &&
      prev.data.treeBranchSide === next.data.treeBranchSide &&
      prev.data.step === next.data.step &&
      prev.data.stepTotal === next.data.stepTotal &&
      prev.data.initial === next.data.initial &&
      prev.data.rootEmphasis === next.data.rootEmphasis &&
      prev.data.tree === next.data.tree &&
      prev.data.collapsed === next.data.collapsed &&
      prev.data.hasChildren === next.data.hasChildren &&
      prev.data.hiddenCount === next.data.hiddenCount &&
      prev.data.current === next.data.current &&
      prev.data.matched === next.data.matched &&
      prev.data.highlight === next.data.highlight &&
      prev.data.blockedByPrerequisite === next.data.blockedByPrerequisite &&
      prev.data.onToggleCollapse === next.data.onToggleCollapse
    );
  }

  const laidOutNodesRef = useRef<Map<string, LaidOutCacheEntry>>(new Map());

  const laidOutResult = useMemo(() => {
    const previous = laidOutNodesRef.current;
    const next = new Map<string, LaidOutCacheEntry>();
    const built = visibleSourceNodes.map((node) => {
        const item = layoutItemById.get(node.id);
        const depth = structuredTree.depths[node.id] ?? item?.depth ?? 0;
        const kind = item?.kind;
        const hasChildren =
          (structuredTree.childrenByParent.get(node.id) ?? []).length > 0;
        const collapsed = collapsedIds.has(node.id);
        const hiddenCount = collapsed
          ? countTreeDescendants(node.id, structuredTree.childrenByParent)
          : 0;
        const treePosition = structuredTree.positions[node.id];
        // React Flow positions nodes by top-left; layout uses card centers.
        const width =
          item?.width ??
          (kind === "root"
            ? TREE_ROOT_SIZE
            : kind === "main"
              ? TREE_MAIN_W
              : TREE_CARD_W);
        const height = item?.height ?? (kind === "root" ? TREE_ROOT_SIZE : TREE_NODE_H);
        const centered =
          view === "tree" && treePosition
            ? {
                x: treePosition.x - width / 2,
                y: treePosition.y - height / 2,
              }
            : undefined;
        const candidate: KnowledgeNode = {
          ...node,
          data: {
            ...node.data,
            depth,
            kind,
            treeBranchSide: item?.branchSide,
            step: item?.step,
            stepTotal: item?.stepTotal,
            initial: grow && visibleCount === 1,
            rootEmphasis: rootEmphasis && Boolean(node.data.root),
            tree: view === "tree",
            collapsed,
            hasChildren,
            hiddenCount,
            current: currentId ? node.id === currentId : false,
            matched: matchIds ? matchIds.includes(node.id) : false,
            highlight: highlightStateOf(node.id),
            onToggleCollapse: toggleCollapse,
            onInspect: onSelect ? () => onSelect({ ...node.data, id: node.id }) : undefined,
            onOpenExplore: onOpenExplore || node.data.onOpenExplore ? (nodeId: string) => {
              const selected = { ...node.data, id: nodeId };
              if (onOpenExplore) onOpenExplore(selected);
              else node.data.onOpenExplore?.(nodeId);
            } : undefined,
            onStudy: onStudy || node.data.onStudy ? (nodeId: string) => {
              const selected = { ...node.data, id: nodeId };
              if (onStudy) onStudy(selected);
              else node.data.onStudy?.(nodeId);
            } : undefined,
          },
          className: cn("graph-node-enter", relationFeedback.targets.has(node.id) && "graph-relation-target"),
          selected: internalSelectedIds.includes(node.id),
          position:
            nodePositions?.[node.id] ??
            positionOverrides[node.id] ??
            centered ??
            freeLayoutPositions[node.id] ??
            node.position,
          // Tree cards stay locked to the algorithm; free layouts stay draggable.
          draggable: interactive && view !== "tree",
          selectable: interactive,
          style:
            view === "tree"
              ? {
                  width,
                  height: kind === "root" ? TREE_ROOT_SIZE : undefined,
                }
              : undefined,
        };
        // F1-3: keep the reference of unchanged nodes stable so React Flow's
        // memoized node wrapper skips re-render for unaffected nodes on
        // collapse/expand; only nodes whose derived fields actually changed
        // (or whose source/openExplore identity changed) get a new object.
        const prior = previous.get(node.id);
        if (
          prior &&
          prior.source === node &&
          prior.openExplore === onOpenExplore &&
          prior.study === onStudy &&
          sameLaidOutNode(prior.built, candidate)
        ) {
          next.set(node.id, prior);
          return prior.built;
        }
        next.set(node.id, {
          source: node,
          openExplore: onOpenExplore,
          study: onStudy,
          built: candidate,
        });
        return candidate;
      });
      return {nodes: built, cache: next};
    },
    [
      collapsedIds,
      currentId,
      freeLayoutPositions,
      grow,
      highlightStateOf,
      interactive,
      internalSelectedIds,
      layoutItemById,
      matchIds,
      positionOverrides,
      nodePositions,
      relationFeedback.targets,
      rootEmphasis,
      structuredTree.childrenByParent,
      structuredTree.depths,
      structuredTree.positions,
      toggleCollapse,
      onSelect,
      onOpenExplore,
      onStudy,
      view,
      visibleCount,
      visibleSourceNodes,
    ],
  );

  const laidOutNodes = laidOutResult.nodes;
  useEffect(() => { laidOutNodesRef.current = laidOutResult.cache; }, [laidOutResult]);

  const [renderedNodes, setRenderedNodes] =
    useState<KnowledgeNode[]>(laidOutNodes);
  useEffect(() => setRenderedNodes(laidOutNodes), [laidOutNodes]);

  const handleNodesChange = useCallback(
    (changes: NodeChange<KnowledgeNode>[]) =>
      setRenderedNodes((current) => applyNodeChanges(changes, current)),
    [],
  );

  const visibleEdges = useMemo(() => {
    const markRelation = <T extends Edge>(edge: T): T => ({
      ...edge,
      className: cn(edge.className, (
        relationFeedback.relations.has(graphRelationKey(edge)) ||
        (edge.type === 'knowledgeTree' && Boolean(edge.data?.spine) && relationFeedback.targets.has(edge.target))
      ) && "graph-relation-arrive"),
    });
    // Plan sequence edges are appended in every layout: they carry the optional
    // "执行顺序" overlay and must never replace the knowledge hierarchy.
    const planOverlay = planEdges
      .filter(
        (edge) => visibleIds.has(edge.source) && visibleIds.has(edge.target),
      )
      .map((edge) => ({
        ...edge,
        type: "planSequence" as const,
        animated: false,
      }));
    if (view !== "tree") {
      return [
        ...edges.filter(
          (edge) => visibleIds.has(edge.source) && visibleIds.has(edge.target),
        ).map(markRelation),
        ...planOverlay,
      ];
    }
    // Prefer layout-derived tree edges (spine + branch) so geometry matches.
    const treeEdges = structuredTree.edges
      .filter(
        (edge) => visibleIds.has(edge.source) && visibleIds.has(edge.target),
      )
      .map((edge) => ({
        id: edge.id,
        source: edge.source,
        target: edge.target,
        sourceHandle: edge.spine
          ? "spine-out"
          : edge.side === "left"
            ? "branch-left-out"
            : "branch-right-out",
        type: "knowledgeTree" as const,
        data: {
          spine: edge.spine,
          active: edge.active,
          dim: !edge.active && neighborhoodHighlight,
          relation: "contains",
        },
        className: cn(
          "knowledge-tree-edge",
          edge.spine && "is-spine",
          edge.active ? "is-active" : "is-dim",
        ),
        animated: false,
      }));
    const treePairs = new Set(
      structuredTree.edges.map((edge) => `${edge.source}->${edge.target}`),
    );
    const hierarchyPairs = new Set<string>();
    structuredTree.parentByChild.forEach((parentId, childId) => {
      hierarchyPairs.add(`${parentId}->${childId}`);
      hierarchyPairs.add(`${childId}->${parentId}`);
    });
    const crossCandidates = edges.filter(
      (edge) =>
        visibleIds.has(edge.source) &&
        visibleIds.has(edge.target) &&
        edge.source !== edge.target &&
        !treePairs.has(`${edge.source}->${edge.target}`) &&
        !treePairs.has(`${edge.target}->${edge.source}`) &&
        !hierarchyPairs.has(`${edge.source}->${edge.target}`),
    );
    const visibleCrossEdges = crossCandidates
      .filter(
        (edge) =>
          showAllCrossRelations ||
          (neighborhoodHighlight &&
            focusId !== undefined &&
            (edge.source === focusId || edge.target === focusId)),
      )
      .map((edge) => {
        const active =
          Boolean(focusId) &&
          !focusIsRoot &&
          (edge.source === focusId || edge.target === focusId);
        return {
          id: `cross-${edge.id}`,
          source: edge.source,
          target: edge.target,
          targetHandle: "cross-in",
          type: "crossRelation" as const,
          data: {
            ...(edge.data ?? {}),
            cross: true,
            active,
          },
          className: cn("knowledge-cross-edge", active && "is-active"),
          animated: false,
        };
      });
    return [...treeEdges.map(markRelation), ...visibleCrossEdges, ...planOverlay];
  }, [
    edges,
    focusId,
    focusIsRoot,
    neighborhoodHighlight,
    planEdges,
    relationFeedback.relations,
    relationFeedback.targets,
    showAllCrossRelations,
    structuredTree.edges,
    structuredTree.parentByChild,
    view,
    visibleIds,
  ]);

  const replacements = useMemo(() => {
    const ids = new Set<string>()
    if (!draftOverlay) return ids
    const originals = new Map(edges.map(edge => [edge.id, edge]))
    for (const change of draftOverlay.edges) {
      if (!change.replace_edge_id || !change.previous_relation) continue
      const old = originals.get(change.replace_edge_id)
      if (old?.source === change.source && old.target === change.target && old.data?.relation === change.previous_relation) ids.add(old.id)
    }
    return ids
  }, [edges, draftOverlay])
  const displayedEdges = useMemo(() => replacements.size ? visibleEdges.filter(edge =>
    !replacements.has(edge.type === 'crossRelation' ? edge.id.slice('cross-'.length) : edge.id)) : visibleEdges,
    [visibleEdges, replacements])

  const hasCrossRelations = useMemo(() => {
    if (view !== "tree") return false;
    const treePairs = new Set(
      structuredTree.edges.map((edge) => `${edge.source}->${edge.target}`),
    );
    const hierarchyPairs = new Set<string>();
    structuredTree.parentByChild.forEach((parentId, childId) => {
      hierarchyPairs.add(`${parentId}->${childId}`);
      hierarchyPairs.add(`${childId}->${parentId}`);
    });
    return edges.some(
      (edge) =>
        visibleIds.has(edge.source) &&
        visibleIds.has(edge.target) &&
        edge.source !== edge.target &&
        !treePairs.has(`${edge.source}->${edge.target}`) &&
        !treePairs.has(`${edge.target}->${edge.source}`) &&
        !hierarchyPairs.has(`${edge.source}->${edge.target}`),
    );
  }, [edges, structuredTree.edges, structuredTree.parentByChild, view, visibleIds]);

  useEffect(() => { if (hasDraft) userInteracted.current = false }, [hasDraft])
  // Initial / structure fit — skip while the user is mid-focus or collapsing.
  useEffect(() => {
    if (!cameraActive || !flowInstance || suppressAutoFit.current || userInteracted.current) return;
    if (initialFit === "focus") return;
    const timer = window.setTimeout(() => {
      if (suppressAutoFit.current || userInteracted.current) return;
      if (fitDraft(motionDuration(220))) return
      void flowInstance.fitView({
        padding: narrowDraftView ? narrowDraftPadding : compact ? 0.22 : view === "tree" ? 0.2 : 0.16,
        duration: motionDuration(220),
      });
    }, 0);
    return () => window.clearTimeout(timer);
  }, [cameraActive, compact, flowInstance, initialFit, laidOutNodes.length, maxDepth, narrowDraftView, view, fitDraft, hasDraft]);

  // Start at the opening anchor at a readable zoom.
  useEffect(() => {
    if (!cameraActive || initialFit !== "focus" || !flowInstance || view !== "tree" || !cameraFocusId) return;
    // Selecting a node is a detail-panel action. Once the learner has
    // interacted with the canvas, keep the current camera exactly where it is
    // instead of recentering and forcing a zoom animation for every click.
    // Explicit locate/focus commands still go through frameNode below.
    if (userInteracted.current) return;
    if (lastFocusedId.current === cameraFocusId || !visibleIds.has(cameraFocusId)) return;
    const sourcePosition = nodePositions?.[cameraFocusId];
    const flowNode = sourcePosition ? flowInstance.getNode?.(cameraFocusId) : undefined;
    const localNode = sourcePosition ? laidOutNodes.find(node => node.id === cameraFocusId) : undefined;
    const localWidth = flowNode?.measured?.width ?? (typeof localNode?.style?.width === "number" ? localNode.style.width : TREE_CARD_W);
    const localHeight = flowNode?.measured?.height ?? (localNode?.data.kind === "root" ? TREE_ROOT_SIZE : TREE_NODE_H);
    const pos = sourcePosition ? { x: sourcePosition.x + localWidth / 2, y: sourcePosition.y + localHeight / 2 } : structuredTree.positions[cameraFocusId];
    if (!pos) return;
    lastFocusedId.current = cameraFocusId;
    const targetZoom = clampGraphZoom(1, minimumZoom, maximumZoom);
    // Set the first frame directly, so resizing the newly opened rail can
    // immediately adjust the center without waiting for an animation.
    void flowInstance.setCenter(pos.x, pos.y, {
      zoom: targetZoom,
    });
  }, [
    cameraActive,
    cameraFocusId,
    flowInstance,
    initialFit,
    maximumZoom,
    minimumZoom,
    structuredTree.positions,
    nodePositions,
    laidOutNodes,
    view,
    visibleIds,
  ]);

  /** Camera helper shared by the host API: frame a node (+ its relations). */
  const frameNode = useCallback(
    (nodeId: string, options: { neighbors?: boolean } = {}) => {
      if (!flowInstance) return;
      const target = flowInstance.getNode(nodeId);
      const positions = structuredTree.positions[nodeId];
      const nodeWidth = target?.measured?.width ?? target?.width ?? TREE_CARD_W;
      const nodeHeight = target?.measured?.height ?? target?.height ?? TREE_NODE_H;
      const center = target
        ? {
            x: target.position.x + nodeWidth / 2,
            y: target.position.y + nodeHeight / 2,
          }
        : positions
          ? { x: positions.x, y: positions.y }
          : undefined;
      if (!center) return;
      if (!options.neighbors) {
        // Plain locate: recenter at the current reading zoom.
        suppressAutoFit.current = true;
        void flowInstance.setCenter(center.x, center.y, {
          zoom: flowInstance.getZoom(),
          duration: motionDuration(320),
        });
        window.setTimeout(() => {
          suppressAutoFit.current = false;
        }, 460);
        return;
      }
      // Neighborhood framing: the node plus its first-degree relations.
      const ids = new Set<string>([nodeId]);
      for (const childId of structuredTree.childrenByParent.get(nodeId) ?? []) {
        ids.add(childId);
      }
      const parentId = structuredTree.parentByChild.get(nodeId);
      if (parentId) ids.add(parentId);
      for (const edge of edges) {
        if (edge.source === nodeId) ids.add(edge.target);
        else if (edge.target === nodeId) ids.add(edge.source);
      }
      let minX = Infinity;
      let minY = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;
      ids.forEach((id) => {
        const flowNode = flowInstance.getNode(id);
        const fallback = structuredTree.positions[id];
        const x = flowNode ? flowNode.position.x : fallback ? fallback.x - TREE_CARD_W / 2 : undefined;
        const y = flowNode ? flowNode.position.y : fallback ? fallback.y - TREE_NODE_H / 2 : undefined;
        if (x === undefined || y === undefined) return;
        const width = flowNode?.measured?.width ?? flowNode?.width ?? TREE_CARD_W;
        const height = flowNode?.measured?.height ?? flowNode?.height ?? TREE_NODE_H;
        minX = Math.min(minX, x);
        minY = Math.min(minY, y);
        maxX = Math.max(maxX, x + width);
        maxY = Math.max(maxY, y + height);
      });
      if (!Number.isFinite(minX) || !Number.isFinite(minY)) return;
      suppressAutoFit.current = true;
      void flowInstance.fitBounds(
        {
          x: minX,
          y: minY,
          width: Math.max(1, maxX - minX),
          height: Math.max(1, maxY - minY),
        },
        { duration: motionDuration(320), padding: compact ? 0.3 : 0.22 },
      );
      window.setTimeout(() => {
        suppressAutoFit.current = false;
      }, 520);
    },
    [compact, edges, flowInstance, structuredTree.childrenByParent, structuredTree.parentByChild, structuredTree.positions],
  );

  const fitAll = useCallback(() => {
    if (!flowInstance) return;
    userInteracted.current = true;
    suppressAutoFit.current = true;
    if (!fitDraft(motionDuration(320))) void flowInstance.fitView({
      padding: narrowDraftView ? narrowDraftPadding : compact ? 0.25 : view === "tree" ? 0.2 : 0.18,
      duration: motionDuration(320),
    });
    window.setTimeout(() => {
      suppressAutoFit.current = false;
    }, 380);
  }, [compact, flowInstance, narrowDraftView, view, fitDraft]);

  // Publish the camera API so host toolbars can locate / focus a node.
  useEffect(() => {
    if (!onCanvasApi) return;
    onCanvasApi({
      focusNode: (nodeId, options) => {
        userInteracted.current = true;
        const depth = structureSkeleton.depths[nodeId];
        if (depth !== undefined) setRevealedDepth(current => Math.max(current ?? 0, depth));
        const next = new Set(collapsedIds);
        let parent = structureSkeleton.parentByChild.get(nodeId);
        while (parent) { next.delete(parent); parent = structureSkeleton.parentByChild.get(parent); }
        if (next.size !== collapsedIds.size) { setInternalCollapsed(next); onCollapsedIdsChange?.([...next]); }
        setPendingFocus({id: nodeId, ...options});
      },
      fit: fitAll,
    });
  }, [fitAll, onCanvasApi, structureSkeleton, collapsedIds, onCollapsedIdsChange]);

  useEffect(() => {
    if (!pendingFocus || !visibleIds.has(pendingFocus.id) || !flowInstance) return;
    const frame = requestAnimationFrame(() => {
      frameNode(pendingFocus.id, pendingFocus);
      setPendingFocus(null);
    });
    return () => cancelAnimationFrame(frame);
  }, [pendingFocus, visibleIds, renderedNodes, frameNode, flowInstance]);

  const activateNode = (node: KnowledgeNode) => {
    if (!interactive) return;
    // A node click should never be interpreted as a request to move the
    // camera. This also prevents the selection update from triggering the
    // initial-focus effect while the click is still being processed.
    userInteracted.current = true;
    const selectedNode = { ...node.data, id: node.id };
    const nextIds = multiple
      ? internalSelectedIds.includes(node.id)
        ? internalSelectedIds.filter((id) => id !== node.id)
        : [...internalSelectedIds, node.id]
      : [node.id];
    setInternalSelectedIds(nextIds);
    onSelect?.(selectedNode);
    onSelectionChange?.(
      nodes
        .filter((candidate) => nextIds.includes(candidate.id))
        .map((candidate) => ({ ...candidate.data, id: candidate.id })),
    );
    if (studyOnSelect) onStudy?.(selectedNode);
  };

  const handleNodeClick: NodeMouseHandler<KnowledgeNode> = (_, node) =>
    activateNode(node);

  const selectLayout = (nextView: KnowledgeGraphLayout) => {
    // An explicit layout change may frame its new arrangement. Incoming
    // relations alone must leave a viewport the learner has moved untouched.
    userInteracted.current = false;
    setPositionOverrides({});
    setView(nextView);
    lastFocusedId.current = null;
  };

  const zoomBy = (delta: number) => {
    if (!flowInstance) return;
    userInteracted.current = true;
    const next = clampGraphZoom(
      flowInstance.getZoom() + delta,
      minimumZoom,
      maximumZoom,
    );
    void flowInstance.zoomTo(next, { duration: motionDuration(180) });
    setZoom(next);
  };

  const resetView = () => {
    fitAll();
  };

  /** Serialize the current visible graph into a standalone SVG/PNG file. */
  const exportGraph = async (format: "svg" | "png") => {
    if (!flowInstance || exporting) return;
    setExporting(format);
    try {
      const currentNodes = flowInstance.getNodes();
      const currentEdges = flowInstance.getEdges();
      const exportNodes: GraphExportNode[] = currentNodes.map((node) => {
        const isRoot =
          Boolean(node.data.root) ||
          node.data.kind === "root" ||
          node.data.depth === 0;
        const width =
          node.measured?.width ??
          (view === "tree"
            ? isRoot
              ? TREE_ROOT_SIZE
              : node.data.kind === "main"
                ? TREE_MAIN_W
                : TREE_CARD_W
            : node.data.rootEmphasis
              ? 154
              : 142);
        const height =
          node.measured?.height ??
          (view === "tree"
            ? isRoot
              ? TREE_ROOT_SIZE
              : TREE_NODE_H
            : node.data.rootEmphasis
              ? 154
              : 90);
        const status = resolveLearningStatus({
          stars: node.data.stars,
          retrievalState: node.data.state,
          attentionState: node.data.attention_state as string | undefined,
          blockedByPrerequisite: Boolean(node.data.blockedByPrerequisite),
        });
        return {
          id: node.id,
          x: node.position.x,
          y: node.position.y,
          width,
          height,
          label: node.data.label ?? "",
          description: node.data.description,
          nodeType: node.data.nodeType,
          typeLabel: resolveNodeTypeProfile(node.data.nodeType, {
            root: isRoot,
          }).label,
          kind: node.data.kind,
          depth: node.data.depth,
          root: isRoot,
          rootEmphasis: Boolean(node.data.rootEmphasis),
          tree: view === "tree",
          statusId: status.id,
          statusLabel: status.label,
          collapsed: Boolean(node.data.collapsed),
          hiddenCount: node.data.hiddenCount,
        };
      });
      const nodeById = new Map(exportNodes.map((node) => [node.id, node]));
      const exportEdges: GraphExportEdge[] = [];
      for (const edge of currentEdges) {
        const source = nodeById.get(edge.source);
        const target = nodeById.get(edge.target);
        if (!source || !target) continue;
        const data = edge.data as Record<string, unknown> | undefined;
        exportEdges.push({
          id: edge.id,
          sourceX: source.x + source.width / 2,
          sourceY: source.y + source.height / 2,
          targetX: target.x + target.width / 2,
          targetY: target.y + target.height / 2,
          targetWidth: target.width,
          targetHeight: target.height,
          spine: view === "tree" && Boolean(data?.spine),
          active: Boolean(data?.active),
          dim: Boolean(data?.dim),
        });
      }
      const svg = buildGraphSvg(exportNodes, exportEdges, { title });
      const base = sanitizeFilename(title);
      if (format === "svg") {
        downloadSvgFile(svg, `${base}.svg`);
      } else {
        await downloadPngFile(svg, `${base}.png`);
      }
    } catch (error) {
      toast.error(error instanceof Error ? error : "图谱导出失败，请重试");
    } finally {
      setExporting(false);
    }
  };

  const handleCanvasKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (!interactive) return;
    const target = event.target as HTMLElement;
    if (target.closest("button,input,textarea,select")) return;
    const focusedNodeId = target.closest<HTMLElement>(".react-flow__node")
      ?.dataset.id;
    if (focusedNodeId && (event.key === "Enter" || event.key === " ")) {
      const node = renderedNodes.find(
        (candidate) => candidate.id === focusedNodeId,
      );
      if (node) {
        event.preventDefault();
        event.stopPropagation();
        activateNode(node);
      }
      return;
    }
    if (event.key === "+" || event.key === "=") {
      event.preventDefault();
      zoomBy(0.15);
    } else if (event.key === "-") {
      event.preventDefault();
      zoomBy(-0.15);
    } else if (event.key === "0") {
      event.preventDefault();
      resetView();
    }
  };

  return (
    <div
      aria-keyshortcuts="+ - 0"
      aria-label={`${title}交互画布`}
      className={cn(
        "graph-canvas relative",
        compact && "graph-canvas--compact",
        view === "tree" && "graph-canvas--tree",
        neighborhoodHighlight && "graph-canvas--highlighting",
        className,
      )}
      data-zoom-level={zoomLevel}
      onKeyDown={handleCanvasKeyDown}
      ref={canvasRef}
      role={interactive ? "application" : undefined}
      tabIndex={interactive ? 0 : undefined}
    >
      <div className="pointer-events-none absolute inset-x-0 top-0 z-10 flex items-center justify-between gap-2 p-4">
        {showHeading ? (
          <div className="pointer-events-auto min-w-0 flex-1">
            <p className="truncate text-sm font-semibold">{title}</p>
            <p className="truncate text-[11px] text-muted-foreground">
              {view === "tree"
                ? `知识树 · 主干 + 左右分支 · 0–${Math.min(maxDepth ?? structuredTree.maxDepth, structuredTree.maxDepth)} 层`
                : view === "spatial"
                  ? "空间布局 · 以根为中心的关系辐射图"
                  : "平铺布局 · 按层级排列的紧凑网格"}
            </p>
          </div>
        ) : (
          <span />
        )}
        {interactive && toolbarMode === "minimal" ? <div className="graph-rail-zoom pointer-events-auto flex items-center gap-1">
          <Button aria-label={translateUi("缩小图谱", "Zoom out graph")} disabled={!flowInstance || zoom <= minimumZoom + 0.01} onClick={() => zoomBy(-0.15)} size="icon-sm" variant="ghost"><ZoomOut className="size-3.5" /></Button>
          <output aria-live="polite" className="text-xs tabular-nums">{Math.round(zoom * 100)}%</output>
          <Button aria-label={translateUi("放大图谱", "Zoom in graph")} disabled={!flowInstance || zoom >= maximumZoom - 0.01} onClick={() => zoomBy(0.15)} size="icon-sm" variant="ghost"><ZoomIn className="size-3.5" /></Button>
          <Button aria-label={translateUi("适应完整图谱", "Fit entire graph")} title={translateUi("适应完整图谱", "Fit entire graph")} disabled={!flowInstance} onClick={resetView} size="icon-sm" variant="ghost"><RotateCcw className="size-3.5" /></Button>
        </div> : null}
        {interactive && toolbarMode === "full" &&
          (toolbarNarrow ? (
            <div className="nodrag nopan nowheel pointer-events-auto shrink-0 rounded-xl border bg-card/90 p-1">
              <DropdownMenu
                modal={false}
                open={toolbarMenuOpen}
                onOpenChange={setToolbarMenuOpen}
              >
                <DropdownMenuTrigger asChild>
                  <Button
                    aria-label={translateUi("图谱操作", "Graph actions")}
                    className="touch-manipulation"
                    onClick={(event) => event.stopPropagation()}
                    onPointerDown={(event) => event.stopPropagation()}
                    onTouchStart={(event) => event.stopPropagation()}
                    size="icon-sm"
                    title={translateUi("图谱操作（缩放 / 布局 / 导出 / 重置）", "Graph actions (zoom / layout / export / reset)")}
                    variant="ghost"
                  >
                    <MoreHorizontal />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent
                  align="end"
                  className="z-[80] min-w-48"
                  collisionPadding={12}
                  side="bottom"
                  sideOffset={8}
                >
                  {showZoomControls ? (
                    <>
                      <div className="flex items-center justify-between px-2 pt-1">
                        <span className="text-[11px] font-medium text-muted-foreground">
                          {translateUi("缩放", "Zoom")}
                        </span>
                        <output
                          aria-live="polite"
                          className="min-w-10 text-right text-[10px] tabular-nums text-muted-foreground"
                        >
                          {Math.round(zoom * 100)}%
                        </output>
                      </div>
                      <div className="flex items-center gap-1 px-1.5 pb-1">
                        <Button
                          aria-label={translateUi("缩小图谱", "Zoom out graph")}
                          disabled={!flowInstance || zoom <= minimumZoom + 0.01}
                          onClick={() => zoomBy(-0.15)}
                          size="sm"
                          variant="ghost"
                        >
                          <ZoomOut />
                          {translateUi("缩小", "Zoom out")}
                        </Button>
                        <Button
                          aria-label={translateUi("放大图谱", "Zoom in graph")}
                          disabled={!flowInstance || zoom >= maximumZoom - 0.01}
                          onClick={() => zoomBy(0.15)}
                          size="sm"
                          variant="ghost"
                        >
                          <ZoomIn />
                          {translateUi("放大", "Zoom in")}
                        </Button>
                      </div>
                      <DropdownMenuSeparator />
                    </>
                  ) : null}
                  {allowLayoutSwitch ? (
                    <>
                      <DropdownMenuLabel>{translateUi("布局", "Layout")}</DropdownMenuLabel>
                      <DropdownMenuItem
                        className="gap-2"
                        onClick={() => selectLayout("tree")}
                      >
                        <span className="flex size-4 items-center justify-center">
                          {view === "tree" && <Check className="size-3.5" />}
                        </span>
                        {translateUi("树形布局", "Tree layout")}
                      </DropdownMenuItem>
                      <DropdownMenuItem
                        className="gap-2"
                        onClick={() => selectLayout("spatial")}
                      >
                        <span className="flex size-4 items-center justify-center">
                          {view === "spatial" && <Check className="size-3.5" />}
                        </span>
                        {translateUi("空间布局", "Spatial layout")}
                      </DropdownMenuItem>
                      <DropdownMenuItem
                        className="gap-2"
                        onClick={() => selectLayout("flat")}
                      >
                        <span className="flex size-4 items-center justify-center">
                          {view === "flat" && <Check className="size-3.5" />}
                        </span>
                        {translateUi("平铺布局", "Flat layout")}
                      </DropdownMenuItem>
                      <DropdownMenuSeparator />
                    </>
                  ) : null}
                  {hasCrossRelations ? (
                    <>
                      <DropdownMenuItem
                        className="gap-2"
                        onClick={() => setShowAllCrossRelations((v) => !v)}
                      >
                        <span className="flex size-4 items-center justify-center">
                          {showAllCrossRelations && <Check className="size-3.5" />}
                        </span>
                        {translateUi("显示全部跨节点关联", "Show all cross-node relationships")}
                      </DropdownMenuItem>
                      <DropdownMenuSeparator />
                    </>
                  ) : null}
                  <DropdownMenuLabel>{translateUi("导出", "Export")}</DropdownMenuLabel>
                  <DropdownMenuItem
                    disabled={exporting === "svg"}
                    onSelect={() => void exportGraph("svg")}
                  >
                    {translateUi("导出为 SVG（矢量）", "Export as SVG (vector)")}
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    disabled={exporting === "png"}
                    onSelect={() => void exportGraph("png")}
                  >
                    {translateUi("导出为 PNG（高清）", "Export as PNG (high resolution)")}
                  </DropdownMenuItem>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem disabled={!flowInstance} onClick={resetView}>
                    {translateUi("重置视图", "Reset view")}
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            </div>
          ) : (
            <div className="pointer-events-auto flex shrink-0 items-center gap-1 rounded-xl border bg-card/90 p-1">
              {showZoomControls ? (
                <>
                  <Button
                    aria-label={translateUi("缩小图谱", "Zoom out graph")}
                    disabled={!flowInstance || zoom <= minimumZoom + 0.01}
                    onClick={() => zoomBy(-0.15)}
                    size="icon-sm"
                    title={translateUi("缩小（-）", "Zoom out (-)")}
                    variant="ghost"
                  >
                    <ZoomOut />
                  </Button>
                  <output
                    aria-live="polite"
                    className="min-w-10 text-center text-[10px] tabular-nums text-muted-foreground"
                  >
                    {Math.round(zoom * 100)}%
                  </output>
                  <Button
                    aria-label={translateUi("放大图谱", "Zoom in graph")}
                    disabled={!flowInstance || zoom >= maximumZoom - 0.01}
                    onClick={() => zoomBy(0.15)}
                    size="icon-sm"
                    title={translateUi("放大（+）", "Zoom in (+)")}
                    variant="ghost"
                  >
                    <ZoomIn />
                  </Button>
                </>
              ) : null}
              {allowLayoutSwitch ? (
                <>
                  <Button
                    aria-label={translateUi("树形布局", "Tree layout")}
                    onClick={() => selectLayout("tree")}
                    size="icon-sm"
                    title={translateUi("树形布局", "Tree layout")}
                    variant={view === "tree" ? "secondary" : "ghost"}
                  >
                    <GitFork />
                  </Button>
                  <Button
                    aria-label={translateUi("空间布局", "Spatial layout")}
                    onClick={() => selectLayout("spatial")}
                    size="icon-sm"
                    title={translateUi("空间布局", "Spatial layout")}
                    variant={view === "spatial" ? "secondary" : "ghost"}
                  >
                    <Box />
                  </Button>
                  <Button
                    aria-label={translateUi("平铺布局", "Flat layout")}
                    onClick={() => selectLayout("flat")}
                    size="icon-sm"
                    title={translateUi("平铺布局", "Flat layout")}
                    variant={view === "flat" ? "secondary" : "ghost"}
                  >
                    <LayoutDashboard />
                  </Button>
                </>
              ) : null}
              {hasCrossRelations ? (
                <Button
                  aria-label={showAllCrossRelations ? "隐藏全部跨节点关联" : translateUi("显示全部跨节点关联", "Show all cross-node relationships")}
                  aria-pressed={showAllCrossRelations}
                  onClick={() => setShowAllCrossRelations((v) => !v)}
                  size="icon-sm"
                  title={showAllCrossRelations ? "当前显示全部跨节点关联，点击切回选中高亮" : "按需展示全部跨节点知识关联"}
                  variant={showAllCrossRelations ? "secondary" : "ghost"}
                >
                  <Link2 />
                </Button>
              ) : null}
              <DropdownMenu open={exportOpen} onOpenChange={setExportOpen}>
                <DropdownMenuTrigger asChild>
                  <Button
                    aria-label={translateUi("导出图谱", "Export graph")}
                    disabled={!flowInstance || nodes.length === 0 || exporting !== false}
                    size="icon-sm"
                    title={translateUi("导出图谱为图片（SVG 矢量 / PNG 高清）", "Export graph as image (SVG vector / high-resolution PNG)")}
                    variant="ghost"
                  >
                    <Download />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="min-w-40">
                  <DropdownMenuItem
                    disabled={exporting === "svg"}
                    onSelect={() => void exportGraph("svg")}
                  >
                    {translateUi("导出为 SVG（矢量）", "Export as SVG (vector)")}
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    disabled={exporting === "png"}
                    onSelect={() => void exportGraph("png")}
                  >
                    {translateUi("导出为 PNG（高清）", "Export as PNG (high resolution)")}
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
              <Button
                aria-label={translateUi("重置图谱视图", "Reset graph view")}
                disabled={!flowInstance}
                onClick={resetView}
                size="icon-sm"
                title={translateUi("重置视图（0）", "Reset view (0)")}
                variant="ghost"
              >
                <RotateCcw />
              </Button>
            </div>
          ))}
      </div>
      <ReactFlow
        colorMode="light"
        edges={displayedEdges}
        edgeTypes={edgeTypes}
        elementsSelectable={interactive}
        fitView={initialFit === "view"}
        fitViewOptions={{
          padding: narrowDraftView ? narrowDraftPadding : compact ? 0.16 : view === "tree" ? 0.24 : 0.12,
        }}
        maxZoom={maximumZoom}
        minZoom={minimumZoom}
        nodes={renderedNodes}
        nodesConnectable={false}
        nodesDraggable={interactive && view !== "tree"}
        nodeTypes={nodeTypes}
        onInit={setFlowInstance}
        onMove={(event, viewport) => {
          if (event) userInteracted.current = true;
          const quantized = Math.round(viewport.zoom * 100) / 100;
          setZoom(current => Math.round(current * 100) === Math.round(quantized * 100) ? current : quantized);
        }}
        onNodeClick={handleNodeClick}
        onNodeDragStart={() => { userInteracted.current = true; }}
        onNodeDragStop={(_, node) =>
          setPositionOverrides((current) => ({
            ...current,
            [node.id]: node.position,
          }))
        }
        onNodesChange={handleNodesChange}
        panOnDrag={interactive}
        // Wheel pans the canvas (map-like). Hold Ctrl/⌘ to zoom; buttons/± still zoom.
        panOnScroll={false}
        preventScrolling={interactive}
        proOptions={{ hideAttribution: true }}
        zoomOnDoubleClick={interactive}
        zoomOnPinch={interactive}
        zoomOnScroll={interactive}
      >
        {draftOverlay && onSelectChange && <DraftLayer nodes={renderedNodes} replacements={replacements} comparison={comparison} overlay={draftOverlay} selected={selectedChange} select={onSelectChange} zoom={zoom} />}
        <Background
          // Larger, more spaced dots remain readable around 90% zoom.
          color="rgba(24, 40, 32, 0.22)"
          gap={32}
          size={2.25}
          variant={BackgroundVariant.Dots}
        />
        {interactive && !showZoomControls && (
          <Controls position="bottom-left" showInteractive={false} />
        )}
        {!compact && interactive && view !== "tree" && (
          <MiniMap
            pannable
            className="!rounded-xl !border !bg-card"
            maskColor="rgba(251,251,250,.72)"
            nodeColor={(node) =>
              internalSelectedIds.includes(node.id) ? "#111111" : "#9a9a9a"
            }
          />
        )}
      </ReactFlow>
      {legend ? (
        <div className="pointer-events-auto absolute bottom-3 left-3 z-10">
          {legend}
        </div>
      ) : null}
    </div>
  );
}
