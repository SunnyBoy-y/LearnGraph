import { tx as translateUi, useI18n as useUiLocale } from '@/lib/i18n'
import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { BookOpen, Play, RefreshCw } from "lucide-react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import {
  createPracticeSession,
  getPracticeOverview,
  getWrongBook,
  listGraphs,
} from "@/api";
import { ApiError } from "@/api/client";
import {
  ErrorState,
  PageFrame,
  PageIntro,
  Surface,
} from "@/components/shared/page-elements";
import { Button } from "@/components/ui/button";
import { Progress } from "@/components/ui/progress";
import { Skeleton } from "@/components/ui/skeleton";
import { useAuth } from "@/features/auth/auth-context-value";
import { toast } from "@/lib/notifications";
import { workspaceQueryKey } from "@/lib/query-keys";
import type { PracticeOverview } from "@/types/practice";
import { PracticeFreeTab } from "./practice-free-tab";
import { PracticeReportTab } from "./practice-report-tab";
import { PracticeWrongBookTab } from "./practice-wrong-book-tab";
import {
  GraphNodeLink,
  PRACTICE_MODEL_ERROR_CODES,
  PracticeCalendarDialog,
  PracticeModelSettingLink,
} from "./practice-shared";
import "./practice-center.css";

const TABS = [
  { id: "today", label: "今日练习" },
  { id: "free", label: "自由练习" },
  { id: "wrong", label: "错题本" },
  { id: "report", label: "练习统计" },
] as const;

