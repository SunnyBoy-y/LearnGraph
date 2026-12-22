import { tx as translateUi, useI18n as useUiLocale } from '@/lib/i18n'
import { useCallback, useLayoutEffect, useRef, useState, type ClipboardEventHandler, type ReactNode, type Ref } from "react";
import {
  PromptInput,
  PromptInputButton,
  PromptInputSubmit,
  PromptInputTextarea,
} from "@/components/ai-elements/prompt-input";
import { ArrowUp, Mic, RefreshCcw, Square } from "lucide-react";
import { CopyMessageAction } from '@/components/shared/copy-feedback';
import { Message as AiMessage, MessageAction, MessageContent, MessageActions } from "@/components/ai-elements/message";
import { ChatStreamPartRenderer } from "@/components/chat/chat-stream-part-renderer";
import { AnswerParts } from "@/components/chat/answer-parts";
import { UserMessageParts } from "@/components/chat/user-message-parts";
import { ReasoningSummaryRow } from "@/components/chat/reasoning-summary-row";
import { ThinkingChain } from "@/components/chat/thinking-chain";
import { MessageReading } from "@/components/chat/message-reading";
import { StreamStatsAction, StreamStatsBadge } from "@/components/chat/stream-stats-badge";
import { DictationBar } from "@/components/chat/dictation-bar";
import { StickerPicker } from "@/components/chat/sticker-picker";
import type { Sticker } from "@/api/stickers";
import { syncComposerTextareaHeight, type ComposerCollapsedMetrics } from "./composer-height";
import { TurnErrorNotice } from "@/components/chat/turn-error-notice";
import { ChatComposerBody, ChatComposerEnd, ChatComposerStart } from "./composer-input-layout";
import { useComposerDictation } from "@/hooks/use-composer-dictation";
import { cn } from "@/lib/utils";
import { groupPartsForDisplay, isReasoningTextPart, thinkingDurationSeconds, toolCallCount } from "@/features/chat/chat-message-parts";
import type { StructuredTurnErrorInput } from "@/features/chat/turn-error";
import type { TrustedComponentAction } from "@/components/chat/trusted-component-renderer";
import { messageCopyText } from "./message-copy";
import type { Message, MessagePart } from "@/types/sessions";

function railMessageParts(message: Message): MessagePart[] {
  if (message.parts.length) return message.parts;
  return message.content
    ? [
        {
          id: `${message.id}-text`,
          type: "text",
          status: "completed",
          content: message.content,
        },
      ]
    : [];
}

function railFailureError(message: Message): StructuredTurnErrorInput | string | null {
  if (message.status !== "failed" && message.status !== "cancelled") return null;
  const errorPart = [...message.parts].reverse().find((part) => part.type === "error");
  if (errorPart) {
    const data = errorPart.data;
    if (data && typeof data === "object") {
      const record = data as Record<string, unknown>;
      if (typeof record.error === "object" && record.error !== null) {
        return record.error as StructuredTurnErrorInput;
      }
      if (typeof record.message === "string" && record.message.trim()) {
        return {
          code: typeof record.code === "string" ? record.code : undefined,
          message: record.message,
        };
      }
    }
    if (errorPart.content?.trim()) return errorPart.content;
  }
  return message.status === "cancelled"
    ? translateUi("生成已取消，可以重新生成。", "Generation canceled. You can regenerate.")
    : translateUi("处理失败，请重试。", "Processing failed. Please retry.");
}

function RailMessageContent({
  message,
  onAction,
  thinkingChainDefaultOpen,
  interactive = true,
  renderPartAccessory,
}: {
  message: Message;
  onAction?: (action: TrustedComponentAction) => void | Promise<void>;
  thinkingChainDefaultOpen: boolean;
  interactive?: boolean;
  renderPartAccessory?: (part: MessagePart) => ReactNode;
}) {
  const parts = railMessageParts(message);
  const displaySegments = groupPartsForDisplay(parts, {
    boundary: message.finalAnswerStarted,
    live: message.status === "streaming",
  });
  const lastProcessSegment = displaySegments.filter(segment => segment.kind === "chain").at(-1);
  const messageSettled =
    message.status !== "streaming" && message.status !== "pending";
  const renderPart = (part: MessagePart) => (
    <div className="contents" key={part.id}>
    <ChatStreamPartRenderer
      interactive={messageSettled && interactive}
      key={part.id}
      onAction={onAction}
      part={part}
      settled={messageSettled}
      siblingParts={parts}
      streaming={
        message.status === "streaming" &&
        (part.status === "streaming" || part.status === "pending")
      }
    />
    {renderPartAccessory?.(part)}
    </div>
  );
  return (
    <div className="right-rail-rich-message__content">
      <MessageReading>
        {displaySegments.map((segment, segmentIndex) => segment.kind === "chain" ? (
          <div className="right-rail-rich-message__chain" key={`chain-${segment.parts[0].id}`}>
            <ThinkingChain
              chainParts={segment.parts}
              showDuration={segment === lastProcessSegment}
              completedDurationSec={thinkingDurationSeconds(message.provider_trace)}
              defaultOpen={thinkingChainDefaultOpen}
              finalAnswerStarted={Boolean(message.finalAnswerStarted)}
              messageStatus={segmentIndex < displaySegments.length - 1 ? "completed" : message.status}
              renderPart={(part) =>
                isReasoningTextPart(part) ? (
                  <ReasoningSummaryRow
                    key={part.id}
                    part={part}
                    streaming={message.status === "streaming"}
                  />
                ) : (
                  renderPart(part)
                )
              }
              startedAt={
                typeof message.provider_trace.generation_started_at === "string"
                  ? message.provider_trace.generation_started_at
                  : message.created_at
              }
              thinkingDurationMs={message.finalAnswerStarted?.thinkingDurationMs}
              toolCallCount={toolCallCount(segment.parts)}
            />
          </div>
      ) : (
          <div className="message-answer-segment answer-flow" key={`answer-${segment.parts[0].id}`}>
            <AnswerParts parts={segment.parts} interactive={messageSettled && interactive} onAction={onAction} renderPart={renderPart} />
          </div>
        ))}
      </MessageReading>
    </div>
  );
}


