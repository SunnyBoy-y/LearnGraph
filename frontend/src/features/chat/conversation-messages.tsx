import { tx as translateUi, useI18n as useUiLocale, getLocale as uiLocale } from '@/lib/i18n';
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { hasBodyText, lookupStreamStats, markTurn, streamStatsKey } from './stream-stats';
import { useQuery } from "@tanstack/react-query";
import {
  Check,
  ChevronLeft,
  ChevronRight,
  Copy,
  GitBranch,
  History,
  LoaderCircle,
  MoreHorizontal,
  Pencil,
  RefreshCcw,
} from "lucide-react";
import { StreamStatsAction, StreamStatsBadge } from "@/components/chat/stream-stats-badge";
import { RetryAnswerMenu } from "@/components/chat/retry-answer-menu";
import { RetryDetailsBlock } from "@/components/chat/retry-details-block";
import { TurnErrorNotice } from "@/components/chat/turn-error-notice";
import { extractRetryAttemptsFromTrace } from "@/features/chat/retry-attempts";
import { extractLastErrorFromTrace } from "@/features/chat/turn-error";
import { toast } from '@/lib/notifications';
import { CopyMessageAction } from '@/components/shared/copy-feedback';
import { getMessageSnapshot, listMessageVersions } from "@/api";
import { voiceActionsVisible } from "@/features/voice/voice-rows";
import { Message as AiMessage, MessageAction, MessageActions, MessageContent } from "@/components/ai-elements/message";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { ChatStreamPartRenderer } from "@/components/chat/chat-stream-part-renderer";
import { UserMessageParts } from "@/components/chat/user-message-parts";
import { AnswerParts } from "@/components/chat/answer-parts";
import type { TrustedComponentAction } from "@/components/chat/trusted-component-renderer";
import { readVoiceCaptionParts, VoiceCaptions } from "@/components/chat/voice-captions";
import {
  decorateSelectionExplanationMarks,
  openSelectionExplanation,
  splitTextWithSelectionMarks,
  type SelectionExplanationRecord,
} from "@/features/chat/selection-explanation";
import { decorateSelectionTranslationMarks, type SelectionTranslationRecord } from "@/features/chat/selection-translation";
import { ExpandableContent } from "@/components/shared/expandable-content";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { workspaceQueryKey } from "@/lib/query-keys";
import {
  groupPartsForDisplay,
  isPlanNarrationPart,
  isReasoningTextPart,
  orderedMessageParts,
  thinkingDurationSeconds,
  toolCallCount,
} from "@/features/chat/chat-message-parts";
import { messageCopyText } from "@/features/chat/message-copy";
import { ThinkingChain } from "@/components/chat/thinking-chain";
import { MessageReading } from "@/components/chat/message-reading";
import { ReasoningSummaryRow } from "@/components/chat/reasoning-summary-row";
import type { Message, MessagePart } from "@/types/sessions";
import { isVoiceTrace, IN_FLIGHT_MESSAGE_STATUSES } from "./chat-message-cache";

export type MessageVersionNavigation = {
  currentIndex: number;
  total: number;
  onNext: () => void;
  onPrevious: () => void;
};

const USER_MESSAGE_LINE_LIMIT = 12;

function MessageVersionNavigator({
  navigation,
}: {
  navigation?: MessageVersionNavigation;
}) {
  useUiLocale();
  if (!navigation || navigation.total <= 1) return null;
  return (
    <MessageActions className="min-h-7 justify-end text-xs text-muted-foreground">
      <MessageAction
        disabled={navigation.currentIndex === 0}
        label={translateUi("上一版本", "Previous version")}
        onClick={navigation.onPrevious}
        tooltip={translateUi("上一版本", "Previous version")}
      >
        <ChevronLeft className="size-3.5" />
      </MessageAction>
      <span aria-live="polite" className="min-w-8 text-center tabular-nums">
        {navigation.currentIndex + 1}/{navigation.total}
      </span>
      <MessageAction
        disabled={navigation.currentIndex === navigation.total - 1}
        label={translateUi("下一版本", "Next version")}
        onClick={navigation.onNext}
        tooltip={translateUi("下一版本", "Next version")}
      >
        <ChevronRight className="size-3.5" />
      </MessageAction>
    </MessageActions>
  );
}

