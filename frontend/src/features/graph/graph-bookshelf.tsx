import { getLocale as uiLocale } from '@/lib/i18n';
import { tx as translateUi, useI18n as useUiLocale } from '@/lib/i18n';
import { useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ArrowRight,
  BookPlus,
  Download,
  LayoutGrid,
  List,
  MoreHorizontal,
  Sparkles,
  SquareCheck,
  Trash2,
} from "lucide-react";
import { Link, useParams, useSearchParams } from "react-router-dom";
import { toast } from '@/lib/notifications';
import {
  deleteGoal,
  getGraph,
  getGoalDeleteImpact,
  listGraphRevisions,
  updateGraphCover,
} from "@/api";
import defaultGraphCover from "@/assets/graph-cover-default.webp";
import { cn } from "@/lib/utils";
import { workspaceQueryKey } from "@/lib/query-keys";
import { ClearableSearchInput } from "@/components/shared/clearable-search-input";
import { Pagination } from "@/components/shared/pagination";
import { useActionConfirmation } from "@/components/shared/use-action-confirmation";
import { useListSelection } from "@/lib/list-selection";
import { GraphCoverAIBadge, GraphCoverAIEditor } from "@/features/graph/graph-cover-ai";
import { ErrorState, LoadingState } from "@/components/shared/page-elements";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import type { Graph } from "@/types/graphs";
import { type ShelfBook, shelfStatus, shelfRecency } from "./graph-workspace-model";
import { GraphImportButton } from './graph-import-button';
import { exportGraphArchive } from './graph-transfer';

/** 三个纯矢量模板（paper/midnight/sunrise）没有实拍底图，用调色板色块当缩略图。 */
const TEMPLATE_SWATCHES = {
  paper: "linear-gradient(135deg, #f4f0e8 0%, #d9d1c2 55%, #445849 100%)",
  midnight: "linear-gradient(135deg, #171c35 0%, #30395f 55%, #a5b4fc 100%)",
  sunrise: "linear-gradient(135deg, #fff0df 0%, #ffd2ac 55%, #db754c 100%)",
} as const;

