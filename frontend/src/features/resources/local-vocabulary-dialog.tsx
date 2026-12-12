import { useContext, useEffect, useId, useMemo, useState } from "react";
import { BookOpenCheck, Columns2, MapPin, RefreshCcw } from "lucide-react";
import { useLocation, useNavigate } from "react-router-dom";
import { authStore } from "@/api/auth-store";
import { AuthContext } from "@/features/auth/auth-context-value";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Pagination } from "@/components/shared/pagination";
import { tx, useI18n } from "@/lib/i18n";
import type { FileRecord } from "@/types/files";
import { useLocalVocabulary, type LocalVocabularyEntry } from "./local-vocabulary";
import { ReaderVocabularyReview } from "./reader-vocabulary-review";
import { readerVocabularyContext } from "./reader-vocabulary";
import { indexVocabularyContexts, vocabularyContextKey } from "./reader-vocabulary-contexts";
import { VocabularyContextsDialog } from "./reader-vocabulary-contexts-dialog";

interface Props {
  userId: string;
  workspaceId: string;
  files: FileRecord[];
  onClose: () => void;
  onOpenSource: (entry: LocalVocabularyEntry) => void;
}

export function LocalVocabularyDialog({ userId, workspaceId, files, onClose, onOpenSource }: Props) {
  useI18n();
  const { entries, unreadableFiles, refresh } = useLocalVocabulary(userId, workspaceId, files);
  const [query, setQuery] = useState("");
  const [source, setSource] = useState("all");
  const [page, setPage] = useState(1);
  const [reviewing, setReviewing] = useState(false);
  const [comparingKey, setComparingKey] = useState<string>();
  const sourceId = useId();
  const sources = useMemo(() => [...new Map(entries.map(entry => [entry.file.id, entry.file])).values()], [entries]);
  const contextIndex = useMemo(() => indexVocabularyContexts(entries), [entries]);
  const compareTarget = entries.find(entry => entry.key === comparingKey);
  useEffect(() => { if (comparingKey && !compareTarget) setComparingKey(undefined); }, [comparingKey, compareTarget]);
  const term = query.trim().toLocaleLowerCase();
  const filtered = entries.filter(entry => (source === "all" || entry.file.id === source) && (!term || [entry.mark.text, entry.mark.note, readerVocabularyContext(entry.mark)?.context, entry.file.original_name, readerVocabularyContext(entry.mark)?.source_title].join("\n").toLocaleLowerCase().includes(term)));
  const currentPage = Math.min(page, Math.max(1, Math.ceil(filtered.length / 20)));
  const byKey = new Map(filtered.map(entry => [entry.key, entry]));
  const viewMarks = filtered.map(entry => ({ ...entry.mark, id: entry.key }));
  function openSource(entry: LocalVocabularyEntry) { onClose(); onOpenSource(entry); }

  return <Dialog open onOpenChange={open => { if (!open) onClose(); }}>
    <DialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-3xl">
      <DialogHeader>
        <DialogTitle>{tx("本机词句", "Local vocabulary")}</DialogTitle>
        <DialogDescription>{tx("本机记录 · 当前账户与工作空间 · 可访问的 PDF 资料", "On this device · Current account and workspace · Accessible PDFs")}</DialogDescription>
      </DialogHeader>
      <div className="grid min-w-0 gap-3 sm:grid-cols-2">
        <div className="space-y-1.5"><Label htmlFor={`${sourceId}-search`}>{tx("搜索", "Search")}</Label><Input id={`${sourceId}-search`} type="search" aria-label={tx("搜索本机词句", "Search local vocabulary")} value={query} maxLength={500} onChange={event => { setQuery(event.target.value); setPage(1); }} placeholder={tx("词句、释义、语境或文件名", "Text, meaning, context or filename")} /></div>
        <div className="space-y-1.5"><Label htmlFor={sourceId}>{tx("来源资料", "Source file")}</Label><select id={sourceId} aria-label={tx("按来源资料筛选", "Filter by source file")} className="h-8 w-full min-w-0 rounded-lg border border-input bg-background px-2 text-sm" value={source} onChange={event => { setSource(event.target.value); setPage(1); }}>
          <option value="all">{tx("全部来源", "All sources")}</option>
          {sources.map(file => <option key={file.id} value={file.id}>{file.original_name}{sources.filter(item => item.original_name === file.original_name).length > 1 ? ` · ${file.id.slice(0, 8)}` : ""}</option>)}
        </select></div>
      </div>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p role="status" className="text-xs text-muted-foreground">{tx(`${filtered.length} 条词句 · ${sources.length} 份资料`, `${filtered.length} notes · ${sources.length} source files`)}</p>
        <div className="flex shrink-0 items-center gap-1">
          <Button type="button" size="icon-sm" variant="ghost" aria-label={tx("重新读取本机词句", "Reload local vocabulary")} title={tx("重新读取本机词句", "Reload local vocabulary")} onClick={refresh} data-local-vocabulary-reload><RefreshCcw /></Button>
          <Button size="sm" variant="outline" disabled={!filtered.length} onClick={() => setReviewing(true)}><BookOpenCheck />{tx("词句自测", "Vocabulary self-review")}</Button>
        </div>
      </div>
      {unreadableFiles ? <p role="alert" className="break-words text-xs text-muted-foreground">{tx(`${unreadableFiles} 份资料的本机标记未能完整读取；记录未改写。`, `Local marks from ${unreadableFiles} files could not be fully read. No records were changed.`)}</p> : null}
      <ul aria-label={tx("本机词句列表", "Local vocabulary list")} className="max-h-[44dvh] min-w-0 divide-y overflow-y-auto overscroll-contain">
        {filtered.slice((currentPage - 1) * 20, currentPage * 20).map(entry => <li key={entry.key} className="min-w-0 space-y-1.5 py-3" data-local-vocabulary-row>
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0 flex-1"><p className="break-words text-sm font-medium [overflow-wrap:anywhere]">{entry.mark.text}</p><p className="mt-1 line-clamp-2 whitespace-pre-wrap break-words text-sm text-muted-foreground [overflow-wrap:anywhere]">{entry.mark.note}</p></div>
            <div className="flex shrink-0 gap-1">
              {(contextIndex.get(vocabularyContextKey(entry.mark.text, true))?.length ?? 0) > 1 ? <Button type="button" size="icon-sm" variant="ghost" data-vocabulary-context-compare aria-label={tx(`对照语境：${entry.mark.text}`, `Compare contexts: ${entry.mark.text}`)} title={tx("对照词句语境", "Compare saved contexts")} onClick={() => setComparingKey(entry.key)}><Columns2 /></Button> : null}
              <Button type="button" size="icon-sm" variant="ghost" aria-label={tx(`打开原文：${entry.file.original_name} · 第 ${entry.mark.page} 页`, `Open source: ${entry.file.original_name} · Page ${entry.mark.page}`)} title={tx("打开词句原文", "Open vocabulary source")} onClick={() => openSource(entry)}><MapPin /></Button>
            </div>
          </div>
          <p className="flex min-w-0 flex-wrap gap-x-2 text-xs text-muted-foreground"><span className="min-w-0 break-words [overflow-wrap:anywhere]">{entry.file.original_name}</span><span>{tx(`第 ${entry.mark.page} 页`, `Page ${entry.mark.page}`)}</span></p>
        </li>)}
      </ul>
      {!filtered.length ? <p role="status" className="py-4 text-center text-sm text-muted-foreground">{entries.length ? tx("没有匹配的本机词句", "No matching local vocabulary") : tx("这些资料中暂无本机词句", "No local vocabulary in these files")}</p> : null}
      <Pagination page={currentPage} pageSize={20} total={filtered.length} onPageChange={setPage} />
      <DialogFooter><Button variant="outline" onClick={onClose}>{tx("关闭", "Close")}</Button></DialogFooter>
      {reviewing ? <ReaderVocabularyReview marks={viewMarks} sourceLabel={mark => byKey.get(mark.id)?.file.original_name} onClose={() => setReviewing(false)} onNavigate={mark => { const entry = byKey.get(mark.id); if (entry) openSource(entry); }} /> : null}
      {compareTarget ? <VocabularyContextsDialog key={JSON.stringify([compareTarget.key, compareTarget.mark.text])} target={compareTarget} entries={entries} onClose={() => setComparingKey(undefined)} onOpenSource={openSource} /> : null}
    </DialogContent>
  </Dialog>;
}

export function LocalVocabularyButton({ workspaceId, files }: { workspaceId: string; files: FileRecord[] }) {
  useI18n();
  const auth = useContext(AuthContext);
  const sessionUser = authStore.getSession()?.userId;
  const userId = auth?.authenticated ? auth.userId || sessionUser || "" : sessionUser ?? "local";
  const [open, setOpen] = useState(false);
  const navigate = useNavigate();
  const location = useLocation();
  return <>
    <Button type="button" size="icon" variant="outline" className="size-9 shrink-0" data-local-vocabulary-trigger aria-label={tx("本机词句", "Local vocabulary")} title={tx("本机词句", "Local vocabulary")} disabled={!userId || !workspaceId || !files.length} onClick={() => setOpen(true)}><BookOpenCheck /></Button>
    {open && userId ? <LocalVocabularyDialog key={JSON.stringify([userId, workspaceId])} userId={userId} workspaceId={workspaceId} files={files} onClose={() => setOpen(false)} onOpenSource={entry => {
      const query = new URLSearchParams({ mark: entry.mark.id, fromLibrary: location.search });
      navigate(`/w/${encodeURIComponent(workspaceId)}/documents/${encodeURIComponent(entry.file.id)}?${query}`);
    }} /> : null}
  </>;
}