export const UserMessage = memo(function UserMessage({
  message,
  editing,
  editValue,
  disabled,
  versionNavigation,
  selectionMarks = [],
  translationMarks = [],
  onOpenSelectionExplanation,
  onOpenSelectionTranslation,
  onCancelEdit,
  onEditValueChange,
  onSaveEdit,
  onStartEdit,
  onRetryVoice,
}: {
  message: Message;
  editing: boolean;
  editValue: string;
  disabled: boolean;
  versionNavigation?: MessageVersionNavigation;
  selectionMarks?: SelectionExplanationRecord[];
  translationMarks?: SelectionTranslationRecord[];
  onOpenSelectionExplanation?: (recordId: string) => void;
  onOpenSelectionTranslation?: (recordId: string, anchorEl: HTMLElement) => void;
  onCancelEdit: () => void;
  onEditValueChange: (value: string) => void;
  onSaveEdit: (message: Message) => void;
  onStartEdit: (message: Message) => void;
  onRetryVoice?: (message: Message) => void;
}) {
  useUiLocale();
  const userTextRef = useRef<HTMLParagraphElement | null>(null);
  const stickerText = message.parts.filter(part => part.type === "sticker").map(part => translateUi("[表情：{v0}]", "[Sticker: {v0}]", { v0: String(String(part.data?.alt ?? translateUi("表情包", "Stickers"))) })).join("\n");
  const copyText = [message.content === "[表情]" ? "" : message.content, stickerText].filter(Boolean).join("\n");
  const hasStickerOnly =
    message.parts.some((part) => part.type === "sticker") &&
    !message.parts.some((part) => part.type === "text");
  const hasUserText = Boolean(message.content.trim()) && !hasStickerOnly;

  const markedSegments = useMemo(() => {
    const marks = selectionMarks
      .filter((item) => item.sourceMessageId === message.id)
      .map((item) => ({
        id: item.id,
        selectedText: item.selectedText,
        prefix: item.prefix,
        suffix: item.suffix,
      }));
    return splitTextWithSelectionMarks(message.content, marks);
  }, [message.content, message.id, selectionMarks]);

  useEffect(() => {
    if (editing || !userTextRef.current) return;
    const marks = translationMarks
      .filter((item) => item.sourceMessageId === message.id)
      .map((item) => ({
        id: item.id,
        selectedText: item.selectedText,
        prefix: item.prefix,
        suffix: item.suffix,
      }));
    if (!marks.length) {
      return decorateSelectionTranslationMarks(userTextRef.current, [], () => {});
    }
    return decorateSelectionTranslationMarks(
      userTextRef.current,
      marks,
      (recordId, anchorEl) => onOpenSelectionTranslation?.(recordId, anchorEl),
    );
  }, [editing, message.content, message.id, onOpenSelectionTranslation, translationMarks]);

  return (
    <AiMessage
      className="relative"
      data-message-id={message.id}
      from="user"
      id={`conversation-jump-${message.id}`}
    >
      {!editing ? (
        <div className="user-message-parts-stack">
          <UserMessageParts includeStickers parts={message.parts} />
        </div>
      ) : null}
      {editing || hasUserText ? (
        <MessageContent
          className={editing ? "w-full sm:max-w-xl" : undefined}
          data-message-content
        >
          {editing ? (
            <div className="space-y-2">
              <Textarea
                aria-label={translateUi("编辑消息", "Edit message")}
                autoFocus
                className="min-h-24 bg-background/80 text-sm"
                disabled={disabled}
                onChange={(event) => onEditValueChange(event.currentTarget.value)}
                onKeyDown={(event) => {
                  if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
                    event.preventDefault();
                    onSaveEdit(message);
                  }
                }}
                value={editValue}
              />
              <div className="flex justify-end gap-2">
                <Button
                  disabled={disabled}
                  onClick={onCancelEdit}
                  size="xs"
                  type="button"
                  variant="ghost"
                >
                  {translateUi("取消", "Cancel")}
                </Button>
                <Button
                  disabled={disabled || !editValue.trim()}
                  onClick={() => onSaveEdit(message)}
                  size="xs"
                  type="button"
                >
                  <Check className="size-3.5" />
                  {translateUi("保存并重新回答", "Save and regenerate")}
                </Button>
              </div>
            </div>
          ) : (
            <ExpandableContent
              className="user-message-text-expandable"
              contentClassName="user-message-text-expandable__body"
              label={translateUi("消息正文", "Message text")}
              lineLimit={USER_MESSAGE_LINE_LIMIT}
              storageKey={`learngraph:expanded:user-message:${message.id}`}
            >
              <p
                className="whitespace-pre-wrap leading-6"
                data-message-selectable-text
                ref={userTextRef}
              >
                {markedSegments.map((segment, index) =>
                  segment.type === "mark" ? (
                    <button
                      aria-label={translateUi("打开划词解释：{v0}", "Open text explanation: {v0}", { v0: String(segment.value.slice(0, 40)) })}
                      className="selection-explain-mark"
                      data-selection-explain-id={segment.id}
                      key={`${segment.id}-${index}`}
                      onClick={(event) => {
                        event.preventDefault();
                        event.stopPropagation();
                        onOpenSelectionExplanation?.(segment.id);
                      }}
                      title={translateUi("打开历史划词解释", "Open previous text explanations")}
                      type="button"
                    >
                      {segment.value}
                    </button>
                  ) : (
                    <span key={`text-${index}`}>{segment.value}</span>
                  ),
                )}
              </p>
            </ExpandableContent>
          )}
        </MessageContent>
      ) : null}
      {!editing && message.provider_trace?.voice_segment !== true ? (
        <MessageActions className="chat-message-actions--user min-h-8 justify-end opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100">
          {message.provider_trace?.retryable === true && onRetryVoice ? (
            <MessageAction label={translateUi("重试发送", "Retry sending")} onClick={() => onRetryVoice(message)} tooltip={translateUi("重试发送", "Retry sending")}>
              <RefreshCcw className="size-3.5" />
            </MessageAction>
          ) : null}
          <CopyMessageAction label={translateUi("复制消息", "Copy message")} text={copyText} scope={message.id} />
          <MessageAction
            disabled={disabled}
            label={translateUi("编辑消息", "Edit message")}
            onClick={() => onStartEdit(message)}
            tooltip={translateUi("编辑消息", "Edit message")}
          >
            <Pencil className="size-3.5" />
          </MessageAction>
        </MessageActions>
      ) : null}
      <MessageVersionNavigator navigation={versionNavigation} />
    </AiMessage>
  );
});

