import { tx as translateUi, useI18n as useUiLocale } from '@/lib/i18n'
import { LoaderCircle } from "lucide-react";

export function VoiceActivityIndicator({ activity, compact = false }: { activity: "idle" | "thinking" | "delegating"; compact?: boolean }) {
  useUiLocale();
  if (activity !== "thinking" && activity !== "delegating") return null;
  const label = activity === "delegating" ? translateUi("正在安排后台任务", "Scheduling background tasks") : translateUi("思考中", "Thinking");
  return <span className="ml-2 inline-flex items-center gap-1.5 text-muted-foreground" data-voice-activity={activity} role={compact ? "img" : undefined} aria-label={compact ? label : undefined} title={compact ? label : undefined}>
    <LoaderCircle aria-hidden="true" className="size-3 motion-safe:animate-spin" />
    {!compact ? label : null}
  </span>;
}
