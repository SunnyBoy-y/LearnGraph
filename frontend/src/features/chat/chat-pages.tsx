import { tx as translateUi, getLocale as uiLocale } from '@/lib/i18n';
import { useACPSession } from "@/features/acp/use-acp-session";
import { ACPSessionBar } from "@/features/acp/acp-session-bar";
import { ACPPermissionBanner } from "@/features/acp/acp-permission-banner";
import { ACPSlashMenu } from "@/features/acp/acp-slash-menu";
import { buildACPComposerRequest } from "@/features/acp/acp-composer-request";
import { scheduleSessionRefresh } from "@/lib/session-refresh";
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { motion } from "motion/react";
import { MOTION_DURATION_MS, MOTION_EASE, usePrefersReducedMotion } from "@/lib/motion";
import { captureWinterSend, launchWinterSend } from "@/lib/winter-send";
import { WinterView } from "@/components/chat/winter-view";
import { createPortal } from "react-dom";
import { createUuid } from "@/lib/uuid";
import { StickerPicker } from "@/components/chat/sticker-picker";
import { ComposerStickers } from "@/components/chat/composer-stickers";
import type { Sticker } from "@/api/stickers";
import { useNativeComposerContract } from "@/lib/native-composer-contract";
import { useLatestCallback } from "@/hooks/use-latest-callback";
import { controlChatGoal, startChatGoal } from "@/api/chat-goals";
import { apiClient } from "@/api/client";
import { storedAttachmentId } from "@/lib/stored-attachment";
import { translateSelectionText } from "@/api/sessions";
import { parseGoalCommand } from "./chat-goal-command";
import { ChatGoalPanel, chatGoalIsActive, chatGoalKey, useChatGoal } from "./chat-goal-panel";
import { ChatWidthHandles } from "./chat-width-handles";
import { useMobileChatViewport } from "./use-mobile-chat-viewport";
import "./mobile-chat-layout.css";
import { useLiveChatMessages } from "./use-live-chat-messages";
import { readComposerField, useComposerField, promoteComposerScope } from "./composer-session-state";
import { cancelChatImage, preuploadChatImage, sendChatImage } from "./chat-image-drafts";
import { syncComposerTextareaHeight, type ComposerCollapsedMetrics } from "./composer-height";
import { requestConfirmedStop, type StopState } from "./confirmed-cancellation";
import { workspaceContextBridge } from "./workspace-context-bridge";
import { WorkspaceContextBar } from "./workspace-context-bar";
import { useMutation, useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ArrowUp,
  Bot,
  CalendarDays,
  Check,
  ChevronDown,
  Copy,
  FilePlus2,
  FileText,
  GitBranch,
  LayoutDashboard,
  ImageIcon,
  Languages,
  ListChecks,
  LoaderCircle,
  Maximize2,
  Minimize2,
  MessageSquareQuote,
  Mic,
  MoreHorizontal,
  Network,
  Paperclip,
  Pencil,
  RefreshCcw,
  Search,
  Send,
  Settings2,
  Smile,
  Sparkles,
  Square,
  Target,
  X,
} from "lucide-react";
import { useLocation, useNavigate, useParams } from "react-router-dom";
import { TeachBackRail, requestsTeachBack } from "./teach-back/teach-back-rail";
import { type SandboxAuthRequest } from "@/components/chat/sandbox-auth-dialog";
import { ToolApprovalBar } from "@/components/chat/tool-approval-bar";
import { CheckpointRewindDialog } from "@/components/chat/checkpoint-rewind-dialog";
import { RetryMenuSettings } from "@/components/chat/retry-answer-menu";
import { NativeModelSettingsContext } from "@/features/chat/native-widget-context";
import { FloatingMenuContent, GenerationConfigMenu, ModelSelector } from "@/components/chat/generation-config";
import {
  buildModelSelectorGroups,
  resolveHistoricalGenerationConfig,
  type GenerationConfig,
} from "@/lib/generation-config";
import { FollowUpPrompts } from "@/components/chat/suggested-prompts";
import { MemoryOpeningSuggestions } from "./memory-opening-suggestions";
import { ComposerActionMenu } from "./composer-action-menu";
import { collectPendingApprovals } from "@/features/chat/pending-approvals";
import { mergeServerQueuedTurns } from "@/features/chat/queued-turn-sync";
import { useEscapeStopRun } from "@/features/chat/escape-stop-run";
import { listSessionCheckpoints } from "@/api/checkpoints";
import { listEgressApprovals } from "@/api/egress";
import { listFetchAuthorizations } from "@/api/fetch-authorizations";
import {
  cancelQueuedTurn,
  claimQueuedTurn,
  enqueueQueuedTurn,
  listQueuedTurns,
  promoteQueuedTurn,
  requeueQueuedTurn,
  updateQueuedTurn,
} from "@/api/queued-turns";
import { beginStreamStats, deltaTextOf, markTurn, recordStreamDelta } from "@/features/chat/stream-stats";
import { toast } from '@/lib/notifications';
import { adaptivePollInterval, useNetworkQuality } from '@/lib/network-quality';
import { ComposerFeedback, useComposerFeedback } from '@/components/chat/composer-feedback';
import { useCopyFeedback } from '@/components/shared/copy-feedback';
import { createStreamRenderQueue } from "@/features/chat/stream-render-queue";
import { trackConversationQuestions } from "./conversation-question-tracker";
import {
  ApiError,
  autoTitleSession,
  branchSession,
  cancelSessionMessage,
  cleanupDictation,
  closeSession,
  compactSessionContext,
  confirmGraphChangeSet,
  createSession,
  discoverProviderModels,
  generateSessionSuggestedPrompts,
  getGraph,
  getMessageSnapshot,
  getSessionContextUsage,
  getSessionSuggestedPrompts,
  listMessageVersions,
  listSessionMessageEvents,
  listProviders,
  listGraphs,
  listProjects,
  listSessionMessagesPage,
  listSettings,
  listFiles,
  getFile,
  lookupFile,
  parseFile,
  pollParseJob,
  rejectGraphChangeSet,
  retrySessionMessage,
  streamSessionMessage,
  undoGraphChangeSet,
  updateSession,
  updateSetting,
  uploadFile,
  listAudioTranscriptions,
  transcribeAudioFile,
  transcribeDictationSegment,
} from "@/api";
import { VoiceCallControl, VoiceComposerActions, VoiceOrb } from "@/features/voice/voice-orb";
import { VoiceActivityIndicator } from "@/features/voice/voice-activity-indicator";
import { VoiceLowLatencyToggle } from "@/features/voice/voice-low-latency-toggle";
import { voiceModelPinText, voiceStatusText } from "@/features/voice/voice-status";
import { applyVoiceCanvasUpdate } from "@/features/voice/voice-canvas";
import { VoiceTaskCanvas } from "@/features/voice/voice-task-canvas";
import { ManagedChildSessionControls } from "@/features/voice/managed-agent-controls";
import { useManagedSessionTasks } from "@/features/voice/managed-session-tasks";
import { conversationTaskRows, mergeConversationTasks } from "@/features/voice/task-rounds";
import { type VoiceTask } from "@/features/voice/voice-tasks";
import { VoiceConversationNotice } from "@/features/voice/voice-conversation-notice";
import { voiceSessionController } from "@/features/voice/voice-session-controller";
import type { VoiceRenderUpdate } from "@/features/voice/voice-session-controller";
import { hashFileSha256 } from "@/lib/file-hash";
import {
  PREFILL_COMPOSER_EVENT,
  PREFILL_COMPOSER_READY_EVENT,
  PREFILL_COMPOSER_APPLIED_EVENT,
} from "@/features/mobile/PendingShareConsumer";
import { migrateThinkingPreference } from "@/lib/thinking-effort-migration";
import { DictationBar } from "@/components/chat/dictation-bar";
import { DictationFinishing, DictationOptions } from "@/components/chat/dictation-options";
import { VoiceSessionDetails } from "@/features/voice/voice-session-details";
import {
  startDictationOrchestrator,
  dictationOrchestratorSupported,
  type DictationOrchestratorHandle,
} from "@/lib/dictation-orchestrator";
import {
  canPrepareChatAudio,
  classifyNonAgentAttachment,
  fileExtension,
  isAudioNameOrMime,
  isImageNameOrMime,
  isVideoNameOrMime,
  LOCAL_TEXT_EXTENSIONS,
  nonAgentAttachmentBlockedMessage,
} from "@/lib/chat-attachment-policy";
import { Conversation, ConversationContent, ConversationScrollButton } from "@/components/ai-elements/conversation";
import { useConversationScrollController } from "@/features/chat/use-conversation-scroll-controller";
import { shouldCommitVoiceRender, voiceRenderStartsSession } from "@/features/voice/voice-render-policy";
import { mergeAdjacentVoiceUserMessages } from "@/features/voice/voice-rows";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuCheckboxItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  PromptInput,
  PromptInputActionAddAttachments,
  PromptInputActionMenuItem,
  PromptInputAttachments,
  PromptInputButton,
  PromptInputSubmit,
  PromptInputTextAttachment,
  PromptInputTextarea,
  type PromptInputMessage,
} from "@/components/ai-elements/prompt-input";
import {
  dataUrlToFile,
  takePhoto,
  startReplyVibration,
  stopReplyVibration,
  stepHaptic,
  celebration,
  chime as nativeChime,
} from "@/lib/native-bridge";
import { PartUIStateProvider, patchMessagesUIState } from "@/lib/part-ui-state";
import type { TrustedComponentAction } from "@/components/chat/trusted-component-renderer";
import { locateSelectionInContent } from "@/features/chat/text-selection";
import {
  listSelectionExplanations,
  openSelectionExplanation,
  selectionExplanationRecordsEventName,
  type SelectionExplanationRecord,
} from "@/features/chat/selection-explanation";
import {
  computeTranslationPopoverPosition,
  createSelectionTranslationId,
  listSelectionTranslations,
  removeSelectionTranslation,
  runSelectionTranslationRequest,
  selectionTranslationRecordsEventName,
  type PopoverPosition,
  type RectBox,
  type SelectionTranslationRecord,
} from "@/features/chat/selection-translation";
import {
  markSessionGenerationFinished,
  markSessionRunning,
  markSessionTouched,
  markSessionViewed,
} from "@/lib/session-activity";
import {
  ConditionalSessionTimeline,
  readVisibleSessionTimeline,
  timelinePollInterval,
} from "@/lib/session-timeline-sync";
import {
  abortSessionStream,
  clearSessionStream,
  getSessionStream,
  isSessionStreaming,
  listStreamingSessionIds,
  registerSessionStream,
  setSessionStreamMessageId,
  subscribeSessionStreams,
} from "@/lib/session-streams";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { ChatComposerBody, ChatComposerEnd, ChatComposerStart } from "./composer-input-layout";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import type { FileRecord } from "@/types/files";
import {
  isDashscopeProvider,
  isDeepSeekProvider,
  isModelProvider,
  type ProviderModel,
} from "@/types/providers";
import type { WorkspaceSetting } from "@/types/settings";
import {
  clearDraftSessionId,
  draftSessionScope,
  fallbackSessionTitle,
  getDraftSessionCreationKey,
  getOrCreateDraftSession,
  isDefaultDraftTitle,
  isQuestionFallbackTitle,
  setDraftSessionId,
} from "@/lib/draft-session";
import {
  defaultComposerPrefs,
  defaultComposerPrefsForResponseMode,
  getSessionComposerPrefs,
  hasSessionComposerPrefs,
  inheritSessionComposerPrefs,
  prefsFromModelSnapshot,
  setSessionComposerPrefs,
  type GenerationMode,
  type ResponseMode,
  type SearchRoute,
  type ThinkingMode,
} from "@/lib/session-composer-prefs";
import {
  capabilityThinkingModes,
  isRealtimeTranscriptionModel,
  modelChoiceValue,
  parseModelChoiceValue,
  providerAsrModelId,
  providerCapabilityString,
  providerModelOptions,
  modelSupportsAgent,
  getThinkingLabel,
} from "@/lib/model-choices";
import { useI18n } from "@/lib/i18n";
import { resolveNetworkSearchRoute } from "@/lib/network-search-route";
import {
  areChatSuggestedPromptsEnabled,
  isAsrVadAdaptive,
  isChatContextUsageEnabled,
  isChatDictationCleanupEnabled,
  readAsrHotwords,
  readAsrLanguage,
  readAsrVadMode,
  readChatDefaultResponseMode,
  readChatFeatureModelSetting,
  readChatThinkingChainDefault,
  CHAT_ASR_HOTWORDS_SETTING_KEY,
  CHAT_AUTO_TITLE_MODEL_SETTING_KEY,
  CHAT_DICTATION_CLEANUP_MODEL_SETTING_KEY,
  CHAT_SUGGESTED_PROMPTS_MODEL_SETTING_KEY,
} from "@/lib/workspace-settings";
import type { AsrHotword } from "@/lib/workspace-settings";
import { ContextUsageStatus } from "@/components/chat/context-usage-status";
import { shouldShowSuggestedPromptError } from "@/lib/suggested-prompts";
import {
  clearSessionGoalDraft,
  clearSessionGoalMode,
  getSessionGoalDraft,
  hasSessionGoalMode,
  setSessionGoalDraft,
  setSessionGoalMode,
} from "@/lib/session-goal-mode";
import { cn } from "@/lib/utils";
import { matchesSessionLearningNode } from "@/lib/learning-node-binding";
import { workspaceQueryKey } from "@/lib/query-keys";
import { useSessionNeighborhood } from "@/lib/session-queries";
import { ConversationReplyOutline } from "@/components/chat/conversation-reply-outline";
import { GoalSetupConversation, useGoalSetupFlow } from "@/features/goals/goal-chat-flow";
import type { Goal } from "@/types/goals";
import type { Graph } from "@/types/graphs";
import type {
  Message,
  MessageCreateRequest,
  MessagePart,
  MessageRetryRequest,
  MessageSelectionContext,
  MessageSnapshot,
  Session,
} from "@/types/sessions";
import { usePhoneLayout, useHorizontalDragScroll } from "./chat-viewport";
import {
  type ImChannelStatusPayload,
  ImChannelSessionBanner,
  SandboxReadinessNotice,
} from "./chat-session-notices";
import { ConversationJumpNav, ConversationQuickActions } from "./conversation-quick-actions";
import {
  type BrowserSpeechRecognition,
  type DictationCleanupSession,
  extractHotwordCandidates,
  dictationCleanupActive,
  DICTATION_CLEANUP_MAX_CHUNK_CHARS,
  DICTATION_CLEANUP_CONTEXT_CHARS,
  DICTATION_CLEANUP_MAX_FAILURES,
  resetDictationFinal,
  dedupeDictationFinal,
  type BrowserSpeechRecognitionConstructor,
  shouldFallbackEnableDictationCleanup,
} from "./chat-dictation";
import { applyStreamUpdates, streamEventType, isMessagePart, streamData } from "./chat-stream-updates";
import {
  type StreamConnectionNotice,
  streamEventFailure,
  DEFAULT_STREAM_RECONNECTS,
  streamErrorDetail,
  waitForStreamReconnect,
  STREAM_RECONNECT_DELAYS_MS,
} from "./stream-reconnect";
import { StreamConnectionFeedback } from "./stream-connection";
import {
  findPersistedUserTwin,
  findOptimisticCounterpart,
  isVoiceTrace,
  TERMINAL_MESSAGE_STATUSES,
  IN_FLIGHT_MESSAGE_STATUSES,
  confirmedSessionMessages,
  mergeMessageIntoCache,
} from "./chat-message-cache";
import { type TextSelectionMenu, readTextSelection, selectionRequestContext } from "./chat-text-selection";
import {
  type MessageVersionNavigation,
  LazyMessageMount,
  UserMessage,
  AssistantMessage,
} from "./conversation-messages";

export { VersionsPage } from "./versions-page";

type ChatStatus = "ready" | "submitted" | "streaming" | "error";
type GraphAction = NonNullable<MessageCreateRequest["graph_action"]>;
type ImageSize = NonNullable<MessageCreateRequest["image_size"]>;

/**
 * A message queued while the assistant is still replying. It waits above the
 * composer until the current generation finishes (auto-send), or until the user
 * picks 打断并发送 to interrupt and send it right away.
 */
type PendingSendItem = {
  id: string;
  serverTurnId?: string;
  dispatching?: boolean;
  saving?: boolean;
  workspaceId: string;
  sessionId: string;
  text: string;
  /** Raw form attachments snapshotted at queue time (sent as-is). */
  files: PromptInputMessage["files"];
  /** Library files referenced via @ 资料库. */
  pendingFiles: FileRecord[];
  stickers: Sticker[];
  longPaste: string | null;
  generationMode: GenerationMode;
  requireStreamSvg: boolean;
  imageSize: ImageSize;
  queuedAt: number;
};

/** Draft overrides that let a queued item replay the exact composer state. */
type PendingSendDraft = {
  claim?: { id: string; token: string };
  files?: PromptInputMessage["files"];
  pendingFiles?: FileRecord[];
  stickers?: Sticker[];
  longPaste?: string | null;
  generationMode?: GenerationMode;
  requireStreamSvg?: boolean;
  imageSize?: ImageSize;
};

const IMAGE_EDIT_MIME_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
]);

/** Whether a model can edit/regenerate from reference images. */
function isImageEditModel(
  model: { id: string; capabilities?: ProviderModel["capabilities"] } | undefined,
): boolean {
  if (!model) return false;
  const id = model.id.toLowerCase();
  return (
    model.capabilities?.supports_image_edit === true ||
    id === "gpt-image-2" ||
    id.startsWith("qwen-image-edit")
  );
}
/** Whether a model can serve as a text chat model (not image-only output). */
function isTextChatModel(
  model: { capabilities?: ProviderModel["capabilities"] } | undefined,
): boolean {
  return model?.capabilities?.supports_text_output !== false;
}

const IMAGE_SIZE_OPTIONS: ReadonlyArray<{
  value: ImageSize;
  label: string;
  detail: string;
}> = [
  { value: "auto", get label() { return translateUi("自动", "Auto") }, get detail() { return translateUi("由模型决定", "Let the model decide") } },
  { value: "2048x2048", label: "1:1", detail: "2048 × 2048" },
  { value: "2048x1152", label: "16:9", detail: "2048 × 1152" },
  { value: "1152x2048", label: "9:16", detail: "1152 × 2048" },
  { value: "1536x1152", label: "4:3", detail: "1536 × 1152" },
  { value: "1152x1536", label: "3:4", detail: "1152 × 1536" },
];

type LearningNodeContext = {
  graphId: string;
  nodeId?: string;
  nodeIds?: string[];
  nodeLabel?: string;
  sessionId?: string;
};

type ComposerCommandId =
  | "goal"
  | "long-goal"
  | "image"
  | "search"
  | "agentic"
  | "graph"
  | "roadmap"
  | "schedule"
  | "progress"
  | "practice"
  | "usage";

const LEARNING_NODE_CONTEXT_STORAGE_KEY = "learngraph:active-learning-node";

/** Default composer draft when a learning node becomes the active context. */
function learningNodeComposerDraft(nodeLabel: string): string {
  return translateUi("什么是 {v0}？", "What is {v0}?", { v0: String(nodeLabel) });
}

/**
 * True when the composer still holds an auto-generated node draft (empty, or
 * the previous “什么是 X？” fill). User-edited text is left alone on node switch.
 */
function isLearningNodeComposerDraft(
  text: string,
  previousNodeLabel?: string,
): boolean {
  const trimmed = text.trim();
  if (!trimmed) return true;
  if (previousNodeLabel && trimmed === learningNodeComposerDraft(previousNodeLabel))
    return true;
  // Also treat any “什么是 …？” single-line draft as replaceable node fill,
  // so switching nodes updates the prompt even if the previous label is unknown.
  return /^什么是\s+.+？$/.test(trimmed) && !trimmed.includes("\n");
}

function optimisticAttachmentParts(files: FileRecord[]): MessagePart[] {
  const seen = new Set<string>();
  return files.flatMap((file, index) => {
    if (seen.has(file.id)) return [];
    seen.add(file.id);
    return [
      {
        id: `temp-attachment-${file.id}-${index}`,
        type: "attachment" as const,
        status: "completed" as const,
        content: file.original_name,
        data: {
          file_id: file.id,
          filename: file.original_name,
          media_type: file.mime_type,
          mime_type: file.mime_type,
          parse_status: file.parse_status,
        },
      },
    ];
  });
}

function readLearningNodeContext(
  sessionId?: string,
): LearningNodeContext | undefined {
  try {
    const raw = window.sessionStorage.getItem(
      LEARNING_NODE_CONTEXT_STORAGE_KEY,
    );
    const value = raw ? (JSON.parse(raw) as LearningNodeContext) : undefined;
    if (!value || typeof value.graphId !== "string") return undefined;
    if (sessionId && value.sessionId && value.sessionId !== sessionId) {
      return undefined;
    }
    return value;
  } catch {
    return undefined;
  }
}

function storeLearningNodeContext(context: LearningNodeContext) {
  try {
    window.sessionStorage.setItem(
      LEARNING_NODE_CONTEXT_STORAGE_KEY,
      JSON.stringify(context),
    );
  } catch {
    // Current-page state still carries the selected learning node.
  }
}

function clearLearningNodeContext() {
  try {
    window.sessionStorage.removeItem(LEARNING_NODE_CONTEXT_STORAGE_KEY);
  } catch {
    // A new session can still clear its in-memory context.
  }
}
/** Newest-window size for the initial chat hydrate. Older turns load on scroll-up. */
const INITIAL_MESSAGE_PAGE = 50;
const OLDER_MESSAGE_PAGE = 40;
/** Keep the active session plus a short recent window; drop the rest on switch. */
const MESSAGE_CACHE_KEEP_RECENT = 1;

/** Read a PromptInput data URL without issuing a CSP-controlled fetch. */
function dataUrlToBlob(url: string): Blob | null {
  if (!url.startsWith("data:")) return null;
  const comma = url.indexOf(",");
  if (comma < 0) return null;
  const metadata = url.slice(5, comma);
  const encoded = url.slice(comma + 1);
  const mime = metadata.split(";")[0] || "application/octet-stream";
  try {
    if (metadata.split(";").includes("base64")) {
      const binary = atob(encoded);
      const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
      return new Blob([bytes], { type: mime });
    }
    return new Blob([decodeURIComponent(encoded)], { type: mime });
  } catch {
    return null;
  }
}

async function attachmentUrlToBlob(url: string): Promise<Blob> {
  const local = dataUrlToBlob(url);
  if (local) return local;
  const response = await fetch(url);
  if (!response.ok) throw new Error(translateUi("附件读取失败（HTTP {v0}）", "Failed to read attachment (HTTP {v0})", { v0: String(response.status) }));
  return response.blob();
}

export function ChatCanvasPage() {
  const { tx } = useI18n();
  const { workspaceId = "", sessionId = "" } = useParams();
  const location = useLocation();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  /**
   * Show the deterministic question prefix while the model title is pending.
   * Only draft titles are eligible, so a manual rename always wins.
   */
  const applyFallbackSessionTitle = useCallback(
    (targetSessionId: string, question: string) => {
      const title = fallbackSessionTitle(question);
      if (!targetSessionId || !title) return title;
      queryClient.setQueryData<Session[]>(
        workspaceQueryKey(workspaceId, "sessions"),
        (current) => {
          if (!current) return current;
          return current.map((item) =>
            item.id === targetSessionId && isDefaultDraftTitle(item.title)
              ? { ...item, title }
              : item,
          );
        },
      );
      return title;
    },
    [queryClient, workspaceId],
  );
  const conversationScroll = useConversationScrollController();
  const {
    captureScrollSnapshot,
    notifyCommittedAnswerStarted,
    notifyActivityUpdated,
    notifyUserTurnStarted,
    resetConversation,
    restoreScrollSnapshot,
    returnToLatest,
    scrollMessageIntoView,
  } = conversationScroll;
  const persistedGoalMode = new URLSearchParams(location.search).get("mode") === "goal";
  const draftProjectId = sessionId === "new"
    ? new URLSearchParams(location.search).get("project")
    : null;
  const conversationResetKey = `${workspaceId}:${sessionId}${sessionId === "new" ? `:${draftProjectId ?? "root"}` : ""}`;
  const [goalInputScope, setGoalInputScope] = useState<string | null>(null);
  const goalMode = persistedGoalMode || goalInputScope === conversationResetKey;
  useEffect(() => {
    setGoalInputScope((scope) => scope === conversationResetKey ? scope : null);
  }, [conversationResetKey]);
  const { notice: composerNotice, show: showComposerNotice, clear: clearComposerNotice } = useComposerFeedback(conversationResetKey);
  const configureModels = useCallback(() => navigate(`/w/${workspaceId}/settings/models`), [navigate, workspaceId]);
  const selectionCopy = useCopyFeedback(conversationResetKey + ':selection');
  // Giving the visible draft its durable id is not a conversation switch.
  // Keep its composer and the first turn's scroll anchor through that handoff.
  const promotingDraftSessionIdRef = useRef<string | null>(null);
  const mentionMenuId = useId();
  const isPhoneLayout = usePhoneLayout();
  const chatCanvasRef = useRef<HTMLDivElement>(null);
  const reducedMotion = usePrefersReducedMotion();
  useMobileChatViewport(chatCanvasRef, isPhoneLayout);
  const [chatPaneTier, setChatPaneTier] = useState<"wide" | "compact" | "narrow" | "minimal">("wide");
  const [stickerPickerOpen, setStickerPickerOpen] = useState(false);
  useEffect(() => {
    const node = chatCanvasRef.current;
    if (!node) return;
    const resolveTier = (width: number): "wide" | "compact" | "narrow" | "minimal" => {
      if (width <= 0 || width >= 500) return "wide";
      if (width >= 400) return "compact";
      if (width >= 340) return "narrow";
      return "minimal";
    };
    const syncWidth = (width: number) => {
      const next = resolveTier(width);
      setChatPaneTier((current) => (current === next ? current : next));
    };
    syncWidth(node.getBoundingClientRect().width);
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(([entry]) => {
      syncWidth(entry?.contentRect.width ?? node.getBoundingClientRect().width);
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  // On phones the model picker renders inside the top bar (slot owned by the
  // workspace shell) instead of the cramped composer end addon.
  const [topbarModelSlot, setTopbarModelSlot] = useState<HTMLElement | null>(
    null,
  );
  useEffect(() => {
    setTopbarModelSlot(document.getElementById("topbar-model-slot"));
  }, []);
  const [localMessages, setLocalMessages] = useLiveChatMessages(workspaceId);
  const ensureACPSessionIdRef = useRef<(() => Promise<string>) | null>(null);
  const acpSession = useACPSession({
    workspaceId,
    sessionId: sessionId === "new" ? undefined : sessionId,
    ensureSessionId: async () => {
      if (!ensureACPSessionIdRef.current) {
        throw new Error("Session creator is not ready");
      }
      return ensureACPSessionIdRef.current();
    },
    setLocalMessages,
    onTurnFinished: (targetSessionId) => {
      void scheduleSessionRefresh(queryClient, workspaceId);
      void queryClient.invalidateQueries({
        queryKey: workspaceQueryKey(workspaceId, "sessions", targetSessionId, "messages"),
      });
    },
    onSessionTitleUpdated: () => {
      void scheduleSessionRefresh(queryClient, workspaceId);
    },
  });
  // Keep the mounted row when SSE hands its temporary id over to history.
  const optimisticRowKeys = useRef(new Map<string, string>());
  const [status, setStatus] = useState<ChatStatus>("ready");
  const [streamConnectionNotice, setStreamConnectionNotice] =
    useState<StreamConnectionNotice | null>(null);
  const [selectionMenu, setSelectionMenu] = useState<TextSelectionMenu | null>(null);
  const [selectionExplanationMarks, setSelectionExplanationMarks] = useState<
    SelectionExplanationRecord[]
  >(() => listSelectionExplanations(sessionId));
  const [activeConversationQuestionId, setActiveConversationQuestionId] =
    useState<string | null>(null);
  const [longPaste, setLongPaste] = useComposerField<string | null>(conversationResetKey, "longPaste", null);
  useEffect(() => {
    setSelectionExplanationMarks(listSelectionExplanations(sessionId));
    const refresh = (event: Event) => {
      const detail = (event as CustomEvent<{ parentSessionId?: string }>).detail;
      if (detail?.parentSessionId && detail.parentSessionId !== sessionId) return;
      setSelectionExplanationMarks(listSelectionExplanations(sessionId));
    };
    window.addEventListener(selectionExplanationRecordsEventName(), refresh);
    return () =>
      window.removeEventListener(selectionExplanationRecordsEventName(), refresh);
  }, [sessionId]);

  const handleOpenSelectionExplanation = useCallback(
    (recordId: string) => {
      const record = selectionExplanationMarks.find((item) => item.id === recordId);
      if (!record) return;
      openSelectionExplanation({
        parentSessionId: sessionId,
        sourceMessageId: record.sourceMessageId,
        selectedText: record.selectedText,
        prefix: record.prefix,
        suffix: record.suffix,
        contentMatched: record.contentMatched,
        action: record.action,
        recordId: record.id,
        explanationSessionId: record.explanationSessionId,
      });
    },
    [selectionExplanationMarks, sessionId],
  );

  const [selectionTranslationMarks, setSelectionTranslationMarks] = useState<
    SelectionTranslationRecord[]
  >(() => listSelectionTranslations(sessionId));
  const [activeTranslationPopover, setActiveTranslationPopover] = useState<{
    recordId: string;
    anchorEl: HTMLElement | null;
  } | null>(null);
  const [translationPopoverPos, setTranslationPopoverPos] =
    useState<PopoverPosition | null>(null);
  const translationPopoverRef = useRef<HTMLDivElement | null>(null);
  const translationCopy = useCopyFeedback();

  useEffect(() => {
    setSelectionTranslationMarks(listSelectionTranslations(sessionId));
    setActiveTranslationPopover(null);
    setTranslationPopoverPos(null);
    const refresh = (event: Event) => {
      const detail = (event as CustomEvent<{ sessionId?: string }>).detail;
      if (detail?.sessionId && detail.sessionId !== sessionId) return;
      setSelectionTranslationMarks(listSelectionTranslations(sessionId));
    };
    window.addEventListener(selectionTranslationRecordsEventName(), refresh);
    return () =>
      window.removeEventListener(selectionTranslationRecordsEventName(), refresh);
  }, [sessionId]);

  const runSelectionTranslation = useLatestCallback(
    (record: SelectionTranslationRecord) =>
      runSelectionTranslationRequest(record, async () => {
        if (providers.isPending || discoveredModels?.isPending) {
          throw new Error(translateUi("对话模型正在加载，请稍后重试", "Chat models are loading. Please try again shortly"));
        }
        if (!activeModelProvider || !selectedModel?.remote) {
          throw new Error(translateUi("请先选择可用的对话模型，再重试翻译", "Select an available chat model before retrying translation"));
        }
        const result = await translateSelectionText({
          text: record.selectedText,
          prefix: record.prefix,
          suffix: record.suffix,
          provider_id: activeModelProvider.id,
          model_id: selectedModel.id,
          thinking_mode: effectiveThinkingMode,
        });
        return result.translated_text;
      }),
  );

  const handleTranslateSelection = useCallback(
    (selection: TextSelectionMenu) => {
      const record: SelectionTranslationRecord = {
        id: createSelectionTranslationId(),
        sessionId,
        sourceMessageId: selection.source_message_id,
        selectedText: selection.selected_text,
        prefix: selection.prefix,
        suffix: selection.suffix,
        translatedText: "",
        status: "loading",
        createdAt: new Date().toISOString(),
      };
      setSelectionMenu(null);
      window.getSelection()?.removeAllRanges();
      setActiveTranslationPopover({ recordId: record.id, anchorEl: null });
      void runSelectionTranslation(record);
    },
    [runSelectionTranslation, sessionId],
  );

  const handleOpenSelectionTranslation = useCallback(
    (recordId: string, anchorEl: HTMLElement) => {
      setActiveTranslationPopover((current) =>
        current?.recordId === recordId ? null : { recordId, anchorEl },
      );
    },
    [],
  );

  const activeTranslationRecord = useMemo(
    () =>
      activeTranslationPopover
        ? selectionTranslationMarks.find(
            (item) => item.id === activeTranslationPopover.recordId,
          ) ?? null
        : null,
    [activeTranslationPopover, selectionTranslationMarks],
  );

  useLayoutEffect(() => {
    if (!activeTranslationPopover || !activeTranslationRecord) {
      setTranslationPopoverPos(null);
      return;
    }

    const updatePosition = () => {
      const selector = `[data-selection-translate-id="${CSS.escape(activeTranslationPopover.recordId)}"]`;
      const nodes = Array.from(
        document.querySelectorAll<HTMLElement>(selector),
      );
      const anchorNodes = nodes.length
        ? nodes
        : activeTranslationPopover.anchorEl?.isConnected
          ? [activeTranslationPopover.anchorEl]
          : [];
      if (!anchorNodes.length) {
        setTranslationPopoverPos(null);
        return;
      }

      let left = Infinity;
      let top = Infinity;
      let right = -Infinity;
      let bottom = -Infinity;
      for (const el of anchorNodes) {
        const rect = el.getBoundingClientRect();
        if (rect.width === 0 && rect.height === 0) continue;
        left = Math.min(left, rect.left);
        top = Math.min(top, rect.top);
        right = Math.max(right, rect.right);
        bottom = Math.max(bottom, rect.bottom);
      }
      if (!Number.isFinite(left)) {
        setTranslationPopoverPos(null);
        return;
      }
      const anchorRect: RectBox = {
        left,
        top,
        right,
        bottom,
        width: right - left,
        height: bottom - top,
      };

      const containerEl =
        anchorNodes[0]!.closest<HTMLElement>('[role="log"]') ??
        anchorNodes[0]!.closest<HTMLElement>(".overflow-y-auto");
      const viewportBounds: RectBox = {
        left: 0,
        top: 0,
        right: window.innerWidth,
        bottom: window.innerHeight,
        width: window.innerWidth,
        height: window.innerHeight,
      };
      let bounds = viewportBounds;
      if (containerEl) {
        const cRect = containerEl.getBoundingClientRect();
        const bLeft = Math.max(viewportBounds.left, cRect.left);
        const bTop = Math.max(viewportBounds.top, cRect.top);
        const bRight = Math.min(viewportBounds.right, cRect.right);
        const bBottom = Math.min(viewportBounds.bottom, cRect.bottom);
        if (bRight > bLeft && bBottom > bTop) {
          bounds = {
            left: bLeft,
            top: bTop,
            right: bRight,
            bottom: bBottom,
            width: bRight - bLeft,
            height: bBottom - bTop,
          };
        }
      }

      const popEl = translationPopoverRef.current;
      const popoverSize = {
        width: popEl ? popEl.offsetWidth || 260 : 260,
        height: popEl ? popEl.offsetHeight || 88 : 88,
      };
      setTranslationPopoverPos(
        computeTranslationPopoverPosition(anchorRect, popoverSize, bounds),
      );
    };

    let rafId = window.requestAnimationFrame(updatePosition);
    const timer = window.setTimeout(updatePosition, 140);
    const schedule = () => {
      window.cancelAnimationFrame(rafId);
      rafId = window.requestAnimationFrame(updatePosition);
    };
    window.addEventListener("scroll", schedule, true);
    window.addEventListener("resize", schedule);
    return () => {
      window.cancelAnimationFrame(rafId);
      window.clearTimeout(timer);
      window.removeEventListener("scroll", schedule, true);
      window.removeEventListener("resize", schedule);
    };
  }, [
    activeTranslationPopover,
    activeTranslationRecord,
    activeTranslationRecord?.status,
    activeTranslationRecord?.translatedText,
  ]);

  useEffect(() => {
    if (!activeTranslationPopover) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as HTMLElement | null;
      if (!target) return;
      if (translationPopoverRef.current?.contains(target)) return;
      if (target.closest("[data-selection-translate-id]")) return;
      setActiveTranslationPopover(null);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setActiveTranslationPopover(null);
      }
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [activeTranslationPopover]);
  const [pendingFiles, setPendingFiles] = useComposerField<FileRecord[]>(conversationResetKey, "pendingFiles", []);
  const [composerText, setComposerText] = useComposerField(conversationResetKey, "text", "");
  const [composerFiles, setComposerFiles] = useComposerField<PromptInputMessage["files"]>(conversationResetKey, "files", []);
  const attachmentCount = composerFiles.length;
  const [missingAttachments, setMissingAttachments] = useComposerField<string[]>(conversationResetKey, "missingAttachments", []);
  const [draftStorageWarning] = useComposerField(conversationResetKey, "storageWarning", "");
  const [stopState, setStopState] = useComposerField<StopState>(conversationResetKey, "stopState", { phase: "idle" });
  const viewingComposerScopeRef = useRef(conversationResetKey);
  viewingComposerScopeRef.current = conversationResetKey;
  const cancellationRequestsRef = useRef(new Map<string, Promise<boolean>>());
  const [pendingStickers, setPendingStickers] = useComposerField<Sticker[]>(conversationResetKey, "stickers", []);
  // 待发送队列：回复进行中提交的消息先进队列，生成结束后自动发出。
  const [pendingSendQueue, setPendingSendQueue] = useComposerField<PendingSendItem[]>(conversationResetKey, "queue", []);
  const pendingSendQueueRef = useRef<PendingSendItem[]>([]);
  const queueControlsRef = useRef(new Map<string, { dispatching: { current: boolean }; blocked: { current: boolean } }>());
  const queueControls = useMemo(() => {
    const existing = queueControlsRef.current.get(conversationResetKey);
    if (existing) return existing;
    const controls = { dispatching: { current: false }, blocked: { current: false } };
    queueControlsRef.current.set(conversationResetKey, controls);
    return controls;
  }, [conversationResetKey]);
  const dispatchInFlightRef = queueControls.dispatching;
  const autoDispatchBlockedRef = queueControls.blocked;
  const [queueEdit, setQueueEdit] = useComposerField(conversationResetKey, "queueEdit", { itemId: "", text: "" });
  const queueEditing = Boolean(queueEdit.itemId);
  const queueEditItem = pendingSendQueue.find(item => item.id === queueEdit.itemId);
  const [queueEditSaving, setQueueEditSaving] = useState(false);
  const queueEditSavingRef = useRef(false);
  const visibleComposerText = queueEditing ? queueEdit.text : composerText;
  const composerHasText = composerText.trim().length > 0;
  const composerHasDraft = composerHasText || pendingStickers.length > 0 ||
    attachmentCount > 0 || pendingFiles.length > 0 || longPaste !== null;
  const streamOrSubmitted = status === "streaming" || status === "submitted";
  const queueOnClick = streamOrSubmitted && composerHasDraft;
  const [graphAction, setGraphAction] = useState<GraphAction>("none");
  // Settings load after mount; initial seed uses product defaults, then
  // the session restore effect below adopts the workspace default.
  const initialComposerPrefs = useMemo(
    () =>
      sessionId && sessionId !== "new"
        ? getSessionComposerPrefs(sessionId)
        : defaultComposerPrefs(),
    // Only seed from storage on first mount of this session route.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [conversationResetKey],
  );
  const [selectedProviderId, setSelectedProviderId] = useState(
    initialComposerPrefs.providerId ?? "",
  );
  const [selectedModelId, setSelectedModelId] = useState(
    initialComposerPrefs.modelId ?? "",
  );
  const [selectedImageProviderId, setSelectedImageProviderId] = useState(
    initialComposerPrefs.imageProviderId ?? "",
  );
  const [selectedImageModelId, setSelectedImageModelId] = useState(
    initialComposerPrefs.imageModelId ?? "",
  );
  const [responseMode, setResponseMode] = useState<ResponseMode>(
    initialComposerPrefs.responseMode,
  );
  const [thinkingMode, setThinkingMode] = useState<ThinkingMode>(
    initialComposerPrefs.thinkingMode,
  );
  const [searchRoute, setSearchRoute] = useState<SearchRoute>(
    initialComposerPrefs.searchRoute,
  );
  const [generationMode, setGenerationMode] = useComposerField<GenerationMode>(conversationResetKey, "generationMode", initialComposerPrefs.generationMode);
  const [requireStreamSvg, setRequireStreamSvg] = useState(initialComposerPrefs.requireStreamSvg === true);
  const [imageSize, setImageSize] = useComposerField<ImageSize>(conversationResetKey, "imageSize", "auto");
  useEffect(() => {
    if (promotingDraftSessionIdRef.current === sessionId) return;
    setStreamConnectionNotice(null);
    resetConversation();
  }, [conversationResetKey, resetConversation, sessionId]);
  const { online: networkOnline } = useNetworkQuality();
  useEffect(() => {
    if (!networkOnline) return;
    for (const part of composerFiles) {
      if (part.localFile instanceof File) preuploadChatImage(workspaceId, part.localFile, generationMode === "image");
    }
    for (const item of pendingSendQueue) {
      if (item.workspaceId !== workspaceId) continue;
      for (const part of item.files) {
        if (part.localFile instanceof File) preuploadChatImage(workspaceId, part.localFile, item.generationMode === "image");
      }
    }
  }, [composerFiles, generationMode, networkOnline, pendingSendQueue, workspaceId]);
  const updateAttachments = useCallback((next: PromptInputMessage["files"]) => {
    const queued = readComposerField<PendingSendItem[]>(conversationResetKey, "queue", []);
    const retained = new Set([...next, ...queued.flatMap(item => item.files)].map(part => part.localFile));
    setComposerFiles(previous => {
      for (const part of previous) {
        if (part.localFile && !retained.has(part.localFile)) cancelChatImage(workspaceId, part.localFile);
      }
      return next;
    });
  }, [conversationResetKey, setComposerFiles, workspaceId]);
  const [modelSearch, setModelSearch] = useState("");
  // Collapsed = icon + chevron, open = current mode word + chevron, matching
  // the ChatGPT composer trigger. Drives the chip content and Ctrl+Shift+M.
  const [modelMenuOpen, setModelMenuOpen] = useState(false);
  const [composerInstanceKey, setComposerInstanceKey] = useState(0);
  const resumeInFlightRef = useRef<string | null>(null);
  const resumeRetryCountsRef = useRef(new Map<string, number>());
  const [rejectProposalId, setRejectProposalId] = useState<string | null>(null);
  const [rejectReason, setRejectReason] = useState("");
  const [closeDialogOpen, setCloseDialogOpen] = useState(false);
  const [isListening, setIsListening] = useState(false);
  const [voiceModeOpen, setVoiceModeOpen] = useState(false);
  // Read the voice snapshot without opening a session: the page only needs to
  // know whether the call can still carry input. Once ASR has exhausted its
  // retries the audio path cannot carry a question any more, so voice mode must
  // stop owning the composer instead of locking the user out.
  const voiceSnapshotForGating = useSyncExternalStore(
    voiceSessionController.subscribe,
    voiceSessionController.getSnapshot,
    voiceSessionController.getSnapshot,
  );
  const unavailableCapabilitySignature = useMemo(
    () =>
      voiceSnapshotForGating.capabilitiesLoaded
        ? voiceSnapshotForGating.agentCapabilities
            .filter((item) => !item.available)
            .map((item) => `${item.id}:${item.reason || ""}`)
            .sort()
            .join("|")
        : "",
    [
      voiceSnapshotForGating.agentCapabilities,
      voiceSnapshotForGating.capabilitiesLoaded,
    ],
  );
  const capabilityNoticeSeenRef = useRef<string | null>(null);
  const capabilityNoticeTimerRef = useRef<number | null>(null);
  const [showUnavailableCapabilityNotice, setShowUnavailableCapabilityNotice] =
    useState(false);
  useEffect(() => {
    if (capabilityNoticeTimerRef.current !== null) {
      window.clearTimeout(capabilityNoticeTimerRef.current);
      capabilityNoticeTimerRef.current = null;
    }
    if (!unavailableCapabilitySignature) {
      setShowUnavailableCapabilityNotice(false);
      return;
    }
    const sessionSignature = `${sessionId}:${unavailableCapabilitySignature}`;
    const storageKey = `learngraph:voice-capability-notice:${sessionSignature}`;
    let stored = false;
    try {
      stored = window.sessionStorage.getItem(storageKey) === "1";
    } catch {
      // Session storage is optional in embedded WebViews.
    }
    if (capabilityNoticeSeenRef.current === sessionSignature || stored) return;
    capabilityNoticeSeenRef.current = sessionSignature;
    try {
      window.sessionStorage.setItem(storageKey, "1");
    } catch {
      // Continue with the in-memory once-per-mount fallback.
    }
    setShowUnavailableCapabilityNotice(true);
    capabilityNoticeTimerRef.current = window.setTimeout(() => {
      setShowUnavailableCapabilityNotice(false);
      capabilityNoticeTimerRef.current = null;
    }, 6_000);
    return () => {
      if (capabilityNoticeTimerRef.current !== null) {
        window.clearTimeout(capabilityNoticeTimerRef.current);
        capabilityNoticeTimerRef.current = null;
      }
    };
  }, [sessionId, unavailableCapabilitySignature]);
  const voiceTextFallback =
    voiceModeOpen &&
    voiceSnapshotForGating.sessionId === sessionId &&
    voiceSnapshotForGating.textFallback;
  /** Voice mode owns the composer only while its input path still works. */
  const voiceBlocksComposer = voiceModeOpen && !voiceTextFallback;
  const voiceHint = voiceBlocksComposer ? translateUi("退出语音对话后可用", "Available after exiting voice chat") : undefined;
  // 进入语音模式即自动拨号一次（2026-09-14 修订）。
  //
  // 这根线原来住在 `VoiceOrbDock`：那个组件只在语音模式打开期间挂载，挂载即
  // `connect()`、卸载即 `disconnect()`。悬浮球与字幕卡删除后宿主没了，按钮只剩
  // `setVoiceModeOpen(true)`，transport 于是永远停在 `idle`，状态行只能落到兜底
  // 文案「语音导师未连接」——麦克风从未被打开，服务端也从未收到建会话请求。
  //
  // ref 放在页面组件而不是子组件里：`VoiceCallControl` 在语音模式之外也渲染，
  // 它一旦重挂载就会二次拨号；而本组件在整通电话期间不卸载。key 记「已为哪个
  // 会话拨过号」，于是退出再进、或通话中换会话都会重新拨一次；同一次通话里
  // 失败（例如拒绝麦克风）不会自动重试，避免"错误↔重连"死循环。
  const voiceAutoDialedForRef = useRef<string | null>(null);
  // 必须等 `useVoiceSession().open(...)` 把快照写成本会话之后再拨：connect() 在
  // `snapshot.sessionId` 为空时会直接返回，而那时链路仍然是 idle。
  const voiceReadyToDial =
    voiceModeOpen && sessionId !== "new" && voiceSnapshotForGating.sessionId === sessionId;
  useEffect(() => {
    if (!voiceModeOpen) {
      voiceAutoDialedForRef.current = null;
      return;
    }
    if (!voiceReadyToDial) return;
    const key = `${workspaceId}:${sessionId}`;
    if (voiceAutoDialedForRef.current === key) return;
    voiceAutoDialedForRef.current = key;
    void voiceSessionController.connect();
  }, [voiceModeOpen, voiceReadyToDial, workspaceId, sessionId]);
  // 「新会话」= 换一个会话，不是"在同一个会话里继续"：通话属于它所在的那个会话，
  // 所以工作区外壳在建会话前先广播这个事件，这里把通话挂断并退出语音模式。
  //
  // 不这么做会有两个后果：上面那次自动拨号会因为 key（工作区:会话）变了而把上一通
  // 电话带进新会话，用户看到的新会话"还在上一通电话里"；而新会话本该是一张白纸。
  useEffect(() => {
    const hangUpForNewConversation = () => {
      // 没开过通话（快照里连会话都没有）时不动控制器：快照是全局单例，空会话上的
      // disconnect() 只会做一轮没有对象的清理。
      if (voiceSessionController.getSnapshot().sessionId) {
        voiceSessionController.disconnect();
      }
      setVoiceModeOpen(false);
    };
    window.addEventListener(
      "learngraph:new-conversation",
      hangUpForNewConversation,
    );
    return () =>
      window.removeEventListener(
        "learngraph:new-conversation",
        hangUpForNewConversation,
      );
  }, [sessionId]);
  // 语音会话的自动命名。
  //
  // 文本路径在 `message.accepted` 那一刻就拿到了首条用户消息的 id，随即调用
  // `/auto-title`；语音路径没有那条事件，只能等这条消息**已经能被看见**再动手。
  // 而它是后端在 `turn.finalized` **之后**才写进 messages 的，所以这里要按节奏补取
  // 几次历史查询（`pending` 集合一直挂着，直到那一条真的出现）。
  //
  // 命名权只属于本会话的首条用户消息——后端 `auto_title_session` 会再校验一次
  // `source_message_id`，所以这里读到的"第一条"必须和它看到的是同一条。
  const voiceTitlePendingRef = useRef<Set<string>>(new Set());
  const voiceTitleRequestedRef = useRef<Set<string>>(new Set());
  const voiceTitleRefetchTimers = useRef<number[]>([]);
  useEffect(
    () => () => {
      voiceTitleRefetchTimers.current.forEach((timer) =>
        window.clearTimeout(timer),
      );
    },
    [],
  );
  const armVoiceTitleRefetch = useCallback(
    (targetSessionId: string) => {
      if (
        !targetSessionId ||
        voiceTitlePendingRef.current.has(targetSessionId) ||
        voiceTitleRequestedRef.current.has(targetSessionId)
      ) {
        return;
      }
      voiceTitlePendingRef.current.add(targetSessionId);
      // 节奏与流式收尾的 retryPersistedReconciliation 一致：取早了会读到还没落库的
      // 历史，而这条消息只会被写一次。
      for (const delay of [400, 1_500, 4_000]) {
        voiceTitleRefetchTimers.current.push(
          window.setTimeout(() => {
            if (!voiceTitlePendingRef.current.has(targetSessionId)) return;
            void queryClient.invalidateQueries({
              queryKey: workspaceQueryKey(
                workspaceId,
                "messages",
                targetSessionId,
              ),
            });
          }, delay),
        );
      }
    },
    [queryClient, workspaceId],
  );
  // Voice turns → the conversation canvas.
  //
  // Interim speech and the tutor's answer are rendered live now: they used to be
  // confined to a floating caption card that no longer exists. Two details make
  // that safe -- text parts carry `kind: "final_answer"` (without it a streaming
  // assistant message is folded into the collapsed thinking chain and never
  // shows), and `removes` retires the per-segment bubbles of a settled turn,
  // since nothing else can take a row back off the canvas.
  useEffect(() => {
    const onVoiceRender = (event: Event) => {
      const item = (event as CustomEvent<VoiceRenderUpdate>).detail;
      if (!item?.id || !item?.role) return;
      if (!shouldCommitVoiceRender(item)) return;
      // 只接受当前会话的语音回合，避免切换会话后残留的回调写进别的会话。
      if (voiceSessionController.getSnapshot().sessionId !== sessionId) return;
      setLocalMessages((current) => applyVoiceCanvasUpdate(current, item, workspaceId, sessionId));
      // The voice path bypasses the ordinary SSE stream, so explicitly notify
      // the conversation scroller after each live user/assistant update. This
      // keeps the current turn in the canvas while the side transcript grows.
      notifyActivityUpdated();
    };
    window.addEventListener("learngraph:voice-render", onVoiceRender);
    return () => {
      window.removeEventListener("learngraph:voice-render", onVoiceRender);
    };
  }, [armVoiceTitleRefetch, notifyActivityUpdated, sessionId, setLocalMessages, voiceModeOpen, workspaceId]);
  const [editingMessageId, setEditingMessageId] = useState<string | null>(null);
  const [editingMessageContent, setEditingMessageContent] = useState("");
  const [dismissedMention, setDismissedMention] = useState("");
  const [mentionIndex, setMentionIndex] = useState(0);
  const [retryTarget, setRetryTarget] = useState<{
    messageId: string;
    sourceSessionId: string;
  } | null>(null);
  const [retryHistoricalConfig, setRetryHistoricalConfig] =
    useState<GenerationConfig | null>(null);
  const [retryProviderId, setRetryProviderId] = useState("");
  const [retryModelId, setRetryModelId] = useState("");
  const [retryResponseMode, setRetryResponseMode] =
    useState<ResponseMode>("agentic");
  const [retryThinkingMode, setRetryThinkingMode] =
    useState<ThinkingMode>("medium");
  const [retryWebSearch, setRetryWebSearch] = useState(false);
  const [retryAllowedDomains, setRetryAllowedDomains] = useState("");
  // Image answers retry by resending the original prompt with a freely
  // chosen image model (the backend has no versioned retry for images).
  const [imageRetryTarget, setImageRetryTarget] = useState<{
    messageId: string;
    prompt: string;
  } | null>(null);
  const [imageRetryChoice, setImageRetryChoice] = useState("");
  const [sandboxAuthRequest, setSandboxAuthRequest] = useState<SandboxAuthRequest | null>(null);
  const [rewindTurnId, setRewindTurnId] = useState<string | null>(null);
  const [resolvedApprovalIds, setResolvedApprovalIds] = useState<Set<string>>(() => new Set());
  useEffect(() => {
    setResolvedApprovalIds(new Set());
    setRewindTurnId(null);
  }, [sessionId]);
  const sessionCheckpointsQuery = useQuery({
    queryKey: workspaceQueryKey(workspaceId, "session-checkpoints", sessionId),
    queryFn: () => listSessionCheckpoints(sessionId),
    enabled: Boolean(sessionId && sessionId !== "new"),
    staleTime: 10_000,
    retry: false,
  });
  const checkpointCountByTurn = useMemo(() => {
    const map = new Map<string, number>();
    const items = Array.isArray(sessionCheckpointsQuery.data?.items)
      ? sessionCheckpointsQuery.data.items
      : [];
    for (const item of items) {
      map.set(item.turn_id, item.file_count);
    }
    return map;
  }, [sessionCheckpointsQuery.data?.items]);
  const pendingEgressApprovalsQuery = useQuery({
    queryKey: workspaceQueryKey(workspaceId, "pending-egress-approvals", sessionId),
    queryFn: () => listEgressApprovals({ status: "pending", limit: 20 }),
    enabled: Boolean(sessionId && sessionId !== "new"),
    staleTime: 10_000,
    retry: false,
  });
  const pendingFetchApprovalsQuery = useQuery({
    queryKey: workspaceQueryKey(workspaceId, "pending-fetch-approvals", sessionId),
    queryFn: () => listFetchAuthorizations({ status: "pending", limit: 20 }),
    enabled: Boolean(sessionId && sessionId !== "new"),
    staleTime: 10_000,
    retry: false,
  });
  const serverQueuedTurnsQuery = useQuery({
    queryKey: workspaceQueryKey(workspaceId, "queued-turns", sessionId),
    queryFn: () => listQueuedTurns(sessionId),
    refetchInterval: (query) => query.state.data?.items?.length ? 3000 : false,
    enabled: Boolean(sessionId && sessionId !== "new"),
    staleTime: 5_000,
    retry: false,
  });
  useEffect(() => {
    if (
      !sessionId ||
      sessionId === "new" ||
      !serverQueuedTurnsQuery.isSuccess ||
      !Array.isArray(serverQueuedTurnsQuery.data?.items)
    ) {
      return;
    }
    const serverItems = serverQueuedTurnsQuery.data.items;
    setPendingSendQueue((current) => {
      const next = mergeServerQueuedTurns(current, serverItems, {
        workspaceId,
        sessionId,
        defaultImageSize: IMAGE_SIZE_OPTIONS[0].value,
      });
      if (
        next.length === current.length &&
        next.every(
          (entry, idx) =>
            entry.id === current[idx]?.id &&
            entry.serverTurnId === current[idx]?.serverTurnId &&
            entry.dispatching === current[idx]?.dispatching &&
            entry.text === current[idx]?.text,
        )
      ) {
        return current;
      }
      return next;
    });
  }, [
    serverQueuedTurnsQuery.data,
    serverQueuedTurnsQuery.isSuccess,
    sessionId,
    setPendingSendQueue,
    workspaceId,
  ]);
  const initialLearningNode = useRef<LearningNodeContext | undefined>(
    readLearningNodeContext(sessionId),
  );
  const [learningNode, setLearningNode] = useState<
    LearningNodeContext | undefined
  >(initialLearningNode.current);
  const learningNodeRef = useRef<LearningNodeContext | undefined>(
    initialLearningNode.current,
  );
  const abortRef = useRef<AbortController | null>(null);
  const activeMessageId = useRef<string | null>(null);
  const activeStreamSessionId = useRef<string | null>(null);
  /** Always the session currently on screen — background streams must not mutate UI. */
  const viewingSessionIdRef = useRef(sessionId);
  viewingSessionIdRef.current = sessionId;
  useEffect(() => {
    viewingSessionIdRef.current = sessionId;
    return () => {
      if (viewingSessionIdRef.current === sessionId) viewingSessionIdRef.current = "";
    };
  }, [sessionId]);
  const sessionStream = useSyncExternalStore(
    subscribeSessionStreams,
    () => getSessionStream(sessionId),
    () => undefined,
  );
  useEffect(() => {
    if (sessionStream) {
      abortRef.current = sessionStream.controller;
      activeStreamSessionId.current = sessionId;
      activeMessageId.current = sessionStream.messageId;
      setStatus("streaming");
    } else if (activeStreamSessionId.current === sessionId) {
      abortRef.current = null;
      activeStreamSessionId.current = null;
      activeMessageId.current = null;
      setStatus(current => current === "streaming" || current === "submitted" ? "ready" : current);
    }
  }, [sessionId, sessionStream]);
  const latestOperationId = useRef(0);
  const optimisticSessionId = useRef<string | null>(null);
  const retryExpectedVersionRef = useRef(0);
  const composerTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const [scrollButtonHost, setScrollButtonHost] = useState<HTMLDivElement | null>(null);
  /** 待发送附件条（PromptInputAttachments）的 DOM 宿主：附件条由 portal 挂到这里，
      使其位于工作台功能条（资料/目标/联网）上方；附件状态仍归 PromptInput 所有。 */
  const [attachmentRowHost, setAttachmentRowHost] =
    useState<HTMLDivElement | null>(null);
  const attachmentRowDrag = useHorizontalDragScroll<HTMLDivElement>();
  // 同一个节点要同时被拖拽滚动 hook（读 ref.current）和 portal 宿主（state）持有。
  const setAttachmentRowNode = useCallback(
    (node: HTMLDivElement | null) => {
      attachmentRowDrag.ref.current = node;
      setAttachmentRowHost(node);
    },
    [attachmentRowDrag.ref],
  );
  const [composerExpanded, setComposerExpanded] = useState(false);
  // Keep automatic multi-line sizing separate from the user's enlarged editor.
  const [composerEnlarged, setComposerEnlarged] = useState(false);
  useEffect(() => {
    setComposerEnlarged(false);
  }, [conversationResetKey]);
  const openFileDialogRef = useRef<() => void>(() => undefined);
  // Navigation intents survive effect replay; a later navigation may still
  // legitimately send the same text, so identity must not depend on content.
  const handledRouteIntents = useRef(new Set<string>());
  // A second navigation has a new location key even while the first send is
  // still awaiting sandbox preflight. Keep one auto-send in flight per scope.
  const pendingRouteAutoSends = useRef(new Set<string>());
  const draftSessionCreationRef = useRef<{
    scope: string;
    promise: Promise<Session>;
  } | null>(null);
  const preserveDraftForSessionRef = useRef<string | null>(null);
  /** Scope (workspace:session) whose capture draft was already restored once. */
  const goalDraftRestoredScopeRef = useRef<string>("");
  /** True after the user manually exited goal mode; disables wizard snapshot restore. */
  const goalModeExitedManuallyRef = useRef(false);
  const speechRecognitionRef = useRef<BrowserSpeechRecognition | null>(null);
  // 长按语音条（push-to-talk）：空输入框长按启动 ASR，松开发送 / 上滑取消
  const [voiceBarActive, setVoiceBarActive] = useState(false);
  const [voiceLevel, setVoiceLevel] = useState(0);
  const [holdFinalizing, setHoldFinalizing] = useState(false);
  const dictationSendRequestedRef = useRef(false);
  const [holdCanceling, setHoldCanceling] = useState(false);
  const holdRef = useRef<{
    active: boolean;
    canceled: boolean;
    starting: Promise<DictationOrchestratorHandle> | null;
    finishSpeech: (() => void) | null;
    timer: number | null;
    startY: number;
    handle: DictationOrchestratorHandle | null;
    speech: BrowserSpeechRecognition | null;
    final: string;
    interim: string;
  }>({ active: false, canceled: false, starting: null, finishSpeech: null, timer: null, startY: 0, handle: null, speech: null, final: "", interim: "" });
  const dictationStopRequestedRef = useRef(false);
  const dictationCleanupSessionRef = useRef<DictationCleanupSession | null>(
    null,
  );
  // 听写结束后的收尾阶段:云端 ASR 剩余段转写中,或 LLM 润色中。
  // 两个阶段都在输入框上方显示可点击跳过的标签。
  const [dictationFinalizing, setDictationFinalizing] = useState<
    null | "transcribing" | "polishing"
  >(null);
  const providerDictationRef = useRef<DictationOrchestratorHandle | null>(null);
  const registerFileDialog = useCallback((openFileDialog: () => void) => {
    openFileDialogRef.current = openFileDialog;
  }, []);

  const composerCollapsedMetricsRef = useRef<ComposerCollapsedMetrics | null>(null);

  const syncComposerHeight = useCallback(() => {
    const el = composerTextareaRef.current;
    if (!el) return;
    const composerRoot = el.closest(".chat-composer");
    const currentlyExpanded = composerRoot
      ? composerRoot.classList.contains("is-expanded")
      : false;
    const result = syncComposerTextareaHeight(
      el,
      currentlyExpanded,
      composerCollapsedMetricsRef.current,
    );
    composerCollapsedMetricsRef.current = result.collapsedMetrics;
    setComposerExpanded(result.expanded);
  }, []);

  // Grow the composer with soft wraps (not only hard newlines), ChatGPT-style.
  // Cap height; once capped, allow overflow so the caret stays reachable.
  // Width is fixed: the pill spans the shared content column
  // (--chat-content-width), so the textarea simply fills the flex space.
  useLayoutEffect(() => {
    const el = composerTextareaRef.current;
    if (!el) return;

    el.style.width = "100%";

    if (composerEnlarged && visibleComposerText) {
      el.style.height = "100%";
      el.style.overflowY = "auto";
      return;
    }
    if (!visibleComposerText) setComposerEnlarged(false);

    syncComposerHeight();
  }, [
    visibleComposerText,
    queueEditing,
    composerInstanceKey,
    composerEnlarged,
    composerExpanded,
    syncComposerHeight,
  ]);

  // Keep resize observation stable across keystrokes and only re-measure when
  // width changes (self-induced height changes must not retrigger a reflow).
  useEffect(() => {
    const el = composerTextareaRef.current;
    if (!el || composerEnlarged) return;
    let frame = 0;
    const scheduleSync = () => {
      if (frame) return;
      frame = window.requestAnimationFrame(() => {
        frame = 0;
        syncComposerHeight();
      });
    };
    window.addEventListener("resize", scheduleSync);
    // Re-sync when the pill chrome width changes (model chip, mode switches…).
    const group = el.closest("[data-slot='input-group']");
    let lastGroupWidth = group ? group.getBoundingClientRect().width : -1;
    let lastTextareaWidth = el.getBoundingClientRect().width;
    let observer: ResizeObserver | undefined;
    if (typeof ResizeObserver !== "undefined") {
      observer = new ResizeObserver((entries) => {
        let widthChanged = false;
        for (const entry of entries) {
          if (entry.target === group) {
            const nextWidth = entry.contentRect.width;
            if (Math.abs(nextWidth - lastGroupWidth) > 0.5) {
              lastGroupWidth = nextWidth;
              widthChanged = true;
            }
          } else if (entry.target === el) {
            const nextWidth = entry.contentRect.width;
            if (Math.abs(nextWidth - lastTextareaWidth) > 0.5) {
              lastTextareaWidth = nextWidth;
              widthChanged = true;
            }
          }
        }
        if (widthChanged) scheduleSync();
      });
      if (group) observer.observe(group);
      observer.observe(el);
    }
    return () => {
      window.removeEventListener("resize", scheduleSync);
      observer?.disconnect();
      if (frame) window.cancelAnimationFrame(frame);
    };
  }, [composerInstanceKey, composerEnlarged, syncComposerHeight]);

  useEffect(() => {
    if (!selectionMenu) return;
    const dismiss = () => setSelectionMenu(null);
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") dismiss();
    };
    window.addEventListener("resize", dismiss);
    window.addEventListener("scroll", dismiss, true);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("resize", dismiss);
      window.removeEventListener("scroll", dismiss, true);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [selectionMenu]);

  useEffect(() => {
    if (!goalMode) return;
    setGraphAction("none");
    setSearchRoute("disabled");
    setGenerationMode("text");
  }, [goalMode, setGenerationMode]);

  // Remember goal mode per session while it is active: sidebar session
  // switches navigate without the ?mode=goal query, so this flag is the only
  // record that the session was in goal mode.
  useEffect(() => {
    if (persistedGoalMode && sessionId !== "new") setSessionGoalMode(workspaceId, sessionId, true);
  }, [persistedGoalMode, sessionId, workspaceId]);

  // Returning to a session that was in goal mode re-applies the mode, unless
  // the user explicitly exited it (leaveGoalMode clears the stored flag).
  useEffect(() => {
    if (sessionId === "new" || goalMode || !hasSessionGoalMode(workspaceId, sessionId)) return;
    const params = new URLSearchParams(location.search);
    params.set("mode", "goal");
    navigate(`${location.pathname}?${params.toString()}`, { replace: true });
  }, [
    goalMode,
    location.pathname,
    location.search,
    navigate,
    sessionId,
    workspaceId,
  ]);

  // The capture-draft restore latch resets per session, so a fresh session can
  // re-restore its draft while same-session deletions stay deleted.
  useEffect(() => {
    goalDraftRestoredScopeRef.current = "";
  }, [conversationResetKey]);

  const [historyHasMoreBefore, setHistoryHasMoreBefore] = useState(false);
  const [historyTotalCount, setHistoryTotalCount] = useState(0);
  const [loadingOlderMessages, setLoadingOlderMessages] = useState(false);
  const loadingOlderRef = useRef(false);
  // F1-4: long sessions keep every message DOM shell mounted even though
  // LazyMessageMount defers their content. Above the threshold, render only
  // the most recent tail and reveal older history in steps on demand.
  const [revealedHistoryCount, setRevealedHistoryCount] = useState(0);
  const HISTORY_COLLAPSE_THRESHOLD = 120;
  const HISTORY_REVEAL_STEP = 100;

  const longGoal = useChatGoal(workspaceId, sessionId);
  const longGoalActive = chatGoalIsActive(longGoal.data);
  const sendingLongGoal = useRef(false);
  const goalCheckpoint = longGoal.data?.last_message_id;
  useEffect(() => {
    if (!goalCheckpoint) return;
    void queryClient.invalidateQueries({ queryKey: workspaceQueryKey(workspaceId, "messages", sessionId) });
  }, [goalCheckpoint, queryClient, sessionId, workspaceId]);
  const conditionalTimeline = useRef(new ConditionalSessionTimeline())
  const history = useQuery({
    queryKey: workspaceQueryKey(workspaceId, "messages", sessionId),
    queryFn: async ({ signal }) => {
      const previous = queryClient.getQueryData<Message[]>(workspaceQueryKey(workspaceId, "messages", sessionId)) ?? [];
      try {
        return await readVisibleSessionTimeline(conditionalTimeline.current, sessionId, INITIAL_MESSAGE_PAGE, {
          signal, previous, isStreaming: () => isSessionStreaming(sessionId),
          current: () => queryClient.getQueryData<Message[]>(workspaceQueryKey(workspaceId, "messages", sessionId)),
          onPage: page => { setHistoryTotalCount(page.total_count); setHistoryHasMoreBefore(page.has_more_before); },
        });
      } catch (error) {
        if (error instanceof ApiError && (error.status === 403 || error.status === 404)) {
          queryClient.setQueryData<Message[]>(workspaceQueryKey(workspaceId, "messages", sessionId), []);
          setLocalMessages(current => current.filter(item => item.session_id !== sessionId));
          setHistoryHasMoreBefore(false);
          setHistoryTotalCount(0);
        }
        throw error;
      }
    },
    enabled: sessionId !== "new",
    // Incomplete streams need a fresh read after refresh so we can resume.
    // A hydrated browser cache can paint the conversation immediately. The
    // normal stale check still refreshes it in the background when needed.
    refetchOnMount: true,
    // No session-wide push channel exists. Check only the visible idle window;
    // discovered remote streams use the existing cursor-based event replay.
    refetchInterval: () =>
      adaptivePollInterval(
        longGoalActive && !isSessionStreaming(sessionId)
          ? 2_000
          : timelinePollInterval(sessionId, isSessionStreaming(sessionId), status),
      ),
    refetchIntervalInBackground: false,
    // Evict inactive session histories quickly; active eviction below is the
    // primary bound, this is the safety net for unobserved caches.
    gcTime: 15_000,
  });
  const sessions = useSessionNeighborhood(workspaceId, sessionId);

  // Reset older-page cursor state when the active session changes.
  useEffect(() => {
    setHistoryHasMoreBefore(false);
    setHistoryTotalCount(0);
    setLoadingOlderMessages(false);
    loadingOlderRef.current = false;
  }, [sessionId]);

  const loadOlderMessages = useCallback(async () => {
    if (
      !sessionId ||
      sessionId === "new" ||
      !historyHasMoreBefore ||
      loadingOlderRef.current
    ) {
      return;
    }
    const oldestId = history.data?.[0]?.id;
    if (!oldestId) return;
    loadingOlderRef.current = true;
    setLoadingOlderMessages(true);
    try {
      const page = await listSessionMessagesPage(sessionId, {
        limit: OLDER_MESSAGE_PAGE,
        beforeId: oldestId,
        compact: false,
      });
      setHistoryHasMoreBefore(page.has_more_before);
      setHistoryTotalCount(page.total_count);
      if (page.items.length) {
        // Preserve scroll position when prepending older turns.
        const snapshot = captureScrollSnapshot();
        queryClient.setQueryData<Message[]>(
          workspaceQueryKey(workspaceId, "messages", sessionId),
          (current) => {
            const existing = current ?? [];
            const seen = new Set(existing.map((item) => item.id));
            const older = page.items.filter((item) => !seen.has(item.id));
            return older.length ? [...older, ...existing] : existing;
          },
        );
        requestAnimationFrame(() =>
          restoreScrollSnapshot(snapshot),
        );
      }
    } catch (error) {
      toast.error(
        error instanceof Error ? error.message : translateUi("加载更早消息失败", "Failed to load earlier messages"),
      );
      return false;
    } finally {
      loadingOlderRef.current = false;
      setLoadingOlderMessages(false);
    }
  }, [
    captureScrollSnapshot,
    history.data,
    historyHasMoreBefore,
    queryClient,
    restoreScrollSnapshot,
    sessionId,
    workspaceId,
   uiLocale()]);

  // Near the top of the conversation scroller, pull older turns automatically.
  useEffect(() => {
    if (!historyHasMoreBefore) return;
    const scroller = document.querySelector<HTMLElement>(
      ".chat-canvas-page [role='log'] > div",
    );
    if (!scroller) return;
    const onScroll = () => {
      if (scroller.scrollTop < 120) void loadOlderMessages();
    };
    scroller.addEventListener("scroll", onScroll, { passive: true });
    return () => scroller.removeEventListener("scroll", onScroll);
  }, [historyHasMoreBefore, loadOlderMessages, sessionId]);

  // Track recently viewed sessions so we keep a tiny warm cache window without
  // retaining every visited agent thread's full message history.
  const recentMessageSessionIdsRef = useRef<string[]>([]);
  useEffect(() => {
    if (!sessionId || sessionId === "new") return;
    const previous = recentMessageSessionIdsRef.current.filter(
      (id) => id !== sessionId,
    );
    recentMessageSessionIdsRef.current = [sessionId, ...previous].slice(
      0,
      MESSAGE_CACHE_KEEP_RECENT + 1,
    );
    const keep = new Set([
      ...recentMessageSessionIdsRef.current,
      ...listStreamingSessionIds(),
    ]);
    // Drop full histories for sessions the user left and that are not still
    // generating in the background — the dominant multi-session RAM cost.
    queryClient.removeQueries({
      predicate: (query) => {
        const key = query.queryKey;
        if (!Array.isArray(key) || key.length < 4) return false;
        const [namespace, cachedWorkspaceId, resource, cachedSessionId] = key;
        if (namespace !== "workspace" || cachedWorkspaceId !== workspaceId) {
          return false;
        }
        if (
          resource !== "messages" &&
          resource !== "message-versions" &&
          resource !== "message-snapshot"
        ) {
          return false;
        }
        return (
          typeof cachedSessionId === "string" &&
          cachedSessionId !== "new" &&
          !keep.has(cachedSessionId)
        );
      },
    });
    // Keep only optimistic/streaming rows for active + background streams.
    const promotingVisibleDraft = promotingDraftSessionIdRef.current === sessionId;
    setLocalMessages((current) => {
      const next = current.filter((message) => {
        const owner = message.session_id;
        if (!owner || owner === sessionId) return true;
        if (owner === "new" && promotingVisibleDraft) return true;
        return isSessionStreaming(owner);
      });
      return next.length === current.length ? current : next;
    });
  }, [queryClient, sessionId, setLocalMessages, workspaceId]);

  const settings = useQuery({ queryKey: workspaceQueryKey(workspaceId, "settings"), queryFn: listSettings });
  const workspaceDefaultResponseMode = useMemo(
    () => readChatDefaultResponseMode(settings.data),
    [settings.data],
  );
  const thinkingChainDefaultOpen = useMemo(
    () => readChatThinkingChainDefault(settings.data),
    [settings.data],
  );
  // Gate persist on a *state* marker, not a ref. When sessionId flips, this
  // render still holds the previous session's responseMode; a ref flipped at
  // the end of the restore effect would let the same-cycle persist effect write
  // that stale mode into the new session's localStorage (e.g. 极速 onto a draft
  // that should inherit the workspace default 智能体).
  const [composerPrefsReadySessionId, setComposerPrefsReadySessionId] =
    useState<string | null>(null);
  // One-shot downgrade notices per (session, provider/model): a provider or
  // model saved by the session is no longer available in the current catalog.
  const providerDowngradeNotifiedRef = useRef<string>("");
  const modelDowngradeNotifiedRef = useRef<string>("");

  useNativeComposerContract({
    workspaceId, sessionId: sessionId || "new",
    ready: composerPrefsReadySessionId === (sessionId || "new"),
    prefs: { responseMode, thinkingMode, searchRoute, generationMode,
      providerId: selectedProviderId || undefined, modelId: selectedModelId || undefined,
      imageProviderId: selectedImageProviderId || undefined, imageModelId: selectedImageModelId || undefined },
  }, (prefs) => {
    setResponseMode(prefs.responseMode); setThinkingMode(prefs.thinkingMode);
    setSearchRoute(prefs.searchRoute); setGenerationMode(prefs.generationMode);
    setSelectedProviderId(prefs.providerId ?? ""); setSelectedModelId(prefs.modelId ?? "");
    setSelectedImageProviderId(prefs.imageProviderId ?? ""); setSelectedImageModelId(prefs.imageModelId ?? "");
  });

  // Restore per-session composer prefs whenever the active session changes.
  useEffect(() => {
    // Session-list/title refreshes are not a session switch. Reapplying a
    // snapshot here can overwrite a choice the user just made for the next turn.
    if (composerPrefsReadySessionId === (sessionId || "new")) return;
    // Workspace default only matters when this session has no local prefs yet.
    // Saved choices do not depend on settings; drafts wait so we do not
    // seed/persist the product fallback before the admin default arrives.
    const hasStoredPrefs =
      Boolean(sessionId) &&
      sessionId !== "new" &&
      hasSessionComposerPrefs(sessionId);
    if (!hasStoredPrefs && settings.isPending) return;
    if (!sessionId || sessionId === "new") {
      const defaults = defaultComposerPrefsForResponseMode(
        workspaceDefaultResponseMode,
      );
      setResponseMode(defaults.responseMode);
      setThinkingMode(defaults.thinkingMode);
      setSearchRoute(defaults.searchRoute);
      setRequireStreamSvg(false);
      // Batched with the mode updates above; persist sees them on the next render.
      setComposerPrefsReadySessionId(sessionId || "new");
      return;
    }
    // Do not persist defaults before the first durable snapshot has arrived;
    // that would make a first visit look like an explicit local selection.
    if (sessions.isPending) return;
    const stored = hasStoredPrefs
      ? getSessionComposerPrefs(sessionId)
      : defaultComposerPrefsForResponseMode(workspaceDefaultResponseMode);
    const session = sessions.data?.find((item) => item.id === sessionId);
    const capsule = session?.context_capsule;
    const sessionTitle = (session?.title || "").trim();
    const isImSession =
      Boolean(
        capsule &&
          (capsule.im_channel === "wechat" || capsule.im_channel === "feishu"),
      ) ||
      sessionTitle.startsWith("微信 · 学习助手") ||
      sessionTitle.startsWith("飞书 · 学习助手");
    const fromSnapshot = prefsFromModelSnapshot(
      session?.model_snapshot as Record<string, unknown> | undefined,
    );
    // Local storage wins; snapshot only fills gaps on first visit.
    const merged = {
      ...stored,
      ...(!stored.providerId && fromSnapshot.providerId
        ? { providerId: fromSnapshot.providerId }
        : {}),
      ...(!stored.modelId && fromSnapshot.modelId
        ? { modelId: fromSnapshot.modelId }
        : {}),
      // A saved choice remains explicit even when it equals the defaults.
      // Snapshots initialize a first visit only; local preferences win thereafter.
      ...(!hasStoredPrefs ? fromSnapshot : {}),
      ...(!hasStoredPrefs &&
      isImSession &&
      (fromSnapshot.searchRoute ?? stored.searchRoute) === "disabled"
        ? { searchRoute: "auto" as SearchRoute }
        : {}),
    };
    setResponseMode(merged.responseMode);
    setThinkingMode(merged.thinkingMode);
    setSearchRoute(merged.searchRoute);
    setGenerationMode(merged.generationMode);
    setRequireStreamSvg(merged.requireStreamSvg === true);
    setSelectedProviderId(merged.providerId ?? "");
    setSelectedModelId(merged.modelId ?? "");
    setSelectedImageProviderId(merged.imageProviderId ?? "");
    setSelectedImageModelId(merged.imageModelId ?? "");
    setComposerPrefsReadySessionId(sessionId);
  }, [
    composerPrefsReadySessionId,
    sessionId,
    sessions.data,
    sessions.isPending,
    settings.isPending,
    workspaceDefaultResponseMode,
   setGenerationMode]);

  // Clear the in-flight resume latch when switching sessions so a new session
  // can auto-resume independently. Do NOT abort background streams — concurrent
  // sessions keep generating until the user stops that session explicitly.
  useEffect(() => {
    resumeInFlightRef.current = null;
    if (sessionId && sessionId !== "new") {
      markSessionViewed(sessionId);
    }
  }, [sessionId]);

  // Persist composer mode changes against the active session id.
  useEffect(() => {
    if (!sessionId || sessionId === "new") return;
    // Wait until the restore effect's mode updates have committed for this id.
    if (composerPrefsReadySessionId !== sessionId) return;
    setSessionComposerPrefs(sessionId, {
      responseMode,
      thinkingMode,
      searchRoute,
      generationMode,
      requireStreamSvg,
    });
  }, [
    composerPrefsReadySessionId,
    generationMode,
    requireStreamSvg,
    responseMode,
    searchRoute,
    sessionId,
    thinkingMode,
  ]);
  const providers = useQuery({
    queryKey: workspaceQueryKey(workspaceId, "providers"),
    queryFn: listProviders,
  });
  const graphs = useQuery({ queryKey: workspaceQueryKey(workspaceId, "graphs"), queryFn: listGraphs });
  const modelProviders = useMemo(
    () =>
      (providers.data ?? []).filter(
        (provider) =>
          provider.enabled &&
          provider.remote_capability &&
          isModelProvider(provider),
      ),
    [providers.data],
  );
  const activeModelProvider = useMemo(
    () =>
      modelProviders.find((provider) => provider.id === selectedProviderId) ??
      modelProviders[0],
    [modelProviders, selectedProviderId],
  );
  const imageProviders = useMemo(
    () =>
      (providers.data ?? []).filter(
        (provider) =>
          provider.enabled &&
          provider.remote_capability &&
          (provider.provider_type === "openai_images" ||
            providerCapabilityString(provider, "provider_role") ===
              "image_generation") &&
          Boolean(
            providerCapabilityString(
              provider,
              "default_image_generation_model_id",
            ),
          ),
      ),
    [providers.data],
  );
  const activeImageProvider = useMemo(
    () =>
      imageProviders.find(
        (provider) => provider.id === selectedImageProviderId,
      ) ?? imageProviders[0],
    [imageProviders, selectedImageProviderId],
  );
  const transcriptionProviders = useMemo(
    () =>
      (providers.data ?? []).filter((provider) => {
        if (!provider.enabled || !provider.remote_capability) return false;
        const role = providerCapabilityString(provider, "provider_role");
        if (
          role === "transcription" ||
          provider.provider_type === "openai_compatible_transcription"
        ) {
          return true;
        }
        // DashScope 系 Provider（qwen 等）共用同一把 key，后端已支持作为
        // 转写通道兜底（stored / realtime / 异步录音识别）。
        return (
          (provider.provider_type === "qwen" ||
            provider.provider_type === "qwen_image_search" ||
            provider.provider_type === "openai_compatible_chat") &&
          isDashscopeProvider(provider)
        );
      }),
    [providers.data],
  );
  const asrAvailable = transcriptionProviders.some((provider) => {
    const storedModel = providerAsrModelId(provider, "stored");
    const realtimeModel = providerAsrModelId(provider, "realtime");
    return Boolean(storedModel || realtimeModel);
  });
  const storedAudioTranscriptionProvider = transcriptionProviders.find(
    (provider) => {
      const modelId = providerAsrModelId(provider, "stored");
      return Boolean(modelId && !isRealtimeTranscriptionModel(modelId));
    },
  );
  const storedAudioAsrAvailable = Boolean(storedAudioTranscriptionProvider);
  // realtime 系列 ASR 模型只提供 WebSocket 接口,听写须走实时长连接;
  // 非 realtime 模型走 HTTP 分段上传。
  const realtimeAudioTranscriptionProvider = transcriptionProviders.find(
    (provider) => {
      const configuredRealtime = providerAsrModelId(provider, "realtime");
      if (isRealtimeTranscriptionModel(configuredRealtime)) return true;
      // 兼容旧配置：旧 key 中的 realtime 型号仅用于实时听写。
      return isRealtimeTranscriptionModel(providerAsrModelId(provider, "stored"));
    },
  );
  const realtimeAudioTranscriptionModel = realtimeAudioTranscriptionProvider
    ? providerAsrModelId(realtimeAudioTranscriptionProvider, "realtime") ||
      providerAsrModelId(realtimeAudioTranscriptionProvider, "stored")
    : "";
  const asrRealtimeConfigured = Boolean(
    realtimeAudioTranscriptionProvider && realtimeAudioTranscriptionModel,
  );
  const imageProviderModelQueries = useQueries({
    queries: imageProviders.map((provider) => ({
      queryKey: workspaceQueryKey(workspaceId, "provider-models", provider.id),
      queryFn: () => discoverProviderModels(provider.id, { cachedOnly: true }),
      retry: false,
    })),
  });
  const activeImageProviderIndex = imageProviders.findIndex(
    (provider) => provider.id === activeImageProvider?.id,
  );
  const discoveredImageModels =
    activeImageProviderIndex >= 0
      ? imageProviderModelQueries[activeImageProviderIndex]
      : undefined;
  const imageModelOptions = useMemo(
    () =>
      providerModelOptions(
        activeImageProvider,
        discoveredImageModels?.data?.models,
        "default_image_generation_model_id",
      ),
    [activeImageProvider, discoveredImageModels?.data?.models],
  );
  const availableImageModelChoices = useMemo(
    () =>
      imageProviders.flatMap((provider, index) =>
        providerModelOptions(
          provider,
          imageProviderModelQueries[index]?.data?.models,
          "default_image_generation_model_id",
        ).map((model) => ({ provider, model })),
      ),
    [imageProviderModelQueries, imageProviders],
  );
  const imageModelGroups = useMemo(
    () =>
      buildModelSelectorGroups(imageProviders, imageProviderModelQueries, {
        defaultModelCapability: "default_image_generation_model_id",
      }),
    [imageProviderModelQueries, imageProviders],
  );
  const selectedImageModel =
    imageModelOptions.find((model) => model.id === selectedImageModelId) ??
    imageModelOptions[0];
  const imageEditEnabled = isImageEditModel(selectedImageModel);
  const imageSizeOption =
    IMAGE_SIZE_OPTIONS.find((option) => option.value === imageSize) ??
    IMAGE_SIZE_OPTIONS[0];
  useEffect(() => {
    if (generationMode !== "image") return;
    setPendingFiles((current) => {
      const retained = imageEditEnabled
        ? current
            .filter((file) =>
              IMAGE_EDIT_MIME_TYPES.has(file.mime_type.toLowerCase()),
            )
            .slice(0, 4)
        : [];
      if (retained.length !== current.length) {
        toast.message(
          imageEditEnabled
            ? translateUi("已移除绘图模式不支持的附件。", "Attachments unsupported in image mode were removed.")
            : translateUi("已移除参考图：当前绘图模型不支持参考图。", "Reference images were removed because this model does not support them."),
        );
      }
      return retained;
    });
  }, [generationMode, imageEditEnabled, setPendingFiles]);
  const composerFileAccept = useMemo(() => {
    if (generationMode === "image")
      return imageEditEnabled ? "image/png,image/jpeg,image/webp" : "";
    return undefined;
  }, [generationMode, imageEditEnabled]);
  const defaultImageModelId = providerCapabilityString(
    activeImageProvider,
    "default_image_generation_model_id",
  );
  const providerModelQueries = useQueries({
    queries: modelProviders.map((provider) => ({
      queryKey: workspaceQueryKey(workspaceId, "provider-models", provider.id),
      queryFn: () => discoverProviderModels(provider.id, { cachedOnly: true }),
      retry: false,
    })),
  });
  const activeModelProviderIndex = modelProviders.findIndex(
    (provider) => provider.id === activeModelProvider?.id,
  );
  const discoveredModels =
    activeModelProviderIndex >= 0
      ? providerModelQueries[activeModelProviderIndex]
      : undefined;
  const modelOptions = useMemo(
    () =>
      providerModelOptions(
        activeModelProvider,
        discoveredModels?.data?.models,
      ).filter((model) => isTextChatModel(model)),
    [activeModelProvider, discoveredModels?.data?.models],
  );
  const textModelGroups = useMemo(
    () =>
      buildModelSelectorGroups(modelProviders, providerModelQueries, {
        filterModel: isTextChatModel,
      }),
    [modelProviders, providerModelQueries],
  );
  const composerTextModelGroups = [...textModelGroups, ...(!goalMode ? acpSession.modelGroups : [])];
  const selectedModel = modelOptions.find(
    (model) => model.id === selectedModelId,
  );
  const nativeAudioAvailable = useCallback(
    (name: string, mime?: string | null) => canPrepareChatAudio(activeModelProvider, selectedModel, name, mime),
    [activeModelProvider, selectedModel],
  );
  const retryProvider = modelProviders.find(
    (provider) => provider.id === retryProviderId,
  );
  const retryDiscoveredModels = useQuery({
    queryKey: workspaceQueryKey(workspaceId, "provider-models", retryProviderId),
    queryFn: () => discoverProviderModels(retryProviderId, { cachedOnly: true }),
    enabled: Boolean(retryTarget && retryProviderId),
    retry: false,
  });
  const retryModelOptions = useMemo(
    () =>
      providerModelOptions(retryProvider, retryDiscoveredModels.data?.models).filter(isTextChatModel),
    [retryDiscoveredModels.data?.models, retryProvider],
  );
  const retrySelectedModel = retryModelOptions.find(
    (model) => model.id === retryModelId,
  );
  const retrySupportsAgentMode = modelSupportsAgent(retryProvider, retrySelectedModel);
  const activeProviderSupportsStructuredAgent = modelSupportsAgent(activeModelProvider, selectedModel);
  const activeProviderIsDeepSeek = Boolean(
    activeModelProvider && isDeepSeekProvider(activeModelProvider),
  );
  const hasAuthorizedAgentSearchProvider = Boolean(
    providers.data?.some(
      (provider) =>
        provider.enabled &&
        provider.remote_capability &&
        ([
            "anysearch",
            "searxng",
            "tavily",
            "exa",
            "brave_search",
            "firecrawl_search",
            "tinyfish_search",
            "ollama_cloud_search",
            "webrouter",
            "searchapi",
            "context_dev",
          ].includes(provider.provider_type) ||
          (provider.provider_type === "qwen" &&
            Array.isArray(provider.capabilities.companion_capabilities) &&
            provider.capabilities.companion_capabilities.includes("web_search"))),
    ),
  );
  const hasQwenCompanionSearchProvider = Boolean(
    providers.data?.some(
      (provider) =>
        provider.provider_type === "qwen" &&
        provider.enabled &&
        provider.remote_capability &&
        Array.isArray(provider.capabilities.companion_capabilities) &&
        provider.capabilities.companion_capabilities.includes("web_search"),
    ),
  );
  const thinkingModes = useMemo(
    () =>
      capabilityThinkingModes(
        selectedModel?.capabilities?.reasoning_efforts ??
          activeModelProvider?.capabilities.reasoning_efforts ??
          (activeProviderIsDeepSeek
            ? ["low", "high", "max"]
            : undefined),
      ),
    [
      activeProviderIsDeepSeek,
      activeModelProvider?.capabilities.reasoning_efforts,
      selectedModel?.capabilities?.reasoning_efforts,
    ],
  );
  const retryThinkingModes = useMemo(
    () =>
      capabilityThinkingModes(
        retrySelectedModel?.capabilities?.reasoning_efforts ??
          retryProvider?.capabilities.reasoning_efforts ??
          (retryProvider && isDeepSeekProvider(retryProvider)
            ? ["low", "high", "max"]
            : undefined),
      ),
    [
      retryProvider,
      retrySelectedModel?.capabilities?.reasoning_efforts,
    ],
  );
  useEffect(() => {
    // Wait for the provider catalog before downgrading: while `providers` is
    // still pending the restored per-session provider would look "missing" and
    // get clobbered to the first provider (and persisted as an empty value).
    if (providers.isPending || acpSession.bindingPending || acpSession.isActive) return;
    const current = selectedProviderId;
    const next = modelProviders[0]?.id ?? "";
    if (!modelProviders.some((provider) => provider.id === current)) {
      if (current && current !== next) {
        const notifyKey = `${sessionId}:${current}`;
        if (providerDowngradeNotifiedRef.current !== notifyKey) {
          providerDowngradeNotifiedRef.current = notifyKey;
          toast.message(
            next
              ? translateUi("上次使用的服务商已不可用，已切换到 {v0}", "The previous provider is unavailable. Switched to {v0}", { v0: String(next) })
              : translateUi("当前没有可用的模型服务商，请在设置中配置", "No model providers are available. Configure one in settings"),
          );
        }
      }
      if (current !== next) setSelectedProviderId(next);
    }
  }, [acpSession.bindingPending, acpSession.isActive, modelProviders, providers.isPending, selectedProviderId, sessionId]);
  useEffect(() => {
    if (providers.isPending) return;
    setSelectedImageProviderId((current) =>
      imageProviders.some((provider) => provider.id === current)
        ? current
        : (imageProviders[0]?.id ?? ""),
    );
  }, [imageProviders, providers.isPending]);
  useEffect(() => {
    if (providers.isPending || discoveredImageModels?.isPending) return;
    setSelectedImageModelId((current) =>
      imageModelOptions.some((model) => model.id === current)
        ? current
        : (imageModelOptions.find((model) => model.id === defaultImageModelId)
            ?.id ??
          imageModelOptions[0]?.id ??
          ""),
    );
  }, [
    defaultImageModelId,
    discoveredImageModels?.isPending,
    imageModelOptions,
    providers.isPending,
  ]);
  useEffect(() => {
    // Wait for the active provider's model discovery before downgrading: while
    // it is still pending the restored per-session model would look "missing"
    // and get reset to the first model (then persisted as an empty value).
    if (providers.isPending || discoveredModels?.isPending) return;
    const current = selectedModelId;
    const next = modelOptions[0]?.id ?? "";
    if (!modelOptions.some((model) => model.id === current)) {
      if (current && current !== next) {
        const notifyKey = `${sessionId}:${current}`;
        if (modelDowngradeNotifiedRef.current !== notifyKey) {
          modelDowngradeNotifiedRef.current = notifyKey;
          toast.message(
            next
              ? translateUi("上次使用的模型 {v0} 已不可用，已切换到 {v1}", "The previous model {v0} is unavailable. Switched to {v1}", { v0: String(current), v1: String(next) })
              : translateUi("当前服务商没有可用模型，请在设置中检查模型配置", "This provider has no available models. Check its configuration in settings"),
          );
        }
      }
      if (current !== next) setSelectedModelId(next);
    }
  }, [
    discoveredModels?.isPending,
    modelOptions,
    providers.isPending,
    selectedModelId,
    sessionId,
  ]);
  // Persist per-session provider/model selection only after the provider and
  // model lists have finished loading. While they are still pending the
  // selection may be a restored placeholder (or empty); writing it back would
  // wipe the user's saved choice and force a fallback to defaults after refresh.
  useEffect(() => {
    if (!sessionId || sessionId === "new") return;
    if (composerPrefsReadySessionId !== sessionId) return;
    const modelSelectionReady =
      !providers.isPending &&
      !discoveredModels?.isPending &&
      !discoveredImageModels?.isPending;
    const existing = getSessionComposerPrefs(sessionId);
    setSessionComposerPrefs(sessionId, {
      providerId: modelSelectionReady
        ? (selectedProviderId || undefined)
        : existing.providerId,
      modelId: modelSelectionReady
        ? (selectedModelId || undefined)
        : existing.modelId,
      imageProviderId: modelSelectionReady
        ? (selectedImageProviderId || undefined)
        : existing.imageProviderId,
      imageModelId: modelSelectionReady
        ? (selectedImageModelId || undefined)
        : existing.imageModelId,
    });
  }, [
    composerPrefsReadySessionId,
    discoveredImageModels?.isPending,
    discoveredModels?.isPending,
    providers.isPending,
    selectedImageModelId,
    selectedImageProviderId,
    selectedModelId,
    selectedProviderId,
    sessionId,
  ]);
  useEffect(() => {
    if (providers.isPending || discoveredModels?.isPending) return;
    const migrated = migrateThinkingPreference(sessionId, activeModelProvider?.id, selectedModel?.id, selectedModel?.capabilities, thinkingMode);
    if (migrated !== thinkingMode) { setThinkingMode(migrated); return; }
    if (!thinkingModes.length) return;
    setThinkingMode((current) =>
      thinkingModes.includes(current) || (current === "off" && selectedModel?.capabilities?.thinking_required !== true) ? current : thinkingModes[0],
    );
  }, [thinkingModes, providers.isPending, discoveredModels?.isPending, sessionId, activeModelProvider?.id, selectedModel?.id, selectedModel?.capabilities, thinkingMode]);
  useEffect(() => {
    if (retryDiscoveredModels.isPending) return;
    setRetryModelId((current) =>
      retryModelOptions.some((model) => model.id === current && model.remote)
        ? current
        : (retryModelOptions.find((model) => model.remote)?.id ?? ""),
    );
  }, [retryDiscoveredModels.isPending, retryModelOptions]);
  useEffect(() => {
    if (!retryTarget || retryDiscoveredModels.isPending) return;
    const required = retrySelectedModel?.capabilities?.thinking_required === true;
    if (retryResponseMode === "agentic" && !retrySupportsAgentMode) setRetryResponseMode("thinking");
    if (retryResponseMode === "fast" && required) setRetryResponseMode(retrySupportsAgentMode ? "agentic" : "thinking");
    if ((retryResponseMode === "fast" && !required) || !retryThinkingModes.length) {
      setRetryThinkingMode("off");
      return;
    }
    setRetryThinkingMode((current) =>
      retryThinkingModes.includes(current) || (current === "off" && !retrySelectedModel?.capabilities?.thinking_required)
        ? current
        : retryThinkingModes.includes("medium")
          ? "medium"
          : retryThinkingModes[0],
    );
  }, [retryDiscoveredModels.isPending, retryTarget, retryThinkingModes, retryResponseMode, retrySupportsAgentMode, retrySelectedModel?.capabilities?.thinking_required]);
  const supportsThinkingMode = thinkingModes.length > 0;
  const thinkingRequired =
    selectedModel?.capabilities?.thinking_required === true;
  const supportsAgentMode =
    activeProviderSupportsStructuredAgent &&
    Boolean(selectedModel?.remote);
  const effectiveAgentMode = responseMode === "agentic" && supportsAgentMode;
  // Response mode is an explicit user preference. Capability changes may make
  // the selected mode temporarily unavailable, but must never silently rewrite
  // 智能体 to 思考/极速; the disabled send path explains the unavailable model.
  useEffect(() => {
    if (providers.isPending || discoveredModels?.isPending) return;
    if (
      responseMode === "thinking" &&
      activeModelProvider &&
      !supportsThinkingMode
    ) {
      setResponseMode("fast");
    }
  }, [
    activeModelProvider,
    discoveredModels?.isPending,
    providers.isPending,
    responseMode,
    effectiveAgentMode,
    supportsThinkingMode,
  ]);
  useEffect(() => {
    if (!thinkingRequired || !supportsThinkingMode || responseMode !== "fast") {
      return;
    }
    setResponseMode("agentic");
    setThinkingMode((current) =>
      thinkingModes.includes(current)
        ? current
        : thinkingModes.includes("medium")
          ? "medium"
          : thinkingModes[0],
    );
  }, [responseMode, supportsThinkingMode, thinkingModes, thinkingRequired]);
  // External SearchProvider is authorized only when enabled + remote_capable.
  // Drop a stale "auto/external/local" preference if the user disables search
  // (or the SearchProvider itself) so agentic send cannot request web_search
  // against an unavailable SearchProvider.
  useEffect(() => {
    if (providers.isPending || providers.isError) return;
    const nativeSearch = Boolean(
      selectedModel?.capabilities?.hosted_web_search ??
        activeModelProvider?.capabilities.hosted_web_search,
    );
    const resolved = resolveNetworkSearchRoute(
      searchRoute, nativeSearch, hasAuthorizedAgentSearchProvider,
    );
    if (resolved !== searchRoute) setSearchRoute(resolved);
  }, [
    activeModelProvider?.capabilities.hosted_web_search,
    selectedModel?.capabilities?.hosted_web_search,
    hasAuthorizedAgentSearchProvider,
    providers.isError,
    providers.isPending,
    searchRoute,
  ]);
  const effectiveThinkingMode: ThinkingMode =
    (responseMode === "fast" && !thinkingRequired) || !supportsThinkingMode
      ? "off"
      : thinkingMode;
  const activeGenerationProvider =
    generationMode === "image" ? activeImageProvider : activeModelProvider;
  const activeGenerationModelId =
    generationMode === "image" ? selectedImageModel?.id ?? "" : selectedModel?.id ?? "";
  useEffect(() => {
    clearComposerNotice();
  }, [composerText, composerFiles, pendingFiles, pendingStickers, selectedModelId, selectedImageModelId, generationMode, clearComposerNotice]);
  const messages = useMemo(() => {
    const persisted =
      optimisticSessionId.current === sessionId ? [] : history.data ?? [];
    const retryOverlays = new Map<string, Message>();
    const normalOverlays = new Map<string, Message>();
    const appended: Message[] = [];
    const appendedIds = new Set<string>();
    const persistedById = new Map(
      persisted.map((message) => [message.id, message]),
    );
    // Map each optimistic user copy to its durable twin (by mapped id, then
    // by session+role+content) so assistant copies can resolve their parent.
    const tempUserToPersisted = new Map<string, string>();
    for (const item of localMessages) {
      if (item.role !== "user") continue;
      const persistedId = item.provider_trace?.optimistic_persisted_message_id;
      const byId =
        typeof persistedId === "string"
          ? persistedById.get(persistedId)
          : undefined;
      const resolved = byId ?? findPersistedUserTwin(item, persisted);
      if (resolved) tempUserToPersisted.set(item.id, resolved.id);
    }
    // Draft promotion may briefly leave this turn owned by "new". Only that
    // draft can cross the handoff; background sessions remain isolated even
    // while optimisticSessionId points at the session currently on screen.
    localMessages.forEach((message) => {
      if (
        message.session_id !== sessionId &&
        !(message.session_id === "new" && optimisticSessionId.current === sessionId)
      ) {
        return;
      }
      const target = message.provider_trace?.optimistic_target_message_id;
      if (typeof target === "string") retryOverlays.set(target, message);
      else {
        const persistedId = message.provider_trace
          ?.optimistic_persisted_message_id;
        const confirmed =
          persistedById.get(message.id) ??
          (typeof persistedId === "string"
            ? persistedById.get(persistedId)
            : undefined);
        if (!confirmed) {
          // Race hardening: the durable message can already be inside
          // history.data before the stream's `message.accepted` mapped the
          // optimistic id (a concurrent refetch paints the just-persisted
          // message). Match the optimistic copy to its durable twin — user
          // turns by session+role+content, assistant turns through the parent
          // chain — and overlay instead of appending, so the user's question
          // and the (possibly empty) temp answer never render a second time.
          const counterpart = findOptimisticCounterpart(
            message,
            persisted,
            tempUserToPersisted,
          );
          if (counterpart && message.provider_trace?.voice_segment === true) {
            // A per-segment user bubble has no durable twin of its own -- every
            // segment of a turn maps to that turn's single persisted message.
            // Overlaying would replace the merged text with whichever segment
            // arrived last (the refresh bug this exists to prevent), so the row
            // is dropped instead.
          } else if (counterpart && !retryOverlays.has(counterpart.id)) {
            normalOverlays.set(counterpart.id,
              isVoiceTrace(message.provider_trace) && message.provider_trace?.authoritative === true &&
              TERMINAL_MESSAGE_STATUSES.includes(counterpart.status as (typeof TERMINAL_MESSAGE_STATUSES)[number])
                ? { ...counterpart, id: message.id, created_at: message.created_at }
                : message);
          } else if (!appendedIds.has(message.id)) {
            appendedIds.add(message.id);
            appended.push(message);
          }
        } else if (
          isVoiceTrace(message.provider_trace) &&
          message.provider_trace?.authoritative === true &&
          TERMINAL_MESSAGE_STATUSES.includes(
            confirmed.status as (typeof TERMINAL_MESSAGE_STATUSES)[number],
          )
        ) {
          // Authoritative and already durable: the persisted row is the single
          // source of truth, so the speculative copy is discarded instead of
          // overlaying it (that overlay was the second bubble seen after a
          // refresh).
        } else if (
          !TERMINAL_MESSAGE_STATUSES.includes(
            confirmed.status as (typeof TERMINAL_MESSAGE_STATUSES)[number],
          )
        )
          normalOverlays.set(confirmed.id, message);
      }
    });
    return mergeAdjacentVoiceUserMessages([
      ...persisted.map(
        (message) =>
          retryOverlays.get(message.id) ??
          normalOverlays.get(message.id) ??
          message,
      ),
      ...appended,
    ]);
  }, [history.data, localMessages, sessionId]);
  const activeCommittedAnswerTurnId = useMemo(() => {
    // Only text replies use the new-answer indicator.
    if (voiceModeOpen) return null;
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const message = messages[index];
      if (
        message.role === "assistant" &&
        (message.status === "streaming" || message.status === "pending") &&
        message.finalAnswerStarted
      ) {
        return message.id;
      }
    }
    return null;
  }, [messages, voiceModeOpen]);
  useLayoutEffect(() => {
    if (!activeCommittedAnswerTurnId) return;
    notifyCommittedAnswerStarted(
      activeCommittedAnswerTurnId,
    );
  }, [
    activeCommittedAnswerTurnId,
    notifyCommittedAnswerStarted,
  ]);
  const conversationJumpItems = useMemo(() => {
    const activeSession = (sessions.data ?? []).find(
      (session) => session.id === sessionId,
    );
    const branchSourceIds = new Set(
      (sessions.data ?? [])
        .filter((session) => session.parent_session_id === sessionId)
        .map((session) => session.source_message_id)
        .filter((id): id is string => Boolean(id)),
    );
    const firstLocalUserId = messages.find(
      (message) => message.role === "user" && message.session_id === sessionId,
    )?.id;
    return messages
      .filter(
        (message) =>
          message.role === "user" &&
          !message.id.startsWith("temp") &&
          message.id !== "welcome-local",
      )
      .map((message) => ({
        id: message.id,
        label: message.content.replace(/\s+/gu, " ").trim() || translateUi("未命名问题", "Untitled question"),
        branch:
          branchSourceIds.has(message.id) ||
          (Boolean(activeSession?.parent_session_id) &&
            message.id === firstLocalUserId),
        active: message.id === activeConversationQuestionId,
      }));
  }, [activeConversationQuestionId, messages, sessionId, sessions.data, uiLocale()]);
  const conversationQuestionIdsKey = conversationJumpItems.map(item => item.id).join(",");
  useEffect(() => {
    const questionItems = conversationQuestionIdsKey ? conversationQuestionIdsKey.split(",").map(id => ({ id })) : [];
    if (!questionItems.length) {
      setActiveConversationQuestionId(null);
      return;
    }
    return trackConversationQuestions(questionItems.map(item => item.id), id => {
      setActiveConversationQuestionId(current => current === id ? current : id);
    });
  }, [conversationQuestionIdsKey]);

  useEffect(() => {
    // Promote sandbox_auth_required status parts into an authorization dialog.
    const parts = messages.flatMap((message) => message.parts ?? []);
    for (const part of parts) {
      if (part.type !== "sandbox_status" || part.data?.auth_required !== true) continue;
      const paths = Array.isArray(part.data?.paths)
        ? part.data.paths.filter((item): item is string => typeof item === "string")
        : [];
      if (!paths.length) continue;
      const chatSessionId =
        (typeof part.data?.chat_session_id === "string" && part.data.chat_session_id) ||
        sessionId;
      if (!chatSessionId || chatSessionId === "new") continue;
      const sandboxSessionId =
        typeof part.data?.sandbox_session_id === "string"
          ? part.data.sandbox_session_id
          : null;
      const commandIntentDigest =
        typeof part.data?.command_intent_digest === "string"
          ? part.data.command_intent_digest
          : null;
      if (!sandboxSessionId || !commandIntentDigest) continue;
      setSandboxAuthRequest((current) => {
        if (current) return current;
        return {
          chatSessionId,
          paths,
          action: typeof part.data?.action === "string" ? part.data.action : "delete_path",
          message:
            typeof part.data?.message_zh === "string" ? part.data.message_zh : undefined,
          sandboxSessionId,
          commandIntentDigest,
        };
      });
      break;
    }
  }, [messages, sessionId]);

  const pendingApprovals = useMemo(
    () =>
      collectPendingApprovals({
        sessionId,
        messages,
        sandboxAuthRequest,
        backendEgress: Array.isArray(pendingEgressApprovalsQuery.data?.items)
          ? pendingEgressApprovalsQuery.data.items
          : undefined,
        backendFetch: Array.isArray(pendingFetchApprovalsQuery.data?.items)
          ? pendingFetchApprovalsQuery.data.items
          : undefined,
        resolvedIds: resolvedApprovalIds,
      }),
    [
      messages,
      pendingEgressApprovalsQuery.data?.items,
      pendingFetchApprovalsQuery.data?.items,
      resolvedApprovalIds,
      sandboxAuthRequest,
      sessionId,
    ],
  );
  const handleApprovalResolved = useCallback(
    (approvalId: string) => {
      setResolvedApprovalIds((current) => {
        const next = new Set(current);
        next.add(approvalId);
        return next;
      });
      if (approvalId.startsWith("delete:")) {
        setSandboxAuthRequest(null);
      }
      void queryClient.invalidateQueries({
        queryKey: workspaceQueryKey(workspaceId, "messages", sessionId),
      });
      void queryClient.invalidateQueries({
        queryKey: workspaceQueryKey(workspaceId, "pending-egress-approvals", sessionId),
      });
      void queryClient.invalidateQueries({
        queryKey: workspaceQueryKey(workspaceId, "pending-fetch-approvals", sessionId),
      });
    },
    [queryClient, sessionId, workspaceId],
  );

  // A reload can race the producer's first database commit: the first history
  // hydrate may see neither the just-submitted user turn nor its assistant row.
  // Recheck a few times after mount so the normal in-flight replay effect below
  // can attach as soon as the durable message becomes visible. This is bounded
  // (not a permanent poll) and stops once any durable turn is available.
  useEffect(() => {
    if (!sessionId || sessionId === "new") return;
    const queryKey = workspaceQueryKey(workspaceId, "messages", sessionId);
    const timers = [750, 2_000, 5_000].map((delay) =>
      window.setTimeout(() => {
        if (isSessionStreaming(sessionId)) return;
        const cached = queryClient.getQueryData<Message[]>(queryKey) ?? [];
        // These retries only repair an initially empty hydrate. Re-reading
        // an already settled turn can race reconciliation and briefly replace
        // the new answer with an older timeline snapshot.
        if (cached.length) return;
        void queryClient.invalidateQueries({ exact: true, queryKey });
      }, delay),
    );
    return () => timers.forEach((timer) => window.clearTimeout(timer));
  }, [conversationResetKey, queryClient, sessionId, workspaceId]);

  // After refresh (or remount), detect in-flight assistant messages and resume
  // durable event replay so the user can keep receiving the answer.
  useEffect(() => {
    if (
      sessionId === "new" ||
      !history.isSuccess ||
      status === "streaming" ||
      status === "submitted"
    ) {
      return;
    }
    // A concurrent send for this session is still live — reattach UI controls.
    if (isSessionStreaming(sessionId)) {
      const handle = getSessionStream(sessionId);
      if (handle) {
        abortRef.current = handle.controller;
        activeStreamSessionId.current = sessionId;
        activeMessageId.current = handle.messageId;
      }
      setStatus("streaming");
      return;
    }
    const inFlight = [...(history.data ?? [])]
      .reverse()
      .find(
        (message) =>
          message.role === "assistant" &&
          message.provider_trace?.transport !== "acp" &&
          IN_FLIGHT_MESSAGE_STATUSES.includes(
            message.status as (typeof IN_FLIGHT_MESSAGE_STATUSES)[number],
          ),
      );
    if (!inFlight) return;
    if (resumeInFlightRef.current === inFlight.id) return;
    resumeInFlightRef.current = inFlight.id;

    const controller = new AbortController();
    abortRef.current = controller;
    activeMessageId.current = inFlight.id;
    activeStreamSessionId.current = sessionId;
    registerSessionStream(sessionId, controller, inFlight.id);
    markSessionRunning(sessionId, true);
    setStatus("streaming");
    // Normal cross-device observation attaches silently without showing a
    // reconnect/resume banner; only actual transport failures surface a notice.
    setStreamConnectionNotice(null);

    void (async () => {
      latestOperationId.current += 1;
      beginStreamStats(inFlight.id, Date.now());
      const streamSessionId = sessionId;
      const messagesQueryKey = workspaceQueryKey(
        workspaceId,
        "messages",
        streamSessionId,
      );
      let completed = false;
      let terminalFailure = "";
      let snapshotSeeded = false;
      let lastEventId = "";
      const seenEventIds = new Set<string>();
      let lastEventSeq = 0;
      const isViewing = () => viewingSessionIdRef.current === streamSessionId;
      const upsertQueryMessage = (updated: Message) => {
        queryClient.setQueryData<Message[]>(messagesQueryKey, (current) => {
          if (!current?.length) return [updated];
          let found = false;
          const next = current.map((item) => {
            if (item.id !== updated.id) return item;
            found = true;
            return updated;
          });
          return found ? next : [...next, updated];
        });
      };
      const seedFromSnapshot = (snapshot: MessageSnapshot): boolean => {
        if (
          TERMINAL_MESSAGE_STATUSES.includes(
            snapshot.status as (typeof TERMINAL_MESSAGE_STATUSES)[number],
          )
        ) {
          upsertQueryMessage(snapshot);
          completed = true;
          return true;
        }
        lastEventId = snapshot.last_event_id ?? "";
        lastEventSeq = snapshot.last_sequence ?? 0;
        snapshotSeeded = true;
        setLocalMessages((current) => {
          const normalizedStatus =
            snapshot.status === "pending" ? "streaming" : snapshot.status;
          const seeded: Message = { ...snapshot, status: normalizedStatus };
          const existing = current.find((item) => item.id === snapshot.id);
          if (existing) {
            return current.map((item) =>
              item.id === snapshot.id ? seeded : item,
            );
          }
          return [...current, seeded];
        });
        return false;
      };
      const frameQueue = createStreamRenderQueue(
        (updates) => {
          setLocalMessages((current) => {
            const existing = current.find((item) => item.id === inFlight.id);
            if (existing) {
              return current.map((message) =>
                message.id === inFlight.id
                  ? applyStreamUpdates(message, updates)
                  : message,
              );
            }
            return [
              ...current,
              applyStreamUpdates(
                {
                  ...inFlight,
                  status: "streaming",
                },
                updates,
              ),
            ];
          });
        },
        { isViewing },
      );
      const consume = (data: Record<string, unknown>) => {
        recordStreamDelta(inFlight.id, deltaTextOf(data));
        const eventId =
          typeof data.event_id === "string" ? data.event_id : "";
        // Sequence cursor dedupe (dsh event-window style): replay events are
        // seq-monotonic, so a numeric cursor replaces the ever-growing Set
        // with O(1) memory; the Set stays only as a fallback for events
        // without a sequence field.
        const sequence =
          typeof data.sequence === "number" ? data.sequence : 0;
        if (sequence > 0) {
          if (sequence <= lastEventSeq) return;
          lastEventSeq = sequence;
        } else if (eventId && seenEventIds.has(eventId)) {
          return;
        } else if (eventId) {
          seenEventIds.add(eventId);
        }
        if (eventId) lastEventId = eventId;
        const type = streamEventType(data);
        if (type === "message.completed") completed = true;
        if (type === "message.failed")
          terminalFailure = streamEventFailure(data);
        if (type === "message.cancelled") terminalFailure = translateUi("生成已取消。", "Generation canceled.");
        // A resumable interruption parks the message as `interrupted`. Treat it
        // as a finished generation (stop polling, refresh persisted state) so
        // the durable message reflected from the server can render its
        // "已中断（可重试）" affordance; it is not an error.
        if (type === "message.interrupted") completed = true;
        handleCompactionStreamEvent(
          type,
          typeof data.payload === "object" && data.payload !== null
            ? (data.payload as Record<string, unknown>)
            : undefined,
          streamSessionId,
        );
        if ((type || isMessagePart(data.part)) && isViewing()) {
          setStatus("streaming");
          setStreamConnectionNotice(null);
        }
        frameQueue.push(data);
      };
      try {
        let consecutiveFailures = 0;
        // Exponential back-off for the replay poll: a steady in-flight stream
        // whose generator is momentarily idle (between agent steps) should not
        // hammer the GET events endpoint at a flat 400ms cadence. Each round
        // that does NOT advance the durable cursor doubles the wait up to 4s;
        // any new replay event resets it, restoring near-instant delivery when
        // the stream is productive.
        let pollDelayMs = 400;
        while (!controller.signal.aborted) {
          if (controller.signal.aborted) break;
          if (!snapshotSeeded) {
            try {
              const initialSnapshot = await getMessageSnapshot(
                streamSessionId,
                inFlight.id,
                undefined,
                { signal: controller.signal },
              );
              consecutiveFailures = 0;
              if (isViewing()) setStreamConnectionNotice(null);
              if (seedFromSnapshot(initialSnapshot)) break;
            } catch (error) {
              if (controller.signal.aborted) throw error;
              consecutiveFailures += 1;
              pollDelayMs = Math.min(pollDelayMs * 2, 4_000);
              if (isViewing()) {
                setStreamConnectionNotice({
                  phase:
                    consecutiveFailures >= DEFAULT_STREAM_RECONNECTS
                      ? "failed"
                      : "reconnecting",
                  attempt: consecutiveFailures,
                  maxAttempts: DEFAULT_STREAM_RECONNECTS,
                  detail: streamErrorDetail(error),
                });
              }
              if (consecutiveFailures >= DEFAULT_STREAM_RECONNECTS) {
                throw error;
              }
              await waitForStreamReconnect(
                Math.max(0, STREAM_RECONNECT_DELAYS_MS.findIndex((delay) => delay >= pollDelayMs)),
                controller.signal,
              );
              continue;
            }
          }
          const lastEventIdBefore = lastEventId;
          try {
            const replay = await listSessionMessageEvents(
              streamSessionId,
              inFlight.id,
              {
                afterEventId: lastEventId || undefined,
                signal: controller.signal,
              },
            );
            replay.forEach((event) =>
              consume(event as Record<string, unknown>),
            );
            if (consecutiveFailures > 0 && isViewing()) {
              setStreamConnectionNotice(null);
            }
            consecutiveFailures = 0;
            pollDelayMs =
              lastEventId !== lastEventIdBefore
                ? 400
                : Math.min(pollDelayMs * 2, 4_000);
          } catch (error) {
            if (controller.signal.aborted) throw error;
            if (error instanceof ApiError && error.code === "last_event_not_found") {
              snapshotSeeded = false;
              continue;
            }
            consecutiveFailures += 1;
            pollDelayMs = Math.min(pollDelayMs * 2, 4_000);
            if (isViewing()) {
              setStreamConnectionNotice({
                phase:
                  consecutiveFailures >= DEFAULT_STREAM_RECONNECTS
                    ? "failed"
                    : "reconnecting",
                attempt: consecutiveFailures,
                maxAttempts: DEFAULT_STREAM_RECONNECTS,
                detail: streamErrorDetail(error),
              });
            }
            if (consecutiveFailures >= DEFAULT_STREAM_RECONNECTS) {
              throw error;
            }
          }
          if (completed || terminalFailure) break;
          // Also re-check persisted status in case the generator finished
          // without more events (e.g. process restarted mid-stream).
          // Snapshot only the in-flight message — re-downloading the entire
          // history on every poll tick was a major multi-session RAM spike.
          try {
            const refreshed = await getMessageSnapshot(
              streamSessionId,
              inFlight.id,
              undefined,
              { signal: controller.signal },
            );
            if (
              refreshed &&
              TERMINAL_MESSAGE_STATUSES.includes(
                refreshed.status as (typeof TERMINAL_MESSAGE_STATUSES)[number],
              )
            ) {
              upsertQueryMessage(refreshed);
              completed = true;
              break;
            }
          } catch {
            // ignore and keep polling events
          }
          await waitForStreamReconnect(
            Math.max(0, STREAM_RECONNECT_DELAYS_MS.findIndex((delay) => delay >= pollDelayMs)),
            controller.signal,
          );
        }
        await frameQueue.drain();
        if (terminalFailure) {
          const terminalStatus =
            terminalFailure === "生成已取消。" ? "cancelled" : "failed";
          upsertQueryMessage({ ...inFlight, status: terminalStatus });
          clearSessionStream(streamSessionId, controller);
          markSessionRunning(streamSessionId, false);
          void queryClient.invalidateQueries({ queryKey: messagesQueryKey });
          setLocalMessages((current) =>
            current.filter((message) => message.id !== inFlight.id),
          );
          if (isViewing()) {
            setStatus("error");
            setStreamConnectionNotice(terminalFailure === "生成已取消。" ? {
              phase: "failed",
              attempt: 0,
              maxAttempts: DEFAULT_STREAM_RECONNECTS,
              detail: terminalFailure,
            } : null);
          } else if (terminalStatus === "failed") {
            markSessionGenerationFinished(streamSessionId, { viewing: false, error: true });
          }
          return;
        }
        if (completed) {
          try {
            const finalSnapshot = await getMessageSnapshot(
              streamSessionId,
              inFlight.id,
            );
            upsertQueryMessage(finalSnapshot);
          } catch {
            upsertQueryMessage({ ...inFlight, status: "completed" });
          }
          // Release the stream handle BEFORE invalidating queries so
          // readVisibleSessionTimeline does not short-circuit and return
          // the stale in-flight cache (which would re-trigger this effect).
          clearSessionStream(streamSessionId, controller);
          await queryClient.invalidateQueries({ queryKey: messagesQueryKey });
          void scheduleSessionRefresh(queryClient, workspaceId);
          // Always drop the optimistic row once the durable message is terminal,
          // even if the user is currently looking at another session.
          setLocalMessages((current) =>
            current.filter((message) => message.id !== inFlight.id),
          );
          if (isViewing()) {
            setStatus("ready");
            setStreamConnectionNotice(null);
            markSessionGenerationFinished(streamSessionId, { viewing: true });
          } else {
            markSessionGenerationFinished(streamSessionId, { viewing: false });
          }
          return;
        }
      } catch (error) {
        // The old latch permanently blocked all later attempts. Retry a failed
        // replay a bounded number of times with back-off; do not spin forever
        // when the API/provider is genuinely unavailable.
        const retryCount = (resumeRetryCountsRef.current.get(inFlight.id) ?? 0) + 1;
        resumeRetryCountsRef.current.set(inFlight.id, retryCount);
        if (!controller.signal.aborted && retryCount <= 2) {
          window.setTimeout(() => {
            if (resumeInFlightRef.current === inFlight.id) {
              resumeInFlightRef.current = null;
            }
            void queryClient.invalidateQueries({
              exact: true,
              queryKey: workspaceQueryKey(
                workspaceId,
                "messages",
                streamSessionId,
              ),
            });
          }, retryCount * 5_000);
        }
        markSessionRunning(streamSessionId, false);
        if (controller.signal.aborted) {
          if (isViewing()) setStatus("ready");
          return;
        }
        if (isViewing()) {
          setStatus("error");
          setStreamConnectionNotice({
            phase: "failed",
            attempt: DEFAULT_STREAM_RECONNECTS,
            maxAttempts: DEFAULT_STREAM_RECONNECTS,
            detail: streamErrorDetail(error),
          });
        } else {
          markSessionGenerationFinished(streamSessionId, { viewing: false, error: true });
        }
      } finally {
        if (completed || terminalFailure) {
          resumeRetryCountsRef.current.delete(inFlight.id);
          if (resumeInFlightRef.current === inFlight.id) {
            resumeInFlightRef.current = null;
          }
        }
        clearSessionStream(streamSessionId, controller);
        if (abortRef.current === controller) abortRef.current = null;
        if (activeMessageId.current === inFlight.id)
          activeMessageId.current = null;
        if (activeStreamSessionId.current === streamSessionId)
          activeStreamSessionId.current = null;
      }
    })();

    // Intentionally no abort on unmount/session switch — concurrent sessions
    // keep replaying until the user stops this session or it finishes.
    return undefined;
  }, [history.data, history.isSuccess, queryClient, sessionId, setLocalMessages, status, workspaceId]);

  const initialScrolledSessionRef = useRef<string | null>(null);
  const initialScrollRaf2Ref = useRef<number | null>(null);
  useEffect(() => {
    if (sessionId === "new" || !history.isSuccess || messages.length === 0) return;
    if (new URLSearchParams(location.search).get("message")
      || (location.state as { targetMessageId?: string } | null)?.targetMessageId) return;
    if (initialScrolledSessionRef.current === sessionId) return;
    const raf1 = window.requestAnimationFrame(() => {
      returnToLatest();
      initialScrollRaf2Ref.current = window.requestAnimationFrame(() => {
        returnToLatest();
        initialScrolledSessionRef.current = sessionId;
        initialScrollRaf2Ref.current = null;
      });
    });
    return () => {
      window.cancelAnimationFrame(raf1);
      if (initialScrollRaf2Ref.current !== null) {
        window.cancelAnimationFrame(initialScrollRaf2Ref.current);
        initialScrollRaf2Ref.current = null;
      }
    };
  }, [history.isSuccess, location.search, location.state, messages.length, returnToLatest, sessionId]);

  useEffect(() => {
    if (!history.data?.length) return;
    const persistedById = new Map(
      history.data.map((message) => [message.id, message]),
    );
    setLocalMessages((current) => {
      const normalOptimistic = current.filter(
        (message) =>
          typeof message.provider_trace?.optimistic_persisted_message_id ===
          "string",
      );
      const allNormalConfirmed = normalOptimistic.every((message) => {
        const persistedId = message.provider_trace
          ?.optimistic_persisted_message_id as string;
        const persisted = persistedById.get(persistedId);
        return Boolean(
          persisted && TERMINAL_MESSAGE_STATUSES.includes(
            persisted.status as (typeof TERMINAL_MESSAGE_STATUSES)[number],
          ),
        );
      });
      const holdNewSessionOptimistic =
        optimisticSessionId.current === sessionId && !allNormalConfirmed;
      const tempUserToPersisted = new Map<string, string>();
      for (const item of current) {
        if (item.role !== "user") continue;
        const persistedId = item.provider_trace
          ?.optimistic_persisted_message_id;
        const byId =
          typeof persistedId === "string"
            ? persistedById.get(persistedId)
            : undefined;
        const resolved = byId ?? findPersistedUserTwin(item, history.data ?? []);
        if (resolved) tempUserToPersisted.set(item.id, resolved.id);
      }
      const next = current.filter((message) => {
        const retryTarget = message.provider_trace?.optimistic_target_message_id;
        if (typeof retryTarget === "string") {
          const persisted = persistedById.get(retryTarget);
          return !(
            persisted &&
            persisted.version >= message.version &&
            TERMINAL_MESSAGE_STATUSES.includes(
              persisted.status as (typeof TERMINAL_MESSAGE_STATUSES)[number],
            )
          );
        }
        const persistedId = message.provider_trace
          ?.optimistic_persisted_message_id;
        if (typeof persistedId !== "string") {
          // The stream may have died before its first event, so this copy has
          // no durable id mapping. Drop it once a terminal persisted
          // counterpart exists (user by content, assistant by parent chain) —
          // otherwise the temp pair lingers and duplicates the real turn.
          if (holdNewSessionOptimistic) return true;
          const counterpart = findOptimisticCounterpart(
            message,
            history.data ?? [],
            tempUserToPersisted,
          );
          return !(
            counterpart &&
            TERMINAL_MESSAGE_STATUSES.includes(
              counterpart.status as (typeof TERMINAL_MESSAGE_STATUSES)[number],
            )
          );
        }
        if (holdNewSessionOptimistic) return true;
        const persisted = persistedById.get(persistedId);
        return !(
          persisted &&
          TERMINAL_MESSAGE_STATUSES.includes(
            persisted.status as (typeof TERMINAL_MESSAGE_STATUSES)[number],
          )
        );
      });
      if (
        optimisticSessionId.current === sessionId &&
        allNormalConfirmed &&
        normalOptimistic.length
      )
        optimisticSessionId.current = null;
      return next.length === current.length ? current : next;
    });
  }, [history.data, sessionId, setLocalMessages]);
  const currentSession = sessions.session;
  const imChannel: "wechat" | "feishu" | null = useMemo(() => {
    if (!currentSession) return null;
    const capsule = currentSession.context_capsule;
    if (
      capsule &&
      (capsule.im_channel === "wechat" || capsule.im_channel === "feishu")
    ) {
      return capsule.im_channel;
    }
    const title = (currentSession.title || "").trim();
    if (title.startsWith("微信 · 学习助手")) return "wechat";
    if (title.startsWith("飞书 · 学习助手")) return "feishu";
    return null;
  }, [currentSession]);
  const imChannelStatusQuery = useQuery({
    queryKey: workspaceQueryKey(
      workspaceId,
      "im-channel-status",
      imChannel ?? "none",
    ),
    queryFn: () =>
      apiClient.get<ImChannelStatusPayload>(
        imChannel === "wechat" ? "/im/wechat" : "/im/feishu",
      ),
    enabled: Boolean(imChannel),
    staleTime: 15_000,
    retry: false,
  });
  const syncImChannelModel = useCallback(
    (providerId: string, modelId: string) => {
      if (!imChannel) return;
      void apiClient
        .patch(
          imChannel === "wechat" ? "/im/wechat/model" : "/im/feishu/model",
          { provider_id: providerId || null, model_id: modelId || null },
        )
        .then(() =>
          queryClient.invalidateQueries({
            queryKey: workspaceQueryKey(
              workspaceId,
              "im-channel-status",
              imChannel,
            ),
          }),
        )
        .catch(() => {});
    },
    [imChannel, queryClient, workspaceId],
  );
  useEffect(() => {
    if (!imChannel || !sessionId || sessionId === "new") return;
    if (composerPrefsReadySessionId !== sessionId) return;
    if (hasSessionComposerPrefs(sessionId)) return;
    const prefModel = imChannelStatusQuery.data?.preferred_model_id;
    const prefProvider = imChannelStatusQuery.data?.preferred_provider_id;
    if (prefModel && !selectedModelId) {
      if (prefProvider) setSelectedProviderId(prefProvider);
      setSelectedModelId(prefModel);
    }
  }, [
    composerPrefsReadySessionId,
    imChannel,
    imChannelStatusQuery.data?.preferred_model_id,
    imChannelStatusQuery.data?.preferred_provider_id,
    selectedModelId,
    sessionId,
  ]);
  const managedTasks = useManagedSessionTasks(sessionId !== "new" && currentSession?.session_kind !== "agent" ? sessionId : null);
  const currentVoiceTasks = voiceSnapshotForGating.sessionId === sessionId ? voiceSnapshotForGating.tasks : [];
  const roundTasks = useMemo(() => mergeConversationTasks(managedTasks.tasks, currentVoiceTasks), [managedTasks.tasks, currentVoiceTasks]);
  const taskRows = useMemo(() => conversationTaskRows(messages, roundTasks), [messages, roundTasks]);
  const liveTaskIds = useRef(new Set<string>());
  liveTaskIds.current = new Set(currentVoiceTasks.map(task => task.taskId));
  const acknowledgeRoundScene = useCallback((taskId:string, anchors:string[], state:"rendered"|"failed"="rendered") =>
    liveTaskIds.current.has(taskId) ? voiceSessionController.acknowledgeScene(taskId, anchors, state) : managedTasks.rendered(taskId, anchors, state), [managedTasks.rendered]);
  const persistedNodeGraph = useQuery({
    queryKey: workspaceQueryKey(
      workspaceId,
      "graph",
      currentSession?.graph_id ?? "unbound",
    ),
    queryFn: () => getGraph(currentSession!.graph_id!),
    staleTime: 30_000,
    enabled: Boolean(
      currentSession?.graph_id && currentSession?.current_node_id,
    ),
  });

  // Restore the conversation's durable node binding even when the right rail
  // is collapsed (the rail is not the source of truth for chat context).
  useEffect(() => {
    if (!currentSession || currentSession.id !== sessionId) return;
    const nodeId = currentSession.current_node_id;
    const graphId = currentSession.graph_id;
    if (!nodeId || !graphId) {
      if (learningNodeRef.current?.sessionId === sessionId) {
        learningNodeRef.current = undefined;
        setLearningNode(undefined);
        clearLearningNodeContext();
      }
      return;
    }
    const node = persistedNodeGraph.data?.nodes.find(
      (item) => item.id === nodeId,
    );
    if (!node) return;
    if (
      learningNodeRef.current?.sessionId === sessionId &&
      learningNodeRef.current.nodeId === node.id &&
      learningNodeRef.current.graphId === graphId
    ) {
      return;
    }
    const context: LearningNodeContext = {
      graphId,
      nodeId: node.id,
      nodeLabel: node.label,
      sessionId,
    };
    learningNodeRef.current = context;
    setLearningNode(context);
    storeLearningNodeContext(context);
  }, [
    currentSession,
    persistedNodeGraph.data,
    sessionId,
  ]);
  const conversationBranchLinks = useMemo(() => {
    if (!currentSession?.parent_session_id) return [];
    const parent = (sessions.data ?? []).find(
      (session) => session.id === currentSession.parent_session_id,
    );
    return parent
      ? [{ id: parent.id, label: translateUi("原会话", "Original conversation"), active: false }]
      : [];
  }, [currentSession, sessions.data, uiLocale()]);
  useEffect(() => {
    if (stopState.phase === "idle" || !history.isSuccess) return;
    const target = stopState.messageId ? history.data?.find(message => message.id === stopState.messageId) : history.data?.findLast(message => message.role === "assistant");
    if (target && TERMINAL_MESSAGE_STATUSES.includes(target.status as (typeof TERMINAL_MESSAGE_STATUSES)[number])) setStopState({ phase: "idle" });
  }, [history.data, history.isSuccess, stopState, setStopState]);
  const sessionIsClosed = currentSession?.status === "closed";
  const isEmptySession = messages.length === 0;
  const latestAssistantMessage = useMemo(() => {
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      if (messages[index].role === "assistant") return messages[index];
    }
    return undefined;
  }, [messages]);
  // 追问提示只服务文本输入框的回合：语音回合的回答不做锚点，空会话没有回合可锚。
  // 两者都是「结构性不可锚定」，所以要掐掉整条链路（读、生成、pending、error 一起
  // 失效），而不是把 anchor 置成 null —— null 是「无需锚点」的合法值，会让门控放行
  // 并弹出「正在生成问题提示…」。
  const suggestionAnchorIsVoice = Boolean(
    latestAssistantMessage && isVoiceTrace(latestAssistantMessage.provider_trace),
  );
  const suggestionAnchor = isEmptySession
    ? null
    : latestAssistantMessage?.status === "completed"
      ? latestAssistantMessage
      : undefined;
  const completedMessageFingerprint = useMemo(
    () =>
      messages
        .filter((message) => message.status === "completed")
        .map(
          (message) =>
            `${message.id}:${message.version}:${message.status}`,
        )
        .join("|"),
    [messages],
  );
  const suggestedPromptsEnabled = areChatSuggestedPromptsEnabled(settings.data);
  const contextUsageEnabled = isChatContextUsageEnabled(settings.data);
  // 仅在持久化时间线变化时重取上下文估算，流式增量不触发请求。
  const persistedTimelineStamp = useMemo(() => {
    const persisted = history.data ?? [];
    if (!persisted.length) return "0";
    const last = persisted[persisted.length - 1];
    return `${persisted.length}:${last.id}:${last.status}`;
  }, [history.data]);
  const contextUsage = useQuery({
    queryKey: workspaceQueryKey(
      workspaceId,
      "context-usage",
      sessionId,
      activeModelProvider?.id ?? "",
      selectedModel?.id ?? "",
      effectiveAgentMode,
      persistedTimelineStamp,
    ),
    queryFn: () =>
      getSessionContextUsage(sessionId, {
        provider_id: activeModelProvider?.id,
        model_id: selectedModel?.id,
        agent_mode: effectiveAgentMode,
      }),
    enabled:
      contextUsageEnabled &&
      sessionId !== "new" &&
      generationMode === "text" &&
      Boolean(activeModelProvider),
    // A new timeline stamp refreshes the estimate without interrupting the open sheet.
    placeholderData: (previous, query) => {
      const key = query?.queryKey;
      return isPhoneLayout && key?.[1] === workspaceId && key.at(-5) === sessionId &&
        key.at(-4) === (activeModelProvider?.id ?? "") && key.at(-3) === (selectedModel?.id ?? "") &&
        key.at(-2) === effectiveAgentMode ? previous : undefined;
    },
    staleTime: 30_000,
  });
  const [statsSheetSession, setStatsSheetSession] = useState<string | null>(null);
  const statsAvailable = contextUsageEnabled && generationMode === "text" && sessionId !== "new" && Boolean(contextUsage.data);
  const handleCompactionStreamEvent = useCallback(
    (
      type: string | null | undefined,
      payload: Record<string, unknown> | undefined,
      targetSessionId: string,
    ) => {
      if (type === "context.compaction.started") {
        toast.info(translateUi("正在压缩上下文以释放空间…", "Compacting context to free up space…"));
        return;
      }
      if (type === "context.compaction.completed") {
        void queryClient.invalidateQueries({
          queryKey: workspaceQueryKey(workspaceId, "context-usage", targetSessionId),
        });
        const before = typeof payload?.estimated_tokens_before === "number" ? payload.estimated_tokens_before : null;
        const after = typeof payload?.estimated_tokens_after === "number" ? payload.estimated_tokens_after : null;
        if (before !== null && after !== null && after < before) {
          toast.success(translateUi("上下文已自动压缩（{v0}k → {v1}k tok）", "Context compacted automatically ({v0}k → {v1}k tokens)", { v0: String(Math.round(before / 1000)), v1: String(Math.round(after / 1000)) }));
        } else {
          toast.success(translateUi("上下文已自动压缩", "Context compacted automatically"));
        }
      }
    },
    [queryClient, workspaceId, uiLocale()],
  );
  const autoTitleModel = useMemo(
    () =>
      readChatFeatureModelSetting(
        settings.data,
        CHAT_AUTO_TITLE_MODEL_SETTING_KEY,
      ),
    [settings.data],
  );
  /**
   * 自动命名成功后把新标题写回侧栏缓存。
   *
   * 文本路径与语音路径共用：标题是会话的属性，不是某条传输路径的属性，所以两条路径
   * 只允许在"触发点"上不同，落盘后的收敛必须一致。
   */
  const applyGeneratedSessionTitle = useCallback(
    async (updatedSession: Session) => {
      queryClient.setQueryData<Session[]>(
        workspaceQueryKey(workspaceId, "sessions"),
        (current) => {
          if (!current) return [updatedSession];
          if (!current.some((item) => item.id === updatedSession.id)) {
            return [updatedSession, ...current];
          }
          return current.map((item) =>
            item.id === updatedSession.id
              ? { ...item, title: updatedSession.title }
              : item,
          );
        },
      );
      await queryClient.invalidateQueries({
        queryKey: workspaceQueryKey(workspaceId, "sessions"),
      });
    },
    [queryClient, workspaceId],
  );
  // 语音回合与文本首条消息同等地位：一条用户话落定，这个会话就不再是"空草稿"。
  // 少了这一步，侧栏会继续把它当草稿藏着（空草稿不列出），点「新会话」还会被复用
  // 回同一个会话——用户看到的就是"没离开上一通电话"。
  //
  // 这条判据不跟着"画布是否在渲染"走：通话可以在退出语音模式后仍然活着
  // （刷新/切页后的「回到通话中」），那时用户说的话同样属于这个会话。
  useEffect(() => {
    const onVoiceTurnSettled = (event: Event) => {
      const item = (event as CustomEvent<VoiceRenderUpdate>).detail;
      if (!item || !voiceRenderStartsSession(item)) return;
      if (voiceSessionController.getSnapshot().sessionId !== sessionId) return;
      clearDraftSessionId(sessionId);
      // The voice path does not pass through the ordinary send() function;
      // seed the same question-derived title as soon as its first utterance
      // is durable, before the asynchronous model naming call completes.
      applyFallbackSessionTitle(sessionId, item.text);
      window.dispatchEvent(
        new CustomEvent("learngraph:session-started", {
          detail: { sessionId },
        }),
      );
      markSessionTouched(sessionId);
      armVoiceTitleRefetch(sessionId);
    };
    window.addEventListener("learngraph:voice-render", onVoiceTurnSettled);
    return () =>
      window.removeEventListener("learngraph:voice-render", onVoiceTurnSettled);
  }, [applyFallbackSessionTitle, armVoiceTitleRefetch, sessionId]);
  // 语音会话的自动命名触发点。
  //
  // 触发条件是"这个会话的首条用户消息就是语音回合"：文本回合有它自己的触发点
  // （`message.accepted`），两边都动手会为同一个会话各付一次模型调用。
  useEffect(() => {
    if (sessionId === "new" || !voiceTitlePendingRef.current.has(sessionId))
      return;
    if (!history.isSuccess) return;
    const firstUser = (history.data ?? []).find(
      (message) => message.role === "user" && message.session_id === sessionId,
    );
    // 还没落库：等 `armVoiceTitleRefetch` 补的那几次重取。
    if (!firstUser) return;
    // 尾巴窗口里的"第一条"不一定真的是首条：只有从时间线头部开始的窗口才认得出首条。
    // 认错了后端会以 source_message_id 不符拒掉，那是一次白付的模型调用。
    if (historyHasMoreBefore) return;
    voiceTitlePendingRef.current.delete(sessionId);
    if (!currentSession || !isVoiceTrace(firstUser.provider_trace)) return;
    // The persisted draft may already carry the deterministic question prefix.
    // Treat that one value as still pending model naming, but never touch an
    // unrelated title that the user (or another client) set manually.
    const questionFallbackTitle = fallbackSessionTitle(firstUser.content);
    const currentTitleIsEligible =
      isDefaultDraftTitle(currentSession.title) ||
      isQuestionFallbackTitle(currentSession.title, firstUser.content);
    if (!currentTitleIsEligible) return;
    const expectedTitle = questionFallbackTitle || currentSession.title;
    if (voiceTitleRequestedRef.current.has(sessionId)) return;
    voiceTitleRequestedRef.current.add(sessionId);
    // 模型沿用设置里的自动命名模型；没配就沿用这通话用的那个（与文本路径
    // 回退到本次请求模型同构），两个都没有时交给后端的工作区默认模型。
    // 快照在这里现取：把它写进依赖数组会让这个 effect 跟着每一次音量
    // 跳动重跑，而它真正关心的只有"哪条消息是首条"。
    const call = voiceSessionController.getSnapshot();
    const callModel = call.sessionId === sessionId ? call : null;
    void autoTitleSession(sessionId, {
      source_message_id: firstUser.id,
      expected_title: expectedTitle,
      provider_id: autoTitleModel.provider_id ?? callModel?.providerId ?? undefined,
      model_id: autoTitleModel.model_id ?? callModel?.modelId ?? undefined,
    })
      .then(applyGeneratedSessionTitle)
      .catch((error: unknown) => {
        if (
          error instanceof ApiError &&
          error.code === "session_title_changed"
        ) {
          void queryClient.invalidateQueries({
            queryKey: workspaceQueryKey(workspaceId, "sessions"),
          });
          return;
        }
        // 通话中弹一句"命名失败"只会打断用户，而后果（标题保持默认、可以手动改）
        // 与文本路径失败时一样；这里不额外打扰。
      });
  }, [
    applyGeneratedSessionTitle,
    autoTitleModel,
    currentSession,
    history.data,
    history.isSuccess,
    historyHasMoreBefore,
    queryClient,
    sessionId,
    workspaceId,
  ]);
  const suggestedPromptsModel = useMemo(
    () =>
      readChatFeatureModelSetting(
        settings.data,
        CHAT_SUGGESTED_PROMPTS_MODEL_SETTING_KEY,
      ),
    [settings.data],
  );
  const dictationCleanupModel = useMemo(
    () =>
      readChatFeatureModelSetting(
        settings.data,
        CHAT_DICTATION_CLEANUP_MODEL_SETTING_KEY,
      ),
    [settings.data],
  );
  const asrLanguage = readAsrLanguage(settings.data);
  const asrHotwords = readAsrHotwords(settings.data);
  const asrVadMode = readAsrVadMode(settings.data);
  const asrVadAdaptive = isAsrVadAdaptive(settings.data);
  const asrLanguageLabel =
    asrLanguage === "auto"
      ? translateUi("语音 · 自动", "Voice · Auto")
      : asrLanguage === "zh-CN"
        ? translateUi("语音 · 中文", "Voice · Chinese")
        : asrLanguage === "en-US"
          ? translateUi("语音 · 英文", "Voice · English")
          : translateUi("语音 · {v0}", "Voice · {v0}", { v0: String(asrLanguage) });
  const saveAsrHotwords = useMutation({
    mutationFn: (hotwords: AsrHotword[]) =>
      updateSetting(CHAT_ASR_HOTWORDS_SETTING_KEY, hotwords),
    onError: (error) => toast.error(error),
    onSuccess: (setting) => {
      queryClient.setQueryData<WorkspaceSetting[]>(
        workspaceQueryKey(workspaceId, "settings"),
        (current) => [
          ...(current ?? []).filter((item) => item.key !== setting.key),
          setting,
        ],
      );
      toast.success(translateUi("ASR 热词表已更新", "ASR vocabulary updated"));
    },
  });
  const saveDictatedHotwords = useCallback(() => {
    const session = dictationCleanupSessionRef.current;
    const text = [session?.pending, session?.cleaned].filter(Boolean).join(" ");
    const candidates = extractHotwordCandidates(text, asrHotwords);
    if (!candidates.length) {
      toast.message(translateUi("本次听写没有新的可存热词", "No new vocabulary to save from this dictation"), {
        description: translateUi("热词用于提升术语/人名/代码标识符的识别率", "Vocabulary improves recognition of terms, names and code identifiers"),
      });
      return;
    }
    saveAsrHotwords.mutate([
      ...asrHotwords,
      ...candidates.map((text) => ({ text })),
    ]);
  }, [asrHotwords, saveAsrHotwords, uiLocale()]);
  const dictationOptions = <DictationOptions
    languageLabel={asrLanguageLabel}
    onSaveVocabulary={dictationCleanupSessionRef.current?.pending || dictationCleanupSessionRef.current?.cleaned ? saveDictatedHotwords : undefined}
    saving={saveAsrHotwords.isPending}
  />;
  // 全双工语音模式是一通「通话」：画布里不该再出现「接下来可以问」这种需要点选
  // 才能继续的提示卡，也不该为它去读/生成提示（失败提示由右上角 toast 承担）。
  // `!voiceBlocksComposer` 只覆盖通话进行中，挂断后会立刻复原——所以真正的口径放在
  // 锚点上：语音回合的回答永不充当锚点（`!suggestionAnchorIsVoice`）。通话结束后提示
  // 不会自己回来，直到用户在输入框里发出一轮文本回合。
  //
  // 空会话的开场问题单独从授权记忆生成，不创建会话或持久化回合批次。
  const canPrepareSuggestedPrompts = Boolean(
    !acpSession.isActive &&
      !acpSession.bindingPending &&
      !goalMode &&
      !imChannel &&
      !voiceBlocksComposer &&
      !suggestionAnchorIsVoice &&
      !isEmptySession &&
      settings.isSuccess &&
      suggestedPromptsEnabled &&
      sessions.isSuccess &&
      currentSession &&
      history.isSuccess &&
      sessionId !== "new" &&
      !sessionIsClosed &&
      status === "ready" &&
      suggestionAnchor !== undefined,
  );
  const suggestionAnchorVersions = useQuery({
    queryKey: workspaceQueryKey(
      workspaceId,
      "message-versions",
      suggestionAnchor?.session_id ?? sessionId,
      suggestionAnchor?.id ?? null,
    ),
    queryFn: () =>
      listMessageVersions(suggestionAnchor!.session_id, suggestionAnchor!.id),
    enabled: Boolean(
      canPrepareSuggestedPrompts &&
        suggestionAnchor &&
        !acpSession.isActive &&
        !acpSession.bindingPending &&
        !suggestionAnchor.id.startsWith("acp-"),
    ),
    retry: false,
  });
  const suggestionAnchorVersion =
    suggestionAnchor === null
      ? null
      : suggestionAnchorVersions.data?.find(
          (version) =>
            version.version === suggestionAnchor?.version &&
            version.status === "completed",
        );
  const expectedSuggestionAnchorId = suggestionAnchor?.id ?? null;
  const expectedSuggestionAnchorVersionId = suggestionAnchorVersion?.id ?? null;
  const suggestionAnchorReady = Boolean(
    suggestionAnchor === null || suggestionAnchorVersion,
  );
  const suggestionAnchorError = Boolean(
    suggestionAnchor &&
      (suggestionAnchorVersions.isError ||
        (suggestionAnchorVersions.isSuccess && !suggestionAnchorVersion)),
  );
  const canReadSuggestedPrompts = Boolean(
    canPrepareSuggestedPrompts && suggestionAnchorReady,
  );
  const suggestionQueryContext = [
    sessionId,
    completedMessageFingerprint,
    suggestionAnchor?.id ?? null,
    suggestionAnchor?.version ?? 0,
    expectedSuggestionAnchorVersionId,
    activeModelProvider?.id ?? null,
    selectedModel?.id ?? null,
  ] as const;
  const persistedSuggestedPrompts = useQuery({
    queryKey: workspaceQueryKey(
      workspaceId,
      "suggested-prompts",
      "persisted",
      ...suggestionQueryContext,
    ),
    queryFn: async ({ signal }) =>
      (await getSessionSuggestedPrompts(sessionId, { signal })) ?? null,
    enabled: canReadSuggestedPrompts,
    retry: false,
  });
  const persistedSuggestionBatch =
    persistedSuggestedPrompts.data?.session_id === sessionId &&
    persistedSuggestedPrompts.data.anchor_message_id ===
      expectedSuggestionAnchorId &&
    persistedSuggestedPrompts.data.anchor_message_version_id ===
      expectedSuggestionAnchorVersionId
      ? persistedSuggestedPrompts.data
      : undefined;
  const remoteSuggestionProviderAvailable = Boolean(
    activeModelProvider?.id && selectedModel?.id && selectedModel.remote,
  );
  const suggestionProviderPending = Boolean(
    providers.isPending ||
      (activeModelProvider &&
        (discoveredModels?.isPending ||
          (modelOptions.length > 0 && !selectedModel))),
  );
  const suggestionProviderError = Boolean(
    providers.isError ||
      (!remoteSuggestionProviderAvailable && discoveredModels?.isError),
  );
  const canGenerateSuggestedPrompts = Boolean(
    canReadSuggestedPrompts &&
      persistedSuggestedPrompts.isSuccess &&
      !persistedSuggestionBatch &&
      remoteSuggestionProviderAvailable,
  );
  const generatedSuggestedPrompts = useQuery({
    queryKey: workspaceQueryKey(
      workspaceId,
      "suggested-prompts",
      "generated",
      ...suggestionQueryContext,
      suggestedPromptsModel.provider_id,
      suggestedPromptsModel.model_id,
    ),
    queryFn: ({ signal }) =>
      generateSessionSuggestedPrompts(
        sessionId,
        {
          anchor_message_id: suggestionAnchor?.id ?? null,
          anchor_message_version_id: expectedSuggestionAnchorVersionId,
          provider_id:
            suggestedPromptsModel.provider_id ?? activeModelProvider!.id,
          model_id: suggestedPromptsModel.model_id ?? selectedModel!.id,
          count: 2,
        },
        { signal },
      ),
    enabled: canGenerateSuggestedPrompts,
    retry: false,
    staleTime: Number.POSITIVE_INFINITY,
  });
  const generatedSuggestionBatch =
    generatedSuggestedPrompts.data?.session_id === sessionId &&
    generatedSuggestedPrompts.data.anchor_message_id ===
      expectedSuggestionAnchorId &&
    generatedSuggestedPrompts.data.anchor_message_version_id ===
      expectedSuggestionAnchorVersionId
      ? generatedSuggestedPrompts.data
      : undefined;
  const promptSuggestions =
    (generatedSuggestionBatch ?? persistedSuggestionBatch)?.prompts ?? [];
  const suggestionAnchorPending = Boolean(
    suggestionAnchor !== null &&
      (suggestionAnchorVersions.isPending || suggestionAnchorVersions.isFetching),
  );
  const persistedSuggestionPending = Boolean(
    canReadSuggestedPrompts &&
      (persistedSuggestedPrompts.isPending ||
        persistedSuggestedPrompts.isFetching ||
        (!persistedSuggestionBatch &&
          !persistedSuggestedPrompts.isError &&
          (suggestionProviderPending ||
            (canGenerateSuggestedPrompts &&
              (generatedSuggestedPrompts.isPending ||
                generatedSuggestedPrompts.isFetching))))),
  );
  const suggestedPromptsPending = Boolean(
    canPrepareSuggestedPrompts &&
      (suggestionAnchorPending || persistedSuggestionPending),
  );
  const suggestedPromptsError = shouldShowSuggestedPromptError({
    canPrepare: canPrepareSuggestedPrompts,
    canRead: canReadSuggestedPrompts,
    anchorError: suggestionAnchorError,
    persistedReadError: persistedSuggestedPrompts.isError,
    hasPersistedBatch: Boolean(persistedSuggestionBatch),
    providerError: suggestionProviderError,
    canGenerate: canGenerateSuggestedPrompts,
    generationError: generatedSuggestedPrompts.isError,
  });
  const suggestedPromptsUnavailable = Boolean(
    canReadSuggestedPrompts &&
      persistedSuggestedPrompts.isSuccess &&
      !persistedSuggestionBatch &&
      !suggestionProviderPending &&
      !suggestionProviderError &&
      !remoteSuggestionProviderAvailable,
  );
  const retrySuggestedPrompts = useCallback(() => {
    if (suggestionAnchorError) {
      void suggestionAnchorVersions.refetch();
    } else if (persistedSuggestedPrompts.isError) {
      void persistedSuggestedPrompts.refetch();
    } else if (providers.isError) {
      void providers.refetch();
    } else if (
      !remoteSuggestionProviderAvailable &&
      discoveredModels?.isError
    ) {
      void discoveredModels?.refetch();
    } else {
      void generatedSuggestedPrompts.refetch();
    }
  }, [
    discoveredModels,
    generatedSuggestedPrompts,
    persistedSuggestedPrompts,
    providers,
    remoteSuggestionProviderAvailable,
    suggestionAnchorError,
    suggestionAnchorVersions,
  ]);
  const suggestedPromptFailureKey =
    suggestedPromptsError && !suggestedPromptsPending
      ? [
          sessionId,
          expectedSuggestionAnchorId ?? "",
          expectedSuggestionAnchorVersionId ?? "",
          generatedSuggestedPrompts.isError ? "generation" : "read",
          generatedSuggestedPrompts.failureCount,
        ].join(":")
      : "";
  const suggestedPromptFailureNoticeRef = useRef("");
  useEffect(() => {
    if (!suggestedPromptFailureKey) {
      suggestedPromptFailureNoticeRef.current = "";
      return;
    }
    if (suggestedPromptFailureNoticeRef.current === suggestedPromptFailureKey) {
      return;
    }
    suggestedPromptFailureNoticeRef.current = suggestedPromptFailureKey;
    toast.error(translateUi("问题提示生成失败", "Failed to generate suggested questions"), {
      description: translateUi("推荐问题暂时不可用，请稍后重试。", "Suggested questions are unavailable. Please try again later."),
      action: {
        label: translateUi("重试", "Retry"),
        onClick: retrySuggestedPrompts,
      },
    });
  }, [retrySuggestedPrompts, suggestedPromptFailureKey]);
  // A failed suggestion request is toast-only; do not leave an empty error card in the canvas.
  const showSuggestedPromptState =
    canPrepareSuggestedPrompts &&
    (suggestedPromptsPending ||
      suggestedPromptsUnavailable ||
      promptSuggestions.length > 0);
  const graphTitle = currentSession?.graph_id
    ? graphs.data?.find((graph) => graph.id === currentSession.graph_id)?.title
    : undefined;
  const firstLocalUserMessageId = useMemo(
    () =>
      messages.find(
        (message) =>
          message.session_id === sessionId && message.role === "user",
      )?.id,
    [messages, sessionId],
  );
  const rememberCreatedSession = useCallback(
    (session: Session) => {
      // Seed the new session with the LIVE composer selection. This matters
      // when a session is created mid-send (goal mode): the user already picked
      // 智能体 + a real provider/model, and seeding workspace defaults here
      // would wipe that selection once the chat route hydrates — forcing the
      // mode back to 思考 and leaving selectedModel empty for the next send
      // (e.g. submitting the goal-clarification answer card).
      if (!hasSessionComposerPrefs(session.id)) {
        setSessionComposerPrefs(session.id, {
          responseMode,
          thinkingMode,
          searchRoute,
          generationMode,
          requireStreamSvg,
          providerId: selectedProviderId || undefined,
          modelId: selectedModelId || undefined,
          imageProviderId: selectedImageProviderId || undefined,
          imageModelId: selectedImageModelId || undefined,
        });
      }
      queryClient.setQueryData<Session[]>(workspaceQueryKey(workspaceId, "sessions"), (current) => [
        session,
        ...(current ?? []).filter((item) => item.id !== session.id),
      ]);
      window.dispatchEvent(
        new CustomEvent("learngraph:session-created", { detail: { session } }),
      );
    },
    [
      generationMode,
      queryClient,
      requireStreamSvg,
      responseMode,
      effectiveAgentMode,
      searchRoute,
      selectedImageModelId,
      selectedImageProviderId,
      selectedModelId,
      selectedProviderId,
      thinkingMode,
      workspaceId,
    ],
  );
  // Opening a blank canvas never creates a server record. Commit only when
  // sending content or explicitly starting a voice interaction.
  const ensureDraftSession = useCallback((traceId?: string): Promise<Session> => {
    const scope = `${draftSessionScope(workspaceId, draftProjectId)}:${goalMode ? "goal" : "chat"}`;
    const existing = draftSessionCreationRef.current;
    if (existing?.scope === scope) return existing.promise;
    const promise = getOrCreateDraftSession(scope, async () => {
      const projects = draftProjectId
        ? await queryClient.fetchQuery({
            queryKey: workspaceQueryKey(workspaceId, "projects"),
            queryFn: () => listProjects(true),
            staleTime: 30_000,
          })
        : [];
      const project = projects.find((item) => item.id === draftProjectId);
      if (draftProjectId && (!project || project.status === "archived")) {
        throw new Error(translateUi("文件夹不存在或已归档，请重新选择文件夹。", "This folder does not exist or is archived. Choose another folder."));
      }
      const initialNode = learningNodeRef.current;
      const session = await createSession(
        {
          memory_enabled: true,
          title: goalMode ? translateUi("目标调研", "Goal research") : translateUi("新会话", "New chat"),
          project_id: project?.id ?? null,
          goal_id: project?.primary_goal_id ?? null,
          graph_id: initialNode?.graphId ?? project?.primary_graph_id ?? null,
          current_node_id: initialNode?.nodeId ?? null,
        },
        { headers: { "Idempotency-Key": getDraftSessionCreationKey(scope), ...(traceId ? { "X-Chat-Trace": traceId } : {}) } },
      );
      setDraftSessionId(session.id, session.project_id ?? null);
      return session;
    });
    const attempt = { scope, promise };
    draftSessionCreationRef.current = attempt;
    void promise.catch(() => {
      if (draftSessionCreationRef.current === attempt) {
        draftSessionCreationRef.current = null;
      }
    });
    return promise;
  }, [draftProjectId, goalMode, queryClient, workspaceId, uiLocale()]);

  useEffect(() => {
    if (sessionId !== "new" || !voiceModeOpen) return;
    let cancelled = false;
    void ensureDraftSession().then((session) => {
      if (cancelled) return;
      rememberCreatedSession(session);
      promoteComposerScope(conversationResetKey, `${workspaceId}:${session.id}`, session.id);
      preserveDraftForSessionRef.current = session.id;
      navigate(`/w/${workspaceId}/chat/${session.id}`, { replace: true });
    }).catch((error: unknown) => {
      if (cancelled) return;
      setVoiceModeOpen(false);
      toast.error(error instanceof Error ? error : translateUi("无法开始语音会话", "Unable to start voice conversation"));
    });
    return () => { cancelled = true; };
  }, [ensureDraftSession, navigate, rememberCreatedSession, sessionId, voiceModeOpen, workspaceId, conversationResetKey]);

  const completeGoalSetup = useCallback(
    async ({ goal, graph }: { goal: Goal; graph: Graph }) => {
      try {
        const canReuseCurrentSession = Boolean(
          sessionId !== "new" &&
            currentSession?.status === "active" &&
            !currentSession.goal_id &&
            !currentSession.graph_id,
        );
        const learningSession = canReuseCurrentSession
          ? await updateSession(sessionId, {
              goal_id: goal.id,
              graph_id: graph.id,
              title: goal.title,
            })
          : await createSession({
              goal_id: goal.id,
              graph_id: graph.id,
              memory_enabled: true,
              title: goal.title,
            });
        if (canReuseCurrentSession) {
          queryClient.setQueryData<Session[]>(workspaceQueryKey(workspaceId, "sessions"), (current) =>
            current
              ? current.map((item) =>
                  item.id === learningSession.id ? learningSession : item,
                )
              : [learningSession],
          );
        } else {
          rememberCreatedSession(learningSession);
        }
        setLocalMessages([]);
        setPendingFiles([]);
        setComposerText("");
        // Goal published: this session's setup is done, so it must not
        // auto-restore goal mode or its capture draft on later visits.
        clearSessionGoalMode(workspaceId, sessionId);
        clearSessionGoalDraft(workspaceId, sessionId);
        navigate(`/w/${workspaceId}/chat/${learningSession.id}`, {
          replace: true,
        });
        toast.success(translateUi("目标图谱已发布，已进入学习会话。", "Goal graph published. Learning conversation started."));
      } catch (error) {
        toast.error(
          translateUi("图谱已发布，但学习会话创建失败：{v0}", "Graph published, but learning conversation creation failed: {v0}", { v0: String(error instanceof Error ? error.message : translateUi("未知错误", "Unknown error")) }),
        );
        navigate(`/w/${workspaceId}/graphs/${graph.id}`, { replace: true });
      }
    },
    [
      currentSession,
      navigate,
      queryClient,
      setLocalMessages,
      rememberCreatedSession,
      sessionId,
      workspaceId,
     setPendingFiles, setComposerText, uiLocale()],
  );
  ensureACPSessionIdRef.current = async () => {
    const created = await ensureDraftSession();
    rememberCreatedSession(created);
    if (sessionId === "new") {
      navigate(`/w/${workspaceId}/chat/${created.id}`, { replace: true });
    }
    return created.id;
  };
  const goalFlow = useGoalSetupFlow({
    enabled: goalMode,
    onPublished: completeGoalSetup,
    scopeKey: conversationResetKey,
    workspaceId,
    // Reuse the chat-selected provider/model/thinking so the wizard and the
    // unified Agent chat never disagree about which model is in use.
    providerId: activeModelProvider?.id ?? null,
    modelId: selectedModel?.id ?? null,
    thinkingMode: effectiveThinkingMode,
    // 极速/思考 both stream the graph root-first; 极速 keeps thinking off and
    // produces fewer batches, 思考 allows the provider thinking budget.
    graphMode: responseMode === "fast" ? "fast" : "thinking",
    // 智能体模式下右侧图谱预览由会话消息驱动，关闭向导自身的广播以免覆盖。
    previewEnabled: !effectiveAgentMode,
    // 会话切换保留向导进度；手动点「目标」退出则丢弃进度，下次重新开始。
    preserveOnDisable: !goalModeExitedManuallyRef.current,
  });
  // Keep the capture-stage composer text in the per-session goal state so a
  // session switch away and back restores exactly what the user was typing.
  useEffect(() => {
    if (
      !persistedGoalMode ||
      goalFlow.stage !== "capture" ||
      !composerText.trim()
    ) {
      return;
    }
    setSessionGoalDraft(workspaceId, sessionId, composerText);
  }, [composerText, goalFlow.stage, persistedGoalMode, sessionId, workspaceId]);

  // Once the capture is submitted (or the wizard advances), the draft lives in
  // the flow state — no longer needed as a standalone capture draft.
  useEffect(() => {
    if (goalMode && goalFlow.stage !== "capture") {
      clearSessionGoalDraft(workspaceId, sessionId);
    }
  }, [goalFlow.stage, goalMode, sessionId, workspaceId]);

  // Restore the capture draft after the wizard returns to the capture stage
  // (e.g. session switch back). Guarded by the latch ref so deleting the text
  // within the same session does not resurrect it.
  useEffect(() => {
    if (!persistedGoalMode || goalFlow.stage !== "capture" || composerText) return;
    const scope = `${workspaceId}:${sessionId}`;
    if (goalDraftRestoredScopeRef.current === scope) return;
    goalDraftRestoredScopeRef.current = scope;
    const draft = getSessionGoalDraft(workspaceId, sessionId);
    if (draft) setComposerText(draft);
  }, [composerText, goalFlow.stage, persistedGoalMode, sessionId, workspaceId, setComposerText]);

  // Subscribe to right-rail reader selection actions (解释 / 提问 / 引用到对话).
  useEffect(() => {
    return workspaceContextBridge.subscribeQuickAsk((req) => {
      const page = typeof req.location?.page === "number" ? translateUi("（第 {v0} 页）", " (page {v0})", { v0: String(req.location.page) }) : "";
      if (req.action === "explain") {
        setComposerText(translateUi("请结合上下文解释「{v0}」{v1}中的这段内容：\n> {v2}", "Explain this passage from “{v0}”{v1} in context:\n> {v2}", { v0: String(req.title), v1: String(page), v2: String(req.selectedText) }));
      } else if (req.action === "ask") {
        setComposerText(translateUi("关于「{v0}」{v1}选中的内容，我想问：", "About the selected passage from “{v0}”{v1}, I would like to ask: ", { v0: String(req.title), v1: String(page) }));
      }
      const textarea = document.querySelector<HTMLTextAreaElement>(".chat-composer__textarea");
      textarea?.focus();
    });
  }, [setComposerText]);

  // 智能体模式：把会话消息里的 create 图谱提案实时同步到右侧「目标图谱预览」，
  // 提案待审核 → reviewing；确认后（状态为 confirmed）→ approved（通过审核）。
  useEffect(() => {
    if (!persistedGoalMode || !effectiveAgentMode) return;
    const proposalParts = messages.flatMap((message) =>
      (message.parts ?? []).map((part) => ({ part, message })),
    );
    const latest = [...proposalParts]
      .reverse()
      .find(
        ({ part }) =>
          part.type === "component" &&
          part.data?.component_type === "graph_update_proposal",
      );
    const props = latest?.part.data?.props as
      | {
          mode?: string;
          status?: string;
          title?: string;
          nodes?: Array<{
            id?: string;
            ref?: string;
            node_id?: string | null;
            label: string;
            description?: string;
            node_type?: string;
          }>;
          edges?: Array<{
            source_ref?: string;
            target_ref?: string;
            relation?: string;
          }>;
        }
      | undefined;
    if (!props || props.mode !== "create") {
      if (messages.some((message) => message.role === "assistant" && (
        message.content.trim() || message.parts.some((part) => part.type === "component" || (part.type === "text" && part.content?.trim()))
      ))) {
        window.dispatchEvent(new CustomEvent("learngraph:goal-graph-preview", {
          detail: { scopeKey: conversationResetKey, phase: "clarifying", graphNodes: [], graphEdges: [] },
        }));
      }
      return;
    }
    const refToId = new Map(
      (props.nodes ?? []).map((node) => [
        node.ref,
        node.node_id || node.ref || node.id,
      ]),
    );
    window.dispatchEvent(
      new CustomEvent("learngraph:goal-graph-preview", {
        detail: {
          scopeKey: conversationResetKey,
          submittedPrompt: "",
          title: props.title,
          answers: [],
          questionCount: 0,
          phase:
            props.status === "confirmed"
              ? "approved"
              : props.status === "proposed"
                ? "reviewing"
                : "draft",
          graphNodes: (props.nodes ?? []).map((node) => ({
            id: node.node_id || node.ref || node.id,
            label: node.label,
            description: node.description ?? "",
            node_type: node.node_type ?? "concept",
          })),
          graphEdges: (props.edges ?? []).map((edge, index) => ({
            id: `proposal-edge-${index}`,
            source_node_id:
              refToId.get(edge.source_ref ?? "") ?? edge.source_ref ?? "",
            target_node_id:
              refToId.get(edge.target_ref ?? "") ?? edge.target_ref ?? "",
            relation: edge.relation ?? "related",
          })),
        },
      }),
    );
  }, [conversationResetKey, persistedGoalMode, messages, effectiveAgentMode]);
  const closeSessionMutation = useMutation({
    mutationFn: () => {
      if (!currentSession || sessionId === "new") {
        throw new Error(translateUi("请先创建学习会话后再结束并复盘。", "Create a learning conversation before ending it for review."));
      }
      return closeSession(currentSession.id);
    },
    onSuccess: async (closedSession) => {
      queryClient.setQueryData<Session[]>(workspaceQueryKey(workspaceId, "sessions"), (current) =>
        current
          ? current.map((item) =>
              item.id === closedSession.id ? closedSession : item,
            )
          : [closedSession],
      );
      setCloseDialogOpen(false);
      await Promise.all([
        scheduleSessionRefresh(queryClient, workspaceId),
        // The session is closed — evict its message history and per-message
        // derived caches rather than just marking them stale. invalidate keeps
        // the (potentially large) cached message array resident; remove drops
        // it so a closed session stops holding memory, while re-opening simply
        // re-fetches. removeQueries returns void; wrap so Promise.all is uniform.
        Promise.resolve(
          queryClient.removeQueries({ queryKey: workspaceQueryKey(workspaceId, "messages", closedSession.id) }),
        ),
        Promise.resolve(
          queryClient.removeQueries({
            queryKey: workspaceQueryKey(workspaceId, "message-versions", closedSession.id),
          }),
        ),
        Promise.resolve(
          queryClient.removeQueries({
            queryKey: workspaceQueryKey(workspaceId, "message-snapshot", closedSession.id),
          }),
        ),
        queryClient.invalidateQueries({ queryKey: workspaceQueryKey(workspaceId, "evidence") }),
        queryClient.invalidateQueries({ queryKey: workspaceQueryKey(workspaceId, "mastery") }),
        queryClient.invalidateQueries({
          queryKey: workspaceQueryKey(workspaceId, "mastery-review-jobs"),
        }),
        queryClient.invalidateQueries({
          queryKey: workspaceQueryKey(workspaceId, "mastery-session-states"),
        }),
        queryClient.invalidateQueries({
          queryKey: workspaceQueryKey(workspaceId, "mastery-schedules"),
        }),
        queryClient.invalidateQueries({ queryKey: workspaceQueryKey(workspaceId, "dashboard") }),
        closedSession.goal_id
          ? queryClient.invalidateQueries({
              queryKey: workspaceQueryKey(workspaceId, "roadmap", closedSession.goal_id),
            })
          : Promise.resolve(),
      ]);
      toast.success(translateUi("学习会话已结束，复盘已触发", "Learning conversation ended and review started"), { scope: `${workspaceId}:${closedSession.id}`, context: closedSession.title });
    },
    onError: (error) =>
      toast.error(
        error instanceof Error ? error.message : translateUi("结束学习失败，请稍后重试。", "Failed to end learning. Please try again later."),
      ),
  });
  // Shared gate for the composer's mode/model trigger: the phone button, the
  // desktop pill, and the Ctrl+Shift+M shortcut all respect it.
  //
  // 有意不依赖 status：回复途中切换模式/模型只影响「下一条」请求。正在跑的
  // SSE 请求体在发送那一刻就按当时的 provider/model/思考力度构建完毕，事后改
  // state 不会回写到它，因此这里不再把入口灰掉（浅灰胶囊不再出现）。
  const modelTriggerDisabled =
    (!activeGenerationProvider && !acpSession.approvedAgents.length) ||
    acpSession.attaching || acpSession.detaching || acpSession.isStreaming ||
    sessionIsClosed ||
    closeSessionMutation.isPending ||
    goalFlow.busy;
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!event.ctrlKey || !event.shiftKey || event.altKey || event.metaKey) return;
      if (event.key.toLowerCase() !== "m") return;
      if (modelTriggerDisabled) return;
      event.preventDefault();
      setModelMenuOpen((open) => !open);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [modelTriggerDisabled]);
  useEffect(() => {
    window.dispatchEvent(
      new CustomEvent("learngraph:chat-header", {
        detail: {
          canClose:
            sessionId !== "new" &&
            Boolean(currentSession) &&
            !sessionIsClosed &&
            status !== "streaming" &&
            status !== "submitted" &&
            !closeSessionMutation.isPending,
          goalBound: Boolean(currentSession?.goal_id),
          graphTitle,
          learningNodeActive: Boolean(learningNode),
          learningNodeLabel: learningNode?.nodeLabel,
          modelConnected: Boolean(activeGenerationProvider),
          sessionClosed: sessionIsClosed,
          sessionTitle: currentSession?.title ?? translateUi("新会话", "New chat"),
          runtimeStats: isPhoneLayout && statsAvailable ? {
            sessionId,
            workspaceId,
            open: () => setStatsSheetSession(sessionId),
          } : undefined,
        },
      }),
    );
  }, [
    activeGenerationProvider,
    closeSessionMutation.isPending,
    currentSession,
    graphTitle,
    learningNode,
    sessionId,
    sessionIsClosed,
    status,
    isPhoneLayout,
    statsAvailable,
    workspaceId,
  ]);
  useEffect(() => {
    setStatsSheetSession(null);
  }, [sessionId, workspaceId, isPhoneLayout, statsAvailable]);
  useEffect(() => {
    const requestClose = () => {
      if (
        sessionId !== "new" &&
        currentSession &&
        !sessionIsClosed &&
        status !== "streaming" &&
        status !== "submitted" &&
        !closeSessionMutation.isPending
      ) {
        setCloseDialogOpen(true);
      }
    };
    window.addEventListener("learngraph:close-session-requested", requestClose);
    return () =>
      window.removeEventListener(
        "learngraph:close-session-requested",
        requestClose,
      );
  }, [
    closeSessionMutation.isPending,
    currentSession,
    sessionId,
    sessionIsClosed,
    status,
  ]);
  const userVersionNavigation = useCallback(
    (message: Message): MessageVersionNavigation | undefined => {
      const branchParentSessionId = currentSession?.parent_session_id;
      const branchSourceMessageId = currentSession?.source_message_id;
      const isEditedBranchRoot = Boolean(
        branchParentSessionId &&
        branchSourceMessageId &&
        message.session_id === sessionId &&
        message.id === firstLocalUserMessageId,
      );
      const sourceSessionId = isEditedBranchRoot
        ? branchParentSessionId!
        : message.session_id === sessionId
          ? sessionId
          : undefined;
      const sourceMessageId = isEditedBranchRoot
        ? branchSourceMessageId!
        : message.session_id === sessionId
          ? message.id
          : undefined;
      if (!sourceSessionId || !sourceMessageId) return undefined;
      if (sessions.hasMoreRelated) return undefined;
      const branchSessionIds = (sessions.data ?? [])
        .filter(
          (session) =>
            session.parent_session_id === sourceSessionId &&
            session.source_message_id === sourceMessageId,
        )
        .sort((left, right) => left.created_at.localeCompare(right.created_at))
        .map((session) => session.id);
      const sessionIds = [sourceSessionId, ...branchSessionIds];
      const currentIndex = sessionIds.indexOf(sessionId);
      if (sessionIds.length <= 1 || currentIndex < 0) return undefined;
      return {
        currentIndex,
        total: sessionIds.length,
        onPrevious: () =>
          navigate(`/w/${workspaceId}/chat/${sessionIds[currentIndex - 1]}`),
        onNext: () =>
          navigate(`/w/${workspaceId}/chat/${sessionIds[currentIndex + 1]}`),
      };
    },
    [
      currentSession?.parent_session_id,
      currentSession?.source_message_id,
      firstLocalUserMessageId,
      navigate,
      sessionId,
      sessions.data,
      sessions.hasMoreRelated,
      workspaceId,
    ],
  );

  const send = useCallback(
    async (
      contentValue: string,
      options: {
        submittedAt?: number;
        fileIds?: string[];
        attachmentFiles?: FileRecord[];
        graphAction?: GraphAction;
        generationMode?: GenerationMode;
        requireStreamSvg?: boolean;
        imageProviderId?: string;
        imageModelId?: string;
        imageSize?: ImageSize;
        sourceFileIds?: string[];
        claim?: PendingSendDraft["claim"];
        selectionContext?: MessageSelectionContext | null;
        uiAction?: MessageCreateRequest["ui_action"];
        stickers?: Sticker[];
        /** Code trainer sends source for model analysis without server tools. */
        analysisOnly?: boolean;
      } = {},
    ) => {
      if (viewingComposerScopeRef.current !== conversationResetKey || stopState.phase !== "idle") return;
      const stickers = options.stickers ?? [];
      const content = contentValue.trim() || (stickers.length ? "[表情]" : "");
      if (!content) return;
      // Voice mode owns the turn. Any other entry into send() — the selection
      // menu, learngraph:compose, a route prompt, a retry or the pending-send
      // queue — would start a second answer over SSE for the question the audio
      // pipeline is already answering. The voice path uses sendText() and never
      // routes through here.
      //
      // The exception is a degraded call: once ASR is gone the audio path cannot
      // carry a question at all, so refusing text would leave the user with no
      // way to be understood. Transcript and tasks stay persisted either way.
      if (voiceModeOpen && !voiceTextFallback) {
        toast.message(translateUi("语音模式下无法发起普通对话请求，请先退出语音模式。", "Exit voice mode before sending a regular chat request."));
        return;
      }
      if (longGoalActive) {
        showComposerNotice(translateUi("请先暂停长程任务，再发送新的消息。", "Pause the long-running task before sending a new message."));
        return;
      }
      // Concurrent sessions: only block while THIS session is generating.
      if (isSessionStreaming(sessionId)) return;
      if (
        (status === "streaming" || status === "submitted") &&
        activeStreamSessionId.current === sessionId
      )
        return;
      if (closeSessionMutation.isPending) {
        // The confirm button and persistent inline status already report pending.
        return;
      }
      if (sessionIsClosed) {
        showComposerNotice(translateUi("会话已结束，可创建分支或新会话继续学习。", "This conversation has ended. Create a branch or new chat to continue learning."));
        return;
      }
      const requestedGenerationMode = options.generationMode ?? generationMode;
      // Image retries can override the composer selection with an explicit
      // provider/model so switching models does not race React state updates.
      const overrideImageProvider =
        requestedGenerationMode === "image" && options.imageProviderId
          ? imageProviders.find(
              (provider) => provider.id === options.imageProviderId,
            )
          : undefined;
      const requestProvider =
        requestedGenerationMode === "image"
          ? overrideImageProvider ?? activeImageProvider
          : activeModelProvider;
      const requestModelId =
        requestedGenerationMode === "image"
          ? options.imageModelId ?? selectedImageModel?.id ?? ""
          : selectedModel?.id ?? "";
      if (!requestProvider || !requestModelId) {
        showComposerNotice(requestedGenerationMode === "image" ? translateUi("尚未配置绘图模型", "No image model configured") : translateUi("尚未配置对话模型", "No chat model configured"), { label: translateUi("配置模型", "Configure models"), onClick: configureModels });
        return;
      }
      if (requestedGenerationMode === "text" && !selectedModel?.remote) {
        showComposerNotice(translateUi("当前模型暂不可用，请选择其他模型。", "This model is unavailable. Select another model."), { label: translateUi("选择模型", "Select model"), onClick: () => setModelMenuOpen(true) });
        return;
      }
      const requestedGraphAction =
        requestedGenerationMode === "image"
          ? "none"
          : options.graphAction ?? graphAction;
      if (
        requestedGraphAction === "propose_create" &&
        !currentSession?.goal_id
      ) {
        showComposerNotice(translateUi("请先确认学习目标，再生成图谱提案。", "Confirm the learning goal before generating a graph proposal."));
        return;
      }
      if (
        requestedGraphAction === "propose_update" &&
        !currentSession?.graph_id
      ) {
        showComposerNotice(translateUi("请先绑定图谱，再生成增量提案。", "Link a graph before generating a change proposal."));
        return;
      }
      const stamp = Date.now();
      const traceId = createUuid();
      const start = options.submittedAt ?? performance.now();
      const operationId = latestOperationId.current + 1;
      latestOperationId.current = operationId;
      const user: Message = {
        id: `temp-user-${stamp}`,
        workspace_id: workspaceId,
        session_id: sessionId,
        parent_message_id: null,
        role: "user",
        version: 1,
        status: "completed",
        content,
        parts: [
          ...optimisticAttachmentParts(options.attachmentFiles ?? []),
          ...(content === "[表情]" && stickers.length ? [] : [{
            id: `temp-user-part-${stamp}`,
            type: "text" as const,
            status: "completed" as const,
            content,
          }]),
          ...stickers.map((sticker, index) => ({
            id: `temp-sticker-${stamp}-${index}`,
            type: "sticker" as const,
            status: "completed" as const,
            data: { sticker_id: sticker.id, asset_version: sticker.content_hash, alt: sticker.name },
          })),
        ],
        provider_trace: {
          // Repeated text is a new turn. Never reconcile it with history that
          // was already present when this send began.
          optimistic_after_message_id: history.data?.filter(
            item => item.session_id === sessionId && item.role === "user",
          ).at(-1)?.id ?? null,
        },
        created_at: new Date().toISOString(),
      };
      const assistant: Message = {
        id: `temp-assistant-${stamp}`,
        workspace_id: workspaceId,
        session_id: sessionId,
        parent_message_id: user.id,
        role: "assistant",
        version: 1,
        status: "streaming",
        content: "",
        parts:
          requestedGenerationMode === "image"
            ? [
                {
                  id: `temp-image-${stamp}`,
                  type: "image",
                  status: "pending",
                  data: {
                    optimistic: true,
                    title: options.sourceFileIds?.length
                      ? translateUi("正在编辑图片", "Editing image")
                      : translateUi("正在生成图片", "Generating image"),
                    aspect_ratio:
                      (options.imageSize ?? imageSize) === "auto"
                        ? "4 / 3"
                        : (options.imageSize ?? imageSize).replace("x", " / "),
                  },
                },
              ]
            : [
                {
                  id: `temp-acknowledgement-${stamp}`,
                  type: "acknowledgement",
                  status: "pending",
                  content: "",
                },
              ],
        provider_trace: {},
        created_at: new Date().toISOString(),
      };
      beginStreamStats(assistant.id, stamp - (performance.now() - start), { traceId, start, marks: {} });
      markTurn(assistant.id, 'validated');
      setLocalMessages((current) => [...current, user, assistant]);
      // 只在发送时定位用户消息，后续生成沿用这个锚点。
      notifyUserTurnStarted(user.id);
      setSelectionMenu(null);
      setStreamConnectionNotice(null);
      setStatus("submitted");
      let targetSessionId = sessionId;
      let targetSession = currentSession;
      if (sessionId === "new") {
        try {
          markTurn(assistant.id, 'sessionStart');
          targetSession = await ensureDraftSession(traceId);
          markTurn(assistant.id, 'sessionReady');
          targetSessionId = targetSession.id;
          optimisticSessionId.current = targetSessionId;
          promotingDraftSessionIdRef.current = targetSessionId;
          promoteComposerScope(conversationResetKey, `${workspaceId}:${targetSessionId}`, targetSessionId);
          rememberCreatedSession(targetSession);
          // Let the router commit independently of the SSE state updates.
          // Keep rows on the visible draft until that commit; promoting them
          // inside the navigation transition lets urgent tokens keep rebasing
          // that same state while the canvas is still bound to /chat/new.
          navigate(
            `/w/${workspaceId}/chat/${targetSessionId}${goalMode ? "?mode=goal" : ""}`,
            { replace: true },
          );
        } catch (error) {
          setStatus("error");
          setLocalMessages((current) =>
            current.map((message) =>
              message.id === assistant.id
                ? {
                    ...message,
                    status: "failed",
                    parts: [
                      ...message.parts.map((part) => ({
                        ...part,
                        status: "failed" as const,
                      })),
                      {
                        id: `error-${stamp}`,
                        type: "error",
                        status: "failed",
                        content:
                          error instanceof Error
                            ? error.message
                            : translateUi("创建会话失败", "Failed to create conversation"),
                      },
                    ],
                  }
                : message,
            ),
          );
          toast.error(error instanceof Error ? error : translateUi("创建会话失败", "Failed to create conversation"));
          return;
        }
      }
      // Goal mode keeps its explicit "目标调研" workflow label.
      const shouldAutoTitle = Boolean(
        targetSession &&
          (targetSession.title === "新会话" ||
            targetSession.title === "新学习会话") &&
          (sessionId === "new" ||
            (history.isSuccess &&
              !messages.some(
                (message) =>
                  message.session_id === targetSessionId &&
                  message.role === "user",
              ))),
      );
      // Keep the generic draft title out of the sidebar while the model title
      // request is in flight. The backend persists the same prefix when it
      // accepts the first message; this local update removes the latency gap.
      const pendingQuestionTitle = shouldAutoTitle
        ? applyFallbackSessionTitle(targetSession!.id, content)
        : "";
      const autoTitleExpectedTitle =
        pendingQuestionTitle || targetSession?.title || translateUi("新会话", "New chat");
      const activeLearningNode =
        requestedGenerationMode === "text" ? learningNodeRef.current : undefined;
      // First user message graduates the empty draft into a normal sidebar session.
      clearDraftSessionId(targetSessionId);
      window.dispatchEvent(
        new CustomEvent("learngraph:session-started", {
          detail: { sessionId: targetSessionId },
        }),
      );
      markSessionTouched(targetSessionId);
      const controller = new AbortController();
      abortRef.current = controller;
      activeStreamSessionId.current = targetSessionId;
      registerSessionStream(targetSessionId, controller, null);
      markSessionRunning(targetSessionId, true);
      const isViewingStream = () =>
        viewingSessionIdRef.current === targetSessionId;
      const selectionContext = options.selectionContext
        ? {
            ...options.selectionContext,
            selected_text: options.selectionContext.selected_text.slice(0, 500),
            prefix: options.selectionContext.prefix.slice(-500),
            suffix: options.selectionContext.suffix.slice(0, 500),
          }
        : undefined;
      const effectiveSearchRoute = resolveNetworkSearchRoute(
        requestedGenerationMode === "image" || options.analysisOnly ? "disabled" : searchRoute,
        Boolean(selectedModel?.capabilities?.hosted_web_search ??
          requestProvider.capabilities.hosted_web_search),
        hasAuthorizedAgentSearchProvider,
      );
      const request: MessageCreateRequest = {
        queued_turn_token: options.claim?.token,
        content,
        sticker_ids: stickers.length ? stickers.map(sticker => sticker.id) : undefined,
        ui_action: options.uiAction,
        generation_mode: requestedGenerationMode,
        image_size:
          requestedGenerationMode === "image"
            ? options.imageSize ?? imageSize
            : "auto",
        source_file_ids:
          requestedGenerationMode === "image" ? options.sourceFileIds ?? [] : [],
        file_ids:
          requestedGenerationMode === "image" ? [] : options.fileIds ?? [],
        node_ids:
          requestedGenerationMode === "text"
            ? activeLearningNode?.nodeIds?.slice(0, 8) ??
              (activeLearningNode?.nodeId ? [activeLearningNode.nodeId] : [])
            : [],
        workspace_context:
          requestedGenerationMode === "text"
            ? workspaceContextBridge.buildFrozenSnapshot()
            : undefined,
        provider_id: requestProvider.id,
        model_id: requestModelId,
        thinking_mode:
          requestedGenerationMode === "image" ? "off" : effectiveThinkingMode,
        agent_mode:
          requestedGenerationMode === "text" && effectiveAgentMode && !options.analysisOnly,
        ...(requestedGenerationMode === "text" && (options.requireStreamSvg ?? requireStreamSvg)
          ? { require_stream_svg: true } : {}),
        goal_mode:
          requestedGenerationMode === "text" &&
          effectiveAgentMode &&
          !options.analysisOnly &&
          goalMode,
        // Agent mode no longer forces web_search just because a SearchProvider
        // exists. Network search follows the explicit searchRoute (and the
        // composer "联网" toggle), while agent tools still run without search.
        search_route: effectiveSearchRoute,
        web_search: effectiveSearchRoute !== "disabled",
        graph_action: requestedGraphAction,
        graph_id:
          requestedGraphAction === "propose_update"
            ? targetSession?.graph_id
            : undefined,
        selection_context:
          requestedGenerationMode === "text" ? selectionContext : undefined,
      };
      const idempotencyKey = options.claim ? `queued-turn:${options.claim.id}` : `chat-${createUuid()}`;
      const seenEventIds = new Set<string>();
      let lastEventId: string | undefined;
      let completed = false;
      let persistedAssistantId = "";
      let persistedUserId = "";
      let autoTitleRequested = false;
      let autoTitlePromise: Promise<void> | null = null;
      const markPersistedId = (localId: string, persistedId: string) => {
        optimisticRowKeys.current.set(persistedId, localId);
        setLocalMessages((current) =>
          current.map((message) =>
            message.id === localId
              ? {
                  ...message,
                  provider_trace: {
                    ...message.provider_trace,
                    optimistic_persisted_message_id: persistedId,
                  },
                }
              : message,
          ),
        );
      };
      const reconcilePersisted = async (statuses: readonly string[]) => {
        if (!persistedUserId || !persistedAssistantId)
          throw new Error(translateUi("服务端未返回完整的持久消息标识。", "The server did not return complete persistent message IDs."));
        const [persistedUser, persistedAssistant] = await Promise.all([
          confirmedSessionMessages(targetSessionId, persistedUserId, ["completed"]),
          confirmedSessionMessages(
            targetSessionId,
            persistedAssistantId,
            statuses,
          ),
        ]);
        queryClient.setQueryData<Message[]>(
          workspaceQueryKey(workspaceId, "messages", targetSessionId),
          (current) => [
            ...(current ?? []).filter(
              (message) =>
                message.id !== persistedUser.id &&
                message.id !== persistedAssistant.id,
            ),
            persistedUser,
            persistedAssistant,
          ],
        );
        if (optimisticSessionId.current === targetSessionId) {
          optimisticSessionId.current = null;
        }
        setLocalMessages((current) =>
          current.filter(
            (message) => message.id !== user.id && message.id !== assistant.id,
          ),
        );
        return persistedAssistant;
      };
      const retryPersistedReconciliation = () => {
        void (async () => {
          for (const delay of [250, 1_000, 3_000]) {
            await new Promise((resolve) => window.setTimeout(resolve, delay));
            try {
              await reconcilePersisted(TERMINAL_MESSAGE_STATUSES);
              if (isViewingStream()) setStatus("ready");
              return;
            } catch {
              // A later retry or normal query refresh can still reconcile it.
            }
          }
          void queryClient.invalidateQueries({
            queryKey: workspaceQueryKey(workspaceId, "messages", targetSessionId),
          });
        })();
      };
      // Always apply stream tokens into localMessages so returning to this
      // session mid-generation still shows the partial answer.
      const frameQueue = createStreamRenderQueue(
        (updates) =>
          setLocalMessages((current) =>
            current.map((message) =>
              message.id === assistant.id
                ? applyStreamUpdates(message, updates)
                : message,
            ),
          ),
        { isViewing: isViewingStream },
      );
      try {
        let consecutiveFailures = 0;
        let requestNumber = 0;
        while (!controller.signal.aborted) {
          let transientError: unknown;
          let terminalFailure = "";
          let receivedEventThisAttempt = false;
          try {
            markTurn(assistant.id, `dispatch${++requestNumber}`);
            for await (const event of streamSessionMessage(targetSessionId, request, {
              signal: controller.signal,
              seenEventIds,
              headers: {
                "Idempotency-Key": idempotencyKey,
                "X-Chat-Trace": traceId,
                ...(lastEventId ? { "Last-Event-ID": lastEventId } : {}),
              },
            })) {
              if (!receivedEventThisAttempt) markTurn(assistant.id, `event${requestNumber}`);
              receivedEventThisAttempt = true;
              consecutiveFailures = 0;
              if (event.id) lastEventId = event.id;
              if (isViewingStream()) {
                setStatus("streaming");
                setStreamConnectionNotice(null);
              }
              const data = streamData(event.data);
              recordStreamDelta(assistant.id, deltaTextOf(data));
              const type = streamEventType(data);
              if (type === "answer.started") {
                // A1：思维链结束、最终回复正文开始 → 渲染期间持续「答答答」震动
                startReplyVibration();
              }
              {
                const streamPart = data.part as { type?: string; status?: string } | undefined;
                const isChainDone =
                  streamPart &&
                  (streamPart.type === "agent_step" || streamPart.type === "tool_call") &&
                  streamPart.status === "completed";
                if (isChainDone) {
                  // A2：agent 工具/步骤完成 → 弱震（节流约 900ms）
                  const lastStep = Number((window as { __lgLastStepHaptic?: number }).__lgLastStepHaptic ?? 0);
                  if (Date.now() - lastStep > 900) {
                    (window as { __lgLastStepHaptic?: number }).__lgLastStepHaptic = Date.now();
                    (window as { __lgHadAgentStep?: boolean }).__lgHadAgentStep = true;
                    stepHaptic();
                  }
                }
              }
              if (
                type === "message.completed" ||
                type === "message.failed" ||
                type === "message.cancelled" ||
                type === "message.interrupted"
              ) {
                // 渲染结束/失败/取消 → 停止「答答答」震动
                stopReplyVibration();
              }
              if (type === "message.completed") {
                // A3：本轮有 agent 活动且最终完成 → 庆祝震动（短-长-短）
                if ((window as { __lgHadAgentStep?: boolean }).__lgHadAgentStep) {
                  (window as { __lgHadAgentStep?: boolean }).__lgHadAgentStep = false;
                  celebration();
                }
                // A4：可选完成提示音（默认关）
                try {
                  if (window.localStorage.getItem("lg:haptics:chime") === "1") {
                    nativeChime();
                  }
                } catch {
                  // ignore
                }
              }

              if (
                typeof data.message_id === "string" &&
                !persistedAssistantId
              ) {
                persistedAssistantId = data.message_id;
                if (isViewingStream()) {
                  activeMessageId.current = data.message_id;
                }
                setSessionStreamMessageId(targetSessionId, data.message_id);
                markPersistedId(assistant.id, persistedAssistantId);
              }
              const eventPayload =
                typeof data.payload === "object" && data.payload !== null
                  ? (data.payload as Record<string, unknown>)
                  : {};
              if (
                type === "message.accepted" &&
                typeof eventPayload.user_message_id === "string" &&
                !persistedUserId
              ) {
                persistedUserId = eventPayload.user_message_id;
                markPersistedId(user.id, persistedUserId);
              }
              if (
                type === "message.accepted" &&
                shouldAutoTitle &&
                requestedGenerationMode === "text" &&
                !autoTitleRequested
              ) {
                autoTitleRequested = true;
                const sourceMessageId = eventPayload.user_message_id;
                if (typeof sourceMessageId !== "string" || !sourceMessageId) {
                  toast.error(
                    translateUi("会话自动命名失败，服务端未返回首条消息标识。", "Auto-title failed: the server did not return the first message ID."),
                  );
                } else {
                  autoTitlePromise = autoTitleSession(targetSessionId, {
                    source_message_id: sourceMessageId,
                    expected_title: autoTitleExpectedTitle,
                    provider_id:
                      autoTitleModel.provider_id ?? requestProvider.id,
                    model_id: autoTitleModel.model_id ?? requestModelId,
                  })
                    .then(applyGeneratedSessionTitle)
                    .catch(async (error: unknown) => {
                      if (
                        error instanceof ApiError &&
                        error.code === "session_title_changed"
                      ) {
                        await queryClient.invalidateQueries({
                          queryKey: workspaceQueryKey(workspaceId, "sessions"),
                        });
                        return;
                      }
                      toast.error(
                        translateUi("会话自动命名失败，已保留当前标题。", "Auto-title failed. The current title was kept."),
                        {
                          description:
                            error instanceof Error
                              ? error.message
                              : translateUi("自动命名服务暂时不可用。", "Auto-title is temporarily unavailable."),
                        },
                      );
                    });
                }
              }
              handleCompactionStreamEvent(type, eventPayload, targetSessionId);
              if (type === "message.completed" || type === "message.interrupted") completed = true;
              if (type === "message.failed") {
                const errorPayload =
                  typeof eventPayload.error === "object" &&
                  eventPayload.error !== null
                    ? (eventPayload.error as Record<string, unknown>)
                    : typeof data.error === "object" && data.error !== null
                      ? (data.error as Record<string, unknown>)
                      : null;
                const errorCode =
                  typeof errorPayload?.code === "string"
                    ? errorPayload.code
                    : null;
                const errorMessage =
                  typeof errorPayload?.message === "string"
                    ? errorPayload.message
                    : null;
                if (errorCode === "document_context_too_large") {
                  terminalFailure =
                    errorMessage ??
                    translateUi("该文件全文超过极速/思考模式可安全读取的上下文。请切换到智能体模式，以通过沙箱分段读取完整文件。", "This file exceeds the safe context size for Fast/Think mode. Switch to Agent mode to read the complete file in sections through the sandbox.");
                  setResponseMode("agentic");
                  toast.message(translateUi("已切换到智能体模式", "Switched to Agent mode"), {
                    description: translateUi("附件已保留，请再次发送问题以让智能体完整读取文件。", "Attachments were kept. Send the question again so the agent can read the full file."),
                  });
                } else if (errorCode === "agent_invocation_limit_reached") {
                  terminalFailure =
                    errorMessage ??
                    translateUi("智能体工具调用轮次已达上限，请缩小问题范围或重试。", "The agent reached its tool-call limit. Narrow the question or try again.");
                } else if (errorMessage) {
                  terminalFailure = translateUi("模型流在服务端失败：{v0}", "The model stream failed on the server: {v0}", { v0: String(errorMessage) });
                } else {
                  terminalFailure =
                    translateUi("模型流在服务端失败，已保留失败状态与事件记录。", "The model stream failed on the server. The failure status and event log were kept.");
                }
              }
              if (type === "message.cancelled")
                terminalFailure = translateUi("生成已取消。", "Generation canceled.");
              frameQueue.push(data);
            }
          } catch (error) {
            if (controller.signal.aborted) throw error;
            if (error instanceof ApiError && error.code === "last_event_not_found") {
              lastEventId = "";
              if (!receivedEventThisAttempt) {
                consecutiveFailures += 1;
              }
              if (consecutiveFailures > DEFAULT_STREAM_RECONNECTS) throw error;
              if (isViewingStream()) {
                setStreamConnectionNotice({
                  phase: "reconnecting",
                  attempt: consecutiveFailures,
                  maxAttempts: DEFAULT_STREAM_RECONNECTS,
                  detail: streamErrorDetail(error),
                });
              }
              await waitForStreamReconnect(
                Math.max(0, consecutiveFailures - 1),
                controller.signal,
              );
              continue;
            }
            if (
              error instanceof ApiError &&
              error.status >= 400 &&
              error.status < 500 &&
              error.status !== 408 &&
              error.status !== 429
            ) {
              throw error;
            }
            transientError = error;
          }

          if (completed) break;
          if (terminalFailure) {
            await frameQueue.drain();
            throw new Error(terminalFailure);
          }
          consecutiveFailures += 1;
          if (consecutiveFailures > DEFAULT_STREAM_RECONNECTS)
            throw transientError instanceof Error
              ? transientError
              : new Error(translateUi("消息流意外中断，五次恢复均未完成。", "The message stream was interrupted and all five recovery attempts failed."));
          if (isViewingStream()) {
            setStreamConnectionNotice({
              phase: "reconnecting",
              attempt: consecutiveFailures,
              maxAttempts: DEFAULT_STREAM_RECONNECTS,
              detail: streamErrorDetail(transientError),
            });
          }
          await waitForStreamReconnect(consecutiveFailures - 1, controller.signal);
        }
        await frameQueue.drain();
        if (!completed) throw new Error(translateUi("回答意外中断，请重试", "The response was interrupted. Please try again."));
        if (autoTitlePromise) void autoTitlePromise;
        if (isViewingStream()) setGraphAction("none");
        try {
          await reconcilePersisted(["completed"]);
        } catch {
          if (isViewingStream()) {
            setStatus("ready");
            toast.message(translateUi("回答已完成，消息记录正在后台同步。", "Response complete. Message history is syncing in the background."));
          }
          markSessionGenerationFinished(targetSessionId, {
            viewing: isViewingStream(),
          });
          retryPersistedReconciliation();
          return;
        }
        if (activeLearningNode?.nodeId) {
          await queryClient.invalidateQueries({
            queryKey: workspaceQueryKey(
              workspaceId,
              "node-questions",
              activeLearningNode.graphId,
              activeLearningNode.nodeId,
            ),
          });
          // Mastery stars / evidence may have moved; refresh rail graph cards.
          await queryClient.invalidateQueries({
            queryKey: workspaceQueryKey(workspaceId, "graph", activeLearningNode.graphId),
          });
        }
        markSessionGenerationFinished(targetSessionId, {
          viewing: isViewingStream(),
        });
        if (isViewingStream()) setStatus("ready");
        if (isViewingStream()) setStreamConnectionNotice(null);
        void scheduleSessionRefresh(queryClient, workspaceId);
      } catch (error) {
        if (controller.signal.aborted) {
          await frameQueue.drain();
          try {
            await reconcilePersisted(TERMINAL_MESSAGE_STATUSES);
            markSessionRunning(targetSessionId, false);
            if (isViewingStream()) setStatus("ready");
          } catch {
            if (isViewingStream()) setStatus("error");
            retryPersistedReconciliation();
          }
        }
        else {
          await frameQueue.drain();
          if (persistedAssistantId) {
            try {
              const reconciled = await reconcilePersisted(TERMINAL_MESSAGE_STATUSES);
              markSessionGenerationFinished(targetSessionId, {
                viewing: isViewingStream(),
                error: reconciled.status === "failed" || reconciled.status === "interrupted",
              });
              if (isViewingStream()) {
                setStatus("ready");
                setStreamConnectionNotice(reconciled.status === "failed" ? null : {
                  phase: "failed",
                  attempt: DEFAULT_STREAM_RECONNECTS,
                  maxAttempts: DEFAULT_STREAM_RECONNECTS,
                  detail: streamErrorDetail(error),
                });
              }
              return;
            } catch {
              // The durable message exists but the detail endpoint failed (e.g.
              // an unknown part type). Fall back to the timeline query and drop
              // the optimistic rows so the UI never renders the same turn twice.
              void queryClient.invalidateQueries({
                queryKey: workspaceQueryKey(workspaceId, "messages", targetSessionId),
              });
              setLocalMessages((current) =>
                current.filter(
                  (message) => message.id !== user.id && message.id !== assistant.id,
                ),
              );
            }
          }
          markSessionGenerationFinished(targetSessionId, {
            viewing: isViewingStream(),
            error: true,
          });
          if (isViewingStream()) {
            setStatus("error");
            // An optimistic failed message owns its error. If the durable
            // rows could not be reconciled above, retain transport feedback.
            setStreamConnectionNotice(persistedAssistantId ? {
              phase: "failed",
              attempt: DEFAULT_STREAM_RECONNECTS,
              maxAttempts: DEFAULT_STREAM_RECONNECTS,
              detail: streamErrorDetail(error),
            } : null);
            setLocalMessages((current) =>
              current.map((message) =>
                message.id === assistant.id
                  ? {
                      ...message,
                      status: "failed",
                      provider_trace: {
                        ...message.provider_trace,
                        last_error: message.provider_trace?.last_error ?? {
                          message: streamErrorDetail(error),
                        },
                      },
                      parts: message.parts.map((part) =>
                        part.data?.optimistic === true
                          ? { ...part, status: "failed" as const }
                          : part,
                      ),
                    }
                  : message,
              ),
            );
          }
          retryPersistedReconciliation();
        }
      } finally {
        if (options.claim) {
          if (!persistedUserId && !persistedAssistantId && !completed) {
            await requeueQueuedTurn(targetSessionId, options.claim.id, options.claim.token).catch(() => undefined);
            autoDispatchBlockedRef.current = true;
          }
          void queryClient.invalidateQueries({ queryKey: workspaceQueryKey(workspaceId, "queued-turns", targetSessionId) });
        }
        clearSessionStream(targetSessionId, controller);
        if (abortRef.current === controller) {
          abortRef.current = null;
          activeMessageId.current = null;
          activeStreamSessionId.current = null;
          // Publish idle only after removing the controller. A synchronous
          // history refresh can otherwise reattach this completed handle and
          // leave all native UI actions disabled despite a completed message.
          if (isViewingStream()) {
            setStatus(current => current === "streaming" || current === "submitted" ? "ready" : current);
          }
        }
      }
    },
    [
      queryClient,
      conversationResetKey,
      longGoalActive,
      stopState.phase,
      activeModelProvider,
      setLocalMessages,
      activeImageProvider,
      applyFallbackSessionTitle,
      applyGeneratedSessionTitle,
      autoTitleModel,
      currentSession,
      generationMode,
      graphAction,
      requireStreamSvg,
      goalMode,
      hasAuthorizedAgentSearchProvider,
      history.data,
      history.isSuccess,
      imageProviders,
      imageSize,
      messages,
      selectedModel?.id,
      selectedModel?.remote,
      selectedModel?.capabilities?.hosted_web_search,
      selectedImageModel?.id,
      responseMode,
      effectiveAgentMode,
      effectiveThinkingMode,
      ensureDraftSession,
      searchRoute,
      sessionId,
      navigate,
      rememberCreatedSession,
      closeSessionMutation.isPending,
      sessionIsClosed,
      status,
      voiceModeOpen,
      voiceBlocksComposer,
      voiceTextFallback,
      notifyUserTurnStarted,
      workspaceId,
      showComposerNotice,
      configureModels,
     uiLocale()],
  );

  const prepareStoredFile = useCallback(
    async (file: FileRecord, agentMode: boolean) => {
      if (
        isImageNameOrMime(file.original_name, file.mime_type) ||
        isVideoNameOrMime(file.original_name, file.mime_type)
      )
        return file;
      if (isAudioNameOrMime(file.original_name, file.mime_type)) {
        if (agentMode || nativeAudioAvailable(file.original_name, file.mime_type)) return file;
        const prior = await listAudioTranscriptions(file.id);
        const completed = prior.find(
          (item) =>
            item.status === "completed" && item.transcript.trim().length > 0,
        );
        if (completed) return file;
        toast.message(translateUi("正在为「{v0}」自动转写…", "Transcribing “{v0}”…", { v0: String(file.original_name) }));
        const transcription = await transcribeAudioFile(file.id, {
          provider_id: storedAudioTranscriptionProvider?.id,
          model_id: providerAsrModelId(storedAudioTranscriptionProvider, "stored"),
        });
        if (
          transcription.status !== "completed" ||
          !transcription.transcript.trim()
        ) {
          throw new Error(
            translateUi("音频「{v0}」自动转写失败：{v1}", "Audio transcription failed for “{v0}”: {v1}", { v0: String(file.original_name), v1: String(transcription.error_message ?? transcription.status) }),
          );
        }
        toast.success(translateUi("「{v0}」转写完成，将引用转写文本", "Transcription complete for “{v0}”. The transcript will be referenced", { v0: String(file.original_name) }));
        return file;
      }
      if (file.parse_status === "indexed") return file;
      if (
        file.parse_capability === "attachment_only" ||
        file.original_name.toLowerCase().endsWith(".ppt")
      ) {
        // 文本/代码类附件（含 HTML、Markdown 等产物）在极速模式按完整文本直接提供给
        // 模型，不要求先建立文本索引；其余仅附件类型仍需切换到智能体模式。
        if (
          !agentMode &&
          !LOCAL_TEXT_EXTENSIONS.has(fileExtension(file.original_name))
        ) {
          throw new Error(
            translateUi("「{v0}」当前无法建立文本索引。请切换到智能体模式，或者删除不受支持的文件后再发送。", "Cannot index “{v0}”. Switch to Agent mode or remove unsupported files before sending.", { v0: String(file.original_name) }),
          );
        }
        return file;
      }
      try {
        // B1-8: parse runs on the durable queue; wait for the job to finish.
        const parseJob = await parseFile(file.id);
        await pollParseJob(parseJob);
        return file;
      } catch (error) {
        if (agentMode && error instanceof ApiError) {
          toast.message(
            translateUi("“{v0}”已安全存储，但解析失败：{v1}。将作为原始文件附到本轮。", "“{v0}” was saved, but parsing failed: {v1}. It will be attached as an original file.", { v0: String(file.original_name), v1: String(error.message) }),
          );
          return file;
        }
        throw new Error(
          translateUi("“{v0}”解析失败或为旧格式：{v1}。请切换到智能体模式，或者删除该文件后再发送。", "“{v0}” could not be parsed or uses a legacy format: {v1}. Switch to Agent mode or remove it before sending.", { v0: String(file.original_name), v1: String(error instanceof Error ? error.message : translateUi("未知错误", "Unknown error")) }),
        );
      } finally {
        await queryClient.invalidateQueries({ queryKey: workspaceQueryKey(workspaceId, "files") });
      }
    },
    [nativeAudioAvailable, queryClient, storedAudioTranscriptionProvider, workspaceId, uiLocale()],
  );

  const uploadAndIndex = useCallback(
    async (file: File, options?: { agentMode?: boolean; editing?: boolean }) => {
      const agentMode = options?.agentMode ?? effectiveAgentMode;
      if (isImageNameOrMime(file.name, file.type)) {
        const image = await sendChatImage(workspaceId, file, Boolean(options?.editing));
        await queryClient.invalidateQueries({ queryKey: workspaceQueryKey(workspaceId, "files") });
        return prepareStoredFile(image, agentMode);
      }
      let stored: FileRecord | null = null;
      try {
        const digest = await hashFileSha256(file);
        if (digest) {
          stored = await lookupFile({ name: file.name, sha256: digest });
          toast.message(translateUi("已复用资料库文件「{v0}」", "Reused library file “{v0}”", { v0: String(stored.original_name) }));
        }
      } catch (error) {
        if (!(error instanceof ApiError && error.status === 404)) {
          // Lookup and browser-digest failures fall back to normal upload.
        }
      }
      if (!stored) {
        if (isAudioNameOrMime(file.name, file.type) || isVideoNameOrMime(file.name, file.type)) {
          const { sendChatMedia } = await import('./chat-media-upload');
          stored = await sendChatMedia(workspaceId, file, () => {
            const notice = toast.loading(translateUi('正在为上传压缩音视频…', 'Compressing media for upload…'));
            return () => toast.dismiss(notice);
          });
        } else {
          stored = await uploadFile(file, { source: 'chat_attachment' });
        }
      }
      await queryClient.invalidateQueries({ queryKey: workspaceQueryKey(workspaceId, "files") });
      return prepareStoredFile(stored, agentMode);
    },
    [prepareStoredFile, queryClient, effectiveAgentMode, workspaceId, uiLocale()],
  );

  // 大文本粘贴被拦截后：点击「在文本框中显示」时把内容写回输入框（优先光标处，
  // 无光标信息时追加到末尾），随后该文本不再作为附件。
  const insertLongPasteToComposer = useCallback(() => {
    if (longPaste === null) return;
    const el = composerTextareaRef.current;
    if (el) {
      const start = el.selectionStart ?? composerText.length;
      const end = el.selectionEnd ?? composerText.length;
      setComposerText(
        composerText.slice(0, start) + longPaste + composerText.slice(end),
      );
    } else {
      setComposerText((current) =>
        current ? `${current}\n${longPaste}` : longPaste,
      );
    }
    setLongPaste(null);
    window.requestAnimationFrame(() => composerTextareaRef.current?.focus());
  }, [composerText, longPaste, setComposerText, setLongPaste]);

  const discardLongPaste = useCallback(() => setLongPaste(null), [ setLongPaste]);

  const insertComposerExpression = useCallback((text: string) => {
    const input = composerTextareaRef.current;
    const start = input?.selectionStart ?? composerText.length;
    const end = input?.selectionEnd ?? start;
    setComposerText(composerText.slice(0, start) + text + composerText.slice(end));
    window.requestAnimationFrame(() => {
      input?.focus({ preventScroll: true });
      input?.setSelectionRange(start + text.length, start + text.length);
    });
  }, [composerText, setComposerText]);

  const addStickerToDraft = useCallback((sticker: Sticker) => {
    setPendingStickers(current => {
      if (current.some(item => item.id === sticker.id)) return current;
      if (current.length >= 4) {
        toast.message(translateUi("每条消息最多添加 4 张表情。", "You can attach up to 4 stickers per message."));
        return current;
      }
      return [...current, sticker];
    });
    // Popover owns close-time focus restoration; a delayed rAF would steal focus
    // from a picker the user has already reopened and silently drop the next selection.
  }, [setPendingStickers, uiLocale()]);

  const submitPrompt = useCallback(
    async (
      message: PromptInputMessage,
      _event?: unknown,
      draft?: PendingSendDraft,
    ) => {
      const submittedAt = performance.now();
      if (viewingComposerScopeRef.current !== conversationResetKey) return false;
      if (closeSessionMutation.isPending || sessionIsClosed) return false;
      if (acpSession.attaching || acpSession.detaching) return false;
      clearComposerNotice();
      if (stopState.phase !== "idle") { showComposerNotice(translateUi("请先确认当前任务已停止，草稿已保留。", "Confirm that the current task has stopped first. Your draft was kept.")); return false; }
      const effectiveFiles = draft?.files ?? message.files;
      const effectivePendingFiles = draft?.pendingFiles ?? pendingFiles;
      const effectiveStickers = draft?.stickers ?? pendingStickers;
      const effectiveLongPaste =
        draft?.longPaste === undefined ? longPaste : draft.longPaste;
      const effectiveGenerationMode = draft?.generationMode ?? generationMode;
      const effectiveRequireStreamSvg = draft?.requireStreamSvg ?? requireStreamSvg;
      const effectiveImageSize = draft?.imageSize ?? imageSize;
      const clearSubmittedDraft = () => {
        // Queue replay owns its snapshot, not the draft currently being edited.
        if (draft) return;
        launchWinterSend(_event);
        setPendingFiles(current => current.filter(file => !effectivePendingFiles.some(sent => sent.id === file.id)));
        setPendingStickers(current => current.filter(sticker => !effectiveStickers.some(sent => sent.id === sticker.id)));
        setComposerText(current => current === message.text ? "" : current);
        setLongPaste(current => current === effectiveLongPaste ? null : current);
        setGenerationMode(current => current === effectiveGenerationMode ? "text" : current);
      };
      // 回复进行中提交的新消息进入待发送队列：快照完整草稿（文本、附件、
      // 资料库引用、大文本附件、模式与图片比例），当前生成结束后自动发出，
      // 或由用户在队列控件上选择「打断并发送」立即发出。
      const generatingNow =
        activeStreamSessionId.current === sessionId ||
        isSessionStreaming(sessionId);
      const trimmedText = message.text.trim();
      if (acpSession.isActive && !goalMode) {
        if (acpSession.isStreaming) return false;
        const acpRequest = buildACPComposerRequest({
          text: message.text,
          fileCount: effectiveFiles.length + effectivePendingFiles.length,
          stickerCount: effectiveStickers.length,
          longPaste: effectiveLongPaste,
          generationMode: effectiveGenerationMode,
        });
        if (!acpRequest.ok) {
          showComposerNotice(acpRequest.message);
          return false;
        }
        const acpTargetSessionId = acpSession.binding?.chat_session_id ?? sessionId;
        if (acpTargetSessionId && acpTargetSessionId !== "new") {
          const sessionsCached = queryClient.getQueryData<Session[]>(
            workspaceQueryKey(workspaceId, "sessions"),
          );
          const acpTargetSession = sessionsCached?.find((item) => item.id === acpTargetSessionId);
          if (!acpTargetSession || isDefaultDraftTitle(acpTargetSession.title)) {
            applyFallbackSessionTitle(acpTargetSessionId, acpRequest.content);
          }
          clearDraftSessionId(acpTargetSessionId);
          window.dispatchEvent(
            new CustomEvent("learngraph:session-started", {
              detail: { sessionId: acpTargetSessionId },
            }),
          );
          markSessionTouched(acpTargetSessionId);
        }
        clearSubmittedDraft();
        return acpSession.sendPrompt(acpRequest.content);
      }
      const goalCommand = parseGoalCommand(trimmedText);
      if (goalCommand) {
        if (voiceModeOpen && !voiceTextFallback) {
          showComposerNotice(translateUi("请先退出语音通话，再使用长程任务命令。", "Exit the voice call before using long-running task commands."));
          return false;
        }
        if (goalCommand.type === "invalid") {
          showComposerNotice(goalCommand.reason);
          return false;
        }
        if (effectiveFiles.length || effectivePendingFiles.length || effectiveStickers.length || effectiveLongPaste !== null) {
          showComposerNotice(translateUi("长程任务命令只接收文本，附件草稿已保留。", "Long-running task commands accept text only. Attachment drafts were kept."));
          return false;
        }
        if (sendingLongGoal.current) return false;
        sendingLongGoal.current = true;
        try {
          if (goalCommand.type !== "start") {
            const current = sessionId === "new" ? null : await longGoal.refetch({ throwOnError: true }).then(result => result.data);
            if (current && goalCommand.type === "control") {
              const result = await controlChatGoal(sessionId, current.id, goalCommand.action);
              queryClient.setQueryData(chatGoalKey(workspaceId, sessionId), result);
            } else if (!current) {
              toast.message(translateUi("此会话没有长程任务", "No long-running task in this conversation"));
            }
            clearSubmittedDraft();
            return true;
          }
          if (goalMode || effectiveGenerationMode !== "text") {
            showComposerNotice(translateUi("请先退出目标设定或绘图模式，再启动长程任务。", "Exit goal setup or image mode before starting a long-running task."));
            return false;
          }
          if (!supportsAgentMode || !activeModelProvider || !selectedModel) {
            showComposerNotice(translateUi("长程任务需要支持工具调用的远程模型。", "Long-running tasks require a remote model with tool support."));
            return false;
          }
          if (generatingNow || longGoalActive) {
            showComposerNotice(translateUi("请先等待当前回复结束，或清除已有长程任务。", "Wait for the current response to finish or clear the existing task."));
            return false;
          }
          const created = sessionId === "new" ? await ensureDraftSession() : null;
          const targetId = created?.id ?? sessionId;
          const result = await startChatGoal(targetId, {
            objective: goalCommand.objective,
            model_id: selectedModel.id, provider_id: activeModelProvider.id,
            thinking_mode: effectiveThinkingMode,
            search_route: resolveNetworkSearchRoute(searchRoute, Boolean(selectedModel.capabilities?.hosted_web_search ??
              activeModelProvider.capabilities.hosted_web_search), hasAuthorizedAgentSearchProvider),
          });
          clearDraftSessionId(targetId);
          queryClient.setQueryData(chatGoalKey(workspaceId, targetId), result);
          clearSubmittedDraft();
          if (created) {
            rememberCreatedSession(created);
            if (viewingComposerScopeRef.current === conversationResetKey) {
              navigate(`/w/${workspaceId}/chat/${targetId}`, { replace: true });
            }
          }
          return true;
        } catch (error) {
          showComposerNotice(error instanceof Error ? error.message : translateUi("长程任务命令未能执行。", "Unable to execute the task command."));
          return false;
        } finally {
          sendingLongGoal.current = false;
        }
      }
      if (longGoalActive) {
        showComposerNotice(translateUi("请先暂停长程任务，再发送新的消息。草稿已保留。", "Pause the long-running task before sending another message. Your draft was kept."));
        return false;
      }
      // Voice mode is a live call: typed text must become the same turn the ASR
      // transcript produces, not a second chat request that answers in parallel.
      // Anything with attachments / long-paste still falls through to the normal
      // chat path, which owns uploads and document context.
      //
      // When the call is degraded the RTVI channel is no longer a reliable
      // carrier, so the ordinary chat path is the *correct* one: falling through
      // is what turns "the mic died" into "you can still type".
      if (
        voiceModeOpen &&
        !voiceTextFallback &&
        trimmedText &&
        !effectiveFiles.length &&
        !effectiveStickers.length &&
        effectiveLongPaste === null
      ) {
        const voice = voiceSessionController.getSnapshot();
        if (
          voice.sessionId === sessionId &&
          voice.transport === "connected" &&
          voice.sessionIdRemote
        ) {
          if (voiceSessionController.sendText(trimmedText)) {
            clearSubmittedDraft();
            return true;
          }
          showComposerNotice(translateUi("语音通道尚未就绪，请稍后重试，或退出语音模式后再发送。", "The voice channel is not ready. Try again shortly or exit voice mode to send."));
          return false;
        }
        // Voice mode owns the composer; never let a disconnected call or an
        // attachment fall through to the ordinary SSE chat sender.
        showComposerNotice(translateUi("语音模式下请等待语音通道连接，或先退出语音模式。附件与快捷操作暂不可用。", "Wait for the voice channel to connect or exit voice mode. Attachments and quick actions are temporarily unavailable."));
        return false;
      }
      if (voiceModeOpen && !voiceTextFallback) {
        showComposerNotice(translateUi("语音模式下附件与快捷操作暂不可用，请退出语音模式后再使用。", "Exit voice mode to use attachments and quick actions."));
        return false;
      }
      const offlineQueueable = !networkOnline && sessionId !== "new";
      if ((generatingNow || offlineQueueable) && (trimmedText || effectiveStickers.length || effectiveFiles.length || effectivePendingFiles.length || effectiveLongPaste !== null)) {
        if (draft?.claim) return false;
        const saving = Boolean(networkOnline && sessionId && sessionId !== "new" && !effectiveFiles.length && effectiveLongPaste === null);
        const queued: PendingSendItem = {
          saving,
          id: `pending-send-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
          workspaceId,
          sessionId,
          text: message.text,
          files: effectiveFiles,
          pendingFiles: effectivePendingFiles,
          stickers: effectiveStickers,
          longPaste: effectiveLongPaste,
          generationMode: effectiveGenerationMode,
          requireStreamSvg: effectiveRequireStreamSvg,
          imageSize: effectiveImageSize,
          queuedAt: Date.now(),
        };
        autoDispatchBlockedRef.current = false;
        setPendingSendQueue((current) => [...current, queued]);
        if (offlineQueueable) {
          toast.info(translateUi("当前离线，消息已加入待发队列，恢复网络后将自动发送。", "You are offline. This message is queued and will send when your connection returns."));
        }
        if (saving) {
          void enqueueQueuedTurn(sessionId, {
            client_request_id: queued.id,
            content: message.text,
            mode: "append",
            payload: {
              provider_id: effectiveGenerationMode === "image" ? activeImageProvider?.id : activeModelProvider?.id,
              model_id: effectiveGenerationMode === "image" ? selectedImageModel?.id : selectedModel?.id,
              thinking_mode: effectiveThinkingMode,
              agent_mode: effectiveAgentMode,
              goal_mode: effectiveGenerationMode === "text" && effectiveAgentMode && goalMode,
              search_route: searchRoute,
              web_search: searchRoute !== "disabled",
              file_ids: effectivePendingFiles.map((file) => file.id),
              sticker_ids: effectiveStickers.map((sticker) => sticker.id),
              pending_files: effectivePendingFiles,
              stickers: effectiveStickers,
              generation_mode: effectiveGenerationMode,
              require_stream_svg: effectiveGenerationMode === "text" && effectiveRequireStreamSvg,
              image_size: effectiveImageSize,
            },
          })
            .then((saved) => {
              setPendingSendQueue((current) =>
                current.map((entry) =>
                  entry.id === queued.id
                    ? { ...entry, saving: false, serverTurnId: saved.id }
                    : entry,
                ),
              );
              void queryClient.invalidateQueries({
                queryKey: workspaceQueryKey(workspaceId, "queued-turns", sessionId),
              });
            })
            .catch(() => {
              // An ambiguous response may already have committed. Check the server before dispatch.
              autoDispatchBlockedRef.current = true;
              setPendingSendQueue(current => current.map(entry => entry.id === queued.id ? { ...entry, saving: false } : entry));
              void queryClient.invalidateQueries({ queryKey: workspaceQueryKey(workspaceId, "queued-turns", sessionId) });
              toast.error(translateUi("待发消息尚未确认保存，请检查队列后重试。", "Queue save unconfirmed. Check the queue before retrying."));
            });
        }
        // The visible queue itself is the confirmation; do not duplicate it globally.
        // 与正常发送一致地清空草稿（文本与附件已移入队列条目）。
        clearSubmittedDraft();
        return true;
      }
      autoDispatchBlockedRef.current = false;
      try {
        // 大文本粘贴自动转成的附件：仅发送时上传入库（发送前不入库）。
        const longPasteParts: PromptInputMessage["files"] =
          effectiveLongPaste === null
            ? []
            : (() => {
                const timestamp = new Date()
                  .toISOString()
                  .replaceAll(/[:.]/g, "-");
                const filename = `chat-note-${timestamp}.md`;
                const localFile = new File([effectiveLongPaste], filename, {
                  type: "text/markdown",
                });
                return [
                  {
                    filename,
                    localFile,
                    mediaType: "text/markdown",
                    type: "file",
                    // FileUIPart 类型要求 url；上传路径优先使用 localFile，无需创建额外的 blob URL。
                    url: "",
                  },
                ];
              })();
        const files = [...effectiveFiles, ...longPasteParts];
        const hasImageMention = /^\s*@绘图(?=\s|$)/u.test(message.text);
        const requestedGenerationMode: GenerationMode =
          hasImageMention || effectiveGenerationMode === "image"
            ? "image"
            : "text";
        // Validate the selected model before uploading files or clearing a draft.
        const requestModelReady = requestedGenerationMode === "image"
          ? activeImageProvider && selectedImageModel
          : activeModelProvider && selectedModel?.remote;
        if (!requestModelReady) {
          showComposerNotice(requestedGenerationMode === "image" ? translateUi("尚未配置可用的绘图模型", "No image model available") : translateUi("尚未配置可用的对话模型", "No chat model available"), { label: translateUi("配置模型", "Configure models"), onClick: configureModels });
          return false;
        }
        if (effectiveStickers.length && requestedGenerationMode !== "text") {
          showComposerNotice(translateUi("请切回文字模式，或移除表情后再生成图片。", "Switch to text mode or remove stickers before generating an image."));
          return false;
        }
        if (effectiveStickers.length && goalMode && !effectiveAgentMode) {
          showComposerNotice(translateUi("请切回普通对话，或移除表情后再进行目标澄清。", "Switch to regular chat or remove stickers before clarifying a goal."));
          return false;
        }
        if (effectiveStickers.length && (!activeModelProvider || !selectedModel?.remote)) {
          showComposerNotice(translateUi("请先选择可用的对话模型，表情已保留在草稿中。", "Select an available chat model first. Stickers were kept in your draft."), { label: translateUi("配置模型", "Configure models"), onClick: configureModels });
          return false;
        }
        if (
          requestedGenerationMode === "text" &&
          !effectiveAgentMode
        ) {
          const blockedNames = [
            ...files
              .filter(
                (part) =>
                  !classifyNonAgentAttachment({
                    name: part.filename ?? part.localFile?.name ?? translateUi("未命名附件", "Untitled attachment"),
                    mime: part.mediaType || part.localFile?.type,
                    nativeAudio: nativeAudioAvailable(part.filename ?? part.localFile?.name ?? "", part.mediaType || part.localFile?.type),
                    asrAvailable: storedAudioAsrAvailable,
                  }).ok,
              )
              .map((part) => part.filename ?? part.localFile?.name ?? translateUi("未命名附件", "Untitled attachment")),
            ...effectivePendingFiles
              .filter(
                (file) =>
                  !classifyNonAgentAttachment({
                    name: file.original_name,
                    mime: file.mime_type,
                    nativeAudio: nativeAudioAvailable(file.original_name, file.mime_type),
                    asrAvailable: storedAudioAsrAvailable,
                  }).ok,
              )
              .map((file) => file.original_name),
          ];
          if (blockedNames.length) {
            showComposerNotice(nonAgentAttachmentBlockedMessage(blockedNames));
            return false;
          }
        }
        const contentText =
          requestedGenerationMode === "image"
            ? message.text.replace(/^\s*@绘图(?=\s|$)/u, "").trim()
            : message.text.trim();
        if (goalMode && requestedGenerationMode === "text") {
          const capturingGoal = !effectiveAgentMode || isEmptySession;
          if (!contentText || (capturingGoal && contentText.length < 3)) {
            showComposerNotice(capturingGoal ? translateUi("请至少输入 3 个字符描述学习目标。", "Describe your learning goal in at least 3 characters.") : translateUi("请输入澄清回复。", "Enter a clarification response."));
            return false;
          }
        }
        if (
          requestedGenerationMode === "image" &&
          (!activeImageProvider || !selectedImageModel)
        ) {
          showComposerNotice(translateUi("尚未配置绘图模型", "No image model configured"), { label: translateUi("配置模型", "Configure models"), onClick: configureModels });
          return false;
        }
        if (
          requestedGenerationMode === "image" &&
          effectivePendingFiles.some(
            (file) => !IMAGE_EDIT_MIME_TYPES.has(file.mime_type.toLowerCase()),
          )
        ) {
          showComposerNotice(translateUi("绘图模式的参考附件只能是图片。", "Image mode accepts image references only."));
          return false;
        }
        if (
          requestedGenerationMode === "image" &&
          (files.length > 0 || effectivePendingFiles.length > 0) &&
          !isImageEditModel(selectedImageModel)
        ) {
          showComposerNotice(translateUi("当前模型不支持参考图，请切换绘图模型。", "This model does not support reference images. Select another image model."), { label: translateUi("选择模型", "Select model"), onClick: () => setModelMenuOpen(true) });
          return false;
        }
        if (
          requestedGenerationMode === "image" &&
          files.some(
            (part) =>
              !IMAGE_EDIT_MIME_TYPES.has(
                (part.mediaType ?? "").toLowerCase(),
              ),
          )
        ) {
          showComposerNotice(translateUi("绘图模式的参考附件只能是图片。", "Image mode accepts image references only."));
          return false;
        }
        const preparedPendingFiles =
          requestedGenerationMode === "text"
            ? await Promise.all(
                effectivePendingFiles.map((file) =>
                  prepareStoredFile(file, effectiveAgentMode),
                ),
              )
            : effectivePendingFiles;
        const uploaded = await Promise.all(
          files.map(async (part, index) => {
            if (!part.url && !part.localFile)
              throw new Error(
                translateUi("附件 {v0} 缺少可读取内容", "Attachment {v0} has no readable content", { v0: String(part.filename ?? index + 1) }),
              );
            const referenceId = !part.localFile && part.url
              ? storedAttachmentId(part.url, apiClient.baseUrl)
              : null;
            if (referenceId) {
              return prepareStoredFile(await getFile(referenceId), effectiveAgentMode);
            }
            const blob = part.localFile
              ? part.localFile
              : await attachmentUrlToBlob(part.url!).catch((error) => {
              throw new Error(
                translateUi("无法读取附件 {v0}：{v1}", "Unable to read attachment {v0}: {v1}", { v0: String(part.filename ?? index + 1), v1: String(error instanceof Error ? error.message : translateUi("未知错误", "Unknown error")) }),
              );
            });
            return uploadAndIndex(
              blob instanceof File ? blob : new File([blob], part.filename ?? `attachment-${index + 1}`, {
                type: part.mediaType || blob.type || "application/octet-stream",
              }),
              { agentMode: effectiveAgentMode, editing: requestedGenerationMode === "image" },
            );
          }),
        );
        if (viewingComposerScopeRef.current !== conversationResetKey) return false;
        const attachmentFiles = [...preparedPendingFiles, ...uploaded].filter(
          (file, index, files) =>
            files.findIndex((candidate) => candidate.id === file.id) === index,
        );
        const attachmentFileIds = attachmentFiles.map((file) => file.id);
        if (requestedGenerationMode === "image" && attachmentFileIds.length > 4) {
          showComposerNotice(translateUi("当前绘图模型最多支持 4 张参考图片。", "This image model supports up to 4 reference images."));
          return false;
        }
        const fileIds =
          requestedGenerationMode === "text" ? attachmentFileIds : [];
        const sourceFileIds =
          requestedGenerationMode === "image" ? attachmentFileIds : [];
        const content =
          contentText ||
          (fileIds.length ? translateUi("请阅读并结合附件内容回答。", "Please read the attachments and use their content in your response.") : effectiveStickers.length ? "[表情]" : "");
        if (!content) {
          if (requestedGenerationMode === "image")
            showComposerNotice(translateUi("请补充要生成的画面描述。", "Describe the image you want to generate."));
          return false;
        }
        if (!goalMode && requestedGenerationMode === "text" && requestsTeachBack(content)) {
          const source = sessionId !== "new" ? sessionId : undefined;
          const practice = await createSession({
            title: translateUi("换我来讲", "Teach back"), teach_back: true,
            parent_session_id: currentSession?.parent_session_id ?? source,
            reference_session_id: source, project_id: currentSession?.project_id ?? draftProjectId,
            teach_back_instruction: content, teach_back_files: fileIds,
          });
          setSessionComposerPrefs(practice.id, {
            providerId: activeModelProvider?.id, modelId: selectedModel?.id,
            thinkingMode: effectiveThinkingMode, responseMode,
          });
          const search = new URLSearchParams(location.search);
          search.set("splitSession", practice.id);
          clearSubmittedDraft();
          navigate(`${location.pathname}?${search.toString()}`, { replace: true });
          return true;
        }
        if (goalMode && requestedGenerationMode === "text") {
          if (!effectiveAgentMode && (goalFlow.stage !== "capture" || goalFlow.busy)) {
            showComposerNotice(translateUi("请先完成上方的目标审核。", "Complete the goal review above first."));
            return false;
          }
          // A real session only persists goal mode after an explicit submission.
          // Agent sends from /chat/new already carry the mode at draft promotion.
          if (sessionId !== "new" && !persistedGoalMode) {
            const params = new URLSearchParams(location.search);
            params.set("mode", "goal");
            navigate(`${location.pathname}?${params.toString()}`, { replace: true });
          }
          if (effectiveAgentMode) {
            // 智能体目标模式走统一聊天流：Agent 通过工具从会话上下文中
            // 挖掘学习需求与方向，创建/确认 Goal，再生成待审核的图谱提案，
            // 与普通对话共用同一套 provider/model/thinking 协议。
            const sending = send(content, {
              submittedAt,
              claim: draft?.claim,
              fileIds,
              attachmentFiles,
              stickers: effectiveStickers,
              generationMode: "text",
              requireStreamSvg: effectiveRequireStreamSvg,
            });
            clearSubmittedDraft();
            void sending.catch(() => undefined);
            return true;
          }
          if (fileIds.length) {
            toast.message(
              translateUi("附件将作为 Goal 关联资料保存；本轮澄清只依据你的文字描述。", "Attachments will be saved as goal sources. This clarification uses your text description only."),
            );
          }
          await goalFlow.submit(content, fileIds);
          clearSubmittedDraft();
          return true;
        } else {
          const sending = send(content, {
            submittedAt,
            claim: draft?.claim,
            fileIds,
            attachmentFiles:
              requestedGenerationMode === "text" ? attachmentFiles : [],
            stickers: effectiveStickers,
            generationMode: requestedGenerationMode,
            requireStreamSvg: effectiveRequireStreamSvg,
            imageSize: effectiveImageSize,
            sourceFileIds,
          });
          clearSubmittedDraft();
          void sending.catch(() => undefined);
          return true;
        }
      } catch (error) {
        showComposerNotice(error instanceof Error ? error.message : translateUi("附件处理失败，请检查附件后重新发送。", "Failed to process attachments. Check them and send again."), undefined, "error");
        throw error;
      }
    },
    [
      activeImageProvider,
      activeModelProvider,
      currentSession?.parent_session_id, currentSession?.project_id, draftProjectId,
      longGoal.refetch, longGoalActive, supportsAgentMode, ensureDraftSession,
      effectiveThinkingMode, searchRoute, hasAuthorizedAgentSearchProvider,
      queryClient, rememberCreatedSession, navigate,
      showComposerNotice,
      clearComposerNotice,
      configureModels,
      closeSessionMutation.isPending,
      sessionIsClosed,
      workspaceId,
      conversationResetKey,
      stopState.phase,
      setPendingSendQueue,
      setComposerText,
      setPendingFiles,
      setPendingStickers,
      setLongPaste,
      setGenerationMode,
      generationMode,
      goalFlow,
      requireStreamSvg,
      goalMode,
      persistedGoalMode,
      location.pathname,
      location.search,
      isEmptySession,
      imageSize,
      longPaste,
      pendingFiles,
      pendingStickers,
      prepareStoredFile,
      responseMode,
      effectiveAgentMode,
      selectedImageModel,
      selectedModel,
      send,
      sessionId,
      nativeAudioAvailable,
      storedAudioAsrAvailable,
      uploadAndIndex,
      voiceModeOpen,
      voiceTextFallback,
      voiceBlocksComposer,
     autoDispatchBlockedRef, uiLocale(), acpSession],
  );

  // --- 待发送队列：打断 / 编辑 / 取消 / 自动发送 ---------------------------

  const stopCurrentGeneration = useCallback((): Promise<boolean> => {
    const scope = conversationResetKey;
    const existing = cancellationRequestsRef.current.get(scope);
    if (existing) return existing;
    const streamSessionId = sessionId;
    const handle = getSessionStream(streamSessionId);
    const fallbackRunningMessageId =
      latestAssistantMessage &&
      (latestAssistantMessage.status === "streaming" || latestAssistantMessage.status === "pending")
        ? latestAssistantMessage.id
        : null;
    const messageId =
      handle?.messageId ??
      (activeStreamSessionId.current === streamSessionId ? activeMessageId.current : null) ??
      stopState.messageId ??
      fallbackRunningMessageId;
    if (!messageId || streamSessionId === "new") {
      setStopState({ phase: "unconfirmed", detail: translateUi("任务尚未返回持久标识，请稍后重试停止。", "The task has not returned a persistent ID. Try stopping it again shortly.") });
      return Promise.resolve(false);
    }
    setStopState({ phase: "requesting", messageId });
    const operation = (async () => {
      try {
        const snapshot = await requestConfirmedStop({
          cancel: () => cancelSessionMessage(streamSessionId, messageId),
          snapshot: () => getMessageSnapshot(streamSessionId, messageId),
        });
        queryClient.setQueryData<Message[]>(workspaceQueryKey(workspaceId, "messages", streamSessionId), current => mergeMessageIntoCache(current, snapshot));
        setStopState({ phase: "idle" });
        abortSessionStream(streamSessionId);
        if (viewingComposerScopeRef.current === scope) {
          if (activeStreamSessionId.current === streamSessionId) abortRef.current?.abort();
          setStatus(snapshot.status === "failed" ? "error" : "ready");
        }
        markSessionRunning(streamSessionId, false);
        return true;
      } catch (error) {
        const detail = error instanceof Error ? error.message : translateUi("无法确认任务已停止", "Unable to confirm that the task stopped");
        setStopState({ phase: "unconfirmed", messageId, detail });
        // Keep the stream and partial output: a failed cancel must not masquerade as success.
        if (viewingComposerScopeRef.current === scope) toast.error(translateUi("停止未确认", "Stop not confirmed"), { description: detail });
        return false;
      } finally {
        cancellationRequestsRef.current.delete(scope);
      }
    })();
    cancellationRequestsRef.current.set(scope, operation);
    return operation;
  }, [conversationResetKey, sessionId, stopState.messageId, latestAssistantMessage, workspaceId, queryClient, setStopState, uiLocale()]);

  /** Wait until an aborted stream's finally block clears abortRef. */
  const waitForAbortSettle = useCallback(async (timeoutMs = 5_000) => {
    const controller = abortRef.current;
    if (!controller) return;
    const startedAt = Date.now();
    await new Promise<void>((resolve) => {
      const tick = () => {
        if (
          abortRef.current !== controller ||
          Date.now() - startedAt > timeoutMs
        ) {
          resolve();
          return;
        }
        window.setTimeout(tick, 25);
      };
      tick();
    });
  }, []);

  /** Replay a queued item through the full composer pipeline (uploads etc.). */
  const dispatchQueuedSend = useCallback(
    async (item: PendingSendItem): Promise<boolean> => {
      if (item.workspaceId !== workspaceId || item.sessionId !== sessionId || viewingSessionIdRef.current !== sessionId) {
        setPendingSendQueue(current => current.some(entry => entry.id === item.id) ? current : [item, ...current]);
        return false;
      }
      let claim: PendingSendDraft["claim"];
      if (item.serverTurnId && sessionId && sessionId !== "new") {
        try {
          const result = await claimQueuedTurn(sessionId, item.serverTurnId);
          claim = { id: result.id, token: result.claim_token };
          item = { ...item, text: result.content };
        } catch (error) {
          if (error instanceof ApiError && error.status === 409) {
            // Another tab or background worker already claimed this turn.
            void queryClient.invalidateQueries({
              queryKey: workspaceQueryKey(workspaceId, "queued-turns", sessionId),
            });
            void queryClient.invalidateQueries({
              queryKey: workspaceQueryKey(workspaceId, "messages", sessionId),
            });
            return true;
          }
          autoDispatchBlockedRef.current = true;
          setPendingSendQueue(current => [item, ...current.filter(entry => entry.id !== item.id)]);
          return false;
        }
      }
      try {
        const ok = await submitPrompt(
          { text: item.text, files: item.files },
          undefined,
          {
            claim,
            pendingFiles: item.pendingFiles,
            stickers: item.stickers,
            longPaste: item.longPaste,
            generationMode: item.generationMode,
            requireStreamSvg: item.requireStreamSvg,
            imageSize: item.imageSize,
          },
        );
        if (!ok) {
          if (claim) {
            void requeueQueuedTurn(sessionId, claim.id, claim.token).catch(() => undefined);
          }
          // Validation failed (e.g. sandbox not ready): put the item back at
          // the front and stop auto-dispatching so the user can decide.
          setPendingSendQueue((current) => [item, ...current.filter(entry => entry.id !== item.id)]);
          autoDispatchBlockedRef.current = true;
        } else {
          // Submission and claim settle together on the server when the user message commits.
          if (claim) void queryClient.invalidateQueries({ queryKey: workspaceQueryKey(workspaceId, "queued-turns", sessionId) });
          autoDispatchBlockedRef.current = false;
        }
        return ok;
      } catch {
        if (claim) {
          void requeueQueuedTurn(sessionId, claim.id, claim.token).catch(() => undefined);
        }
        setPendingSendQueue((current) => [item, ...current.filter(entry => entry.id !== item.id)]);
        autoDispatchBlockedRef.current = true;
        return false;
      }
    },
    [submitPrompt, workspaceId, sessionId, setPendingSendQueue, autoDispatchBlockedRef, queryClient],
  );

  /** 打断当前回复并立即发送该队列条目。 */
  const handleInterruptSend = useCallback(
    async (item: PendingSendItem) => {
      if (dispatchInFlightRef.current) return;
      if (!pendingSendQueueRef.current.some((entry) => entry.id === item.id))
        return;
      autoDispatchBlockedRef.current = false;
      dispatchInFlightRef.current = true;
      setPendingSendQueue((current) =>
        current.filter((entry) => entry.id !== item.id),
      );
      try {
        if (item.serverTurnId && sessionId && sessionId !== "new") {
          void promoteQueuedTurn(sessionId, item.serverTurnId, { cancelActive: false }).catch(
            () => undefined,
          );
        }
        const streamSessionId = activeStreamSessionId.current;
        if (streamSessionId === sessionId || isSessionStreaming(sessionId)) {
          if (!(await stopCurrentGeneration())) {
            setPendingSendQueue(current => current.some(entry => entry.id === item.id) ? current : [item, ...current]);
            autoDispatchBlockedRef.current = true;
            return;
          }
          await waitForAbortSettle();
        }
        await dispatchQueuedSend(item);
      } finally {
        dispatchInFlightRef.current = false;
      }
    },
    [dispatchQueuedSend, sessionId, stopCurrentGeneration, waitForAbortSettle, dispatchInFlightRef, autoDispatchBlockedRef, setPendingSendQueue],
  );

  /** Edit in the existing textarea while leaving the separate draft untouched. */
  const handleEditQueued = useCallback((item: PendingSendItem) => {
    if (item.workspaceId !== workspaceId || item.sessionId !== sessionId || item.dispatching || item.saving || queueEditing || queueEditSavingRef.current) return;
    setQueueEdit({ itemId: item.id, text: item.text });
    window.requestAnimationFrame(() => composerTextareaRef.current?.focus({ preventScroll: true }));
  }, [workspaceId, sessionId, queueEditing, setQueueEdit]);

  const cancelQueueEdit = useCallback(() => {
    if (queueEditSavingRef.current) return;
    setQueueEdit({ itemId: "", text: "" });
    window.requestAnimationFrame(() => composerTextareaRef.current?.focus({ preventScroll: true }));
  }, [setQueueEdit]);

  const saveQueueEdit = useCallback(async () => {
    if (!queueEditing || queueEditSavingRef.current) return;
    const item = queueEditItem;
    if (!item || item.dispatching || item.saving) {
      toast.error(translateUi("这条消息已发送或移除，请先复制需要保留的编辑内容。", "This message was sent or removed. Copy any edits you want to keep."));
      return;
    }
    queueEditSavingRef.current = true;
    setQueueEditSaving(true);
    try {
      if (item.serverTurnId && sessionId !== "new") {
        const saved = await updateQueuedTurn(sessionId, item.serverTurnId, { content: queueEdit.text });
        // Fence stale polling results before updating the local queue.
        await queryClient.cancelQueries({ queryKey: workspaceQueryKey(workspaceId, "queued-turns", sessionId) });
        queryClient.setQueryData<Awaited<ReturnType<typeof listQueuedTurns>>>(
          workspaceQueryKey(workspaceId, "queued-turns", sessionId),
          current => current ? { ...current, items: current.items.map(entry => entry.id === item.serverTurnId ? saved : entry) } : current,
        );
      }
      setPendingSendQueue(current => current.map(entry => entry.id === item.id ? { ...entry, text: queueEdit.text } : entry));
      setQueueEdit({ itemId: "", text: "" });
      if (viewingComposerScopeRef.current === conversationResetKey) {
        window.requestAnimationFrame(() => composerTextareaRef.current?.focus({ preventScroll: true }));
      }
    } catch {
      toast.error(translateUi("待发消息修改未保存，编辑内容已保留，请重试。", "Edit not saved. Your changes were kept; try again."));
    } finally {
      queueEditSavingRef.current = false;
      setQueueEditSaving(false);
      if (item.serverTurnId) void queryClient.invalidateQueries({ queryKey: workspaceQueryKey(workspaceId, "queued-turns", sessionId) });
    }
  }, [queueEditing, queueEditItem, queueEdit.text, sessionId, workspaceId, conversationResetKey, queryClient, setPendingSendQueue, setQueueEdit]);

  /** 取消发送：把队列条目丢弃。 */
  const handleCancelQueued = useCallback(async (id: string) => {
    const target = pendingSendQueueRef.current.find((entry) => entry.id === id);
    if (target?.serverTurnId && sessionId && sessionId !== "new") {
      try {
        await cancelQueuedTurn(sessionId, target.serverTurnId);
      } catch {
        toast.error(translateUi("未能确认取消，请检查队列。", "Cancellation unconfirmed. Check the queue."));
        return;
      } finally {
        void queryClient.invalidateQueries({ queryKey: workspaceQueryKey(workspaceId, "queued-turns", sessionId) });
      }
    }
    for (const part of target?.files ?? []) {
      if (part.localFile) cancelChatImage(workspaceId, part.localFile);
    }
    setPendingSendQueue((current) =>
      current.filter((entry) => entry.id !== id),
    );
  }, [queryClient, sessionId, setPendingSendQueue, workspaceId]);

  // Keep a ref in sync so async dispatch paths read the freshest queue.
  useEffect(() => {
    pendingSendQueueRef.current = pendingSendQueue;
  }, [pendingSendQueue]);

  // 当前会话空闲且在线时自动发送队列中的下一条消息。
  useEffect(() => {
    if (!networkOnline) return;
    if (longGoalActive || dispatchInFlightRef.current) return;
    if (autoDispatchBlockedRef.current || stopState.phase !== "idle" || queueEditing) return;
    if (!pendingSendQueue.length || pendingSendQueue[0].dispatching || pendingSendQueue[0].saving) return;
    if (sessionId === "new" || !history.isSuccess || history.data?.some(message => message.role === "assistant" && IN_FLIGHT_MESSAGE_STATUSES.includes(message.status as (typeof IN_FLIGHT_MESSAGE_STATUSES)[number]))) return;
    if (pendingSendQueue[0].workspaceId !== workspaceId || pendingSendQueue[0].sessionId !== sessionId) return;
    if (isSessionStreaming(sessionId)) return;
    if (status !== "ready") return;
    if (goalFlow.busy || closeSessionMutation.isPending || sessionIsClosed)
      return;
    const [next, ...rest] = pendingSendQueue;
    dispatchInFlightRef.current = true;
    setPendingSendQueue(rest);
    void (async () => {
      try {
        await dispatchQueuedSend(next);
      } finally {
        dispatchInFlightRef.current = false;
      }
    })();
  }, [
    networkOnline,
    closeSessionMutation.isPending,
    longGoalActive,
    dispatchQueuedSend,
    goalFlow.busy,
    pendingSendQueue,
    stopState.phase,
    queueEditing,
    history.isSuccess,
    history.data,
    workspaceId,
    sessionId,
    sessionIsClosed,
    status,
   dispatchInFlightRef, autoDispatchBlockedRef, setPendingSendQueue]);

  const reviewGraphChange = useMutation({
    mutationFn: ({
      decision,
      proposalId,
      reason,
    }: {
      decision: "confirm" | "reject" | "undo";
      proposalId: string;
      reason?: string;
    }) => {
      if (decision === "confirm") {
        return confirmGraphChangeSet(sessionId, proposalId);
      }
      if (decision === "undo") {
        return undoGraphChangeSet(sessionId, proposalId);
      }
      return rejectGraphChangeSet(sessionId, proposalId, reason);
    },
    onSuccess: async (changeSet) => {
      // The server persists the resolved component snapshot, but updating the
      // active message cache first keeps the proposal controls from remaining
      // actionable while the refetch is in flight.
      const allowedEvents =
        changeSet.status === "confirmed"
          ? (["undo"] as string[])
          : ([] as string[]);
      queryClient.setQueryData<Message[]>(workspaceQueryKey(workspaceId, "messages", sessionId), (current) =>
        current?.map((message) => ({
          ...message,
          parts: message.parts.map((part) => {
            const component = part.data;
            const props = component?.props as Record<string, unknown> | undefined;
            if (
              part.type !== "component" ||
              component?.component_type !== "graph_update_proposal" ||
              !props ||
              props.proposal_id !== changeSet.id
            ) {
              return part;
            }
            return {
              ...part,
              data: {
                ...component,
                allowed_events: allowedEvents,
                props: {
                  ...props,
                  graph_id: changeSet.graph_id,
                  status: changeSet.status,
                  confirmed_revision: changeSet.confirmed_revision,
                  confirmation_required: false,
                  can_undo: changeSet.status === "confirmed",
                  rejection_reason: changeSet.rejection_reason,
                },
              },
            };
          }),
        })),
      );
      queryClient.setQueryData<Session[]>(workspaceQueryKey(workspaceId, "sessions"), (current) =>
        current?.map((item) =>
          item.id === sessionId
            ? {
                ...item,
                // Undo of a create proposal may clear session.graph_id; keep the
                // cache consistent with the change-set payload either way.
                graph_id:
                  changeSet.status === "undone" && !changeSet.graph_id
                    ? null
                    : (changeSet.graph_id ?? item.graph_id),
              }
            : item,
        ),
      );
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: workspaceQueryKey(workspaceId, "messages", sessionId) }),
        queryClient.invalidateQueries({
          queryKey: workspaceQueryKey(workspaceId, "graph-change-sets", sessionId),
        }),
        scheduleSessionRefresh(queryClient, workspaceId),
        queryClient.invalidateQueries({ queryKey: workspaceQueryKey(workspaceId, "graphs") }),
        changeSet.graph_id
          ? queryClient.invalidateQueries({
              queryKey: workspaceQueryKey(workspaceId, "graph", changeSet.graph_id),
            })
          : Promise.resolve(),
      ]);
      // 确认 create 提案视作通过审核：拉取已发布的真实图谱并广播到右侧预览。
      if (
        goalMode && changeSet.status === "confirmed" &&
        changeSet.mode === "create" &&
        changeSet.graph_id
      ) {
        try {
          const publishedGraph = await getGraph(changeSet.graph_id);
          window.dispatchEvent(
            new CustomEvent("learngraph:goal-graph-preview", {
              detail: {
                scopeKey: conversationResetKey,
                submittedPrompt: "",
                title: publishedGraph.title,
                answers: [],
                questionCount: 0,
                phase: "approved",
                graphNodes: publishedGraph.nodes,
                graphEdges: publishedGraph.edges,
              },
            }),
          );
        } catch {
          // 右侧预览降级：消息内的提案快照仍会展示为已通过审核，不做阻塞。
        }
      }
      setLocalMessages([]);
      setRejectProposalId(null);
      setRejectReason("");
      toast.success(
        changeSet.status === "confirmed"
          ? changeSet.mode === "create"
            ? translateUi("图谱已通过审核并发布（修订 v{v0}）", "Graph approved and published (revision v{v0})", { v0: String(changeSet.confirmed_revision) })
            : translateUi("图谱提案已写入修订 v{v0}", "Graph proposal applied as revision v{v0}", { v0: String(changeSet.confirmed_revision) })
          : changeSet.status === "undone"
            ? translateUi("图谱提案写入已撤销", "Graph proposal changes reverted")
            : translateUi("图谱提案已拒绝，正式图谱未被修改", "Proposal rejected. The published graph is unchanged"),
      );
    },
    onError: (error) => toast.error(error),
  });

  const graphReviewPendingRef = useRef(false);
  const submitGraphReview = useCallback((payload: Parameters<typeof reviewGraphChange.mutate>[0]) => {
    if (graphReviewPendingRef.current) return;
    graphReviewPendingRef.current = true;
    const notification = toast.loading(translateUi("正在处理图谱变更…", "Processing graph changes…"));
    void reviewGraphChange.mutateAsync(payload).catch(() => { /* mutation reports the error */ }).finally(() => {
      graphReviewPendingRef.current = false;
      toast.dismiss(notification);
    });
  }, [reviewGraphChange, uiLocale()]);

  const handleComponentAction = useCallback(
    (action: TrustedComponentAction) => {
      if (action.componentType === "code_trainer") {
        if (action.event !== "submit" || typeof action.payload.prompt !== "string" || action.payload.prompt.length > 50000) return;
        return send(action.payload.prompt, { graphAction: "none", generationMode: "text", analysisOnly: true });
      }
      if (action.componentType === "stream_ui") {
        if (action.event === "image.follow_up") {
          const { fileId, title } = action.payload;
          if (typeof fileId !== "string" || !fileId) return;
          return send(translateUi("请结合这张图片{v0}，解释图中的主要内容和值得注意的细节。", "Explain the main content and important details in this image{v0}.", { v0: String(typeof title === "string" ? `（${title.slice(0, 200)}）` : "") }), { fileIds: [fileId], graphAction: "none", generationMode: "text" });
        }
        if (action.event !== "explain" && action.event !== "graph.node.explain" && action.event !== "document.block.explain") return;
        const uiAction = {
          part_id: action.componentId,
          revision: Number(action.payload.revision),
          action: action.event,
          ...(typeof action.payload.node_id === "string" ? { node_id: action.payload.node_id } : {}),
          ...(typeof action.payload.block_id === "string" ? { block_id: action.payload.block_id } : {}),
          ...(action.payload.view_state && typeof action.payload.view_state === "object" ? { view_state: action.payload.view_state as Record<string, unknown> } : {}),
        } satisfies NonNullable<MessageCreateRequest["ui_action"]>;
        const userMessage =
          typeof action.payload.userMessage === "string" && action.payload.userMessage.trim()
            ? action.payload.userMessage.trim()
            : uiAction.node_id
              ? translateUi("请解释图谱节点「{v0}」及其关联。", "Explain the graph node “{v0}” and its relationships.", { v0: String(uiAction.node_id) })
              : translateUi("请解释当前图表，分析其中的主要信息。", "Explain this chart and analyze its key information.");
        return send(userMessage, { graphAction: "none", generationMode: "text", uiAction });
      }
      if (action.componentType === "graph_update_proposal") {
        const proposalId = action.payload.proposal_id;
        if (typeof proposalId !== "string" || !proposalId) {
          toast.error(translateUi("提案缺少有效标识，未执行任何图谱修改。", "This proposal has no valid ID. No graph changes were made."));
          return;
        }
        if (action.event === "confirm") {
          submitGraphReview({ decision: "confirm", proposalId });
        } else if (action.event === "reject") {
          setRejectProposalId(proposalId);
          setRejectReason("");
        } else if (action.event === "undo") {
          submitGraphReview({ decision: "undo", proposalId });
        }
        return;
      }

      // Aggregated question card (lg_goal_ask_batch): all sub-answers are
      // sent back to the Agent in one structured user message.
      if (
        action.componentType === "question_batch" &&
        action.event === "submit"
      ) {
        const answers = Array.isArray(action.payload.answers)
          ? action.payload.answers
          : [];
        const lines = answers
          .map((item, index) => {
            const record =
              item && typeof item === "object"
                ? (item as Record<string, unknown>)
                : {};
            const label =
              typeof record.labels === "string" ? record.labels : "";
            const value =
              typeof record.value === "string" ? record.value : "";
            const prompt =
              typeof record.prompt === "string"
                ? record.prompt
                : translateUi("问题 {v0}", "Question {v0}", { v0: String(index + 1) });
            return `${index + 1}. ${prompt} → ${label || value || translateUi("（跳过）", "(Skipped)")}`;
          })
          .filter(Boolean);
        void send(translateUi("【聚合问答】{v0}", "[Combined answers] {v0}", { v0: String(lines.join("；")) }), { graphAction: "none" });
        return;
      }

      // Two-way Goal draft editor (lg_goal_edit_draft): send the edited fields
      // back to the Agent as a structured user message so it can confirm the
      // Goal with the exact values the user changed.
      if (
        action.componentType === "goal_draft_editor" &&
        action.event === "submit"
      ) {
        const draftPayload =
          (action.payload.draft as Record<string, unknown> | undefined) ??
          action.payload;
        const draftText = JSON.stringify(draftPayload, null, 0);
        void send(
          translateUi("【目标草稿更新】请按我修改后的字段确认目标草稿：{v0}", "[Goal draft update] Confirm the goal draft using these edited fields: {v0}", { v0: String(draftText) }),
          { graphAction: "none" },
        );
        return;
      }

      if (action.event !== "submit" && action.event !== "create_plan" && action.event !== "open_plan") {
        return;
      }
      // Multi-question pager already formats a full summary with per-item grading.
      if (
        action.event === "submit" &&
        typeof action.payload.summaryText === "string" &&
        action.payload.summaryText.trim()
      ) {
        void send(action.payload.summaryText.trim(), { graphAction: "none" });
        return;
      }

      const labels = Array.isArray(action.payload.labels)
        ? action.payload.labels.filter(
            (item): item is string =>
              typeof item === "string" && Boolean(item.trim()),
          )
        : [];
      let answer =
        labels.join("、") ||
        (typeof action.payload.answer === "string"
          ? action.payload.answer
          : typeof action.payload.value === "string"
            ? action.payload.value
            : "");
      if (!answer) {
        if (action.event === "create_plan") {
          const location =
            typeof action.payload.location === "string"
              ? action.payload.location
              : translateUi("当前城市", "Current city");
          const condition =
            typeof action.payload.condition === "string"
              ? action.payload.condition
              : "";
          const temperature =
            typeof action.payload.temperature_c === "number"
              ? `${action.payload.temperature_c}°C`
              : "";
          answer = translateUi("请根据{v0}的天气（{v1} {v2}）生成明日学习计划", "Create tomorrow's learning plan based on the weather in {v0} ({v1} {v2})", { v0: String(location), v1: String(condition), v2: String(temperature) });
        } else if (action.event === "open_plan") {
          answer = translateUi("请根据卡片中的指标继续分析并给出下一步学习建议", "Continue the analysis using the metrics in this card and suggest the next learning steps");
        } else {
          answer = translateUi("跳过该问题", "Skip this question");
        }
      } else if (action.event === "submit") {
        answer = translateUi("我的回答：{v0}", "My answer: {v0}", { v0: String(answer) });
      }
      void send(answer, { graphAction: "none" });
    },
    [submitGraphReview, send, uiLocale()],
  );

  // Message rows intentionally skip changing inline callbacks in their memo
  // comparator. Pass a stable bridge so a restored graph never invokes a send
  // closure captured before its provider/model finished loading.
  const dispatchComponentAction = useLatestCallback(handleComponentAction);

  useEffect(() => {
    draftSessionCreationRef.current = null;
    if (promotingDraftSessionIdRef.current === sessionId) {
      promotingDraftSessionIdRef.current = null;
      setLocalMessages((current) => current.map((message) =>
        message.session_id === "new" ? { ...message, session_id: sessionId } : message,
      ));
      return;
    }
    if (preserveDraftForSessionRef.current === sessionId) {
      preserveDraftForSessionRef.current = null;
      setLocalMessages([]);
      return;
    }
    if (optimisticSessionId.current !== sessionId) {
      optimisticSessionId.current = null;
    }
    // Keep concurrent-session optimistic rows in localMessages so background
    // streams continue painting; the messages memo only shows this session.
    setEditingMessageId(null);
    setEditingMessageContent("");
    // The draft route may reuse the key it had before promotion. A reset
    // counter still clears PromptInput's internal files on a real switch back.
    setComposerInstanceKey((current) => current + 1);
    // Draft fields are scoped outside this component; switching must not erase them.
    setGraphAction("none");
    // Keep workspace defaults for a fresh /chat/new canvas; existing sessions
    // restore their own prefs via the sessionId effect above.
    if (sessionId === "new") {
      const defaults = defaultComposerPrefsForResponseMode(
        workspaceDefaultResponseMode,
      );
      setResponseMode(defaults.responseMode);
      setThinkingMode(defaults.thinkingMode);
      setSearchRoute(defaults.searchRoute);
    } else {
      // Do not force searchRoute to disabled when switching existing sessions —
      // the prefs restore effect owns that state.
    }
    setSelectionMenu(null);
    if (isSessionStreaming(sessionId)) {
      const handle = getSessionStream(sessionId);
      if (handle) {
        abortRef.current = handle.controller;
        activeStreamSessionId.current = sessionId;
        activeMessageId.current = handle.messageId;
      }
      setStatus("streaming");
    } else {
      // Detach UI control refs from any other session's background stream.
      abortRef.current = null;
      activeStreamSessionId.current = null;
      activeMessageId.current = null;
      setStatus("ready");
    }
    setRejectProposalId(null);
    setRejectReason("");
    setCloseDialogOpen(false);
    learningNodeRef.current = undefined;
    setLearningNode(undefined);
    clearLearningNodeContext();
  }, [conversationResetKey, sessionId, setLocalMessages, workspaceDefaultResponseMode]);

  useEffect(() => {
    const routeState = location.state as {
      pendingPrompt?: string;
      pendingFileIds?: string[];
      pendingAttachmentFiles?: FileRecord[];
      pendingGraphAction?: GraphAction;
      learningNode?: LearningNodeContext;
      targetMessageId?: string;
    } | null;
    const targetMessageId = routeState?.targetMessageId
      || new URLSearchParams(location.search).get("message");
    if (targetMessageId && history.isSuccess) {
      const finishMessageNavigation = () => {
        const search = new URLSearchParams(location.search);
        search.delete("message");
        const query = search.toString();
        const state = routeState ? { ...routeState } : null;
        if (state) delete state.targetMessageId;
        navigate(`${location.pathname}${query ? `?${query}` : ""}${location.hash}`, {
          replace: true,
          state,
        });
      };
      // Search can target assistant rows and history hidden by the DOM cap.
      // The stable mount host exists even before its lazy content is painted.
      setRevealedHistoryCount(historyTotalCount);
      let attempts = 0;
      let cancelled = false;
      let loadingOlder = false;
      const timer = window.setInterval(() => {
        const target = document.querySelector<HTMLElement>(
          `[data-message-mount-id="${CSS.escape(targetMessageId)}"]`,
        );
        if (target) {
          scrollMessageIntoView(targetMessageId, "center");
          // Consuming the route target must not trigger the initial bottom jump.
          initialScrolledSessionRef.current = sessionId;
          target.classList.add("ring-2", "ring-primary", "ring-offset-2");
          window.setTimeout(() => target.classList.remove("ring-2", "ring-primary", "ring-offset-2"), 1800);
          window.clearInterval(timer);
          finishMessageNavigation();
        } else if (historyHasMoreBefore) {
          if (loadingOlder) return;
          loadingOlder = true;
          void loadOlderMessages().then((loaded) => {
            if (!cancelled && loaded === false) {
              window.clearInterval(timer);
              toast.error(translateUi("未能定位到该消息，请重新搜索", "Message not found. Search again"));
              finishMessageNavigation();
            }
          }).catch(() => {
            if (!cancelled) {
              window.clearInterval(timer);
              toast.error(translateUi("加载历史消息失败，请重试", "Failed to load message history. Please retry"));
              finishMessageNavigation();
            }
          }).finally(() => { loadingOlder = false; });
        } else if (++attempts >= 12) {
          window.clearInterval(timer);
          toast.error(translateUi("未能定位到该消息，请重新搜索", "Message not found. Search again"));
          finishMessageNavigation();
        }
      }, 120);
      return () => { cancelled = true; window.clearInterval(timer); };
    }
    const pendingPrompt = routeState?.pendingPrompt;
    const requested = routeState?.learningNode;
    if (!pendingPrompt && !requested?.graphId) return;
    const intentKey = JSON.stringify([conversationResetKey, location.key]);
    if (handledRouteIntents.current.has(intentKey)) return;
    // Keep the complete intent until both the destination and its model are
    // ready. Clearing only learningNode first creates a second navigation
    // carrying the same pendingPrompt and can race the initial send.
    if (pendingPrompt && (
      !activeModelProvider || !selectedModel?.remote ||
      composerPrefsReadySessionId !== (sessionId || "new") ||
      (sessionId !== "new" && !history.isSuccess)
    )) return;
    if (requested?.graphId) {
      // A route intent may not override the session's durable node binding.
      if (!currentSession || currentSession.id !== sessionId) return;
      const matches = requested.graphId === currentSession.graph_id
        && (!requested.nodeId || requested.nodeId === currentSession.current_node_id);
      if (!matches) {
        handledRouteIntents.current.add(intentKey);
        navigate(`${location.pathname}${location.search}`, { replace: true });
        return;
      }
      const context = { ...requested, sessionId };
      learningNodeRef.current = context;
      setLearningNode(context);
      storeLearningNodeContext(context);
    }
    // Claim synchronously before navigating or entering async sandbox preflight.
    // Session/settings reset effects must never release this one-shot claim.
    handledRouteIntents.current.add(intentKey);
    navigate(`${location.pathname}${location.search}`, { replace: true });
    if (pendingPrompt) {
      if (pendingRouteAutoSends.current.has(conversationResetKey)) return;
      pendingRouteAutoSends.current.add(conversationResetKey);
      const pendingAttachmentFiles = routeState.pendingAttachmentFiles ?? [];
      const pendingFileIds = Array.from(
        new Set([
          ...(routeState.pendingFileIds ?? []),
          ...pendingAttachmentFiles.map((file) => file.id),
        ]),
      );
      void send(pendingPrompt, {
        fileIds: pendingFileIds,
        attachmentFiles: pendingAttachmentFiles,
        graphAction: routeState.pendingGraphAction,
      }).finally(() => {
        // A fresh user click after success or failure may submit again.
        pendingRouteAutoSends.current.delete(conversationResetKey);
      });
    }
  }, [
    activeModelProvider,
    selectedModel?.remote,
    composerPrefsReadySessionId,
    conversationResetKey,
    location.key,
    location.pathname,
    location.search,
    location.hash,
    location.state,
    navigate,
    send,
    history.isSuccess,
    historyTotalCount,
    historyHasMoreBefore,
    loadOlderMessages,
    scrollMessageIntoView,
    sessionId,
    currentSession?.id,
    currentSession?.graph_id,
    currentSession?.current_node_id,
  ]);

  useEffect(() => {
    const listener = (event: Event) => {
      const detail = (
        event as CustomEvent<{
          content?: string;
          autoSend?: boolean;
          graphAction?: GraphAction;
        }>
      ).detail;
      const content = detail?.content ?? "";
      if (!content.trim()) return;
      if (detail?.graphAction && detail.graphAction !== "none") {
        setGraphAction(detail.graphAction);
      }
      if (detail?.autoSend) {
        void send(content, {
          graphAction: detail.graphAction,
        });
        return;
      }
      // Fill composer only when autoSend is not requested.
      window.dispatchEvent(
        new CustomEvent("learngraph:composer-fill", {
          detail: { content },
        }),
      );
      void send(content, {
        graphAction: detail?.graphAction,
      });
    };
    window.addEventListener("learngraph:compose", listener);
    return () => window.removeEventListener("learngraph:compose", listener);
  }, [send]);

  // 分享直连：文件→挂附件、文本→填对话框（PendingShareConsumer 触发）
  useEffect(() => {
    const applied = new Set<string>();
    const listener = (event: Event) => {
      const detail = (
        event as CustomEvent<{ text?: string; files?: FileRecord[]; deliveryId?: string }>
      ).detail;
      if (!detail) return;
      if (detail.deliveryId && applied.has(detail.deliveryId)) {
        window.dispatchEvent(new CustomEvent(PREFILL_COMPOSER_APPLIED_EVENT, { detail: detail.deliveryId }));
        return;
      }
      if (detail.text?.trim()) {
        setComposerText((current) =>
          current ? `${current}
${detail.text!.trim()}` : detail.text!.trim(),
        );
      }
      if (detail.files?.length) {
        setPendingFiles((current) => {
          const existing = new Set(current.map((item) => item.id));
          return [
            ...current,
            ...detail.files!.filter((item) => !existing.has(item.id)),
          ];
        });
      }
      if (detail.deliveryId) {
        applied.add(detail.deliveryId);
        window.dispatchEvent(new CustomEvent(PREFILL_COMPOSER_APPLIED_EVENT, { detail: detail.deliveryId }));
      }
    };
    window.addEventListener(PREFILL_COMPOSER_EVENT, listener);
    window.dispatchEvent(new Event(PREFILL_COMPOSER_READY_EVENT));
    return () => window.removeEventListener(PREFILL_COMPOSER_EVENT, listener);
  }, [ setComposerText, setPendingFiles]);

  useEffect(() => {
    const listener = () => {
      void queryClient.invalidateQueries({
        queryKey: workspaceQueryKey(workspaceId, "messages", sessionId),
      });
      void queryClient.invalidateQueries({
        queryKey: workspaceQueryKey(workspaceId, "sessions"),
      });
    };
    window.addEventListener("learngraph:refresh-messages", listener);
    return () => window.removeEventListener("learngraph:refresh-messages", listener);
  }, [queryClient, sessionId, workspaceId]);

  useEffect(() => {
    const selectLearningNode = (event: Event) => {
      const detail = (event as CustomEvent<LearningNodeContext>).detail;
      if (!detail || typeof detail.graphId !== "string") return;
      // Read the saved binding at event time, including just-completed menu mutations.
      const boundSession = queryClient.getQueryData<Session[]>(
        workspaceQueryKey(workspaceId, "sessions"),
      )?.find((item) => item.id === sessionId);
      if (!matchesSessionLearningNode(sessionId, boundSession, detail)) return;
      const context = { ...detail, sessionId };
      const previousLabel = learningNodeRef.current?.nodeLabel;
      learningNodeRef.current = context;
      setLearningNode(context);
      storeLearningNodeContext(context);
      // Keep the composer in sync with the selected node: fill when empty, or
      // replace the previous auto draft. Leave real user edits untouched.
      if (context.nodeLabel) {
        const nextDraft = learningNodeComposerDraft(context.nodeLabel);
        setComposerText((current) =>
          isLearningNodeComposerDraft(current, previousLabel)
            ? nextDraft
            : current,
        );
        window.requestAnimationFrame(() =>
          composerTextareaRef.current?.focus(),
        );
      }
    };
    window.addEventListener(
      "learngraph:learning-node-selected",
      selectLearningNode,
    );
    return () =>
      window.removeEventListener(
        "learngraph:learning-node-selected",
        selectLearningNode,
      );
  }, [queryClient, sessionId, workspaceId, setComposerText]);

  useEffect(
    () => () => {
      dictationStopRequestedRef.current = true;
      const session = dictationCleanupSessionRef.current;
      if (session) session.degraded = true;
      dictationCleanupSessionRef.current = null;
      dictationSendRequestedRef.current = false;
      speechRecognitionRef.current?.abort();
      providerDictationRef.current?.abort();
      providerDictationRef.current = null;
    },
    [],
  );

  useEffect(() => {
    setVoiceBarActive(false);
    setHoldFinalizing(false);
    setHoldCanceling(false);
    return () => {
      const hold = holdRef.current;
      hold.canceled = true;
      hold.active = false;
      if (hold.timer != null) window.clearTimeout(hold.timer);
      hold.timer = null;
      hold.handle?.abort();
      hold.speech?.abort();
      hold.finishSpeech?.();
    };
  }, [conversationResetKey]);

  const dictationEngine = useMemo(() => {
    const apply = (session: DictationCleanupSession) => {
      // 新一轮听写开始后,旧会话的迟到整理结果不再写入输入框。
      if (dictationCleanupSessionRef.current !== session) return;
      const transcript = (
        session.cleaned +
        session.active +
        session.pending +
        session.interim
      ).trim();
      const nextText = [session.prefix, transcript]
        .filter(Boolean)
        .join(session.prefix ? " " : "");
      setComposerText((current) => {
        // 停止监听后,如果用户已手动编辑输入框,迟到的整理结果不再覆盖。
        if (session.recognitionEnded && current !== session.lastRendered)
          return current;
        session.lastRendered = nextText;
        return nextText;
      });
    };

    const finish = (session: DictationCleanupSession) => {
      if (dictationCleanupSessionRef.current === session)
        setDictationFinalizing(null);
    };

    async function flush(session: DictationCleanupSession): Promise<void> {
      if (session.inFlight) return;
      if (!dictationCleanupActive(session) || !session.pending.trim()) {
        if (session.pending) {
          session.cleaned += session.pending;
          session.pending = "";
          apply(session);
        }
        finish(session);
        return;
      }
      const chunk = session.pending.slice(0, DICTATION_CLEANUP_MAX_CHUNK_CHARS);
      session.pending = session.pending.slice(chunk.length);
      session.active = chunk;
      session.inFlight = true;
      const contextTail = (
        (session.prefix ? `${session.prefix} ` : "") + session.cleaned
      ).slice(-DICTATION_CLEANUP_CONTEXT_CHARS);
      try {
        const result = await cleanupDictation({
          text: chunk,
          context: contextTail,
          provider_id: session.providerId,
          model_id: session.modelId,
        });
        session.failures = 0;
        // 等待期间用户点击了跳过:废弃迟到的整理结果,保留原始转写。
        // 整段均为语气词时,整理结果可以为空字符串。
        session.cleaned += session.degraded ? chunk : result.text;
      } catch {
        // 失败时保留原始转写,内容永不丢失;连续失败则本次听写降级,
        // 停止继续发起计费调用。
        session.cleaned += chunk;
        session.failures += 1;
        if (
          session.failures >= DICTATION_CLEANUP_MAX_FAILURES &&
          !session.degraded
        ) {
          session.degraded = true;
          toast.message(translateUi("语音智能整理暂不可用", "Dictation cleanup is unavailable"), {
            description: translateUi("本次听写将保留原始转写。", "The original transcription will be kept."),
          });
        }
      } finally {
        session.active = "";
        session.inFlight = false;
      }
      apply(session);
      if (session.pending) void flush(session);
      else finish(session);
    }

    return {
      apply,
      // 仅在听写结束后调用:一次性整理全部原始转写(超长时按序分段)。
      polish: (session: DictationCleanupSession) => void flush(session),
    };
  }, [setComposerText, uiLocale()]);

  // 听写结束后的共享收尾:有待整理文本且未跳过则进入润色阶段,否则直接
  // 采用原始转写并收起标签。
  const finishDictationSession = useCallback(
    (session: DictationCleanupSession) => {
      if (dictationCleanupSessionRef.current !== session) return;
      session.recognitionEnded = true;
      // 实时听写可能残留未定稿的 partial 文本,并入待整理内容以免丢失。
      if (session.interim) {
        session.pending += session.interim;
        session.interim = "";
      }
      if (dictationCleanupActive(session) && session.pending.trim()) {
        setDictationFinalizing("polishing");
        dictationEngine.polish(session);
      } else {
        if (session.pending) {
          session.cleaned += session.pending;
          session.pending = "";
          dictationEngine.apply(session);
        }
        setDictationFinalizing(null);
      }
    },
    [dictationEngine],
  );

  const toggleDictation = useCallback(() => {
    if (isListening) {
      dictationStopRequestedRef.current = true;
      const providerDictation = providerDictationRef.current;
      if (providerDictation) {
        const session = dictationCleanupSessionRef.current;
        setIsListening(false);
        // 云端听写收尾:先等剩余语音段转写返回,再进入(可选的)润色。
        setDictationFinalizing("transcribing");
        void providerDictation.stop().then(() => {
          if (providerDictationRef.current === providerDictation)
            providerDictationRef.current = null;
          const current = dictationCleanupSessionRef.current;
          if (current && current === session) finishDictationSession(current);
          else setDictationFinalizing(null);
        });
        return;
      }
      if (speechRecognitionRef.current) speechRecognitionRef.current.stop();
      else {
        setIsListening(false);
        setDictationFinalizing("transcribing");
      }
      return;
    }

    // 已配置云端 ASR 时优先使用:麦克风持续采集(长会话,不因识别轮次
    // 中断),保留 ASR 服务原生的标点推断。realtime 模型走 WebSocket
    // 实时长连接(partial 逐字上屏);非 realtime 模型在自然停顿处切段上传。
    if (asrAvailable && dictationOrchestratorSupported()) {
      const session: DictationCleanupSession = {
        prefix: composerText.trimEnd(),
        cleaned: "",
        active: "",
        pending: "",
        interim: "",
        cleanupEnabled: isChatDictationCleanupEnabled(settings.data),
        degraded: false,
        failures: 0,
        inFlight: false,
        recognitionEnded: false,
        providerId: dictationCleanupModel.provider_id ?? activeModelProvider?.id,
        modelId: dictationCleanupModel.model_id ?? (selectedModelId || undefined),
        lastRendered: null,
      };
      dictationStopRequestedRef.current = false;
      setDictationFinalizing(null);
      dictationCleanupSessionRef.current = session;
      resetDictationFinal();
      const appendFinalText = (text: string) => {
        const clean = dedupeDictationFinal(text);
        if (!clean) return;
        // 中英文混排:两侧都是字母数字时补一个空格再拼接。
        const joiner =
          session.pending &&
          /[A-Za-z0-9]$/.test(session.pending) &&
          /^[A-Za-z0-9]/.test(clean)
            ? " "
            : "";
        session.pending += joiner + clean;
      };
      const handleFatal = (message: string) => {
        if (dictationCleanupSessionRef.current !== session) return;
        dictationSendRequestedRef.current = false;
        toast.error(message);
        providerDictationRef.current = null;
        setIsListening(false);
        if (dictationCleanupSessionRef.current === session)
          finishDictationSession(session);
      };
      // 双通道自动降级：realtime WS 失败/超时自动切换分段上传（编排层处理），
      // 已定稿文本按 onFinal 语义保留；两个通道都未配置时提前提示。
      if (!asrRealtimeConfigured && !storedAudioTranscriptionProvider) {
        handleFatal(translateUi("尚未配置文件/分段转写模型", "No file or segment transcription model configured"));
        return;
      }
      const asrLanguageValue =
        asrLanguage && asrLanguage !== "auto" ? asrLanguage : undefined;
      const transcribeSegment = async (segment: Blob) => {
        if (!storedAudioTranscriptionProvider)
          throw new Error(translateUi("尚未配置文件/分段转写模型", "No file or segment transcription model configured"));
        return (
          await transcribeDictationSegment(segment, {
            provider_id: storedAudioTranscriptionProvider.id,
            model_id: providerAsrModelId(
              storedAudioTranscriptionProvider,
              "stored",
            ),
            language: asrLanguageValue,
          })
        ).text;
      };
      setIsListening(true);
      startDictationOrchestrator({
        realtime:
          asrRealtimeConfigured && asrVadMode !== "local_only"
            ? {
                providerId: realtimeAudioTranscriptionProvider!.id,
                modelId: realtimeAudioTranscriptionModel,
                language: asrLanguageValue,
                hotwords: asrHotwords.map((item) => item.text),
              }
            : undefined,
        adaptiveVad: asrVadAdaptive,
        onLevel: setVoiceLevel,
        transcribeSegment,
        onPartial: (text) => {
          if (dictationCleanupSessionRef.current !== session) return;
          session.interim = text;
          dictationEngine.apply(session);
        },
        onFinal: (text) => {
          if (dictationCleanupSessionRef.current !== session) return;
          session.interim = "";
          appendFinalText(text);
          dictationEngine.apply(session);
        },
        onDegrade: (message) => {
          if (dictationCleanupSessionRef.current !== session) return;
          toast.message(message, {
            description: translateUi("已定稿文本会保留，可直接继续说话。", "Finalized text will be kept. You can continue speaking."),
          });
          session.interim = "";
          dictationEngine.apply(session);
        },
        onFatal: (message) => handleFatal(message),
      })
        .then((handle) => {
          if (dictationCleanupSessionRef.current !== session || session.recognitionEnded) {
            handle.abort();
            return;
          }
          providerDictationRef.current = handle;
          if (dictationStopRequestedRef.current) {
            void handle.stop().then(() => finishDictationSession(session));
          }
        })
        .catch((error: unknown) => {
          setIsListening(false);
          setDictationFinalizing(null);
          dictationSendRequestedRef.current = false;
          if (dictationCleanupSessionRef.current === session)
            dictationCleanupSessionRef.current = null;
          toast.error(
            error instanceof Error && error.message
              ? error.message
              : translateUi("无法启动语音转写", "Unable to start transcription"),
          );
        });
      return;
    }

    const speechWindow = window as Window & {
      SpeechRecognition?: BrowserSpeechRecognitionConstructor;
      webkitSpeechRecognition?: BrowserSpeechRecognitionConstructor;
    };
    const SpeechRecognition =
      speechWindow.SpeechRecognition ?? speechWindow.webkitSpeechRecognition;
    if (!SpeechRecognition) {
      toast.message(translateUi("当前浏览器不支持语音转写", "This browser does not support transcription"), {
        description:
          translateUi("语音输入需要 Chrome 或 Edge。也可以在工作区设置中配置转写模型，改由云端 ASR 提供语音输入。", "Voice input requires Chrome or Edge. You can also configure a transcription model in workspace settings to use cloud ASR."),
        duration: 8000,
        action: {
          label: translateUi("前往设置", "Open settings"),
          onClick: () => void navigate(`/w/${workspaceId}/settings/providers`),
        },
      });
      return;
    }

    const recognition = new SpeechRecognition();
    // 会话状态跨浏览器自动重启保留:静音超时结束一轮识别后 event.results
    // 会清空,已定稿/已整理的文本都保存在这里。
    const session: DictationCleanupSession = {
      prefix: composerText.trimEnd(),
      cleaned: "",
      active: "",
      pending: "",
      interim: "",
      cleanupEnabled: shouldFallbackEnableDictationCleanup(settings.data),
      degraded: false,
      failures: 0,
      inFlight: false,
      recognitionEnded: false,
      providerId: dictationCleanupModel.provider_id ?? activeModelProvider?.id,
      modelId: dictationCleanupModel.model_id ?? (selectedModelId || undefined),
      lastRendered: null,
    };
    recognition.lang = navigator.language.startsWith("zh")
      ? "zh-CN"
      : navigator.language || "zh-CN";
    recognition.continuous = true;
    recognition.interimResults = true;
    recognition.onresult = (event) => {
      let finalText = "";
      let interimText = "";
      for (
        let index = event.resultIndex;
        index < event.results.length;
        index += 1
      ) {
        const result = event.results[index];
        const text = result[0]?.transcript ?? "";
        if (result.isFinal) finalText += text;
        else interimText += text;
      }
      session.interim = interimText;
      // 讲话过程中只累计原始转写,LLM 整理推迟到本次听写结束后一次完成。
      if (finalText) session.pending += finalText;
      dictationEngine.apply(session);
    };
    recognition.onerror = (event) => {
      if (
        event.error === "not-allowed" ||
        event.error === "service-not-allowed"
      ) {
        dictationStopRequestedRef.current = true;
        toast.error(translateUi("未获得麦克风权限", "Microphone access denied"));
      } else if (event.error === "aborted") {
        dictationStopRequestedRef.current = true;
      }
      // 其他错误(如 no-speech 静音超时、network 抖动)不终止,
      // 交给 onend 自动重启,直到用户手动关闭。
    };
    recognition.onend = () => {
      // 一轮识别结束后,未定稿的临时结果不会再收到 final 事件,
      // 并入待整理文本以免内容丢失。
      if (session.interim) {
        session.pending += session.interim;
        session.interim = "";
      }
      const finishDictation = () => {
        setIsListening(false);
        speechRecognitionRef.current = null;
        // 语音结束才触发 LLM 整理;进行中可点击「正在润色」标签跳过。
        finishDictationSession(session);
      };
      if (dictationStopRequestedRef.current) {
        finishDictation();
        return;
      }
      // 静音超时等轮次结束:仅累计原始转写并自动重启,不在中途整理。
      try {
        recognition.start();
      } catch {
        finishDictation();
        toast.message(translateUi("语音转写已停止", "Transcription stopped"), { description: translateUi("请稍后再试。", "Please try again later.") });
      }
    };

    dictationStopRequestedRef.current = false;
    speechRecognitionRef.current = recognition;
    // 新一轮听写取代旧会话:未完成的润色不再写回输入框,同步收起标签。
    setDictationFinalizing(null);
    dictationCleanupSessionRef.current = session;
    try {
      recognition.start();
      setIsListening(true);
    } catch {
      speechRecognitionRef.current = null;
      dictationCleanupSessionRef.current = null;
      toast.error(translateUi("无法启动语音转写", "Unable to start transcription"));
    }
  }, [
    activeModelProvider?.id,
    asrAvailable,
    asrHotwords,
    asrLanguage,
    asrRealtimeConfigured,
    asrVadAdaptive,
    asrVadMode,
    composerText,
    dictationCleanupModel,
    dictationEngine,
    finishDictationSession,
    isListening,
    navigate,
    realtimeAudioTranscriptionModel,
    realtimeAudioTranscriptionProvider,
    selectedModelId,
    settings.data,
    storedAudioTranscriptionProvider,
    workspaceId,
   uiLocale()]);

  // ------------------------------------------------------------------ //
  // 长按语音条（push-to-talk）
  // ------------------------------------------------------------------ //
  const beginHoldDictation = () => {
    if (holdRef.current.active || isListening || holdFinalizing || dictationFinalizing || voiceBlocksComposer || sessionIsClosed || goalFlow.busy) return;
    if (composerText.trim().length > 0) return;
    // Each gesture owns its callbacks, including the results returned by stop().
    const hold = { ...holdRef.current, active: true, canceled: false, starting: null as Promise<DictationOrchestratorHandle> | null, finishSpeech: null as (() => void) | null, final: "", interim: "", handle: null as DictationOrchestratorHandle | null, speech: null as BrowserSpeechRecognition | null };
    holdRef.current = hold;
    resetDictationFinal();
    setVoiceBarActive(true);
    setVoiceLevel(0);
    const acceptsResults = () => holdRef.current === hold && !hold.canceled;
    const fail = (message: string) => {
      if (!acceptsResults()) return;
      hold.canceled = true;
      hold.active = false;
      hold.handle?.abort();
      setVoiceBarActive(false);
      setHoldFinalizing(false);
      toast.error(message);
    };
    if (asrAvailable && dictationOrchestratorSupported()) {
      const language = asrLanguage !== "auto" ? asrLanguage : undefined;
      hold.starting = startDictationOrchestrator({
        realtime: asrRealtimeConfigured && asrVadMode !== "local_only" ? {
          providerId: realtimeAudioTranscriptionProvider!.id,
          modelId: realtimeAudioTranscriptionModel,
          language,
          hotwords: asrHotwords.map((item) => item.text),
        } : undefined,
        adaptiveVad: asrVadAdaptive,
        transcribeSegment: async (segment) => {
          if (!storedAudioTranscriptionProvider) throw new Error(translateUi("尚未配置文件/分段转写模型", "No file or segment transcription model configured"));
          return (await transcribeDictationSegment(segment, {
            provider_id: storedAudioTranscriptionProvider.id,
            model_id: providerAsrModelId(storedAudioTranscriptionProvider, "stored"),
            language,
          })).text;
        },
        onLevel: (level) => { if (acceptsResults()) setVoiceLevel(level); },
        onPartial: (text) => { if (acceptsResults()) hold.interim = text; },
        onFinal: (text) => {
          if (!acceptsResults()) return;
          const clean = dedupeDictationFinal(text);
          if (clean) hold.final += clean;
          hold.interim = "";
        },
        onDegrade: (message) => { if (acceptsResults()) toast.message(message); },
        onFatal: fail,
      });
      void hold.starting.then((handle) => {
        if (!acceptsResults()) handle.abort();
        else hold.handle = handle;
      }).catch((error: unknown) => fail(error instanceof Error ? error.message : translateUi("无法启动语音转写", "Unable to start transcription")));
      return;
    }
    const speechWindow = window as Window & {
      SpeechRecognition?: BrowserSpeechRecognitionConstructor;
      webkitSpeechRecognition?: BrowserSpeechRecognitionConstructor;
    };
    const SpeechRecognition = speechWindow.SpeechRecognition ?? speechWindow.webkitSpeechRecognition;
    if (!SpeechRecognition) { fail(translateUi("当前浏览器不支持语音转写，请先配置 ASR 模型", "This browser does not support transcription. Configure an ASR model first")); return; }
    const recognition = new SpeechRecognition();
    hold.speech = recognition;
    recognition.lang = asrLanguage !== "auto" ? asrLanguage : navigator.language || "zh-CN";
    recognition.continuous = true;
    recognition.interimResults = true;
    recognition.onresult = (event) => {
      if (!acceptsResults()) return;
      let interim = "";
      for (let index = event.resultIndex; index < event.results.length; index += 1) {
        const result = event.results[index];
        if (result.isFinal) hold.final += result[0]?.transcript ?? "";
        else interim += result[0]?.transcript ?? "";
      }
      hold.interim = interim;
    };
    recognition.onerror = (event) => {
      if (event.error === "not-allowed" || event.error === "service-not-allowed") fail(translateUi("未获得麦克风权限", "Microphone access denied"));
    };
    recognition.onend = () => {
      if (!hold.active) { hold.finishSpeech?.(); return; }
      if (!acceptsResults()) return;
      try { recognition.start(); } catch { fail(translateUi("语音转写已停止，请稍后再试", "Transcription stopped. Please try again later")); }
    };
    try { recognition.start(); } catch { fail(translateUi("无法启动语音转写", "Unable to start transcription")); }
  };

  const endHoldDictation = async (send: boolean) => {
    const hold = holdRef.current;
    if (!send) {
      hold.canceled = true;
      hold.active = false;
      hold.handle?.abort();
      hold.speech?.abort();
      hold.finishSpeech?.();
      setVoiceBarActive(false);
      setHoldFinalizing(false);
      setHoldCanceling(false);
      return;
    }
    if (!hold.active) return;
    hold.active = false;
    setHoldFinalizing(true);
    setHoldCanceling(false);
    try {
      // Release may happen during getUserMedia / WebSocket setup.
      const handle = hold.handle ?? await hold.starting;
      if (hold.canceled || holdRef.current !== hold) { handle?.abort(); return; }
      if (handle) await handle.stop();
      else if (hold.speech) await new Promise<void>((resolve) => {
        const timer = window.setTimeout(resolve, 2000);
        hold.finishSpeech = () => { window.clearTimeout(timer); resolve(); };
        hold.speech!.stop();
      });
      if (hold.canceled || holdRef.current !== hold) return;
      const text = `${hold.final}${hold.interim}`.trim();
      hold.canceled = true;
      if (text) void submitPrompt({ text, files: [] });
      else toast.message(translateUi("未识别到语音，请重试", "No speech detected. Please retry"));
    } catch (error) {
      if (!hold.canceled) toast.error(error instanceof Error ? error : translateUi("语音转写失败", "Transcription failed"));
      hold.handle?.abort();
    } finally {
      hold.canceled = true;
      if (holdRef.current === hold) {
        setVoiceBarActive(false);
        setHoldFinalizing(false);
        setVoiceLevel(0);
      }
    }
  };

  const handleComposerPointerDown = (event: ReactPointerEvent<HTMLTextAreaElement>) => {
    if (composerHasDraft || voiceBarActive || isListening || holdFinalizing || dictationFinalizing || voiceBlocksComposer || sessionIsClosed || goalFlow.busy) return;
    if (holdRef.current.timer != null) return;
    if (event.pointerType !== "mouse" || event.button !== 0) return;
    const hold = holdRef.current;
    hold.startY = event.clientY;
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // ignore
    }
    hold.timer = window.setTimeout(() => {
      hold.timer = null;
      beginHoldDictation();
    }, 500);
  };
  const handleComposerPointerUp = (event: ReactPointerEvent<HTMLTextAreaElement>) => {
    const hold = holdRef.current;
    if (hold.timer != null) {
      window.clearTimeout(hold.timer);
      hold.timer = null;
    }
    if (!hold.active) return;
    const swipedUp = hold.startY - event.clientY > 80;
    endHoldDictation(!swipedUp);
  };
  const handleComposerPointerCancel = () => {
    const hold = holdRef.current;
    if (hold.timer != null) {
      window.clearTimeout(hold.timer);
      hold.timer = null;
    }
    if (hold.active) endHoldDictation(false);
  };
  const handleComposerPointerMove = (event: ReactPointerEvent<HTMLTextAreaElement>) => {
    const hold = holdRef.current;
    if (!hold.active) {
      if (hold.timer != null && Math.abs(hold.startY - event.clientY) > 12) {
        window.clearTimeout(hold.timer);
        hold.timer = null;
      }
      return;
    }
    setHoldCanceling(hold.startY - event.clientY > 80);
  };

  useEffect(() => {
    if (!dictationSendRequestedRef.current || isListening || dictationFinalizing) return;
    dictationSendRequestedRef.current = false;
    if (composerText.trim()) void submitPrompt({ text: composerText, files: [] });
  }, [isListening, dictationFinalizing, composerText, submitPrompt]);

  const skipDictationFinalizing = useCallback(() => {
    // 跳过收尾:转写阶段丢弃未完成的语音段,润色阶段废弃在途整理结果,
    // 两种情况都立即采用已有的原始转写。
    providerDictationRef.current?.abort();
    providerDictationRef.current = null;
    setDictationFinalizing(null);
    const session = dictationCleanupSessionRef.current;
    if (!session) return;
    session.degraded = true;
    if (session.interim) {
      session.pending += session.interim;
      session.interim = "";
    }
    if (!session.inFlight && session.pending) {
      session.cleaned += session.pending;
      session.pending = "";
      dictationEngine.apply(session);
    }
  }, [dictationEngine]);

  const branch = useMutation({
    // 标题交给后端：只有后端能看到该会话下已有多少兄弟分支，才能算出「原会话名（n）」。
    mutationFn: (messageId: string) => branchSession(sessionId, messageId),
    onSuccess: (session) => {
      inheritSessionComposerPrefs(sessionId, session.id);
      rememberCreatedSession(session);
      navigate(`/w/${workspaceId}/chat/${session.id}`);
    },
    onError: (error) => toast.error(error),
  });
  const editMessage = useMutation<
    boolean,
    Error,
    { content: string; messageId: string; sourceSessionId: string }
  >({
    mutationFn: async ({ content, messageId, sourceSessionId }) => {
      const answer = messages.find(
        (message) => message.role === "assistant" && message.parent_message_id === messageId,
      );
      await retry.mutateAsync({
        messageId: answer?.id ?? `edit-answer-${createUuid()}`,
        requestMessageId: messageId,
        sourceSessionId,
        payload: {
          edited_content: content,
          provider_id: activeModelProvider?.id,
          model_id: selectedModelId || undefined,
          thinking_mode: effectiveThinkingMode,
          agent_mode: effectiveAgentMode,
          require_stream_svg: requireStreamSvg,
          search_route: searchRoute,
          web_search: searchRoute !== "disabled",
        },
      });
      return true;
    },
    onSuccess: (updated) => {
      if (!updated) return;
      setEditingMessageId(null);
      setEditingMessageContent("");
    },
  });
  const reconcileRetryHistory = async (
    sourceSessionId: string,
    messageId: string,
    minimumVersion: number,
    statuses: readonly string[],
  ) => {
    const sourceMessage = await confirmedSessionMessages(
      sourceSessionId,
      messageId,
      statuses,
      minimumVersion,
    );
    queryClient.setQueryData<Message[]>(
      workspaceQueryKey(workspaceId, "messages", sourceSessionId),
      (current) => mergeMessageIntoCache(current, sourceMessage),
    );
    if (sessionId !== sourceSessionId) {
      // Retry versions live on the source session; just invalidate the viewing
      // session cache rather than re-fetching a full timeline.
      void queryClient.invalidateQueries({ queryKey: workspaceQueryKey(workspaceId, "messages", sessionId) });
    }
    return sourceMessage;
  };
  const retry = useMutation<
    { messageId: string; expectedVersion: number; status: "cancelled" | "completed"; tempId: string },
    Error,
    {
      messageId: string;
      requestMessageId?: string;
      sourceSessionId: string;
      payload: MessageRetryRequest;
    }
  >({
    mutationFn: async ({
      messageId,
      requestMessageId,
      sourceSessionId,
      payload,
    }) => {
      setStatus("submitted");
      latestOperationId.current += 1;
      const stamp = Date.now();
      const tempId = `temp-retry-${stamp}`;
      const sourceMessage =
        queryClient
          .getQueryData<Message[]>(workspaceQueryKey(workspaceId, "messages", sourceSessionId))
          ?.find((message) => message.id === messageId) ??
        messages.find((message) => message.id === messageId);
      const currentVersion = sourceMessage?.version ?? 0;
      const expectedVersion = currentVersion + 1;
      retryExpectedVersionRef.current = expectedVersion;
      const retryMessage: Message = {
        id: tempId,
        workspace_id: workspaceId,
        session_id: sourceSessionId,
        parent_message_id: requestMessageId ?? messageId,
        role: "assistant",
        version: expectedVersion,
        status: "streaming",
        content: "",
        parts: [],
        provider_trace: sourceMessage ? { optimistic_target_message_id: messageId } : {},
        created_at: new Date().toISOString(),
      };
      const traceId = createUuid();
      beginStreamStats(tempId, Date.now(), { traceId, start: performance.now(), marks: {} });
      setLocalMessages((current) => [...current, retryMessage]);
      const controller = new AbortController();
      abortRef.current = controller;
      activeMessageId.current = messageId;
      activeStreamSessionId.current = sourceSessionId;
      registerSessionStream(sourceSessionId, controller, messageId);
      markSessionRunning(sourceSessionId, true);
      markSessionTouched(sourceSessionId);
      const isViewingRetry = () =>
        viewingSessionIdRef.current === sourceSessionId;
      let completed = false;
      let terminalFailure = "";
      let lastEventId = "";
      let messageVersionId = "";
      let persistedMessageId = messageId;
      const seenEventIds = new Set<string>();
      let lastEventSeq = 0;
      const frameQueue = createStreamRenderQueue(
        (updates) =>
          setLocalMessages((current) =>
            current.map((message) =>
              message.id === tempId
                ? applyStreamUpdates(message, updates)
                : message,
            ),
          ),
        { isViewing: isViewingRetry },
      );
      const consumeRetryEvent = (data: Record<string, unknown>) => {
        const eventId =
          typeof data.event_id === "string" ? data.event_id : "";
        const sequence =
          typeof data.sequence === "number" ? data.sequence : 0;
        if (sequence > 0) {
          if (sequence <= lastEventSeq) return;
          lastEventSeq = sequence;
        } else if (eventId && seenEventIds.has(eventId)) {
          return;
        } else if (eventId) {
          seenEventIds.add(eventId);
        }
        if (eventId) lastEventId = eventId;
        if (
          typeof data.message_version_id === "string" &&
          data.message_version_id
        )
          messageVersionId = data.message_version_id;
        if (typeof data.message_id === "string") {
          persistedMessageId = data.message_id;
          if (isViewingRetry()) activeMessageId.current = data.message_id;
          setSessionStreamMessageId(sourceSessionId, data.message_id);
        }
        const type = streamEventType(data);
        if (type === "message.completed" || type === "message.interrupted") completed = true;
        handleCompactionStreamEvent(
          type,
          typeof data.payload === "object" && data.payload !== null
            ? (data.payload as Record<string, unknown>)
            : undefined,
          sourceSessionId,
        );
        if (type === "message.failed")
          terminalFailure = translateUi("重新生成失败，可再次重试。", "Regeneration failed. You can retry.");
        if (type === "message.cancelled") terminalFailure = translateUi("生成已取消。", "Generation canceled.");
        if ((type || isMessagePart(data.part)) && isViewingRetry())
          setStatus("streaming");
        frameQueue.push(data);
      };
      try {
        let streamError: unknown;
        try {
          markTurn(tempId, 'dispatch1');
          for await (const event of retrySessionMessage(
            sourceSessionId,
            requestMessageId ?? messageId,
            payload,
            { signal: controller.signal, headers: { 'X-Chat-Trace': traceId } },
          )) {
            const data = streamData(event.data);
            markTurn(tempId, 'event1');
            recordStreamDelta(tempId, deltaTextOf(data));
            consumeRetryEvent(data);
          }
        } catch (error) {
          if (controller.signal.aborted) throw error;
          streamError = error;
        }
        if (!completed && !terminalFailure && streamError && messageVersionId) {
          toast.message(translateUi("重试连接中断，正在续接持久事件…", "Retry connection interrupted. Reconnecting to saved events…"));
          for (let attempt = 0; attempt < 20; attempt += 1) {
            if (controller.signal.aborted) throw streamError;
            try {
              const replay = await listSessionMessageEvents(
                sourceSessionId,
                persistedMessageId,
                {
                  afterEventId: lastEventId || undefined,
                  messageVersionId,
                  signal: controller.signal,
                },
              );
              replay.forEach((event) =>
                consumeRetryEvent(event as Record<string, unknown>),
              );
            } catch {
              // A transient GET failure is retried without starting a new version.
            }
            if (completed || terminalFailure) break;
            await new Promise((resolve) => window.setTimeout(resolve, 250));
          }
        }
        await frameQueue.drain();
        if (terminalFailure) throw new Error(terminalFailure);
        if (!controller.signal.aborted && !completed)
          throw (
            streamError instanceof Error
              ? streamError
              : new Error(translateUi("重试消息流结束，但没有收到完成事件。", "The retry stream ended without a completion event."))
          );
      } catch (error) {
        if (controller.signal.aborted) {
          await frameQueue.drain();
          const confirmed = await reconcileRetryHistory(sourceSessionId, persistedMessageId, expectedVersion, TERMINAL_MESSAGE_STATUSES);
          completed = confirmed.status === "completed";
          if (!completed && confirmed.status !== "cancelled") throw new Error(translateUi("生成已停止，但服务端记录为失败或中断；阶段输出已保留。", "Generation stopped, but the server recorded a failure or interruption. Partial output was kept."));
        }
        else {
          await frameQueue.drain();
          if (isViewingRetry()) {
            setLocalMessages((current) =>
              current.map((message) =>
                message.id === tempId
                  ? {
                      ...message,
                      status: "failed",
                      parts: [
                        ...message.parts,
                        {
                          id: `retry-error-${stamp}`,
                          type: "error",
                          status: "failed",
                          content:
                            error instanceof Error ? error.message : translateUi("重试失败", "Retry failed"),
                        },
                      ],
                    }
                  : message,
              ),
            );
          }
          throw error;
        }
      } finally {
        clearSessionStream(sourceSessionId, controller);
        if (abortRef.current === controller) {
          abortRef.current = null;
          activeMessageId.current = null;
          activeStreamSessionId.current = null;
        }
      }
      return {
        messageId: persistedMessageId,
        expectedVersion,
        status: completed ? "completed" : "cancelled",
        tempId,
      };
    },
    onSuccess: async (result, variables) => {
      markSessionGenerationFinished(variables.sourceSessionId, {
        viewing: viewingSessionIdRef.current === variables.sourceSessionId,
      });
      try {
        await reconcileRetryHistory(
          variables.sourceSessionId,
          result.messageId,
          result.expectedVersion,
          [result.status],
        );
      } catch {
        retryExpectedVersionRef.current = 0;
        if (viewingSessionIdRef.current === variables.sourceSessionId) {
          setStatus("ready");
          toast.message(translateUi("回答已更新，消息记录正在后台同步。", "Answer updated. Message history is syncing in the background."));
        }
        void Promise.all([
          queryClient.invalidateQueries({ queryKey: workspaceQueryKey(workspaceId, "messages", sessionId) }),
          queryClient.invalidateQueries({
            queryKey: workspaceQueryKey(workspaceId, "messages", variables.sourceSessionId),
          }),
          queryClient.invalidateQueries({
            queryKey: workspaceQueryKey(workspaceId, "message-versions", variables.sourceSessionId),
          }),
        ]);
        return;
      }
      if (viewingSessionIdRef.current === variables.sourceSessionId) {
        setRetryTarget(null);
        setStatus("ready");
      }
      // Drop the optimistic retry row whether or not the user is still viewing
      // this session — otherwise concurrent retries accumulate in localMessages.
      setLocalMessages((current) =>
        current.filter((message) => message.id !== result.tempId),
      );
      void queryClient.invalidateQueries({
        queryKey: workspaceQueryKey(workspaceId, "message-versions", variables.sourceSessionId),
      });
      retryExpectedVersionRef.current = 0;
    },
    onError: async (error, variables) => {
      markSessionGenerationFinished(variables.sourceSessionId, {
        viewing: viewingSessionIdRef.current === variables.sourceSessionId,
        error: true,
      });
      try {
        await reconcileRetryHistory(
          variables.sourceSessionId,
          variables.messageId,
          retryExpectedVersionRef.current,
          TERMINAL_MESSAGE_STATUSES,
        );
        setLocalMessages((current) =>
          current.filter(
            (message) =>
              message.provider_trace?.optimistic_target_message_id !==
              variables.messageId,
          ),
        );
      } catch {
        void Promise.all([
          queryClient.invalidateQueries({
            queryKey: workspaceQueryKey(workspaceId, "messages", variables.sourceSessionId),
          }),
          queryClient.invalidateQueries({ queryKey: workspaceQueryKey(workspaceId, "messages", sessionId) }),
        ]);
      }
      void queryClient.invalidateQueries({
        queryKey: workspaceQueryKey(workspaceId, "message-versions", variables.sourceSessionId),
      });
      retryExpectedVersionRef.current = 0;
      setStatus("ready");
      toast.error(error);
    },
    onSettled: async (_result, _error, variables) => {
      if (variables.requestMessageId) {
        await queryClient.invalidateQueries({
          queryKey: workspaceQueryKey(workspaceId, "messages", variables.sourceSessionId),
        });
      }
    },
  });

  const mentionMatch = composerText.match(/(^|\s)@([^\s@]*)$/u);
  const mentionQuery = mentionMatch?.[2]?.toLocaleLowerCase() ?? "";
  const libraryFileMentions = useQuery({
    queryKey: workspaceQueryKey(workspaceId, "files", "mention", mentionQuery),
    queryFn: () => listFiles({ q: mentionQuery || undefined, limit: 8 }),
    enabled: Boolean(mentionMatch && !goalMode && !sessionIsClosed),
    staleTime: 15_000,
  });
  const goalComposerLocked = Boolean(
    goalMode &&
      !effectiveAgentMode &&
      goalFlow.stage !== "capture",
  );
  // 右槽（输入框右下角那一格）三态判定，2026-09-17 修订。
  //
  // 这里原来是「输入框为空 → 只渲染全双工语音入口 / 有文字 → 只渲染发送键」的
  // 二选一，于是「回答进行中」这个恰恰最需要中断的场景落在空输入框那一支，
  // 中断键根本不挂载；而 `queueOnClick`（有文字 + 正在回答 = 排队发送）又把
  // `onStop` 抹成 undefined，onStop 分支成了死代码。现在把三态显式写开：
  //
  //   非语音模式 + 空文字 + 正在回答 -> 中断键，占用语音入口的格子
  //   非语音模式 + 空文字 + 空闲     -> 全双工语音入口，且这是它唯一可用的时机
  //   其余（有文字、语音模式内）     -> 沿用原语义，有文字时仍走排队发送
  //
  // 目标流程（`goalFlow.busy`）没有取消 API，期间不给中断键，语音入口维持
  // 渲染但置灰 —— 否则那一格会空掉。
  const acpInterruptible = acpSession.isActive && acpSession.isStreaming;
  const voiceDialBlocked = streamOrSubmitted || acpInterruptible || goalFlow.busy || longGoalActive || stopState.phase !== "idle";
  const composerShowsInterrupt =
    !voiceModeOpen && !composerHasDraft && (streamOrSubmitted || acpInterruptible) && !goalFlow.busy;
  const showComposerSubmit = composerHasDraft || composerShowsInterrupt;
  const enterGoalMode = useCallback(() => {
    goalModeExitedManuallyRef.current = false;
    setDismissedMention(composerText);
    setGraphAction("none");
    setSearchRoute("disabled");
    setGenerationMode("text");
    setGoalInputScope(conversationResetKey);
    window.requestAnimationFrame(() => composerTextareaRef.current?.focus({ preventScroll: true }));
  }, [composerText, conversationResetKey, setGenerationMode]);

  const leaveGoalMode = useCallback(() => {
    // Manual exit is the only way to cancel a session's goal state: forget the
    // stored flag, the capture draft and any saved wizard progress.
    goalModeExitedManuallyRef.current = true;
    setGoalInputScope(null);
    window.dispatchEvent(new CustomEvent("learngraph:goal-graph-preview", {
      detail: { scopeKey: conversationResetKey, phase: "draft", graphNodes: [], graphEdges: [] },
    }));
    if (!persistedGoalMode) {
      goalFlow.clearProgress();
      return;
    }
    clearSessionGoalMode(workspaceId, sessionId);
    clearSessionGoalDraft(workspaceId, sessionId);
    goalFlow.clearProgress();
    const params = new URLSearchParams(location.search);
    params.delete("mode");
    const query = params.toString();
    navigate(`${location.pathname}${query ? `?${query}` : ""}`, {
      replace: true,
    });
  }, [
    conversationResetKey,
    goalFlow,
    location.pathname,
    location.search,
    navigate,
    persistedGoalMode,
    sessionId,
    workspaceId,
  ]);

  const canUseNetworkSearch = Boolean(
    hasAuthorizedAgentSearchProvider ||
      hasQwenCompanionSearchProvider ||
      selectedModel?.capabilities?.hosted_web_search ||
      activeModelProvider?.capabilities.hosted_web_search,
  );
  const retryCanUseNetworkSearch = Boolean(
    hasAuthorizedAgentSearchProvider ||
      hasQwenCompanionSearchProvider ||
      retrySelectedModel?.capabilities?.hosted_web_search ||
      retryProvider?.capabilities.hosted_web_search,
  );
  const preferredAgentThinkingMode = useMemo(
    () =>
      (["max", "xhigh", "high", "medium", "low"] as ThinkingMode[]).find((mode) =>
        thinkingModes.includes(mode),
      ) ?? "off",
    [thinkingModes],
  );
  const graphCommandAvailable = Boolean(
    currentSession?.goal_id || currentSession?.graph_id,
  );
  const graphCommandLabel = currentSession?.graph_id
    ? translateUi("图谱创建和更新", "Create and update graphs")
    : translateUi("图谱创建和更新", "Create and update graphs");
  const focusComposer = useCallback(() => {
    window.requestAnimationFrame(() => composerTextareaRef.current?.focus());
  }, []);
  const enableAgentMode = useCallback(
    ({ enableSearch = false }: { enableSearch?: boolean } = {}) => {
      if (!supportsAgentMode) return;
      setGenerationMode("text");
      setResponseMode("agentic");
      setThinkingMode(preferredAgentThinkingMode);
      if (enableSearch) {
        setSearchRoute(
          hasAuthorizedAgentSearchProvider
            ? "auto"
            : canUseNetworkSearch
              ? "model_native"
              : "disabled",
        );
      }
    },
    [
      canUseNetworkSearch,
      hasAuthorizedAgentSearchProvider,
      preferredAgentThinkingMode,
      supportsAgentMode,
     setGenerationMode],
  );
  const prepareTaskPrompt = useCallback(
    (
      prompt: string,
      {
        agent = false,
        enableSearch = false,
      }: { agent?: boolean; enableSearch?: boolean } = {},
    ) => {
      setComposerText((current) =>
        current.trim() ? current.trimEnd() + "\n\n" + prompt : prompt,
      );
      setGenerationMode("text");
      setGraphAction("none");
      if (agent) enableAgentMode({ enableSearch });
      focusComposer();
    },
    [enableAgentMode, focusComposer, setComposerText, setGenerationMode],
  );
  const setGraphProposal = useCallback(() => {
    if (voiceBlocksComposer) return;
    if (!graphCommandAvailable) return;
    prepareTaskPrompt(
      currentSession?.graph_id
        ? translateUi("请使用图谱提案工具读取并更新当前目标图谱，生成需要我审核的变更提案，不要直接发布。", "Use the graph proposal tools to read and update the current goal graph. Prepare a change proposal for my review; do not publish it directly.")
        : translateUi("请使用图谱提案工具为当前已确认目标创建候选图谱，生成需要我审核的提案，不要直接发布。", "Use the graph proposal tools to create a candidate graph for the confirmed goal. Prepare a proposal for my review; do not publish it directly."),
      { agent: true },
    );
  }, [currentSession?.graph_id, graphCommandAvailable, prepareTaskPrompt, voiceModeOpen, voiceBlocksComposer, uiLocale()]);
  useEffect(() => {
    if (!voiceModeOpen) return;
    void voiceSessionController.setWebSearchEnabled(searchRoute !== "disabled");
  }, [voiceModeOpen, searchRoute]);

  const toggleNetworkSearch = useCallback(() => {
    setGenerationMode("text");
    setSearchRoute((current) => {
      if (current !== "disabled") return "disabled";
      if (!canUseNetworkSearch) return "disabled";
      return resolveNetworkSearchRoute(
        "auto",
        Boolean(selectedModel?.capabilities?.hosted_web_search ??
          activeModelProvider?.capabilities.hosted_web_search),
        hasAuthorizedAgentSearchProvider,
      );
    });
    if (!canUseNetworkSearch) {
      toast.message(translateUi("无法开启联网搜索", "Unable to enable web search"), {
        description:
          translateUi("当前未启用搜索服务，且所选模型不自带联网能力。请前往「设置 → 工具与扩展 → 搜索与网页抓取」开启搜索服务后重试。", "No search service is enabled and the selected model has no built-in web search. Enable a service in Settings > Tools & extensions > Search & web fetching and retry."),
      });
    }
    focusComposer();
  }, [
    activeModelProvider?.capabilities.hosted_web_search,
    canUseNetworkSearch,
    focusComposer,
    hasAuthorizedAgentSearchProvider,
    selectedModel?.capabilities?.hosted_web_search,
    voiceModeOpen,
    voiceBlocksComposer,
   setGenerationMode, uiLocale()]);
  const toggleAgentMode = useCallback(() => {
    if (effectiveAgentMode) {
      setResponseMode("fast");
      focusComposer();
      return;
    }
    enableAgentMode();
    focusComposer();
  }, [enableAgentMode, focusComposer, effectiveAgentMode]);
  const toggleImageMode = useCallback(() => {
    if (voiceBlocksComposer) return;
    setGenerationMode((current) => (current === "image" ? "text" : "image"));
    setGraphAction("none");
    setSearchRoute("disabled");
    focusComposer();
  }, [focusComposer, voiceModeOpen, voiceBlocksComposer, setGenerationMode]);
  const composerCommands = [
    {
      id: "long-goal" as const,
      label: translateUi("长程任务", "Long-running task"),
      description: translateUi("在当前对话中自动多步推进，直到达成验收条件", "Work through multiple steps in this conversation until the acceptance criteria are met"),
      keywords: "goal 长程 自动任务",
      disabled: sessionIsClosed || !supportsAgentMode || goalMode || voiceBlocksComposer,
      Icon: ListChecks,
    },
    {
      id: "goal" as const,
      label: translateUi("设定学习目标", "Set learning goal"),
      description: translateUi("通过对话明确想学的内容，并生成学习图谱", "Clarify what to learn through conversation and generate a learning graph"),
      keywords: "目标 goal",
      disabled: sessionIsClosed && !goalMode,
      Icon: Target,
    },
    {
      id: "image" as const,
      label: translateUi("绘图", "Image"),
      description: activeImageProvider
        ? translateUi("使用 {v0}", "Use {v0}", { v0: String(selectedImageModel?.id ?? defaultImageModelId) })
        : translateUi("请先在「设置 → 模型与服务」启用绘图模型", "Enable an image model in Settings > Models & services first"),
      keywords: "绘图 图片 image",
      disabled:
        sessionIsClosed || !activeImageProvider || !selectedImageModel,
      Icon: ImageIcon,
    },
    {
      id: "search" as const,
      label: translateUi("网络搜索", "Web search"),
      description: canUseNetworkSearch
        ? hasAuthorizedAgentSearchProvider
          ? translateUi("通过已启用的搜索服务检索公开网页", "Search public pages using an enabled search service")
          : translateUi("使用模型托管网页搜索", "Use model-hosted web search")
        : translateUi("请先在「设置 → 工具与扩展 → 搜索与网页抓取」启用搜索服务，或切换支持联网的模型", "Enable a search service in Settings > Tools & extensions > Search & web fetching, or select a model with web search"),
      keywords: "网络 搜索 search",
      disabled: sessionIsClosed || !canUseNetworkSearch,
      Icon: Search,
    },
    {
      id: "agentic" as const,
      label: translateUi("智能体", "Agent"),
      description: supportsAgentMode
        ? hasAuthorizedAgentSearchProvider
          ? translateUi("启用工具循环；联网需打开「联网」开关", "Enable the tool loop; turn on Web search for internet access")
          : translateUi("启用工具循环；如需联网，请先在「工具与扩展 → 搜索与网页抓取」启用搜索服务", "Enable the tool loop; enable a search service in Tools & extensions > Search & web fetching for internet access")
        : translateUi("需支持结构化工具调用的远程模型", "Requires a remote model with structured tool calls"),
      keywords: "智能体 agent",
      disabled: sessionIsClosed || !supportsAgentMode,
      Icon: Bot,
    },
    {
      id: "graph" as const,
      label: graphCommandLabel,
      description: currentSession?.graph_id
        ? translateUi("围绕当前绑定节点增补/修改子节点，自动去重后生成需审核提案", "Add or refine child nodes and prepare a deduplicated proposal for review")
        : translateUi("下一条消息生成需人工审核的新图谱提案", "Generate a new graph proposal for review with the next message"),
      keywords: "图谱 节点 变更 graph",
      disabled: sessionIsClosed || !graphCommandAvailable,
      Icon: Network,
    },
    {
      id: "roadmap" as const,
      label: translateUi("学习计划", "Learning plan"),
      description: translateUi("查看当前图谱的学习计划与下一步安排", "View the learning plan and next steps for this graph"),
      keywords: "路线 计划 roadmap action",
      disabled: sessionIsClosed || !supportsAgentMode,
      Icon: GitBranch,
    },
    {
      id: "schedule" as const,
      label: translateUi("日程安排", "Schedule"),
      description: translateUi("按日期和可用时间安排或调整学习任务", "Schedule or adjust learning tasks by date and availability"),
      keywords: "日程 计划 安排 calendar schedule action",
      disabled: sessionIsClosed || !supportsAgentMode,
      Icon: CalendarDays,
    },
    {
      id: "progress" as const,
      label: translateUi("学习进度", "Learning progress"),
      description: translateUi("读取掌握度、证据与复习状态", "View mastery, evidence and review status"),
      keywords: "进度 掌握 复习 mastery evidence",
      disabled: sessionIsClosed || !supportsAgentMode,
      Icon: Check,
    },
    {
      id: "practice" as const,
      label: translateUi("生成练习", "Generate exercise"),
      description: translateUi("预填基于当前上下文的练习请求", "Prepare an exercise request using the current context"),
      keywords: "练习 测验 quiz exercise",
      disabled: sessionIsClosed || !activeModelProvider,
      Icon: Sparkles,
    },
    {
      id: "usage" as const,
      label: translateUi("用量与预算", "Usage & budget"),
      description: translateUi("读取用量、成本和预算状态", "View usage, costs and budget status"),
      keywords: "用量 预算 成本 token usage budget",
      disabled: sessionIsClosed || !supportsAgentMode,
      Icon: LayoutDashboard,
    },
  ];
  const mentionCandidates = composerCommands.filter(
    (item) =>
      !mentionQuery ||
      `${item.label} ${item.keywords}`.toLocaleLowerCase().includes(mentionQuery),
  );
  type MentionEntry =
    | { kind: "command"; command: (typeof composerCommands)[number] }
    | { kind: "file"; file: FileRecord };
  const mentionEntries = useMemo<MentionEntry[]>(() => {
    const commands: MentionEntry[] = mentionCandidates.map((command) => ({
      kind: "command",
      command,
    }));
    const files: MentionEntry[] = (libraryFileMentions.data ?? [])
      .filter((file) =>
        !mentionQuery
          ? true
          : file.original_name.toLocaleLowerCase().includes(mentionQuery),
      )
      .slice(0, 8)
      .map((file) => ({ kind: "file", file }));
    return [...commands, ...files];
  }, [libraryFileMentions.data, mentionCandidates, mentionQuery]);
  const showMentionMenu = Boolean(
    !queueEditing && !voiceBlocksComposer &&
    !goalMode &&
      mentionMatch &&
      dismissedMention !== composerText &&
      !sessionIsClosed &&
      mentionEntries.length,
  );
  useEscapeStopRun(
    {
      isRunning:
        status === "streaming" ||
        status === "submitted" ||
        isSessionStreaming(sessionId),
      hasPendingApproval: pendingApprovals.length > 0,
      hasLocalOverlay:
        showMentionMenu ||
        composerEnlarged ||
        Boolean(selectionMenu) ||
        queueEditing,
      isComposerElement: (el) =>
        Boolean(el?.closest(".chat-composer-anchor")),
    },
    () => {
      void stopCurrentGeneration();
    },
  );
  const mentionCandidateSignature = mentionEntries
    .map((item) =>
      item.kind === "command"
        ? `c:${item.command.id}:${item.command.disabled}`
        : `f:${item.file.id}`,
    )
    .join("|");
  const firstEnabledMentionIndex = mentionEntries.findIndex((item) =>
    item.kind === "command" ? !item.command.disabled : true,
  );

  useEffect(() => {
    setMentionIndex(
      firstEnabledMentionIndex >= 0 ? firstEnabledMentionIndex : 0,
    );
  }, [composerText, firstEnabledMentionIndex, mentionCandidateSignature]);

  // The menu scrolls on small screens; keep the keyboard-selected row visible.
  useEffect(() => {
    if (!showMentionMenu) return;
    document
      .getElementById(mentionMenuId)
      ?.querySelector("[aria-selected='true']")
      ?.scrollIntoView({ block: "nearest" });
  }, [mentionIndex, mentionMenuId, showMentionMenu]);

  const attachLibraryFile = useCallback(
    (file: FileRecord) => {
      setComposerText((current) =>
        current.replace(/(^|\s)@[^\s@]*$/u, "$1").trimEnd(),
      );
      setDismissedMention("");
      setPendingFiles((current) => {
        if (current.some((item) => item.id === file.id)) return current;
        if (generationMode === "image") {
          if (!imageEditEnabled) {
            showComposerNotice(translateUi("当前绘图模型不支持图生图。", "This model does not support image-to-image generation."));
            return current;
          }
          if (!IMAGE_EDIT_MIME_TYPES.has(file.mime_type.toLowerCase())) {
            showComposerNotice(translateUi("绘图模式的参考附件只能是图片。", "Image mode accepts image references only."));
            return current;
          }
          if (current.length >= 4) {
            showComposerNotice(translateUi("当前绘图模型最多支持 4 张参考图片。", "This image model supports up to 4 reference images."));
            return current;
          }
        }
        return [...current, file];
      });
      toast.message(translateUi("已引用资料「{v0}」", "Referenced source “{v0}”", { v0: String(file.original_name) }));
      focusComposer();
    },
    [focusComposer, generationMode, imageEditEnabled, setComposerText, setPendingFiles, uiLocale()],
  );
  const activateComposerCommand = useCallback(
    (action: ComposerCommandId) => {
      if (voiceBlocksComposer) return;
      if (action === "long-goal") {
        setComposerText((current) => {
          const objective = current.replace(/(^|\s)@[^\s@]*$/u, "$1").trim();
          return parseGoalCommand(objective) ? current : `/goal ${objective}`;
        });
        setGenerationMode("text");
        setDismissedMention("");
        focusComposer();
        return;
      }
      if (action === "goal") {
        enterGoalMode();
        return;
      }
      setComposerText((current) =>
        current.replace(/(^|\s)@[^\s@]*$/u, "$1").trimEnd(),
      );
      setDismissedMention("");
      if (action === "image") {
        setGenerationMode("image");
        setGraphAction("none");
        setSearchRoute("disabled");
        focusComposer();
        return;
      }
      if (action === "search") {
        setGenerationMode("text");
        setSearchRoute("auto");
        focusComposer();
        return;
      }
      if (action === "agentic") {
        enableAgentMode({ enableSearch: hasAuthorizedAgentSearchProvider });
        focusComposer();
        return;
      }
      if (action === "graph") {
        setGraphProposal();
        return;
      }
      if (action === "roadmap") {
        prepareTaskPrompt(
          translateUi("帮我查看当前学习计划的下一步安排、前置依赖和学习建议。", "Show the next steps, prerequisites and recommendations for my current learning plan."),
          { agent: true },
        );
        return;
      }
      if (action === "schedule") {
        prepareTaskPrompt(
          translateUi("帮我结合目标期限和近期可用时间，查看并整理接下来的学习日程。", "Review and organize my upcoming learning schedule based on my goal deadline and availability."),
          { agent: true },
        );
        return;
      }
      if (action === "progress") {
        prepareTaskPrompt(
          translateUi("帮我看看当前学习节点的掌握进度和接下来的复习建议。", "Review my mastery of the current learning node and suggest what to review next."),
          { agent: true },
        );
        return;
      }
      if (action === "usage") {
        prepareTaskPrompt(
          translateUi("帮我查看当前工作区的模型用量、费用和预算剩余情况。", "Show model usage, costs and remaining budget for this workspace."),
          { agent: true },
        );
        return;
      }
      prepareTaskPrompt(
        translateUi("帮我基于当前学习内容出一道练习题，并说明考查的知识点。", "Create an exercise based on my current learning content and explain which knowledge it tests."),
      );
    },
    [
      enableAgentMode,
      enterGoalMode,
      focusComposer,
      hasAuthorizedAgentSearchProvider,
      prepareTaskPrompt,
      setGraphProposal,
      voiceModeOpen,
      voiceBlocksComposer,
     setComposerText, setGenerationMode, uiLocale()],
  );
  const clearSelectedLearningNode = useCallback((persisted = false) => {
    const previousLabel = learningNodeRef.current?.nodeLabel;
    learningNodeRef.current = undefined;
    setLearningNode(undefined);
    clearLearningNodeContext();
    if (!persisted && currentSession?.current_node_id) {
      void updateSession(currentSession.id, { current_node_id: null })
        .then((updated) => {
          queryClient.setQueryData<Session[]>(
            workspaceQueryKey(workspaceId, "sessions"),
            (current) =>
              current?.map((item) =>
                item.id === updated.id ? updated : item,
              ),
          );
        })
        .catch((error: unknown) => {
          toast.error(error instanceof Error ? error : translateUi("取消节点绑定失败", "Failed to unlink node"));
        });
    }
    // Drop the auto-filled “什么是 X？” draft when the user unbinds the node.
    setComposerText((current) =>
      isLearningNodeComposerDraft(current, previousLabel) ? "" : current,
    );
    focusComposer();
  }, [currentSession, focusComposer, queryClient, workspaceId, setComposerText, uiLocale()]);
  // The binding menu persists first, then clears the local learning context.
  // Other callers can still request both persistence and local cleanup.
  useEffect(() => {
    const clearNode = (event: Event) => {
      const detail = (event as CustomEvent<{ sessionId?: string; persisted?: boolean }>).detail;
      if (detail?.sessionId && detail.sessionId !== sessionId) return;
      clearSelectedLearningNode(detail?.persisted);
    };
    window.addEventListener("learngraph:learning-node-clear", clearNode);
    return () =>
      window.removeEventListener("learngraph:learning-node-clear", clearNode);
  }, [clearSelectedLearningNode, sessionId]);
  const toggleGoalMode = useCallback(() => {
    if (goalMode) {
      leaveGoalMode();
      return;
    }
    if (voiceBlocksComposer) {
      // Goal mode submits a normal chat request; allowing it mid-call would
      // produce a second answer next to the spoken one.
      toast.message(translateUi("语音模式下无法切换到目标模式，请先退出语音模式。", "Exit voice mode before switching to goal mode."));
      return;
    }
    enterGoalMode();
  }, [enterGoalMode, goalMode, leaveGoalMode, voiceModeOpen, voiceBlocksComposer, uiLocale()]);
  const openAttachmentPicker = useCallback(() => {
    openFileDialogRef.current();
  }, []);
  // Camera photos share the same temporary upload and expiry as pasted images.
  const handleNativePhoto = useCallback(() => {
    takePhoto((dataUrl) => {
      if (!dataUrl) {
        // Cancellation returns no image; avoid reporting an unverified failure.
        return;
      }
      try {
        const file = dataUrlToFile(dataUrl, `photo-${Date.now()}.jpg`);
        setComposerFiles(current => [...current, {
          type: "file", filename: file.name, mediaType: file.type,
          localFile: file, url: URL.createObjectURL(file), id: createUuid(),
        }]);
        toast.success(translateUi("照片已添加为附件", "Photo attached"));
        focusComposer();
      } catch {
        toast.error(translateUi("照片处理失败", "Failed to process photo"));
      }
    });
  }, [focusComposer, setComposerFiles, uiLocale()]);

  // Text, files and queued snapshots are now saved synchronously by composer-session-state.
  const selectComposerMenuCommand = useCallback(
    (command: ComposerCommandId) => {
      if (command === "goal") {
        toggleGoalMode();
        return;
      }
      if (command === "image") {
        toggleImageMode();
        return;
      }
      if (command === "search") {
        toggleNetworkSearch();
        return;
      }
      if (command === "agentic") {
        toggleAgentMode();
        return;
      }
      activateComposerCommand(command);
    },
    [
      activateComposerCommand,
      toggleAgentMode,
      toggleGoalMode,
      toggleImageMode,
      toggleNetworkSearch,
    ],
  );

  // Message rows are memoized while composer preferences change; read the
  // latest session fallback and model catalog when opening a retry menu.
  const retryDefaultsRef = useRef<{
    sessionFallback: GenerationConfig;
    groups: typeof textModelGroups;
    providers: typeof modelProviders;
  }>({
    sessionFallback: {
      providerId: "",
      modelId: "",
      responseMode,
      thinkingMode: effectiveThinkingMode,
      webSearch: false,
      allowedDomains: "",
    },
    groups: textModelGroups,
    providers: modelProviders,
  });
  retryDefaultsRef.current = {
    sessionFallback: {
      providerId: activeModelProvider?.id ?? modelProviders[0]?.id ?? "",
      modelId: selectedModelId,
      responseMode,
      thinkingMode: effectiveThinkingMode,
      webSearch: searchRoute !== "disabled",
      allowedDomains: "",
    },
    groups: textModelGroups,
    providers: modelProviders,
  };
  const openRetryMenu = (message: Message, shown?: Message) => {
    const activeShown = shown ?? message;
    const {
      sessionFallback,
      groups,
      providers: activeProviders,
    } = retryDefaultsRef.current;
    const recordedProvider = activeShown.provider_trace?.provider_id;
    if (groups.some((group) => group.loading && (!recordedProvider || group.id === recordedProvider))) {
      toast.message(translateUi("正在载入模型，请稍后重试。", "Models are loading. Please try again shortly."));
      return;
    }
    const resolved = resolveHistoricalGenerationConfig({
      trace: activeShown.provider_trace,
      groups,
      providers: activeProviders,
      sessionFallback,
    });
    setRetryHistoricalConfig(resolved.historicalConfig);
    setRetryProviderId(resolved.draftInitialConfig.providerId);
    setRetryModelId(resolved.draftInitialConfig.modelId);
    setRetryResponseMode(resolved.draftInitialConfig.responseMode);
    setRetryThinkingMode(resolved.draftInitialConfig.thinkingMode);
    setRetryWebSearch(resolved.draftInitialConfig.webSearch);
    setRetryAllowedDomains(resolved.draftInitialConfig.allowedDomains);
    setRetryTarget({
      messageId: message.id,
      sourceSessionId: message.session_id,
    });
  };
  const submitRetryWithConfig = (config: GenerationConfig) => {
    if (stopState.phase !== "idle" || retry.isPending || !retryTarget) return;
    const targetProvider = modelProviders.find(
      (provider) => provider.id === config.providerId,
    );
    const targetProviderIndex = modelProviders.findIndex(
      (provider) => provider.id === config.providerId,
    );
    const targetOptions =
      targetProvider && targetProvider.id === retryProviderId
        ? retryModelOptions
        : providerModelOptions(
            targetProvider,
            targetProviderIndex >= 0
              ? providerModelQueries[targetProviderIndex]?.data?.models
              : undefined,
          ).filter(isTextChatModel);
    const targetModel = targetOptions.find((model) => model.id === config.modelId);
    if (!targetProvider || !targetModel?.remote) return;
    const targetSupportsAgent = modelSupportsAgent(targetProvider, targetModel);
    const targetCanSearch = Boolean(
      hasAuthorizedAgentSearchProvider ||
        hasQwenCompanionSearchProvider ||
        targetModel.capabilities?.hosted_web_search ||
        targetProvider.capabilities.hosted_web_search,
    );
    const useWebSearch = config.webSearch && targetCanSearch;
    const allowedDomains = [
      ...new Set(
        config.allowedDomains
          .split(/[\s,，]+/u)
          .map((domain) => domain.trim())
          .filter(Boolean),
      ),
    ];
    const variables = {
      messageId: retryTarget.messageId,
      sourceSessionId: retryTarget.sourceSessionId,
      payload: {
        provider_id: targetProvider.id,
        model_id: targetModel.id,
        thinking_mode:
          config.responseMode === "fast" ? "off" : config.thinkingMode,
        agent_mode: config.responseMode === "agentic" && targetSupportsAgent,
        require_stream_svg: requireStreamSvg,
        search_route: useWebSearch
          ? resolveNetworkSearchRoute(
              config.searchRoute ?? "auto",
              Boolean(
                targetModel.capabilities?.hosted_web_search ??
                  targetProvider.capabilities.hosted_web_search,
              ),
              hasAuthorizedAgentSearchProvider,
            )
          : "disabled",
        web_search: useWebSearch,
        allowed_domains: useWebSearch ? allowedDomains : [],
      },
    } satisfies {
      messageId: string;
      sourceSessionId: string;
      payload: MessageRetryRequest;
    };
    setRetryTarget(null);
    setRetryHistoricalConfig(null);
    retry.mutate(variables);
  };
  const handleComposerModeChange = (mode: ResponseMode) => {
    setGenerationMode("text");
    setResponseMode(mode);
    if (mode === "fast") {
      setThinkingMode("off");
    } else {
      setThinkingMode((current) =>
        current !== "off" && thinkingModes.includes(current)
          ? current
          : thinkingModes.includes("medium") ? "medium" : thinkingModes[0] ?? "off",
      );
      if (hasAuthorizedAgentSearchProvider) {
        setSearchRoute((current) => (current === "disabled" ? "auto" : current));
      }
    }
  };
  const submitDirectRetry = () => {
    if (!retryHistoricalConfig) return;
    submitRetryWithConfig(retryHistoricalConfig);
  };
  const submitRetry = () => {
    submitRetryWithConfig({
      providerId: retryProviderId,
      modelId: retryModelId,
      responseMode: retryResponseMode,
      thinkingMode: retryThinkingMode,
      webSearch: retryWebSearch,
      allowedDomains: retryAllowedDomains,
    });
  };

  const submitImageRetry = () => {
    if (!imageRetryTarget) return;
    const choice = parseModelChoiceValue(imageRetryChoice);
    if (!choice) return;
    const { prompt } = imageRetryTarget;
    setImageRetryTarget(null);
    // Keep the composer chip in sync with the newly chosen image model.
    setSelectedImageProviderId(choice.providerId);
    setSelectedImageModelId(choice.modelId);
    void send(prompt, {
      generationMode: "image",
      imageProviderId: choice.providerId,
      imageModelId: choice.modelId,
    });
  };

  const cancelUserEdit = useCallback(() => {
    setEditingMessageId(null);
    setEditingMessageContent("");
  }, []);
  const startUserEdit = useCallback((message: Message) => {
    setEditingMessageId(message.id);
    setEditingMessageContent(message.content);
  }, []);
  const saveUserEdit = useLatestCallback((message: Message) => {
    const content = editingMessageContent.trim();
    if (content) editMessage.mutate({ content, messageId: message.id, sourceSessionId: message.session_id });
  });
  const retryUserVoice = useLatestCallback((message: Message) => {
    const clientId = message.provider_trace?.client_message_id;
    if (typeof clientId === "string") void voiceSessionController.retryText(clientId);
  });

  const renderRoundTasks = (tasks:VoiceTask[], sourceText?:string) => {
    if (!tasks.length) return null;
    const interactive = tasks.some(task => liveTaskIds.current.has(task.taskId));
    return (
    <section aria-label={translateUi("本轮产物", "Artifacts from this turn")} className="mt-4 space-y-2" data-task-round={tasks[0].triggerTurnId ?? tasks[0].parentMessageId ?? tasks[0].taskId}>
      {sourceText ? <p className="text-sm text-muted-foreground">{translateUi("关联问题：", "Related question: ")}{sourceText}</p> : null}
      <VoiceTaskCanvas
        label={translateUi("本轮后台任务", "Background tasks from this turn")}
        tasks={tasks}
        onCancel={interactive ? (taskId) => void voiceSessionController.cancelTask(taskId) : undefined}
        onApprove={interactive ? (taskId) => void voiceSessionController.approveTask(taskId, true) : undefined}
        onReject={interactive ? (taskId) => void voiceSessionController.approveTask(taskId, false) : undefined}
        onRetryApproval={interactive ? (taskId) => void voiceSessionController.retryApproval(taskId) : undefined}
        onRetryPlayback={interactive ? (taskId) => void voiceSessionController.retryPlayback(taskId) : undefined}
        onRender={acknowledgeRoundScene}
        onExplain={interactive ? (taskId, anchor) => void voiceSessionController.explainTask(taskId, anchor) : undefined}
        onSetAutoDelivery={interactive ? (taskId, enabled) => void voiceSessionController.setTaskAutoDelivery(taskId, enabled) : undefined}
        onControlExecution={interactive ? (taskId, operation) => void voiceSessionController.controlTaskExecution(taskId, operation) : undefined}
        busyTaskIds={new Set(voiceSnapshotForGating.busyTaskIds)}
      />
    </section>
  );
  };

  const goalSetupStarted = goalMode && Boolean(goalFlow.submittedPrompt || goalFlow.stage !== "capture");
  const showNewChatWelcome = isEmptySession && !roundTasks.length && !longGoal.data && !voiceModeOpen && !goalSetupStarted;

  if (currentSession?.context_capsule?.teach_back && currentSession.id === sessionId) {
    return <div className="chat-canvas-page h-full"><TeachBackRail key={sessionId} workspaceId={workspaceId} session={currentSession} /></div>;
  }

  return (
    <div ref={chatCanvasRef} className={cn("chat-canvas-page relative flex h-full min-h-0 flex-col bg-background", isPhoneLayout && "is-phone-chat", showNewChatWelcome && "is-new-chat-welcome")} data-chat-pane-tier={chatPaneTier} data-session-id={sessionId}>
      <WinterView welcome={showNewChatWelcome} />
      {currentSession?.session_kind === "agent" && currentSession.parent_session_id ? <ManagedChildSessionControls sessionId={sessionId} parentId={currentSession.parent_session_id} /> : null}
      {imChannel ? (
        <ImChannelSessionBanner
          channel={imChannel}
          externalGenerating={
            !streamOrSubmitted &&
            messages.at(-1)?.role === "assistant" &&
            messages.at(-1)?.status === "streaming"
          }
          workspaceId={workspaceId}
        />
      ) : null}
      <ConversationJumpNav
        branches={conversationBranchLinks}
        items={conversationJumpItems}
        onBranchJump={(targetSessionId) => {
          if (targetSessionId !== sessionId)
            navigate(`/w/${workspaceId}/chat/${targetSessionId}`);
        }}
        onJump={(messageId) => {
          setActiveConversationQuestionId(messageId);
          scrollMessageIntoView(messageId, "center");
        }}
      />
      <ConversationReplyOutline sessionId={sessionId} />
      <Conversation
        className={cn("min-h-0 flex-1", showNewChatWelcome && "new-chat-conversation")}
        controller={conversationScroll}
      >
        <PartUIStateProvider
          onLocalPartUIStateChange={(partId, uiState) =>
            setLocalMessages((current) =>
              patchMessagesUIState(current, partId, uiState),
            )
          }
          sessionId={sessionId}
          workspaceId={workspaceId}
        >
        <NativeModelSettingsContext.Provider value={{
          groups: textModelGroups,
          providerId: activeModelProvider?.id ?? "",
          modelId: selectedModelId,
          responseMode,
          thinkingMode: effectiveThinkingMode,
          thinkingModes,
          supportsAgent: supportsAgentMode,
          thinkingRequired,
          modelError: Boolean(discoveredModels?.isError),
          onModelChange: (providerId, modelId) => {
            setGenerationMode("text");
            setSelectedProviderId(providerId);
            setSelectedModelId(modelId);
            syncImChannelModel(providerId, modelId);
          },
          onModeChange: handleComposerModeChange,
          onThinkingChange: (mode) => { setGenerationMode("text"); setThinkingMode(mode); },
          onManageModels: () => navigate(`/w/${workspaceId}/settings/providers`),
          onRefreshModels: () => void discoveredModels?.refetch(),
        }}>
        <ConversationContent
          className="chat-messages-content chat-outline-lane gap-7 px-0 py-6 sm:py-7"
          onMouseUp={() => {
            const selected = readTextSelection();
            if (!selected) {
              setSelectionMenu(null);
              return;
            }
            const source = messages.find(
              (message) => message.id === selected.source_message_id,
            );
            if (!source) {
              setSelectionMenu(null);
              return;
            }
            // Multi-line markdown selections rarely match `message.content`
            // byte-for-byte. Always show the toolbar; only mark contentMatched
            // when we can re-anchor onto the durable body for selection_context.
            const located = locateSelectionInContent(
              source.content,
              selected.selected_text,
              {
                occurrenceIndex: selected.occurrenceIndex,
                prefixHint: selected.prefix,
                suffixHint: selected.suffix,
              },
            );
            setSelectionMenu({
              ...selected,
              selected_text: located.selected_text,
              prefix: located.prefix,
              suffix: located.suffix,
              contentMatched: located.contentMatched,
            });
          }}
        >
          {showNewChatWelcome ? null : (
            <>
              {historyHasMoreBefore || loadingOlderMessages ? (
                <div className="flex flex-col items-center gap-1 pb-2">
                  <Button
                    disabled={loadingOlderMessages}
                    onClick={() => void loadOlderMessages()}
                    size="sm"
                    type="button"
                    variant="ghost"
                  >
                    {loadingOlderMessages ? (
                      <>
                        <LoaderCircle className="size-3.5 animate-spin" />
                        {translateUi("正在加载更早消息…", "Loading earlier messages…")}
                      </>
                    ) : (
                      <>
                        {translateUi("加载更早消息", "Load earlier messages")}
                        {historyTotalCount > 0
                          ? translateUi("（已显示 {v0}/{v1}）", " (showing {v0}/{v1})", { v0: String(messages.length), v1: String(historyTotalCount) })
                          : null}
                      </>
                    )}
                  </Button>
                </div>
              ) : null}
              {(() => {
                // F1-4: cap DOM shells for very long sessions; reveal in steps.
                const collapseCut =
                  messages.length > HISTORY_COLLAPSE_THRESHOLD
                    ? Math.max(
                        0,
                        messages.length -
                          HISTORY_COLLAPSE_THRESHOLD -
                          revealedHistoryCount,
                      )
                    : 0;
                const visibleMessages =
                  collapseCut > 0 ? messages.slice(collapseCut) : messages;
                const visibleIds = new Set(visibleMessages.map(message => message.id));
                const visibleRows = taskRows.filter(row => row.kind === "task-round" || visibleIds.has(row.message.id));
                return (
                  <>
                    {collapseCut > 0 ? (
                      <div className="flex flex-col items-center gap-1 pb-2">
                        <Button
                          onClick={() =>
                            setRevealedHistoryCount((current) =>
                              Math.min(
                                current + HISTORY_REVEAL_STEP,
                                messages.length - HISTORY_COLLAPSE_THRESHOLD,
                              ),
                            )
                          }
                          size="sm"
                          type="button"
                          variant="ghost"
                        >
                          {translateUi("展开更早", "Show earlier ")} {collapseCut} {translateUi("条消息", " messages")}
                        </Button>
                      </div>
                    ) : null}
                    {visibleRows.map((row, messageIndex) => {
                if (row.kind === "task-round") return <div key={row.key}>{renderRoundTasks(row.tasks, row.sourceText)}</div>;
                const { message } = row;
                const durableId = message.provider_trace?.optimistic_target_message_id;
                const renderId = typeof durableId === "string" ? durableId : message.id;
                const rowKey = optimisticRowKeys.current.get(renderId) ?? renderId;
                const persisted =
                  !message.id.startsWith("temp") &&
                  message.id !== "welcome-local";
                const imageAnswer = message.parts.some(
                  (part) => part.type === "image",
                );
                // Always mount the latest few turns (composer context) and the
                // in-flight answer; older history mounts only near the viewport.
                // User messages stay eager so conversation-jump anchors remain
                // addressable for the left question rail.
                const eagerMount =
                  message.role === "user" ||
                  messageIndex >= visibleMessages.length - 6 ||
                  message.status === "streaming" ||
                  message.status === "pending" ||
                  row.tasks.some(task => Boolean(task.focusId) || task.playbackStatus === "speaking") ||
                  editingMessageId === message.id;
                if (message.role === "user")
                  return (
                    <LazyMessageMount
                      eager={eagerMount}
                      key={rowKey}
                      messageId={message.id}
                      minHeight={72}
                    >
                      <UserMessage
                        disabled={
                          status !== "ready" ||
                          editMessage.isPending ||
                          !persisted
                        }
                        editing={editingMessageId === message.id}
                        editValue={
                          editingMessageId === message.id
                            ? editingMessageContent
                            : message.content
                        }
                        message={message}
                        onCancelEdit={cancelUserEdit}
                        onEditValueChange={setEditingMessageContent}
                        onOpenSelectionExplanation={handleOpenSelectionExplanation}
                        onOpenSelectionTranslation={handleOpenSelectionTranslation}
                        onRetryVoice={
                          message.provider_trace?.retryable === true &&
                          typeof message.provider_trace?.client_message_id === "string"
                            ? retryUserVoice
                            : undefined
                        }
                        onSaveEdit={saveUserEdit}
                        onStartEdit={startUserEdit}
                        selectionMarks={selectionExplanationMarks}
                        translationMarks={selectionTranslationMarks}
                        versionNavigation={userVersionNavigation(message)}
                      />
                      {renderRoundTasks(row.tasks)}
                    </LazyMessageMount>
                  );
                return (
                  <LazyMessageMount
                    eager={eagerMount}
                    key={rowKey}
                    messageId={message.id}
                    minHeight={140}
                  >
                    <AssistantMessage
                      thinkingChainDefaultOpen={thinkingChainDefaultOpen}
                      processContent={renderRoundTasks(row.tasks)}
                      branchDisabled={
                        !persisted ||
                        message.session_id !== sessionId ||
                        status !== "ready" ||
                        branch.isPending
                      }
                      branchDisabledReason={
                        !persisted
                          ? translateUi("回答持久化后才能创建分支", "Wait until this response is saved before branching")
                          : message.session_id !== sessionId
                            ? translateUi("请先切换到该回答所属的会话版本", "Switch to the conversation version containing this response first")
                            : status !== "ready" || branch.isPending
                              ? translateUi("当前操作完成后才能创建分支", "Wait for the current operation before branching")
                              : undefined
                      }
                      componentsInteractive={
                        message.status !== "streaming" &&
                        message.status !== "pending" &&
                        status !== "streaming" &&
                        status !== "submitted"
                      }
                      message={message}
                      onComponentAction={dispatchComponentAction}
                      onBranch={() => {
                        if (persisted && message.session_id === sessionId)
                          branch.mutate(message.id);
                      }}
                      checkpointFileCount={checkpointCountByTurn.get(message.id) ?? 0}
                      onRewindCheckpoint={
                        persisted && message.session_id === sessionId && (checkpointCountByTurn.get(message.id) ?? 0) > 0
                          ? () => setRewindTurnId(message.id)
                          : undefined
                      }
                      onOpenSelectionExplanation={handleOpenSelectionExplanation}
                      onOpenSelectionTranslation={handleOpenSelectionTranslation}
                      selectionMarks={selectionExplanationMarks}
                      translationMarks={selectionTranslationMarks}
                      onRetryClose={() => { setRetryTarget(null); setRetryHistoricalConfig(null); }}
                      retryMenuOpen={retryTarget?.messageId === message.id && retryTarget.sourceSessionId === message.session_id}
                      retryPending={retry.isPending && retry.variables?.messageId === message.id && retry.variables.sourceSessionId === message.session_id}
                      retryMenuContent={imageAnswer ? undefined : retryTarget?.messageId === message.id && retryTarget.sourceSessionId === message.session_id ? (shown) => (
                        <RetryMenuSettings
                          previousAnswerTrace={shown.provider_trace}
                          groups={textModelGroups}
                          providerId={retryProviderId} modelId={retryModelId}
                          responseMode={retryResponseMode} thinkingMode={retryThinkingMode}
                          thinkingModes={retryThinkingModes}
                          supportsAgent={retrySupportsAgentMode}
                          thinkingRequired={retrySelectedModel?.capabilities?.thinking_required === true}
                          webSearch={retryWebSearch} canSearch={retryCanUseNetworkSearch}
                          canRetry={!retry.isPending && Boolean(retryProvider && retrySelectedModel?.remote)}
                          modelError={retryDiscoveredModels.isError}
                          onModelChange={(providerId, modelId) => { setRetryProviderId(providerId); setRetryModelId(modelId); }}
                          onModeChange={(mode) => {
                            setRetryResponseMode(mode);
                            setRetryThinkingMode(mode === "fast" ? "off" : retryThinkingMode !== "off" ? retryThinkingMode : retryThinkingModes.includes("medium") ? "medium" : retryThinkingModes[0] ?? "off");
                          }}
                          onThinkingChange={setRetryThinkingMode} onSearchChange={setRetryWebSearch}
                          allowedDomains={retryAllowedDomains} onDomainsChange={setRetryAllowedDomains}
                          onDirectRetry={submitDirectRetry}
                          onRetry={submitRetry} onRefreshModels={() => void retryDiscoveredModels.refetch()}
                          onConfigure={() => { setRetryTarget(null); setRetryHistoricalConfig(null); navigate(`/w/${workspaceId}/settings/providers`); }}
                        />
                      ) : null}
                      onRetry={(shown) => {
                        if (!persisted) return;
                        if (imageAnswer) {
                          const prompt =
                            messages
                              .find(
                                (item) =>
                                  item.id === message.parent_message_id &&
                                  item.role === "user",
                              )
                              ?.content?.trim() ?? "";
                          if (!prompt) {
                            toast.error(translateUi("未找到原始绘图提示词，无法重试。", "The original image prompt was not found. Unable to retry."));
                            return;
                          }
                          setImageRetryChoice(
                            activeImageProvider && selectedImageModel
                              ? modelChoiceValue(
                                  activeImageProvider.id,
                                  selectedImageModel.id,
                                )
                              : "",
                          );
                          setImageRetryTarget({
                            messageId: message.id,
                            prompt,
                          });
                          return;
                        }
                        openRetryMenu(message, shown);
                      }}
                      retryDisabled={
                        !persisted ||
                        sessionIsClosed ||
                        status !== "ready" ||
                        retry.isPending ||
                        (imageAnswer &&
                          (message.session_id !== sessionId ||
                            !imageProviders.length))
                      }
                      retryDisabledReason={
                        !persisted
                          ? translateUi("回答持久化后才能重试", "Wait until this response is saved before retrying")
                          : sessionIsClosed
                            ? translateUi("会话已结束；请创建分支或新会话继续学习", "This conversation has ended. Create a branch or new chat to continue")
                            : status !== "ready" || retry.isPending
                              ? translateUi("当前操作完成后才能重试", "Wait for the current operation before retrying")
                              : imageAnswer && message.session_id !== sessionId
                                ? translateUi("请先切换到该回答所属的会话版本", "Switch to the conversation version containing this response first")
                                : imageAnswer && !imageProviders.length
                                  ? translateUi("当前工作区没有已启用的绘图 Provider", "No image provider is enabled for this workspace")
                                  : imageAnswer
                                    ? translateUi("重试绘图（可切换绘图模型）", "Retry image generation (you can change the model)")
                                    : undefined
                      }
                      onOpenProviderSettings={() =>
                        navigate(`/w/${workspaceId}/settings/providers`)
                      }
                      onCompactAndRetry={
                        persisted && message.session_id === sessionId
                          ? () => {
                              void (async () => {
                                try {
                                  const res = await compactSessionContext(sessionId, {
                                    provider_id: activeModelProvider?.id,
                                    model_id: selectedModel?.id,
                                    agent_mode: effectiveAgentMode,
                                    force: true,
                                  });
                                  void queryClient.invalidateQueries({
                                    queryKey: workspaceQueryKey(workspaceId, "context-usage", sessionId),
                                  });
                                  if (res.skipped) {
                                    toast.warning(
                                      translateUi("当前上下文没有可压缩的早期消息，请尝试精简当前输入或开启新会话", "There are no earlier messages to compact. Shorten your input or start a new chat"),
                                    );
                                    return;
                                  }
                                  toast.success(translateUi("已压缩上下文，请确认重试配置或直接重试", "Context compacted. Check retry settings or retry now"));
                                  openRetryMenu(message);
                                } catch (compactError) {
                                  toast.error(
                                    compactError instanceof Error
                                      ? compactError.message
                                      : translateUi("上下文压缩失败", "Context compaction failed"),
                                  );
                                }
                              })();
                            }
                          : undefined
                      }
                      sessionId={message.session_id}
                      workspaceId={workspaceId}
                    />
                  </LazyMessageMount>
                );
                  })}
                  </>
                  );
                })()}
              {streamConnectionNotice ? (
                <StreamConnectionFeedback
                  notice={streamConnectionNotice}
                  onOpenProviderSettings={() =>
                    navigate(`/w/${workspaceId}/settings/providers`)
                  }
                />
              ) : null}
              {goalMode && !effectiveAgentMode ? (
                <GoalSetupConversation
                  flow={goalFlow}
                  hasConversationMessages={!isEmptySession}
                />
              ) : null}
              {!goalMode && showSuggestedPromptState ? (
                <FollowUpPrompts
                  isPending={suggestedPromptsPending}
                  isUnavailable={suggestedPromptsUnavailable}
                  onConfigureProvider={() =>
                    navigate(`/w/${workspaceId}/settings/providers`)
                  }
                  onSelect={(content) => void send(content)}
                  prompts={promptSuggestions}
                />
              ) : null}
            </>
          )}
        </ConversationContent>
        </NativeModelSettingsContext.Provider>
        </PartUIStateProvider>
        <ConversationScrollButton portalTarget={scrollButtonHost} />
      </Conversation>

      {selectionMenu ? (
        <div
          aria-label={translateUi("划词操作", "Selected text actions")}
          className="chat-selection-menu"
          role="toolbar"
          style={{ left: selectionMenu.left, top: selectionMenu.top }}
        >
          <Button
            aria-label={selectionCopy.copied ? translateUi("划词文本已复制", "Selected text copied") : translateUi("复制划词文本", "Copy selected text")}
            onClick={() => void selectionCopy.copy(selectionMenu.selected_text)}
            size="xs"
            variant="ghost"
          >
            {selectionCopy.copied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
            {selectionCopy.copied ? translateUi("已复制", "Copied") : translateUi("复制", "Copy")}
          </Button>
          <Button
            onClick={() => {
              const quote = `> ${selectionMenu.selected_text.replaceAll("\n", "\n> ")}\n\n`;
              setComposerText((current) => `${current}${current ? "\n\n" : ""}${quote}`);
              setSelectionMenu(null);
              window.requestAnimationFrame(() => composerTextareaRef.current?.focus());
            }}
            size="xs"
            variant="ghost"
          >
            <MessageSquareQuote className="size-3.5" />
            {translateUi("引用", "Quote")}
          </Button>
          <Button
            disabled={
              selectionMenu.source_message_id.startsWith("temp") ||
              selectionMenu.source_message_id === "welcome-local" ||
              status !== "ready"
            }
            onClick={() => {
              const context = selectionRequestContext(selectionMenu);
              const quote = selectionMenu.selected_text;
              setSelectionMenu(null);
              // Unmatched multi-line selections still fire the prompt; they
              // just omit selection_context so the backend never 409s.
              void send(translateUi("请解释这段内容：{v0}", "Explain this passage: {v0}", { v0: String(quote) }), {
                generationMode: "text",
                selectionContext: context,
              });
            }}
            size="xs"
            variant="ghost"
          >
            {translateUi("解释", "Explain")}
          </Button>
          <Button
            onClick={() => handleTranslateSelection(selectionMenu)}
            size="xs"
            variant="ghost"
          >
            <Languages className="size-3.5" />
            {translateUi("翻译", "Translate")}
          </Button>
          <Button
            aria-label={translateUi("关闭划词操作", "Close selected text actions")}
            onClick={() => setSelectionMenu(null)}
            size="icon-xs"
            variant="ghost"
          >
            <X className="size-3" />
          </Button>
        </div>
      ) : null}

      {activeTranslationPopover && activeTranslationRecord ? (
        <div
          aria-label={translateUi("划词翻译结果", "Selected text translation")}
          className="chat-translation-popover"
          data-placement={translationPopoverPos?.placement ?? "bottom"}
          ref={translationPopoverRef}
          role="dialog"
          style={{
            left: translationPopoverPos?.left ?? 0,
            top: translationPopoverPos?.top ?? 0,
            maxHeight: translationPopoverPos?.maxHeight,
            visibility:
              translationPopoverPos && translationPopoverPos.visible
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
              {activeTranslationRecord.status === "ready" &&
              activeTranslationRecord.translatedText ? (
                <Button
                  aria-label={
                    translationCopy.copied ? translateUi("译文已复制", "Translation copied") : translateUi("复制译文", "Copy translation")
                  }
                  onClick={() =>
                    void translationCopy.copy(
                      activeTranslationRecord.translatedText,
                    )
                  }
                  size="icon-xs"
                  title={translateUi("复制译文", "Copy translation")}
                  variant="ghost"
                >
                  {translationCopy.copied ? (
                    <Check className="size-3" />
                  ) : (
                    <Copy className="size-3" />
                  )}
                </Button>
              ) : null}
              <Button
                aria-label={translateUi("移除翻译下划线", "Remove translation underline")}
                onClick={() => {
                  removeSelectionTranslation(
                    sessionId,
                    activeTranslationRecord.id,
                  );
                  setSelectionTranslationMarks(
                    listSelectionTranslations(sessionId),
                  );
                  setActiveTranslationPopover(null);
                }}
                size="xs"
                title={translateUi("移除下划线", "Remove underline")}
                variant="ghost"
              >
                {translateUi("清除", "Clear")}
              </Button>
              <Button
                aria-label={translateUi("关闭翻译浮窗", "Close translation popup")}
                onClick={() => setActiveTranslationPopover(null)}
                size="icon-xs"
                variant="ghost"
              >
                <X className="size-3" />
              </Button>
            </div>
          </div>
          <div className="chat-translation-popover__body">
            {activeTranslationRecord.status === "loading" ? (
              <div className="flex items-center gap-2 text-xs text-muted-foreground">
                <LoaderCircle className="size-3.5 animate-spin" />
                <span>{translateUi("正在翻译…", "Translating…")}</span>
              </div>
            ) : activeTranslationRecord.status === "error" ? (
              <div className="flex flex-col gap-2">
                <p className="text-xs text-destructive">
                  {activeTranslationRecord.error || translateUi("翻译失败", "Translation failed")}
                </p>
                <Button
                  className="self-start"
                  onClick={() =>
                    void runSelectionTranslation(activeTranslationRecord)
                  }
                  size="xs"
                  variant="outline"
                >
                  <RefreshCcw className="size-3" />
                  {translateUi("重试", "Retry")}
                </Button>
              </div>
            ) : (
              <p className="select-text whitespace-pre-wrap break-words text-sm leading-relaxed">
                {activeTranslationRecord.translatedText}
              </p>
            )}
          </div>
        </div>
      ) : null}

      {!isPhoneLayout && <ChatWidthHandles canvasRef={chatCanvasRef} />}
      <div
        className={cn("chat-composer-dock", composerEnlarged && "is-enlarged")}
      >
        {!showNewChatWelcome && !composerEnlarged ? <div className="chat-scroll-button-slot" ref={setScrollButtonHost} /> : null}
        {showNewChatWelcome ? <h2 className="new-chat-heading">{goalMode ? tx("你想学会什么？", "What do you want to learn?") : tx("从一个问题开始", "Start with a question")}</h2> : null}
        {effectiveAgentMode ? (
          <SandboxReadinessNotice workspaceId={workspaceId} />
        ) : null}
        {!queueEditing && pendingFiles.length ? (
          <div className="mb-2 flex flex-wrap gap-2" aria-label={translateUi("待发送附件", "Pending attachments")}>
            {pendingFiles.map((file) => (
              <Badge className="gap-1" key={file.id} variant="secondary">
                {file.mime_type.toLowerCase().startsWith("image/") ? (
                  <ImageIcon className="size-3" />
                ) : (
                  <FilePlus2 className="size-3" />
                )}
                <span className="max-w-52 truncate">{file.original_name}</span>
                <button
                  aria-label={translateUi("移除附件 {v0}", "Remove attachment {v0}", { v0: String(file.original_name) })}
                  className="ml-1 rounded-sm hover:text-destructive"
                  onClick={() =>
                    setPendingFiles((current) =>
                      current.filter((item) => item.id !== file.id),
                    )
                  }
                  type="button"
                >
                  <X className="size-3" />
                </button>
              </Badge>
            ))}
          </div>
        ) : null}
        {providers.isError ? <ComposerFeedback id={`${mentionMenuId}-provider`} notice={{ message: translateUi("未能载入模型配置", "Failed to load model configuration"), tone: "error", action: { label: translateUi("重新加载", "Reload"), onClick: () => void providers.refetch() } }} />
          : acpSession.isActive ? null
          : !providers.isPending && !activeGenerationProvider ? <ComposerFeedback id={`${mentionMenuId}-provider`} notice={{ message: generationMode === "image" ? translateUi("尚未配置绘图模型", "No image model configured") : translateUi("尚未配置对话模型", "No chat model configured"), action: { label: translateUi("配置模型", "Configure models"), onClick: configureModels } }} />
          : !providers.isPending && !discoveredModels?.isPending && !discoveredImageModels?.isPending && !activeGenerationModelId ? <ComposerFeedback id={`${mentionMenuId}-provider`} notice={{ message: translateUi("请选择可用的模型", "Select an available model"), action: { label: translateUi("选择模型", "Select model"), onClick: () => setModelMenuOpen(true) } }} /> : null}
        {closeSessionMutation.isPending ? <ComposerFeedback id={`${mentionMenuId}-closing`} notice={{ message: translateUi("正在结束学习会话…", "Ending learning conversation…") }} />
          : sessionIsClosed ? <ComposerFeedback id={`${mentionMenuId}-closed`} notice={{ message: translateUi("会话已结束，既有消息仍可查看。", "This conversation has ended. Existing messages are still available."), action: { label: translateUi("新会话", "New chat"), onClick: () => navigate(`/w/${workspaceId}/chat/new`) } }} /> : null}
        {graphAction !== "none" ? (
          <div className="chat-graph-action" role="status">
            <Network className="size-3.5" />
            <span>
              {graphAction === "propose_create"
                ? translateUi("下一条消息将生成新图谱提案，确认后再应用", "The next message will generate a graph proposal for your approval")
                : translateUi("图谱变更已开启：将围绕当前节点细化/增补子节点，并与现有概念去重", "Graph changes enabled: refine or add child nodes without duplicating existing concepts")}
            </span>
            <Button
              aria-label={translateUi("取消图谱变更操作", "Cancel graph changes")}
              onClick={() => setGraphAction("none")}
              size="icon-xs"
              variant="ghost"
            >
              <X className="size-3" />
            </Button>
          </div>
        ) : null}
        {requireStreamSvg && !goalMode && generationMode === "text" ? (
          <div className="chat-image-action" role="group" aria-label={translateUi("精致解答已开启", "Detailed answers enabled")}>
            <Sparkles aria-hidden="true" className="size-3.5" />
            <span>{translateUi("精致解答", "Detailed answers")}</span>
            <Button aria-label={translateUi("关闭精致解答", "Disable detailed answers")} onClick={() => setRequireStreamSvg(false)} size="icon-xs" type="button" variant="ghost">
              <X aria-hidden="true" className="size-3" />
            </Button>
          </div>
        ) : null}
        {!goalMode && generationMode === "image" ? (
          <div className="chat-image-controls" role="group" aria-label={translateUi("绘图设置", "Image settings")}>
            <div className="chat-image-action" role="status">
              <ImageIcon className="size-3.5" />
              <span>
                {translateUi("绘图 ·", "Image · ")} {activeGenerationProvider?.display_name} / {activeGenerationModelId}
              </span>
              <Button
                aria-label={translateUi("退出绘图模式", "Exit image mode")}
                onClick={() => setGenerationMode("text")}
                size="icon-xs"
                variant="ghost"
              >
                <X className="size-3" />
              </Button>
            </div>
            <Select
              onValueChange={(value) => setImageSize(value as ImageSize)}
              value={imageSize}
            >
              <SelectTrigger
                aria-label={translateUi("选择图片比例", "Select aspect ratio")}
                className="chat-image-size-select"
              >
                <SelectValue>{imageSizeOption.label}</SelectValue>
              </SelectTrigger>
              <SelectContent>
                {IMAGE_SIZE_OPTIONS.map((option) => (
                  <SelectItem key={option.value} value={option.value}>
                    <span className="flex items-center gap-2">
                      <strong>{option.label}</strong>
                      <span className="text-muted-foreground">{option.detail}</span>
                    </span>
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Button
              disabled={!imageEditEnabled}
              onClick={() => openFileDialogRef.current()}
              size="xs"
              title={
                imageEditEnabled
                  ? translateUi("添加参考图片，使用当前绘图模型编辑", "Add reference images to edit with this model")
                  : translateUi("当前绘图模型不支持图生图", "This model does not support image-to-image generation")
              }
              variant="outline"
            >
              <FilePlus2 className="size-3.5" />
              {pendingFiles.length ? translateUi("参考图 {v0}", "Reference image {v0}", { v0: String(pendingFiles.length) }) : translateUi("添加参考图", "Add reference image")}
            </Button>
          </div>
        ) : null}
        {dictationFinalizing === "polishing" ? <DictationFinishing onSkip={skipDictationFinalizing} options={dictationOptions} /> : null}
        {stopState.phase !== "idle" ? <div role="status" aria-live="polite" className="flex items-center gap-2 text-xs text-muted-foreground"><span>{stopState.phase === "requesting" ? translateUi("正在请求停止，等待服务端确认…", "Requesting stop. Waiting for server confirmation…") : translateUi("停止未确认，任务可能仍在运行。", "Stop not confirmed. The task may still be running.")}{stopState.detail ? ` ${stopState.detail}` : ""}</span><Button size="xs" variant="outline" disabled={stopState.phase === "requesting"} onClick={() => void stopCurrentGeneration()}>{translateUi("重试停止", "Retry stop")}</Button></div> : null}
        {draftStorageWarning ? <p role="status" className="text-xs text-muted-foreground">{draftStorageWarning}</p> : null}
        {missingAttachments.length ? <div role="alert" className="flex items-center gap-2 text-xs text-destructive"><span>{translateUi("以下本地附件未能恢复，请重新选择：", "These local attachments could not be restored. Select them again: ")}{missingAttachments.join("、")}</span><Button size="xs" variant="ghost" onClick={() => setMissingAttachments([])}>{translateUi("知道了", "Got it")}</Button></div> : null}
        {pendingSendQueue.length ? (
          <div aria-label={translateUi("待发送队列", "Send queue")} className="chat-send-queue" role="region">
            {pendingSendQueue.map((item) => {
              const attachmentCount =
                item.files.length + item.pendingFiles.length;
              return (
                <div className="chat-send-queue__item" key={item.id}>
                  <span className="chat-send-queue__badge">{item.dispatching ? translateUi("发送中", "Sending") : item.saving ? translateUi("保存中", "Saving") : translateUi("待发送", "Queued")}</span>
                  <span className="chat-send-queue__text" title={item.text}>
                    {attachmentCount ? (
                      <span className="chat-send-queue__files">
                        <Paperclip className="size-3" />
                        {attachmentCount}
                      </span>
                    ) : null}
                    {item.stickers.length ? <span aria-label={translateUi("{v0} 张表情", "{v0} stickers", { v0: String(item.stickers.length) })} className="chat-send-queue__files"><Smile className="size-3" />{item.stickers.length}</span> : null}
                    {item.text || (attachmentCount || item.longPaste !== null ? translateUi("附件消息", "Attachment message") : translateUi("表情消息", "Sticker message"))}
                  </span>
                  {!item.dispatching && !item.saving && <span className="chat-send-queue__actions">
                    <button
                      aria-label={queueEdit.itemId === item.id ? translateUi("取消编辑", "Cancel edit") : translateUi("重新编辑", "Edit again")}
                      aria-pressed={queueEdit.itemId === item.id}
                      className="chat-send-queue__action"
                      disabled={queueEditSaving || (queueEditing && queueEdit.itemId !== item.id)}
                      onClick={() => queueEdit.itemId === item.id ? cancelQueueEdit() : handleEditQueued(item)}
                      title={queueEdit.itemId === item.id ? translateUi("取消编辑", "Cancel edit") : translateUi("重新编辑", "Edit again")}
                      type="button"
                    >
                      <Pencil className="size-3.5" />
                    </button>
                    <button
                      aria-label={translateUi("打断当前回复并发送", "Interrupt and send")}
                      className="chat-send-queue__action chat-send-queue__action--send"
                      disabled={queueEditing || queueEditSaving}
                      onClick={() => void handleInterruptSend(item)}
                      title={translateUi("打断当前回复并立即发送", "Interrupt and send now")}
                      type="button"
                    >
                      <Send className="size-3.5" />
                    </button>
                    <button
                      aria-label={translateUi("取消发送", "Cancel sending")}
                      className="chat-send-queue__action"
                      disabled={queueEditing || queueEditSaving}
                      onClick={() => handleCancelQueued(item.id)}
                      title={translateUi("取消发送", "Cancel sending")}
                      type="button"
                    >
                      <X className="size-3.5" />
                    </button>
                  </span>}
                </div>
              );
            })}
          </div>
        ) : null}
        {/* 彩色球：通话状态的视觉指示 + 可拖拽的物理小球（2026-09-15 恢复；
            2026-09-18 改为 canvas 绘制，移植 demo-voice2o2 的「呼吸彩球」）。
            它是「指示器」不是控件——静音与挂断仍在输入条上；拨号宿主仍在本页面
            （见上面的 voiceAutoDialedForRef），球体本身不再自行 connect()，否则
            进入语音模式会开出第二通电话。
            球体画在挂到 <body> 的 fixed 浮层上，可以被拖到屏幕任意位置、抛出后
            撞边回弹再回到这里的 84px 锚点；浮层不进布局，所以拖拽与抛出都不会
            影响文字边距——但它也不再保证「绝不遮住对话」（抛出时球会从消息上方
            越过，这正是悬浮的代价）。
            自 2026-09-18 起色相持续流转（并随点击加速），不再按说话方配色，
            「谁在说话」改由球体的运动方式体现，不再由颜色体现。 */}
        {voiceModeOpen ? (
          <VoiceOrb
            audioLevel={voiceSnapshotForGating.audioLevel}
            error={voiceSnapshotForGating.error}
            muted={voiceSnapshotForGating.muted}
            state={voiceSnapshotForGating.state}
            transport={voiceSnapshotForGating.transport}
          />
        ) : null}
        {/* 语音状态：连接/聆听/思考/说话 + 模型 pin + ICE 路径，一行小字随输入区
            排布。绝对定位的字幕卡已于 2026-09-14 删除——实时转录与导师回答直接进
            对话流；上面那颗彩色球（2026-09-15 恢复）只做视觉指示，不重复这些文字。 */}
        {voiceModeOpen ? (
          <>
            <VoiceConversationNotice policy={voiceSnapshotForGating.sessionId === sessionId ? voiceSnapshotForGating.conversationPolicy : undefined} />
            <p
              aria-live="polite"
              className={cn(
                "chat-voice-status-line",
                voiceSnapshotForGating.transport === "error" && "is-error",
                voiceSnapshotForGating.transport === "connecting" && "is-connecting",
              )}
              role="status"
            >
              {voiceStatusText(
                voiceSnapshotForGating.transport,
                voiceSnapshotForGating.state,
                voiceSnapshotForGating.error,
                true,
              )}
              {/* 模型 pin 的文案统一由 voiceModelPinText 给：它只在**真的换过模型**
                  时才有内容，缺失的模型名也绝不用占位符冒充——一个叫「新模型」的
                  模型并不存在，那是把上下文快照事件误当模型声明时的产物。 */}
              <VoiceSessionDetails lines={[
                voiceModelPinText(voiceSnapshotForGating.modelPin),
                voiceSnapshotForGating.pipelineNotice,
                showUnavailableCapabilityNotice ? `${translateUi("部分语音 Agent 能力暂不可用：", "Some voice agent capabilities are unavailable: ")}${voiceSnapshotForGating.agentCapabilities.filter(item => !item.available).map(item => `${item.description || item.id}（${item.reason || translateUi("配置或权限不足", "Configuration or permissions required")}）`).join("；")}` : null,
              ]} />
              {voiceSnapshotForGating.transport === "connected" ? <VoiceActivityIndicator activity={voiceSnapshotForGating.foregroundActivity} compact /> : null}
            </p>
            {voiceSnapshotForGating.playbackBlocked || voiceSnapshotForGating.transport === "error" ? (
              // 通话需要用户做一件事：浏览器按自动播放策略拦了导师的声音，或者连接失败
              // 需要重试。两种失败都表现为"看起来一切正常却没有结果"，所以必须给一个可点
              // 的动作，而不是继续在状态行里被动描述。
              <div className="chat-voice-recovery" role="status">
                {voiceSnapshotForGating.playbackBlocked ? (
                  <>
                    <span>{translateUi("浏览器拦住了导师的声音。", "Your browser blocked audio playback.")}</span>
                    <button onClick={() => void voiceSessionController.resumeRemoteAudio()} type="button">
                      {translateUi("恢复声音", "Resume audio")}
                    </button>
                  </>
                ) : null}
                {voiceSnapshotForGating.transport === "error" ? (
                  <>
                    <span>{translateUi("可以重试连接。", "You can retry the connection.")}</span>
                    <button onClick={() => void voiceSessionController.connect()} type="button">
                      {translateUi("重试连接", "Retry connection")}
                    </button>
                  </>
                ) : null}
              </div>
            ) : null}
            {voiceSnapshotForGating.degradedNotice ? (
              // 任何阶段降级都必须说出来，而不是只在「麦克风听不见你」时：
              // `degradedNotice` 里已经分好了 asr / tts 的文案，而 TTS 降级意味着
              // 导师说不出话了（回答只有文字）——用户会以为对方不理他，界面却
              // 一个字都不解释。ASR 降级那条仍然要说明"记录与任务都会保留"。
              <p
                aria-live="polite"
                className="chat-voice-degraded-note"
                role="status"
              >
                {voiceSnapshotForGating.degradedNotice}
              </p>
            ) : null}
          </>
        ) : null}
        {/* 待发送附件条宿主：附件条由 PromptInputAttachments portal 到这里，
            单行横向滚动（触屏左右滑动 / 鼠标拖拽）；无附件时 :empty 命中，不占位。 */}
        <div
          className="chat-attachment-row"
          onClickCapture={attachmentRowDrag.onClickCapture}
          onPointerDown={attachmentRowDrag.onPointerDown}
          ref={setAttachmentRowNode}
        >
          {!queueEditing ? <><WorkspaceContextBar />
          <ComposerStickers onRemove={id => setPendingStickers(current => current.filter(sticker => sticker.id !== id))} stickers={pendingStickers} /></> : null}
        </div>
        {!queueEditing && <ConversationQuickActions
          voiceHint={voiceHint}
          attachDisabled={sessionIsClosed || goalFlow.busy || voiceBlocksComposer}
          onPhoto={handleNativePhoto}
          goalActive={goalMode}
          goalDisabled={voiceBlocksComposer || goalFlow.busy || (!goalMode && sessionIsClosed)}
          graphActive={graphAction !== "none"}
          graphDisabled={
            sessionIsClosed || voiceBlocksComposer ||
            goalMode ||
            goalFlow.busy ||
            !graphCommandAvailable
          }
          imageActive={generationMode === "image"}
          imageDisabled={
            sessionIsClosed || voiceBlocksComposer ||
            goalMode ||
            goalFlow.busy ||
            !activeImageProvider ||
            !selectedImageModel
          }
          onAttach={openAttachmentPicker}
          onGoal={toggleGoalMode}
          onGraph={setGraphProposal}
          onImage={toggleImageMode}
          onPractice={() => activateComposerCommand("practice")}
          onSearch={toggleNetworkSearch}
          practiceDisabled={
            sessionIsClosed || voiceBlocksComposer || goalMode || goalFlow.busy || !activeModelProvider
          }
          searchActive={searchRoute !== "disabled"}
          searchDisabled={
            sessionIsClosed ||
            goalFlow.busy ||
            !canUseNetworkSearch
          }
        />}
        {/* Only dock changes move the editor. Typing, wrapping and uploads use normal layout. */}
        <motion.div
          className={cn("chat-composer-anchor", (voiceBarActive || isListening || dictationFinalizing === "transcribing") && "is-dictating")}
          layout={reducedMotion || isPhoneLayout ? false : "position"}
          layoutDependency={composerEnlarged ? "expanded" : showNewChatWelcome ? "welcome" : "docked"}
          transition={{ layout: { duration: MOTION_DURATION_MS.layout / 1000, ease: MOTION_EASE.enter } }}
        >
        {pendingApprovals.length > 0 ? (
          <ToolApprovalBar
            items={pendingApprovals}
            onResolved={handleApprovalResolved}
          />
        ) : null}
        {voiceBarActive || isListening || dictationFinalizing === "transcribing" ? <DictationBar
          holdToTalk={voiceBarActive}
          level={voiceLevel}
          canceling={holdCanceling}
          finalizing={holdFinalizing || dictationFinalizing === "transcribing"}
          extraActions={dictationOptions}
          onCancel={() => {
            dictationSendRequestedRef.current = false;
            if (voiceBarActive) { void endHoldDictation(false); return; }
            const prefix = dictationCleanupSessionRef.current?.prefix ?? "";
            dictationStopRequestedRef.current = true;
            dictationCleanupSessionRef.current = null;
            speechRecognitionRef.current?.abort();
            providerDictationRef.current?.abort();
            providerDictationRef.current = null;
            setIsListening(false);
            setDictationFinalizing(null);
            setComposerText(prefix);
          }}
          onStop={() => { if (voiceBarActive) void endHoldDictation(true); else toggleDictation(); }}
          onSend={() => {
            if (voiceBarActive) { void endHoldDictation(true); return; }
            dictationSendRequestedRef.current = true;
            toggleDictation();
          }}
        /> : null}
        {showMentionMenu ? (
          <div
            aria-label={translateUi("@ 命令与资料文件", "@ Commands and source files")}
            className="chat-mention-menu"
            id={mentionMenuId}
            role="listbox"
          >
            {mentionEntries.map((item, index) => {
              if (item.kind === "file") {
                const file = item.file;
                return (
                  <button
                    aria-selected={mentionIndex === index}
                    id={`${mentionMenuId}-file-${file.id}`}
                    key={`file-${file.id}`}
                    onClick={() => attachLibraryFile(file)}
                    onMouseEnter={() => setMentionIndex(index)}
                    onMouseDown={(event) => event.preventDefault()}
                    role="option"
                    type="button"
                  >
                    <span className="chat-mention-menu__icon">
                      <FileText className="size-4" />
                    </span>
                    <span>
                      <strong>@{file.original_name}</strong>
                      <small>
                        {translateUi("资料库复用 ·", "From library · ")} {file.parse_status}
                        {file.mime_type ? ` · ${file.mime_type}` : ""}
                      </small>
                    </span>
                    {mentionIndex === index ? (
                      <span className="chat-mention-menu__key">Enter</span>
                    ) : null}
                  </button>
                );
              }
              const command = item.command;
              return (
                <button
                  aria-selected={mentionIndex === index}
                  disabled={command.disabled}
                  id={`${mentionMenuId}-${command.id}`}
                  key={command.id}
                  onClick={() => activateComposerCommand(command.id)}
                  onMouseEnter={() => setMentionIndex(index)}
                  onMouseDown={(event) => event.preventDefault()}
                  role="option"
                  type="button"
                >
                  <span className="chat-mention-menu__icon">
                    <command.Icon className="size-4" />
                  </span>
                  <span>
                    <strong>@{command.label}</strong>
                    <small>{command.description}</small>
                  </span>
                  {mentionIndex === index && !command.disabled ? (
                    <span className="chat-mention-menu__key">Enter</span>
                  ) : null}
                </button>
              );
            })}
          </div>
        ) : null}
        {longGoal.data ? (
          <ChatGoalPanel key={longGoal.data.id} workspaceId={workspaceId} sessionId={sessionId} goal={longGoal.data} readOnly={sessionIsClosed} />
        ) : null}
        <ACPPermissionBanner
          permissions={acpSession.pendingPermissions}
          onResolve={acpSession.resolvePermission}
        />
        {!queueEditing && acpSession.isActive ? (
          <ACPSlashMenu
            query={composerText}
            commands={acpSession.binding?.available_commands_json ?? []}
            onSelect={(commandName) => {
              setComposerText(`/${commandName} `);
              composerTextareaRef.current?.focus({ preventScroll: true });
            }}
          />
        ) : null}
        {acpSession.attaching || acpSession.detaching ? <p role="status" className="mb-2 text-xs text-muted-foreground">{translateUi("正在切换模型…", "Switching model…")}</p> : null}
        {acpSession.error ? <p role="alert" className="mb-2 text-xs text-destructive">{acpSession.error}</p> : null}
        <PromptInput
          data-queue-editing={queueEditing ? "true" : undefined}
          key={composerInstanceKey}
          aria-hidden={voiceBarActive || isListening || dictationFinalizing === "transcribing" || undefined}
          accept={composerFileAccept}
          maxFiles={generationMode === "image" ? 4 : undefined}
          maxFileSize={
            generationMode === "image" ? 50 * 1024 * 1024 : undefined
          }
          className={cn(
            "chat-composer",
            (composerExpanded || composerEnlarged) && "is-expanded",
            composerEnlarged && "is-enlarged",
          )}
          multiple
          onError={(error) => {
            if (error.code === "accept") {
              showComposerNotice(
                generationMode === "image"
                  ? imageEditEnabled
                    ? translateUi("参考图仅支持 PNG、JPEG、WEBP 等图片格式。", "Reference images must use formats such as PNG, JPEG or WEBP.")
                    : translateUi("当前绘图模型不支持参考图，请先切换绘图模型。", "This model does not support reference images. Select another image model first.")
                  : error.message,
              );
              return;
            }
            showComposerNotice(error.message);
          }}
          onFileDialogReady={registerFileDialog}
          attachments={queueEditing ? [] : composerFiles}
          onAttachmentsChange={queueEditing ? () => {} : updateAttachments}
          onSubmitCapture={queueEditing ? undefined : captureWinterSend}
          onSubmit={queueEditing ? async () => { await saveQueueEdit(); return false; } : submitPrompt}
        >
          {!queueEditing && <PromptInputAttachments portalTarget={attachmentRowHost}>
            {longPaste ? (
              <PromptInputTextAttachment
                text={longPaste}
                onInsert={insertLongPasteToComposer}
                onRemove={discardLongPaste}
              />
            ) : null}
          </PromptInputAttachments>}
          {composerExpanded || composerEnlarged ? (
            <button
              aria-controls={`${mentionMenuId}-input`}
              aria-expanded={composerEnlarged}
              aria-label={composerEnlarged ? translateUi("收起输入框", "Collapse composer") : translateUi("展开输入框", "Expand composer")}
              className="chat-composer__resize"
              onClick={() => {
                setComposerEnlarged((current) => !current);
                composerTextareaRef.current?.focus({ preventScroll: true });
              }}
              onMouseDown={(event) => event.preventDefault()}
              title={composerEnlarged ? translateUi("收起输入框 (Esc)", "Collapse composer (Esc)") : translateUi("展开输入框", "Expand composer")}
              type="button"
            >
              {composerEnlarged ? <Minimize2 aria-hidden="true" /> : <Maximize2 aria-hidden="true" />}
            </button>
          ) : null}
          {!queueEditing && <ChatComposerStart>
            <ComposerActionMenu disabledHint={voiceHint}>
                <DropdownMenuLabel>{translateUi("上下文", "Context")}</DropdownMenuLabel>
                <PromptInputActionAddAttachments
                  disabled={
                    sessionIsClosed ||
                    voiceBlocksComposer ||
                    goalFlow.busy ||
                    (generationMode === "image" && !imageEditEnabled)
                  }
                  label={generationMode === "image" ? translateUi("添加参考图片", "Add reference images") : translateUi("添加资料", "Add sources")}
                />
                {(["goal", "graph"] as const).map((id) => {
                  const command = composerCommands.find(
                    (item) => item.id === id,
                  );
                  if (!command) return null;
                  const Icon = command.Icon;
                  return (
                    <PromptInputActionMenuItem
                      disabled={command.disabled || goalFlow.busy}
                      key={command.id}
                      onSelect={() => selectComposerMenuCommand(command.id)}
                    >
                      <Icon className="size-4" />
                      {command.id === "goal" && goalMode
                        ? translateUi("退出目标设定", "Exit goal setup")
                        : command.label}
                    </PromptInputActionMenuItem>
                  );
                })}
                <DropdownMenuSeparator />
                <DropdownMenuLabel>{translateUi("模式与工具", "Modes & tools")}</DropdownMenuLabel>
                <DropdownMenuCheckboxItem
                  checked={requireStreamSvg && generationMode === "text"}
                  className="gap-[9px]"
                  disabled={sessionIsClosed || goalMode || goalFlow.busy || voiceBlocksComposer}
                  onCheckedChange={(checked) => {
                    if (checked) setGenerationMode("text");
                    setRequireStreamSvg(checked);
                  }}
                >
                  <Sparkles aria-hidden="true" className="size-4" />
                  {translateUi("精致解答", "Detailed answers")}
                </DropdownMenuCheckboxItem>
                {(["long-goal", "search", "image"] as const).map((id) => {
                  const command = composerCommands.find(
                    (item) => item.id === id,
                  );
                  if (!command) return null;
                  const Icon = command.Icon;
                  return (
                    <PromptInputActionMenuItem
                      disabled={command.disabled || goalFlow.busy}
                      key={command.id}
                      onSelect={() => selectComposerMenuCommand(command.id)}
                    >
                      <Icon className="size-4" />
                      {command.id === "search" && searchRoute !== "disabled"
                        ? translateUi("关闭网络搜索", "Disable web search")
                        : command.label}
                    </PromptInputActionMenuItem>
                  );
                })}
                <DropdownMenuSeparator />
                <DropdownMenuLabel>{translateUi("学习工作流", "Learning workflows")}</DropdownMenuLabel>
                {(["roadmap", "schedule", "progress", "practice", "usage"] as const).map(
                  (id) => {
                    const command = composerCommands.find(
                      (item) => item.id === id,
                    );
                    if (!command) return null;
                    const Icon = command.Icon;
                    return (
                      <PromptInputActionMenuItem
                        disabled={command.disabled || goalFlow.busy}
                        key={command.id}
                        onSelect={() => selectComposerMenuCommand(command.id)}
                      >
                        <Icon className="size-4" />
                        {command.label}
                      </PromptInputActionMenuItem>
                    );
                  },
                )}
            </ComposerActionMenu>
          </ChatComposerStart>}
          <ChatComposerBody>
            <PromptInputTextarea
              aria-activedescendant={
                showMentionMenu
                  ? (() => {
                      const entry = mentionEntries[mentionIndex];
                      if (!entry) return undefined;
                      if (entry.kind === "file") {
                        return `${mentionMenuId}-file-${entry.file.id}`;
                      }
                      if (entry.command.disabled) return undefined;
                      return `${mentionMenuId}-${entry.command.id}`;
                    })()
                  : undefined
              }
              aria-autocomplete="list"
              aria-controls={showMentionMenu ? mentionMenuId : undefined}
              aria-expanded={showMentionMenu}
              aria-label={translateUi("输入消息", "Message")}
              aria-describedby={composerNotice ? `${mentionMenuId}-feedback` : undefined}
              className="chat-composer__textarea"
              id={`${mentionMenuId}-input`}
              disabled={
                queueEditing ? queueEditSaving :
                (!acpSession.isActive &&
                  (goalMode
                    ? !activeModelProvider
                    : !activeModelProvider && !activeImageProvider)) ||
                sessionIsClosed ||
                closeSessionMutation.isPending ||
                goalFlow.busy
              }
              onChange={(event) => {
                const text = event.currentTarget.value;
                if (queueEditing) setQueueEdit(current => ({ ...current, text }));
                else setComposerText(text);
              }}
              onKeyDown={(event) => {
                if (queueEditing) {
                  if (event.key === "Escape" && !event.nativeEvent.isComposing) {
                    event.preventDefault();
                    event.stopPropagation();
                    cancelQueueEdit();
                  }
                  return;
                }
                if (
                  showMentionMenu &&
                  (event.key === "ArrowDown" || event.key === "ArrowUp")
                ) {
                  event.preventDefault();
                  const direction = event.key === "ArrowDown" ? 1 : -1;
                  let nextIndex = mentionIndex;
                  for (
                    let offset = 0;
                    offset < mentionEntries.length;
                    offset += 1
                  ) {
                    nextIndex =
                      (nextIndex + direction + mentionEntries.length) %
                      mentionEntries.length;
                    const entry = mentionEntries[nextIndex];
                    if (
                      entry &&
                      (entry.kind === "file" || !entry.command.disabled)
                    ) {
                      break;
                    }
                  }
                  setMentionIndex(nextIndex);
                } else if (
                  showMentionMenu &&
                  (event.key === "Enter" || event.key === "Tab")
                ) {
                  const entry = mentionEntries[mentionIndex];
                  event.preventDefault();
                  if (!entry) return;
                  if (entry.kind === "file") {
                    attachLibraryFile(entry.file);
                    return;
                  }
                  if (entry.command.disabled) return;
                  activateComposerCommand(entry.command.id);
                } else if (showMentionMenu && event.key === "Escape") {
                  event.preventDefault();
                  setDismissedMention(composerText);
                } else if (composerEnlarged && event.key === "Escape" && !event.nativeEvent.isComposing) {
                  event.preventDefault();
                  setComposerEnlarged(false);
                } else if (event.key === "Backspace" && !composerText && pendingStickers.length && !event.nativeEvent.isComposing) {
                  event.preventDefault();
                  setPendingStickers(current => current.slice(0, -1));
                }
              }}
              onPaste={(event) => {
                if (queueEditing) return;
                const text = event.clipboardData.getData("text");
                if (Array.from(text).length > 10_000) {
                  // 大文本粘贴自动转为待发送附件：拦截默认插入，避免把上万
                  // 字符直接塞进输入框；附件仅发送时上传，发送前不入库。
                  event.preventDefault();
                  setLongPaste(text);
                }
              }}
              placeholder={
                queueEditing ? tx("编辑待发送消息…", "Edit queued message…") :
                showNewChatWelcome && goalMode
                  ? tx("描述你想达成的学习目标...", "Describe the learning goal you want to achieve...")
                  : goalMode
                  ? searchRoute !== "disabled"
                    ? tx("搜索待确认的信息…", "Search information to confirm…")
                    : goalComposerLocked
                      ? tx("完成审核，或开启搜索", "Complete review or enable search")
                      : tx("描述你的学习目标…", "Describe your learning goal…")
                  : acpSession.isActive
                    ? tx(`询问 ${acpSession.activeAgent?.display_name ?? "ACP"}`, `Ask ${acpSession.activeAgent?.display_name ?? "ACP"}`)
                  : generationMode === "image"
                    ? pendingFiles.length
                      ? tx("描述你想如何修改参考图片…", "Describe how to edit the reference image…")
                      : tx("描述你想生成的画面…", "Describe the image you want to generate…")
                    : showNewChatWelcome
                      ? tx("询问 LearnGraph", "Ask LearnGraph")
                      : imChannel
                        ? tx(`在网页端继续追问（不会推送到${imChannel === "wechat" ? "微信" : "飞书"}客户端）…`, `Continue in web (won't push to ${imChannel === "wechat" ? "WeChat" : "Feishu"})…`)
                        : tx("输入消息，或输入 @ 选择模式 / 文件…", "Message LearnGraph, or type @ for modes / files…")
              }
              ref={composerTextareaRef}
              onPointerCancel={handleComposerPointerCancel}
              onPointerDown={handleComposerPointerDown}
              onPointerMove={handleComposerPointerMove}
              onPointerUp={handleComposerPointerUp}
              role="combobox"
              value={visibleComposerText}
            />
          </ChatComposerBody>
           <ChatComposerEnd>
            {queueEditing ? <PromptInputSubmit
              aria-label={translateUi("保存修改", "Save changes")}
              className="chat-composer__submit"
              disabled={queueEditSaving || !queueEditItem || Boolean(queueEditItem.dispatching)}
              status="ready"
            ><ArrowUp className="size-4" /></PromptInputSubmit> : <>
             {(() => {
               const foldStickerIntoMore =
                 !isPhoneLayout && (chatPaneTier === "narrow" || chatPaneTier === "minimal");
               const foldModelIntoMore = !acpSession.isActive && !isPhoneLayout && chatPaneTier === "minimal";
               const canShowSticker = !voiceModeOpen && generationMode === "text";
               const showMoreMenu =
                 foldModelIntoMore || (foldStickerIntoMore && canShowSticker);
               const modelTriggerAriaLabel =
                 generationMode === "image"
                  ? tx("选择绘图模型", "Select image model")
                  : tx("选择响应模式、思考力度和模型", "Select response mode, thinking effort, and model");
               const modelTriggerChipLabel =
                 acpSession.isActive
                  ? acpSession.selectedModelId === '__acp_default__'
                    ? tx("代理默认模型", "Agent default model")
                    : acpSession.selectedModelId
                  : generationMode === "image"
                  ? tx("绘图", "Image")
                   : responseMode === "fast"
                    ? tx("极速", "Fast")
                    : getThinkingLabel(thinkingMode);
               // Phone top bar is tight: show only the two-character mode word
               // (极速/思考/智能, or 绘图 for image mode) instead of the full
               // label + arrow.
               const phoneModelTriggerLabel =
                 acpSession.isActive ? tx("模型", "Model") : generationMode === "image"
                  ? tx("绘图", "Image")
                   : responseMode === "fast"
                    ? tx("极速", "Fast")
                     : effectiveAgentMode
                      ? tx("智能", "Agent")
                      : getThinkingLabel(thinkingMode) || tx("思考", "Think");
               const modelTriggerButton = isPhoneLayout ? (
                 <Button
                   aria-label={modelTriggerAriaLabel}
                   className="topbar-model-trigger"
                   disabled={modelTriggerDisabled}
                   size="xs"
                   type="button"
                   variant="outline"
                 >
                   <span>{phoneModelTriggerLabel}</span>
                 </Button>
               ) : (
                 <PromptInputButton
                   aria-hidden={foldModelIntoMore || undefined}
                   aria-label={modelTriggerAriaLabel}
                   className={foldModelIntoMore ? "chat-composer__hidden-anchor" : "chat-composer__mode"}
                   disabled={modelTriggerDisabled}
                   tabIndex={foldModelIntoMore ? -1 : undefined}
                   tooltip={
                     foldModelIntoMore
                       ? undefined
                       : generationMode === "image"
                      ? tx("绘图模型", "Image model")
                       : {
                          content: tx("生成配置", "Generation settings"),
                           shortcut: "Ctrl + Shift + M",
                           side: "top",
                         }
                   }
                 >
                   <span className={acpSession.isActive ? "max-w-40 truncate" : undefined}>{modelTriggerChipLabel}</span>
                   <ChevronDown aria-hidden="true" className="size-4" />
                 </PromptInputButton>
               );
               const modelMenu = generationMode === "image" ? (
                 <DropdownMenu
                   open={modelMenuOpen}
                   onOpenChange={(open) => {
                     setModelMenuOpen(open);
                     if (!open) setModelSearch("");
                   }}
                 >
                   <DropdownMenuTrigger asChild>
                     {modelTriggerButton}
                   </DropdownMenuTrigger>
                   <FloatingMenuContent
                     align="end"
                     className="chat-model-menu flex max-h-[min(68dvh,480px)] w-72 flex-col overflow-hidden"
                     side={isPhoneLayout ? "bottom" : "top"}
                   >
                     <DropdownMenuLabel className="px-2.5 pb-1.5 pt-2 text-[13px] font-semibold text-foreground">
                       {translateUi("绘图模型", "Image model")}
                     </DropdownMenuLabel>
                     <ModelSelector
                       groups={imageModelGroups}
                       providerId={activeImageProvider?.id ?? ""}
                       modelId={selectedImageModel?.id ?? ""}
                       onSelect={(providerId, modelId) => {
                         setSelectedImageProviderId(providerId);
                         setSelectedImageModelId(modelId);
                       }}
                       onManageModels={() => {
                         setModelMenuOpen(false);
                         navigate(`/w/${workspaceId}/settings/providers`);
                       }}
                       searchLabel={translateUi("搜索绘图模型", "Search image models")}
                       searchPlaceholder={translateUi("搜索绘图模型", "Search image models")}
                       emptyText={translateUi("暂无已配置的绘图模型", "No image models configured")}
                       search={modelSearch}
                       onSearchChange={setModelSearch}
                     />
                   </FloatingMenuContent>
                 </DropdownMenu>
               ) : (
                 <GenerationConfigMenu
                   open={modelMenuOpen}
                   onOpenChange={setModelMenuOpen}
                   trigger={modelTriggerButton}
                   align="end"
                   side={isPhoneLayout ? "bottom" : "top"}
                   layout={isPhoneLayout ? "inline" : "submenu"}
                   contentClassName="chat-model-menu"
                   groups={composerTextModelGroups}
                   providerId={acpSession.isActive ? 'acp:' + acpSession.binding!.acp_agent_id : activeModelProvider?.id ?? ""}
                   modelId={acpSession.isActive ? acpSession.selectedModelId : selectedModelId}
                   modelOnly={acpSession.isActive}
                   responseMode={responseMode}
                   thinkingMode={effectiveThinkingMode}
                   thinkingModes={thinkingModes}
                   supportsAgent={supportsAgentMode}
                   thinkingRequired={thinkingRequired}
                   modelError={Boolean(discoveredModels?.isError)}
                   onModelChange={(providerId, modelId) => {
                     void (async () => {
                       if (providerId.startsWith('acp:')) {
                         await acpSession.selectModel(providerId.slice(4), modelId);
                         setGenerationMode("text");
                         return;
                       }
                       if (acpSession.isActive && !(await acpSession.detach())) return;
                       setSelectedProviderId(providerId);
                       setSelectedModelId(modelId);
                       syncImChannelModel(providerId, modelId);
                     })();
                   }}
                   onModeChange={handleComposerModeChange}
                   onThinkingChange={(mode) => {
                     setGenerationMode("text");
                     setThinkingMode(mode);
                   }}
                   onManageModels={() => {
                     setModelMenuOpen(false);
                     navigate(`/w/${workspaceId}/settings/providers`);
                   }}
                   onRefreshModels={() => void discoveredModels?.refetch()}
                   modelSearch={modelSearch}
                   onModelSearchChange={setModelSearch}
                   extraContent={
                     acpSession.isActive ? (
                       <ACPSessionBar
                         agents={acpSession.approvedAgents} binding={acpSession.binding}
                         showEngine={false} showModel={false}
                         isStreaming={acpSession.isStreaming} attaching={acpSession.attaching}
                         error={null} onSelectAgent={() => {}} onDetach={() => {}}
                         onUpdateConfig={(patch) => void acpSession.updateConfig(patch)}
                         onChangeCwd={(cwd) => { if (acpSession.binding) void acpSession.attach(acpSession.binding.acp_agent_id, cwd) }}
                         onCancel={() => void acpSession.cancel()}
                       />
                     ) : voiceModeOpen ? (
                       <VoiceLowLatencyToggle
                         enabled={Boolean(voiceSnapshotForGating.lowLatencyMode)}
                         pending={voiceSnapshotForGating.lowLatencySaving}
                         onCheckedChange={(enabled) =>
                           void voiceSessionController.setLowLatencyMode(enabled)
                         }
                       />
                     ) : undefined
                   }
                 />
               );
               // Portal keeps composer state/context while the trigger lives
               // in the top bar on phone widths.
               const renderedModelMenu = isPhoneLayout && topbarModelSlot
                 ? createPortal(modelMenu, topbarModelSlot)
                 : modelMenu;
               return (
                 <>
                   {renderedModelMenu}
                   {canShowSticker ? (
                     <StickerPicker
                       disabled={
                         sessionIsClosed ||
                         closeSessionMutation.isPending ||
                         goalFlow.busy ||
                         (goalMode && !effectiveAgentMode)
                       }
                       hideTrigger={foldStickerIntoMore}
                       onInsertText={insertComposerExpression}
                       onOpenChange={setStickerPickerOpen}
                       onSelect={addStickerToDraft}
                       open={stickerPickerOpen}
                     />
                   ) : null}
                   {showMoreMenu ? (
                     <DropdownMenu>
                       <DropdownMenuTrigger asChild>
                         <PromptInputButton
                           aria-label={translateUi("更多输入工具", "More input tools")}
                           className="chat-composer__more"
                           tooltip={translateUi("更多工具", "More tools")}
                         >
                           <MoreHorizontal aria-hidden="true" className="size-[18px]" />
                         </PromptInputButton>
                       </DropdownMenuTrigger>
                       <DropdownMenuContent align="end" side="top" sideOffset={6}>
                         {foldModelIntoMore ? (
                           <DropdownMenuItem
                             disabled={modelTriggerDisabled}
                            onSelect={() => {
                              window.requestAnimationFrame(() => setModelMenuOpen(true));
                            }}
                           >
                             {generationMode === "image" ? (
                               <ImageIcon className="size-4" />
                             ) : (
                               <Settings2 className="size-4" />
                             )}
                             <span>
                               {generationMode === "image"
                                 ? translateUi("绘图模型", "Image model")
                                 : translateUi("生成配置（{v0}）", "Generation settings ({v0})", { v0: String(modelTriggerChipLabel) })}
                             </span>
                           </DropdownMenuItem>
                         ) : null}
                         {foldStickerIntoMore && canShowSticker ? (
                           <DropdownMenuItem
                             disabled={
                               sessionIsClosed ||
                               closeSessionMutation.isPending ||
                               goalFlow.busy ||
                               (goalMode && !effectiveAgentMode)
                             }
                            onSelect={() => {
                              window.requestAnimationFrame(() => setStickerPickerOpen(true));
                            }}
                           >
                             <Smile className="size-4" />
                             <span>{translateUi("表情与颜文字", "Stickers & emoticons")}</span>
                           </DropdownMenuItem>
                         ) : null}
                       </DropdownMenuContent>
                     </DropdownMenu>
                   ) : null}
                 </>
               );
             })()}
              {!voiceModeOpen ? <PromptInputButton
                aria-label={isListening ? translateUi("停止语音输入", "Stop dictation") : translateUi("开始语音输入", "Start dictation")}
                aria-pressed={isListening}
                className="chat-composer__microphone"
                disabled={
                  !activeGenerationProvider ||
                  sessionIsClosed ||
                  closeSessionMutation.isPending ||
                  goalFlow.busy
                }
                onClick={toggleDictation}
                tooltip={isListening ? translateUi("停止语音输入", "Stop dictation") : translateUi("语音输入", "Voice input")}
              >
                <Mic className="size-[18px]" />
              </PromptInputButton> : <VoiceComposerActions
                  modelId={selectedModelId}
                  providerId={activeModelProvider?.id}
                  sessionId={sessionId}
                  workspaceId={workspaceId}
                />}
            {showComposerSubmit ? (
              <PromptInputSubmit
              aria-label={
                queueOnClick
                  ? translateUi("发送消息（加入队列）", "Send message (queue)")
                  : composerShowsInterrupt ||
                      streamOrSubmitted ||
                      goalFlow.busy
                    ? translateUi("中断回答", "Stop response")
                    : translateUi("发送消息", "Send message")
              }
              className={cn(
                "chat-composer__submit",
                (composerShowsInterrupt || status === "streaming") &&
                  !queueOnClick &&
                  "chat-composer__submit--stop",
              )}
              disabled={
                composerShowsInterrupt
                  ? acpInterruptible
                    ? false
                    : stopState.phase === "requesting"
                  : acpSession.isActive
                    ? acpSession.isStreaming ||
                      sessionIsClosed ||
                      closeSessionMutation.isPending ||
                      goalFlow.busy
                    : !activeGenerationProvider ||
                      !activeGenerationModelId ||
                      sessionIsClosed ||
                      closeSessionMutation.isPending ||
                      goalFlow.busy ||
                      goalComposerLocked
              }
              onStop={
                composerShowsInterrupt
                  ? acpInterruptible
                    ? () => void acpSession.cancel()
                    : stopCurrentGeneration
                  : undefined
              }
              status={
                // 中断态一律按 streaming 渲染：图标是方块而不是 spinner，
                // 「思考中」阶段同样要一眼看出可以打断。
                composerShowsInterrupt
                  ? "streaming"
                  : goalFlow.busy
                    ? "submitted"
                    : status
              }
            >
              {goalFlow.busy ? (
                <LoaderCircle className="size-3.5 animate-spin" />
              ) : queueOnClick ? (
                <ArrowUp className="size-4" />
              ) : composerShowsInterrupt || status === "streaming" ? (
                <Square className="size-3.5" color="#111" fill="#111" strokeWidth={0} />
              ) : status === "submitted" ? (
                <LoaderCircle className="size-3.5 animate-spin" />
              ) : (
                <ArrowUp className="size-4" />
              )}
              </PromptInputSubmit>
            ) : null}
            {voiceModeOpen || !showComposerSubmit ? (
              <VoiceCallControl
                active={voiceModeOpen}
                disabled={!voiceModeOpen && voiceDialBlocked}
                modelId={selectedModelId}
                onExit={() => setVoiceModeOpen(false)}
                onStart={() => setVoiceModeOpen(true)}
                providerId={activeModelProvider?.id}
                sessionId={sessionId}
                workspaceId={workspaceId}
              />
            ) : null}
            </>}
          </ChatComposerEnd>
         </PromptInput>
        </motion.div>
        {composerNotice ? <ComposerFeedback id={`${mentionMenuId}-feedback`} notice={composerNotice} onDismiss={clearComposerNotice} /> : null}
        {(isPhoneLayout || !showNewChatWelcome) && statsAvailable && contextUsage.data ? (
          <ContextUsageStatus
            key={sessionId}
            presentation={isPhoneLayout ? "sheet" : "footer"}
            sheetOpen={statsSheetSession === sessionId}
            onSheetOpenChange={open => setStatsSheetSession(open ? sessionId : null)}
            usage={contextUsage.data}
            messages={messages}
            sessionId={sessionId}
            providerId={activeModelProvider?.id}
            modelId={selectedModel?.id}
            agentMode={effectiveAgentMode}
            hasMoreHistory={historyHasMoreBefore}
            onCompacted={() => void contextUsage.refetch()}
          />
        ) : null}
        {showNewChatWelcome ? (
          <MemoryOpeningSuggestions
            workspaceId={workspaceId}
            projectId={currentSession?.project_id ?? draftProjectId ?? undefined}
            providerId={suggestedPromptsModel.provider_id ?? activeModelProvider?.id}
            modelId={suggestedPromptsModel.model_id ?? selectedModel?.id}
            enabled={!imChannel && settings.isSuccess && suggestedPromptsEnabled && !sessionIsClosed && Boolean(
              (suggestedPromptsModel.provider_id && suggestedPromptsModel.model_id) || remoteSuggestionProviderAvailable
            )}
            disabled={(sessionId !== "new" && history.isPending) || status !== "ready" || sessionIsClosed}
            hidden={!goalMode && composerHasText}
            mode={goalMode ? "goal" : "question"}
            onSelect={goalMode ? (content) => {
              setComposerText(content);
              focusComposer();
            } : (content) => void send(content)}
          />
        ) : null}
      </div>
      <CheckpointRewindDialog
        open={Boolean(rewindTurnId && sessionId && sessionId !== "new")}
        sessionId={sessionId}
        turnId={rewindTurnId}
        onOpenChange={(open) => {
          if (!open) setRewindTurnId(null);
        }}
        onRewound={() => {
          void queryClient.invalidateQueries({
            queryKey: workspaceQueryKey(workspaceId, "session-checkpoints", sessionId),
          });
          void queryClient.invalidateQueries({
            queryKey: workspaceQueryKey(workspaceId, "session-files", sessionId),
          });
        }}
      />
      <Dialog
        onOpenChange={(open) => {
          if (!open) setImageRetryTarget(null);
        }}
        open={Boolean(imageRetryTarget)}
      >
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>{translateUi("重试绘图", "Retry image generation")}</DialogTitle>
            <DialogDescription>
              {translateUi("选择绘图模型后，将使用原始提示词重新生成一张图片，结果会作为一条新回答发送。", "Select an image model to regenerate from the original prompt. The result will be sent as a new response.")}
            </DialogDescription>
          </DialogHeader>
          <div className="grid gap-4">
            <div className="grid gap-2">
              <Label htmlFor="image-retry-model">{translateUi("绘图模型", "Image model")}</Label>
              <Select
                disabled={!availableImageModelChoices.length}
                onValueChange={setImageRetryChoice}
                value={imageRetryChoice}
              >
                <SelectTrigger className="w-full" id="image-retry-model">
                  <SelectValue
                    placeholder={
                      availableImageModelChoices.length
                        ? translateUi("选择绘图模型", "Select image model")
                        : translateUi("正在载入绘图模型…", "Loading image models…")
                    }
                  />
                </SelectTrigger>
                <SelectContent>
                  {availableImageModelChoices.map(({ provider, model }) => (
                    <SelectItem
                      key={`${provider.id}:${model.id}`}
                      value={modelChoiceValue(provider.id, model.id)}
                    >
                      {model.id} · {provider.display_name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            {imageRetryTarget ? (
              <p className="line-clamp-3 text-xs text-muted-foreground">
                {translateUi("提示词：", "Prompt: ")}{imageRetryTarget.prompt}
              </p>
            ) : null}
          </div>
          <DialogFooter>
            <Button onClick={() => setImageRetryTarget(null)} variant="outline">
              {translateUi("取消", "Cancel")}
            </Button>
            <Button
              disabled={
                !imageRetryTarget ||
                !parseModelChoiceValue(imageRetryChoice) ||
                status !== "ready"
              }
              onClick={submitImageRetry}
            >
              <ImageIcon className="size-4" />
              {translateUi("重新生成", "Regenerate")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <Dialog
        onOpenChange={(open) => {
          if (!closeSessionMutation.isPending) setCloseDialogOpen(open);
        }}
        open={closeDialogOpen}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{translateUi("结束本次学习并复盘？", "End this learning conversation and review?")}</DialogTitle>
            <DialogDescription>
              {translateUi("结束后将停止向这个会话提交新消息，并立即按同一掌握度规则复盘已关联的学习证据。既有消息、版本、附件和证据会保留；如需继续探索，可从现有回答创建分支或新会话。", "New messages will be disabled and linked learning evidence will be reviewed using the same mastery rules. Existing messages, versions, attachments and evidence will be kept. Create a branch or new chat to continue exploring.")}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              disabled={closeSessionMutation.isPending}
              onClick={() => setCloseDialogOpen(false)}
              variant="outline"
            >
              {translateUi("继续学习", "Continue learning")}
            </Button>
            <Button
              disabled={closeSessionMutation.isPending}
              onClick={() => closeSessionMutation.mutate()}
            >
              {closeSessionMutation.isPending ? (
                <LoaderCircle className="size-4 animate-spin" />
              ) : (
                <Check className="size-4" />
              )}
              {closeSessionMutation.isPending ? translateUi("正在结束…", "Ending…") : translateUi("确认结束并复盘", "End and review")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <Dialog
        onOpenChange={(open) => {
          if (!open && !reviewGraphChange.isPending) {
            setRejectProposalId(null);
            setRejectReason("");
          }
        }}
        open={Boolean(rejectProposalId)}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{translateUi("拒绝这份图谱提案？", "Reject this graph proposal?")}</DialogTitle>
            <DialogDescription>
              {translateUi("拒绝只会结束本次待审提案，不会修改正式图谱。理由可选，便于后续对话继续调整。", "Rejecting closes this proposal without changing the published graph. You may add a reason to guide future revisions.")}
            </DialogDescription>
          </DialogHeader>
          <Textarea
            aria-label={translateUi("拒绝图谱提案的理由", "Reason for rejecting this proposal")}
            disabled={reviewGraphChange.isPending}
            onChange={(event) => setRejectReason(event.currentTarget.value)}
            placeholder={translateUi("例如：节点粒度太粗，请拆分后重新生成（可不填）", "For example: split the broad nodes into smaller ones (optional)")}
            value={rejectReason}
          />
          <DialogFooter>
            <Button
              disabled={reviewGraphChange.isPending}
              onClick={() => {
                setRejectProposalId(null);
                setRejectReason("");
              }}
              variant="outline"
            >
              {translateUi("取消", "Cancel")}
            </Button>
            <Button
              disabled={!rejectProposalId || reviewGraphChange.isPending}
              onClick={() => {
                if (!rejectProposalId) return;
                submitGraphReview({
                  decision: "reject",
                  proposalId: rejectProposalId,
                  reason: rejectReason.trim(),
                });
              }}
              variant="destructive"
            >
              {reviewGraphChange.isPending ? translateUi("正在拒绝…", "Rejecting…") : translateUi("确认拒绝", "Confirm rejection")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
