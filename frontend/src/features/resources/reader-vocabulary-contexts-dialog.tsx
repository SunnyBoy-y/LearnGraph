import { useId, useState } from "react";
import { MapPin } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { Pagination } from "@/components/shared/pagination";
import { tx, useI18n } from "@/lib/i18n";
import type { LocalVocabularyEntry } from "./local-vocabulary";
import { readerVocabularyContext } from "./reader-vocabulary";
import { matchingVocabularyContexts } from "./reader-vocabulary-contexts";
import { ReaderSavedContext } from "./reader-saved-context";

export function VocabularyContextsDialog({ target, entries, onClose, onOpenSource }: {
  target: LocalVocabularyEntry;
  entries: LocalVocabularyEntry[];
  onClose: () => void;
  onOpenSource: (entry: LocalVocabularyEntry) => void;
}) {
  useI18n();
  const caseId = useId();
  const [includeCaseVariants, setIncludeCaseVariants] = useState(false);
  const [page, setPage] = useState(1);
  const matches = matchingVocabularyContexts(entries, target.mark.text, includeCaseVariants);
  const currentPage = Math.min(page, Math.max(1, Math.ceil(matches.length / 6)));
  const fileCount = new Set(matches.map(entry => entry.file.id)).size;

  return <Dialog open onOpenChange={open => { if (!open) onClose(); }}>
    <DialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto transition-[opacity,transform] sm:max-w-4xl">
      <DialogHeader>
        <DialogTitle>{tx("语境对照", "Compare contexts")}</DialogTitle>
        <DialogDescription>{tx("匹配的原选区 · 当前可访问资料", "Matching saved selections · Accessible source files")}</DialogDescription>
      </DialogHeader>
      <h3 className="max-h-20 overflow-y-auto break-words text-lg font-semibold [overflow-wrap:anywhere]">{target.mark.text}</h3>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2"><Checkbox id={caseId} aria-label={tx("包含大小写变体", "Include capitalization variants")} checked={includeCaseVariants} onCheckedChange={checked => { setIncludeCaseVariants(checked === true); setPage(1); }} /><Label htmlFor={caseId}>{tx("包含大小写变体", "Include capitalization variants")}</Label></div>
        <p role="status" className="text-xs text-muted-foreground">{tx(`${matches.length} 条记录 · ${fileCount} 份资料`, `${matches.length} records · ${fileCount} source files`)}</p>
      </div>
      <ol aria-label={tx("保存的词句语境", "Saved vocabulary contexts")} className="grid max-h-[52dvh] min-w-0 gap-x-6 overflow-y-auto overscroll-contain sm:grid-cols-2">
        {matches.slice((currentPage - 1) * 6, currentPage * 6).map(entry => {
          const context = readerVocabularyContext(entry.mark)?.context;
          return <li key={entry.key} className="min-w-0 space-y-3 border-t py-3" data-vocabulary-context-row>
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0"><h4 className="break-words text-sm font-medium [overflow-wrap:anywhere]">{entry.mark.text}</h4><p className="mt-1 break-words text-xs text-muted-foreground [overflow-wrap:anywhere]">{entry.file.original_name} · {tx(`第 ${entry.mark.page} 页`, `Page ${entry.mark.page}`)}</p></div>
              <Button type="button" size="icon-sm" variant="ghost" title={tx("打开词句原文", "Open vocabulary source")} aria-label={tx(`打开原文：${entry.file.original_name} · 第 ${entry.mark.page} 页`, `Open source: ${entry.file.original_name} · Page ${entry.mark.page}`)} onClick={() => onOpenSource(entry)}><MapPin /></Button>
            </div>
            <div className="space-y-1.5"><p className="text-xs font-medium text-muted-foreground">{tx("保存的语境", "Saved context")}</p>
              {context?.trim() ? <blockquote aria-label={tx("保存的语境", "Saved context")} className="max-h-40 overflow-y-auto whitespace-pre-wrap break-words border-l-2 pl-3 text-sm leading-6 [overflow-wrap:anywhere]"><ReaderSavedContext selection={entry.mark.text} context={context} /></blockquote> : <p role="status" className="text-sm text-muted-foreground">{tx("未保存可用的原文语境", "No usable source context was saved")}</p>}
            </div>
            <div className="space-y-1.5"><p className="text-xs font-medium text-muted-foreground">{tx("个人释义", "Personal meaning")}</p><p className="max-h-40 overflow-y-auto whitespace-pre-wrap break-words text-sm leading-6 [overflow-wrap:anywhere]">{entry.mark.note}</p></div>
          </li>;
        })}
      </ol>
      {!matches.length ? <p role="status" className="py-4 text-sm text-muted-foreground">{tx("暂无匹配的保存语境", "No matching saved contexts")}</p> : null}
      <Pagination page={currentPage} pageSize={6} total={matches.length} onPageChange={setPage} />
      <DialogFooter><Button type="button" variant="outline" onClick={onClose}>{tx("关闭", "Close")}</Button></DialogFooter>
    </DialogContent>
  </Dialog>;
}
