import { tx as translateUi, useI18n as useUiLocale } from '@/lib/i18n';
import { useEffect, useMemo, useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { ArrowRight, Sparkles, Split } from "lucide-react";
import { useNavigate, useParams, useSearchParams } from "react-router-dom";
import { toast } from '@/lib/notifications';
import { createSession, getGraph, listGraphs, studyMultipleNodes } from "@/api";
import { workspaceQueryKey } from "@/lib/query-keys";
import {
  ErrorState,
  LoadingState,
  PageFrame,
  PageIntro,
  SectionHeading,
  StatePill,
  Surface,
} from "@/components/shared/page-elements";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import type { MultiNodeStudyResponse } from "@/types/graphs";
import { graphRelationLabel } from "./graph-workspace-model";

export function JointStudyPage() {
  useUiLocale();
  const { workspaceId = "" } = useParams();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const graphs = useQuery({
    queryKey: workspaceQueryKey(workspaceId, "graphs"),
    queryFn: listGraphs,
  });
  const requestedGraphId = searchParams.get("graphId") ?? "";
  const requestedNodeIds = useMemo(
    () =>
      (searchParams.get("nodeIds") ?? "")
        .split(",")
        .map((id) => id.trim())
        .filter(Boolean)
        .filter((id, index, values) => values.indexOf(id) === index)
        .slice(0, 8),
    [searchParams],
  );
  const [graphId, setGraphId] = useState(requestedGraphId);
  const resolvedGraphId = graphId || graphs.data?.[0]?.id || "";
  const graph = useQuery({
    queryKey: workspaceQueryKey(workspaceId, "graph", resolvedGraphId),
    queryFn: () => getGraph(resolvedGraphId),
    enabled: Boolean(resolvedGraphId),
  });
  const [selected, setSelected] = useState<string[]>(requestedNodeIds);
  useEffect(() => {
    if (!graph.data) return;
    const validIds = new Set(graph.data.nodes.map((node) => node.id));
    setSelected((current) => {
      const retained = current.filter((id) => validIds.has(id)).slice(0, 8);
      if (retained.length) return retained;
      const requested = requestedNodeIds
        .filter((id) => validIds.has(id))
        .slice(0, 8);
      return requested.length
        ? requested
        : graph.data.nodes.slice(0, 3).map((node) => node.id);
    });
  }, [graph.data, requestedNodeIds]);
  const [storedResult, setResult] = useState<{key: string; data: MultiNodeStudyResponse} | null>(null);
  const selectedKey = selected.join(",");
  const selectionKey = JSON.stringify([resolvedGraphId, selected]);
  const result = storedResult?.key === selectionKey ? storedResult.data : null;
  useEffect(() => setResult(null), [resolvedGraphId, selectedKey]);
  const study = useMutation({
    mutationFn: (snapshot: {graphId: string; nodeIds: string[]; key: string}) =>
      studyMultipleNodes(snapshot.graphId, { node_ids: snapshot.nodeIds }),
    onSuccess: (data, snapshot) => setResult({key: snapshot.key, data}),
    onError: (error) => toast.error(error),
  });
  const startSession = useMutation({
    mutationFn: async () => {
      const nodeIds = [...selected];
      if (!result?.related || nodeIds.length < 2) throw new Error("请先判断当前所选节点的关联。");
      const graphId = resolvedGraphId;
      const prompt = result.next_actions.join("；") || `请联合讲解：${graph.data?.nodes.filter(node => nodeIds.includes(node.id)).map(node => node.label).join("、")}`;
      const session = await createSession({title: `${graph.data?.title ?? "联合"}学习`, graph_id: graphId});
      return {session, graphId, nodeIds, prompt};
    },
    onSuccess: ({session, graphId, nodeIds, prompt}) => navigate(`/w/${workspaceId}/chat/${session.id}`, {
      state: {pendingPrompt: prompt, learningNode: {graphId, nodeIds}},
    }),
    onError: (error: Error) => toast.error(error, { errorSummary: "无法进入联合讲解" }),
  });
  const splitSessions = useMutation({
    mutationFn: () =>
      Promise.all(
        selectedNodes.map((node) =>
          createSession({
            title: `${node.label} · 独立学习`,
            graph_id: resolvedGraphId,
          }),
        ),
      ),
    onSuccess: (sessions) => {
      const first = sessions[0];
      const firstNode = selectedNodes[0];
      toast.success(`已创建 ${sessions.length} 个独立会话`);
      if (first && firstNode) {
        navigate(`/w/${workspaceId}/chat/${first.id}`, {
          state: {
            pendingPrompt: `请单独讲解“${firstNode.label}”，不要强行关联其他节点。`,
            learningNode: { graphId: resolvedGraphId, nodeId: firstNode.id },
          },
        });
      }
    },
    onError: (error) => toast.error(error),
  });
  if (!resolvedGraphId) {
    if (graphs.isPending) return <PageFrame><LoadingState /></PageFrame>;
    if (graphs.isError) return <PageFrame><ErrorState message={graphs.error.message} onRetry={() => void graphs.refetch()} /></PageFrame>;
    return <PageFrame><p>还没有可用于联合学习的图谱。</p><Button onClick={() => navigate(`/w/${workspaceId}/graphs`)}>前往图谱书架</Button></PageFrame>;
  }
  if (graph.isPending)
    return (
      <PageFrame>
        <LoadingState />
      </PageFrame>
    );
  if (graph.isError)
    return (
      <PageFrame>
        <ErrorState message={graph.error.message} onRetry={() => void graph.refetch()} />
      </PageFrame>
    );
  const selectedNodes = graph.data.nodes.filter((node) =>
    selected.includes(node.id),
  );
  const rationale = result?.rationale ?? "尚未运行模型关联判断。";
  return (
    <PageFrame>
      <PageIntro
        actions={
          <Button
            disabled={selected.length < 2 || study.isPending}
            onClick={() => study.mutate({graphId: resolvedGraphId, nodeIds: [...selected], key: selectionKey})}
          >
            <Sparkles className="size-4" />
            {study.isPending ? "正在判断…" : "重新判断关联"}
          </Button>
        }
        description="先判断有关联、弱关联或无直接关联；无关联时不会强行编造联合讲解。"
        eyebrow="Joint learning"
        title="多节点联合学习"
      />
      <Surface className="p-5">
        <Select
          disabled={startSession.isPending || splitSessions.isPending}
          onValueChange={(value) => {
            setGraphId(value);
            setSelected([]);
            setResult(null);
          }}
          value={resolvedGraphId}
        >
          <SelectTrigger className="mb-4">
            <SelectValue placeholder="选择图谱" />
          </SelectTrigger>
          <SelectContent>
            {graphs.data?.map((item) => (
              <SelectItem key={item.id} value={item.id}>
                {item.title}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <SectionHeading description="选择 2～8 个节点" title="已选择节点" />
        <div className="mt-4 flex flex-wrap gap-2">
          {graph.data.nodes.map((node) => {
            const checked = selected.includes(node.id);
            return (
              <label
                className={
                  checked
                    ? "flex cursor-pointer items-center gap-2 rounded-full border border-primary bg-primary/5 px-3 py-2 text-xs text-primary"
                    : "flex cursor-pointer items-center gap-2 rounded-full border px-3 py-2 text-xs text-muted-foreground"
                }
                key={node.id}
              >
                <Checkbox
                  checked={checked}
                  disabled={startSession.isPending || splitSessions.isPending || (!checked && selected.length >= 8)}
                  onCheckedChange={() => {
                    setResult(null);
                    setSelected((current) => {
                      if (checked)
                        return current.filter((id) => id !== node.id);
                      if (current.length >= 8) {
                        toast.warning("联合学习最多选择 8 个节点");
                        return current;
                      }
                      return [...current, node.id];
                    });
                  }}
                />
                {node.label}
              </label>
            );
          })}
        </div>
      </Surface>
      <div className="grid gap-5 xl:grid-cols-[1fr_300px]">
        <div className="space-y-5">
          <Surface className="p-5">
            <div className="flex flex-wrap items-center gap-2">
              <StatePill
                label={result?.relationship ?? "待判断"}
                status={result?.related ? "approved" : "pending"}
              />
              {result ? (
                <>
                  <Badge variant="secondary">Provider：{result.provider}</Badge>
                  <Badge variant="secondary">图谱修订 v{result.graph_revision}</Badge>
                  <Badge variant="secondary">仅使用图结构</Badge>
                </>
              ) : null}
              <Badge variant="secondary">禁止强行关联：开启</Badge>
            </div>
            <h2 className="mt-4 text-base font-semibold">关联判断</h2>
            <p className="mt-2 text-sm leading-7 text-muted-foreground">
              {rationale}
            </p>
            {result ? (
              <div className="mt-4 grid gap-3 border-t pt-4 md:grid-cols-2">
                <div>
                  <p className="text-xs font-medium">所选节点间关系</p>
                  <ul className="mt-2 space-y-1 text-xs text-muted-foreground">
                    {result.selected_edges.length ? (
                      result.selected_edges.map((edge) => (
                        <li key={edge.edge_id}>
                          · {selectedNodes.find((node) => node.id === edge.source_node_id)?.label ?? edge.source_node_id}
                          {" → "}
                          {selectedNodes.find((node) => node.id === edge.target_node_id)?.label ?? edge.target_node_id}
                          {" · "}{graphRelationLabel(edge.relation)}
                        </li>
                      ))
                    ) : (
                      <li>没有持久化的直接边。</li>
                    )}
                  </ul>
                </div>
                <div>
                  <p className="text-xs font-medium">共同前置</p>
                  <ul className="mt-2 space-y-1 text-xs text-muted-foreground">
                    {result.shared_prerequisites.length ? (
                      result.shared_prerequisites.map((item) => (
                        <li key={item.node_id}>· {item.label}</li>
                      ))
                    ) : (
                      <li>没有共同指向两个以上所选节点的前置。</li>
                    )}
                  </ul>
                </div>
              </div>
            ) : null}
          </Surface>
          <Surface className="overflow-hidden">
            <div className="border-b p-4">
              <SectionHeading
                description="当前状态、建议动作和验收方式"
                title="联合学习对比"
              />
            </div>
            <div className="overflow-x-auto">
              <table className="w-full min-w-[680px] text-left text-sm">
                <thead className="bg-muted/45 text-xs text-muted-foreground">
                  <tr>
                    <th className="px-4 py-3">概念</th>
                    <th className="px-4 py-3">当前状态</th>
                    <th className="px-4 py-3">节点角色</th>
                    <th className="px-4 py-3">建议动作</th>
                    <th className="px-4 py-3">验收</th>
                  </tr>
                </thead>
                <tbody className="divide-y">
                  {selectedNodes.map((node) => (
                    <tr key={node.id}>
                      <td className="px-4 py-3 font-medium">{node.label}</td>
                      <td className="px-4 py-3">
                        <StatePill status={node.retrieval_state} />
                      </td>
                      <td className="px-4 py-3 text-muted-foreground">
                        {result?.roles[node.id] ?? "—"}
                      </td>
                      <td className="px-4 py-3">
                        {result
                          ? result.related
                            ? "参与联合任务"
                            : "建议独立处理"
                          : "—"}
                      </td>
                      <td className="px-4 py-3">
                        {result?.exercise_prompt ? "已生成综合练习" : "—"}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Surface>
        </div>
        <Surface className="p-5">
          <SectionHeading title="联合学习控制" />
          <div className="mt-4 space-y-4 text-sm">
            <div>
              <p className="font-medium">节点角色</p>
              <ul className="mt-2 space-y-1 text-xs leading-5 text-muted-foreground">
                {selectedNodes.map((node) => (
                  <li key={node.id}>
                    · {node.label}：{result?.roles[node.id] ?? "等待判断"}
                  </li>
                ))}
              </ul>
            </div>
            <div className="border-t pt-4">
              <p className="font-medium">输出绑定</p>
              <p className="mt-2 text-xs leading-5 text-muted-foreground">
                首条消息携带全部所选节点 ID；只有真实回答、练习或解释产出才进入证据分析。
              </p>
            </div>
            {result?.next_actions.length ? (
              <div className="border-t pt-4">
                <p className="font-medium">全局下一步</p>
                <ul className="mt-2 space-y-1 text-xs leading-5 text-muted-foreground">
                  {result.next_actions.map((action) => (
                    <li key={action}>· {action}</li>
                  ))}
                </ul>
              </div>
            ) : null}
            <Button
              className="w-full"
              disabled={!result?.related || selectedNodes.length < 2 || startSession.isPending || splitSessions.isPending}
              onClick={() => startSession.mutate()}
            >
              {startSession.isPending ? "正在进入…" : "进入联合讲解"}
              <ArrowRight className="size-4" />
            </Button>
            <Button
              className="w-full"
              disabled={selectedNodes.length < 2 || splitSessions.isPending}
              onClick={() => splitSessions.mutate()}
              variant="outline"
            >
              <Split className="size-4" />
              {splitSessions.isPending ? translateUi("创建中…", "Creating…") : "拆分独立会话"}
            </Button>
          </div>
        </Surface>
      </div>
    </PageFrame>
  );
}
