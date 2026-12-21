import { getLocale as uiLocale } from '@/lib/i18n';
import { tx as translateUi, useI18n as useUiLocale } from '@/lib/i18n';
import { useEffect, useMemo, useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Download, Eye, FileText, Focus, ListChecks, Network, Route, Target } from "lucide-react";
import { Link, useParams } from "react-router-dom";
import { toast } from '@/lib/notifications';
import {
  ApiError,
  getCapabilityReport,
  getLearningNodeState,
  getMastery,
  getMasteryAlignment,
} from "@/api";
import { workspaceQueryKey } from "@/lib/query-keys";
import { getKnowledgeGraphTreeDepth } from "@/components/graph/knowledge-graph-layout";
import { KnowledgeGraph, type KnowledgeNode } from "@/components/graph/knowledge-graph";
import {
  ErrorState,
  GrowthStars,
  LoadingState,
  PageFrame,
  PageIntro,
  SectionHeading,
  StatePill,
  Surface,
} from "@/components/shared/page-elements";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Progress } from "@/components/ui/progress";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { downloadJsonFile, LEARNING_STATUS_LABEL } from "./graph-workspace-model";

export function CapabilityGraphPage() {
  useUiLocale();
  const { workspaceId = "" } = useParams();
  const mastery = useQuery({
    queryKey: workspaceQueryKey(workspaceId, "mastery"),
    queryFn: getMastery,
  });
  const [selectedId, setSelectedId] = useState("");
  const [depthLimit, setDepthLimit] = useState(1);
  const [alignmentOpen, setAlignmentOpen] = useState(false);
  const alignment = useQuery({
    queryKey: workspaceQueryKey(workspaceId, "mastery-alignment", selectedId),
    queryFn: () => getMasteryAlignment(selectedId),
    enabled: alignmentOpen && Boolean(selectedId),
  });
  const report = useMutation({
    mutationFn: getCapabilityReport,
    onSuccess: (data) => {
      downloadJsonFile(
        `learngraph-capability-report-${new Date().toISOString().slice(0, 10)}.json`,
        data,
      );
      toast.success("能力报告已从服务端生成并下载");
    },
    onError: (error) => toast.error(error),
  });
  const capabilityNodes = useMemo(() => {
    const root: KnowledgeNode = {
      id: "capability-root",
      type: "knowledge",
      position: { x: 0, y: 0 },
      data: {
        label: translateUi("能力成长", "Learning growth"),
        root: true,
        stars: 0,
        state: `${mastery.data?.length ?? 0} 个概念`,
      },
    };
    return [
      root,
      ...(mastery.data ?? []).map((item) => ({
        id: item.node_id,
        type: "knowledge" as const,
        position: { x: 0, y: 0 },
        data: {
          label: item.label,
          stars: item.mastery_stars,
          state: item.retrieval_state,
          evidence: translateUi("{v0} 条已接受证据", "{v0} accepted evidence items", { v0: String(item.accepted_evidence_count) }),
        },
      })),
    ];
  }, [mastery.data, uiLocale()]);
  const capabilityEdges = useMemo(
    () =>
      (mastery.data ?? []).map((item) => ({
        id: `capability-root-${item.node_id}`,
        source: "capability-root",
        target: item.node_id,
        type: "smoothstep",
      })),
    [mastery.data],
  );
  const maxDepth = useMemo(
    () => getKnowledgeGraphTreeDepth(capabilityNodes, capabilityEdges),
    [capabilityEdges, capabilityNodes],
  );
  useEffect(
    () => setDepthLimit((current) => Math.min(Math.max(0, current), maxDepth)),
    [maxDepth],
  );
  const selected = useMemo(
    () => mastery.data?.find((node) => node.node_id === selectedId),
    [mastery.data, selectedId],
  );
  const learningState = useQuery({
    queryKey: workspaceQueryKey(workspaceId, "learning-node-state", selectedId),
    queryFn: () => getLearningNodeState(selectedId),
    enabled: Boolean(selectedId),
    retry: false,
  });
  const isLearningStateMissing =
    learningState.error instanceof ApiError &&
    learningState.error.status === 404 &&
    learningState.error.code === "learning_state_not_found";
  if (mastery.isPending)
    return (
      <PageFrame>
        <LoadingState />
      </PageFrame>
    );
  if (mastery.isError)
    return (
      <PageFrame>
        <ErrorState message={mastery.error.message} />
      </PageFrame>
    );
  return (
    <PageFrame>
      <PageIntro
        actions={
          <nav aria-label="学习视图切换" className="inline-flex items-center gap-1 rounded-lg bg-muted/60 p-0.5 text-xs">
            <Link className="rounded-md px-2.5 py-1 text-muted-foreground transition-colors hover:text-foreground" to={`/w/${workspaceId}/graphs`}>{translateUi("知识图谱", "Knowledge graph")}</Link>
            <Link className="rounded-md px-2.5 py-1 text-muted-foreground transition-colors hover:text-foreground" to={`/w/${workspaceId}/learning-plan`}>{translateUi("学习计划", "Learning plan")}</Link>
            <span aria-current="page" className="rounded-md bg-background px-2.5 py-1 font-medium text-foreground shadow-xs">{translateUi("能力成长", "Learning growth")}</span>
          </nav>
        }
        description="查看证据驱动的能力状态。"
        eyebrow="Capability graph"
        title="用户能力成长图谱"
      />
      <div className="flex flex-wrap items-center gap-2">
        <StatePill label="已达里程碑" status="approved" />
        <StatePill label="复习中" status="pending" />
        <StatePill label="证据冲突" status="conflicted" />
        <Badge variant="secondary">跨目标共享</Badge>
        <div className="ml-auto flex items-center gap-1 rounded-lg border bg-background p-1 text-xs">
          <Button
            aria-label="隐藏最深一层"
            disabled={depthLimit <= 0}
            onClick={() => setDepthLimit((current) => Math.max(0, current - 1))}
            size="xs"
            variant="ghost"
          >
            收起一层
          </Button>
          <span className="px-1 text-muted-foreground">0–{depthLimit} 层</span>
          <Button
            aria-label="显示下一层"
            disabled={depthLimit >= maxDepth}
            onClick={() =>
              setDepthLimit((current) => Math.min(maxDepth, current + 1))
            }
            size="xs"
            variant="ghost"
          >
            展开一层
          </Button>
        </div>
      </div>
      <div className="grid gap-5 xl:grid-cols-[minmax(0,1fr)_300px]">
        <KnowledgeGraph
          edges={capabilityEdges}
          layout="tree"
          maxDepth={depthLimit}
          maximumZoom={3}
          minimumZoom={0.2}
          nodes={capabilityNodes}
          onSelect={(node) => setSelectedId(node.id)}
          rootEmphasis
          selectedId={selectedId}
          showZoomControls
          title={translateUi("能力成长图谱", "Learning growth graph")}
        />
        <Surface className="p-5">
          <SectionHeading
            title={selected ? `能力节点 · ${selected.label}` : "能力节点"}
          />
          <div className="mt-4 space-y-4">
            {selectedId && learningState.isPending ? (
              <div className="rounded-xl bg-muted/40 p-4 text-xs text-muted-foreground">
                正在读取学习状态…
              </div>
            ) : isLearningStateMissing ? (
              <div className="rounded-xl bg-muted/40 p-4">
                <p className="text-xs text-muted-foreground">掌握度</p>
                <div className="mt-1">
                  <GrowthStars value={selected?.mastery_stars ?? 0} />
                </div>
                <p className="mt-2 text-xs leading-5 text-muted-foreground">
                  掌握度待评估
                </p>
                {selected && (
                  <Button asChild className="mt-2" size="sm">
                    <Link to={`/w/${workspaceId}/practice?tab=free&node=${encodeURIComponent(selected.node_id)}`}>开始测评</Link>
                  </Button>
                )}
              </div>
            ) : learningState.data ? (
              <>
                <div className="rounded-xl bg-muted/40 p-4">
                  <div className="flex items-center justify-between gap-2">
                    <p className="text-xs text-muted-foreground">掌握度</p>
                    <Badge variant="secondary">
                      {LEARNING_STATUS_LABEL[learningState.data.status] ??
                        learningState.data.status}
                    </Badge>
                  </div>
                  <div className="mt-2 flex items-center gap-3">
                    <Progress
                      className="flex-1"
                      value={Math.round(learningState.data.mastery_score * 100)}
                    />
                    <span className="font-mono text-sm text-primary">
                      {Math.round(learningState.data.mastery_score * 100)}%
                    </span>
                  </div>
                  <p className="mt-2 text-xs text-muted-foreground">
                    置信度 {Math.round(learningState.data.confidence * 100)}% ·{" "}
                    {learningState.data.evidence_count} 条证据
                  </p>
                </div>
                {learningState.data.misconceptions.length > 0 && (
                  <div>
                    <p className="text-sm font-medium">误区记录</p>
                    <ul className="mt-2 space-y-1">
                      {learningState.data.misconceptions.map((m) => (
                        <li
                          key={m.evidence_id}
                          className="text-xs leading-5 text-muted-foreground"
                        >
                          {m.summary}
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
                {learningState.data.next_review_at && (
                  <p className="text-xs text-muted-foreground">
                    下次复习：
                    {new Date(learningState.data.next_review_at).toLocaleDateString()}
                  </p>
                )}
              </>
            ) : selectedId ? (
              <div className="rounded-xl bg-muted/40 p-4 text-xs text-muted-foreground">
                学习状态读取失败，请稍后重试。
              </div>
            ) : (
              <div className="rounded-xl bg-muted/40 p-4 text-xs text-muted-foreground">
                选择能力节点后查看掌握度。
              </div>
            )}
            <div className="grid grid-cols-2 gap-2">
              <Button asChild size="sm" variant="outline">
                <Link to={`/w/${workspaceId}/evidence/review`}>
                  <Eye className="size-4" />
                  查看证据
                </Link>
              </Button>
              <Button asChild size="sm" variant="outline">
                <Link to={`/w/${workspaceId}/practice`}>
                  <ListChecks className="size-4" />
                  {translateUi("生成练习", "Generate exercise")}
                </Link>
              </Button>
              <Button
                disabled={!selected}
                onClick={() => setAlignmentOpen(true)}
                size="sm"
                variant="outline"
              >
                <Target className="size-4" />
                目标对齐
              </Button>
              <Button
                disabled={report.isPending || !mastery.data.length}
                onClick={() => report.mutate()}
                size="sm"
                variant="outline"
              >
                <Download className="size-4" />
                {report.isPending ? "生成中…" : "能力报告"}
              </Button>
            </div>
          </div>
        </Surface>
      </div>
      <Surface className="p-5">
        <SectionHeading title="能力图谱图例" />
        <div className="mt-4 grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
          {[
            [Network, "成长星级", "节点里程碑，只增不减"],
            [Route, "可提取性", "随复习和时间变化"],
            [FileText, "证据状态", "小盾牌与状态文字"],
            [Focus, "关注状态", "重复追问显示聚焦"],
          ].map(([Icon, title, text]) => {
            const Comp = Icon as typeof Network;
            return (
              <div className="rounded-xl border p-3" key={String(title)}>
                <Comp className="size-4 text-primary" />
                <p className="mt-2 text-sm font-medium">{String(title)}</p>
                <p className="mt-1 text-xs text-muted-foreground">
                  {String(text)}
                </p>
              </div>
            );
          })}
        </div>
      </Surface>
      <Dialog onOpenChange={setAlignmentOpen} open={alignmentOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              {selected ? `“${selected.label}”的目标对齐` : "目标对齐"}
            </DialogTitle>
            <DialogDescription>
              展示该规范概念在当前工作区可访问 Goal 与图谱中的真实出现位置。
            </DialogDescription>
          </DialogHeader>
          {alignment.isPending ? (
            <LoadingState label="正在查询目标关联…" />
          ) : null}
          {alignment.isError ? (
            <ErrorState
              message={alignment.error.message}
              onRetry={() => void alignment.refetch()}
            />
          ) : null}
          {alignment.data ? (
            <div className="space-y-4">
              <p className="text-sm leading-6 text-muted-foreground">
                {alignment.data.explanation}
              </p>
              {alignment.data.occurrences.length ? (
                <div className="space-y-2">
                  {alignment.data.occurrences.map((item) => (
                    <Link
                      className="block rounded-xl border p-3 transition-colors hover:border-primary hover:bg-primary/[.025]"
                      key={`${item.goal_id}:${item.graph_id}`}
                      onClick={() => setAlignmentOpen(false)}
                      to={`/w/${encodeURIComponent(workspaceId)}/graphs/${encodeURIComponent(item.graph_id)}`}
                    >
                      <p className="text-sm font-semibold">{item.goal_title}</p>
                      <p className="mt-1 text-xs text-muted-foreground">
                        {item.graph_title} · {item.graph_status}
                      </p>
                    </Link>
                  ))}
                </div>
              ) : (
                <p className="rounded-xl border border-dashed p-4 text-sm text-muted-foreground">
                  当前没有关联目标。
                </p>
              )}
            </div>
          ) : null}
        </DialogContent>
      </Dialog>
    </PageFrame>
  );
}
