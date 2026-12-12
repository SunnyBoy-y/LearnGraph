import { useMemo, useState } from "react";
import { ChevronLeft, ChevronRight, MapPin, Repeat2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { AUDIO_REPEAT_MIN_SECONDS, audioSegmentClock, audioSegmentFits, readAudioTimeline } from "@/lib/audio-timeline";
import { tx, useI18n } from "@/lib/i18n";
import { cn } from "@/lib/utils";
import type { AudioTranscription } from "@/types/files";
import { useAudioStudy } from "./audio-study-context";

const PAGE_SIZE = 25;

export function AudioTranscriptTimeline({ record }: { record: AudioTranscription }) {
  useI18n();
  const study = useAudioStudy();
  const segments = useMemo(() => readAudioTimeline(record), [record]);
  const [page, setPage] = useState(0);
  if (!segments.length) return null;
  const pages = Math.ceil(segments.length / PAGE_SIZE);
  const currentPage = Math.min(page, pages - 1);
  const activeIndex = study?.state.ready ? segments.findIndex(segment => study.state.currentTime >= segment.start && study.state.currentTime < segment.end) : -1;
  const outOfBounds = study?.state.ready && segments.some(segment => !audioSegmentFits(segment, study.state.duration));
  return <details className="mt-4 min-w-0 whitespace-normal border-t pt-3" data-audio-timeline>
    <summary className="cursor-pointer text-sm font-medium">{tx("句段时间轴", "Segment timeline")} · {segments.length}</summary>
    {outOfBounds ? <p role="status" className="mt-2 text-xs text-muted-foreground">{tx("部分句段时间超出当前音频范围", "Some segment times exceed the current audio duration")}</p> : null}
    <ol start={currentPage * PAGE_SIZE + 1} className="mt-2 max-h-72 list-decimal overflow-y-auto pl-6">
      {segments.slice(currentPage * PAGE_SIZE, (currentPage + 1) * PAGE_SIZE).map((segment, offset) => {
        const index = currentPage * PAGE_SIZE + offset;
        const usable = study?.state.ready && !study.state.suspended && audioSegmentFits(segment, study.state.duration);
        return <li className={cn("min-w-0 border-t py-2 pr-1", index === activeIndex && "bg-muted/60")} key={`${index}:${segment.start}:${segment.end}`} aria-current={index === activeIndex ? "true" : undefined} data-audio-segment={index + 1}>
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-mono text-xs tabular-nums text-muted-foreground">{audioSegmentClock(segment.start)} – {audioSegmentClock(segment.end)}</span>
            <div className="ml-auto flex shrink-0 gap-1">
              <Button type="button" size="icon-sm" variant="ghost" disabled={!usable} aria-label={tx(`定位第 ${index + 1} 段`, `Locate segment ${index + 1}`)} title={tx("定位到句段起点", "Locate segment start")} onClick={() => study?.request({ start: segment.start, end: segment.end, action: "locate" })}><MapPin /></Button>
              <Button type="button" size="icon-sm" variant="ghost" disabled={!usable || segment.end - segment.start < AUDIO_REPEAT_MIN_SECONDS} aria-label={tx(`复听第 ${index + 1} 段`, `Repeat segment ${index + 1}`)} title={segment.end - segment.start < AUDIO_REPEAT_MIN_SECONDS ? tx("片段短于 0.5 秒，仅可定位", "Segments shorter than 0.5 seconds can only be located") : tx("复听此句段", "Repeat this segment")} onClick={() => study?.request({ start: segment.start, end: segment.end, action: "repeat" })}><Repeat2 /></Button>
            </div>
          </div>
          <p className="mt-1 break-words text-sm leading-6 [overflow-wrap:anywhere]">{segment.text}</p>
        </li>;
      })}
    </ol>
    {pages > 1 ? <div className="mt-2 flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
      <span>{currentPage + 1} / {pages}</span>
      <div className="flex gap-1"><Button type="button" variant="ghost" size="icon-sm" disabled={currentPage === 0} aria-label={tx("上一页句段", "Previous segment page")} title={tx("上一页句段", "Previous segment page")} onClick={() => setPage(currentPage - 1)}><ChevronLeft /></Button><Button type="button" variant="ghost" size="icon-sm" disabled={currentPage === pages - 1} aria-label={tx("下一页句段", "Next segment page")} title={tx("下一页句段", "Next segment page")} onClick={() => setPage(currentPage + 1)}><ChevronRight /></Button></div>
    </div> : null}
  </details>;
}
