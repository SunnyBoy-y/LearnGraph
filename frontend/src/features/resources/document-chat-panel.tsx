import { tx as translateUi, useI18n as useUiLocale } from '@/lib/i18n'
import {
  Fragment,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
} from "react";
import { useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "react-router-dom";
import { createUuid } from "@/lib/uuid";
import {
  ChevronDown,
  ExternalLink,
  FileText,
  LoaderCircle,
  MessageSquareText,
  Paperclip,
  Plus,
  X,
  Image as ImageIcon,
} from "lucide-react";
import { toast } from '@/lib/notifications';

import {
  Conversation,
  ConversationContent,
  ConversationEmptyState,
  ConversationScrollButton,
} from "@/components/ai-elements/conversation";
import { PromptInputButton } from "@/components/ai-elements/prompt-input";
import { ComposerStickers } from "@/components/chat/composer-stickers";
import type { Sticker } from "@/api/stickers";
import { RailConversationComposer, RailConversationMessage } from "@/features/chat/rail-conversation";
import { migrateThinkingPreference } from "@/lib/thinking-effort-migration";
import { PartUIStateProvider, patchMessagesUIState } from "@/lib/part-ui-state";
import { GenerationConfigMenu } from "@/components/chat/generation-config";
import { buildModelSelectorGroups } from "@/lib/generation-config";
import { finalAnswerUpdate } from "@/features/chat/chat-message-parts";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { discoverProviderModels, listProviders } from "@/api/providers";
import {
  capabilityThinkingModes,
  providerModelOptions,
  modelSupportsAgent,
  thinkingLabels,
} from "@/lib/model-choices";
import {
  setSessionComposerPrefs,
  getSessionComposerPrefs,
  type ResponseMode,
  type SessionComposerPrefs,
  type ThinkingMode,
} from "@/lib/session-composer-prefs";
import { getAgentSandboxReadiness } from "@/api/control";
import { runtimeUnavailableNotice } from "@/lib/execution-runtime";
import { isDeepSeekProvider, isModelProvider } from "@/types/providers";
import {
  cancelSessionMessage,
  createSession,
  listSessionMessages,
  streamSessionMessage,
} from "@/api/sessions";
import { listDocumentRevisions, lookupFile, uploadFile } from "@/api/files";
import { ApiError } from "@/api/client";
import { fileQuestionSuggestions, resolveFileCapabilities } from "@/lib/file-capabilities";
import { hashFileSha256 } from "@/lib/file-hash";
import { requiresLearningIndex } from "@/lib/file-preview";
import { useSessionDetail } from "@/lib/session-queries";
import { workspaceQueryKey } from "@/lib/query-keys";
import type { FileRecord } from "@/types/files";
import type {
  DocumentSelectionContext,
  Message,
  MessageCreateRequest,
  MessagePart,
  Session,
  SessionMessageStreamData,
} from "@/types/sessions";


type ChatStatus = "ready" | "submitted" | "streaming" | "error";


export interface PendingDocumentSelection {
  file_id: string;
  document_revision_id: string;
  /** Best-effort chunk anchor; null when the selection could not be resolved to a single chunk. */
  chunk_id: string | null;
  locator: Record<string, unknown>;
  locator_label: string;
  selected_text: string;
}


export type DocumentChatPreferences = Pick<
  SessionComposerPrefs,
  "providerId" | "modelId" | "responseMode" | "thinkingMode"
>;

interface DocumentChatPanelProps {
  practice?: import("@/types/practice").PracticeContext;
  onPracticeMessages?: (messages: Message[]) => void;
  onPracticeQuote?: (quote: string) => void;
  practiceControls?: React.ReactNode;
  practiceNodeId?: string;
  practiceImageId?: string;
  libraryLayout?: boolean;
  autoSubmitSeed?: boolean;
  compactHeader?: boolean;
  closeClassName?: string;
  embeddedImages?: Array<{ id: string; blob: Blob; filename: string; locator: Record<string, unknown> }>;
  file?: FileRecord;
  additionalFiles?: FileRecord[];
  onAddFiles?: () => void;
  onAttachLibraryFile?: (file: FileRecord) => void;
  onClose?: () => void;
  onPickSession?: () => void;
  onRemoveFile?: (id: string) => void;
  processingFiles?: ReadonlySet<string>;
  onIndexFile?: (file: FileRecord) => void;
  onSendToFullChat?: (content: string, preferences: DocumentChatPreferences) => Promise<void> | void;
  onRemoveEmbeddedImage?: (id: string) => void;
  onClearSelection: () => void;
  onRemoveSelection?: (selection: PendingDocumentSelection) => void;
  onLocateSelection?: (selection: PendingDocumentSelection) => void;
  onSessionChange: (sessionId: string) => void;
  questionSeed?: { id: string; text: string; insertMode?: "append" };
  selection: PendingDocumentSelection | null;
  additionalSelections?: readonly PendingDocumentSelection[];
  sessionId: string;
  /** 尚未开始对话时的提问建议；按当前文件能力生成。 */
  suggestions?: string[];
  workspaceId: string;
}

function EmbeddedImagePreview({ blob, filename }: { blob: Blob; filename: string }) {
  const [source, setSource] = useState("");
  useEffect(() => {
    const url = URL.createObjectURL(blob);
    setSource(url);
    return () => URL.revokeObjectURL(url);
  }, [blob]);
  return source ? <img alt={filename} className="max-h-[75svh] w-full object-contain" src={source} /> : null;
}


async function sha256(value: string) {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(value),
  );
  return Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}


function appendPart(
  parts: MessagePart[],
  incoming: MessagePart,
  replaceData = false,
): MessagePart[] {
  const index = parts.findIndex((part) => part.id === incoming.id);
  if (index === -1) {
    return [
      ...parts,
      {
        ...incoming,
        content: incoming.content ?? incoming.content_delta ?? "",
      },
    ];
  }
  return parts.map((part, partIndex) =>
    partIndex === index
      ? {
          ...part,
          ...incoming,
          data:
            replaceData && incoming.data !== undefined
              ? { ...incoming.data }
              : { ...(part.data ?? {}), ...(incoming.data ?? {}) },
          content:
            incoming.content ??
            `${part.content ?? ""}${incoming.content_delta ?? ""}`,
        }
      : part,
  );
}


function isMessagePart(value: unknown): value is MessagePart {
  return Boolean(
    value &&
      typeof value === "object" &&
      typeof (value as MessagePart).id === "string" &&
      typeof (value as MessagePart).type === "string" &&
      typeof (value as MessagePart).status === "string",
  );
}


function streamData(value: SessionMessageStreamData): Record<string, unknown> {
  return typeof value === "object" && value !== null
    ? (value as Record<string, unknown>)
    : {};
}


function streamEventType(data: Record<string, unknown>) {
  return typeof data.type === "string"
    ? data.type
    : typeof data.event === "string"
      ? data.event
      : "";
}


