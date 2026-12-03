import type { ReactNode, Ref } from "react";
import { PromptInput, PromptInputTextarea } from "@/components/ai-elements/prompt-input";
import { ArrowUp, Mic, RefreshCcw, Square } from "lucide-react";
import { CopyMessageAction } from '@/components/shared/copy-feedback';
import { Message as AiMessage, MessageAction, MessageContent, MessageActions } from "@/components/ai-elements/message";
import { ChatStreamPartRenderer } from "@/components/chat/chat-stream-part-renderer";
import { QuestionSetPager, groupAnswerParts } from "@/components/chat/question-set-pager";
import { SandboxImageStrip } from "@/components/chat/sandbox-image-artifact";
import { ReasoningSummaryRow } from "@/components/chat/reasoning-summary-row";
import { ThinkingChain } from "@/components/chat/thinking-chain";
import { MessageReading } from "@/components/chat/message-reading";
import { StreamStatsAction, StreamStatsBadge } from "@/components/chat/stream-stats-badge";
import { DictationBar } from "@/components/chat/dictation-bar";
import { TurnErrorNotice } from "@/components/chat/turn-error-notice";
import { Button } from "@/components/ui/button";
import { InputGroupAddon } from "@/components/ui/input-group";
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
    ? "生成已取消，可以重新生成。"
    : "处理失败，请重试。";
}

