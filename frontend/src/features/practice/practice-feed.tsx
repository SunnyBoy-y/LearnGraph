import { Fragment, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ArrowUpDown,
  Bookmark,
  BookOpen,
  Check,
  ChevronRight,
  Ellipsis,
  FileText,
  Library,
  MessageCircle,
  Plus,
  ScanLine,
  Search,
  SlidersHorizontal,
  Sparkles,
} from "lucide-react";
import { Link, useNavigate } from "react-router-dom";
import { answerExercise, listExercises } from "@/api/exercises";
import { createPracticeSession, getPracticeOverview, listPracticeSessions } from "@/api/practice";
import { getMastery, listGraphs } from "@/api";
import { PageFrame, LoadingState, ErrorState } from "@/components/shared/page-elements";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Dialog, DialogContent, DialogTitle, DialogFooter } from "@/components/ui/dialog";
import { useAuth } from "@/features/auth/auth-context-value";
import { questionTypeLabel } from "@/features/learning/exercise-labels";
import { toast } from "@/lib/notifications";
import { workspaceQueryKey } from "@/lib/query-keys";
import type { Exercise } from "@/types/learning";
import type { PracticeItemState, PracticeSessionSummary } from "@/types/practice";
import { AnswerCard } from "./practice-answer-card";
import { PracticeQuestion, PracticeText } from "./practice-question";
import {
  emptyFilters,
  hasAnswer,
  matches,
  points,
  usePracticeStorage,
  wrongCount,
  type Answer,
  type Filters,
} from "./practice-state";
import { PracticeStudio, SourcePreview } from "./practice-studio";

const tabs = { feed: "推荐", wrong: "错题本", papers: "试卷", saved: "收藏" };
const filterOptions = {
  type: [
    "题型",
    {
      single_choice: "单选题",
      multiple_choice: "多选题",
      true_false: "判断题",
      fill_blank: "填空题",
      short_answer: "解答题",
    },
  ],
  difficulty: ["难度", { easy: "简单", medium: "中等", hard: "困难" }],
  status: ["作答情况", { unanswered: "未答", correct: "上次答对", incorrect: "上次答错" }],
  source: ["来源", { agent: "学伴出题", scan: "扫描导入", material: "资料出题", bank: "已有题库" }],
  wrong: ["错误次数", { 1: "至少 1 次", 2: "至少 2 次", 3: "至少 3 次", 5: "至少 5 次" }],
  days: ["最近练习或新增", { 7: "近 7 天", 30: "近 30 天", 90: "近 90 天" }],
} as const;
type FeedAnswer = { answer: Answer; result?: { state: PracticeItemState; feedback: string } };
type Paper = { id: string; title: string; questions: Exercise[]; session?: PracticeSessionSummary };

function PaperLink({ paper, open, large }: { paper: Paper; open: () => void; large?: boolean }) {
  const { title, session, questions } = paper;
  const count = session?.planned_question_count ?? questions.length;
  const [drafts] = usePracticeStorage<import("./practice-state").Drafts>(`session:${paper.id}`, {});
  const pending = session && session.status !== "completed"
    ? questions.filter(q => drafts[q.id]?.attempts === 0 && hasAnswer(drafts[q.id].answer)).length : 0;
  const answered = Math.min(count, (session?.completed_question_count ?? 0) + pending);
  const sections = [...new Set(questions.map((q) => q.question_type))].map(
    (type) => `${questionTypeLabel(type)}题 ${questions.filter((q) => q.question_type === type).length} 道`,
  );
  return (
    <button className={`pr-paper-link ${large ? "large" : ""}`} onClick={open}>
      <div className="pr-cover" aria-hidden="true">
        <div>
          <b>{title}</b>
          <p>班级 ______　姓名 ______</p>
          {sections.slice(0, 3).map((s, i) => (
            <p key={s}>
              {i + 1}. {s}
            </p>
          ))}
        </div>
      </div>
      <div>
        <small>
          {session ? (session.status === "completed" ? "已交卷" : "进行中") : "专题练习"} · {count} 道题
        </small>
        <strong>{title}</strong>
        <small>
          {session ? `已答 ${answered} / ${count} 题${pending ? ` · 待批改 ${pending}` : ""}` : sections.join(" · ")}
        </small>
        {large && session && <progress value={answered} max={count} />}
      </div>
      <ChevronRight size={16} />
    </button>
  );
}

