import { useEffect, useMemo, useState } from "react";
import { BookOpen, ChevronLeft, ChevronRight, Eye, EyeOff, ListFilter, ListRestart, MapPin, Repeat2, Shuffle, TextCursorInput, Type } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { tx, useI18n } from "@/lib/i18n";
import type { ReaderMark } from "./reader-marks";
import { readerVocabularyContext } from "./reader-vocabulary";
import { ReaderSpellingRecall } from "./reader-spelling-recall";
import { createSourceCloze } from "./reader-cloze";
import { ReaderPronunciation } from "./reader-pronunciation-control";
import { ReaderSavedContext } from "./reader-saved-context";
import { shuffleRemainingReviewKeys } from "./reader-review-order";

type Props = { marks: ReaderMark[]; onClose: () => void; onNavigate: (mark: ReaderMark) => void; sourceLabel?: (mark: ReaderMark) => string | undefined };

export function ReaderVocabularyReview({ marks, onClose, onNavigate, sourceLabel }: Props) {
  useI18n();
  const [position, setPosition] = useState(0);
  const [revealedFor, setRevealedFor] = useState<string>();
  const [mode, setMode] = useState("meaning");
  const [retryKeys, setRetryKeys] = useState<Set<string>>(() => new Set());
  const [retryRound, setRetryRound] = useState<string[] | null>(null);
  const [order, setOrder] = useState<string[] | null>(null);
  const [run, setRun] = useState(0);
  const allEntries = useMemo(() => {
    const occurrences = new Map<string, number>();
    return marks.filter(mark => readerVocabularyContext(mark) && mark.note?.trim()).map(mark => {
      const identity = JSON.stringify([mark.id, mark.text, mark.note, mark.page, mark.rects, readerVocabularyContext(mark)]);
      const occurrence = occurrences.get(identity) ?? 0;
      occurrences.set(identity, occurrence + 1);
      return { key: JSON.stringify([identity, occurrence]), mark };
    });
  }, [marks]);
  const byKey = useMemo(() => new Map(allEntries.map(entry => [entry.key, entry])), [allEntries]);
  const orderedKeys = useMemo(() => {
    if (order === null) return allEntries.map(entry => entry.key);
    const retained = order.filter(key => byKey.has(key));
    const known = new Set(retained);
    return [...retained, ...allEntries.filter(entry => !known.has(entry.key)).map(entry => entry.key)];
  }, [allEntries, byKey, order]);
  useEffect(() => {
    if (order !== null && (order.length !== orderedKeys.length || order.some((key, index) => key !== orderedKeys[index]))) {
      setOrder(orderedKeys);
    }
  }, [order, orderedKeys]);
  const orderedEntries = orderedKeys.flatMap(key => { const entry = byKey.get(key); return entry ? [entry] : []; });
  // Prune unavailable snapshots so an old selection cannot silently reappear.
  useEffect(() => {
    setRetryKeys(previous => {
      const next = new Set([...previous].filter(key => byKey.has(key)));
      return next.size === previous.size ? previous : next;
    });
    setRetryRound(previous => {
      if (!previous) return previous;
      const next = previous.filter(key => byKey.has(key));
      return next.length === previous.length ? previous : next;
    });
  }, [byKey]);
  const selected = allEntries.filter(entry => retryKeys.has(entry.key));
  const entries = retryRound === null ? orderedEntries : retryRound.flatMap(key => { const entry = byKey.get(key); return entry ? [entry] : []; });
  const index = Math.max(0, Math.min(position, entries.length - 1));
  const currentEntry = entries[index];
  const current = currentEntry?.mark;
  const source = current ? readerVocabularyContext(current) : undefined;
  const answerKey = currentEntry?.key;
  const inputKey = JSON.stringify([run, answerKey]);
  const revealed = Boolean(answerKey && revealedFor === answerKey);
  const hasCloze = Boolean(current && createSourceCloze(current.text, source?.context).status === "ready");
  const showCloze = hasCloze || mode === "cloze";
  function move(next: number) {
    setPosition(next);
    setRevealedFor(undefined);
  }
  function toggleRetry() {
    if (!currentEntry) return;
    setRetryKeys(previous => {
      const next = new Set(previous);
      if (next.has(currentEntry.key)) next.delete(currentEntry.key); else next.add(currentEntry.key);
      return next;
    });
  }
  function startRetry() {
    if (!selected.length) return;
    setRetryRound(selected.map(entry => entry.key));
    move(0);
    setRun(previous => previous + 1);
  }
  function returnToAll() {
    setRetryRound(null);
    move(Math.max(0, orderedEntries.findIndex(entry => entry.key === currentEntry?.key)));
    setRun(previous => previous + 1);
  }
  function shuffleRemaining() {
    if (retryRound === null) setOrder(shuffleRemainingReviewKeys(orderedKeys, index));
    else setRetryRound(shuffleRemainingReviewKeys(retryRound, index));
  }

  return <Dialog open onOpenChange={open => { if (!open) onClose(); }}>
    <DialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto transition-[opacity,transform] sm:max-w-lg">
      <DialogHeader>
        <DialogTitle>{tx("词句自测", "Vocabulary self-review")}</DialogTitle>
        <DialogDescription className="break-words [overflow-wrap:anywhere]">
          {current ? [sourceLabel?.(current) ?? source?.source_title, tx(`第 ${current.page} 页`, `Page ${current.page}`)].filter(Boolean).join(" · ") : retryRound !== null ? tx("已选词句重练", "Selected-note retry") : tx("暂无可自测词句", "No vocabulary notes to review")}
        </DialogDescription>
      </DialogHeader>
      {current ? <Tabs value={mode} onValueChange={value => { setMode(value); setRevealedFor(undefined); }} className="min-w-0">
        <TabsList aria-label={tx("词句自测模式", "Vocabulary recall mode")} className={`grid h-10 w-full ${showCloze ? "grid-cols-3" : "grid-cols-2"}`} data-reader-recall-modes>
          <TabsTrigger className="min-w-0 gap-1 whitespace-normal px-1 text-xs leading-tight" value="meaning"><BookOpen className="size-3" />{tx("词义回忆", "Meaning recall")}</TabsTrigger>
          <TabsTrigger className="min-w-0 gap-1 whitespace-normal px-1 text-xs leading-tight" value="spelling"><Type className="size-3" />{tx("拼写回忆", "Spelling recall")}</TabsTrigger>
          {showCloze ? <TabsTrigger className="min-w-0 gap-1 whitespace-normal px-1 text-xs leading-tight" value="cloze" data-reader-cloze-trigger><TextCursorInput className="size-3" />{tx("语境填空", "Context cloze")}</TabsTrigger> : null}
        </TabsList>
        <TabsContent value="meaning" className="min-w-0 space-y-4">
        <ReaderPronunciation key={inputKey} text={current.text} />
        {source?.context && source.context !== current.text ? <blockquote aria-label={tx("保存的语境", "Saved context")} className="max-h-36 overflow-y-auto whitespace-pre-wrap break-words border-l-2 pl-3 text-sm leading-6 text-muted-foreground [overflow-wrap:anywhere]"><ReaderSavedContext selection={current.text} context={source.context} /></blockquote> : null}
        <Button type="button" variant="outline" aria-expanded={revealed} onClick={() => setRevealedFor(revealed ? undefined : answerKey)}>
          {revealed ? <EyeOff /> : <Eye />}{revealed ? tx("隐藏释义", "Hide meaning") : tx("查看释义", "Reveal meaning")}
        </Button>
        {revealed ? <p className="max-h-40 overflow-y-auto whitespace-pre-wrap break-words border-t pt-3 text-sm leading-6 [overflow-wrap:anywhere]">{current.note}</p> : <p role="status" className="py-3 text-sm text-muted-foreground">{tx("释义已隐藏", "Meaning hidden")}</p>}
        </TabsContent>
        <TabsContent value="spelling" className="min-w-0">
          <ReaderSpellingRecall key={inputKey} mark={current} />
        </TabsContent>
        {showCloze ? <TabsContent value="cloze" className="min-w-0"><ReaderSpellingRecall key={inputKey} mark={current} clueMode="context" /></TabsContent> : null}
      </Tabs> : <p role="status" className="py-6 text-sm text-muted-foreground">{retryRound !== null ? tx("已选词句已变化或不可用", "Selected notes changed or are unavailable") : tx("暂无可自测词句", "No vocabulary notes to review")}</p>}
      {currentEntry || selected.length || retryRound !== null ? <div className="flex min-w-0 flex-wrap items-center gap-2" data-reader-retry-controls>
        {currentEntry ? <Button type="button" size="sm" variant={retryKeys.has(currentEntry.key) ? "secondary" : "ghost"} aria-pressed={retryKeys.has(currentEntry.key)} onClick={toggleRetry} title={tx("仅本次自测有效", "For this self-review only")}><Repeat2 />{tx("本轮再练", "Retry this round")}</Button> : null}
        {selected.length ? <Button type="button" size="sm" variant="outline" onClick={startRetry}><ListFilter />{tx(`重练已选（${selected.length}）`, `Retry selected (${selected.length})`)}</Button> : null}
        {retryRound !== null ? <Button type="button" size="icon-sm" variant="ghost" onClick={returnToAll} aria-label={tx("返回全部词句", "Return to all notes")} title={tx("返回全部词句", "Return to all notes")}><ListRestart /></Button> : null}
      </div> : null}
      <DialogFooter className="items-center sm:justify-between">
        <div className="flex items-center gap-2">
          <Button type="button" variant="ghost" size="icon-sm" aria-label={tx("上一条词句", "Previous vocabulary note")} title={tx("上一条词句", "Previous vocabulary note")} disabled={!current || index === 0} onClick={() => move(index - 1)}><ChevronLeft /></Button>
          <span aria-live="polite" className="min-w-12 text-center text-xs tabular-nums text-muted-foreground">{retryRound !== null ? tx("重练 · ", "Retry · ") : ""}{current ? index + 1 : 0} / {entries.length}</span>
          <Button type="button" variant="ghost" size="icon-sm" aria-label={tx("下一条词句", "Next vocabulary note")} title={tx("下一条词句", "Next vocabulary note")} disabled={!current || index >= entries.length - 1} onClick={() => move(index + 1)}><ChevronRight /></Button>
          <Button type="button" variant="ghost" size="icon-sm" aria-label={tx("打乱后续词句", "Shuffle remaining notes")} title={tx("打乱后续词句", "Shuffle remaining notes")} disabled={entries.length - index < 3} onClick={shuffleRemaining}><Shuffle /></Button>
        </div>
        {current ? <Button type="button" variant="outline" onClick={() => { onClose(); onNavigate(current); }}><MapPin />{tx("定位原文", "Locate source")}</Button> : <Button type="button" variant="outline" onClick={onClose}>{tx("关闭", "Close")}</Button>}
      </DialogFooter>
    </DialogContent>
  </Dialog>;
}