/**
 * Defer heavy Streamdown/Shiki trees until the row nears the viewport, and
 * release them again once the user scrolls far away. Once-visible-always-mounted
 * was the previous behaviour and kept every revealed agent answer resident for
 * the rest of the session.
 */
export function LazyMessageMount({
  children,
  eager = false,
  messageId,
  minHeight = 96,
}: {
  children: ReactNode;
  eager?: boolean;
  /** 稳定行标识：懒挂载卸载子内容后，宿主仍留在 DOM 中，可继续充当阅读锚点。 */
  messageId?: string;
  minHeight?: number;
}) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const [visible, setVisible] = useState(eager);
  const measuredHeightRef = useRef(minHeight);

  useEffect(() => {
    if (eager) {
      setVisible(true);
      return;
    }
    const node = hostRef.current;
    if (!node) return;
    if (typeof IntersectionObserver === "undefined") {
      setVisible(true);
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        const entry = entries[0];
        if (!entry) return;
        if (entry.isIntersecting) {
          measuredHeightRef.current = Math.max(
            minHeight,
            Math.round(node.getBoundingClientRect().height) || minHeight,
          );
          setVisible(true);
        } else {
          // Keep a stable placeholder height so stick-to-bottom / scroll
          // position does not jump when far-above rows unmount.
          measuredHeightRef.current = Math.max(
            minHeight,
            Math.round(node.getBoundingClientRect().height) ||
              measuredHeightRef.current,
          );
          setVisible(false);
        }
      },
      {
        // Prefetch a screenful above/below; unmount well outside that band.
        rootMargin: "900px 0px",
        threshold: 0,
      },
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [eager, minHeight]);

  return (
    <div
      ref={hostRef}
      className="chat-message-mount"
      data-message-mount-id={messageId}
      style={
        visible
          ? undefined
          : {
              minHeight: measuredHeightRef.current,
              contentVisibility: "auto",
              containIntrinsicSize: `auto ${measuredHeightRef.current}px`,
            }
      }
    >
      {visible ? children : null}
    </div>
  );
}

