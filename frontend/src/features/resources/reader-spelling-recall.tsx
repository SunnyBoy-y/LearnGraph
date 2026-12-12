import { useId, useMemo, useRef, useState } from "react";
import { Check, Eye, EyeOff } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { tx } from "@/lib/i18n";
import type { ReaderMark } from "./reader-marks";
import { compareSourceSpelling, spellingMeaningClue, type SourceSpellingComparison } from "./reader-spelling";
import { readerVocabularyContext } from "./reader-vocabulary";
import { createSourceCloze } from "./reader-cloze";
import { ReaderSavedContext } from "./reader-saved-context";

export function ReaderSpellingRecall({ mark, clueMode = "meaning" }: { mark: ReaderMark; clueMode?: "meaning" | "context" }) {
  const inputId = useId();
  const [draft, setDraft] = useState("");
  const [comparison, setComparison] = useState<SourceSpellingComparison>();
  const [revealed, setRevealed] = useState(false);
  const [viewed, setViewed] = useState(false);
  const [hintVisible, setHintVisible] = useState(false);
  const [hintViewed, setHintViewed] = useState(false);
  const composing = useRef(false);
  const source = readerVocabularyContext(mark);
  const contextual = clueMode === "context";
  const cue = useMemo(() => contextual ? createSourceCloze(mark.text, source?.context) : undefined, [contextual, mark.text, source?.context]);

  if (contextual && cue?.status !== "ready") {
    const notice = cue?.status === "no-context" ? tx("保存语境缺少选区外的提示，暂不提供填空。", "The saved context has no clue outside the selection. Cloze is unavailable.")
      : cue?.status === "missing" ? tx("未保存可用语境，暂不提供填空。", "No usable context was saved. Cloze is unavailable.")
        : cue?.status === "unmatched" ? tx("保存语境未匹配原选区，暂不提供填空。", "The saved context does not match the selection. Cloze is unavailable.")
          : tx("保存语境无法唯一匹配原选区，暂不提供填空。", "The saved context cannot uniquely match the selection. Cloze is unavailable.");
    return <p role="status" className="py-4 text-sm text-muted-foreground">{notice}</p>;
  }

  return <div className="min-w-0 space-y-4">
    {contextual && cue?.status === "ready" ? <div className="space-y-1.5">
      <p className="text-xs text-muted-foreground">{tx("保存的语境", "Saved context")}</p>
      <blockquote aria-label={tx("填空语境", "Cloze context")} className="max-h-40 overflow-y-auto whitespace-pre-wrap break-words border-l-2 pl-3 text-sm leading-6 [overflow-wrap:anywhere]">{cue.before}<span aria-label={tx("原选区留空", "Saved selection blank")} className="font-mono font-semibold">____</span>{cue.after}</blockquote>
      <Button type="button" size="sm" variant="ghost" aria-expanded={hintVisible} onClick={() => { setHintVisible(!hintVisible); setHintViewed(true); }}>{hintVisible ? <EyeOff /> : <Eye />}{hintVisible ? tx("隐藏个人释义提示", "Hide personal-meaning hint") : tx("查看个人释义提示", "Show personal-meaning hint")}</Button>
    </div> : null}
    {!contextual || hintVisible ? <div className="space-y-1.5">
      <p className="text-xs text-muted-foreground">{tx("我的释义", "My meaning")}</p>
      <p className="max-h-32 overflow-y-auto whitespace-pre-wrap break-words text-sm leading-6 [overflow-wrap:anywhere]">
        {revealed ? mark.note : spellingMeaningClue(mark.note ?? "", mark.text)}
      </p>
    </div> : null}
    <form aria-label={contextual ? tx("语境填空核对", "Context cloze check") : tx("拼写核对", "Spelling check")} className="space-y-3" onSubmit={event => {
      event.preventDefault();
      if (!composing.current && draft.trim() && mark.text.trim()) setComparison(compareSourceSpelling(draft, mark.text));
    }}>
      <div className="space-y-1.5">
        <Label htmlFor={inputId}>{contextual ? tx("填写原选区", "Fill in the saved selection") : tx("写出原文词句", "Recall the source word or phrase")}</Label>
        <Input id={inputId} value={draft} placeholder={tx("词或短语", "Word or phrase")} autoComplete="off" autoCapitalize="none" autoCorrect="off" spellCheck={false} enterKeyHint="done"
          aria-invalid={comparison === "different" ? true : undefined}
          onChange={event => { setDraft(event.target.value); setComparison(undefined); }}
          onCompositionStart={() => { composing.current = true; }} onCompositionEnd={() => { composing.current = false; }}
          onKeyDown={event => { if (event.key === "Enter" && (event.nativeEvent.isComposing || event.keyCode === 229)) event.preventDefault(); }} />
      </div>
      <div className="flex flex-wrap gap-2">
        <Button type="submit" disabled={!draft.trim() || !mark.text.trim()}><Check />{contextual ? tx("核对填空", "Check cloze") : tx("核对拼写", "Check spelling")}</Button>
        <Button type="button" variant="outline" aria-expanded={revealed} onClick={() => { setRevealed(!revealed); setViewed(true); }}>
          {revealed ? <EyeOff /> : <Eye />}{contextual
            ? revealed ? tx("隐藏原选区", "Hide saved selection") : tx("查看原选区", "Reveal saved selection")
            : revealed ? tx("隐藏原词", "Hide source word") : tx("查看原词", "Reveal source word")}
        </Button>
      </div>
      <p role="status" className="min-h-10 break-words text-sm text-muted-foreground [overflow-wrap:anywhere]">
        {comparison === "match" ? contextual ? tx("与保存的选区一致", "Matches the saved selection") : tx("与原文拼写一致", "Spelling matches the source")
          : comparison === "case" ? tx("字母一致，请核对大小写", "Letters match; check capitalization")
            : comparison === "different" ? contextual ? tx("与保存的选区不同，可修改后再核对", "Differs from the saved selection. You can edit and check again.") : tx("与原文拼写不同，可修改后再核对", "Spelling differs from the source. You can edit and check again.")
              : tx("尚未核对", "Not checked yet")}
      </p>
    </form>
    {hintViewed ? <p className="text-xs text-muted-foreground">{tx("本条已查看释义提示", "Meaning hint viewed for this note")}</p> : null}
    {viewed ? <p className="text-xs text-muted-foreground">{contextual ? tx("本条已查看原选区", "Saved selection viewed for this note") : tx("本条已查看原词", "Source word viewed for this note")}</p> : null}
    {revealed ? <div className="min-w-0 space-y-3 border-t pt-3">
      <h3 className="max-h-28 overflow-y-auto break-words text-xl font-semibold [overflow-wrap:anywhere]">{mark.text}</h3>
      {source?.context && source.context !== mark.text ? <blockquote aria-label={tx("原文语境", "Source context")} className="max-h-36 overflow-y-auto whitespace-pre-wrap break-words border-l-2 pl-3 text-sm leading-6 text-muted-foreground [overflow-wrap:anywhere]"><ReaderSavedContext selection={mark.text} context={source.context} /></blockquote> : null}
    </div> : null}
  </div>;
}
