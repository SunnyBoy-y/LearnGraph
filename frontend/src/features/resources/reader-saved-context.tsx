import { useMemo } from "react";
import { tx } from "@/lib/i18n";
import { createSourceCloze } from "./reader-cloze";

/** Emphasize an existing span only; never manufacture a source anchor. */
export function ReaderSavedContext({ selection, context }: { selection: string; context: string }) {
  const cue = useMemo(() => createSourceCloze(selection, context), [selection, context]);
  if (cue.status !== "ready") return context;
  return <>{cue.before}<mark data-reader-context-match className="rounded-sm bg-primary/10 font-medium text-foreground dark:bg-primary/20" title={tx("保存选区的唯一文本匹配", "Unique text match for the saved selection")}>{cue.selected}</mark>{cue.after}</>;
}
