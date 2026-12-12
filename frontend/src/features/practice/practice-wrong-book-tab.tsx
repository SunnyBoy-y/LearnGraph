import { tx as translateUi, useI18n as useUiLocale } from '@/lib/i18n'
import { useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronDown, RotateCcw } from "lucide-react";
import { useNavigate } from "react-router-dom";
import { createPracticeSession, getWrongBook } from "@/api";
import { ClearableSearchInput } from "@/components/shared/clearable-search-input";
import { ErrorState, Surface } from "@/components/shared/page-elements";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { useAuth } from "@/features/auth/auth-context-value";
import { useListSelection } from "@/lib/list-selection";
import { toast } from "@/lib/notifications";
import { workspaceQueryKey } from "@/lib/query-keys";
import { errorTypeLabel, formatDateTime } from "./practice-format";
import { GraphNodeLink, RecentResultDots } from "./practice-shared";

export function PracticeWrongBookTab() {
  useUiLocale();
  const { workspaceId = "" } = useAuth();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [search, setSearch] = useState("");
  const [errorFilter, setErrorFilter] = useState("all");
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const book = useQuery({
    queryKey: workspaceQueryKey(workspaceId, "practice-wrong-book"),
    queryFn: getWrongBook,
  });
  const nodes = book.data?.nodes;
  const errorTypes = useMemo(
    () => [
      ...new Set(
        nodes?.flatMap((node) =>
          node.exercises.flatMap((exercise) =>
            exercise.error_type ? [exercise.error_type] : [],
          ),
        ),
      ),
    ],
    [nodes],
  );
  const filtered = useMemo(() => {
    const q = search.trim().toLocaleLowerCase();
    return (nodes ?? []).filter(
      (node) =>
        (errorFilter === "all" ||
          node.exercises.some(
            (exercise) => exercise.error_type === errorFilter,
          )) &&
        (!q ||
          [
            node.label,
            ...node.repeated_patterns,
            ...node.exercises.map((exercise) => exercise.prompt),
          ].some((text) => text.toLocaleLowerCase().includes(q))),
    );
  }, [nodes, errorFilter, search]);
  const visibleIds = useMemo(
    () => filtered.map((node) => node.node_id),
    [filtered],
  );
  const selection = useListSelection(visibleIds, { alwaysActive: true });
  const selectedIds = (nodes ?? [])
    .filter((node) => selection.selectedIds.has(node.node_id))
    .map((node) => node.node_id);
  const restart = useMutation({
    mutationFn: (ids: string[]) =>
      createPracticeSession({
        mode: "wrong_book",
        node_ids: ids,
        question_type: "mixed",
      }),
    onSuccess: (view) => {
      selection.clear();
      void queryClient.invalidateQueries({
        queryKey: workspaceQueryKey(workspaceId, "practice-overview"),
      });
      navigate(`/w/${workspaceId}/practice/session/${view.session.id}`);
    },
    onError: (error) =>
      toast.error(error instanceof Error ? error.message : "无法开始练习"),
  });
  if (book.isPending) return <Skeleton className="h-36 w-full" />;
  if (book.isError)
    return (
      <ErrorState
        message={book.error.message}
        onRetry={() => void book.refetch()}
      />
    );
  if (!book.data.nodes.length)
    return (
      <Surface className="practice-panel text-sm text-muted-foreground">
        错题本是空的。作答错误后会按知识点记录在这里。
      </Surface>
    );
  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-sm font-medium">
          {book.data.total_wrong_questions} 道历史错题 · {book.data.node_count}{" "}
          个知识点
        </p>
        <Button
          onClick={() => void book.refetch()}
          disabled={book.isFetching}
          size="sm"
          variant="ghost"
        >
          {translateUi("刷新", "Refresh")}
        </Button>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <ClearableSearchInput
          aria-label="搜索错题"
          containerClassName="min-w-36 flex-1"
          onChange={setSearch}
          placeholder="搜索知识点、错因模式或题干…"
          value={search}
        />
        {errorTypes.length ? (
          <Select onValueChange={setErrorFilter} value={errorFilter}>
            <SelectTrigger aria-label="按错因筛选" className="w-36">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">全部错因</SelectItem>
              {errorTypes.map((type) => (
                <SelectItem key={type} value={type}>
                  {errorTypeLabel(type)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        ) : null}
      </div>
      <Surface className="divide-y overflow-hidden">
        <div className="flex items-center gap-2 px-3 py-2 text-xs text-muted-foreground">
          <Checkbox
            aria-label="全选当前错题知识点"
            checked={selection.visibleCheckboxState}
            disabled={!filtered.length || restart.isPending}
            onCheckedChange={(checked) =>
              selection.toggleVisible(checked === true)
            }
          />
          <span>知识点</span>
        </div>
        {filtered.map((node) => {
          const open = expanded.has(node.node_id);
          const repeated =
            node.repeated_patterns.length > 0 ||
            node.exercises.some((exercise) => exercise.wrong_count > 1);
          const error =
            node.primary_error_type ??
            node.exercises.find((exercise) => exercise.error_type)?.error_type;
          return (
            <div key={node.node_id}>
              <div
                className={`practice-wrong-row ${selection.selectedIds.has(node.node_id) ? "bg-muted/40" : ""}`}
              >
                <Checkbox
                  aria-label={`选择错题知识点 ${node.label}`}
                  disabled={restart.isPending}
                  {...selection.checkboxProps(node.node_id)}
                />
                <button
                  aria-controls={open ? `wrong-${node.node_id}` : undefined}
                  aria-expanded={open}
                  className="min-w-0 cursor-pointer break-words text-left"
                  onClick={() =>
                    setExpanded((previous) => {
                      const next = new Set(previous);
                      if (open) next.delete(node.node_id);
                      else next.add(node.node_id);
                      return next;
                    })
                  }
                  type="button"
                >
                  <span className="block text-sm font-medium">
                    {node.label}
                  </span>
                  <span className="block text-xs text-muted-foreground">
                    {error ? errorTypeLabel(error) : "答案错误"}
                  </span>
                </button>
                <span
                  className={`practice-wrong-count text-xs tabular-nums ${repeated ? "practice-caution" : "text-muted-foreground"}`}
                >
                  {repeated ? "重复错误 · " : ""}
                  {node.wrong_attempt_count == null
                    ? `${node.wrong_question_count} 道错题`
                    : `错误 ${node.wrong_attempt_count} 次`}
                </span>
                <div className="flex items-center gap-1">
                  <Button
                    aria-label={`重练 ${node.label}`}
                    disabled={restart.isPending}
                    onClick={() => restart.mutate([node.node_id])}
                    size="sm"
                    variant="outline"
                  >
                    重练
                  </Button>
                  <ChevronDown
                    aria-hidden="true"
                    className={`size-4 text-muted-foreground ${open ? "rotate-180" : ""}`}
                  />
                </div>
              </div>
              {open ? (
                <div
                  className="space-y-3 border-t bg-muted/15 px-4 py-3"
                  id={`wrong-${node.node_id}`}
                >
                  <div className="flex flex-wrap items-center gap-3 text-xs text-muted-foreground">
                    <span>
                      {node.wrong_question_count} 道错题 · 节点累计作答{" "}
                      {node.attempt_count} 次 · 最近{" "}
                      {formatDateTime(node.last_attempt_at)}
                    </span>
                    <RecentResultDots results={node.recent_results} />
                    <GraphNodeLink
                      graphId={node.graph_id}
                      label="查看图谱"
                      nodeId={node.node_id}
                      workspaceId={workspaceId}
                    />
                  </div>
                  {node.repeated_patterns.length ? (
                    <ul className="practice-caution space-y-1 text-xs">
                      {node.repeated_patterns.map((pattern) => (
                        <li key={pattern}>{pattern}</li>
                      ))}
                    </ul>
                  ) : null}
                  <ul className="divide-y border-t">
                    {node.exercises.map((exercise) => (
                      <li
                        className="space-y-2 py-3 break-words"
                        key={exercise.exercise_id}
                      >
                        <p className="text-sm font-medium whitespace-pre-wrap">
                          {exercise.prompt}
                        </p>
                        {exercise.options?.length ? (
                          <ul className="space-y-1 text-xs text-muted-foreground">
                            {exercise.options.map((option, index) => (
                              <li key={index}>{option}</li>
                            ))}
                          </ul>
                        ) : null}
                        <dl className="space-y-1 text-xs whitespace-pre-wrap text-muted-foreground">
                          <div>
                            <dt className="inline font-medium">
                              最近一次错答：
                            </dt>
                            <dd className="inline">
                              {exercise.last_wrong_answer || "—"}
                            </dd>
                          </div>
                          <div>
                            <dt className="inline font-medium">正确答案：</dt>
                            <dd className="inline">
                              {exercise.answer_display || "—"}
                            </dd>
                          </div>
                          <div>
                            <dt className="inline font-medium">错因：</dt>
                            <dd className="inline">
                              {exercise.last_feedback ||
                                errorTypeLabel(exercise.error_type)}
                            </dd>
                          </div>
                          {exercise.explanation ? (
                            <div>
                              <dt className="inline font-medium">解析：</dt>
                              <dd className="inline">{exercise.explanation}</dd>
                            </div>
                          ) : null}
                        </dl>
                        <p className="text-xs text-muted-foreground">
                          错误 {exercise.wrong_count} 次 · 作答{" "}
                          {exercise.attempt_count} 次 · 最近错答{" "}
                          {formatDateTime(exercise.last_wrong_at)}
                        </p>
                        {exercise.attempts?.length ? (
                          <details className="text-xs text-muted-foreground">
                            <summary className="cursor-pointer">
                              {translateUi("最近", "Recent")} {exercise.attempts.length} 次作答记录
                            </summary>
                            <ol className="mt-2 space-y-1">
                              {exercise.attempts.map((attempt) => (
                                <li className="break-words" key={attempt.id}>
                                  {formatDateTime(attempt.at)} ·{" "}
                                  {attempt.is_correct ? "正确" : "错误"} ·{" "}
                                  {attempt.answer || "—"}
                                </li>
                              ))}
                            </ol>
                          </details>
                        ) : null}
                      </li>
                    ))}
                  </ul>
                  {node.wrong_question_count > node.exercises.length ? (
                    <p className="text-xs text-muted-foreground">
                      仅列出最近 {node.exercises.length} 道错题。
                    </p>
                  ) : null}
                </div>
              ) : null}
            </div>
          );
        })}
        {!filtered.length ? (
          <p className="px-3 py-4 text-sm text-muted-foreground">
            没有匹配的错题记录。
          </p>
        ) : null}
      </Surface>
      {selectedIds.length ? (
        <div
          aria-label="错题本批量操作"
          className="practice-batch"
          role="region"
        >
          <span className="mr-auto text-xs text-muted-foreground">
            {translateUi("已选", "Selected ")} {selectedIds.length} {translateUi("项", " items")}
            {selection.otherSelectedCount
              ? `（${selection.otherSelectedCount} 项不在当前筛选）`
              : ""}
          </span>
          <Button
            disabled={restart.isPending}
            size="sm"
            onClick={() => restart.mutate(selectedIds)}
          >
            <RotateCcw className="size-3.5" />
            {selectedIds.length > 1 ? "联合组卷重练" : "重练所选"}
          </Button>
          <Button
            disabled={restart.isPending}
            onClick={selection.clear}
            size="sm"
            variant="ghost"
          >
            {translateUi("取消选择", "Deselect")}
          </Button>
        </div>
      ) : null}
    </div>
  );
}
