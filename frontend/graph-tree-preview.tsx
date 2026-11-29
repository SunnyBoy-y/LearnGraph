import { useCallback, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { Edge } from "@xyflow/react";
import {
  KnowledgeGraph,
  type KnowledgeGraphCanvasApi,
  type KnowledgeNode,
} from "./src/components/graph/knowledge-graph";
import {
  TREE_CARD_W,
  TREE_MAIN_W,
  buildKnowledgeTreeHierarchy,
} from "./src/components/graph/knowledge-graph-layout";
import "@xyflow/react/dist/style.css";
import "./src/index.css";

const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });

/** Exact pre-optimization legacy layout (for fixed-viewport before/after QA). */
function buildLegacyTopLeftPositions(nodes: KnowledgeNode[], edges: Edge[]): Record<string, { x: number; y: number }> {
  const LEGACY_ROOT_SIZE = 64;
  const LEGACY_NODE_H = 172;
  const LEGACY_ROW_GAP = 42;
  const LEGACY_LEVEL_GAP = 396;
  const LEGACY_MAIN_GAP = 118;
  const LEGACY_MAIN_BAND_FLOOR = 196;
  const { children, rootId } = buildKnowledgeTreeHierarchy(nodes, edges);
  if (!rootId) return {};
  const heightCache = new Map<string, number>();
  const branchHeight = (id: string): number => {
    if (heightCache.has(id)) return heightCache.get(id)!;
    const childIds = children.get(id) ?? [];
    const h = Math.max(
      LEGACY_NODE_H,
      childIds.reduce((sum, c) => sum + branchHeight(c), 0) + Math.max(0, childIds.length - 1) * LEGACY_ROW_GAP,
    );
    heightCache.set(id, h);
    return h;
  };
  const pos: Record<string, { x: number; y: number }> = {};
  pos[rootId] = { x: -LEGACY_ROOT_SIZE / 2, y: -LEGACY_ROOT_SIZE / 2 };
  let cursorY = -230;
  const placeChildren = (parentId: string, parentX: number, parentY: number, side: 1 | -1) => {
    const childIds = children.get(parentId) ?? [];
    if (!childIds.length) return;
    const hs = childIds.map(branchHeight);
    const total = hs.reduce((s, v) => s + v, 0) + Math.max(0, childIds.length - 1) * LEGACY_ROW_GAP;
    let c = parentY - total / 2;
    childIds.forEach((cid, i) => {
      const h = hs[i]!;
      const y = c + h / 2;
      const x = parentX + side * LEGACY_LEVEL_GAP;
      pos[cid] = { x: x - TREE_CARD_W / 2, y: y - LEGACY_NODE_H / 2 };
      placeChildren(cid, x, y, side);
      c += h + LEGACY_ROW_GAP;
    });
  };
  (children.get(rootId) ?? []).forEach((mainId, idx) => {
    const h = Math.max(LEGACY_MAIN_BAND_FLOOR, branchHeight(mainId));
    const y = cursorY - h / 2;
    pos[mainId] = { x: -TREE_MAIN_W / 2, y: y - LEGACY_NODE_H / 2 };
    placeChildren(mainId, 0, y, idx % 2 === 0 ? 1 : -1);
    cursorY -= h + LEGACY_MAIN_GAP;
  });
  return pos;
}

function buildCookingKnowledgeGraph(): { nodes: KnowledgeNode[]; edges: Edge[] } {
  const node = (
    id: string,
    label: string,
    nodeType: string,
    description: string,
    extra: Partial<KnowledgeNode["data"]> = {},
  ): KnowledgeNode => ({
    id,
    type: "knowledge",
    position: { x: 0, y: 0 },
    data: { label, nodeType, description, ...extra },
  });
  const nodes: KnowledgeNode[] = [
    node("dish", "湘菜辣椒炒肉", "root", "掌握选材、火候与调味的完整工艺。", { root: true }),
    node("prep", "选料与食材准备", "concept", "认识猪肉与辣椒的选择方法，掌握不同部位的口感差异与切配厚薄要点，避免炒老或出水。", { stars: 1, state: "due" }),
    node("heat", "火候与炒制工序", "concept", "掌握从热锅凉油到辣椒、肉片先后下锅的炒制工序与火候控制，兼顾锅气与嫩滑口感。", { stars: 1, state: "due" }),
    node("season", "调味与成品控制", "concept", "掌握生抽、豆豉、蒜片与出锅时机的配比控制，保证成菜咸鲜微辣、油亮不腻。", { stars: 0 }),
    node("chili", "辣椒品种与辣度选择", "concept", "了解螺丝椒、线椒与杭椒的风味与辣度差异，学会按季节挑选皮薄肉厚的鲜椒。", { stars: 0 }),
    node("pork", "猪肉部位与肥瘦选择", "concept", "选择合适的猪肉部位，区分前腿肉与五花肉在煸炒出油与嫩滑口感上的平衡。", { stars: 0 }),
    node("wok", "热锅凉油与锅气", "concept", "理解锅温与食材的关系，通过恰当的油温与翻炒节奏形成浓郁锅气而不焦糊。", { stars: 0 }),
    node("order", "煸辣椒与下肉顺序", "concept", "掌握食材下锅的正确顺序，先干煸辣椒去生味起虎皮，再合炒锁住肉香与汁水。", { stars: 0 }),
    node("sauce", "豆豉与生抽提鲜", "method", "利用阳江豆豉与生抽在高温锅边激香，形成地道湘式复合底味。", { stars: 2, state: "learning" }),
    node("plate", "出锅时机与余温判断", "lab", "通过肉片卷曲度与汁水收浓状态判断最佳起锅节点，防止余温导致过老。", { stars: 3, attention_state: "mastered" }),
  ];
  const edges: Edge[] = [
    { id: "c-dish-prep", source: "dish", target: "prep", data: { relation: "contains" } },
    { id: "c-dish-heat", source: "dish", target: "heat", data: { relation: "contains" } },
    { id: "c-dish-season", source: "dish", target: "season", data: { relation: "contains" } },
    { id: "c-prep-chili", source: "prep", target: "chili", data: { relation: "contains" } },
    { id: "c-prep-pork", source: "prep", target: "pork", data: { relation: "contains" } },
    { id: "c-heat-wok", source: "heat", target: "wok", data: { relation: "contains" } },
    { id: "c-heat-order", source: "heat", target: "order", data: { relation: "contains" } },
    { id: "c-season-sauce", source: "season", target: "sauce", data: { relation: "contains" } },
    { id: "c-season-plate", source: "season", target: "plate", data: { relation: "contains" } },
    { id: "r-pork-order", source: "pork", target: "order", data: { relation: "prerequisite" } },
    { id: "r-wok-plate", source: "wok", target: "plate", data: { relation: "related" } },
  ];
  return { nodes, edges };
}