function RailMessageContent({
  message,
  onAction,
  thinkingChainDefaultOpen,
}: {
  message: Message;
  onAction?: (action: TrustedComponentAction) => void | Promise<void>;
  thinkingChainDefaultOpen: boolean;
}) {
  const parts = railMessageParts(message);
  const displaySegments = groupPartsForDisplay(parts, {
    boundary: message.finalAnswerStarted,
    live: message.status === "streaming",
  });
  const messageSettled =
    message.status !== "streaming" && message.status !== "pending";
  const renderPart = (part: MessagePart) => (
    <ChatStreamPartRenderer
      interactive={messageSettled}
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
  );
  const renderAnswerParts = (answerParts: MessagePart[]) =>
    groupAnswerParts(answerParts).map((group) => {
      if (group.kind === "question_set") {
        return (
          <QuestionSetPager
            interactive={message.status !== "streaming"}
            key={`question-set-${group.parts.map((part) => part.id).join("-")}`}
            storageKey={group.parts.map((part) => part.id).join(":")}
            onSubmit={
              onAction
                ? (submission) =>
                    onAction({
                      componentId:
                        group.questions[0]?.componentId ?? group.parts[0].id,
                      componentType:
                        group.questions.length > 1
                          ? "question_set"
                          : group.questions[0]?.componentType ?? "question_set",
                      event: "submit",
                      payload: {
                        answer: submission.summaryText,
                        summaryText: submission.summaryText,
                        results: submission.results,
                        labels: submission.results.flatMap((item) => item.labels),
                        graded_count: submission.gradedCount,
                        correct_count: submission.correctCount,
                      },
                    })
                : undefined
            }
            questions={group.questions}
          />
        );
      }
      if (group.kind === "image_strip") {
        return (
          <SandboxImageStrip
            key={`image-strip-${group.parts[0]?.id ?? "empty"}`}
            parts={group.parts}
          />
        );
      }
      if (group.kind === "side_pair") {
        return (
          <div
            className="grid min-w-0 gap-3 sm:grid-cols-2 sm:items-start"
            key={`side-pair-${group.artifact.id}`}
          >
            <div className="min-w-0">{renderPart(group.text)}</div>
            <div className="min-w-0">{renderPart(group.artifact)}</div>
          </div>
        );
      }
      return renderPart(group.part);
    });

  return (
    <div className="right-rail-rich-message__content">
      <MessageReading process={displaySegments.filter(segment => segment.kind === "chain").map(segment => (
          <div className="right-rail-rich-message__chain" key={`chain-${message.id}`}>
            <ThinkingChain
              chainParts={segment.parts}
              completedDurationSec={thinkingDurationSeconds(message.provider_trace)}
              defaultOpen={thinkingChainDefaultOpen}
              finalAnswerStarted={Boolean(message.finalAnswerStarted)}
              messageStatus={message.status}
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
              toolCallCount={toolCallCount(parts)}
            />
          </div>
      ))}>
        {displaySegments.filter(segment => segment.kind === "parts").map(segment => (
          <div className="message-answer-segment answer-flow" key={`answer-${message.id}`}>
            {renderAnswerParts(segment.parts)}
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
}: {
  message: Message;
  onAction?: (action: TrustedComponentAction) => void | Promise<void>;
  onRetry?: (message: Message) => void;
  onOpenProviderSettings?: () => void;
  retryPending?: boolean;
  retryDisabled?: boolean;
  thinkingChainDefaultOpen?: boolean;
}) {
  const user = message.role === "user";
  const failureError = !user ? railFailureError(message) : null;
  return (
    <AiMessage from={user ? "user" : "assistant"} data-message-id={message.id}>
      <MessageContent className={user ? undefined : "message-reading-surface w-full gap-1 overflow-visible"} data-message-content>
        {user ? <>
          {message.parts.filter((part) => ["attachment", "document_selection", "selection_quote"].includes(part.type)).map((part) => (
            <ChatStreamPartRenderer key={part.id} part={part} siblingParts={message.parts} />
          ))}
          <p className="whitespace-pre-wrap break-words">{message.content}</p>
        </> : <RailMessageContent message={message} onAction={onAction} thinkingChainDefaultOpen={thinkingChainDefaultOpen} />}
        {failureError ? (
          <TurnErrorNotice
            busy={retryPending}
            error={failureError}
            onOpenProviderSettings={onOpenProviderSettings}
            onRetry={onRetry ? () => onRetry(message) : undefined}
            retryDisabled={retryDisabled}
          />
        ) : null}
      </MessageContent>
      {!user ? <>
        <StreamStatsBadge messageId={message.id} showCompleted={false} status={message.status} providerTrace={message.provider_trace} />
        {message.status !== "streaming" && message.status !== "pending" ? (
          <MessageActions className="opacity-60 transition-opacity focus-within:opacity-100 hover:opacity-100 has-[[data-state=open]]:opacity-100">
            <CopyMessageAction label="复制全文" scope={message.id} text={messageCopyText(message.parts, message.content)} />
            {onRetry ? (
              <MessageAction
                disabled={retryDisabled || retryPending}
                label="重新生成"
                onClick={() => onRetry(message)}
                tooltip="重新生成"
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

export function RailConversationComposer({ workspaceId = "", value, onChange, onSubmit, onStop, busy, disabled, inputRef, label, placeholder, sendLabel, stopLabel = "停止生成", controls, scrollButtonHostRef, children }: {
  workspaceId?: string;
  value: string;
  onChange: (value: string) => void;
  onSubmit: () => void;
  onStop: () => void;
  busy: boolean;
  disabled?: boolean;
  inputRef?: Ref<HTMLTextAreaElement>;
  label: string;
  placeholder: string;
  sendLabel: string;
  stopLabel?: string;
  controls?: ReactNode;
  scrollButtonHostRef?: Ref<HTMLDivElement>;
  children?: ReactNode;
}) {
  const dictation = useComposerDictation({
    workspaceId,
    draft: value,
    onDraftChange: onChange,
    onSendRequest: () => {
      if (!busy && !disabled) onSubmit();
    },
    disabled: Boolean(disabled || busy),
    scopeKey: label,
  });

  return (
    <div className="chat-composer-dock rail-chat-composer-dock">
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
        <PromptInput aria-hidden={dictation.active || undefined} className="chat-composer rail-chat-composer" onSubmit={() => { if (!busy && !disabled && value.trim()) onSubmit(); }}>
          <InputGroupAddon align="inline-start" className="chat-composer__start">
            {controls}
          </InputGroupAddon>
          <PromptInputTextarea
            aria-label={label}
            className="chat-composer__textarea rail-chat-composer__textarea"
            disabled={disabled}
            ref={inputRef}
            rows={1}
            value={value}
            placeholder={placeholder}
            onChange={(event) => onChange(event.currentTarget.value)}
          />
          <InputGroupAddon align="inline-end" className="chat-composer__end">
            <Button
              aria-label={dictation.isListening ? "停止语音输入" : "开始语音输入"}
              aria-pressed={dictation.isListening}
              className="chat-composer__microphone"
              disabled={Boolean(disabled || busy)}
              onClick={dictation.toggleDictation}
              size="icon-sm"
              title={dictation.isListening ? "停止语音输入" : "语音输入"}
              type="button"
              variant="ghost"
            >
              <Mic className="size-4" />
            </Button>
            {busy ? (
              <Button aria-label={stopLabel} className="chat-composer__submit chat-composer__submit--stop" onClick={onStop} size="icon-sm" type="button" variant="secondary">
                <Square className="size-3.5" fill="currentColor" strokeWidth={0} />
              </Button>
            ) : (
              <Button aria-label={sendLabel} className="chat-composer__submit" disabled={disabled || !value.trim()} size="icon-sm" type="submit">
                <ArrowUp className="size-4" />
              </Button>
            )}
          </InputGroupAddon>
        </PromptInput>
      </div>
    </div>
  );
}