function TodayPractice({
  data,
  workspaceId,
  refresh,
  fetching,
}: {
  data: PracticeOverview;
  workspaceId: string;
  refresh: () => void;
  fetching: boolean;
}) {
  useUiLocale();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [startError, setStartError] = useState<{
    message: string;
    model: boolean;
  }>();
  const start = useMutation({
    mutationFn: () =>
      createPracticeSession({ mode: "scheduled", question_type: "mixed" }),
    onSuccess: (view) => {
      void queryClient.invalidateQueries({
        queryKey: workspaceQueryKey(workspaceId, "practice-overview"),
      });
      navigate(`/w/${workspaceId}/practice/session/${view.session.id}`);
    },
    onError: (error) => {
      const message = error instanceof Error ? error.message : "无法开始练习";
      setStartError({
        message,
        model:
          error instanceof ApiError &&
          PRACTICE_MODEL_ERROR_CODES.has(error.code),
      });
      toast.error(message);
    },
  });
  const graphs = useQuery({
    queryKey: workspaceQueryKey(workspaceId, "graphs"),
    queryFn: listGraphs,
  });
  const graphTitles = new Map(
    graphs.data?.map((graph) => [graph.id, graph.title]),
  );
  const plan = data.today_plan;
  const active = data.today_active_session;
  const completed = active ? null : data.today_completed_session;
  const history =
    data.active_session?.id !== active?.id ? data.active_session : null;
  const session = active ?? completed;
  const remaining = active
    ? Math.max(
        0,
        active.planned_question_count - active.completed_question_count,
      )
    : 0;
  const modelBlocked =
    plan.model_setting_required || plan.provider_available === false;
  const blocked = plan.mode !== "empty" && !plan.items.length;
  const focusById = new Map(
    data.focus_nodes.map((item) => [item.node_id, item]),
  );
  const unmatchedFocus = data.focus_nodes.filter(
    (item) => !plan.node_ids.includes(item.node_id),
  );
  const base = `/w/${workspaceId}/practice`;

  return (
    <div className="flex flex-col gap-5">
      <Surface className="practice-panel space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
          <span>
            今日任务 ·{" "}
            {active
              ? translateUi("进行中", "In progress")
              : completed
                ? translateUi("已完成", "Completed")
                : plan.items.length
                  ? translateUi("未开始", "Not started")
                  : "暂无可练任务"}
          </span>
          {session ? (
            <span className="tabular-nums">
              {session.completed_question_count} /{" "}
              {session.planned_question_count} {translateUi("题", " question")}
            </span>
          ) : null}
        </div>
        <h2 className="text-xl font-semibold tracking-tight">
          {active
            ? "继续今天的练习"
            : completed
              ? "今天的练习已完成"
              : blocked
                ? "今天暂时无法开始练习"
                : plan.items.length
                  ? "开始今天的练习"
                  : "今天没有必须复习的内容"}
        </h2>
        <p className="text-sm text-muted-foreground">
          {active
            ? `还剩 ${remaining} 道题`
            : completed
              ? `已作答 ${completed.completed_question_count} 道题`
              : blocked
                ? plan.message || "计划中的知识点暂无可用题目。"
                : plan.items.length
                  ? `${plan.question_count} 道题 · 约 ${plan.estimated_minutes} 分钟`
                  : "你仍可选择知识点自由练习。"}
        </p>
        {active && active.planned_question_count > 0 ? (
          <Progress
            aria-label="今日练习进度"
            className="h-2 max-w-[360px]"
            value={Math.min(
              100,
              Math.round(
                (active.completed_question_count / active.planned_question_count) * 100,
              ),
            )}
          />
        ) : null}
        <div className="flex flex-wrap items-center gap-2">
          {session ? (
            <Button asChild>
              <Link
                to={`${base}/${active ? "session" : "report"}/${session.id}`}
              >
                {active ? "继续练习" : "查看结果"}
              </Link>
            </Button>
          ) : plan.items.length ? (
            <Button
              disabled={start.isPending}
              onClick={() => {
                setStartError(undefined);
                start.mutate();
              }}
            >
              <Play className="size-4" />
              {start.isPending ? "正在准备题目…" : "开始今日练习"}
            </Button>
          ) : (
            <Button asChild>
              <Link to="?tab=free">去自由练习</Link>
            </Button>
          )}
          {blocked && !session && modelBlocked ? (
            <PracticeModelSettingLink workspaceId={workspaceId} />
          ) : null}
          {blocked && !session && plan.provider_available === false ? (
            <Button asChild size="sm" variant="outline">
              <Link to="../settings/providers">配置远程模型</Link>
            </Button>
          ) : null}
        </div>
        {startError ? (
          <div
            role="alert"
            className="text-sm text-amber-700 dark:text-amber-300"
          >
            {startError.message}
            {startError.model ? (
              <PracticeModelSettingLink
                className="ml-2"
                workspaceId={workspaceId}
              />
            ) : null}
          </div>
        ) : null}
      </Surface>

      {history ? (
        <div className="flex flex-wrap items-center justify-between gap-2 text-sm text-muted-foreground">
          <span>
            另有未完成的练习：{history.title || translateUi("练习", "Practice")}（
            {history.completed_question_count}/{history.planned_question_count}{" "}
            题）
          </span>
          <Button asChild size="sm" variant="ghost">
            <Link to={`${base}/session/${history.id}`}>继续这份练习</Link>
          </Button>
        </div>
      ) : null}

      <dl className="practice-metrics">
        {[
          ["今日安排", plan.node_count, "个知识点"],
          ["待复习池", data.stats.due_node_count, "个已到期"],
          ["薄弱知识点", data.stats.weak_node_count, "个掌握较低"],
        ].map(([label, value, unit]) => (
          <div key={label}>
            <dt>{label}</dt>
            <dd>
              <strong>{value}</strong> {unit}
            </dd>
          </div>
        ))}
      </dl>
      <section aria-label="今日练习安排">
        <header className="flex flex-wrap items-center justify-between gap-2 pb-2">
          <h2 className="practice-heading">今日练习安排</h2>
          <div className="flex flex-wrap items-center gap-2">
            {plan.items.length && session ? (
              <span className="text-xs text-muted-foreground">
                {plan.question_count} 题 · 约 {plan.estimated_minutes} {translateUi("分钟", " minutes")}
              </span>
            ) : null}
            <Button
              disabled={fetching}
              onClick={refresh}
              size="sm"
              variant="ghost"
            >
              <RefreshCw className="size-3.5" />
              刷新计划
            </Button>
          </div>
        </header>
        {session ? (
          <p className="mb-2 text-xs text-muted-foreground">
            以下是当前排期；已生成的题目以练习会话为准。
          </p>
        ) : null}
        {plan.items.length ? (
          <ul className="divide-y border-y">
            {plan.items.map((item) => (
              <li className="practice-row" key={item.node_id}>
                <BookOpen
                  aria-hidden="true"
                  className="size-4 shrink-0 text-muted-foreground"
                />
                <div className="min-w-0 flex-1 break-words">
                  <p className="text-sm font-medium">{item.label}</p>
                  <p className="text-xs text-muted-foreground">
                    {graphTitles.get(item.graph_id ?? "") ?? "所属图谱未显示"} ·{" "}
                    {item.planned_questions} {translateUi("题", " question")}
                    {item.detail ? ` · ${item.detail}` : ""}
                  </p>
                  {item.weak_mastery && item.reason_code !== "weak_mastery" ? (
                    <p className="practice-caution text-xs">掌握度较低</p>
                  ) : null}
                </div>
                <span className="text-xs text-muted-foreground">
                  {item.reason}
                </span>
                {focusById.has(item.node_id) ? (
                  <Button asChild size="xs" variant="outline">
                    <Link
                      to={`?tab=free&node=${encodeURIComponent(item.node_id)}`}
                    >
                      重点复习
                    </Link>
                  </Button>
                ) : null}
                <GraphNodeLink
                  graphId={item.graph_id}
                  label={translateUi("图谱", "Graph")}
                  nodeId={item.node_id}
                  workspaceId={workspaceId}
                />
              </li>
            ))}
          </ul>
        ) : (
          <p className="border-t py-3 text-sm text-muted-foreground">
            暂无可练的知识点。
          </p>
        )}
        {plan.items.length && plan.message ? (
          <p className="mt-3 text-xs text-muted-foreground">{plan.message}</p>
        ) : null}
        {plan.skipped_nodes.length ? (
          <details className="mt-3 text-sm text-muted-foreground">
            <summary className="cursor-pointer">
              {plan.skipped_nodes.length} 个知识点本次无法出题
            </summary>
            <ul className="mt-2 space-y-1 text-xs">
              {plan.skipped_nodes.map((item) => (
                <li key={item.node_id}>
                  {item.label}：{item.detail}
                </li>
              ))}
            </ul>
            {modelBlocked ? (
              <PracticeModelSettingLink
                className="mt-2"
                workspaceId={workspaceId}
              />
            ) : null}
          </details>
        ) : null}
      </section>
      {unmatchedFocus.length ? (
        <section>
          <h2 className="practice-heading mb-2">重点复习</h2>
          <ul className="flex flex-wrap gap-2">
            {unmatchedFocus.map((item) => (
              <li key={item.node_id}>
                <Button asChild size="sm" variant="outline">
                  <Link
                    to={`?tab=free&node=${encodeURIComponent(item.node_id)}`}
                  >
                    {item.label}
                  </Link>
                </Button>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
      <div className="flex flex-wrap gap-2">
        <Button asChild size="sm" variant="ghost">
          <Link to={`/w/${workspaceId}/graphs`}>按图谱练习</Link>
        </Button>
        <Button asChild size="sm" variant="ghost">
          <Link to="?tab=free&material=1">从参考资料出题</Link>
        </Button>
      </div>
    </div>
  );
}

export function PracticeCenterPage() {
  const { workspaceId = "" } = useAuth();
  const [params] = useSearchParams();
  const tab = TABS.find((item) => item.id === params.get("tab"))?.id ?? "today";
  const overview = useQuery({
    queryKey: workspaceQueryKey(workspaceId, "practice-overview"),
    queryFn: getPracticeOverview,
    enabled: tab === "today" || tab === "report",
  });
  const wrongBook = useQuery({
    queryKey: workspaceQueryKey(workspaceId, "practice-wrong-book"),
    queryFn: getWrongBook,
    enabled: false,
  });
  return (
    <PageFrame className="practice-frame">
      <PageIntro
        title="复习与练习中心"
        actions={<PracticeCalendarDialog workspaceId={workspaceId} />}
      />
      <nav aria-label="练习中心分区" className="practice-tabs">
        {TABS.map((item) => (
          <Link
            aria-current={tab === item.id ? "page" : undefined}
            key={item.id}
            to={`?tab=${item.id}`}
          >
            {item.label}
            {item.id === "wrong" && !!wrongBook.data?.total_wrong_questions ? (
              <span> · {wrongBook.data.total_wrong_questions}</span>
            ) : null}
          </Link>
        ))}
      </nav>
      {tab === "today" ? (
        overview.data ? (
          <TodayPractice
            data={overview.data}
            workspaceId={workspaceId}
            fetching={overview.isFetching}
            refresh={() => void overview.refetch()}
          />
        ) : overview.isError ? (
          <ErrorState
            message={overview.error.message}
            onRetry={() => void overview.refetch()}
          />
        ) : (
          <Skeleton className="h-36 w-full" />
        )
      ) : null}
      {tab === "free" ? <PracticeFreeTab /> : null}
      {tab === "wrong" ? <PracticeWrongBookTab /> : null}
      {tab === "report" ? <PracticeReportTab overview={overview.data} /> : null}
    </PageFrame>
  );
}
