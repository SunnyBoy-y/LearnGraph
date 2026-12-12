import { useMemo, useState } from "react";
import { Bookmark, BookMarked, BookOpenCheck, Download, Highlighter, Link2, Pencil, Search, StickyNote, Trash2, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { tx, useI18n } from "@/lib/i18n";
import type { ReaderMark } from "./reader-marks";
import { readerVocabularyContext } from "./reader-vocabulary";
import { ReaderVocabularyReview } from "./reader-vocabulary-review";
import { ReaderVocabularyExportDialog } from "./reader-vocabulary-export-dialog";
import type { VocabularyExportSource } from "./reader-vocabulary-export";

type Props = {
  marks: ReaderMark[];
  currentPage: number;
  onNavigate: (mark: ReaderMark) => void;
  onToggleBookmark: () => void;
  onEditNote: (mark: ReaderMark) => void;
  onRemove: (mark: ReaderMark) => boolean;
  onLinkNote?: (mark: ReaderMark) => void;
  sourceFile?: VocabularyExportSource;
};

export function ReaderMarksPanel({ marks, currentPage, onNavigate, onToggleBookmark, onEditNote, onRemove, onLinkNote, sourceFile }: Props) {
  useI18n();
  const [query, setQuery] = useState("");
  const [kind, setKind] = useState<"all" | "vocabulary" | ReaderMark["kind"]>("all");
  const [removing, setRemoving] = useState<ReaderMark>();
  const [reviewing, setReviewing] = useState(false);
  const [exporting, setExporting] = useState(false);
  const term = query.trim().toLocaleLowerCase();
  const vocabularyCount = marks.filter(mark => readerVocabularyContext(mark)).length;
  const groups = useMemo(() => {
    const result = new Map<number, ReaderMark[]>();
    const matches = marks.filter(mark => {
      const vocabulary = readerVocabularyContext(mark);
      return (kind === "all" || mark.kind === kind || (kind === "vocabulary" && vocabulary)) &&
        (!term || `${mark.text}\n${mark.note ?? ""}\n${vocabulary?.context ?? ""}`.toLocaleLowerCase().includes(term));
    });
    matches.sort((left, right) => left.page - right.page || (left.rects[0]?.y ?? 1) - (right.rects[0]?.y ?? 1) || (left.rects[0]?.x ?? 0) - (right.rects[0]?.x ?? 0));
    for (const mark of matches) { const page = result.get(mark.page) ?? []; page.push(mark); result.set(mark.page, page); }
    return [...result];
  }, [marks, kind, term]);
  const reviewMarks = groups.flatMap(([, items]) => items).filter(mark => readerVocabularyContext(mark) && mark.note?.trim());
  const bookmarked = marks.some(mark => mark.kind === "bookmark" && mark.page === currentPage);
  const bookmarkLabel = bookmarked ? tx("移除本页书签", "Remove page bookmark") : tx("添加本页书签", "Bookmark this page");
  const kinds = [
    { value: "all", label: tx("全部标记", "All marks") }, { value: "highlight", label: tx("高亮", "Highlights") },
    { value: "note", label: tx("批注", "Notes") }, { value: "bookmark", label: tx("书签", "Bookmarks") },
    ...(vocabularyCount || kind === "vocabulary" ? [{ value: "vocabulary" as const, label: tx("词句", "Vocabulary") }] : []),
  ] as const;
  return <section aria-label={tx("阅读标记", "Reading marks")} className="min-w-0 space-y-2">
    <div className="flex items-center gap-2"><BookMarked className="size-4 shrink-0 text-muted-foreground" /><h3 className="min-w-0 flex-1 text-xs font-semibold">{tx("阅读标记", "Reading marks")} <span className="font-normal text-muted-foreground">{marks.length}</span></h3>{sourceFile && vocabularyCount ? <Button type="button" size="icon-sm" className="size-8" variant="ghost" data-reader-vocabulary-export title={tx("导出词句", "Export vocabulary")} aria-label={tx("导出词句", "Export vocabulary")} disabled={!reviewMarks.length} onClick={() => setExporting(true)}><Download className="size-4" /></Button> : null}{vocabularyCount ? <Button type="button" size="icon-sm" className="size-8" variant="ghost" data-reader-vocabulary-review title={tx("词句自测", "Vocabulary self-review")} aria-label={tx("词句自测", "Vocabulary self-review")} disabled={!reviewMarks.length} onClick={() => setReviewing(true)}><BookOpenCheck className="size-4" /></Button> : null}<Button type="button" size="icon-sm" className="size-8" variant="ghost" title={bookmarkLabel} aria-label={bookmarkLabel} aria-pressed={bookmarked} disabled={!Number.isSafeInteger(currentPage) || currentPage < 1} onClick={onToggleBookmark}><Bookmark className={bookmarked ? "size-4 fill-current" : "size-4"} /></Button></div>
    <div className="relative"><Search className="pointer-events-none absolute left-2 top-2 size-4 text-muted-foreground" /><Input type="search" aria-label={tx("搜索阅读标记", "Search reading marks")} placeholder={tx("搜索阅读标记", "Search reading marks")} className="h-8 pl-7 pr-8 text-xs" value={query} maxLength={500} onChange={event => setQuery(event.target.value)} />{query ? <Button type="button" size="icon-sm" variant="ghost" className="absolute right-0 top-0.5" title={tx("清除搜索", "Clear search")} aria-label={tx("清除标记搜索", "Clear mark search")} onClick={() => setQuery("")}><X className="size-3.5" /></Button> : null}</div>
    <Select value={kind} onValueChange={value => setKind(value as typeof kind)}><SelectTrigger aria-label={tx("阅读标记类型", "Reading mark type")} className="h-8 w-full text-xs"><SelectValue /></SelectTrigger><SelectContent>{kinds.map(item => <SelectItem key={item.value} value={item.value}>{item.label} · {item.value === "all" ? marks.length : item.value === "vocabulary" ? vocabularyCount : marks.filter(mark => mark.kind === item.value).length}</SelectItem>)}</SelectContent></Select>
    <div className="reader-marks-list max-h-[min(28dvh,16rem)] space-y-3 overflow-y-auto overscroll-contain pr-1" aria-label={tx("按页分组的阅读标记", "Reading marks by page")}>
      {!groups.length ? <p role="status" className="py-4 text-center text-xs text-muted-foreground">{marks.length ? tx("没有匹配的阅读标记", "No matching reading marks") : tx("暂无阅读标记", "No reading marks")}</p> : null}
      {groups.map(([page, items]) => <section key={page} aria-label={tx(`第 ${page} 页标记`, `Page ${page} marks`)}>
        <h4 className="sticky top-0 z-[1] bg-background py-1 text-xs font-medium text-muted-foreground">{tx(`第 ${page} 页`, `Page ${page}`)}{page === currentPage ? <span className="ml-2 font-normal">{tx("当前页", "Current page")}</span> : null}</h4>
        <ul className="divide-y">{items.map(mark => {
          const vocabulary = readerVocabularyContext(mark);
          const Icon = vocabulary ? BookOpenCheck : mark.kind === "note" ? StickyNote : mark.kind === "highlight" ? Highlighter : Bookmark;
          const label = vocabulary ? tx("词句", "Vocabulary") : mark.kind === "note" ? tx("批注", "Note") : mark.kind === "highlight" ? tx("高亮", "Highlight") : tx("书签", "Bookmark");
          return <li key={mark.id} className="min-w-0 py-1.5" data-reader-mark={mark.id}>
            <button type="button" className="block w-full min-w-0 rounded-sm px-1 py-1 text-left text-xs leading-5 hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" aria-label={tx(`定位第 ${page} 页${label}：${mark.note || mark.text || label}`, `Locate page ${page} ${label}: ${mark.note || mark.text || label}`)} title={mark.text || mark.note || label} onClick={() => onNavigate(mark)}>
              <span className="line-clamp-3 break-words [overflow-wrap:anywhere]">{mark.note || mark.text || label}</span>
              {mark.kind === "note" && mark.text ? <span className="mt-1 line-clamp-2 break-words text-muted-foreground [overflow-wrap:anywhere]">{mark.text}</span> : null}
            </button>
            <div className="flex items-center gap-1"><Icon className="ml-1 size-3 shrink-0 text-muted-foreground" /><span className="min-w-0 flex-1 text-[11px] text-muted-foreground">{label}</span>
              {mark.kind === "note" ? <><Button type="button" size="icon-sm" className="size-8" variant="ghost" title={vocabulary ? tx("编辑词句释义", "Edit vocabulary meaning") : tx("编辑批注", "Edit note")} aria-label={vocabulary ? tx(`编辑第 ${page} 页词句`, `Edit page ${page} vocabulary`) : tx(`编辑第 ${page} 页批注`, `Edit page ${page} note`)} onClick={() => onEditNote(mark)}><Pencil className="size-3.5" /></Button>{onLinkNote ? <Button type="button" size="icon-sm" className="size-8" variant="ghost" title={tx("关联批注到学习图谱", "Link note to learning graph")} aria-label={tx("关联批注到学习图谱", "Link note to learning graph")} onClick={() => onLinkNote(mark)}><Link2 className="size-3.5" /></Button> : null}</> : null}
              <Button type="button" size="icon-sm" className="size-8" variant="ghost" title={tx("删除标记", "Delete mark")} aria-label={tx(`删除第 ${page} 页${label}`, `Delete page ${page} ${label}`)} onClick={() => setRemoving(mark)}><Trash2 className="size-3.5" /></Button>
            </div>
          </li>;
        })}</ul>
      </section>)}
    </div>
    {reviewing ? <ReaderVocabularyReview marks={reviewMarks} onClose={() => setReviewing(false)} onNavigate={onNavigate} /> : null}
    {exporting && sourceFile ? <ReaderVocabularyExportDialog key={`${sourceFile.workspace_id}:${sourceFile.id}`} sourceFile={sourceFile} marks={reviewMarks} onClose={() => setExporting(false)} /> : null}
    <Dialog open={Boolean(removing)} onOpenChange={open => { if (!open) setRemoving(undefined); }}><DialogContent className="sm:max-w-md"><DialogHeader><DialogTitle>{tx("删除阅读标记", "Delete reading mark")}</DialogTitle><DialogDescription>{tx("仅删除这条本机标记，不修改 PDF、其他批注或图谱关联。", "Only this local mark will be deleted. The PDF, other notes, and graph links are not changed.")}</DialogDescription></DialogHeader><blockquote className="max-h-40 overflow-auto whitespace-pre-wrap break-words border-l-2 pl-3 text-sm [overflow-wrap:anywhere]">{removing?.note || removing?.text || tx("书签", "Bookmark")}</blockquote><DialogFooter><Button type="button" variant="outline" onClick={() => setRemoving(undefined)}>{tx("取消", "Cancel")}</Button><Button type="button" variant="destructive" aria-label={tx("确认删除标记", "Confirm mark deletion")} onClick={() => { if (removing && onRemove(removing)) setRemoving(undefined); }}><Trash2 className="size-4" />{tx("删除标记", "Delete mark")}</Button></DialogFooter></DialogContent></Dialog>
  </section>;
}