/** The rail keeps the main conversation's message primitives and reading styles. */
export function RailConversationMessage({
  message,
  onAction,
  onRetry,
  onOpenProviderSettings,
  retryPending = false,
  retryDisabled = false,
  thinkingChainDefaultOpen = false,
  interactive,
  renderPartAccessory,
  userContent,
}: {
  message: Message;
  userContent?: ReactNode;
  onAction?: (action: TrustedComponentAction) => void | Promise<void>;
  onRetry?: (message: Message) => void;
  onOpenProviderSettings?: () => void;
  retryPending?: boolean;
  retryDisabled?: boolean;
  thinkingChainDefaultOpen?: boolean;
  interactive?: boolean;
  renderPartAccessory?: (part: MessagePart) => ReactNode;
}) {
  useUiLocale();
  const user = message.role === "user";
  const failureError = !user ? railFailureError(message) : null;
  return (
    <AiMessage from={user ? "user" : "assistant"} data-message-id={message.id}>
      {user && message.parts.length > 0 ? (
        <div className="user-message-parts-stack">
          <UserMessageParts includeStickers parts={message.parts} />
        </div>
      ) : null}
      {!user || (message.content.trim() && message.content !== "[表情]") ? (
        <MessageContent className={user ? undefined : "message-reading-surface w-full gap-1 overflow-visible"} data-message-content>
          {user ? (
            <p className="whitespace-pre-wrap break-words">{userContent ?? message.content}</p>
          ) : (
            <RailMessageContent message={message} onAction={onAction} thinkingChainDefaultOpen={thinkingChainDefaultOpen} interactive={interactive} renderPartAccessory={renderPartAccessory} />
          )}
          {message.status === "cancelled" && message.provider_trace?.transport === "acp" ? (
            <p role="status" className="my-2 text-xs text-muted-foreground">{translateUi("生成已取消，可以重新生成。", "Generation canceled. You can regenerate.")}</p>
          ) : failureError ? (
            <TurnErrorNotice
              busy={retryPending}
              error={failureError}
              onOpenProviderSettings={onOpenProviderSettings}
              onRetry={onRetry ? () => onRetry(message) : undefined}
              retryDisabled={retryDisabled}
            />
          ) : null}
        </MessageContent>
      ) : null}
      {!user ? <>
        <StreamStatsBadge messageId={message.id} showCompleted={false} status={message.status} providerTrace={message.provider_trace} />
        {message.status !== "streaming" && message.status !== "pending" ? (
          <MessageActions className="opacity-60 transition-opacity focus-within:opacity-100 hover:opacity-100 has-[[data-state=open]]:opacity-100">
            <CopyMessageAction label={translateUi("复制全文", "Copy full text")} scope={message.id} text={messageCopyText(message.parts, message.content)} />
            {onRetry ? (
              <MessageAction
                disabled={retryDisabled || retryPending}
                label={translateUi("重新生成", "Regenerate")}
                onClick={() => onRetry(message)}
                tooltip={translateUi("重新生成", "Regenerate")}
              >
                <RefreshCcw className="size-3.5" />
              </MessageAction>
            ) : null}
            <StreamStatsAction messageId={message.id} status={message.status} providerTrace={message.provider_trace} />
          </MessageActions>
        ) : null}
      </> : null}
    </AiMessage>
  );
}