function AssistantMessageInner({
  message,
  sessionId,
  workspaceId,
  onRetry,
  onRetryClose,
  retryMenuContent,
  retryMenuOpen = false,
  retryPending = false,
  onBranch,
  onRewindCheckpoint,
  checkpointFileCount = 0,
  onOpenProviderSettings,
  onCompactAndRetry,
  compactPending = false,
  onComponentAction,
  selectionMarks = [],
  translationMarks = [],
  onOpenSelectionExplanation,
  onOpenSelectionTranslation,
  retryDisabled = false,
  retryDisabledReason,
  branchDisabled = false,
  branchDisabledReason,
  componentsInteractive = true,
  thinkingChainDefaultOpen = false,
  processContent,
}: {
  message: Message;
  sessionId: string;
  workspaceId: string;
  onRetry: (shown?: Message) => void;
  onRetryClose: () => void;
  retryMenuContent?: ((shown: Message) => ReactNode) | null;
  retryMenuOpen?: boolean;
  retryPending?: boolean;
  onBranch: () => void;
  onRewindCheckpoint?: () => void;
  checkpointFileCount?: number;
  onOpenProviderSettings?: () => void;
  onCompactAndRetry?: () => void;
  compactPending?: boolean;
  onComponentAction: (action: TrustedComponentAction) => void | Promise<void>;
  selectionMarks?: SelectionExplanationRecord[];
  translationMarks?: SelectionTranslationRecord[];
  onOpenSelectionExplanation?: (recordId: string) => void;
  onOpenSelectionTranslation?: (recordId: string, anchorEl: HTMLElement) => void;
  retryDisabled?: boolean;
  retryDisabledReason?: string;
  branchDisabled?: boolean;
  branchDisabledReason?: string;
  /** False while the assistant turn is still streaming so review cards stay locked. */
  componentsInteractive?: boolean;
  /** Processing-phase default open state of the thinking chain (user setting). */
  thinkingChainDefaultOpen?: boolean;
  /** Round-owned background tasks, shown inside the fold before the answer. */
  processContent?: ReactNode;
}) {
  useUiLocale();
  const messageContentRef = useRef<HTMLDivElement | null>(null);
  const persisted =
    !message.id.startsWith("temp") && message.id !== "welcome-local";
  // Lazily fetch message versions only after the user shows interest in the
  // message's action area (hover/focus), instead of firing a query for every
  // persisted assistant message on mount. Most messages have a single version
  // (the version row never renders), so eager fetching was pure overhead: N
  // messages ⇒ N subscriptions + N effects. The snapshot query below was
  // already gated on `selectedVersionId`; this gates its prerequisite too.
  const [versionsRequested, setVersionsRequested] = useState(false);
  const versions = useQuery({
    queryKey: workspaceQueryKey(workspaceId, "message-versions", sessionId, message.id),
    queryFn: () => listMessageVersions(sessionId, message.id),
    enabled: persisted && versionsRequested,
  });
  const [selectedVersionId, setSelectedVersionId] = useState<
    string | undefined
  >();
  useEffect(() => {
    setSelectedVersionId(undefined);
  }, [message.id, message.version]);
  const snapshot = useQuery({
    queryKey: workspaceQueryKey(workspaceId, "message-snapshot", sessionId, message.id, selectedVersionId),
    queryFn: () => getMessageSnapshot(sessionId, message.id, selectedVersionId),
    enabled: persisted && Boolean(selectedVersionId),
  });
  const shown = snapshot.data ?? message;
  const imageInputTrace =
    shown.provider_trace?.image_input &&
    typeof shown.provider_trace.image_input === "object" &&
    !Array.isArray(shown.provider_trace.image_input)
      ? shown.provider_trace.image_input as Record<string, unknown>
      : null;
  const visionModelId =
    imageInputTrace?.image_input_mode === "external_vision" &&
    typeof imageInputTrace.model_id === "string" &&
    imageInputTrace.model_id.trim()
      ? imageInputTrace.model_id.trim()
      : null;
  const orderedParts = useMemo(
    () => orderedMessageParts(shown.parts),
    [shown.parts],
  );
  const messageSettled =
    shown.status !== "streaming" && shown.status !== "pending";
  const isCurrentVersion = !selectedVersionId || shown.version === message.version;
  const effectiveInteractive = componentsInteractive && isCurrentVersion;
  const finalAnswerStarted =
    shown.finalAnswerStarted ?? message.finalAnswerStarted;
  // Thinking chain (reasoning + tools) is always rendered above the final body.
  // With the final-answer boundary we cut exactly once: everything before it
  // stays inside the chain in raw stream order, the final answer renders
  // outside. While streaming without a boundary everything lives in the chain.
  const displaySegments = groupPartsForDisplay(shown.parts, {
    boundary: finalAnswerStarted,
    live: shown.status === "streaming",
  });
  const chainParts = displaySegments.find(segment => segment.kind === "chain")?.parts ?? [];
  // Budget approval needs a clickable card outside the collapsed thinking fold.
  const fullText = messageCopyText(shown.parts, shown.content);
    const renderPart = (part: MessagePart) => {
    const rendered = (
    <ChatStreamPartRenderer
      interactive={effectiveInteractive}
      key={part.id}
      onAction={onComponentAction}
      part={part}
      settled={messageSettled}
      siblingParts={orderedParts}
      streaming={
        shown.status === "streaming" &&
        (part.status === "streaming" || part.status === "pending")
      }
    />
  );
    // 语音中央画布只显示播放账本确认过的句子。
    if (
      isVoiceTrace(shown.provider_trace) &&
      shown.role === "assistant" &&
      shown.status === "streaming"
    ) {
      const captions = readVoiceCaptionParts(part.data);
      if (captions.length) {
        return <VoiceCaptions key={part.id} parts={captions} />;
      }
    }
    return rendered;
  };
  const renderAnswerParts = (parts: MessagePart[]) => (
    <AnswerParts
      interactive={effectiveInteractive}
      onAction={onComponentAction}
      parts={parts}
      renderPart={renderPart}
      siblingParts={orderedParts}
    />
  );

  useEffect(() => {
    if (selectedVersionId || !messageContentRef.current) return;
    const marks = selectionMarks
      .filter((item) => item.sourceMessageId === message.id)
      .map((item) => ({
        id: item.id,
        selectedText: item.selectedText,
        prefix: item.prefix,
        suffix: item.suffix,
      }));
    if (!marks.length) return;
    let dispose: (() => void) | undefined;
    // Streamdown can replace text nodes after paint; decorate on the next frame
    // and once more shortly after so marks survive late markdown hydration.
    const apply = () => {
      dispose?.();
      if (!messageContentRef.current) return;
      dispose = decorateSelectionExplanationMarks(
        messageContentRef.current,
        marks,
        (recordId) => onOpenSelectionExplanation?.(recordId),
      );
    };
    const frame = window.requestAnimationFrame(apply);
    const timer = window.setTimeout(apply, 120);
    return () => {
      window.cancelAnimationFrame(frame);
      window.clearTimeout(timer);
      dispose?.();
    };
  }, [
    message.id,
    message.content,
    message.parts,
    onOpenSelectionExplanation,
    selectedVersionId,
    selectionMarks,
    shown.status,
  ]);

  useEffect(() => {
    if (selectedVersionId || !messageContentRef.current) return;
    const marks = translationMarks
      .filter((item) => item.sourceMessageId === message.id)
      .map((item) => ({
        id: item.id,
        selectedText: item.selectedText,
        prefix: item.prefix,
        suffix: item.suffix,
      }));
    let dispose: (() => void) | undefined;
    const apply = () => {
      dispose?.();
      if (!messageContentRef.current) return;
      dispose = decorateSelectionTranslationMarks(
        messageContentRef.current,
        marks,
        (recordId, anchorEl) => onOpenSelectionTranslation?.(recordId, anchorEl),
      );
    };
    if (!marks.length) {
      apply();
      return () => {
        dispose?.();
      };
    }
    const frame = window.requestAnimationFrame(apply);
    const timer = window.setTimeout(apply, 120);
    return () => {
      window.cancelAnimationFrame(frame);
      window.clearTimeout(timer);
      dispose?.();
    };
  }, [
    message.id,
    message.content,
    message.parts,
    onOpenSelectionTranslation,
    selectedVersionId,
    translationMarks,
    shown.status,
  ]);
  // 分支创建与「消息 ID 复制」都已并入「更多」二级菜单：原先挂在操作行上的
  // ID 徽标（长按/右键复制）被移除，改为菜单项 + 头尾截断展示。
  const copyMessageId = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(message.id);
      toast.success(translateUi("消息 ID 已复制", "Message ID copied"));
    } catch {
      toast.error(translateUi("复制失败", "Copy failed"));
    }
  }, [message.id, uiLocale()]);

  const statsKey = streamStatsKey(shown.id, shown.version);
  useLayoutEffect(() => {
    const marks = lookupStreamStats(statsKey)?.timing?.marks;
    if (marks?.text !== undefined && marks.commit === undefined && !selectedVersionId &&
        shown.parts.some(part => part.type === 'text' && !isPlanNarrationPart(part) && hasBodyText(part.content ?? undefined))) {
      markTurn(statsKey, 'commit');
    }
  }, [statsKey, selectedVersionId, shown.parts]);

  const shortMessageId =
    message.id.length > 14
      ? `${message.id.slice(0, 7)}…${message.id.slice(-4)}`
      : message.id;

  return (
    <AiMessage
      className="max-w-none"
      data-message-id={message.id}
      data-selection-disabled={selectedVersionId ? "true" : undefined}
      data-streaming={
        IN_FLIGHT_MESSAGE_STATUSES.includes(
          shown.status as (typeof IN_FLIGHT_MESSAGE_STATUSES)[number],
        )
          ? "true"
          : undefined
      }
      from="assistant"
      // Lazy versions trigger — see `versionsRequested` above.
      onMouseEnter={() => setVersionsRequested(true)}
      onFocus={() => setVersionsRequested(true)}
    >
      {versions.data && versions.data.length > 1 ? (
        <div className="chat-message-version-row mb-2 flex items-center gap-1 text-xs text-muted-foreground">
          {translateUi("版本：", "Version: ")}
          {versions.data.map((version) => (
            <Button
              key={version.id}
              onClick={() => setSelectedVersionId(version.id)}
              size="xs"
              variant={
                selectedVersionId === version.id ||
                (!selectedVersionId && version.version === message.version)
                  ? "secondary"
                  : "ghost"
              }
            >
              v{version.version}
            </Button>
          ))}
        </div>
      ) : null}
      <MessageContent className="message-reading-surface w-full gap-1 overflow-visible" data-message-content>
        {visionModelId ? (
          <p className="text-xs text-muted-foreground">
            {translateUi("图像由", "Image generated by ")} {visionModelId} {translateUi("模型提供", " model")}
          </p>
        ) : null}
        <MessageReading
          answerRef={messageContentRef}
          managedOutline
          key={shown.version}
          process={chainParts.length || processContent ? (
            <div key={`chain-wrap-${message.id}`}>
              <ThinkingChain
                additionalContent={processContent}
                chainParts={chainParts}
                completedDurationSec={thinkingDurationSeconds(
                  shown.provider_trace,
                )}
                defaultOpen={thinkingChainDefaultOpen}
                finalAnswerStarted={Boolean(finalAnswerStarted)}
                messageStatus={shown.status}
                renderPart={(part) =>
                  isReasoningTextPart(part) ? (
                    <ReasoningSummaryRow
                      key={part.id}
                      part={part}
                      streaming={shown.status === "streaming"}
                    />
                  ) : (
                    renderPart(part)
                  )
                }
                startedAt={
                  typeof shown.provider_trace.generation_started_at === "string"
                    ? shown.provider_trace.generation_started_at
                    : shown.created_at
                }
                thinkingDurationMs={finalAnswerStarted?.thinkingDurationMs}
                toolCallCount={toolCallCount(orderedParts)}
              />
            </div>
          ) : null}
        >
          {displaySegments.filter(segment => segment.kind !== "chain").map(segment => (
            <div className="message-answer-segment answer-flow" key={`parts-${message.id}`}>
              {renderAnswerParts(segment.parts)}
            </div>
          ))}
        </MessageReading>
      </MessageContent>
      {(() => {
        const retryAttempts = extractRetryAttemptsFromTrace(shown.provider_trace);
        const isInFlight = IN_FLIGHT_MESSAGE_STATUSES.includes(
          shown.status as (typeof IN_FLIGHT_MESSAGE_STATUSES)[number],
        );
        const lastError =
          shown.status === "failed"
            ? extractLastErrorFromTrace(shown.provider_trace) ?? {
                message: translateUi("本次回答生成失败，请重试或查看服务端日志。", "This response failed to generate. Retry or check the server logs."),
              }
            : null;
        return (
          <>
            {retryAttempts.length > 0 ? (
              <RetryDetailsBlock attempts={retryAttempts} isActive={isInFlight} />
            ) : null}
            {lastError ? (
              <TurnErrorNotice
                error={lastError}
                onRetry={persisted ? onRetry : undefined}
                onOpenProviderSettings={onOpenProviderSettings}
                onCompactAndRetry={persisted ? onCompactAndRetry : undefined}
                busy={retryPending}
                retryDisabled={retryDisabled}
                compactPending={compactPending}
              />
            ) : null}
          </>
        );
      })()}
      {
        // A voice answer is not a token stream, so this badge has nothing to
        // measure: while the answer was being read aloud it sat underneath it
        // showing a pre-first-token indicator for text already on screen.
        isVoiceTrace(shown.provider_trace) ? null : (
          <StreamStatsBadge
            messageId={statsKey}
            showCompleted={false}
            status={shown.status}
            providerTrace={shown.provider_trace}
          />
        )
      }
      {!voiceActionsVisible(shown) ? null : (
        <MessageActions className="opacity-60 transition-opacity focus-within:opacity-100 hover:opacity-100 has-[[data-state=open]]:opacity-100">
          <CopyMessageAction label={translateUi("复制全文", "Copy full text")} text={fullText} scope={shown.id + ':' + shown.version} />
        {retryMenuContent === undefined ? (
          <MessageAction disabled={retryDisabled} label={translateUi("重新生成", "Regenerate")} onClick={() => onRetry(shown)} tooltip={retryDisabledReason ?? translateUi("重新生成", "Regenerate")}>
            <RefreshCcw className="size-3.5" />
          </MessageAction>
        ) : (
          <RetryAnswerMenu open={retryMenuOpen} onOpenChange={(open) => open ? onRetry(shown) : onRetryClose()} content={retryMenuContent?.(shown)}>
            <MessageAction disabled={retryDisabled} label={retryPending ? translateUi("正在重新生成", "Regenerating") : translateUi("重新生成", "Regenerate")} title={retryDisabledReason ?? translateUi("重新生成", "Regenerate")} className="data-[state=open]:bg-muted data-[state=open]:text-foreground">
              {retryPending ? <LoaderCircle className="size-3.5 animate-spin" /> : <RefreshCcw className="size-3.5" />}
            </MessageAction>
          </RetryAnswerMenu>
        )}
        {isVoiceTrace(shown.provider_trace) ? null : (
          <StreamStatsAction
            messageId={statsKey}
            status={shown.status}
            providerTrace={shown.provider_trace}
          />
        )}
        {/* 低频动作（创建分支 / 复制消息 ID）收进「更多」二级菜单，操作行只留高频按钮。 */}
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <MessageAction label={translateUi("更多操作", "More actions")} title={translateUi("更多操作", "More actions")}>
              <MoreHorizontal className="size-3.5" />
            </MessageAction>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" className="w-64">
            <DropdownMenuItem
              className={
                branchDisabled && branchDisabledReason
                  ? "flex-col items-start gap-0.5"
                  : undefined
              }
              disabled={branchDisabled}
              onSelect={onBranch}
              title={branchDisabledReason ?? translateUi("从此创建分支", "Branch from here")}
            >
              <span className="flex items-center gap-1.5">
                <GitBranch className="size-3.5" />
                {translateUi("从此创建分支", "Branch from here")}
              </span>
              {branchDisabled && branchDisabledReason ? (
                <span className="pl-5 text-xs text-muted-foreground">
                  {branchDisabledReason}
                </span>
              ) : null}
            </DropdownMenuItem>
            {sessionId && shown.session_id === sessionId && shown.status === "completed" && fullText.trim() ? (
              <DropdownMenuItem onSelect={() => openSelectionExplanation({
                parentSessionId: sessionId,
                sourceMessageId: shown.id,
                selectedText: fullText.trim().slice(0, 3000),
                action: "explain",
              })}>
                <GitBranch className="size-3.5" />{translateUi("在工作台继续讨论", "Continue in workspace")}
              </DropdownMenuItem>
            ) : null}
            {onRewindCheckpoint && checkpointFileCount > 0 ? (
              <DropdownMenuItem
                disabled={branchDisabled}
                onSelect={onRewindCheckpoint}
                title={translateUi("预览并安全回退本轮修改的沙箱工作区文件", "Preview and rewind sandbox files changed in this turn")}
              >
                <History className="size-3.5" />
                {translateUi("回退沙箱文件（", "Rewind sandbox files (")}{checkpointFileCount}）
              </DropdownMenuItem>
            ) : null}
            {sessionId ? (
              <DropdownMenuItem
                onSelect={() => void copyMessageId()}
                title={translateUi("复制消息 ID：{v0}", "Copy message ID: {v0}", { v0: String(message.id) })}
              >
                <Copy className="size-3.5" />
                {translateUi("复制消息 ID", "Copy message ID")}
                <span className="ml-auto font-mono text-xs text-muted-foreground">
                  {shortMessageId}
                  {" · "}v{shown.version}
                </span>
              </DropdownMenuItem>
            ) : null}
          </DropdownMenuContent>
        </DropdownMenu>
      </MessageActions>
      )}
    </AiMessage>
  );
}