function buildOsKnowledgeGraph(): { nodes: KnowledgeNode[]; edges: Edge[] } {
  const node = (
    id: string,
    label: string,
    nodeType: string,
    description: string,
    extra: Partial<KnowledgeNode["data"]> = {},
  ): KnowledgeNode => ({
    id,
    type: "knowledge",
    position: { x: 0, y: 0 },
    data: {
      label,
      nodeType,
      description,
      ...extra,
    },
  });

  const nodes: KnowledgeNode[] = [
    node("os", "操作系统原理", "root", "理解进程调度、并发同步与虚拟内存的底层协作机制。", {
      root: true,
      goalProgress: { completed: 4, total: 13 },
    }),
    node("proc", "进程与线程", "concept", "对比进程隔离边界与线程轻量级切换模型。", { stars: 3, attention_state: "mastered" }),
    node("sync", "并发与同步", "principle", "掌握临界区互斥、同步原语与死锁治理策略。", { stars: 2, state: "learning" }),
    node("mem", "内存管理", "principle", "理解页表映射、缺页中断与虚拟地址空间隔离。", { stars: 0 }),

    node("pcb", "进程状态与 PCB", "concept", "就绪、运行、阻塞三态转换与上下文保存结构。", { stars: 3, attention_state: "mastered" }),
    node("thread", "线程模型", "concept", "用户态线程与内核态线程的映射开销对比。", { stars: 2, state: "learning" }),
    node("sched", "进程调度算法", "method", "时间片轮转、多级反馈队列与实时调度权衡。", { stars: 1, state: "due" }),

    node("mutex", "临界区与互斥锁", "principle", "原子指令、自旋锁与阻塞互斥锁的适用场景。", { stars: 3, attention_state: "mastered" }),
    node("deadlock", "死锁的产生与预防", "method", "四大必要条件、银行家算法与资源有序分配。", { stars: 0 }),
    node("sem", "信号量与 PV 操作", "method", "用计数信号量解决生产者-消费者与读写者问题。", { stars: 2, state: "learning" }),
    node("monitor", "管程", "concept", "条件变量与封装式同步机制的语义差异。", { stars: 0, blockedByPrerequisite: true }),

    node("vm", "虚拟内存与分页", "principle", "多级页表、TLB 快表加速与页面置换算法。", { stars: 0 }),
    node("tlb", "TLB 与多级页表", "practice", "分析地址翻译命中率与页表内存占用。", { stars: 0, hasLearningPage: true }),
    node("swap", "页面置换实验", "assessment", "对比 FIFO、LRU 与 Clock 算法的缺页率。", { stars: 0, blockedByPrerequisite: true }),
  ];

  const edges: Edge[] = [
    { id: "c-os-proc", source: "os", target: "proc", label: "包含", data: { relation: "contains" } },
    { id: "c-os-sync", source: "os", target: "sync", label: "包含", data: { relation: "contains" } },
    { id: "c-os-mem", source: "os", target: "mem", label: "包含", data: { relation: "contains" } },
    { id: "c-proc-pcb", source: "proc", target: "pcb", label: "包含", data: { relation: "contains" } },
    { id: "c-proc-thread", source: "proc", target: "thread", label: "包含", data: { relation: "contains" } },
    { id: "c-proc-sched", source: "proc", target: "sched", label: "包含", data: { relation: "contains" } },
    { id: "c-sync-mutex", source: "sync", target: "mutex", label: "包含", data: { relation: "contains" } },
    { id: "c-sync-deadlock", source: "sync", target: "deadlock", label: "包含", data: { relation: "contains" } },
    { id: "c-sync-sem", source: "sync", target: "sem", label: "包含", data: { relation: "contains" } },
    { id: "c-sync-monitor", source: "sync", target: "monitor", label: "包含", data: { relation: "contains" } },
    { id: "c-mem-vm", source: "mem", target: "vm", label: "包含", data: { relation: "contains" } },
    { id: "c-vm-tlb", source: "vm", target: "tlb", label: "包含", data: { relation: "contains" } },
    { id: "c-vm-swap", source: "vm", target: "swap", label: "包含", data: { relation: "contains" } },
    // Non-tree cross relations
    { id: "r-thread-mutex", source: "thread", target: "mutex", label: "关联", data: { relation: "related" } },
    { id: "p-sem-monitor", source: "sem", target: "monitor", label: "前置", data: { relation: "prerequisite" } },
    { id: "r-pcb-vm", source: "pcb", target: "vm", label: "关联", data: { relation: "related" } },
  ];

  return { nodes, edges };
}

