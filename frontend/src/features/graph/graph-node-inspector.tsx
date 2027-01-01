import { tx as translateUi, useI18n as useUiLocale } from '@/lib/i18n';
import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { listNodeResources } from "@/api/node-resources";
import { RelationEvidence } from './relation-evidence';
import { NodeProgressBreakdownCard, NodeResourcesPanel } from "./node-resources-panel";
import {
  BadgeCheck,
  BookOpen,
  CalendarClock,
  Crosshair,
  Focus,
  Lock,
  MoreHorizontal,
  Pencil,
  Play,
  Save,
  Sparkles,
  Split,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { NodeExploreChain, NodeExploreEmpty, RecommendDots } from "@/components/graph/node-explore";
import { type PlanItemView } from "@/features/graph/graph-plan-model";
import { importanceToWeight, metricLabel, weightToImportance, type MetricLevel } from "@/components/graph/node-metrics";
import {
  NODE_PRIMARY_ACTIONS,
  NODE_STATUS_PROFILES,
  NODE_TYPE_PROFILES,
  masteryLevelLabel,
  nodeExecutionLabel,
  resolveNodeTypeProfile,
  type NodeLearningStatusId,
  type NodeTypeId,
} from "@/components/graph/node-presentation";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Textarea } from "@/components/ui/textarea";
import { Slider } from "@/components/ui/slider";
import type { GraphNode } from "@/types/graphs";
import { type NodeRelation, graphStateLabel, graphRelationLabel } from "./graph-workspace-model";

/** Small type chip shared by search results and relation rows. */
export function NodeTypeChip({ typeId }: { typeId: NodeTypeId }) {
  const profile = NODE_TYPE_PROFILES[typeId];
  const Icon = profile.icon;
  return (
    <span className={`graph-type-chip is-${profile.tone}`} title={profile.hint}>
      <Icon aria-hidden="true" />
      {profile.label}
    </span>
  );
}

/**
 * Node detail surface.
 *
 * Desktop renders it docked next to the canvas, narrow viewports render the same
 * tree inside the drawer — one information architecture, one component.
 * Content priority: what it is → what state I am in → what it relates to →
 * what I can do right now.
 */
