import { Check, Copy, Languages, LoaderCircle, RefreshCcw, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { tx as translateUi } from "@/lib/i18n";
import type { useSelectionTranslation } from "./use-selection-translation";

type Props = NonNullable<ReturnType<typeof useSelectionTranslation>["popover"]>;

export function SelectionTranslationPopover({ record, position, popoverRef, copy, close, clear, retry }: Props) {
  return (
    <div
      aria-label={translateUi("划词翻译结果", "Selected text translation")}
      className="chat-translation-popover"
      data-placement={position?.placement ?? "bottom"}
      ref={popoverRef}
      role="dialog"
      style={{
        left: position?.left ?? 0,
        top: position?.top ?? 0,
        maxHeight: position?.maxHeight,
        visibility:
          position && position.visible
            ? "visible"
            : "hidden",
      }}
    >
      <div className="chat-translation-popover__header">
        <span className="chat-translation-popover__title">
          <Languages className="size-3.5" />
          {translateUi("译文", "Translation")}
        </span>
        <div className="chat-translation-popover__actions">
          {record.status === "ready" &&
          record.translatedText ? (
            <Button
              aria-label={
                copy.copied ? translateUi("译文已复制", "Translation copied") : translateUi("复制译文", "Copy translation")
              }
              onClick={() =>
                void copy.copy(
                  record.translatedText,
                )
              }
              size="icon-xs"
              title={translateUi("复制译文", "Copy translation")}
              variant="ghost"
            >
              {copy.copied ? (
                <Check className="size-3" />
              ) : (
                <Copy className="size-3" />
              )}
            </Button>
          ) : null}
          <Button
            aria-label={translateUi("移除翻译下划线", "Remove translation underline")}
            onClick={clear}
            size="xs"
            title={translateUi("移除下划线", "Remove underline")}
            variant="ghost"
          >
            {translateUi("清除", "Clear")}
          </Button>
          <Button
            aria-label={translateUi("关闭翻译浮窗", "Close translation popup")}
            onClick={close}
            size="icon-xs"
            variant="ghost"
          >
            <X className="size-3" />
          </Button>
        </div>
      </div>
      <div className="chat-translation-popover__body">
        {record.status === "loading" ? (
          <div className="flex items-center gap-2 text-xs text-muted-foreground">
            <LoaderCircle className="size-3.5 animate-spin" />
            <span>{translateUi("正在翻译…", "Translating…")}</span>
          </div>
        ) : record.status === "error" ? (
          <div className="flex flex-col gap-2">
            <p className="text-xs text-destructive">
              {record.error || translateUi("翻译失败", "Translation failed")}
            </p>
            <Button
              className="self-start"
              onClick={() => void retry()}
              size="xs"
              variant="outline"
            >
              <RefreshCcw className="size-3" />
              {translateUi("重试", "Retry")}
            </Button>
          </div>
        ) : (
          <p className="select-text whitespace-pre-wrap break-words text-sm leading-relaxed">
            {record.translatedText}
          </p>
        )}
      </div>
    </div>
  );
}
