import { tx as translateUi, useI18n as useUiLocale } from '@/lib/i18n';
import { LoaderCircle } from "lucide-react";
import { TurnErrorNotice } from "@/components/chat/turn-error-notice";
import { type StreamConnectionNotice } from "./stream-reconnect";

export function StreamConnectionFeedback({
  notice,
  onOpenProviderSettings,
}: {
  notice: StreamConnectionNotice;
  onOpenProviderSettings?: () => void;
}) {
  useUiLocale();
  const reconnecting = notice.phase === "reconnecting";
  if (!reconnecting) {
    return (
      <TurnErrorNotice
        error={notice.detail}
        onOpenProviderSettings={onOpenProviderSettings}
      />
    );
  }
  return (
    <div
      aria-live="polite"
      className={`chat-stream-connection chat-stream-connection--${notice.phase}`}
      role="status"
    >
      <LoaderCircle aria-hidden="true" className="animate-spin" />
      <div>
        <strong>
          {notice.attempt > 0
            ? translateUi("连接中断，正在重连（{v0}/{v1}）", "Connection interrupted. Reconnecting ({v0}/{v1})", { v0: String(notice.attempt), v1: String(notice.maxAttempts) })
            : translateUi("正在续接生成任务", "Reconnecting to generation")}
        </strong>
        <span>{notice.detail}</span>
      </div>
    </div>
  );
}