function GraphCoverEditor({ book, onClose }: { book?: ShelfBook; onClose: () => void }) {
  const { workspaceId = "" } = useParams();
  const queryClient = useQueryClient();
  const save = useMutation({
    mutationFn: (payload: Parameters<typeof updateGraphCover>[1]) => updateGraphCover(book!.graphId!, payload),
    onSuccess: (view) => {
      void queryClient.invalidateQueries({ queryKey: workspaceQueryKey(workspaceId, "graphs") });
      void queryClient.invalidateQueries({ queryKey: workspaceQueryKey(workspaceId, "graph", book?.graphId) });
      // 后端一直在回传 used_default，但此前前端从不读它：降级封面（生成失败退回默认
      // 封面）会伪装成"成功"。这里如实说明，用户才知道封面为什么不是定制的。
      if (view.used_default) {
        toast.warning("已使用默认封面", { description: "定制封面暂未生成，可稍后重新生成。", scope: `${workspaceId}:${book?.graphId}`, context: book?.title });
      } else {
        toast.success("封面已更新");
      }
      onClose();
    },
    onError: (error) => toast.error(error),
  });
  function upload(file?: File) {
    if (!file) return;
    if (!['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(file.type) || file.size > 2 * 1024 * 1024) {
      toast.error("请选择不超过 2 MB 的 PNG、JPG、WebP 或 GIF 图片");
      return;
    }
    const reader = new FileReader();
    reader.onload = () => save.mutate({ mode: "image", image_data_url: String(reader.result) });
    reader.onerror = () => toast.error("图片读取失败，请重新选择");
    reader.readAsDataURL(file);
  }
  return (
    <Dialog open={Boolean(book)} onOpenChange={(open) => { if (!open && !save.isPending) onClose(); }}>
      <DialogContent className="max-h-[calc(100vh-2rem)] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>替换「{book?.title}」的封面</DialogTitle>
          <DialogDescription>选择模板、上传图片、恢复默认插画，或让模型生成一张。</DialogDescription>
        </DialogHeader>
        {book ? <img className="mx-auto max-h-36 w-auto rounded-lg object-contain" src={book.cover} onError={(event) => { if (event.currentTarget.getAttribute("src") !== defaultGraphCover) event.currentTarget.src = defaultGraphCover; }} alt={`${book.title} 当前封面`} /> : null}
        <div className="grid grid-cols-4 gap-2">
          {([
            { id: "ancient", label: "古风", color: "text-white", image: "/graph-covers/ancient.jpg" },
            { id: "literature", label: "文学", color: "text-white", image: "/graph-covers/literature.jpg" },
            { id: "history", label: "历史", color: "text-white", image: "/graph-covers/history.jpg" },
            { id: "science", label: "理科", color: "text-white", image: "/graph-covers/science.jpg" },
            { id: "chemistry", label: "化学", color: "text-white", image: "/graph-covers/chemistry.jpg" },
            { id: "paper", label: "纸感", color: "text-foreground", image: "" },
            { id: "midnight", label: "星夜", color: "text-white", image: "" },
            { id: "sunrise", label: "晨光", color: "text-foreground", image: "" },
          ] as const).map((template) => (
              <Button key={template.id} className={`h-16 ${template.color} relative overflow-hidden border-0`} style={template.image ? { backgroundImage: `linear-gradient(180deg, transparent 20%, rgba(0,0,0,.65)), url(${template.image})`, backgroundSize: "cover", backgroundPosition: "center" } : { backgroundImage: TEMPLATE_SWATCHES[template.id] }} disabled={save.isPending} variant="outline" onClick={() => save.mutate({ mode: "template", template: template.id })}>
              {template.label}
            </Button>
          ))}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button disabled={save.isPending} onClick={() => save.mutate({ mode: "generated" })}><Sparkles className="size-4" />{save.isPending ? "处理中…" : "恢复默认封面"}</Button>
          <label className="inline-flex cursor-pointer items-center rounded-lg border px-3 py-2 text-sm">
            上传图片
            <input className="sr-only" type="file" accept="image/png,image/jpeg,image/webp,image/gif" disabled={save.isPending} onChange={(event) => { upload(event.target.files?.[0]); event.target.value = ""; }} />
          </label>
          <span className="text-xs text-muted-foreground">默认封面按标题主题匹配内置插画，不调用模型；上传最大 2 MB</span>
        </div>
        {book?.graphId ? <GraphCoverAIEditor busy={save.isPending} graphId={book.graphId} /> : null}
      </DialogContent>
    </Dialog>
  );
}

export function GraphBookshelf({
  books,
  selectedId,
  onDelete,
  onOpen,
  onReview,
  onStartGoal,
  onStartLearning,
}: {
  books: ShelfBook[];
  selectedId?: string;
  onDelete: (book: ShelfBook) => void;
  onOpen: (book: ShelfBook) => void;
  onReview: (book: ShelfBook) => void;
  onStartGoal: () => void;
  onStartLearning: (book: ShelfBook) => void;
}) {
  useUiLocale();
  const [searchParams, setSearchParams] = useSearchParams();
  const queryClient = useQueryClient();
  const view: "shelf" | "list" = searchParams.get("view") === "list" ? "list" : "shelf";
  const search = searchParams.get("q") ?? "";
  const status = searchParams.get("status") || "all";
  const sort = searchParams.get("sort") === "recent" ? "recent" : "default";
  const requestedPage = Number(searchParams.get("page") || "1");
  const requestedPageSize = Number(searchParams.get("pageSize") || "12");
  const pageSize = [12, 24, 48].includes(requestedPageSize) ? requestedPageSize : 12;
  const updateShelfParams = (patch: Record<string, string>, replace = false) => {
    const next = new URLSearchParams(searchParams);
    for (const [key, value] of Object.entries(patch)) {
      if (value) next.set(key, value);
      else next.delete(key);
    }
    if (next.toString() !== searchParams.toString()) {
      setSearchParams(next, { replace, preventScrollReset: true });
    }
  };
  const setView = (next: "shelf" | "list") => updateShelfParams({ view: next === "shelf" ? "" : next });
  const setSearch = (next: string) => updateShelfParams({ q: next, page: "" }, true);
  const setStatus = (next: string) => updateShelfParams({ status: next === "all" ? "" : next, page: "" });
  const setSort = (next: string) => updateShelfParams({ sort: next === "default" ? "" : next, page: "" });
  const [coverBook, setCoverBook] = useState<ShelfBook>();
  const [historyBook, setHistoryBook] = useState<ShelfBook>();
  const [batchBusy, setBatchBusy] = useState(false);
  const { confirm, dialog: confirmDialog } = useActionConfirmation();
  const { workspaceId = "" } = useParams();
  const revisions = useQuery({
    queryKey: workspaceQueryKey(workspaceId, "graph-revisions", historyBook?.graphId),
    queryFn: () => listGraphRevisions(historyBook!.graphId!),
    enabled: Boolean(historyBook?.graphId),
  });
  const term = search.trim().toLocaleLowerCase();
  const visibleBooks = useMemo(() => {
    const list = books.filter((book) => (
      (status === "all" || shelfStatus(book) === status) &&
      (!term || `${book.title} ${book.summary}`.toLocaleLowerCase().includes(term))
    ));
    if (sort === "recent") {
      list.sort((a, b) => (b.lastStudiedAt ? Date.parse(b.lastStudiedAt) : 0) - (a.lastStudiedAt ? Date.parse(a.lastStudiedAt) : 0));
    }
    return list;
  }, [books, sort, status, term]);

  const totalPages = Math.max(1, Math.ceil(visibleBooks.length / pageSize));
  const safePage = Math.min(Math.max(1, Number.isSafeInteger(requestedPage) ? requestedPage : 1), totalPages);
  const pagedBooks = useMemo(
    () => visibleBooks.slice((safePage - 1) * pageSize, safePage * pageSize),
    [pageSize, safePage, visibleBooks],
  );
  const pageBookIds = useMemo(() => pagedBooks.map((book) => book.id), [pagedBooks]);
  const selection = useListSelection(pageBookIds);
  const selectedBooks = useMemo(
    () => books.filter((book) => selection.selectedIds.has(book.id)),
    [books, selection.selectedIds],
  );
  const selectedExportableBooks = useMemo(
    () => selectedBooks.filter((book) => Boolean(book.graphId)),
    [selectedBooks],
  );
  const allFilteredIds = useMemo(() => visibleBooks.map((book) => book.id), [visibleBooks]);
  const allFilteredSelected =
    allFilteredIds.length > 0 && allFilteredIds.every((id) => selection.selectedIds.has(id));

  async function shareBook(book: ShelfBook) {
    const path = `/w/${encodeURIComponent(workspaceId)}/graphs/${encodeURIComponent(book.graphId!)}`;
    try {
      await navigator.clipboard.writeText(new URL(path, window.location.origin).href);
      toast.success("图谱链接已复制，仅有权限的成员可以打开");
    } catch {
      toast.error("无法复制图谱链接");
    }
  }

  async function exportBook(book: ShelfBook) {
    try {
      const graph = await getGraph(book.graphId!);
      await exportGraphArchive([graph], book.title);
    } catch (error) {
      toast.error(error instanceof Error ? error : '无法导出图谱');
    }
  }

  async function exportSelectedBooks() {
    if (!selectedExportableBooks.length || batchBusy) return;
    setBatchBusy(true);
    try {
      const exported: Graph[] = [];
      for (const book of selectedExportableBooks) {
        try {
          exported.push(await getGraph(book.graphId!));
        } catch {
          // skip failed graph export
        }
      }
      if (!exported.length) {
        toast.error("无法导出选中的图谱");
        return;
      }
      await exportGraphArchive(exported);
      const failed = selectedExportableBooks.length - exported.length;
      if (failed) toast.warning(`已导出 ${exported.length} 本图谱，${failed} 本读取失败`);
      else toast.success(`已导出 ${exported.length} 本图谱`);
    } catch (error) {
      toast.error(error instanceof Error ? error : '无法导出图谱');
    } finally {
      setBatchBusy(false);
    }
  }

  async function deleteSelectedBooks(targets: ShelfBook[]) {
    if (!targets.length || batchBusy) return;
    setBatchBusy(true);
    try {
      const deletedIds: string[] = [];
      for (const book of targets) {
        try {
          const impact = await getGoalDeleteImpact(book.goalId);
          await deleteGoal(book.goalId, impact.confirmation_text);
          deletedIds.push(book.id);
        } catch {
          // continue deleting remaining selected books
        }
      }
      selection.removeIds(deletedIds);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: workspaceQueryKey(workspaceId, "graphs") }),
        queryClient.invalidateQueries({ queryKey: workspaceQueryKey(workspaceId, "goals") }),
        queryClient.invalidateQueries({ queryKey: workspaceQueryKey(workspaceId, "dashboard") }),
      ]);
      const failed = targets.length - deletedIds.length;
      if (failed === 0) toast.success(`已删除 ${deletedIds.length} 项`);
      else if (deletedIds.length > 0) toast.warning(`已删除 ${deletedIds.length} 项，${failed} 项失败`);
      else toast.error("批量删除失败");
    } finally {
      setBatchBusy(false);
    }
  }

  return (
    <section className="graph-library graph-library--compact" aria-label={translateUi("图谱书架", "Graph library")}>
      <GraphCoverEditor book={coverBook} onClose={() => setCoverBook(undefined)} />
      <header className="graph-library__header">
        <div className="flex flex-wrap items-center gap-3">
          <h1>{translateUi("图谱书架", "Graph library")}</h1>
          <nav aria-label="学习视图切换" className="inline-flex items-center gap-1 rounded-lg bg-muted/60 p-0.5 text-xs">
            <span aria-current="page" className="rounded-md bg-background px-2.5 py-1 font-medium text-foreground shadow-xs">{translateUi("知识图谱", "Knowledge graph")}</span>
            <Link className="rounded-md px-2.5 py-1 text-muted-foreground transition-colors hover:text-foreground" to={`/w/${workspaceId}/learning-plan`}>{translateUi("学习计划", "Learning plan")}</Link>
            <Link className="rounded-md px-2.5 py-1 text-muted-foreground transition-colors hover:text-foreground" to={`/w/${workspaceId}/capabilities`}>{translateUi("能力成长", "Learning growth")}</Link>
          </nav>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <GraphImportButton />
          <Button onClick={onStartGoal} size="sm"><BookPlus className="size-4" />新建学习意向</Button>
        </div>
      </header>
      <div className="graph-library__toolbar">
        <ClearableSearchInput
          aria-label="搜索学习图谱"
          containerClassName="graph-library__search"
          onChange={setSearch}
          placeholder="搜索学习图谱…"
          type="search"
          value={search}
        />
        <Select value={status} onValueChange={setStatus}>
          <SelectTrigger aria-label="按学习状态筛选" size="sm"><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value="all">全部状态</SelectItem>
            <SelectItem value="new">尚未开始</SelectItem>
            <SelectItem value="learning">{translateUi("正在学习", "Learning")}</SelectItem>
            <SelectItem value="mastered">已掌握</SelectItem>
            <SelectItem value="review">待审核</SelectItem>
            <SelectItem value="goal">学习意向</SelectItem>
          </SelectContent>
        </Select>
        <Select value={sort} onValueChange={setSort}>
          <SelectTrigger aria-label="书架排序" size="sm" className="graph-library__sort"><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value="default">默认排序</SelectItem>
            <SelectItem value="recent">最近学习</SelectItem>
          </SelectContent>
        </Select>
        <div className="graph-library__view-switch" role="group" aria-label="图谱书架视图">
          <Button aria-label="卡片视图" aria-pressed={view === "shelf"} onClick={() => setView("shelf")} size="icon-sm" title="卡片视图" variant={view === "shelf" ? "secondary" : "ghost"}><LayoutGrid /></Button>
          <Button aria-label="列表视图" aria-pressed={view === "list"} onClick={() => setView("list")} size="icon-sm" title="列表视图" variant={view === "list" ? "secondary" : "ghost"}><List /></Button>
        </div>
        {books.length ? (
          <Button
            aria-pressed={selection.multiSelect}
            disabled={batchBusy}
            onClick={selection.toggleMultiSelect}
            size="sm"
            type="button"
            variant={selection.multiSelect ? "secondary" : "outline"}
          >
            <SquareCheck className="size-4" />
            {selection.multiSelect ? translateUi("退出多选", "Exit selection") : translateUi("多选", "Select multiple")}
          </Button>
        ) : null}
      </div>
      {selection.multiSelect && pagedBooks.length > 0 ? (
        <div
          aria-label="图谱书架批量操作"
          className="flex flex-wrap items-center gap-2 rounded-xl border bg-muted/30 px-3 py-2 text-xs"
          role="region"
        >
          <label className="flex items-center gap-2 text-sm">
            <Checkbox
              aria-label="全选当前页图谱"
              checked={selection.visibleCheckboxState}
              disabled={batchBusy}
              onCheckedChange={(checked) => selection.toggleVisible(checked === true)}
            />
            全选当前页
          </label>
          {visibleBooks.length > pagedBooks.length ? (
            <Button
              disabled={batchBusy}
              onClick={() => (allFilteredSelected ? selection.clear() : selection.selectAll(allFilteredIds))}
              size="xs"
              type="button"
              variant="link"
            >
              {allFilteredSelected ? translateUi("取消全选", "Deselect all") : `全选筛选结果 (${visibleBooks.length})`}
            </Button>
          ) : null}
          <span className="tabular-nums text-muted-foreground">
            {translateUi("已选", "Selected ")} {selection.selectedCount} {translateUi("项", " items")}
            {selection.otherSelectedCount > 0 ? `（本页 ${selection.selectedVisibleCount} 项，其他页 ${selection.otherSelectedCount} 项）` : ""}
          </span>
          <div className="ml-auto flex flex-wrap items-center gap-1.5">
            <Button
              disabled={batchBusy || !selectedExportableBooks.length}
              onClick={() => void exportSelectedBooks()}
              size="xs"
              type="button"
              variant="outline"
            >
              <Download className="size-3.5" />
              批量导出{selectedExportableBooks.length ? ` (${selectedExportableBooks.length})` : ""}
            </Button>
            <Button
              disabled={batchBusy || !selectedBooks.length}
              onClick={() =>
                confirm({
                  title: `永久删除选中的 ${selectedBooks.length} 个图谱 / 学习目标？`,
                  description: "删除后将同时移除对应的知识图谱、节点与学习路线，此操作不可撤销。",
                  label: `删除 ${selectedBooks.length} 项`,
                  destructive: true,
                  run: () => void deleteSelectedBooks(selectedBooks),
                })
              }
              size="xs"
              type="button"
              variant="destructive"
            >
              <Trash2 className="size-3.5" />
              {translateUi("批量删除", "Delete selected")}
            </Button>
            {selection.selectedCount > 0 ? (
              <Button disabled={batchBusy} onClick={selection.clear} size="xs" type="button" variant="ghost">
                {translateUi("取消选择", "Deselect")}
              </Button>
            ) : null}
          </div>
        </div>
      ) : null}
      <div className={cn("graph-library__shelves", view === "list" && "graph-library__shelves--list")}>
        {pagedBooks.map((entry) => {
          const selected = selection.multiSelect ? selection.selectedIds.has(entry.id) : selectedId === entry.id;
          const percent = Math.round(entry.masteryProgress * 100);
          const state = shelfStatus(entry);
          const showProgress = Boolean(entry.graphId && !entry.needsReview);
          return (
            <article className={cn("graph-library__book relative", selected && "is-active ring-1 ring-ring")} key={entry.id}>
              {selection.multiSelect ? (
                <Checkbox
                  aria-label={`选择图谱「${entry.title}」`}
                  className="absolute left-3 top-3 z-10 bg-background"
                  disabled={batchBusy}
                  {...selection.checkboxProps(entry.id)}
                />
              ) : null}
              <button aria-pressed={selected} aria-label={selection.multiSelect ? `勾选「${entry.title}」` : `打开「${entry.title}」`} className="graph-library__book-open" onClick={(event) => {
                if (selection.multiSelect) {
                  selection.toggleItem(entry.id, { shiftKey: event.shiftKey });
                  return;
                }
                onOpen(entry);
              }} type="button">
                <span className="graph-library__spine" style={{ backgroundImage: `url("${entry.cover}"), url("${defaultGraphCover}")`, backgroundSize: "cover", backgroundPosition: "center" }} />
                <span className="graph-library__book-copy">
                  <strong title={entry.title}>{entry.title}</strong>
                  <small title={entry.summary}>{entry.summary}</small>
                </span>
              </button>
              <div className="graph-library__book-progress">
                <div className="graph-library__progress-label">
                  <span>{entry.needsReview ? "发布后可开始学习" : !entry.graphId ? "尚未生成图谱"
                    : entry.nodeCount != null && entry.masteredCount != null ? `已掌握 ${entry.masteredCount} / ${entry.nodeCount} 个知识点` : "暂无掌握进度"}</span>
                  {entry.coverAiActive && entry.graphId ? <GraphCoverAIBadge graphId={entry.graphId} /> : null}
                  {showProgress && entry.nodeCount != null && entry.masteredCount != null && <span>{percent}%</span>}
                </div>
                {showProgress && <div
                  aria-label="知识点掌握进度"
                  aria-valuenow={entry.nodeCount != null && entry.masteredCount != null ? percent : undefined}
                  className="h-1.5 overflow-hidden rounded-full bg-muted"
                  role="progressbar"
                ><div className="h-full rounded-full bg-primary" style={{ width: `${percent}%` }} /></div>}
              </div>
              <div className="graph-library__book-actions">
                <small title={entry.lastStudiedAt ?? undefined}>{shelfRecency(entry)}</small>
                <Button onClick={() => entry.needsReview ? onReview(entry) : onStartLearning(entry)} size="xs" variant={entry.needsReview || !entry.graphId ? "secondary" : "default"}>
                  {entry.needsReview ? "去审核" : !entry.graphId ? "继续澄清" : state === "new" ? "开始学习" : translateUi("继续学习", "Continue learning")}
                  <ArrowRight className="size-3.5" />
                </Button>
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button aria-label={`「${entry.title}」的更多操作`} size="icon-sm" variant="ghost"><MoreHorizontal /></Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end" className="min-w-36">
                    {entry.graphId && <>
                      <DropdownMenuItem onSelect={() => setCoverBook(entry)}>更换封面</DropdownMenuItem>
                      <DropdownMenuItem onSelect={() => setHistoryBook(entry)}>版本记录</DropdownMenuItem>
                      <DropdownMenuItem onSelect={() => void shareBook(entry)}>分享图谱链接</DropdownMenuItem>
                      <DropdownMenuItem onSelect={() => void exportBook(entry)}>导出图谱（JSON）</DropdownMenuItem>
                      <DropdownMenuSeparator />
                    </>}
                    <DropdownMenuItem variant="destructive" onSelect={() => onDelete(entry)}><Trash2 />{entry.graphId ? "删除图谱" : "删除学习目标"}</DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
              </div>
            </article>
          );
        })}
        {!books.length ? (
          <div className="graph-library__empty"><p>还没有学习图谱</p><Button onClick={onStartGoal} size="sm" variant="outline">创建第一本图谱</Button></div>
        ) : !visibleBooks.length ? (
          <div className="graph-library__empty"><p>没有匹配的图谱</p><Button onClick={() => updateShelfParams({ q: "", status: "", page: "" })} size="sm" variant="outline">清除搜索和筛选</Button></div>
        ) : null}
      </div>
      {visibleBooks.length > pageSize || pageSize !== 12 ? (
        <Pagination
          onPageChange={(nextPage) => updateShelfParams({ page: nextPage === 1 ? "" : String(nextPage) })}
          onPageSizeChange={(size) => updateShelfParams({ page: "", pageSize: size === 12 ? "" : String(size) })}
          page={safePage}
          pageSize={pageSize}
          sizes={[12, 24, 48]}
          total={visibleBooks.length}
        />
      ) : null}
      {confirmDialog}
      <Dialog open={Boolean(historyBook)} onOpenChange={(open) => { if (!open) setHistoryBook(undefined); }}>
        <DialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto">
          <DialogHeader><DialogTitle>版本记录</DialogTitle><DialogDescription>{historyBook?.title}{historyBook?.revision != null && ` · 当前修订 ${historyBook.revision}`}</DialogDescription></DialogHeader>
          {revisions.isPending ? <LoadingState label="正在读取版本记录…" /> : revisions.isError ? (
            <ErrorState message="无法读取版本记录" onRetry={() => void revisions.refetch()} />
          ) : revisions.data.length ? (
            <ul className="divide-y text-sm">
              {revisions.data.map((revision) => <li key={revision.id} className="flex flex-wrap justify-between gap-2 py-2"><span>{translateUi("修订", "Revision")} {revision.revision}</span><time dateTime={revision.created_at} className="text-muted-foreground">{new Date(revision.created_at).toLocaleString(uiLocale())}</time></li>)}
            </ul>
          ) : <p className="text-sm text-muted-foreground">暂无历史记录</p>}
        </DialogContent>
      </Dialog>
    </section>
  );
}
