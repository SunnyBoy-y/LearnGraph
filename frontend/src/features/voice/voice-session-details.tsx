import { Info } from "lucide-react";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { useI18n } from "@/lib/i18n";

export function VoiceSessionDetails({ lines }: { lines: Array<string | null | undefined> }) {
  const { tx } = useI18n();
  const details = lines.filter((line): line is string => Boolean(line?.trim()));
  if (!details.length) return null;
  return <Popover>
    <PopoverTrigger asChild><button type="button" className="inline-flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-muted" aria-label={tx("语音详情", "Voice details")} title={tx("语音详情", "Voice details")}><Info aria-hidden="true" size={14} /></button></PopoverTrigger>
    <PopoverContent side="top" align="start" className="max-w-[calc(100vw-24px)] space-y-2 p-3 text-xs leading-relaxed">
      {details.map((line, index) => <p key={index}>{line}</p>)}
    </PopoverContent>
  </Popover>;
}
