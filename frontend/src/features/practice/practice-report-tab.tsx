import { tx as translateUi, useI18n as useUiLocale } from '@/lib/i18n'
import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate } from "react-router-dom";
import { createPracticeSession, getPracticeLearningReport } from "@/api";
import { ErrorState, Surface } from "@/components/shared/page-elements";
import { Skeleton } from "@/components/ui/skeleton";
import { Button } from "@/components/ui/button";
import { useAuth } from "@/features/auth/auth-context-value";
import { toast } from "@/lib/notifications";
import { workspaceQueryKey } from "@/lib/query-keys";
import type { PracticeOverview, PracticeWindow } from "@/types/practice";
import {
  GraphNodeLink,
  PracticeActivityList,
  PracticeDeltaBadge,
  PracticeTrendChart,
  RecentResultDots,
} from "./practice-shared";
import { formatDateTime, percent } from "./practice-format";

const WINDOWS = [
  ["7d", "近 7 天"],
  ["30d", "近 30 天"],
  ["all", "全部"],
] as const;

export function PracticeReportTab({
  overview,
}: {
  overview?: PracticeOverview;
}) {
  useUiLocale();
  const { workspaceId = "" } = useAuth();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [window, setWindow] = useState<PracticeWindow>("7d");
  const report = useQuery({
    queryKey: workspaceQueryKey(workspaceId, "practice-learning-report", {
      window,
    }),
    queryFn: () => getPracticeLearningReport(window),
  });
  const practiseNode = useMutation({
    mutationFn: (nodeId: string) =>
      createPracticeSession({ mode: "node", node_ids: [nodeId], count: 5 }),
    onSuccess: (view) => {
      void queryClient.invalidateQueries({
        queryKey: workspaceQueryKey(workspaceId, "practice-overview"),
      });
      navigate(`/w/${workspaceId}/practice/session/${view.session.id}`);
    },
    onError: (error) =>
      toast.error(error instanceof Error ? error.message : "无法开始练习"),
  });
  const data = report.data;
  const hasTrend =
    (data?.trend.filter(
      (day) => day.first_try_accuracy != null || day.final_accuracy != null,
    ).length ?? 0) >= 2;
  const recent = overview?.recent_session;
  const recall = data?.delayed_recall;
  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="practice-heading">学习概览</h2>
        <div
          className="flex flex-wrap gap-1"
          role="group"
          aria-label="报告时间范围"
        >
          {WINDOWS.map(([id, label]) => (
            <Button
              aria-pressed={window === id}
              key={id}
              onClick={() => setWindow(id)}
              size="sm"
              variant={window === id ? "secondary" : "ghost"}
            >
              {label}
            </Button>
          ))}
        </div>
      </div>
      {report.isPending ? (
        <Skeleton className="h-28 w-full" />
      ) : report.isError ? (
        <ErrorState
          message={report.error.message}
          onRetry={() => void report.refetch()}
        />
      ) : data ? (
        <>
          <Surface className="practice-panel space-y-3">
            <dl className="practice-metrics">
              {[
                ["练习题数", data.answered],
                ["首次正确率", percent(data.first_try_accuracy)],
                ["最终正确率", percent(data.final_accuracy)],
                ["练习时长", data.answered ? `${data.minutes} 分钟` : "—"],
                ["练习会话", data.sessions],
              ].map(([label, value]) => (
                <div key={label}>
                  <dt>{label}</dt>
                  <dd>
                    <strong>{value}</strong>
                  </dd>
                </div>
              ))}
            </dl>
            {window === "7d" &&
            overview?.stats.first_try_accuracy_delta_7d != null ? (
              <p className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                首次正确率较上一个 7 天{" "}
                <PracticeDeltaBadge
                  delta={overview.stats.first_try_accuracy_delta_7d}
                />
              </p>
            ) : null}
            {data.answered ? (
              <p className="text-xs text-muted-foreground">
                练习题数按作答记录计（含重试）；首次正确率只计首次作答。
              </p>
            ) : null}
            <p className="border-t pt-3 text-xs text-muted-foreground">
              全局知识点状态（不随时间范围变化）：已巩固{" "}
              {data.consolidated_node_count} 个 · 需关注{" "}
              {data.attention_node_count} {translateUi("个", " items")}
            </p>
          </Surface>
          {hasTrend ? (
            <Surface className="practice-panel space-y-3">
              <h2 className="practice-heading">正确率趋势</h2>
              <PracticeTrendChart points={data.trend} />
            </Surface>
          ) : (
            <p className="border-b pb-3 text-sm text-muted-foreground">
              {data.answered
                ? "暂不足两个有正确率数据的日期，累计更多记录后显示趋势。"
                : "该时间范围内暂无练习记录。完成练习后可在此查看表现。"}
            </p>
          )}
          <div className={data.nodes.length ? "practice-split" : "grid gap-5"}>
            {data.nodes.length ? (
              <section className="min-w-0">
                <h2 className="practice-heading mb-2">知识点表现</h2>
                <ul className="divide-y border-y">
                  {data.nodes.map((node) => (
                    <li
                      className="space-y-2 py-3 break-words"
                      key={node.node_id}
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="min-w-0">
                          <p className="text-sm font-medium">{node.label}</p>
                          <p className="text-xs text-muted-foreground">
                            首次 {percent(node.first_try_accuracy)} · 最终{" "}
                            {percent(node.final_accuracy)} · 作答{" "}
                            {node.answered} 题 · {node.status_label}
                          </p>
                        </div>
                        <div className="flex flex-wrap items-center gap-2">
                          <RecentResultDots results={node.recent_results} />
                          <GraphNodeLink
                            graphId={node.graph_id}
                            label="查看图谱"
                            nodeId={node.node_id}
                            workspaceId={workspaceId}
                          />
                          <Button
                            disabled={practiseNode.isPending}
                            onClick={() => practiseNode.mutate(node.node_id)}
                            size="sm"
                            variant="outline"
                          >
                            练习此节点
                          </Button>
                        </div>
                      </div>
                      {node.misconceptions.length ? (
                        <ul className="practice-caution space-y-1 text-xs">
                          {node.misconceptions.map((item) => (
                            <li key={item}>误区：{item}</li>
                          ))}
                        </ul>
                      ) : null}
                    </li>
                  ))}
                </ul>
              </section>
            ) : null}
            <div className="min-w-0 space-y-5">
              <section className="space-y-2">
                <h2 className="practice-heading">最近学习活动</h2>
                {recent ? (
                  <div className="flex flex-wrap items-center justify-between gap-2 border-b pb-2">
                    <p className="text-xs text-muted-foreground">
                      最近完成：
                      {formatDateTime(recent.completed_at ?? recent.created_at)}{" "}
                      · {recent.completed_question_count} 题 · 首次{" "}
                      {percent(recent.first_try_accuracy)}
                    </p>
                    <Button asChild size="sm" variant="outline">
                      <Link
                        to={`/w/${workspaceId}/practice/report/${recent.id}`}
                      >
                        查看最近一次报告
                      </Link>
                    </Button>
                  </div>
                ) : null}
                <p className="text-xs text-muted-foreground">
                  学习日历 · 最近 30 天，不随报告范围变化
                </p>
                <PracticeActivityList points={data.calendar} />
              </section>
              <section className="space-y-2 border-t pt-3">
                <h2 className="practice-heading">延迟回忆</h2>
                {recall?.available ? (
                  <>
                    <dl className="practice-metrics">
                      <div>
                        <dt>24 小时后</dt>
                        <dd>
                          <strong>{percent(recall.recall_24h)}</strong>
                        </dd>
                      </div>
                      <div>
                        <dt>7 天后</dt>
                        <dd>
                          <strong>{percent(recall.recall_7d)}</strong>
                        </dd>
                      </div>
                    </dl>
                    <p className="text-xs text-muted-foreground">
                      样本：{recall.sample_size} 次跨天复习
                    </p>
                  </>
                ) : (
                  <p className="text-xs text-muted-foreground">
                    {recall?.reason || "暂无足够的跨天复习记录。"}
                  </p>
                )}
              </section>
            </div>
          </div>
        </>
      ) : null}
    </div>
  );
}