/**
 * Memoized AssistantMessage.
 *
 * Why a custom comparator: the call site passes `onRetry` / `onBranch` as
 * inline closures (intentionally — they capture the latest volatile state such
 * as selected model/response mode at click time, avoiding stale closures).
 * Those closures change identity every render, which would defeat a default
 * shallow `memo`. The comparator deliberately ignores the callback identities
 * and compares only the props that drive the rendered output: the `message`
 * object reference, `sessionId`, and the disabled/state-reason flags. When a
 * streaming frame mutates only the in-flight message, every other assistant
 * message keeps a stable `message` reference and (during streaming) stable
 * disabled flags, so they short-circuit and skip re-parsing Streamdown
 * markdown — the dominant per-frame cost in long multi-agent threads.
 *
 * Inline callbacks are fine here: a skipped render never calls them, and a
 * rendered render always re-creates them with the freshest captured state.
 */
const areEqualAssistantMessage = (
  prev: AssistantMessageMemoProps,
  next: AssistantMessageMemoProps,
): boolean =>
  prev.message === next.message &&
  prev.sessionId === next.sessionId &&
  prev.workspaceId === next.workspaceId &&
  prev.retryDisabled === next.retryDisabled &&
  prev.retryMenuOpen === next.retryMenuOpen &&
  prev.retryMenuContent === next.retryMenuContent &&
  prev.retryPending === next.retryPending &&
  prev.branchDisabled === next.branchDisabled &&
  prev.retryDisabledReason === next.retryDisabledReason &&
  prev.branchDisabledReason === next.branchDisabledReason &&
  prev.componentsInteractive === next.componentsInteractive &&
  prev.selectionMarks === next.selectionMarks &&
  prev.translationMarks === next.translationMarks &&
  prev.onOpenSelectionExplanation === next.onOpenSelectionExplanation &&
  prev.onOpenSelectionTranslation === next.onOpenSelectionTranslation &&
  prev.thinkingChainDefaultOpen === next.thinkingChainDefaultOpen &&
  prev.processContent === next.processContent &&
  prev.checkpointFileCount === next.checkpointFileCount &&
  Boolean(prev.onRewindCheckpoint) === Boolean(next.onRewindCheckpoint) &&
  prev.compactPending === next.compactPending;

type AssistantMessageMemoProps = Parameters<typeof AssistantMessageInner>[0];

export const AssistantMessage = memo(
  AssistantMessageInner,
  areEqualAssistantMessage,
);