export function GraphNodeInspector({
  node,
  draft,
  editing,
  editable,
  editMode = false,
  exploreOpen = false,
  exploreRounds = [],
  exploreLoading = false,
  exploreError,
  onRetryExplore,
  focusEditable,
  saving,
  focusBusy,
  typeLabel,
  levelLabel,
  statusLabel,
  statusId,
  relations,
  currentLearning = false,
  onChange,
  onEdit,
  onStopEditing,
  onSave,
  onFocus,
  onLearn,
  onLocate,
  onLocateRelation,
  onOpenExplore,
  onCloseExplore,
  onMastery,
  masteryBusy = false,
  onSplit,
  onOpenPrerequisite,
  schedule,
}: {
  node?: GraphNode;
  draft: { label: string; description: string; targetWeight: number };
  editing: boolean;
  editable: boolean;
  editMode?: boolean;
  exploreOpen?: boolean;
  exploreRounds?: Array<{ id: string; content: string; created_at: string }>;
  exploreLoading?: boolean;
  exploreError?: string;
  onRetryExplore?: () => void;
  focusEditable: boolean;
  saving: boolean;
  focusBusy: boolean;
  typeLabel?: string;
  levelLabel?: string;
  statusLabel?: string;
  statusId?: NodeLearningStatusId;
  relations?: {
    upstream: NodeRelation[];
    downstream: NodeRelation[];
    related: NodeRelation[];
  };
  currentLearning?: boolean;
  onChange: (draft: {
    label: string;
    description: string;
    targetWeight: number;
  }) => void;
  onEdit: () => void;
  onStopEditing: () => void;
  onSave: () => void;
  onFocus: () => void;
  onLearn: () => void;
  onLocate?: () => void;
  onLocateRelation?: (nodeId: string) => void;
  onOpenExplore?: () => void;
  onCloseExplore?: () => void;
  onMastery?: () => void;
  masteryBusy?: boolean;
  onSplit?: () => void;
  onOpenPrerequisite?: () => void;
  /**
   * Learning-plan state for this node. Deliberately small: the plan only says
   * when the node will be worked on — mastery stays a graph fact.
   */
  schedule?: {
    items: PlanItemView[];
    canAdd: boolean;
    onAdd: () => void;
    onStart: (item: PlanItemView) => void;
    onAdjust: (item: PlanItemView) => void;
    onOpenPlan: () => void;
  };
}) {
  useUiLocale();
  const [tab, setTab] = useState<"core" | "relations" | "resources">("core");
  useEffect(() => { if (exploreOpen) setTab("core"); }, [exploreOpen, node?.id]);
  const importance = weightToImportance(draft.targetWeight);
  const statusProfile = statusId ? NODE_STATUS_PROFILES[statusId] : undefined;
  const nodeResourcesQuery = useQuery({
    queryKey: ["graph-node-resources", node?.graph_id, node?.id],
    enabled: Boolean(node?.graph_id && node?.id),
    queryFn: () => listNodeResources(node!.graph_id, node!.id),
    staleTime: 10_000,
  });
  const linkedResourceCount = nodeResourcesQuery.data?.items.length ?? 0;

  if (!node) {
    return (
      <div className="graph-node-panel">
        <p className="text-sm text-muted-foreground">
          选择画布中的节点以查看详情。
        </p>
      </div>
    );
  }

  const upstream = relations?.upstream ?? [];
  const downstream = relations?.downstream ?? [];
  const related = relations?.related ?? [];
  const relationCount = upstream.length + downstream.length + related.length;
  const nodeType = resolveNodeTypeProfile(node.node_type).id;
  const primaryLabel = nodeType === "concept" && statusId && !["unlearned", "locked"].includes(statusId)
    ? statusProfile?.ctaLabel ?? NODE_PRIMARY_ACTIONS.concept
    : NODE_PRIMARY_ACTIONS[nodeType];
  const locked = statusId === "locked";

  return (
    <div className="graph-node-panel">
      <header className="graph-node-panel__head">
        <div className="graph-node-panel__meta">
          {typeLabel ? (
            <span className="graph-node-panel__type">{typeLabel}</span>
          ) : null}
          {levelLabel ? (
            <span className="graph-node-panel__level" title={translateUi("图谱层级", "Graph levels")}>
              {levelLabel}
            </span>
          ) : null}
          {node.has_learning_page ? (
            <span
              className="graph-node-panel__page"
              title="教材、互动实验与闯关测评已生成"
            >
              <Sparkles aria-hidden="true" className="size-3" />
              {translateUi("已生成交互页", "Interactive page ready")}
            </span>
          ) : null}
          {currentLearning ? (
            <span className="graph-node-panel__current">{translateUi("当前学习", "Current learning")}</span>
          ) : null}
        </div>
        <div className="graph-node-panel__title-row">
          <h2>{node.label}</h2>
          <div className="graph-node-panel__head-actions">
            {!editing ? (
              <Button
                disabled={!editable && !editMode}
                onClick={onEdit}
                size="xs"
                title={
                  editMode
                    ? "编辑节点字段"
                    : "请先打开工具栏「编辑模式」再手动修订"
                }
                variant="outline"
              >
                <Pencil className="size-3.5" />
                {editMode ? translateUi("编辑", "Edit") : "需编辑模式"}
              </Button>
            ) : null}
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  aria-label={translateUi("更多节点操作", "More node actions")}
                  size="icon-xs"
                  variant="ghost"
                >
                  <MoreHorizontal className="size-3.5" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-52">
                {onMastery ? (
                  <DropdownMenuItem
                    disabled={masteryBusy || !focusEditable}
                    onSelect={onMastery}
                  >
                    <BadgeCheck className="size-4" />
                    {node.attention_state === "mastered"
                      ? translateUi("取消已掌握", "Remove mastery mark")
                      : "标记为已掌握"}
                  </DropdownMenuItem>
                ) : null}
                <DropdownMenuItem
                  disabled={!focusEditable || focusBusy}
                  onSelect={onFocus}
                >
                  <Focus className="size-4" />
                  {node.attention_state === "focused"
                    ? "取消重点节点"
                    : "设为重点节点"}
                </DropdownMenuItem>
                {onLocate ? (
                  <DropdownMenuItem onSelect={onLocate}>
                    <Crosshair className="size-4" />
                    聚焦此节点与关联
                  </DropdownMenuItem>
                ) : null}
                {onSplit ? (
                  <>
                    <DropdownMenuSeparator />
                    <DropdownMenuItem onSelect={onSplit}>
                      <Split className="size-4" />
                      拆分（提交图谱变更）
                    </DropdownMenuItem>
                  </>
                ) : null}
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        </div>
        {statusLabel ? (
          <div className="graph-node-panel__status">
            <span
              className={cn(
                "knowledge-node__status",
                `is-${statusProfile?.tone ?? "neutral"}`,
              )}
            >
              {statusLabel}
            </span>
            {linkedResourceCount > 0 ? (
              <span className="graph-node-panel__flag is-muted">
                关联 {linkedResourceCount} 份学习材料
              </span>
            ) : null}
            {node.attention_state === "focused" ? (
              <span className="graph-node-panel__flag">重点</span>
            ) : null}
            {!focusEditable ? (
              <span className="graph-node-panel__flag is-muted">{translateUi("候选图谱", "Candidate graph")}</span>
            ) : null}
          </div>
        ) : null}
      </header>

      {editing ? (
        <div className="graph-node-panel__body space-y-3">
          <label className="grid gap-1.5 text-xs font-medium">
            {translateUi("节点名称", "Node name")}
            <Input
              maxLength={200}
              onChange={(event) =>
                onChange({ ...draft, label: event.target.value })
              }
              value={draft.label}
            />
          </label>
          <label className="grid gap-1.5 text-xs font-medium">
            定义与边界
            <Textarea
              className="min-h-28 resize-y"
              maxLength={4000}
              onChange={(event) =>
                onChange({ ...draft, description: event.target.value })
              }
              value={draft.description}
            />
          </label>
          <div className="importance-calibrator">
            <div className="importance-calibrator__head">
              <span>重要指数</span>
              <RecommendDots weight={draft.targetWeight} />
            </div>
            <p className="importance-calibrator__hint">1–3 档：低 / 中 / 高。</p>
            <div
              aria-label="重要指数"
              className="importance-calibrator__levels"
              role="group"
            >
              {([1, 2, 3] as MetricLevel[]).map((level) => (
                <button
                  aria-pressed={importance === level}
                  className={
                    importance === level
                      ? "importance-level is-active"
                      : "importance-level"
                  }
                  key={level}
                  onClick={() =>
                    onChange({
                      ...draft,
                      targetWeight: importanceToWeight(level),
                    })
                  }
                  type="button"
                >
                  <strong>{metricLabel(level)}</strong>
                  <span>
                    {level === 3
                      ? "强烈建议看"
                      : level === 2
                        ? "可以看看"
                        : "可以跳过"}
                  </span>
                </button>
              ))}
            </div>
            <label className="grid gap-2 text-xs font-medium">
              <span className="flex items-center justify-between gap-3">
                精确权重
                <output className="tabular-nums text-muted-foreground">
                  {draft.targetWeight}/100
                </output>
              </span>
              <Slider
                aria-label="节点目标权重"
                max={100}
                min={1}
                onValueChange={(value) =>
                  onChange({ ...draft, targetWeight: value[0] ?? 1 })
                }
                step={1}
                value={[draft.targetWeight]}
              />
            </label>
          </div>
          <div className="flex justify-end gap-2">
            <Button
              disabled={saving}
              onClick={onStopEditing}
              size="xs"
              type="button"
              variant="ghost"
            >
              {translateUi("取消", "Cancel")}
            </Button>
            <Button
              disabled={saving || !draft.label.trim()}
              onClick={onSave}
              size="xs"
              type="button"
            >
              <Save className="size-3.5" />
              {saving ? translateUi("保存中…", "Saving…") : translateUi("保存", "Save")}
            </Button>
          </div>
        </div>
      ) : (
        <div className="graph-node-panel__body">
          <p className="graph-node-panel__intro">
            {node.description || "尚未补充知识点说明。"}
          </p>
          <div
            aria-label="节点详情分区"
            className="graph-node-panel__tabs"
            role="tablist"
          >
            <button
              aria-selected={tab === "core"}
              className={tab === "core" ? "is-active" : undefined}
              onClick={() => setTab("core")}
              role="tab"
              type="button"
            >
              核心内容
            </button>
            <button
              aria-selected={tab === "relations"}
              className={tab === "relations" ? "is-active" : undefined}
              onClick={() => setTab("relations")}
              role="tab"
              type="button"
            >
              关联节点 · {relationCount}
            </button>
            <button
              aria-selected={tab === "resources"}
              className={tab === "resources" ? "is-active" : undefined}
              onClick={() => setTab("resources")}
              role="tab"
              type="button"
            >
              {linkedResourceCount > 0 ? `学习资源 · ${linkedResourceCount}` : "学习资源"}
            </button>
          </div>

          {tab === "core" ? (
            <div className="graph-node-panel__facts">
              <NodeProgressBreakdownCard progress={nodeResourcesQuery.data?.progress} />
              <div className="graph-node-panel__fact">
                <span>{translateUi("学习状态", "Learning status")}</span>
                <strong>{statusLabel ?? "未学习"}</strong>
              </div>
              {(nodeType === "lab" || nodeType === "assessment") && (
                <div className="graph-node-panel__fact">
                  <span>执行状态</span>
                  <strong>{nodeExecutionLabel(nodeType, node.execution_state)}</strong>
                </div>
              )}
              <div className="graph-node-panel__fact">
                <span>掌握度</span>
                <strong>
                  {masteryLevelLabel(node.mastery_stars)} ·{" "}
                  {Math.max(0, Math.round(node.mastery_stars))}/5
                </strong>
              </div>
              <div className="graph-node-panel__fact">
                <span>检索状态</span>
                <strong>{graphStateLabel(node.retrieval_state)}</strong>
              </div>
              <div className="graph-node-panel__fact">
                <span>证据状态</span>
                <strong>{graphStateLabel(node.evidence_state)}</strong>
              </div>
              <div className="graph-node-panel__fact">
                <span>重要指数</span>
                <strong className="flex items-center justify-between gap-2">
                  {metricLabel(weightToImportance(node.target_weight))}
                  <RecommendDots weight={node.target_weight} />
                </strong>
              </div>
              {locked && upstream.length ? (
                <div className="graph-node-panel__fact is-warning">
                  <span>前置未完成</span>
                  <strong>{upstream.map((entry) => entry.node.label).join("、")}</strong>
                </div>
              ) : null}
              <section className="node-detail-expand" aria-label="深入记录">
                <div className="node-detail-expand__head">
                  <div>
                    <span>探索链</span>
                    <strong>
                      {exploreError ? "读取失败" : exploreLoading
                        ? translateUi("加载中…", "Loading…")
                        : exploreRounds.length
                          ? `已深入 ×${exploreRounds.length}`
                          : "未深入"}
                    </strong>
                  </div>
                  {exploreRounds.length ? (
                    <Button
                      onClick={() =>
                        exploreOpen ? onCloseExplore?.() : onOpenExplore?.()
                      }
                      size="xs"
                      variant="ghost"
                    >
                      {exploreOpen ? translateUi("收起", "Collapse") : translateUi("展开", "Expand")}
                    </Button>
                  ) : null}
                </div>
                {exploreOpen && exploreRounds.length ? (
                  <NodeExploreChain
                    onClose={onCloseExplore}
                    rounds={exploreRounds}
                    title={node.label}
                  />
                ) : null}
                {exploreError && <div role="alert"><p>{exploreError}</p><Button size="xs" onClick={onRetryExplore} disabled={exploreLoading}>重试读取历史</Button></div>}
                {!exploreRounds.length && !exploreLoading && !exploreError ? (
                  <NodeExploreEmpty onLearn={onLearn} />
                ) : null}
              </section>
            </div>
          ) : tab === "relations" ? (
            <div className="graph-node-panel__relations">
              <RelationEvidence workspace={node.workspace_id} graph={node.graph_id} node={node.id} />
              {(
                [
                  { title: "前置 / 上级", entries: upstream },
                  { title: "后继 / 下级", entries: downstream },
                  { title: "横向关联", entries: related },
                ] as const
              ).map((group) => (
                <section key={group.title}>
                  <h3>
                    {group.title}
                    <span>{group.entries.length}</span>
                  </h3>
                  {group.entries.length ? (
                    <ul>
                      {group.entries.map((entry) => (
                        <li key={`${group.title}-${entry.node.id}`}>
                          <button
                            onClick={() => onLocateRelation?.(entry.node.id)}
                            type="button"
                          >
                            <span className="graph-relation-label">
                              {entry.node.label}
                            </span>
                            <span className="graph-relation-meta">
                              {graphRelationLabel(entry.relation)}
                            </span>
                          </button>
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <p className="graph-relation-empty">{translateUi("暂无", "None yet")}</p>
                  )}
                </section>
              ))}
            </div>
          ) : (
            <div className="graph-node-panel__resources">
              <NodeResourcesPanel
                graphId={node.graph_id}
                nodeId={node.id}
                nodeLabel={node.label}
              />
            </div>
          )}
        </div>
      )}

      {schedule && !editing ? (
        <section className="graph-node-panel__plan" aria-label={translateUi("学习计划", "Learning plan")}>
          <div className="graph-node-panel__plan-head">
            <span>计划</span>
            {schedule.items.length ? null : <em>尚未安排</em>}
          </div>
          {schedule.items.length ? (
            (() => {
              const item = schedule.items[0];
              return (
                <>
                  <p className="graph-node-panel__plan-when">
                    <strong>
                      {item.isToday ? translateUi("今天", "Today") : item.headline} · {item.durationMinutes} {translateUi("分钟", " minutes")}
                    </strong>
                    {schedule.items.length > 1 ? (
                      <span>{translateUi("共", "Total ")} {schedule.items.length} 项安排</span>
                    ) : (
                      <span>{item.routing.label.replace(/^开始/, "")}</span>
                    )}
                  </p>
                  {item.blocked ? (
                    <p className="graph-node-panel__plan-warn">
                      <Lock className="size-3" />
                      前置未完成，已记为待解锁
                    </p>
                  ) : null}
                  <div className="graph-node-panel__plan-actions">
                    {item.done ? (
                      <Button disabled size="xs" variant="outline">
                        {translateUi("已完成", "Completed")}
                      </Button>
                    ) : (
                      <Button
                        disabled={item.blocked}
                        onClick={() => schedule.onStart(item)}
                        size="xs"
                      >
                        <Play className="size-3" />
                        {item.routing.label}
                      </Button>
                    )}
                    <Button
                      disabled={item.done || item.blocked}
                      onClick={() => schedule.onAdjust(item)}
                      size="xs"
                      variant="outline"
                    >
                      <CalendarClock className="size-3" />
                      调整
                    </Button>
                  </div>
                </>
              );
            })()
          ) : (
            <div className="graph-node-panel__plan-actions">
              <Button
                disabled={!schedule.canAdd || node.node_type === "root"}
                onClick={schedule.onAdd}
                size="xs"
                title={
                  node.node_type === "root"
                    ? "根节点代表整个学习目标，不是可执行任务"
                    : schedule.canAdd
                      ? "把这个节点安排进学习计划"
                      : "先生成学习计划再加入节点"
                }
                variant="outline"
              >
                <CalendarClock className="size-3" />
                加入计划
              </Button>
              <Button onClick={schedule.onOpenPlan} size="xs" variant="ghost">
                查看计划
              </Button>
            </div>
          )}
        </section>
      ) : null}

      <footer className="graph-node-panel__cta">
        <Button className="w-full" onClick={onLearn} size="sm">
          <BookOpen className="size-4" />
          {primaryLabel}
        </Button>
        {locked ? (
          <Button
            className="w-full"
            onClick={onOpenPrerequisite}
            size="sm"
            variant="outline"
          >
            <Lock className="size-4" />
            查看建议先学的内容
          </Button>
        ) : null}
        {onLocate ? (
          <Button
            className="w-full"
            onClick={onLocate}
            size="sm"
            variant="outline"
          >
            <Crosshair className="size-4" />
            在图中定位
          </Button>
        ) : null}
        {!editMode ? (
          <p className="graph-node-panel__hint">
            改名、改定义与重要指数需要先打开工具栏「编辑模式」。
          </p>
        ) : null}
      </footer>
    </div>
  );
}
