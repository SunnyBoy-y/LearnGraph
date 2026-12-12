import { useCallback, useEffect, useId, useRef, useState } from "react";
import { ChevronLeft, ChevronRight, Columns2, Eye, EyeOff, MapPin, Repeat2, Square } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { AUDIO_REPEAT_MIN_SECONDS, audioSegmentClock, audioSegmentFits, type AudioSegment } from "@/lib/audio-timeline";
import { tx } from "@/lib/i18n";
import type { AudioTranscription } from "@/types/files";
import { useAudioStudy, type AudioSegmentCommand } from "./audio-study-context";
import { compareDictationText, DICTATION_COMPARISON_MAX_LENGTH, type DictationComparison } from "@/lib/audio-dictation-comparison";
import { AudioDictationComparison } from "./audio-dictation-comparison-view";

interface ReferenceSnapshot {
  key: string;
  text: string;
  updatedAt: AudioTranscription["updated_at"];
  trace: AudioTranscription["provider_trace"];
  comparison?: { draft: string; result: DictationComparison };
  comparisonStale?: boolean;
}

interface Props {
  record: AudioTranscription;
  segments: AudioSegment[];
  drafts: Record<string, string>;
  onDraftChange: (key: string, value: string) => void;
}

export function AudioSegmentDictation({ record, segments, drafts, onDraftChange }: Props) {
  const study = useAudioStudy();
  const request = study?.request;
  const ownerId = useId();
  const draftId = useId();
  const comparisonId = useId();
  const scope = JSON.stringify([record.workspace_id, record.file_id, record.id]);
  const [cursor, setCursor] = useState<{ scope: string; index: number }>();
  const index = Math.max(0, Math.min(cursor?.scope === scope ? cursor.index : 0, segments.length - 1));
  const segment = segments[index];
  const segmentKey = segment ? JSON.stringify([scope, index, segment.start, segment.end]) : undefined;
  const draft = segmentKey ? drafts[segmentKey] ?? "" : "";
  const [reference, setReference] = useState<ReferenceSnapshot>();
  const [ownedKey, setOwnedKey] = useState<string>();
  const [problem, setProblem] = useState<string>();
  const owned = useRef<AudioSegmentCommand | undefined>(undefined);
  const releaseOwned = useCallback(() => {
    const command = owned.current;
    owned.current = undefined;
    if (command) request?.({ ...command, action: "stop-repeat" });
  }, [request]);
  useEffect(() => () => releaseOwned(), [releaseOwned, segmentKey]);
  useEffect(() => { setReference(undefined); }, [segmentKey, record.updated_at, record.provider_trace]);
  useEffect(() => {
    setReference(previous => previous?.comparison && previous.comparison.draft !== draft ? { ...previous, comparison: undefined, comparisonStale: true } : previous);
  }, [draft]);
  useEffect(() => { setProblem(undefined); }, [segmentKey]);
  const revealed = Boolean(segment && reference && reference.key === segmentKey && reference.text === segment.text && reference.updatedAt === record.updated_at && reference.trace === record.provider_trace);
  const comparison = revealed && reference?.comparison && reference.comparison.draft === draft ? reference.comparison.result : undefined;
  const tooLong = draft.length > DICTATION_COMPARISON_MAX_LENGTH || (segment?.text.length ?? 0) > DICTATION_COMPARISON_MAX_LENGTH;
  const canCompare = Boolean(segment && draft.trim() && segment.text.trim() && !tooLong);
  const usable = Boolean(segment && study?.state.ready && !study.state.suspended && audioSegmentFits(segment, study.state.duration));
  const short = Boolean(segment && segment.end - segment.start < AUDIO_REPEAT_MIN_SECONDS);

  function move(next: number) {
    releaseOwned();
    setOwnedKey(undefined);
    setReference(undefined);
    setProblem(undefined);
    setCursor({ scope, index: next });
  }
  function play(action: "locate" | "repeat") {
    if (!usable || !segment || !segmentKey || (action === "repeat" && short)) return;
    const command = { start: segment.start, end: segment.end, action, ownerId };
    if (!request?.(command)) {
      setProblem(tx("当前播放器无法执行此句段操作，请稍后重试。", "The player cannot perform this segment action yet. Try again later."));
      return;
    }
    setProblem(undefined);
    if (action === "repeat") { owned.current = command; setOwnedKey(segmentKey); }
  }
  function compare() {
    if (!canCompare || !segment || !segmentKey) return;
    const result = compareDictationText(draft, segment.text);
    setReference({ key: segmentKey, text: segment.text, updatedAt: record.updated_at, trace: record.provider_trace, comparison: { draft, result } });
  }

  if (!segment || !segmentKey) return <p role="status" className="py-3 text-sm text-muted-foreground">{tx("当前没有可用的句段时间戳。", "No usable segment timestamps are available.")}</p>;
  return <section aria-label={tx("逐段听写", "Segment dictation")} className="min-w-0 space-y-3" data-audio-segment-dictation>
    <div className="flex flex-wrap items-center justify-between gap-2">
      <div className="min-w-0">
        <p className="text-sm font-medium">{tx(`第 ${index + 1} / ${segments.length} 段`, `Segment ${index + 1} / ${segments.length}`)}</p>
        <p className="font-mono text-xs tabular-nums text-muted-foreground">{audioSegmentClock(segment.start)} – {audioSegmentClock(segment.end)}</p>
      </div>
      <div className="flex gap-1">
        <Button type="button" size="icon-sm" variant="ghost" aria-label={tx("上一段听写", "Previous dictation segment")} title={tx("上一段听写", "Previous dictation segment")} disabled={index === 0} onClick={() => move(index - 1)}><ChevronLeft /></Button>
        <Button type="button" size="icon-sm" variant="ghost" aria-label={tx("下一段听写", "Next dictation segment")} title={tx("下一段听写", "Next dictation segment")} disabled={index >= segments.length - 1} onClick={() => move(index + 1)}><ChevronRight /></Button>
      </div>
    </div>
    <div className="flex flex-wrap gap-2">
      <Button type="button" size="sm" variant="outline" disabled={!usable || short} onClick={() => play("repeat")}><Repeat2 />{tx("复听本段", "Repeat this segment")}</Button>
      <Button type="button" size="icon-sm" variant="ghost" disabled={!owned.current || ownedKey !== segmentKey} aria-label={tx("停止本段复听", "Stop this segment repeat")} title={tx("停止本段复听", "Stop this segment repeat")} onClick={() => { releaseOwned(); setOwnedKey(undefined); }}><Square /></Button>
      <Button type="button" size="icon-sm" variant="ghost" disabled={!usable} aria-label={tx("定位本段", "Locate this segment")} title={tx("定位本段", "Locate this segment")} onClick={() => play("locate")}><MapPin /></Button>
    </div>
    {short ? <p className="text-xs text-muted-foreground">{tx("片段短于 0.5 秒，仅可定位。", "Segments shorter than 0.5 seconds can only be located.")}</p> : null}
    {study?.state.ready && !audioSegmentFits(segment, study.state.duration) ? <p role="status" className="text-xs text-muted-foreground">{tx("本段时间超出当前音频范围。", "This segment exceeds the current audio duration.")}</p> : null}
    {problem ? <p role="alert" className="text-sm text-destructive">{problem}</p> : null}
    <div className="audio-transcript__draft-label">
      <label htmlFor={draftId}>{tx("本段听写", "My segment dictation")}</label>
      <small>{tx("临时草稿", "Temporary draft")}</small>
    </div>
    <Textarea id={draftId} value={draft} onChange={event => onDraftChange(segmentKey, event.target.value)} rows={3} dir="auto" autoCapitalize="none" autoComplete="off" autoCorrect="off" spellCheck={false} placeholder={tx("听到的词句…", "Words and sentences I heard...")} />
    <div className="flex flex-wrap gap-2">
    <Button type="button" size="sm" variant="outline" aria-expanded={revealed} onClick={() => setReference(revealed ? undefined : { key: segmentKey, updatedAt: record.updated_at, trace: record.provider_trace, text: segment.text })}>
      {revealed ? <EyeOff /> : <Eye />}{revealed ? tx("隐藏本段参考", "Hide segment reference") : tx("查看本段参考", "Reveal segment reference")}
    </Button>
    <span title={tooLong ? tx("用于对照的文本过长；草稿未截断", "Text exceeds the comparison limit; the draft is not truncated") : undefined}><Button type="button" size="sm" variant="outline" disabled={!canCompare} aria-controls={comparisonId} aria-expanded={comparison?.status === "ready"} onClick={compare}><Columns2 />{tx("对照草稿", "Compare draft")}</Button></span>
    </div>
    {revealed ? comparison?.status === "ready" ? <div id={comparisonId}><AudioDictationComparison comparison={comparison} /></div>
      : <div role="region" aria-label={tx("本段 ASR 参考", "Segment ASR reference")} className="max-h-48 overflow-y-auto whitespace-pre-wrap break-words border-l-2 pl-3 text-sm leading-6 [overflow-wrap:anywhere]">{segment.text}</div>
      : <p role="status" className="text-xs text-muted-foreground">{tx("本段参考已隐藏", "Segment reference hidden")}</p>}
    {revealed && comparison && comparison.status !== "ready" ? <p role="status" className="text-xs text-muted-foreground">{tx("本次差异对照未完成；草稿与参考未改写。", "Text comparison did not finish; the draft and reference are unchanged.")}</p> : null}
    {revealed && reference?.comparisonStale ? <p role="status" className="text-xs text-muted-foreground">{tx("草稿已修改，可重新对照。", "Draft changed. Compare again when ready.")}</p> : null}
  </section>;
}