const COOKING_GRAPH = buildCookingKnowledgeGraph();
const OS_GRAPH = buildOsKnowledgeGraph();

function PreviewApp() {
  const params = new URLSearchParams(window.location.search);
  const initialDataset = params.get("dataset") === "os" ? "os" : "cooking";
  const initialMode = params.get("mode") === "legacy" ? "legacy" : "compact";
  const [dataset, setDataset] = useState<"cooking" | "os">(initialDataset);
  const [mode, setMode] = useState<"compact" | "legacy">(initialMode);
  const [selectedId, setSelectedId] = useState<string | undefined>(params.get("selected") ?? undefined);
  const apiRef = useRef<KnowledgeGraphCanvasApi | undefined>(undefined);
  const current = dataset === "cooking" ? COOKING_GRAPH : OS_GRAPH;
  const legacyPositions = mode === "legacy" ? buildLegacyTopLeftPositions(current.nodes, current.edges) : undefined;

  const onApi = useCallback((api: KnowledgeGraphCanvasApi) => {
    apiRef.current = api;
  }, []);

  return (
    <div style={{ display: "flex", flexDirection: "column", height: "100vh", width: "100vw" }}>
      <div style={{ display: "flex", alignItems: "center", gap: 8, padding: "8px 14px", borderBottom: "1px solid #d9e1db", background: "#fff", fontSize: 13 }}>
        <strong style={{ marginRight: 8 }}>LearnGraph 原版树状图谱预览</strong>
        <button type="button" onClick={() => { setMode("compact"); }} style={{ padding: "4px 10px", borderRadius: 6, border: "1px solid #cddbd1", background: mode === "compact" ? "#173d31" : "#fff", color: mode === "compact" ? "#fff" : "#1f2a25", cursor: "pointer" }}>紧凑布局（优化后）</button>
        <button type="button" onClick={() => { setMode("legacy"); }} style={{ padding: "4px 10px", borderRadius: 6, border: "1px solid #cddbd1", background: mode === "legacy" ? "#173d31" : "#fff", color: mode === "legacy" ? "#fff" : "#1f2a25", cursor: "pointer" }}>原版布局（优化前基准）</button>
        <span style={{ width: 1, height: 18, background: "#dce2dd", margin: "0 4px" }} />
        <button type="button" onClick={() => { setDataset("cooking"); setSelectedId(undefined); }} style={{ padding: "4px 10px", borderRadius: 6, border: "1px solid #cddbd1", background: dataset === "cooking" ? "#e5efe7" : "#fff", cursor: "pointer" }}>辣椒炒肉（10节点）</button>
        <button type="button" onClick={() => { setDataset("os"); setSelectedId(undefined); }} style={{ padding: "4px 10px", borderRadius: 6, border: "1px solid #cddbd1", background: dataset === "os" ? "#e5efe7" : "#fff", cursor: "pointer" }}>操作系统原理（14节点）</button>
        <button type="button" onClick={() => apiRef.current?.fit()} style={{ marginLeft: "auto", padding: "4px 10px", borderRadius: 6, border: "1px solid #cddbd1", background: "#fff", cursor: "pointer" }}>适应视图</button>
      </div>
      <div className="graph-workbench-canvas__graph" style={{ flex: 1, minHeight: 0, display: "flex", position: "relative" }}>
        <KnowledgeGraph
          key={`${dataset}-${mode}`}
          allowLayoutSwitch={false}
          className="h-full w-full !h-full"
          edges={current.edges}
          initialFit="focus"
          layout="tree"
          nodePositions={legacyPositions}
          nodes={current.nodes}
          onCanvasApi={onApi}
          onSelect={(node) => setSelectedId(node.id)}
          onStudy={() => undefined}
          selectedId={selectedId}
          showHeading={false}
          showZoomControls
          title={dataset === "cooking" ? "湘菜辣椒炒肉" : "操作系统原理"}
        />
      </div>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(
  <QueryClientProvider client={client}>
    <PreviewApp />
  </QueryClientProvider>,
);