function FiltersDialog({
  value,
  apply,
  close,
}: {
  value: Filters;
  apply: (f: Filters) => void;
  close: () => void;
}) {
  const [draft, setDraft] = useState(value);
  return (
    <Dialog open onOpenChange={close}>
      <DialogContent>
        <DialogTitle>筛选</DialogTitle>
        {(Object.keys(filterOptions) as (keyof typeof filterOptions)[]).map((key) => {
          const [title, options] = filterOptions[key];
          return (
            <fieldset key={key} className="pr-filter">
              <legend>{title}</legend>
              {Object.entries({ "": "全部", ...options }).map(([id, text]) => (
                <button
                  key={id}
                  aria-pressed={draft[key] === id}
                  onClick={() => setDraft({ ...draft, [key]: id })}
                >
                  {text}
                </button>
              ))}
            </fieldset>
          );
        })}
        <DialogFooter>
          <Button variant="ghost" onClick={() => setDraft(emptyFilters)}>
            重置
          </Button>
          <Button
            onClick={() => {
              apply(draft);
              close();
            }}
          >
            应用筛选
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function PracticeFeed({ tab }: { tab: keyof typeof tabs }) {
  const { workspaceId: w } = useAuth();
  const client = useQueryClient();
  const navigate = useNavigate();
  const base = `/w/${w}/practice`;
  const [filters, setFilters] = useState(emptyFilters);
  const [search, setSearch] = useState(false);
  const [sort, setSort] = useState("recommended");
  const [byPaper, setByPaper] = useState(false);
  const [limit, setLimit] = useState(24);
  const [dialog, setDialog] = useState<"filter" | "build" | "source">();
  const [studio, setStudio] = useState<"generate" | "scan" | "tutor">();
  const [focus, setFocus] = useState<Exercise>();
  const [selected, setSelected] = useState<string[]>([]);
  const [title, setTitle] = useState("");
  const [saved, setSaved, canSave] = usePracticeStorage<string[]>("saved", []);
  const [responses, setResponses, canDraft] = usePracticeStorage<Record<string, FeedAnswer>>("answers", {});
  const refs = useRef(new Map<string, HTMLElement>());
  const overview = useQuery({
    queryKey: workspaceQueryKey(w, "practice-overview"),
    queryFn: getPracticeOverview,
  });
  const bank = useQuery({
    queryKey: workspaceQueryKey(w, "practice-bank"),
    queryFn: () => listExercises({ personal: true }),
  });
  const sessions = useQuery({
    queryKey: workspaceQueryKey(w, "practice-papers"),
    queryFn: () => listPracticeSessions({ status: "mine", limit: 100 }),
  });
  const mastery = useQuery({ queryKey: workspaceQueryKey(w, "mastery"), queryFn: getMastery });
  const graphs = useQuery({ queryKey: workspaceQueryKey(w, "graphs"), queryFn: listGraphs });
  const nodes = new Map(mastery.data?.map((n) => [n.node_id, n]));
  const all = bank.data ?? [];
  const byId = new Map(all.map((q) => [q.id, q]));
  const label = (q: Exercise) => nodes.get(q.node_id)?.label || q.presentation?.title || "练习题";
  const subject = (q: Exercise) => nodes.get(q.node_id)?.graph_id ?? "";
  const subjects = new Set(all.map(subject));
  const wrong = all.filter((q) => wrongCount(q) > 0);
  const now = Date.now();
  const priority = new Map(overview.data?.focus_nodes.map((n) => [n.node_id, n.priority]));
  const pool = tab === "wrong" ? wrong : tab === "saved" ? all.filter((q) => saved.includes(q.id)) : all;
  const matchesFilters = (q: Exercise) => matches(q, filters, label(q), subject(q), now);
  const active = Object.values(filters).filter(Boolean).length;
  const date = (q: Exercise) => Date.parse(q.last_attempt_at || q.created_at);
  const questions = pool.filter(matchesFilters).sort((a, b) => {
    if (sort === "recent") return date(b) - date(a);
    if (sort === "oldest") return date(a) - date(b);
    if (sort === "wrong" || tab === "wrong") return wrongCount(b) - wrongCount(a) || date(b) - date(a);
    return (
      (priority.get(b.node_id) ?? 0) - (priority.get(a.node_id) ?? 0) ||
      Number(!!a.attempt_count) - Number(!!b.attempt_count)
    );
  });
  const batches = new Map<string, Exercise[]>();
  for (const q of all) {
    const id = q.generation_batch_id;
    if (!id) continue;
    if (!batches.has(id)) batches.set(id, []);
    batches.get(id)!.push(q);
  }
  const history: Paper[] = (sessions.data ?? []).map((session) => ({
    id: session.id,
    title: session.title,
    session,
    questions: (session.exercise_ids ?? []).flatMap((id) => (byId.has(id) ? [byId.get(id)!] : [])),
  }));
  const sets: Paper[] = [...batches]
    .filter(([, qs]) => qs.length > 1 || qs[0].presentation?.title)
    .map(([id, qs]) => ({
      id,
      title: qs[0].presentation?.title || `${label(qs[0])} · 专项练习`,
      questions: qs.sort((a, b) => (a.presentation?.order ?? 0) - (b.presentation?.order ?? 0)),
    }));
  const bySheets = tab === "papers" || (tab === "wrong" && byPaper);
  const included = new Set(questions.map((q) => q.id));
  const seen = new Set<string>();
  const papers = [...history, ...sets]
    .filter((paper) => {
      if (!paper.questions.length || !paper.questions.some((q) => included.has(q.id))) return false;
      const key = paper.questions.map((q) => q.id).join(":");
      if (!paper.session && seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .sort((a, b) => {
      if (sort === "recommended") return 0;
      const score = (p: Paper) =>
        sort === "wrong"
          ? p.questions.reduce((s, q) => s + wrongCount(q), 0)
          : Date.parse(p.session?.created_at ?? p.questions[0].created_at);
      return (score(b) - score(a)) * (sort === "oldest" ? -1 : 1);
    });
  const resume = history.find((p) => p.session?.status !== "completed");
  const start = useMutation({
    mutationFn: ({ ids, name }: { ids: string[]; name: string }) =>
      createPracticeSession({
        mode:
          tab === "wrong" && ids.every((id) => byId.get(id) && wrongCount(byId.get(id)!) > 0)
            ? "wrong_book"
            : "custom",
        exercise_ids: ids,
        title: name,
      }),
    onSuccess: (view) => {
      void client.invalidateQueries({ queryKey: workspaceQueryKey(w, "practice-papers") });
      navigate(`${base}/session/${view.session.id}`);
    },
    onError: (e) => toast.error(e),
  });
  const openPaper = (p: Paper) =>
    p.session
      ? navigate(`${base}/${p.session.status === "completed" ? "report" : "session"}/${p.id}`)
      : start.mutate({ ids: p.questions.map((q) => q.id), name: p.title });
  const grade = useMutation({
    mutationFn: async (list: Exercise[]) => {
      const next = { ...responses };
      for (const q of list) {
        const entry = next[q.id];
        if (!entry || entry.result || !hasAnswer(entry.answer)) continue;
        const result = await answerExercise(q.id, { answer: entry.answer });
        next[q.id] = {
          ...entry,
          result: {
            state: result.is_correct
              ? (result.score_ratio ?? 1) < 0.999
                ? "partial"
                : "correct"
              : "incorrect",
            feedback: result.feedback,
          },
        };
        setResponses({ ...next });
      }
    },
    onError: (e) => toast.error(e),
    onSettled: async () => {
      await Promise.all(
        [
          "practice-bank",
          "practice-wrong-book",
          "practice-learning-report",
          "practice-overview",
          "mastery",
        ].map((key) => client.invalidateQueries({ queryKey: workspaceQueryKey(w, key) })),
      );
    },
  });
  const waiting = questions.filter((q) => !responses[q.id]?.result && hasAnswer(responses[q.id]?.answer));
  const jump = (id: string) => {
    const index = questions.findIndex((q) => q.id === id);
    if (index >= limit) setLimit(index + 1);
    requestAnimationFrame(() => {
      const el = refs.current.get(id);
      el?.scrollIntoView({ block: "center" });
      el?.focus({ preventScroll: true });
    });
  };
  const build = () => {
    setTitle(tab === "wrong" ? "错题重练" : "自选练习");
    setSelected(questions.slice(0, 30).map((q) => q.id));
    setDialog("build");
  };
  const toggle = (id: string, list: string[]) =>
    list.includes(id) ? list.filter((x) => x !== id) : [...list, id];
  const recommendations = sets.filter((p) => p.questions.some((q) => included.has(q.id)));
  const visible = bySheets ? papers : questions;
  const body = (
    <>
      <header className="pr-bar">
        <h1>练习</h1>
        <nav className="practice-tabs" aria-label="练习分区">
          {Object.entries(tabs).map(([id, text]) => (
            <Link key={id} aria-current={tab === id ? "page" : undefined} to={`?tab=${id}`}>
              {text}
              {id === "wrong" && wrong.length ? ` ${wrong.length}` : ""}
            </Link>
          ))}
        </nav>
        <div className="pr-actions">
          <Button
            variant="ghost"
            size="icon-sm"
            title="搜索"
            aria-label="搜索"
            onClick={() => {
              setSearch(!search);
              setFilters({ ...filters, search: "" });
            }}
          >
            <Search />
          </Button>
          <Button variant="ghost" size="sm" onClick={() => setStudio("scan")}>
            <ScanLine />
            导入
          </Button>
          <Button variant="ghost" size="sm" onClick={() => setStudio("generate")}>
            <Sparkles />
            出题
          </Button>
          <Button size="sm" onClick={build}>
            <Plus />
            组卷
          </Button>
        </div>
      </header>
      {search && (
        <input
          className="pr-written"
          autoFocus
          aria-label="搜索题目"
          placeholder="搜索题目、选项或知识点"
          value={filters.search}
          onChange={(e) => setFilters({ ...filters, search: e.target.value })}
        />
      )}
      {(!canDraft || !canSave) && <p role="alert">浏览器存储不可用，收藏和草稿只在本页有效。</p>}
      <div className="pr-columns">
        <main>
          <div className="pr-filterbar">
            <div className="pr-subjects">
              <button aria-pressed={!filters.subject} onClick={() => setFilters({ ...filters, subject: "" })}>
                全部
              </button>
              {graphs.data
                ?.filter((g) => subjects.has(g.id))
                .map((g) => (
                  <button
                    key={g.id}
                    aria-pressed={g.id === filters.subject}
                    onClick={() => setFilters({ ...filters, subject: g.id })}
                  >
                    {g.title}
                  </button>
                ))}
            </div>
            {tab === "wrong" && (
              <div className="pr-toggle">
                <button aria-pressed={!byPaper} onClick={() => setByPaper(false)}>
                  按题
                </button>
                <button aria-pressed={byPaper} onClick={() => setByPaper(true)}>
                  按卷
                </button>
              </div>
            )}
            <button onClick={() => setDialog("filter")}>
              <SlidersHorizontal size={15} />
              筛选{active ? ` ${active}` : ""}
            </button>
            <label>
              <ArrowUpDown size={15} />
              <select aria-label="排序" value={sort} onChange={(e) => setSort(e.target.value)}>
                <option value="recommended">推荐顺序</option>
                <option value="recent">最近优先</option>
                <option value="oldest">最早优先</option>
                <option value="wrong">错题优先</option>
              </select>
            </label>
          </div>
          {bank.isPending ? (
            <LoadingState label="正在打开题库…" />
          ) : bank.isError ? (
            <ErrorState message={bank.error.message} onRetry={() => void bank.refetch()} />
          ) : null}
          {bySheets && sessions.isError && (
            <ErrorState message={sessions.error.message} onRetry={() => void sessions.refetch()} />
          )}
          {!bank.isPending && !bank.isError && !visible.length && (
            <div className="pr-empty">
              <BookOpen />
              <h2>
                {active
                  ? "没有符合条件的内容"
                  : tab === "saved"
                    ? "暂无收藏"
                    : tab === "wrong"
                      ? "暂时没有错题"
                      : "还没有可练习的题目"}
              </h2>
              {active ? (
                <Button variant="outline" onClick={() => setFilters(emptyFilters)}>
                  清除筛选
                </Button>
              ) : (
                <div className="flex flex-wrap justify-center gap-2">
                  <Button onClick={() => setStudio("generate")}>
                    <Sparkles />
                    学伴出题
                  </Button>
                  <Button variant="outline" asChild>
                    <Link to="?tab=free&material=1">从资料出题</Link>
                  </Button>
                </div>
              )}
            </div>
          )}
          {bySheets
            ? papers.slice(0, limit).map((p) => <PaperLink key={p.id} paper={p} open={() => openPaper(p)} />)
            : questions.slice(0, limit).map((q, i) => {
                const entry = responses[q.id];
                const fav = saved.includes(q.id);
                const cover = tab === "feed" && i % 5 === 1 ? recommendations[Math.floor(i / 5)] : undefined;
                const wrongs = wrongCount(q);
                return (
                  <Fragment key={q.id}>
                    <article
                      ref={(el) => {
                        if (el) refs.current.set(q.id, el);
                        else refs.current.delete(q.id);
                      }}
                      tabIndex={-1}
                      className="pr-post"
                    >
                      <header>
                        <span className="pr-symbol">
                          <BookOpen size={16} />
                        </span>
                        <strong>{label(q)}</strong>
                        <small>{questionTypeLabel(q.question_type)}题</small>
                        {!!wrongs && <small className="pr-red">错过 {wrongs} 次</small>}
                        <small className="pr-origin">
                          {q.presentation?.title ||
                            q.source_refs?.[0]?.filename ||
                            (graphs.data?.find((g) => g.id === subject(q))?.title ?? "")}
                          {q.presentation?.order != null && ` · 第 ${q.presentation.order + 1} 题`}
                        </small>
                        {fav && <Bookmark className="pr-teal" size={16} fill="currentColor" />}
                        <DropdownMenu>
                          <DropdownMenuTrigger asChild>
                            <Button aria-label={`第 ${i + 1} 题更多操作`} variant="ghost" size="icon-sm">
                              <Ellipsis />
                            </Button>
                          </DropdownMenuTrigger>
                          <DropdownMenuContent align="end">
                            <DropdownMenuItem
                              onSelect={() => {
                                setFocus(q);
                                setStudio("tutor");
                              }}
                            >
                              <MessageCircle />
                              问学伴
                            </DropdownMenuItem>
                            <DropdownMenuItem onSelect={() => setSaved(toggle(q.id, saved))}>
                              <Bookmark />
                              {fav ? "取消收藏" : "收藏"}
                            </DropdownMenuItem>
                            <DropdownMenuItem onSelect={() => start.mutate({ ids: [q.id], name: label(q) })}>
                              <FileText />
                              单题练习
                            </DropdownMenuItem>
                            {q.source_refs?.some((ref) => ref.file_id) && (
                              <DropdownMenuItem
                                onSelect={() => {
                                  setFocus(q);
                                  setDialog("source");
                                }}
                              >
                                <Library />
                                查看原件
                              </DropdownMenuItem>
                            )}
                            {entry?.result && (
                              <DropdownMenuItem
                                onSelect={() => {
                                  const next = { ...responses };
                                  delete next[q.id];
                                  setResponses(next);
                                }}
                              >
                                重新作答
                              </DropdownMenuItem>
                            )}
                          </DropdownMenuContent>
                        </DropdownMenu>
                      </header>
                      <PracticeQuestion
                        question={q}
                        answer={entry?.answer}
                        disabled={grade.isPending || Boolean(entry?.result)}
                        onChange={(answer) => setResponses({ ...responses, [q.id]: { answer } })}
                      />
                      {entry?.result ? (
                        <div className="pr-review" data-state={entry.result.state}>
                          <strong>
                            {entry.result.state === "correct"
                              ? "回答正确"
                              : entry.result.state === "partial"
                                ? "部分正确"
                                : "还需巩固"}
                          </strong>
                          <PracticeText text={entry.result.feedback} />
                          {q.explanation && (
                            <details>
                              <summary>解析</summary>
                              <PracticeText text={q.explanation} />
                            </details>
                          )}
                        </div>
                      ) : (
                        hasAnswer(entry?.answer) && (
                          <button
                            disabled={grade.isPending}
                            className="pr-confirm"
                            onClick={() => grade.mutate([q])}
                          >
                            <Check size={14} />
                            确认本题
                          </button>
                        )
                      )}
                    </article>
                    {cover && <PaperLink paper={cover} open={() => openPaper(cover)} />}
                  </Fragment>
                );
              })}
          {visible.length > limit && (
            <Button className="w-full" variant="ghost" onClick={() => setLimit(limit + 24)}>
              加载更多
            </Button>
          )}
        </main>
        <aside className="pr-rail">
          {resume && (
            <section>
              <strong>继续作答</strong>
              <PaperLink large paper={resume} open={() => openPaper(resume)} />
            </section>
          )}
          {!bySheets && !!questions.length && (
            <AnswerCard
              jump={jump}
              items={questions.map((q) => ({
                id: q.id,
                state:
                  responses[q.id]?.result?.state ??
                  (hasAnswer(responses[q.id]?.answer) ? "pending" : "unanswered"),
              }))}
            >
              {!!waiting.length && (
                <Button disabled={grade.isPending} onClick={() => grade.mutate(waiting)}>
                  批改已答 · {waiting.length} 题
                </Button>
              )}
              {tab === "wrong" && (
                <Button onClick={build} variant="outline">
                  <FileText />
                  用筛选结果组卷
                </Button>
              )}
            </AnswerCard>
          )}
          <nav className="pr-shortcuts">
            {tab === "wrong" && questions.some((q) => wrongCount(q) > 1) && (
              <>
                <strong>反复出错</strong>
                {questions
                  .filter((q) => wrongCount(q) > 1)
                  .slice(0, 3)
                  .map((q) => (
                    <button
                      key={q.id}
                      onClick={() => (bySheets ? start.mutate({ ids: [q.id], name: label(q) }) : jump(q.id))}
                    >
                      {label(q)} · {wrongCount(q)} 次<ChevronRight size={14} />
                    </button>
                  ))}
              </>
            )}
            <Link to="?tab=today">
              今日练习 {overview.data?.today_plan.question_count || ""}
              <ChevronRight size={14} />
            </Link>
            <Link to="?tab=free">
              自由练习与资料出题
              <ChevronRight size={14} />
            </Link>
            {tab === "wrong" && (
              <Link to="?tab=diagnose">
                错因复盘
                <ChevronRight size={14} />
              </Link>
            )}
            <Link to="?tab=report">
              练习统计
              <ChevronRight size={14} />
            </Link>
          </nav>
        </aside>
      </div>
    </>
  );
  return (
    <PageFrame className="pr-frame">
      {body}
      {dialog === "filter" && (
        <FiltersDialog value={filters} apply={setFilters} close={() => setDialog(undefined)} />
      )}
      {dialog === "build" && (
        <Dialog open onOpenChange={() => setDialog(undefined)}>
          <DialogContent>
            <DialogTitle>自选组卷</DialogTitle>
            <input
              className="pr-written"
              value={title}
              maxLength={200}
              aria-label="试卷标题"
              onChange={(e) => setTitle(e.target.value)}
            />
            <div className="pr-row">
              <small>
                已选 {selected.length} / {questions.length} 题 ·{" "}
                {selected.reduce((s, id) => s + (byId.has(id) ? points(byId.get(id)!) : 0), 0)} 分
              </small>
              <Button
                size="sm"
                variant="ghost"
                onClick={() => setSelected(selected.length ? [] : questions.slice(0, 100).map((q) => q.id))}
              >
                {selected.length ? "清空" : "全选（最多 100 题）"}
              </Button>
            </div>
            <div className="pr-picker">
              {questions.map((q) => (
                <label key={q.id}>
                  <input
                    type="checkbox"
                    checked={selected.includes(q.id)}
                    disabled={selected.length >= 100 && !selected.includes(q.id)}
                    onChange={() => setSelected(toggle(q.id, selected))}
                  />
                  <PracticeText text={q.prompt} />
                </label>
              ))}
            </div>
            <DialogFooter>
              <Button asChild variant="ghost">
                <Link to="?tab=free">按知识点组卷</Link>
              </Button>
              <Button
                disabled={!selected.length || start.isPending}
                onClick={() =>
                  start.mutate({
                    ids: questions.filter((q) => selected.includes(q.id)).map((q) => q.id),
                    name: title,
                  })
                }
              >
                开始作答
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}
      {dialog === "source" && focus && (
        <Dialog open onOpenChange={() => setDialog(undefined)}>
          <DialogContent className="sm:max-w-3xl">
            <DialogTitle>原始资料</DialogTitle>
            <div className="max-h-[70dvh] overflow-auto">
              {focus.source_refs?.map(
                (s, i) =>
                  s.file_id && <SourcePreview key={i} fileId={s.file_id} page={focus.presentation?.page} />,
              )}
            </div>
            {focus.presentation?.handwriting && <p>手写与批改记录：{focus.presentation.handwriting}</p>}
          </DialogContent>
        </Dialog>
      )}
      {studio && (
        <PracticeStudio
          mode={studio}
          question={studio === "tutor" ? focus : undefined}
          answer={focus ? responses[focus.id]?.answer : undefined}
          onClose={() => setStudio(undefined)}
        />
      )}
    </PageFrame>
  );
}
