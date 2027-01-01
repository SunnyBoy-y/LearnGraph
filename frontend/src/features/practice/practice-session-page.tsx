import { useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, Check, Flag, Lightbulb, LogOut, MessageCircle } from "lucide-react";
import { Link, useNavigate, useParams } from "react-router-dom";
import {
  answerPracticeQuestion,
  completePracticeSession,
  getPracticeSession,
  requestPracticeHint,
  revealPracticeItem,
} from "@/api/practice";
import { ErrorState, LoadingState, PageFrame } from "@/components/shared/page-elements";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogTitle } from "@/components/ui/dialog";
import { useAuth } from "@/features/auth/auth-context-value";
import { isOfflineOrNetworkError, offlineOutbox } from "@/lib/offline-outbox";
import { toast } from "@/lib/notifications";
import { workspaceQueryKey } from "@/lib/query-keys";
import type { PracticeSessionItem, PracticeSessionView } from "@/types/practice";
import { AnswerCard } from "./practice-answer-card";
import { PaperHeading, PracticePrint, SectionTitle } from "./practice-print";
import { PracticeQuestion, PracticeText } from "./practice-question";
import { GraphNodeLink, PracticeModelSettingLink } from "./practice-shared";
import {
  hasAnswer,
  lastAnswer,
  paperScore,
  pending,
  points,
  stateOf,
  usePracticeStorage,
  type Answer,
  type Drafts,
} from "./practice-state";
import { PracticeStudio } from "./practice-studio";
import "./practice-studio.css";

export function PracticeSessionPage() {
  const { practiceSessionId = "" } = useParams();
  const { workspaceId } = useAuth();
  const session = useQuery({
    queryKey: workspaceQueryKey(workspaceId, "practice-session", { id: practiceSessionId }),
    queryFn: () => getPracticeSession(practiceSessionId),
    refetchOnWindowFocus: false,
  });
  if (session.isPending)
    return (
      <PageFrame>
        <LoadingState label="正在恢复练习进度…" />
      </PageFrame>
    );
  if (session.isError || !session.data.items.length)
    return (
      <PageFrame>
        <ErrorState
          message={session.error?.message ?? "本次练习没有可用题目"}
          onRetry={() => void session.refetch()}
        />
      </PageFrame>
    );
  return <Paper key={practiceSessionId} view={session.data} />;
}

