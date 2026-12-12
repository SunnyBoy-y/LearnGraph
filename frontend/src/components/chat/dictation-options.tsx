import { BookmarkPlus, Ellipsis, LoaderCircle, X } from "lucide-react";
import type { ReactNode } from "react";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { useI18n } from "@/lib/i18n";

export function DictationOptions({ languageLabel, onSaveVocabulary, saving = false }: { languageLabel: string; onSaveVocabulary?: () => void; saving?: boolean }) {
  const { tx } = useI18n();
  return <DropdownMenu modal={false}>
    <DropdownMenuTrigger asChild><button type="button" aria-label={tx("语音输入选项", "Dictation options")} title={tx("语音输入选项", "Dictation options")} className="chat-voice-bar__button"><Ellipsis aria-hidden="true" size={18} /></button></DropdownMenuTrigger>
    <DropdownMenuContent align="end" side="top">
      <DropdownMenuLabel className="text-xs font-normal text-muted-foreground">{languageLabel}</DropdownMenuLabel>
      {onSaveVocabulary ? <DropdownMenuItem disabled={saving} onSelect={onSaveVocabulary}><BookmarkPlus aria-hidden="true" />{tx("保存热词", "Save vocabulary")}</DropdownMenuItem> : null}
    </DropdownMenuContent>
  </DropdownMenu>;
}

export function DictationFinishing({ onSkip, options }: { onSkip: () => void; options?: ReactNode }) {
  const { tx } = useI18n();
  return <div className="flex items-center gap-1.5 text-xs text-muted-foreground" data-slot="dictation-finishing">
    <span role="status" className="inline-flex items-center gap-1.5"><LoaderCircle aria-hidden="true" className="size-3.5 motion-safe:animate-spin" />{tx("处理中", "Processing")}</span>
    <button type="button" className="inline-flex size-7 items-center justify-center rounded-md hover:bg-muted" onClick={onSkip} aria-label={tx("跳过处理并保留原始转写", "Skip processing and keep the original transcription")} title={tx("保留原始转写", "Keep original transcription")}><X aria-hidden="true" size={14} /></button>
    {options}
  </div>;
}