export function DocumentChatPanel({
  practice,
  practiceNodeId,
  practiceImageId,
  practiceControls,
  onPracticeMessages,
  onPracticeQuote,
  autoSubmitSeed = false,
  libraryLayout = false,
  compactHeader = false,
  closeClassName,
  embeddedImages = [],
  file,
  additionalFiles = [],
  onAddFiles,
  onAttachLibraryFile,
  onClose,
  onPickSession,
  onRemoveFile,
  processingFiles,
  onIndexFile,
  onSendToFullChat,
  onRemoveEmbeddedImage,
  onClearSelection,
  onRemoveSelection,
  onLocateSelection,
  onSessionChange,
  questionSeed,
  selection,
  additionalSelections,
  sessionId,
  suggestions,
  workspaceId,
}: DocumentChatPanelProps) {
  useUiLocale();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [draft, setDraft] = useState("");
  const [localMessages, setLocalMessages] = useState<Message[]>([]);
  const [status, setStatus] = useState<ChatStatus>("ready");
  const abortRef = useRef<AbortController | null>(null);
  const activeMessageId = useRef<string | null>(null);
  const activeStreamSessionId = useRef("");
  const composerRef = useRef<HTMLTextAreaElement>(null);
  const createdSessionRef = useRef("");
  const submittedSeedRef = useRef("");
  const appliedSeedRef = useRef("");
  const sendRef = useRef<(content: string) => Promise<void>>(async () => undefined);
  const attachmentInputRef = useRef<HTMLInputElement>(null);
  const [previewImage, setPreviewImage] = useState<(typeof embeddedImages)[number] | null>(null);
  const [localEmbeddedImages, setLocalEmbeddedImages] = useState<Array<{ id: string; blob: Blob; filename: string; locator: Record<string, unknown> }>>([]);
  const [localUploadedFiles, setLocalUploadedFiles] = useState<FileRecord[]>([]);
  const [uploadingAttachment, setUploadingAttachment] = useState(false);
  const [pendingStickers, setPendingStickers] = useState<Sticker[]>([]);
  const [scrollButtonHost, setScrollButtonHost] = useState<HTMLDivElement | null>(null);
  const sendInFlightRef = useRef(false);
  const [selectedProviderId, setSelectedProviderId] = useState(
    () => getSessionComposerPrefs(sessionId).providerId ?? "",
  );
  const [selectedModelId, setSelectedModelId] = useState(
    () => getSessionComposerPrefs(sessionId).modelId ?? "",
  );
  const [responseMode, setResponseMode] = useState<ResponseMode>(
    () => practice ? "agentic" : getSessionComposerPrefs(sessionId).responseMode,
  );
  const [thinkingMode, setThinkingMode] = useState<ThinkingMode>(
    () => getSessionComposerPrefs(sessionId).thinkingMode,
  );
  const [modelSearch, setModelSearch] = useState("");
  /** 响应与模型菜单是否展开：展开时胶囊显示「思考强度」，收起时显示当前档位。 */
  const [modeMenuOpen, setModeMenuOpen] = useState(false);

  const providers = useQuery({ queryKey: workspaceQueryKey(workspaceId, "providers"), queryFn: listProviders });
  const sessions = useSessionDetail(workspaceId, sessionId);
  const history = useQuery({
    queryKey: workspaceQueryKey(workspaceId, "messages", sessionId),
    queryFn: () => listSessionMessages(sessionId, { limit: 50, compact: false }),
    enabled: Boolean(sessionId),
    gcTime: 15_000,
  });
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
  const providerModelQueries = useQueries({
    queries: modelProviders.map((provider) => ({
      queryKey: workspaceQueryKey(workspaceId, "provider-models", provider.id),
      queryFn: () => discoverProviderModels(provider.id, { cachedOnly: true }),
      retry: false,
    })),
  });
  const activeProvider =
    modelProviders.find((provider) => provider.id === selectedProviderId) ??
    modelProviders[0];
  const activeProviderIndex = modelProviders.findIndex(
    (provider) => provider.id === activeProvider?.id,
  );
  const discoveredModels =
    activeProviderIndex >= 0
      ? providerModelQueries[activeProviderIndex]
      : undefined;
  const modelOptions = useMemo(
    () => providerModelOptions(activeProvider, discoveredModels?.data?.models),
    [activeProvider, discoveredModels?.data?.models],
  );
  const selectedModel =
    modelOptions.find((model) => model.id === selectedModelId) ?? modelOptions[0];
  const supportsAgentMode = modelSupportsAgent(activeProvider, selectedModel);
  const effectiveAgentMode = responseMode === "agentic" && supportsAgentMode;
  const modelGroups = useMemo(
    () => buildModelSelectorGroups(modelProviders, providerModelQueries),
    [modelProviders, providerModelQueries],
  );
  const thinkingModes = useMemo(
    () =>
      capabilityThinkingModes(
        selectedModel?.capabilities?.reasoning_efforts ??
          activeProvider?.capabilities.reasoning_efforts ??
          (activeProvider && isDeepSeekProvider(activeProvider)
            ? ["low", "high", "max"]
            : undefined),
      ),
    [activeProvider, selectedModel?.capabilities?.reasoning_efforts],
  );
  const thinkingRequired =
    selectedModel?.capabilities?.thinking_required === true;
  const activeSession = sessions.data;
  const allEmbeddedImages = useMemo(
    () => [...embeddedImages, ...localEmbeddedImages],
    [embeddedImages, localEmbeddedImages],
  );
  const referencedFiles = useMemo(() => {
    const seen = new Set<string>();
    const result: FileRecord[] = [];
    for (const item of [file, ...additionalFiles, ...localUploadedFiles]) {
      if (!item || seen.has(item.id)) continue;
      seen.add(item.id);
      result.push(item);
    }
    return result;
  }, [additionalFiles, file, localUploadedFiles]);
  const visibleFileChips = libraryLayout && referencedFiles.length <= 1 ? [] : referencedFiles;
  function processingNotice(item: FileRecord) {
    if (processingFiles?.has(item.id) || ["queued", "running", "processing", "parsing"].includes(item.parse_status)) {
      return { message: "资料正在处理，请稍候", action: undefined };
    }
    if (item.parse_status === "processor_required") return { message: "暂时无法处理此资料", action: "查看详情" };
    if (item.parse_status === "not_requested") return { message: "请先处理资料", action: "开始处理" };
    return { message: "资料处理失败", action: "重新处理" };
  }
  function showProcessingNotice(item: FileRecord) {
    const { message, action } = processingNotice(item);
    if (!action) return toast.info(message);
    toast.error(message, {
      action: onIndexFile ? { label: action, onClick: () => onIndexFile(item) } : undefined,
    });
  }
  const needsIndex = practice && effectiveAgentMode ? undefined : referencedFiles.find((item) => item.parse_status !== "indexed" && requiresLearningIndex(item.original_name, item.mime_type, item.parse_capability));
  const notice = needsIndex && processingNotice(needsIndex);
  const messages = useMemo(
    () => [...(history.data ?? []), ...localMessages],
    [history.data, localMessages],
  );
  useEffect(() => { onPracticeMessages?.(messages); }, [messages, onPracticeMessages]);
  const conversationTitle = practice ? (practice.mode === "tutor" ? "问学伴" : practice.mode === "scan" ? "扫描整理" : "学伴出题") : `阅读 ${file?.original_name ?? "资料"}`;

  // Adopt the session's persisted composer prefs so panel and full chat page agree.
  useEffect(() => {
    if (!sessionId) return;
    const stored = getSessionComposerPrefs(sessionId);
    if (!stored.providerId && !stored.modelId) return;
    if (stored.providerId) setSelectedProviderId(stored.providerId);
    if (stored.modelId) setSelectedModelId(stored.modelId);
    setResponseMode(stored.responseMode);
    setThinkingMode(stored.thinkingMode);
  }, [sessionId]);

  useEffect(() => {
    if (providers.isPending) return;
    setSelectedProviderId((current) =>
      modelProviders.some((provider) => provider.id === current)
        ? current
        : (modelProviders[0]?.id ?? ""),
    );
  }, [modelProviders, providers.isPending]);

  useEffect(() => {
    if (providers.isPending || discoveredModels?.isPending) return;
    setSelectedModelId((current) =>
      modelOptions.some((model) => model.id === current)
        ? current
        : (modelOptions[0]?.id ?? ""),
    );
  }, [modelOptions, providers.isPending, discoveredModels?.isPending]);

  useEffect(() => {
    if (!activeProvider || providers.isPending || discoveredModels?.isPending) return;
    const migrated = migrateThinkingPreference(sessionId, activeProvider.id, selectedModel?.id, selectedModel?.capabilities, thinkingMode);
    if (migrated !== thinkingMode) { setThinkingMode(migrated); return; }
    setThinkingMode((current) => {
      if (responseMode === "fast" && !thinkingRequired) return "off";
      if (current === "off") {
        return thinkingRequired && thinkingModes.length
          ? (thinkingModes.includes("medium") ? "medium" : thinkingModes[0])
          : current;
      }
      return thinkingModes.includes(current)
        ? current
        : (thinkingModes[0] ?? "off");
    });
  }, [activeProvider, responseMode, thinkingModes, thinkingRequired, providers.isPending, discoveredModels?.isPending, sessionId, selectedModel?.id, selectedModel?.capabilities, thinkingMode]);

  function persistComposerPrefs(
    targetSessionId: string,
    overrides: {
      providerId?: string;
      modelId?: string;
      responseMode?: ResponseMode;
      thinkingMode?: ThinkingMode;
    } = {},
  ) {
    if (!targetSessionId) return;
    setSessionComposerPrefs(targetSessionId, {
      providerId: overrides.providerId ?? activeProvider?.id,
      modelId: overrides.modelId ?? selectedModel?.id,
      responseMode: overrides.responseMode ?? responseMode,
      thinkingMode: overrides.thinkingMode ?? thinkingMode,
    });
  }

  /** 极速：清空思考力度；智能体：力度缺失时补一个可用档位。 */
  function setMode(mode: ResponseMode) {
    setResponseMode(mode);
    if (mode === "fast") {
      setThinkingMode("off");
      if (sessionId) {
        persistComposerPrefs(sessionId, { responseMode: "fast", thinkingMode: "off" });
      }
      return;
    }
    const nextThinking =
      thinkingMode === "off" && thinkingModes.length
        ? thinkingModes.includes("medium")
          ? "medium"
          : thinkingModes[0]!
        : thinkingMode;
    setThinkingMode(nextThinking);
    if (sessionId) {
      persistComposerPrefs(sessionId, {
        responseMode: mode,
        thinkingMode: nextThinking,
      });
    }
  }

  function handleThinkingChange(nextThinking: ThinkingMode) {
    setThinkingMode(nextThinking);
    if (sessionId) {
      persistComposerPrefs(sessionId, { thinkingMode: nextThinking });
    }
  }

  const questionSeedId = questionSeed?.id;
  useEffect(() => {
    if (!selection) return;
    if (!libraryLayout && (questionSeedId === undefined || questionSeedId === appliedSeedRef.current)) setDraft((current) =>
      current.trim()
        ? current
        : translateUi("请解释这段内容：{v0}", "Explain this passage: {v0}", { v0: String(selection.selected_text.slice(0, 600)) }),
    );
    const frame = requestAnimationFrame(() => composerRef.current?.focus({ preventScroll: true }));
    return () => cancelAnimationFrame(frame);
  }, [libraryLayout, selection, questionSeedId]);

  useEffect(() => {
    if (!questionSeed?.text.trim()) return;
    if (appliedSeedRef.current !== questionSeed.id) {
      appliedSeedRef.current = questionSeed.id;
      const text = questionSeed.text.trim();
      setDraft((current) => questionSeed.insertMode === "append" && current.trim() ? `${current}\n\n${text}` : text);
      requestAnimationFrame(() => composerRef.current?.focus());
    }
    if (
      autoSubmitSeed &&
      activeProvider &&
      history.isSuccess &&
      submittedSeedRef.current !== questionSeed.id
    ) {
      submittedSeedRef.current = questionSeed.id;
      void sendRef.current(questionSeed.text.trim());
    }
  }, [activeProvider, autoSubmitSeed, history.isSuccess, questionSeed]);

  useEffect(() => {
    if (!sessionId) {
      setLocalMessages([]);
      setStatus("ready");
      return;
    }
    if (createdSessionRef.current === sessionId) {
      createdSessionRef.current = "";
      return;
    }
    setLocalMessages([]);
    setStatus("ready");
  }, [sessionId]);

  useEffect(
    () => () => {
      abortRef.current?.abort();
    },
    [],
  );

  async function send(
    event?: FormEvent,
    contentOverride?: string,
    options?: {
      uiAction?: MessageCreateRequest["ui_action"];
      analysisOnly?: boolean;
    },
  ) {
    event?.preventDefault();
    if (sendInFlightRef.current) return;
    sendInFlightRef.current = true;
    try {
      await sendMessage(contentOverride, options);
    } finally {
      sendInFlightRef.current = false;
    }
  }

  async function sendMessage(
    contentOverride?: string,
    options?: { uiAction?: MessageCreateRequest["ui_action"]; analysisOnly?: boolean },
  ) {
    const question = contentOverride?.trim() || draft.trim();
    const stickers = contentOverride ? [] : pendingStickers;
    if ((!question && !stickers.length) || status === "submitted" || status === "streaming") return;
    const excerpts = additionalSelections?.map((item, index) =>
      ["原文片段 " + (index + 2) + " · " + item.locator_label, item.selected_text].join("\n")) ?? [];
    const content = [question, ...excerpts].join("\n\n");
    if (Array.from(content).length > 50_000) {
      toast.error("问题和引用超过 50,000 字符，请减少引用后重试。");
      return;
    }
    if (onSendToFullChat) {
      setStatus("submitted");
      try {
        await onSendToFullChat(content, {
          providerId: activeProvider?.id,
          modelId: selectedModel?.id,
          responseMode,
          thinkingMode,
        });
      } catch (error) {
        setStatus("error");
        toast.error(error instanceof Error ? error : "无法打开完整对话");
      }
      return;
    }
    if (!activeProvider) {
      toast.error("尚未配置可用模型", {
        action: { label: "去配置", onClick: () => navigate(`/w/${workspaceId}/settings/providers`) },
      });
      return;
    }
    // 智能体模式：沙箱不可用时降级提示，不阻断文档问答本身。
    if (effectiveAgentMode) {
      try {
        const readiness = await getAgentSandboxReadiness();
        if (!readiness.available) {
          const notice = runtimeUnavailableNotice(readiness);
          toast.message(notice.title, { description: notice.description });
        }
      } catch {
        toast.message(translateUi("无法检查智能体沙箱状态", "Unable to check agent sandbox status"), {
          description: translateUi("将继续发送；沙箱工具可能不可用。", "Sending will continue; sandbox tools may be unavailable."),
        });
      }
    }
    if (needsIndex && (!allEmbeddedImages.length || selection || referencedFiles.length > 1)) {
      showProcessingNotice(needsIndex);
      return;
    }

    let revisionId = selection?.document_revision_id;
    if (selection && !revisionId) {
      const fileId = selection.file_id;
      try {
        const revisions = await queryClient.fetchQuery({
          queryKey: ["document-revisions", fileId],
          queryFn: () => listDocumentRevisions(fileId),
        });
        revisionId = revisions[0]?.id;
      } catch {
        toast.error("无法读取文档版本，请重试。");
        return;
      }
      if (!revisionId) {
        const target = referencedFiles.find((item) => item.id === fileId) ?? file;
        if (target) showProcessingNotice(target);
        return;
      }
    }

    let targetSessionId = sessionId;
    if (!targetSessionId) {
      const created = await createSession({
        title: conversationTitle,
        memory_enabled: false,
      });
      targetSessionId = created.id;
      createdSessionRef.current = created.id;
      onSessionChange(created.id);
      queryClient.setQueryData<Session[]>(workspaceQueryKey(workspaceId, "sessions"), (current) => [
        created,
        ...(current ?? []).filter((item) => item.id !== created.id),
      ]);
    }
    persistComposerPrefs(targetSessionId);

    // Upload / reuse embedded images so the server can route native or vision.
    const imageFileIds: string[] = [];
    for (const image of allEmbeddedImages) {
      try {
        const digest = await hashFileSha256(image.blob);
        let record: FileRecord | null = null;
        if (digest) {
          try {
            record = await lookupFile({ name: image.filename, sha256: digest });
          } catch (error) {
            if (!(error instanceof ApiError && error.status === 404)) throw error;
          }
        }
        if (!record) {
          const asFile = new File([image.blob], image.filename, {
            type: image.blob.type || "image/png",
          });
          record = await uploadFile(asFile);
        }
        imageFileIds.push(record.id);
      } catch (error) {
        toast.error(
          error instanceof Error
            ? `图片附件失败：${error.message}`
            : "图片附件失败",
        );
        return;
      }
    }
    // Clear embedded images after successful upload / reuse.
    for (const image of [...embeddedImages]) {
      onRemoveEmbeddedImage?.(image.id);
    }
    setLocalEmbeddedImages([]);

    const documentSelection: DocumentSelectionContext | undefined = selection && revisionId
      ? {
          file_id: selection.file_id,
          document_revision_id: revisionId,
          chunk_id: selection.chunk_id,
          locator: selection.locator,
          selected_text: selection.selected_text,
          selected_text_hash: await sha256(selection.selected_text),
        }
      : undefined;
    const stamp = Date.now();
    const optimisticUser: Message = {
      id: `document-user-${stamp}`,
      workspace_id: workspaceId,
      session_id: targetSessionId,
      parent_message_id: null,
      role: "user",
      version: 1,
      status: "completed",
      content,
      parts: [
        ...stickers.map((sticker): MessagePart => ({
          id: `document-sticker-${sticker.id}-${stamp}`,
          type: "sticker",
          status: "completed",
          data: { sticker_id: sticker.id, asset_version: sticker.content_hash, alt: sticker.name },
        })),
        ...referencedFiles.map((item): MessagePart => ({
          id: `document-attachment-${item.id}-${stamp}`,
          type: "attachment",
          status: "completed",
          content: item.original_name,
          data: {
            file_id: item.id,
            filename: item.original_name,
            media_type: item.mime_type,
            mime_type: item.mime_type,
            parse_status: item.parse_status,
          },
        })),
        { id: `document-user-text-${stamp}`, type: "text", status: "completed", content },
        ...(documentSelection
          ? [{
              id: `document-selection-${stamp}`,
              type: "document_selection" as const,
              status: "completed" as const,
              content: documentSelection.selected_text,
              data: {
                ...documentSelection,
                filename: file?.original_name,
                locator_label: selection?.locator_label,
              },
            }]
          : []),
      ],
      provider_trace: {},
      created_at: new Date().toISOString(),
    };
    const optimisticAssistant: Message = {
      id: `document-assistant-${stamp}`,
      workspace_id: workspaceId,
      session_id: targetSessionId,
      parent_message_id: optimisticUser.id,
      role: "assistant",
      version: 1,
      status: "streaming",
      content: "",
      parts: [],
      provider_trace: {},
      created_at: new Date().toISOString(),
    };
    setLocalMessages((current) => [...current, optimisticUser, optimisticAssistant]);
    setDraft("");
    setPendingStickers([]);
    setStatus("submitted");

    const controller = new AbortController();
    abortRef.current = controller;
    activeStreamSessionId.current = targetSessionId;
    const fileIds = Array.from(
      new Set([
        ...(practiceImageId ? [practiceImageId] : []),
        ...referencedFiles.map((item) => item.id).filter(Boolean),
        ...imageFileIds,
      ]),
    );
    const request: MessageCreateRequest = {
      content,
      ...(practice ? { practice, node_ids: practiceNodeId ? [practiceNodeId] : [] } : {}),
      file_ids: fileIds,
      ...(stickers.length ? { sticker_ids: stickers.map((sticker) => sticker.id) } : {}),
      provider_id: activeProvider.id,
      model_id:
        selectedModel?.id ??
        (typeof activeProvider.capabilities.default_model === "string"
          ? activeProvider.capabilities.default_model
          : undefined),
      // Fast mode must be explicit: omitting the field makes the backend use a
      // model's configured default_thinking_mode (often "medium"), which
      // silently turns a 极速 document chat into a thinking request.
      thinking_mode:
        responseMode === "fast" && !thinkingRequired
          ? "off"
          : responseMode !== "fast" && thinkingModes.length
            ? thinkingMode
            : undefined,
      agent_mode: effectiveAgentMode,
      document_selection: documentSelection,
      ...(options?.uiAction ? { ui_action: options.uiAction } : {}),
      ...(options?.analysisOnly ? { analysis_only: true } : {}),
    };
    const idempotencyKey = `document-chat-${createUuid()}`;
    const seenEventIds = new Set<string>();
    let lastEventId: string | undefined;
    let completed = false;

    try {
      for (let attempt = 0; attempt < 3; attempt += 1) {
        let transientError: unknown;
        let terminalFailure = "";
        try {
          for await (const item of streamSessionMessage(targetSessionId, request, {
            signal: controller.signal,
            seenEventIds,
            headers: {
              "Idempotency-Key": idempotencyKey,
              ...(lastEventId ? { "Last-Event-ID": lastEventId } : {}),
            },
          })) {
            if (item.id) lastEventId = item.id;
            setStatus("streaming");
            const data = streamData(item.data);
            const type = streamEventType(data);
            if (typeof data.message_id === "string") activeMessageId.current = data.message_id;
            if (type === "message.completed") completed = true;
            if (type === "message.failed") {
              const eventPayload =
                typeof data.payload === "object" && data.payload !== null
                  ? (data.payload as Record<string, unknown>)
                  : {};
              const errorPayload =
                typeof eventPayload.error === "object" &&
                eventPayload.error !== null
                  ? (eventPayload.error as Record<string, unknown>)
                  : typeof data.error === "object" && data.error !== null
                    ? (data.error as Record<string, unknown>)
                    : null;
              const errorMessage =
                typeof errorPayload?.message === "string"
                  ? errorPayload.message
                  : null;
              terminalFailure = errorMessage
                ? translateUi("模型流在服务端失败：{v0}", "The model stream failed on the server: {v0}", { v0: String(errorMessage) })
                : "模型流在服务端失败。";
            }
            if (type === "message.cancelled") terminalFailure = translateUi("生成已取消。", "Generation canceled.");
            setLocalMessages((current) =>
              current.map((message) => {
                if (message.id !== optimisticAssistant.id) return message;
                const finalAnswer = finalAnswerUpdate(data);
                if (finalAnswer.deferred) return message;
                if (type === "message.completed") {
                  return {
                    ...message,
                    id: String(data.message_id ?? message.id),
                    status: "completed",
                    parts: finalAnswer.parts ?? message.parts,
                    provider_trace: (data.provider_trace ?? {}) as Record<string, unknown>,
                  };
                }
                if (type === "message.failed" || type === "message.cancelled") {
                  return {
                    ...message,
                    id: String(data.message_id ?? message.id),
                    status: type === "message.cancelled" ? "cancelled" : "failed",
                  };
                }
                if (type === "answer.started") {
                  // 后端 SSE envelope 把边界字段放在 payload 里（顶层只提升
                  // part/status/provider_trace），需从 payload 读取。
                  const answerPayload =
                    typeof data.payload === "object" && data.payload !== null
                      ? (data.payload as Record<string, unknown>)
                      : {};
                  return {
                    ...message,
                    finalAnswerStarted: {
                      finalPartId:
                        typeof answerPayload.final_part_id === "string"
                          ? answerPayload.final_part_id
                          : undefined,
                      boundarySequence:
                        typeof answerPayload.boundary_sequence === "number"
                          ? answerPayload.boundary_sequence
                          : undefined,
                      thinkingDurationMs:
                        typeof answerPayload.thinking_duration_ms === "number"
                          ? answerPayload.thinking_duration_ms
                          : undefined,
                    },
                  };
                }
                return isMessagePart(data.part)
                  ? { ...message, parts: appendPart(message.parts, data.part, type === "part.replaced") }
                  : message;
              }),
            );
          }
        } catch (error) {
          if (controller.signal.aborted) throw error;
          transientError = error;
        }
        if (completed) break;
        if (terminalFailure) throw new Error(terminalFailure);
        if (attempt === 2) throw transientError ?? new Error("消息流中断");
      }
      if (!completed) throw new Error(translateUi("回答意外中断，请重试", "The response was interrupted. Please try again."));
      await queryClient.invalidateQueries({ queryKey: workspaceQueryKey(workspaceId, "messages", targetSessionId) });
      setLocalMessages([]);
      setStatus("ready");
      activeMessageId.current = null;
      onClearSelection();
    } catch (error) {
      if (controller.signal.aborted) {
        setStatus("ready");
      } else {
        setStatus("error");
        setLocalMessages((current) =>
          current.map((message) =>
            message.id === optimisticAssistant.id
              ? {
                  ...message,
                  status: "failed",
                  parts: [
                    ...message.parts,
                    {
                      id: `document-error-${stamp}`,
                      type: "error",
                      status: "failed",
                      content: error instanceof Error ? error.message : "文档对话失败",
                    },
                  ],
                }
              : message,
          ),
        );
        toast.error(error instanceof Error ? error : "文档对话失败");
      }
    } finally {
      abortRef.current = null;
      activeMessageId.current = null;
      activeStreamSessionId.current = "";
    }
  }
  sendRef.current = (content) => send(undefined, content);

  async function stop() {
    const messageId = activeMessageId.current;
    const streamSessionId = activeStreamSessionId.current || sessionId;
    if (streamSessionId && messageId) {
      await cancelSessionMessage(streamSessionId, messageId).catch((error: Error) =>
        toast.error(error),
      );
    }
    abortRef.current?.abort();
    setStatus("ready");
  }

  async function expandToFullChat() {
    let targetSessionId = sessionId;
    if (!targetSessionId) {
      const created = await createSession({
        title: conversationTitle,
        memory_enabled: false,
      });
      targetSessionId = created.id;
      createdSessionRef.current = created.id;
      onSessionChange(created.id);
      queryClient.setQueryData<Session[]>(workspaceQueryKey(workspaceId, "sessions"), (current) => [
        created,
        ...(current ?? []).filter((item) => item.id !== created.id),
      ]);
    }
    persistComposerPrefs(targetSessionId);
    navigate(`/w/${workspaceId}/chat/${targetSessionId}`);
  }

  const unavailableSession = Boolean(
    sessionId && sessions.isSuccess && !activeSession,
  );
  const sessionClosed = activeSession?.status === "closed";
  const busy = status === "submitted" || status === "streaming";
  const composerDisabled = onSendToFullChat
    ? false
    : !activeProvider || sessionClosed || unavailableSession;
  const modelMenu = (
    <GenerationConfigMenu
      open={modeMenuOpen}
      onOpenChange={setModeMenuOpen}
      align="end"
      side="top"
      layout="submenu"
      contentClassName="chat-model-menu"
      groups={modelGroups}
      providerId={activeProvider?.id ?? ""}
      modelId={selectedModel?.id ?? ""}
      responseMode={responseMode}
      thinkingMode={thinkingMode}
      thinkingModes={thinkingModes}
      supportsAgent={supportsAgentMode}
      thinkingRequired={thinkingRequired}
      modelError={Boolean(discoveredModels?.isError)}
      onModelChange={(providerId, modelId) => {
        setSelectedProviderId(providerId);
        setSelectedModelId(modelId);
        if (sessionId) {
          persistComposerPrefs(sessionId, { providerId, modelId });
        }
      }}
      onModeChange={setMode}
      onThinkingChange={handleThinkingChange}
      onManageModels={() => {
        setModeMenuOpen(false);
        navigate(`/w/${workspaceId}/settings/providers`);
      }}
      onRefreshModels={() => void discoveredModels?.refetch()}
      modelSearch={modelSearch}
      onModelSearchChange={setModelSearch}
      trigger={
        <PromptInputButton
          aria-label={translateUi("选择响应模式、思考力度和模型", "Select response mode, reasoning effort and model")}
          className="chat-composer__mode"
          disabled={!modelProviders.length}
          title={
            selectedModel
              ? `${selectedModel.id} · ${thinkingLabels[thinkingMode]}`
              : translateUi("生成配置", "Generation settings")
          }
          type="button"
        >
          <span>
            {responseMode === "fast"
              ? translateUi("极速", "Fast")
              : thinkingLabels[thinkingMode]}
          </span>
          <ChevronDown aria-hidden="true" className="size-3.5" />
        </PromptInputButton>
      }
    />
  );

  const effectiveSuggestions = useMemo(() => {
    if (suggestions && suggestions.length > 0) return suggestions;
    if (!file) return [];
    return fileQuestionSuggestions(
      resolveFileCapabilities(file.original_name, file.mime_type, file.parse_capability),
    ).slice(0, 2);
  }, [file, suggestions]);

  const readingContext = selection ? <div className="max-h-40 shrink-0 overflow-auto" aria-label="阅读上下文">
        {[selection, ...(additionalSelections ?? [])].map((selection, index) => (
        <div key={index} className="flex gap-2 border-b bg-muted/35 px-3 py-2 text-[11px]">
          <FileText className="mt-0.5 size-3.5 flex-none text-primary" />
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2">
              <strong className="truncate">{selection.locator_label || "整文件上下文"}</strong>
              <span className="text-muted-foreground">
                {index === 0 && selection.chunk_id ? "发送时校验" : "原文片段"}
              </span>
            </div>
            <p className="mt-1 line-clamp-3 leading-4 text-muted-foreground">
              {selection.selected_text}
            </p>
            {onLocateSelection && typeof selection.locator.page === "number" ? (
              <button type="button" className="mt-1 text-primary hover:underline" onClick={() => onLocateSelection(selection)}>定位原文</button>
            ) : null}
          </div>
          <Button aria-label="移除原文引用" onClick={() => onRemoveSelection ? onRemoveSelection(selection) : onClearSelection()} size="icon-xs" variant="ghost">
            <X className="size-3" />
          </Button>
        </div>
        ))}
      </div> : null;

  async function attachLocalFiles(selected: FileList | File[]) {
    const items = Array.from(selected);
    if (!items.length) return;
    const imageItems: typeof localEmbeddedImages = [];
    const documentItems: File[] = [];
    for (const item of items) {
      if (item.type.startsWith("image/") && !practice) {
        imageItems.push({
          id: `local-img-${createUuid()}`,
          blob: item,
          filename: item.name || "pasted-image.png",
          locator: { source: "local_attachment" },
        });
      } else {
        documentItems.push(item);
      }
    }
    if (imageItems.length) {
      setLocalEmbeddedImages((current) => [...current, ...imageItems]);
      requestAnimationFrame(() => composerRef.current?.focus({ preventScroll: true }));
    }
    if (!documentItems.length) return;
    setUploadingAttachment(true);
    try {
      for (const doc of documentItems) {
        const record = await uploadFile(doc, { source: "library_upload" });
        if (onAttachLibraryFile) {
          onAttachLibraryFile(record);
        } else {
          setLocalUploadedFiles((current) =>
            current.some((item) => item.id === record.id) ? current : [...current, record],
          );
        }
      }
      await queryClient.invalidateQueries({ queryKey: workspaceQueryKey(workspaceId, "files") });
      toast.success(`已添加 ${documentItems.length} 个文件到对话`);
    } catch (error) {
      toast.error(error instanceof Error ? error : "添加附件失败", { errorSummary: "添加附件失败" });
    } finally {
      setUploadingAttachment(false);
    }
  }

  function handleNewConversation() {
    const hadPendingInput = Boolean(
      draft.trim() || localEmbeddedImages.length || localUploadedFiles.length || pendingStickers.length || selection,
    );
    setDraft("");
    setLocalEmbeddedImages([]);
    setLocalUploadedFiles([]);
    setPendingStickers([]);
    setLocalMessages([]);
    setStatus("ready");
    if (selection) onClearSelection();
    if (sessionId) {
      onSessionChange("");
      toast.success(practice ? "已新建练习对话" : "已新建文档学习对话");
    } else if (hadPendingInput) {
      toast.success("已清空当前输入，开始新对话");
    } else {
      toast.info("当前已是新对话");
    }
    requestAnimationFrame(() => composerRef.current?.focus({ preventScroll: true }));
  }

  const fileChips = visibleFileChips.length ? (
          <div aria-label="引用的文件" className="flex max-h-20 flex-wrap items-center gap-1 overflow-auto px-2.5 pt-2">
            {visibleFileChips.map((item, index) => (
              <div className="inline-flex max-w-full items-center gap-1 rounded-md bg-muted/60 px-2 py-0.5 text-xs text-foreground" key={item.id}>
                <FileText className="size-3 shrink-0 text-muted-foreground" />
                <span className="truncate" title={item.original_name}>{item.original_name}</span>
                {(onRemoveFile || localUploadedFiles.some((uploaded) => uploaded.id === item.id)) && (practice || index > 0 || referencedFiles.length > 1) ? (
                  <button
                    aria-label={`移除 ${item.original_name}`}
                    className="inline-flex size-4 shrink-0 items-center justify-center rounded-sm text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                    onClick={() => {
                      if (localUploadedFiles.some((uploaded) => uploaded.id === item.id)) {
                        setLocalUploadedFiles((current) => current.filter((uploaded) => uploaded.id !== item.id));
                      } else {
                        onRemoveFile?.(item.id);
                      }
                    }}
                    type="button"
                  >
                    <X className="size-3" />
                  </button>
                ) : null}
              </div>
            ))}
          </div>
  ) : null;

  return (
    <section className="document-chat-panel chat-canvas-page rail-chat-surface flex h-full min-h-0 flex-col bg-background" aria-label={practice ? conversationTitle : "文档学习对话"}>
      {compactHeader ? (
        <header className="flex h-11 flex-none items-center gap-1.5 border-b px-3">
          {onPickSession ? (
            <button
              aria-label="切换关联会话"
              className="inline-flex min-w-0 flex-1 items-center gap-1 rounded-md py-1 text-left text-xs font-medium text-foreground transition-colors hover:text-foreground/80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              disabled={busy}
              onClick={onPickSession}
              title={activeSession?.title || "文档学习对话"}
              type="button"
            >
              <span className="truncate">{activeSession?.title || "文档学习对话"}</span>
              <ChevronDown aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
            </button>
          ) : (
            <h2 className="min-w-0 flex-1 truncate text-xs font-semibold">
              {practice ? conversationTitle : activeSession?.title || "文档学习对话"}
            </h2>
          )}
          <Button
            aria-label="在完整会话画布中打开"
            disabled={busy}
            onClick={() =>
              void expandToFullChat().catch((error: Error) => toast.error(error))
            }
            size="icon-xs"
            title="在完整会话画布中打开"
            variant="ghost"
          >
            <ExternalLink className="size-3.5" />
          </Button>
          <Button
            aria-label={practice ? "新建练习对话" : "新建文档学习对话"}
            disabled={busy}
            onClick={handleNewConversation}
            size="icon-xs"
            title={translateUi("新建对话", "New chat")}
            variant="ghost"
          >
            <Plus className="size-3.5" />
          </Button>
          {onClose ? (
            <Button
              aria-label="关闭文件对话"
              className={closeClassName}
              onClick={onClose}
              size="icon-xs"
              title="关闭对话"
              variant="ghost"
            >
              <X className="size-3.5" />
            </Button>
          ) : null}
        </header>
      ) : (
        <header className="flex h-12 flex-none items-center gap-2 border-b px-3">
          <MessageSquareText className="size-4" />
          <div className="min-w-0 flex-1">
            <h2 className="truncate text-xs font-semibold">{activeSession?.title || "文档学习对话"}</h2>
            <p className="truncate text-[10px] text-muted-foreground">
              {activeProvider ? `${activeProvider.display_name} · 已保存的对话` : translateUi("尚未配置对话模型", "No chat model configured")}
            </p>
          </div>
          <Button
            aria-label="在完整会话画布中打开"
            disabled={busy}
            onClick={() =>
              void expandToFullChat().catch((error: Error) => toast.error(error))
            }
            size="icon-xs"
            variant="ghost"
          >
            <ExternalLink className="size-3.5" />
          </Button>
          <Button
            aria-label="新建文档学习对话"
            disabled={busy}
            onClick={handleNewConversation}
            title={translateUi("新建对话", "New chat")}
            size="icon-xs"
            variant="ghost"
          >
            <Plus className="size-3.5" />
          </Button>
        </header>
      )}

      {!libraryLayout && readingContext}


      <Conversation className="right-rail-conversation__messages-shell">
        <PartUIStateProvider
          onLocalPartUIStateChange={(partId, uiState) =>
            setLocalMessages((current) =>
              patchMessagesUIState(current, partId, uiState),
            )
          }
          sessionId={sessionId}
          workspaceId={workspaceId}
        >
        <ConversationContent className="chat-messages-content rail-chat-messages" aria-live="polite">
          {history.isPending && sessionId ? (
            <div className="grid min-h-32 place-items-center">
              <LoaderCircle className="size-4 animate-spin" />
            </div>
          ) : null}
          {unavailableSession ? (
            <ConversationEmptyState
              description="该会话已删除、不可访问或不属于当前工作区。"
              icon={<MessageSquareText className="size-5" />}
              title="无法读取会话"
            >
              <Button onClick={() => onSessionChange("")} size="sm" variant="outline">开始新对话</Button>
            </ConversationEmptyState>
          ) : null}
          {!messages.length && !(history.isPending && Boolean(sessionId)) && !unavailableSession ? (
            <ConversationEmptyState className="min-h-56 px-5">
              <div className="text-primary">
                <MessageSquareText className="size-6" />
              </div>
              <div className="space-y-1">
                <h3 className="text-sm font-semibold text-foreground">{practice ? practice.mode === "tutor" ? "卡在哪一步了？" : practice.mode === "scan" ? "想整理哪些题？" : "今天想练什么？" : "一起阅读这份资料"}</h3>
                {!practice && <p className="text-xs text-muted-foreground">
                  可以针对当前资料中的任何内容提问。
                </p>}
              </div>
              {effectiveSuggestions.length ? (
                <div className="mt-2 flex w-full max-w-xs flex-col gap-2">
                  {effectiveSuggestions.map((suggestion) => (
                    <Button
                      className="h-auto justify-center whitespace-normal rounded-lg py-2 text-center text-xs font-normal"
                      disabled={(!activeProvider && !onSendToFullChat) || busy || sessionClosed || unavailableSession}
                      key={suggestion}
                      onClick={() => void send(undefined, suggestion)}
                      variant="outline"
                    >
                      {suggestion}
                    </Button>
                  ))}
                </div>
              ) : null}
            </ConversationEmptyState>
          ) : null}
          {messages.map((message) => {
            const handleComponentAction = (action: {
              componentId: string;
              componentType: string;
              event: string;
              payload: Record<string, unknown>;
            }) => {
              if (action.componentType === "code_trainer") {
                if (
                  action.event !== "submit" ||
                  typeof action.payload.prompt !== "string" ||
                  action.payload.prompt.length > 50000
                ) {
                  return;
                }
                return send(undefined, action.payload.prompt, { analysisOnly: true });
              }
              if (action.componentType === "stream_ui") {
                if (
                  action.event !== "explain" &&
                  action.event !== "graph.node.explain" &&
                  action.event !== "document.block.explain"
                ) {
                  return;
                }
                const uiAction = {
                  part_id: action.componentId,
                  revision: Number(action.payload.revision),
                  action: action.event,
                  ...(typeof action.payload.node_id === "string"
                    ? { node_id: action.payload.node_id }
                    : {}),
                  ...(typeof action.payload.block_id === "string"
                    ? { block_id: action.payload.block_id }
                    : {}),
                  ...(action.payload.view_state && typeof action.payload.view_state === "object"
                    ? { view_state: action.payload.view_state as Record<string, unknown> }
                    : {}),
                } satisfies NonNullable<MessageCreateRequest["ui_action"]>;
                const userMessage =
                  typeof action.payload.userMessage === "string" &&
                  action.payload.userMessage.trim()
                    ? action.payload.userMessage.trim()
                    : uiAction.node_id
                      ? translateUi("请解释图谱节点「{v0}」及其关联。", "Explain the graph node “{v0}” and its relationships.", { v0: String(uiAction.node_id) })
                      : translateUi("请解释当前图表，分析其中的主要信息。", "Explain this chart and analyze its key information.");
                return send(undefined, userMessage, { uiAction });
              }
              if (action.componentType === "graph_update_proposal") {
                toast.message(translateUi("图谱变更请在主画布中审核", "Review graph changes in the main canvas"));
                return;
              }
              if (
                action.event !== "submit" &&
                action.event !== "create_plan" &&
                action.event !== "open_plan"
              ) {
                return;
              }
              if (
                action.event === "submit" &&
                typeof action.payload.summaryText === "string" &&
                action.payload.summaryText.trim()
              ) {
                void send(undefined, action.payload.summaryText.trim());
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
              if (!answer && action.componentType === "question_batch") {
                const answers = Array.isArray(action.payload.answers)
                  ? action.payload.answers
                  : [];
                answer = answers
                  .map((item, index) => {
                    const record =
                      item && typeof item === "object"
                        ? (item as Record<string, unknown>)
                        : {};
                    const prompt =
                      typeof record.prompt === "string" ? record.prompt : translateUi("问题 {v0}", "Question {v0}", { v0: String(index + 1) });
                    const value =
                      typeof record.labels === "string"
                        ? record.labels
                        : typeof record.value === "string"
                          ? record.value
                          : translateUi("（跳过）", "(Skipped)");
                    return `${index + 1}. ${prompt} → ${value}`;
                  })
                  .filter(Boolean)
                  .join("；");
              }
              if (!answer && action.componentType === "goal_draft_editor") {
                const draftPayload =
                  (action.payload.draft as Record<string, unknown> | undefined) ??
                  action.payload;
                answer = translateUi("请按我修改后的字段确认目标草稿：{v0}", "Confirm the goal draft using my edited fields: {v0}", { v0: String(JSON.stringify(draftPayload)) });
              }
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
              }
              if (action.event === "submit" && action.componentType !== "question_batch") {
                answer = translateUi("我的回答：{v0}", "My answer: {v0}", { v0: String(answer) });
              }
              void send(undefined, answer);
            };
            const renderPartAccessory = (part: MessagePart) => {
              const data = part.data;
              const locator = data?.locator;
              const localLocator = file && part.type === "document_selection" && data?.file_id === file.id &&
                locator && typeof locator === "object" && "page" in locator && typeof locator.page === "number"
                ? locator as Record<string, unknown> : null;
              return file && localLocator && onLocateSelection ? (
                <button type="button" className="self-start px-2 py-1 text-xs text-primary hover:underline" onClick={() => onLocateSelection({
                  file_id: file.id,
                  document_revision_id: String(data?.document_revision_id ?? ""),
                  chunk_id: typeof data?.chunk_id === "string" ? data.chunk_id : null,
                  locator: localLocator,
                  locator_label: String(data?.locator_label ?? ""),
                  selected_text: part.content ?? "",
                })}>定位原文</button>
              ) : null;
            };
            const quotes = practice && message.role === "assistant" ? message.parts.flatMap(part => {
              const output = part.data?.output as {practice_notes?: import("@/types/practice").BoardNotes} | undefined;
              return output?.practice_notes?.highlights ?? [];
            }) : [];
            return (<Fragment key={message.id}>
              <RailConversationMessage
                key={message.id}
                message={message}
                interactive={!busy}
                onAction={handleComponentAction}
                onOpenProviderSettings={() => navigate(`/w/${workspaceId}/settings/providers`)}
                renderPartAccessory={renderPartAccessory}
              />
              {!!quotes.length && <div className="pr-quotes">{quotes.map((mark,i) => <button key={i} className={`pr-${mark.color}`} onClick={() => onPracticeQuote?.(mark.quote)}>{mark.quote}</button>)}</div>}
            </Fragment>);
          })}
        </ConversationContent>
        </PartUIStateProvider>
        <ConversationScrollButton portalTarget={scrollButtonHost} />
      </Conversation>

      <RailConversationComposer
        workspaceId={workspaceId}
        value={draft}
        onChange={setDraft}
        onSubmit={(content) => void send(undefined, content)}
        onStop={() => void stop()}
        busy={busy}
        disabled={Boolean(composerDisabled || uploadingAttachment)}
        inputRef={composerRef}
        label="询问当前文档"
        placeholder={practice ? "说说你想问的…" : "询问这份资料中的内容…"}
        sendLabel="发送文档问题"
        controls={modelMenu}
        scrollButtonHostRef={setScrollButtonHost}
        hasAttachments={pendingStickers.length > 0}
        onSelectSticker={onSendToFullChat ? undefined : (sticker) => setPendingStickers((current) => current.some((item) => item.id === sticker.id) ? current : [...current, sticker])}
        onPaste={(event) => {
          const files = Array.from(event.clipboardData?.files ?? []);
          if (files.length) {
            event.preventDefault();
            void attachLocalFiles(files);
          }
        }}
        startControls={<>
          {onAddFiles ? (
            <PromptInputButton
              aria-label="添加其他资料到对话"
              disabled={busy || composerDisabled}
              onClick={onAddFiles}
              tooltip="添加其他资料到对话"
              type="button"
            ><Plus className="size-4" /></PromptInputButton>
          ) : null}
          <PromptInputButton
            aria-label="添加本地附件"
            disabled={uploadingAttachment || busy || composerDisabled}
            onClick={() => attachmentInputRef.current?.click()}
            tooltip="添加本地图片或文件"
            type="button"
          >{uploadingAttachment ? <LoaderCircle className="size-4 animate-spin" /> : <Paperclip className="size-4" />}</PromptInputButton>
        </>}
      >
        {libraryLayout && readingContext}
        {practiceControls}
        {practice && activeProvider && !effectiveAgentMode && <p className="pr-warning">当前仅文字对话。批注与组卷需要支持工具调用的智能体模式。</p>}
        {fileChips}
        <ComposerStickers stickers={pendingStickers} onRemove={(id) => setPendingStickers((current) => current.filter((item) => item.id !== id))} />
        <input
          aria-hidden="true"
          className="hidden"
          multiple
          onChange={(event) => {
            if (event.target.files?.length) void attachLocalFiles(event.target.files);
            event.currentTarget.value = "";
          }}
          ref={attachmentInputRef}
          type="file"
        />
        {!providers.isPending && !activeProvider ? (
          <div className="mb-2 flex items-center justify-between gap-2 text-[11px] text-amber-800">
            <span>尚未配置可用模型</span>
            <Button
              onClick={() => navigate(`/w/${workspaceId}/settings/providers`)}
              size="xs"
              type="button"
              variant="outline"
            >
              去配置
            </Button>
          </div>
        ) : null}
        {sessionClosed ? (
          <p className="mb-2 text-[11px] text-muted-foreground">该会话已结束。新建对话后可继续询问。</p>
        ) : null}
        {needsIndex && notice && (!allEmbeddedImages.length || selection || referencedFiles.length > 1) ? (
          <div role="status" className="mb-2 flex items-center gap-2 text-xs">
            <span>{notice.message}</span>
            {referencedFiles.length > 1 && <span className="min-w-0 truncate" title={needsIndex.original_name}>{needsIndex.original_name}</span>}
            {notice.action && onIndexFile && (
              <Button size="xs" type="button" variant="outline" onClick={() => onIndexFile(needsIndex)}>{notice.action}</Button>
            )}
          </div>
        ) : null}
        {allEmbeddedImages.length ? (
          <div className="document-chat-attachments" aria-label="待发送图片">
            {allEmbeddedImages.map((image) => (
              <div className="document-chat-attachment" key={image.id}>
                <button aria-label={translateUi("预览 {v0}", "Preview {v0}", { v0: String(image.filename) })} onClick={() => setPreviewImage(image)} type="button">
                  <EmbeddedImagePreview blob={image.blob} filename={image.filename} />
                  <span><strong>{image.filename}</strong><small>{image.id.startsWith("local-img-") ? "本地图片 · 待发送" : "源文件图片 · 待发送"}</small></span>
                </button>
                <Button aria-label={`移除 ${image.filename}`} onClick={() => {
                  if (image.id.startsWith("local-img-")) {
                    setLocalEmbeddedImages((current) => current.filter((item) => item.id !== image.id));
                  } else {
                    onRemoveEmbeddedImage?.(image.id);
                  }
                }} size="icon-xs" type="button" variant="ghost"><X /></Button>
              </div>
            ))}
          </div>
        ) : null}
      </RailConversationComposer>
      <Dialog onOpenChange={(open) => { if (!open) setPreviewImage(null); }} open={Boolean(previewImage)}>
        <DialogContent className="max-w-4xl">
          <DialogTitle className="truncate text-sm"><ImageIcon className="mr-2 inline size-4" />{previewImage?.filename}</DialogTitle>
          {previewImage ? <EmbeddedImagePreview blob={previewImage.blob} filename={previewImage.filename} /> : null}
        </DialogContent>
      </Dialog>
    </section>
  );
}
