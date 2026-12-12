import { memo } from "react";
import { tx, useI18n } from "@/lib/i18n";
import type { DictationComparison, DictationComparisonPart } from "@/lib/audio-dictation-comparison";

type ReadyComparison = Extract<DictationComparison, { status: "ready" }>;

function TextParts({ parts, reference }: { parts: DictationComparisonPart[]; reference: boolean }) {
  return <>{parts.map((part, index) => part.different ? <mark key={index} data-dictation-difference className="rounded-sm bg-muted font-medium text-foreground underline decoration-dotted underline-offset-4" title={reference ? tx("参考转写中的差异片段", "Differing text in the reference transcript") : tx("草稿中的差异片段", "Differing text in the draft")}>{part.text}</mark> : part.text)}</>;
}

export const AudioDictationComparison = memo(function AudioDictationComparison({ comparison }: { comparison: ReadyComparison }) {
  useI18n();
  return <section aria-label={tx("听写文本对照", "Dictation text comparison")} className="@container min-w-0 space-y-3" data-audio-dictation-comparison>
    <p role="status" className="text-xs leading-5 text-muted-foreground">{comparison.identical
      ? tx("草稿与当前转写文本相同；这不代表听写正确。", "The texts are identical; this does not establish dictation correctness.")
      : tx("以下仅标出文本对齐差异，不计分。ASR 参考可能有误。", "Text alignment differences only; no score. The ASR reference may be inaccurate.")}</p>
    <div className="grid min-w-0 gap-3 @lg:grid-cols-2">
      <div className="min-w-0 space-y-1.5"><p className="text-xs font-medium text-muted-foreground">{tx("本次对照草稿", "Compared draft")}</p>
        <div role="region" dir="auto" aria-label={tx("本次对照草稿", "Compared draft")} className="max-h-40 overflow-y-auto whitespace-pre-wrap break-words border-l-2 pl-3 text-sm leading-6 [overflow-wrap:anywhere]"><TextParts parts={comparison.draft} reference={false} /></div>
      </div>
      <div className="min-w-0 space-y-1.5"><p className="text-xs font-medium text-muted-foreground">{tx("ASR 参考（可能有误）", "ASR reference (may be inaccurate)")}</p>
        <div role="region" dir="auto" aria-label={tx("本段 ASR 参考", "Segment ASR reference")} className="max-h-40 overflow-y-auto whitespace-pre-wrap break-words border-l-2 pl-3 text-sm leading-6 [overflow-wrap:anywhere]"><TextParts parts={comparison.reference} reference /></div>
      </div>
    </div>
  </section>;
});
