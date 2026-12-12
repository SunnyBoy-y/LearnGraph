import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { tx, useI18n } from "@/lib/i18n";
import type { ReaderMark } from "./reader-marks";
import { readerVocabularyContext } from "./reader-vocabulary";

export type ReaderNoteDraft = { mark: ReaderMark; isNew: boolean };
type Props = { draft: ReaderNoteDraft | undefined; onClose: () => void; onSave: (note: string) => boolean };

export function ReaderNoteDialog({ draft, onClose, onSave }: Props) {
  return draft ? <NoteEditor key={`${draft.mark.id}:${draft.isNew}`} draft={draft} onClose={onClose} onSave={onSave} /> : null;
}

function NoteEditor({ draft, onClose, onSave }: Omit<Props, "draft"> & { draft: ReaderNoteDraft }) {
  useI18n();
  const [text, setText] = useState(draft.isNew ? "" : draft.mark.note ?? "");
  const vocabulary = readerVocabularyContext(draft.mark);
  const limit = draft.isNew ? 4000 : Math.max(4000, draft.mark.note?.length ?? 0);
  return <Dialog open onOpenChange={open => { if (!open) onClose(); }}><DialogContent container={document.fullscreenElement as HTMLElement | null} className="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-md"><DialogHeader><DialogTitle>{vocabulary ? draft.isNew ? tx("添加词句笔记", "Add vocabulary note") : tx("编辑词句笔记", "Edit vocabulary note") : draft.isNew ? tx("添加阅读批注", "Add reading note") : tx("编辑阅读批注", "Edit reading note")}</DialogTitle><DialogDescription className="break-words [overflow-wrap:anywhere]">{[vocabulary?.source_title, tx(`第 ${draft.mark.page} 页`, `Page ${draft.mark.page}`)].filter(Boolean).join(" · ")}</DialogDescription></DialogHeader>
    <blockquote className="max-h-32 overflow-auto whitespace-pre-wrap break-words border-l-2 pl-3 text-sm text-muted-foreground [overflow-wrap:anywhere]">{draft.mark.text}</blockquote>
    {vocabulary?.context && vocabulary.context !== draft.mark.text ? <blockquote className="max-h-32 overflow-auto whitespace-pre-wrap break-words border-l-2 pl-3 text-sm text-muted-foreground [overflow-wrap:anywhere]">{vocabulary.context}</blockquote> : null}
    <form className="grid gap-3" onSubmit={event => { event.preventDefault(); if (text.trim() && onSave(text.trim())) onClose(); }}>
      <Textarea autoFocus aria-label={vocabulary ? tx("本句释义", "Meaning in this context") : tx("批注内容", "Note content")} maxLength={limit} rows={4} value={text} onChange={event => setText(event.currentTarget.value)} />
      <span className="text-right text-xs tabular-nums text-muted-foreground">{text.length} / {limit}</span>
      <DialogFooter><Button type="button" variant="outline" onClick={onClose}>{tx("取消", "Cancel")}</Button><Button type="submit" disabled={!text.trim() || text.trim().length > limit}>{vocabulary ? tx("保存词句", "Save vocabulary note") : tx("保存批注", "Save note")}</Button></DialogFooter>
    </form>
  </DialogContent></Dialog>;
}