function Paper({ view }: { view: PracticeSessionView }) {
  const { session, items } = view;
  const { workspaceId } = useAuth();
  const navigate = useNavigate();
  const query = useQueryClient();
  const base = `/w/${workspaceId}/practice`;
  const [drafts, save, saved] = usePracticeStorage<Drafts>(`session:${session.id}`, {});
  const [dialog, setDialog] = useState<"exit" | "submit" | null>(null);
  const [tutor, setTutor] = useState<PracticeSessionItem>();
  const timer = useRef<{ id: string; start: number }>({ id: items[0].exercise_id, start: Date.now() });
  const elements = useRef(new Map<string, HTMLElement>());
  const closed = session.status === "completed" || session.status === "abandoned";
  const dirty = items.filter((q) => pending(q, drafts[q.exercise_id]));
  const unanswered = items.filter((q) => stateOf(q, drafts[q.exercise_id]) === "unanswered").length;
  const refresh = async () => {
    await Promise.all(
      [
        "practice-overview",
        "practice-learning-report",
        "practice-wrong-book",
        "practice-bank",
        "practice-papers",
        "practice-session",
        "mastery",
      ].map((key) => query.invalidateQueries({ queryKey: workspaceQueryKey(workspaceId, key) })),
    );
  };
  const submit = useMutation({
    mutationFn: async ({
      list,
      finish,
    }: {
      list: PracticeSessionItem[];
      finish?: "complete" | "abandon";
    }) => {
      const remaining = { ...drafts };
      // Submit in order. Each successful response commits evidence, even if the next one fails.
      for (const q of list) {
        const id = q.exercise_id;
        const draft = remaining[id];
        if (!draft || !pending(q, draft) || !draft.answer) continue;
        const body = {
          exercise_id: id,
          answer: draft.answer,
          expected_attempts: q.attempts,
          duration_ms: Math.min(
            3600000,
            Math.max(
              0,
              (draft.duration ?? 0) + (timer.current.id === id ? Date.now() - timer.current.start : 0),
            ),
          ),
        };
        try {
          await answerPracticeQuestion(session.id, body);
        } catch (error) {
          if (isOfflineOrNetworkError(error) && list.length === 1 && !finish) {
            offlineOutbox.enqueue({
              label: "提交练习作答",
              method: "POST",
              path: `/practice/sessions/${session.id}/answer`,
              body,
              workspaceId,
              invalidateKeys: [
                workspaceQueryKey(workspaceId, "practice-session"),
                workspaceQueryKey(workspaceId, "practice-overview"),
                workspaceQueryKey(workspaceId, "practice-bank"),
              ],
            });
            throw new Error("网络已断开，本题恢复联网后自动提交。");
          }
          throw new Error(
            `第 ${q.position + 1} 题批改中断，剩余答案已保留。${error instanceof Error ? error.message : ""}`,
          );
        }
        remaining[id] = { flagged: draft.flagged };
        save({ ...remaining });
      }
      if (finish) {
        try {
          await completePracticeSession(session.id, finish === "abandon");
        } catch (error) {
          if (isOfflineOrNetworkError(error)) {
            offlineOutbox.enqueue({
              label: "同步练习交卷",
              method: "POST",
              path: `/practice/sessions/${session.id}/complete`,
              body: { abandon: finish === "abandon" },
              workspaceId,
              invalidateKeys: [
                workspaceQueryKey(workspaceId, "practice-session"),
                workspaceQueryKey(workspaceId, "practice-overview"),
              ],
            });
            throw new Error("交卷请求已暂存，联网后自动提交。");
          }
          throw error;
        }
        save({});
      }
    },
    onSuccess: async (_, args) => {
      await refresh();
      if (args.finish)
        navigate(args.finish === "abandon" ? base : `${base}/report/${session.id}`, { replace: true });
    },
    onError: async (error) => {
      toast.error(error);
      await refresh();
    },
  });
  const busy = submit.isPending;
  const jump = (id: string) => {
    const el = elements.current.get(id);
    el?.scrollIntoView({ block: "center", behavior: "smooth" });
    el?.focus({ preventScroll: true });
  };
  const answerFor = (q: PracticeSessionItem) => {
    const draft = drafts[q.exercise_id];
    return !closed && draft?.attempts === q.attempts ? draft.answer : lastAnswer(q);
  };
  const change = (q: PracticeSessionItem, answer: Answer) => {
    const id = q.exercise_id;
    const draft = drafts[id];
    const elapsed = timer.current.id === id ? Date.now() - timer.current.start : 0;
    timer.current = { id, start: Date.now() };
    save({
      ...drafts,
      [id]: { ...draft, answer, attempts: q.attempts, duration: (draft?.duration ?? 0) + elapsed },
    });
  };
  return (
    <PageFrame className="pr-frame">
      <header className="pr-bar">
        <Link aria-label="返回练习" to={base}>
          <ArrowLeft size={18} />
        </Link>
        <strong>试卷作答</strong>
        <small className="ml-auto">
          {items.length} 道题 · {paperScore(items).total} 分
        </small>
        <PracticePrint session={session} items={items} />
        {!closed && (
          <Button
            disabled={busy}
            size="icon-sm"
            variant="ghost"
            title="保存并退出"
            aria-label="保存并退出"
            onClick={() => setDialog("exit")}
          >
            <LogOut />
          </Button>
        )}
      </header>
      {!saved && <p role="alert">本地存储不可用，草稿仅保留在当前页面。</p>}
      {view.warnings?.length ? (
        <div className="pr-warning">
          {view.warnings.map((w) => (
            <p key={w}>{w}</p>
          ))}
          {view.model_setting_required && <PracticeModelSettingLink workspaceId={workspaceId} />}
        </div>
      ) : null}
      <div className="pr-columns">
        <main className="pr-ink-page">
          <PaperHeading
            title={session.title}
            items={items}
            instructions={items[0].presentation?.layout?.instructions}
          />
          {items.map((q, index) => {
            const id = q.exercise_id;
            const draft = drafts[id];
            const editing = !closed && (!q.attempts || draft?.attempts === q.attempts);
            return (
              <FragmentQuestion
                key={id}
                item={q}
                index={index}
                items={items}
                answer={answerFor(q)}
                change={(a) => change(q, a)}
                onFocus={() => {
                  if (timer.current.id !== id) timer.current = { id, start: Date.now() };
                }}
                register={(el) => {
                  if (el) elements.current.set(id, el);
                  else elements.current.delete(id);
                }}
                flagged={Boolean(draft?.flagged)}
                flag={() => save({ ...drafts, [id]: { ...draft, flagged: !draft?.flagged } })}
                closed={closed}
                editing={editing}
                busy={busy}
                confirm={() => submit.mutate({ list: [q] })}
                ask={() => setTutor(q)}
                sessionId={session.id}
              />
            );
          })}
        </main>
        <aside className="pr-rail">
          <AnswerCard
            items={items.map((q) => ({
              id: q.exercise_id,
              type: q.question_type,
              state: closed ? q.state : stateOf(q, drafts[q.exercise_id]),
              flagged: drafts[q.exercise_id]?.flagged,
            }))}
            jump={jump}
          >
            {!closed ? (
              <>
                <Button
                  variant="outline"
                  disabled={!dirty.length || busy}
                  onClick={() => submit.mutate({ list: dirty })}
                >
                  批改已答 · {dirty.length} 题
                </Button>
                <Button disabled={busy || unanswered === items.length} onClick={() => setDialog("submit")}>
                  {busy ? "批改中…" : "交卷"}
                </Button>
              </>
            ) : (
              session.status === "completed" && (
                <Button asChild>
                  <Link to={`${base}/report/${session.id}`}>查看成绩</Link>
                </Button>
              )
            )}
          </AnswerCard>
        </aside>
      </div>
      {tutor && (
        <PracticeStudio
          mode="tutor"
          question={tutor}
          answer={answerFor(tutor)}
          onClose={() => setTutor(undefined)}
        />
      )}
      <Dialog
        open={Boolean(dialog)}
        onOpenChange={(open) => {
          if (!open) setDialog(null);
        }}
      >
        <DialogContent>
          <DialogTitle>{dialog === "exit" ? "退出本次练习？" : "确认交卷？"}</DialogTitle>
          <DialogDescription>
            {dialog === "exit"
              ? "已批改的题目会保留。保存并退出可在本机继续，放弃则结束练习且不生成报告。"
              : `还有 ${dirty.length} 题待批改。${unanswered ? `${unanswered} 题未答，卷面计 0 分，不计入作答正确率。` : ""}交卷后将不能修改答案。`}
          </DialogDescription>
          <DialogFooter>
            {dialog === "exit" ? (
              <>
                <Button
                  variant="destructive"
                  onClick={() => {
                    setDialog(null);
                    submit.mutate({ list: [], finish: "abandon" });
                  }}
                >
                  放弃本次练习
                </Button>
                <Button onClick={() => navigate(base)}>保存并退出</Button>
              </>
            ) : (
              <>
                <Button variant="outline" onClick={() => setDialog(null)}>
                  继续检查
                </Button>
                <Button
                  onClick={() => {
                    setDialog(null);
                    submit.mutate({ list: dirty, finish: "complete" });
                  }}
                >
                  确认交卷
                </Button>
              </>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </PageFrame>
  );
}

function FragmentQuestion({
  item: q,
  items,
  index,
  sessionId,
  register,
  closed,
  busy,
  editing,
  flagged,
  flag,
  ask,
  change,
  confirm,
  answer,
  onFocus,
}: {
  item: PracticeSessionItem;
  items: PracticeSessionItem[];
  index: number;
  sessionId: string;
  register: (el: HTMLElement | null) => void;
  closed: boolean;
  busy: boolean;
  editing: boolean;
  flagged: boolean;
  flag: () => void;
  ask: () => void;
  change: (value: Answer) => void;
  confirm: () => void;
  answer?: Answer;
  onFocus: () => void;
}) {
  const { workspaceId } = useAuth();
  const hint = useMutation({
    mutationFn: () => requestPracticeHint(sessionId, q.exercise_id),
    onError: (e) => toast.error(e),
  });
  const reveal = useMutation({
    mutationFn: () => revealPracticeItem(sessionId, q.exercise_id),
    onError: (e) => toast.error(e),
  });
  const text = hint.data?.hint ?? q.hints.at(-1);
  return (
    <>
      <SectionTitle items={items} index={index} />
      <article className="pr-item" tabIndex={-1} ref={register} onFocus={onFocus} onPointerDown={onFocus}>
        <div className="pr-tools">
          {!closed && (
            <button
              aria-label={`第 ${index + 1} 题存疑`}
              title="标记存疑"
              disabled={busy}
              aria-pressed={flagged}
              onClick={flag}
            >
              <Flag size={17} />
            </button>
          )}
          <button title="问学伴" aria-label={`第 ${index + 1} 题问学伴`} onClick={ask}>
            <MessageCircle size={17} />
          </button>
          {!closed && editing && (
            <button
              title="提示"
              aria-label="提示"
              disabled={busy || hint.isPending}
              onClick={() => hint.mutate()}
            >
              <Lightbulb size={17} />
            </button>
          )}
        </div>
        <PracticeQuestion
          number={index + 1}
          question={q}
          answer={answer}
          onChange={change}
          disabled={busy || !editing}
        />
        {text && editing && (
          <div className="pr-tip">
            <PracticeText text={text} />
          </div>
        )}
        {editing && hasAnswer(answer) && (
          <button disabled={busy} className="pr-confirm" onClick={confirm}>
            <Check size={14} />
            确认本题
          </button>
        )}
        {!editing && q.attempts > 0 && (
          <div className="pr-review" data-state={q.state}>
            <div className="pr-row">
              <strong>
                {q.state === "correct" ? "回答正确" : q.state === "partial" ? "部分正确" : "还需巩固"} ·{" "}
                {paperScore([q]).earned} / {points(q)} 分
              </strong>
              <small>第 {q.attempts} 次作答</small>
            </div>
            <PracticeText text={q.last_feedback} />
            {q.covered_points.length > 0 && <p>已覆盖：{q.covered_points.join("；")}</p>}
            {q.missing_points.length > 0 && <p>还差：{q.missing_points.join("；")}</p>}
            <div className="flex flex-wrap items-center gap-2">
              {!closed && q.state !== "correct" && (
                <Button
                  disabled={busy}
                  variant="outline"
                  size="sm"
                  onClick={() => change(q.question_type === "multiple_choice" ? [] : "")}
                >
                  再试一次
                </Button>
              )}
              {!reveal.data && (
                <Button size="sm" variant="ghost" disabled={reveal.isPending} onClick={() => reveal.mutate()}>
                  查看讲解
                </Button>
              )}
              <GraphNodeLink
                workspaceId={workspaceId}
                nodeId={q.node_id}
                graphId={q.graph_id}
                label={q.node_label}
              />
            </div>
            {reveal.data && (
              <PracticeText text={`参考答案：${reveal.data.answer_display}\n${reveal.data.explanation}`} />
            )}
          </div>
        )}
      </article>
    </>
  );
}