export function RailConversationComposer({ workspaceId = "", value, onChange, onSubmit, onStop, busy, busyLabel, disabled, inputRef, label, placeholder, sendLabel, stopLabel = translateUi("停止生成", "Stop generation"), controls, startControls, onPaste, scrollButtonHostRef, children, onSelectSticker, hasAttachments = false, className, maxLength }: {
  workspaceId?: string;
  value: string;
  onChange: (value: string) => void;
  onSubmit: (contentOverride?: string) => void | boolean | Promise<void | boolean>;
  onStop?: () => void;
  busy: boolean;
  busyLabel?: string;
  disabled?: boolean;
  inputRef?: Ref<HTMLTextAreaElement>;
  label: string;
  placeholder: string;
  sendLabel: string;
  stopLabel?: string;
  controls?: ReactNode;
  startControls?: ReactNode;
  onPaste?: ClipboardEventHandler<HTMLTextAreaElement>;
  scrollButtonHostRef?: Ref<HTMLDivElement>;
  children?: ReactNode;
  onSelectSticker?: (sticker: Sticker) => void;
  hasAttachments?: boolean;
  className?: string;
  maxLength?: number;
}) {
  useUiLocale();
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const metrics = useRef<ComposerCollapsedMetrics | null>(null);
  const [expanded, setExpanded] = useState(false);
  const syncHeight = useCallback(() => {
    const el = textareaRef.current;
    if (!el) return;
    const result = syncComposerTextareaHeight(el, el.closest(".chat-composer")?.classList.contains("is-expanded") ?? false, metrics.current);
    metrics.current = result.collapsedMetrics;
    setExpanded(result.expanded);
  }, []);
  useLayoutEffect(syncHeight, [value, expanded, syncHeight]);
  useLayoutEffect(() => {
    const group = textareaRef.current?.closest("[data-slot='input-group']");
    if (!group) return;
    let width = group.getBoundingClientRect().width;
    const observer = new ResizeObserver(() => {
      const nextWidth = group.getBoundingClientRect().width;
      if (nextWidth === width) return;
      width = nextWidth;
      syncHeight();
    });
    observer.observe(group);
    return () => observer.disconnect();
  }, [syncHeight]);
  const insertExpression = (text: string) => {
    const el = textareaRef.current;
    const start = el?.selectionStart ?? value.length;
    const end = el?.selectionEnd ?? start;
    onChange(value.slice(0, start) + text + value.slice(end));
    requestAnimationFrame(() => {
      el?.focus();
      el?.setSelectionRange(start + text.length, start + text.length);
    });
  };
  const dictation = useComposerDictation({
    workspaceId,
    draft: value,
    onDraftChange: onChange,
    onSendRequest: (finalText) => {
      if (!busy && !disabled) onSubmit(finalText);
    },
    disabled: Boolean(disabled || busy),
    scopeKey: label,
  });

  return (
    <div className={cn("chat-composer-dock rail-chat-composer-dock", className)}>
      {scrollButtonHostRef ? <div className="chat-scroll-button-slot" ref={scrollButtonHostRef} /> : null}
      {children}
      <div className={cn("chat-composer-anchor", dictation.active && "is-dictating")}>
        {dictation.active ? (
          <DictationBar
            finalizing={dictation.finalizing}
            level={dictation.level}
            onCancel={dictation.cancelDictation}
            onSend={dictation.sendDictation}
            onStop={dictation.stopDictation}
          />
        ) : null}
        <PromptInput aria-hidden={dictation.active || undefined} className={cn("chat-composer rail-chat-composer", expanded && "is-expanded")} onSubmit={() => {
          if (busy || disabled || (!value.trim() && !hasAttachments)) return false;
          return onSubmit();
        }}>
          <ChatComposerStart>{startControls}</ChatComposerStart>
          <ChatComposerBody>
            <PromptInputTextarea
              aria-label={label}
              className="chat-composer__textarea rail-chat-composer__textarea"
              disabled={disabled}
              maxLength={maxLength}
              ref={(el) => {
                textareaRef.current = el;
                if (typeof inputRef === "function") inputRef(el);
                else if (inputRef) inputRef.current = el;
              }}
              rows={1}
              value={value}
              placeholder={placeholder}
              onChange={(event) => onChange(event.currentTarget.value)}
              onPaste={onPaste}
            />
          </ChatComposerBody>
          <ChatComposerEnd>
            {controls}
            {onSelectSticker ? <StickerPicker disabled={disabled || busy} onSelect={onSelectSticker} onInsertText={insertExpression} /> : null}
            <PromptInputButton
              aria-label={dictation.isListening ? translateUi("停止语音输入", "Stop dictation") : translateUi("开始语音输入", "Start dictation")}
              aria-pressed={dictation.isListening}
              className="chat-composer__microphone"
              disabled={Boolean(disabled || busy)}
              onClick={dictation.toggleDictation}
              title={dictation.isListening ? translateUi("停止语音输入", "Stop dictation") : translateUi("语音输入", "Voice input")}
              type="button"
              variant="ghost"
            >
              <Mic className="size-4" />
            </PromptInputButton>
            {busy && onStop ? (
              <PromptInputButton aria-label={stopLabel} className="chat-composer__submit chat-composer__submit--stop" onClick={onStop} size="icon-sm" type="button" variant="secondary">
                <Square className="size-3.5" fill="currentColor" strokeWidth={0} />
              </PromptInputButton>
            ) : (
              <PromptInputSubmit aria-label={busy ? (busyLabel ?? sendLabel) : sendLabel} className="chat-composer__submit" disabled={busy || disabled || (!value.trim() && !hasAttachments)} status={busy ? "submitted" : "ready"}>
                {busy ? undefined : <ArrowUp className="size-4" />}
              </PromptInputSubmit>
            )}
          </ChatComposerEnd>
        </PromptInput>
      </div>
    </div>
  );
}
