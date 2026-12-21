import { tx as translateUi, useI18n as useUiLocale, getLocale as uiLocale } from '@/lib/i18n'
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ArrowUpRight,
  ChevronDown,
  Check,
  Download,
  FileArchive,
  FileSpreadsheet,
  FileText,
  FolderOpen,
  Image as ImageIcon,
  LoaderCircle,
  MessageCircle,
  Plus,
  Quote,
  RefreshCw,
  Search,
  X,
  Video,
} from "lucide-react";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type FormEvent,
  type SetStateAction,
} from "react";
import { useNavigate } from "react-router-dom";
import { toast } from '@/lib/notifications';

import {
  cancelSessionMessage,
  createSession,
  listSessionFiles,
  listSessionMessages,
  listSettings,
  retrySessionMessage,
  streamSessionMessage,
} from "@/api";
import {
  Conversation,
  ConversationContent,
  ConversationScrollButton,
} from "@/components/ai-elements/conversation";
import { useComposerField } from "./composer-session-state";
import type { Sticker } from "@/api/stickers";
import { ComposerStickers } from "@/components/chat/composer-stickers";
import { finalAnswerUpdate } from "./chat-message-parts";
import { useACPSession } from "@/features/acp/use-acp-session";
import { ACPSessionBar } from "@/features/acp/acp-session-bar";
import { ACPPermissionBanner } from "@/features/acp/acp-permission-banner";
import { ACPSlashMenu } from "@/features/acp/acp-slash-menu";
import { buildACPComposerRequest } from "@/features/acp/acp-composer-request";
import { RailConversationComposer, RailConversationMessage } from "./rail-conversation";
import { ConversationReferenceCard } from "./conversation-reference-card";
import { ProjectFileTree, getProjectTree } from "./project-file-tree";
import { DesktopFileExplorer } from './desktop-file-explorer';
import { SessionFileSortMenu, useSessionFileSort } from "./session-file-sort";
import { isNativeDesktop, useDesktopDeployment } from '@/lib/deployment-profile';
import { sessionFileKey as fileKey, sessionFilePath } from "@/lib/session-files";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { SessionFilePreview, downloadSessionFile } from "./session-file-preview";
import { useContextMenu } from "@/components/shared/context-menu";
import type { SessionFile } from "@/types/files";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  getSessionComposerPrefs,
} from "@/lib/session-composer-prefs";
import { useRailConversationModel } from "./use-rail-conversation-model";
import { TeachBackRail } from "./teach-back/teach-back-rail";
import {
  bindExplanationSession,
  buildSelectionExplainPrompt,
  ensureSelectionExplanationRecord,
  listSelectionExplanations,
  upsertSelectionExplanation,
  type SelectionExplainAction,
  type SelectionExplanationOpenDetail,
  type SelectionExplanationRecord,
} from "./selection-explanation";
import { createUuid } from "@/lib/uuid";
import { workspaceQueryKey } from "@/lib/query-keys";
import { getSession } from "@/api/session-browser";
import { ApiError } from "@/api/client";
import { useSessionDetail, useSessionPicker, sessionDetailKey, cacheCreatedSession } from "@/lib/session-queries";
import { PartUIStateProvider } from "@/lib/part-ui-state";
import { PreviewPauseScopeContext } from "@/lib/preview-pause-controller";

const ignorePreviewInteraction = () => {};
import { readChatThinkingChainDefault } from "@/lib/workspace-settings";
import { resolveFilePreviewKind, type FilePreviewKind } from "@/lib/file-preview";
import type {
  Message,
  MessageCreateRequest,
  MessagePart,
  Session,
  SessionMessageStreamData,
} from "@/types/sessions";
import type { TrustedComponentAction } from "@/components/chat/trusted-component-renderer";

function formatBytes(bytes: number) {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  let value = bytes;
  let index = 0;
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024;
    index += 1;
  }
  return `${value >= 10 || index === 0 ? Math.round(value) : value.toFixed(1)} ${units[index]}`;
}

function fileKind(filename: string, mimeType?: string): {
  label: string;
  Icon: typeof FileText;
  kind: FilePreviewKind;
} {
  const kind = resolveFilePreviewKind(filename, mimeType);
  if (kind === "image") return { label: translateUi("图片", "Images"), Icon: ImageIcon, kind };
  if (kind === "video") return { label: translateUi("视频", "Video"), Icon: Video, kind };
  if (kind === "spreadsheet") return { label: translateUi("表格", "Spreadsheet"), Icon: FileSpreadsheet, kind };
  if (kind === "pdf" || kind === "word" || kind === "rtf" || kind === "powerpoint" || kind === "text" || kind === "html") {
    return { label: kind === "powerpoint" ? translateUi("演示文稿", "Presentation") : kind === "html" ? translateUi("网页", "Web page") : translateUi("文档", "Document"), Icon: FileText, kind };
  }
  if (kind === "audio") return { label: translateUi("音频", "Audio"), Icon: FileText, kind };
  if (kind === "legacy-office") return { label: translateUi("旧版 Office", "Legacy Office file"), Icon: FileArchive, kind };
  return { label: translateUi("文件", "File"), Icon: FileText, kind };
}

function sessionKindLabel(kind: Session["session_kind"]) {
  if (kind === "side") return translateUi("侧边对话", "Side conversation");
  if (kind === "concept_branch") return translateUi("概念分支", "Concept branch");
  if (kind === "standalone") return translateUi("独立会话", "Independent conversation");
  return "主会话";
}

function isRailMessagePart(value: unknown): value is MessagePart {
  return Boolean(
    value &&
      typeof value === "object" &&
      typeof (value as MessagePart).id === "string" &&
      typeof (value as MessagePart).type === "string" &&
      typeof (value as MessagePart).status === "string",
  );
}

function appendRailPart(
  parts: MessagePart[],
  incoming: MessagePart,
  replaceData = false,
): MessagePart[] {
  const index = parts.findIndex((part) => part.id === incoming.id);
  if (index < 0) {
    return [
      ...parts,
      { ...incoming, content: incoming.content ?? incoming.content_delta ?? "" },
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

function railStreamData(value: SessionMessageStreamData): Record<string, unknown> {
  return typeof value === "object" && value !== null
    ? (value as Record<string, unknown>)
    : {};
}

function railStreamEventType(data: Record<string, unknown>) {
  return typeof data.type === "string"
    ? data.type
    : typeof data.event === "string"
      ? data.event
      : "";
}

function railStreamError(data: Record<string, unknown>): string {
  const eventPayload =
    typeof data.payload === "object" && data.payload !== null
      ? (data.payload as Record<string, unknown>)
      : {};
  const errorPayload =
    typeof eventPayload.error === "object" && eventPayload.error !== null
      ? (eventPayload.error as Record<string, unknown>)
      : typeof data.error === "object" && data.error !== null
        ? (data.error as Record<string, unknown>)
        : null;
  const message =
    typeof errorPayload?.message === "string"
      ? errorPayload.message
      : typeof eventPayload.message === "string"
        ? eventPayload.message
        : typeof data.message === "string"
          ? data.message
          : "";
  return message.trim() || translateUi("侧边会话生成失败", "Side conversation generation failed");
}

// Keep the original request on the optimistic message, in the same query cache
// as the failure bubble. This is client-only and never sent as message data.
type RailOptimisticMessage = Message & { railRetryRequest?: MessageCreateRequest };

type RailStreamHandle = {
  controller: AbortController;
  assistantId: string;
  messageId: string | null;
};

/**
 * A real, writable conversation surface for the right rail. It deliberately
 * uses the same stream endpoint and rich part renderer as the main canvas, so
 * markdown, reasoning/tool steps, citations, charts, cards and file artifacts
 * do not get reduced to a plain-text preview when shown in the split pane.
 */
export function SideConversationRail({
  focusSessionId,
  workspaceId,
  currentSessionId,
  selectionDetail,
  creationParentSessionId,
  onCloseSelection,
  workspaceTab,
}: {
  workspaceTab?: { title: string; visible: boolean; mainSessionId?: string; promote?: () => void; onTitle: (id: string, title: string) => void; onRunning: (running: boolean) => void };
  workspaceId: string;
  currentSessionId?: string;
  focusSessionId?: string;
  selectionDetail?: SelectionExplanationOpenDetail | null;
  creationParentSessionId?: string;
  onCloseSelection?: () => void;
}) {
  useUiLocale();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const settings = useQuery({ queryKey: workspaceQueryKey(workspaceId, "settings"), queryFn: listSettings, staleTime: 30_000 });
  const thinkingChainDefaultOpen = readChatThinkingChainDefault(settings.data);
  const composerRef = useRef<HTMLTextAreaElement | null>(null);
  const [scrollButtonHost, setScrollButtonHost] = useState<HTMLDivElement | null>(null);
  const streamHandlesRef = useRef<Map<string, RailStreamHandle>>(new Map());
  const mountedRef = useRef(true);
  const [legacyDraft, setLegacyDraft] = useState("");
  const tabRef = useRef(workspaceTab);
  tabRef.current = workspaceTab;
  const [draft, setDraft] = useComposerField(`${workspaceId}:${focusSessionId || selectionDetail?.recordId || "side"}`, "text", "");
  const inputDraft = workspaceTab ? draft : legacyDraft;
  const updateDraft = workspaceTab ? setDraft : setLegacyDraft;
  const [selection, setSelection] = useState<SelectionExplanationRecord | null>(() =>
    selectionDetail ? ensureSelectionExplanationRecord(selectionDetail, currentSessionId ?? selectionDetail.parentSessionId) : null,
  );
  const selectionInputRef = useRef({ detail: selectionDetail, parent: currentSessionId });
  const activeSelectionIdRef = useRef(selection?.id);
  activeSelectionIdRef.current = selection?.id;
  const creatingExplanationsRef = useRef(new Map<string, Promise<Session>>());
  const autoSubmittedRef = useRef(new Set<string>());

  useEffect(() => {
    const previous = selectionInputRef.current;
    selectionInputRef.current = { detail: selectionDetail, parent: currentSessionId };
    if (selectionDetail && (previous.detail !== selectionDetail || previous.parent !== currentSessionId)) {
      setSelection(ensureSelectionExplanationRecord(selectionDetail, currentSessionId ?? selectionDetail.parentSessionId));
      setLegacyDraft("");
    } else if (previous.parent !== currentSessionId) {
      setSelection(null);
      setLegacyDraft("");
    }
  }, [selectionDetail, currentSessionId]);
  const [streamingSessionIds, setStreamingSessionIds] = useState<Set<string>>(
    () => new Set(),
  );
  const [query, setQuery] = useState("");
  const [composingSearch, setComposingSearch] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  const sessions = useSessionPicker(workspaceId, query, pickerOpen, composingSearch);
  const currentSessionQuery = useSessionDetail(workspaceId, currentSessionId);
  const [selectedSessionId, setSelectedSessionId] = useState<string | undefined>(
    currentSessionId && currentSessionId !== "new" ? currentSessionId : undefined,
  );

  const visibleSessions = useMemo(() => {
    const normalized = query.trim().toLocaleLowerCase();
    return (sessions.data ?? [])
      .filter((session) => session.status !== "archived")
      .filter((session) => !normalized || session.title.toLocaleLowerCase().includes(normalized))
      .sort((left, right) => right.updated_at.localeCompare(left.updated_at));
  }, [query, sessions.data]);

  useEffect(() => {
    if (!sessions.data?.length) return;
    const availableSessions = sessions.data.filter(
      (session) => session.status !== "archived",
    );
    setSelectedSessionId((current) => {
      // Missing from a search page is not evidence that a session disappeared.
      if (current) return current;
      if (
        currentSessionId &&
        availableSessions.some((session) => session.id === currentSessionId)
      ) {
        return currentSessionId;
      }
      return availableSessions[0]?.id;
    });
  }, [currentSessionId, sessions.data]);

  useEffect(() => {
    if (focusSessionId) {
      setSelectedSessionId(focusSessionId);
      if (!selectionInputRef.current.detail) setSelection(null);
      setLegacyDraft("");
    }
  }, [focusSessionId]);

  const currentSession = currentSessionQuery.data;
  const parentSessionId =
    currentSession?.parent_session_id ??
    (currentSessionId && currentSessionId !== "new"
      ? currentSessionId
      : null);
  const activeSessionId = selection ? selection.explanationSessionId : selectedSessionId;
  const [pendingStickers, setPendingStickers] = useComposerField<Sticker[]>(`${workspaceId}:rail:${activeSessionId || selection?.id || "new"}`, "stickers", []);
  const selectedSessionQuery = useSessionDetail(workspaceId, activeSessionId);
  const selectedSession = selectedSessionQuery.data;
  const storedReference = selectedSession?.context_capsule?.side_reference;
  const initialSource = storedReference && typeof storedReference === "object" ? storedReference as Record<string, unknown> : undefined;
  const [referenceOverride, setReferenceOverride] = useComposerField(`${workspaceId}:${activeSessionId || "side-reference"}`, "sideReferenceSessionId", "");
  const sourceId = selection ? selection.parentSessionId : referenceOverride === "removed" ? "" : referenceOverride || (typeof initialSource?.session_id === "string" ? initialSource.session_id : "");
  const source = useSessionDetail(workspaceId, sourceId || undefined);
  const referenceMessages = useQuery({
    queryKey: workspaceQueryKey(workspaceId, "side-reference-messages", sourceId),
    queryFn: () => listSessionMessages(sourceId, { limit: 8 }),
    enabled: Boolean(sourceId && !selection && (workspaceTab?.visible ?? true)),
    staleTime: 10_000,
  });
  const excerpts = useMemo(() => (referenceMessages.data ?? []).filter(item =>
    item.session_id === sourceId && item.status === "completed" && (item.role === "user" || item.role === "assistant") && item.content?.trim(),
  ).slice(-6).map(item => {
    const text = Array.from(item.content.trim());
    return { id: item.id, role: item.role, text: text.length > 940 ? `${text.slice(0, 940).join("")}…` : item.content.trim() };
  }), [referenceMessages.data, sourceId]);
  const canAddReference = workspaceTab?.visible && workspaceTab.mainSessionId && workspaceTab.mainSessionId !== "new" && workspaceTab.mainSessionId !== activeSessionId;
  const referenceUnavailable = referenceMessages.isError || source.isError;
  useEffect(() => {
    if (selectedSession) tabRef.current?.onTitle(selectedSession.id, selectedSession.title || translateUi("新会话", "New chat"));
  }, [selectedSession?.id, selectedSession?.title]);
  const messages = useQuery({
    // Keep the same cache key as the main canvas. A message sent from the
    // split pane is therefore immediately available when that session is
    // opened in the full canvas.
    queryKey: workspaceQueryKey(workspaceId, "messages", activeSessionId),
    queryFn: () => listSessionMessages(activeSessionId!, { compact: false }),
    enabled: Boolean(activeSessionId),
    staleTime: 10_000,
    // Switching the common surface must retain an in-flight conversation.
    gcTime: 15 * 60_000,
  });

  const messageKey = useCallback(
    (sessionId: string) => workspaceQueryKey(workspaceId, "messages", sessionId),
    [workspaceId],
  );
  const patchMessages = useCallback(
    (sessionId: string, update: (messages: Message[]) => Message[]) => {
      queryClient.setQueryData<Message[]>(messageKey(sessionId), (current) =>
        update(current ?? []),
      );
    },
    [messageKey, queryClient],
  );
  const setStreaming = useCallback((sessionId: string, active: boolean) => {
    tabRef.current?.onRunning(active);
    setStreamingSessionIds((current) => {
      const next = new Set(current);
      if (active) next.add(sessionId);
      else next.delete(sessionId);
      return next;
    });
  }, []);

  const createSideSession = useMutation({
    mutationFn: () =>
      createSession({
        title: translateUi("侧边对话", "Side conversation"),
        session_kind: "side",
        parent_session_id: parentSessionId,
      }),
    onSuccess: (session) => {
      queryClient.setQueryData<Session[]>(
        workspaceQueryKey(workspaceId, "sessions"),
        (current) => [
          session,
          ...(current ?? []).filter((item) => item.id !== session.id),
        ],
      );
      cacheCreatedSession(queryClient, workspaceId, session);
      queryClient.setQueryData<Message[]>(messageKey(session.id), []);
      setSelection(null);
      onCloseSelection?.();
      setSelectedSessionId(session.id);
      setLegacyDraft("");
      requestAnimationFrame(() => composerRef.current?.focus());
      toast.success(translateUi("已创建侧边会话，可以直接问答", "Side conversation created. You can start chatting"));
    },
    onError: (error) => toast.error(error instanceof Error ? error : translateUi("创建侧边对话失败", "Failed to create side conversation")),
  });

  const acpSessionIdRef = useRef<string | undefined>(activeSessionId);
  acpSessionIdRef.current = activeSessionId;
  const setRailACPMessages = useCallback<Dispatch<SetStateAction<Message[]>>>(
    (updater) => {
      const targetId = acpSessionIdRef.current;
      if (!targetId) return;
      patchMessages(targetId, (current) =>
        typeof updater === "function" ? updater(current) : updater,
      );
    },
    [patchMessages],
  );
  const ensureExplanationSessionRef = useRef<((record: SelectionExplanationRecord) => Promise<Session>) | null>(null);
  const ensureRailACPSessionId = useCallback(async () => {
    if (activeSessionId) return activeSessionId;
    if (selection && ensureExplanationSessionRef.current) {
      const created = await ensureExplanationSessionRef.current(selection);
      acpSessionIdRef.current = created.id;
      return created.id;
    }
    const created = await createSideSession.mutateAsync();
    acpSessionIdRef.current = created.id;
    return created.id;
  }, [activeSessionId, createSideSession, selection]);
  const acpSession = useACPSession({
    workspaceId,
    sessionId: activeSessionId,
    ensureSessionId: ensureRailACPSessionId,
    setLocalMessages: setRailACPMessages,
    onTurnFinished: (targetSessionId) => {
      void queryClient.invalidateQueries({ queryKey: messageKey(targetSessionId) });
    },
    onSessionTitleUpdated: (targetSessionId, title) => {
      tabRef.current?.onTitle(targetSessionId, title);
    },
  });
  const { canSend, pending: modelsPending, control: modelControl, persistComposerPrefs, requestPreferences } =
    useRailConversationModel(workspaceId, activeSessionId || currentSessionId || "", activeSessionId, (selectedSession ?? currentSession)?.model_snapshot, {
      groups: acpSession.modelGroups,
      providerId: acpSession.binding ? 'acp:' + acpSession.binding.acp_agent_id : '',
      modelId: acpSession.selectedModelId,
      active: acpSession.isActive,
      busy: acpSession.attaching || acpSession.detaching || acpSession.isStreaming,
      onSelect: async (providerId, modelId) => {
        if (providerId.startsWith('acp:')) {
          await acpSession.selectModel(providerId.slice(4), modelId);
          return false;
        }
        return !acpSession.isActive || acpSession.detach();
      },
      extraContent: acpSession.isActive ? <ACPSessionBar
        agents={acpSession.approvedAgents} binding={acpSession.binding}
        showEngine={false} showModel={false}
        isStreaming={acpSession.isStreaming} attaching={acpSession.attaching}
        error={null} onSelectAgent={() => {}} onDetach={() => {}}
        onUpdateConfig={(patch) => void acpSession.updateConfig(patch)}
        onChangeCwd={(cwd) => { if (acpSession.binding) void acpSession.attach(acpSession.binding.acp_agent_id, cwd) }}
        onCancel={() => void acpSession.cancel()}
      /> : undefined,
    });

  const ensureExplanationSession = useCallback(async (record: SelectionExplanationRecord): Promise<Session> => {
    if (record.explanationSessionId) {
      try {
        return await queryClient.fetchQuery({ queryKey: sessionDetailKey(workspaceId, record.explanationSessionId),
          queryFn: ({ signal }) => getSession(record.explanationSessionId!, { signal }), staleTime: 30_000 });
      } catch (error) {
        if (!(error instanceof ApiError) || error.status !== 404) throw error;
      }
    }
    let pending = creatingExplanationsRef.current.get(record.id);
    if (!pending) {
      const titleSeed = record.selectedText.replace(/\s+/gu, " ").slice(0, 24);
      pending = createSession({
        title: translateUi("划词解释 · {v0}", "Text explanation · {v0}", { v0: String(titleSeed || translateUi("选区", "Selection")) }),
        memory_enabled: false,
        session_kind: "side",
        parent_session_id: creationParentSessionId ?? parentSessionId,
        project_id: currentSession?.project_id,
      });
      creatingExplanationsRef.current.set(record.id, pending);
    }
    try {
      const session = await pending;
      persistComposerPrefs(session.id);
      const bound = bindExplanationSession(record.parentSessionId, record.id, session.id);
      queryClient.setQueryData<Session[]>(workspaceQueryKey(workspaceId, "sessions"), (current) => [
        session, ...(current ?? []).filter((item) => item.id !== session.id),
      ]);
      if (queryClient.getQueryData(messageKey(session.id)) === undefined) {
        cacheCreatedSession(queryClient, workspaceId, session);
      queryClient.setQueryData<Message[]>(messageKey(session.id), []);
      }
      if (activeSelectionIdRef.current === record.id) {
        setSelection(bound ?? { ...record, explanationSessionId: session.id });
        setSelectedSessionId(session.id);
      }
      return session;
    } finally {
      creatingExplanationsRef.current.delete(record.id);
    }
  }, [sessions.data, creationParentSessionId, parentSessionId, currentSession?.project_id, persistComposerPrefs, queryClient, workspaceId, messageKey, uiLocale()]);
  ensureExplanationSessionRef.current = ensureExplanationSession;

  const send = useCallback(
    async (
      event?: FormEvent,
      contentOverride?: string,
      options?: {
        uiAction?: MessageCreateRequest["ui_action"];
        fileIds?: string[];
        analysisOnly?: boolean;
      },
      retry?: { assistant: RailOptimisticMessage; request: MessageCreateRequest },
    ) => {
      event?.preventDefault();
      if (acpSession.attaching || acpSession.detaching) return;
      const content = (retry?.request.content ?? contentOverride ?? inputDraft).trim();
      const stickers = !retry && contentOverride === undefined ? pendingStickers : [];
      const hasStickers = retry ? Boolean(retry.request.sticker_ids?.length) : stickers.length > 0;
      if (acpSession.isActive && !retry) {
        if (selectedSession?.status === "closed" || acpSession.isStreaming) return;
        const acpRequest = buildACPComposerRequest({
          text: content,
          fileCount: options?.fileIds?.length ?? 0,
          stickerCount: stickers.length,
        });
        if (!acpRequest.ok) {
          toast.error(acpRequest.message);
          return;
        }
        acpSessionIdRef.current = acpSession.binding?.chat_session_id ?? activeSessionId;
        if (contentOverride === undefined) {
          updateDraft("");
          setPendingStickers([]);
        }
        await acpSession.sendPrompt(acpRequest.content);
        return;
      }
      if ((!content && !hasStickers) || !canSend || selectedSession?.status === "closed") return;
      let targetSession = selectedSession;
      if (!targetSession && selection && !selection.explanationSessionId) {
        try {
          targetSession = await ensureExplanationSession(selection);
        } catch (error) {
          toast.error(error instanceof Error ? error : translateUi("创建解释会话失败", "Failed to create explanation conversation"));
          return;
        }
      }
      if (!mountedRef.current || !targetSession || streamHandlesRef.current.has(targetSession.id)) return;
      const sessionId = targetSession.id;
      if (retry) {
        if (retry.assistant.session_id !== sessionId || retry.assistant.workspace_id !== workspaceId) return;
      } else if (sourceId && !selection && referenceUnavailable) {
        return;
      }
      persistComposerPrefs(sessionId);
      const stamp = Date.now();
      const userId = `rail-user-${stamp}-${createUuid()}`;
      const assistantId = retry?.assistant.id ?? `rail-assistant-${stamp}-${createUuid()}`;
      const user: Message = {
        id: userId,
        workspace_id: workspaceId,
        session_id: sessionId,
        parent_message_id: null,
        role: "user",
        version: 1,
        status: "completed",
        content,
        parts: [
          {
            id: `${userId}-text`,
            type: "text",
            status: "completed",
            content,
          },
        ],
        provider_trace: {},
        created_at: new Date().toISOString(),
      };
      if (selection) {
        user.parts.push({
          id: `${userId}-quote`, type: "selection_quote", status: "completed", content: selection.selectedText,
          data: { source_role: "assistant", source_message_id: selection.sourceMessageId,
            parent_session_id: selection.parentSessionId, action: selection.action },
        });
      }
      user.parts.push(...stickers.map(sticker => ({
        id: `${userId}-sticker-${sticker.id}`, type: "sticker" as const, status: "completed" as const,
        data: { sticker_id: sticker.id, asset_version: sticker.content_hash, alt: sticker.name },
      })));
      const assistant: RailOptimisticMessage = {
        id: assistantId,
        workspace_id: workspaceId,
        session_id: sessionId,
        parent_message_id: retry ? retry.assistant.parent_message_id : userId,
        role: "assistant",
        version: 1,
        status: "streaming",
        content: "",
        parts: [
          {
            id: `${assistantId}-ack`,
            type: "acknowledgement",
            status: "pending",
            content: "",
          },
        ],
        provider_trace: {},
        created_at: retry?.assistant.created_at ?? new Date().toISOString(),
      };

      const prefs = getSessionComposerPrefs(sessionId);
      const searchRoute = selection ? "disabled" : prefs.searchRoute;
      const request: MessageCreateRequest = retry ? structuredClone(retry.request) : {
        content,
        ...(stickers.length ? { sticker_ids: stickers.map(sticker => sticker.id) } : {}),
        generation_mode: "text",
        ...requestPreferences,
        search_route: searchRoute,
        web_search: searchRoute !== "disabled",
        graph_action: "none",
        ...(sourceId && !selection && excerpts.length ? { conversation_reference: { session_id: sourceId, message_ids: excerpts.map(item => item.id) } } : {}),
        ...(options?.uiAction ? { ui_action: options.uiAction } : {}),
        ...(options?.fileIds?.length ? { file_ids: options.fileIds } : {}),
        ...(options?.analysisOnly ? { analysis_only: true } : {}),
      };
      assistant.railRetryRequest = structuredClone(request);
      // Replace the failed bubble in place and leave its original user message
      // and the current composer draft alone.
      patchMessages(sessionId, (current) =>
        retry ? current.map((message) => message.id === assistantId ? assistant : message)
          : [...current, user, assistant],
      );
      if (!retry && contentOverride === undefined) {
        updateDraft("");
        setPendingStickers([]);
      }

      const controller = new AbortController();
      const handle: RailStreamHandle = {
        controller,
        assistantId,
        messageId: null,
      };
      streamHandlesRef.current.set(sessionId, handle);
      setStreaming(sessionId, true);
      const seenEventIds = new Set<string>();
      const idempotencyKey = `rail-chat-${createUuid()}`;
      let lastEventId: string | undefined;
      let completed = false;
      let terminalFailure = "";

      const patchAssistant = (update: (message: Message) => Message) => {
        patchMessages(sessionId, (current) =>
          current.map((message) =>
            message.id === assistantId ? update(message) : message,
          ),
        );
      };

      try {
        for (let attempt = 0; attempt < 3 && !completed; attempt += 1) {
          let transientError: unknown;
          try {
            for await (const item of streamSessionMessage(sessionId, request, {
              signal: controller.signal,
              seenEventIds,
              headers: {
                "Idempotency-Key": idempotencyKey,
                ...(lastEventId ? { "Last-Event-ID": lastEventId } : {}),
              },
            })) {
              if (item.id) lastEventId = item.id;
              const data = railStreamData(item.data);
              const type = railStreamEventType(data);
              if (typeof data.message_id === "string") {
                handle.messageId = data.message_id;
              }
              const finalAnswer = finalAnswerUpdate(data);
              if (finalAnswer.deferred) continue;
              if (type === "message.completed") {
                completed = true;
                patchAssistant((message) => ({
                  ...message,
                  status: "completed",
                  parts: finalAnswer.parts ?? message.parts,
                  provider_trace:
                    (data.provider_trace as Record<string, unknown> | undefined) ??
                    message.provider_trace,
                }));
              } else if (type === "message.failed") {
                terminalFailure = railStreamError(data);
                patchAssistant((message) => ({
                  ...message,
                  status: "failed",
                }));
              } else if (type === "message.cancelled" || type === "message.interrupted") {
                terminalFailure = translateUi("生成已取消", "Generation canceled");
                patchAssistant((message) => ({ ...message, status: "failed" }));
              } else if (type === "answer.started") {
                const answerPayload =
                  typeof data.payload === "object" && data.payload !== null
                    ? (data.payload as Record<string, unknown>)
                    : data;
                patchAssistant((message) => ({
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
                }));
              } else if (isRailMessagePart(data.part)) {
                const part = data.part;
                const replaceData = type === "part.replaced";
                patchAssistant((message) => {
                  const nextParts = appendRailPart(message.parts, part, replaceData);
                  return {
                    ...message,
                    parts: nextParts,
                    content: nextParts
                      .filter((item) => item.type === "text")
                      .map((item) => item.content ?? "").join("\n"),
                  };
                });
              }
            }
          } catch (error) {
            if (controller.signal.aborted) throw error;
            transientError = error;
          }
          if (terminalFailure) throw new Error(terminalFailure);
          if (!completed && attempt === 2) {
            throw transientError ?? new Error(translateUi("侧边会话消息流中断", "Side conversation stream interrupted"));
          }
        }
        if (!completed) throw new Error(translateUi("回答意外中断，请重试", "The response was interrupted. Please try again."));
        await queryClient.invalidateQueries({ queryKey: messageKey(sessionId) });
        void queryClient.invalidateQueries({
          queryKey: workspaceQueryKey(workspaceId, "sessions"),
        });
      } catch (error) {
        if (!controller.signal.aborted) {
          const message = error instanceof Error ? error.message : translateUi("侧边会话生成失败", "Side conversation generation failed");
          patchAssistant((current) => ({
            ...current,
            status: "failed",
            parts: [
              ...current.parts,
              {
                id: `${assistantId}-error`,
                type: "error",
                status: "failed",
                content: message,
              },
            ],
          }));
          toast.error(message);
        }
      } finally {
        streamHandlesRef.current.delete(sessionId);
        setStreaming(sessionId, false);
      }
    },
    [
      inputDraft,
      pendingStickers,
      setPendingStickers,
      updateDraft,
      messageKey,
      patchMessages,
      queryClient,
      selectedSession,
      selection,
      canSend,
      ensureExplanationSession,
      persistComposerPrefs,
      requestPreferences,
      setStreaming,
      workspaceId,
      sourceId,
      excerpts,
      referenceUnavailable,
      acpSession,
      activeSessionId,
      uiLocale()],
  );

  const stop = useCallback(async () => {
    if (acpSession.isActive && acpSession.isStreaming) {
      await acpSession.cancel();
      return;
    }
    if (!activeSessionId) return;
    const handle = streamHandlesRef.current.get(activeSessionId);
    if (!handle) return;
    if (handle.messageId) {
      try {
        await cancelSessionMessage(activeSessionId, handle.messageId);
      } catch {
        // Aborting the client stream below still prevents more UI updates.
      }
    }
    patchMessages(activeSessionId, (current) =>
      current.map((message) =>
        message.id === handle.assistantId && message.status === "streaming"
          ? {
              ...message,
              status: "failed",
              parts: message.parts.map((part) =>
                part.status === "pending" || part.status === "streaming"
                  ? { ...part, status: "failed" }
                  : part,
              ),
            }
          : message,
      ),
    );
    handle.controller.abort();
  }, [acpSession, patchMessages, activeSessionId]);

  const retryMessage = useCallback(
    async (target: Message) => {
      const sessionId = target.session_id || activeSessionId;
      if (!sessionId || !canSend || selectedSession?.status === "closed") return;
      if (streamHandlesRef.current.has(sessionId)) return;
      if (target.id.startsWith("rail-assistant-")) {
        if (sessionId !== activeSessionId || target.workspace_id !== workspaceId) return;
        const assistant = queryClient.getQueryData<RailOptimisticMessage[]>(messageKey(sessionId))
          ?.find((item) => item.id === target.id && item.status === "failed");
        if (!assistant?.railRetryRequest) {
          toast.error(translateUi("找不到原始请求，请重新发送", "Original request unavailable. Please send it again."));
          return;
        }
        await send(undefined, undefined, undefined, { assistant, request: assistant.railRetryRequest });
        return;
      }

      const controller = new AbortController();
      const handle: RailStreamHandle = {
        controller,
        assistantId: target.id,
        messageId: target.id,
      };
      streamHandlesRef.current.set(sessionId, handle);
      setStreaming(sessionId, true);

      const patchTarget = (update: (message: Message) => Message) => {
        patchMessages(sessionId, (current) =>
          current.map((item) => (item.id === target.id ? update(item) : item)),
        );
      };

      patchTarget((item) => ({
        ...item,
        status: "streaming",
        parts: item.parts.filter((part) => part.type !== "error"),
      }));

      try {
        let completed = false;
        let terminalFailure = "";
        for await (const item of retrySessionMessage(
          sessionId,
          target.id,
          { ...requestPreferences },
          { signal: controller.signal },
        )) {
          const data = railStreamData(item.data);
          const type = railStreamEventType(data);
          const finalAnswer = finalAnswerUpdate(data);
          if (finalAnswer.deferred) continue;
          if (type === "message.completed") {
            completed = true;
            patchTarget((message) => ({
              ...message,
              status: "completed",
              parts: finalAnswer.parts ?? message.parts,
              provider_trace:
                (data.provider_trace as Record<string, unknown> | undefined) ??
                message.provider_trace,
            }));
          } else if (type === "message.failed") {
            terminalFailure = railStreamError(data);
            patchTarget((message) => ({ ...message, status: "failed" }));
          } else if (type === "message.cancelled" || type === "message.interrupted") {
            terminalFailure = translateUi("生成已取消", "Generation canceled");
            patchTarget((message) => ({ ...message, status: "failed" }));
          } else if (isRailMessagePart(data.part)) {
            const part = data.part;
            const replaceData = type === "part.replaced";
            patchTarget((message) => {
              const nextParts = appendRailPart(message.parts, part, replaceData);
              return {
                ...message,
                parts: nextParts,
                content: nextParts
                  .filter((entry) => entry.type === "text")
                  .map((entry) => entry.content ?? "")
                  .join("\n"),
              };
            });
          }
        }
        if (terminalFailure) throw new Error(terminalFailure);
        if (!completed && !controller.signal.aborted) {
          throw new Error(translateUi("回答意外中断，请重试", "The response was interrupted. Please try again."));
        }
        await queryClient.invalidateQueries({ queryKey: messageKey(sessionId) });
      } catch (error) {
        if (!controller.signal.aborted) {
          const errorMessage = error instanceof Error ? error.message : translateUi("重新生成失败", "Regeneration failed");
          patchTarget((current) => ({
            ...current,
            status: "failed",
            parts: [
              ...current.parts,
              {
                id: `${target.id}-retry-error-${Date.now()}`,
                type: "error",
                status: "failed",
                content: errorMessage,
              },
            ],
          }));
          toast.error(errorMessage);
        }
      } finally {
        streamHandlesRef.current.delete(sessionId);
        setStreaming(sessionId, false);
      }
    },
    [
      activeSessionId,
      canSend,
      messageKey,
      patchMessages,
      queryClient,
      requestPreferences,
      selectedSession?.status,
      send,
      setStreaming,
      workspaceId,
      uiLocale(),
    ],
  );

  useEffect(() => {
    if (!selection || !canSend) return;
    if (selection.explanationSessionId && (messages.isPending || messages.isError)) return;
    if (messages.data?.length || (activeSessionId && streamingSessionIds.has(activeSessionId))) return;
    const key = `${selection.id}:${selection.action}`;
    if (autoSubmittedRef.current.has(key)) return;
    autoSubmittedRef.current.add(key);
    void send(undefined, buildSelectionExplainPrompt(selection.action, selection.selectedText));
  }, [selection, canSend, messages.isPending, messages.isError, messages.data?.length, activeSessionId, streamingSessionIds, send]);

  function chooseSession(sessionId: string) {
    const record = listSelectionExplanations(currentSessionId).find((item) => item.explanationSessionId === sessionId);
    setSelectedSessionId(sessionId);
    setSelection(record ?? null);
    setLegacyDraft("");
    setPickerOpen(false);
    setQuery("");
    onCloseSelection?.();
  }

  function setSelectionAction(action: SelectionExplainAction) {
    if (!selection) return;
    setSelection(upsertSelectionExplanation({ ...selection, action }));
  }

  const handleRailAction = useCallback(
    (action: TrustedComponentAction) => {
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
        if (action.event === "image.follow_up") {
          const { fileId, title } = action.payload;
          if (typeof fileId !== "string" || !fileId) return;
          return send(undefined, translateUi("请结合这张图片{v0}，解释图中的主要内容和值得注意的细节。", "Explain the main content and important details in this image{v0}.", { v0: String(typeof title === "string" ? `（${title.slice(0, 200)}）` : "") }), { fileIds: [fileId] });
        }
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
          ...(typeof action.payload.node_id === "string" ? { node_id: action.payload.node_id } : {}),
          ...(typeof action.payload.block_id === "string" ? { block_id: action.payload.block_id } : {}),
          ...(action.payload.view_state && typeof action.payload.view_state === "object"
            ? { view_state: action.payload.view_state as Record<string, unknown> }
            : {}),
        } satisfies NonNullable<MessageCreateRequest["ui_action"]>;
        const userMessage =
          typeof action.payload.userMessage === "string" && action.payload.userMessage.trim()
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
    },
    [send, uiLocale()],
  );

  useEffect(() => {
    mountedRef.current = true;
    const handles = streamHandlesRef.current;
    return () => {
      mountedRef.current = false;
      for (const handle of handles.values()) handle.controller.abort();
      handles.clear();
    };
  }, []);

  if (selectedSession?.context_capsule?.teach_back) {
    return <TeachBackRail key={selectedSession.id} workspaceId={workspaceId} session={selectedSession}
      visible={workspaceTab?.visible} onRunning={workspaceTab?.onRunning} />;
  }
  return (
    <section aria-label={translateUi("侧边对话", "Side conversation")} className="right-rail-panel right-rail-conversation">
      {workspaceTab ? null : <><header className="right-rail-panel__header">
        <div className="right-rail-panel__heading">
          <strong>{translateUi("侧边对话", "Side conversation")}</strong>
        </div>
        <div className="right-rail-panel__header-actions">
          <Button
            aria-label={translateUi("刷新会话列表", "Refresh conversation list")}
            disabled={sessions.isFetching}
            onClick={() => void sessions.refetch()}
            size="icon-xs"
            title={translateUi("刷新会话列表", "Refresh conversation list")}
            variant="ghost"
          >
            <RefreshCw className={sessions.isFetching ? "size-3.5 animate-spin" : "size-3.5"} />
          </Button>
          <Button
            aria-label={translateUi("新建侧边对话", "New side chat")}
            disabled={createSideSession.isPending}
            onClick={() => createSideSession.mutate()}
            size="icon-xs"
            title={translateUi("新建侧边对话", "New side chat")}
            variant="outline"
          >
            {createSideSession.isPending ? <LoaderCircle className="size-3.5 animate-spin" /> : <Plus className="size-3.5" />}
          </Button>
        </div>
      </header>

      <div className="rail-session-picker">
        <Popover open={pickerOpen} onOpenChange={(open) => { setPickerOpen(open); if (!open) setQuery(""); }}>
          <PopoverTrigger asChild>
            <button aria-label={translateUi("选择分屏会话", "Select split-view conversation")} className="rail-session-picker__trigger" type="button">
              <MessageCircle className="size-4 shrink-0" />
              <span className="rail-session-picker__copy">
                <strong>{selectedSession?.title || (selection ? translateUi("划词解释", "Text explanation") : translateUi("选择一个会话", "Select a conversation"))}</strong>
                <small>{selectedSession ? `${sessionKindLabel(selectedSession.session_kind)} · ${selectedSession.id === currentSessionId ? translateUi("当前主区", "Main conversation") : translateUi("可继续问答", "Ready to chat")}` : selection ? translateUi("侧边对话 · 划词解释", "Side conversation · Text explanation") : translateUi("查看或继续一段对话", "View or continue a conversation")}</small>
              </span>
              <ChevronDown className="size-3.5 shrink-0" />
            </button>
          </PopoverTrigger>
          <PopoverContent align="start" className="rail-session-picker__popover">
            <div className="right-rail-conversation__search">
              <Search className="size-3.5" />
              <Input aria-label={translateUi("搜索会话", "Search conversations")} onChange={(event) => setQuery(event.currentTarget.value)} onCompositionStart={() => setComposingSearch(true)} onCompositionEnd={() => setComposingSearch(false)} placeholder={translateUi("搜索会话…", "Search conversations…")} value={query} />
            </div>
            <div aria-label={translateUi("分屏会话", "Split-view conversation")} className="rail-session-picker__list">
              {visibleSessions.map((session) => (
                <button aria-pressed={session.id === activeSessionId} key={session.id} type="button"
                  onClick={() => chooseSession(session.id)}>
                  <span><strong>{session.title || translateUi("新会话", "New chat")}</strong><small>{sessionKindLabel(session.session_kind)}{session.id === currentSessionId ? " · 当前主区" : ""}</small></span>
                  {session.id === activeSessionId ? <Check className="size-3.5" /> : null}
                </button>
              ))}
              {sessions.hasPreviousPage ? <Button variant="ghost" size="xs" disabled={sessions.isFetching} onClick={() => void sessions.fetchPreviousPage({ cancelRefetch: false })}>{translateUi("加载较新的会话", "Load newer conversations")}</Button> : null}
              {sessions.hasNextPage ? <Button variant="ghost" size="xs" disabled={sessions.isFetching || sessions.waiting} onClick={() => void sessions.fetchNextPage({ cancelRefetch: false })}>{translateUi("加载更多", "Load more")}</Button> : null}
              {sessions.isError ? <Button variant="ghost" size="xs" onClick={() => void sessions.refetch()}>{translateUi("加载失败，点击重试", "Failed to load. Click to retry")}</Button> : null}
              {!visibleSessions.length ? <p className="p-3 text-xs text-muted-foreground">{sessions.isPending || sessions.waiting ? translateUi("正在读取会话…", "Loading chats…") : translateUi("没有匹配的会话", "No matching conversations")}</p> : null}
            </div>
          </PopoverContent>
        </Popover>
        {selectedSession ? <Button aria-label={translateUi("在主区打开这个会话", "Open conversation in main view")} disabled={selectedSession.id === currentSessionId}
          onClick={() => navigate(`/w/${encodeURIComponent(workspaceId)}/chat/${encodeURIComponent(selectedSession.id)}`)}
          size="icon-xs" title={selectedSession.id === currentSessionId ? translateUi("这就是当前主区会话", "This is the main conversation") : translateUi("在主区打开这个会话", "Open conversation in main view")} variant="ghost">
          <ArrowUpRight className="size-3.5" />
        </Button> : null}
      </div></>}

      {selectedSession || selection ? (
        <div className="right-rail-conversation__active chat-canvas-page rail-chat-surface">
          <PreviewPauseScopeContext.Provider value={workspaceTab ? { suspended: !workspaceTab.visible, activate: ignorePreviewInteraction, pin: ignorePreviewInteraction } : null}>
          <Conversation className="right-rail-conversation__messages-shell">
            <PartUIStateProvider sessionId={activeSessionId} workspaceId={workspaceId}>
              <ConversationContent
                aria-live="polite"
                className="chat-messages-content right-rail-conversation__messages"
              >
                {messages.isPending && activeSessionId ? (
                  <div className="right-rail-empty"><LoaderCircle className="size-4 animate-spin" />{translateUi("正在读取对话…", "Loading conversation…")}</div>
                ) : messages.isError ? (
                  <div className="right-rail-empty is-error">{translateUi("对话读取失败，请稍后重试。", "Conversation failed to load. Please try again later.")}</div>
                ) : messages.data?.length ? (
                  messages.data.map((message) => (
                    <RailConversationMessage
                      key={message.id}
                      message={message}
                      onAction={handleRailAction}
                      onOpenProviderSettings={() => navigate(`/w/${workspaceId}/settings/providers`)}
                      onRetry={(target) => void retryMessage(target)}
                      retryDisabled={!canSend || selectedSession?.status === "closed"}
                      retryPending={Boolean(activeSessionId && streamingSessionIds.has(activeSessionId))}
                      thinkingChainDefaultOpen={thinkingChainDefaultOpen}
                    />
                  ))
                ) : (
                  <div className="right-rail-empty"><MessageCircle className="size-4" /><strong>{translateUi("这个会话还没有消息", "No messages in this conversation yet")}</strong><span>{translateUi("在下方输入问题即可开始侧边问答。", "Enter a question below to start a side conversation.")}</span></div>
                )}
              </ConversationContent>
            </PartUIStateProvider>
            <ConversationScrollButton portalTarget={scrollButtonHost} />
          </Conversation>
          </PreviewPauseScopeContext.Provider>
          <RailConversationComposer
            workspaceId={workspaceId}
            busy={acpSession.isStreaming || Boolean(activeSessionId && streamingSessionIds.has(activeSessionId))}
            disabled={(!acpSession.isActive && !canSend) || Boolean(activeSessionId && messages.isPending) || Boolean(sourceId && !selection && (referenceMessages.isPending || referenceUnavailable)) || createSideSession.isPending || selectedSession?.status === "closed"}
            inputRef={composerRef} label={translateUi("侧边会话输入", "Side conversation input")} placeholder={acpSession.isActive ? translateUi(`询问 ${acpSession.activeAgent?.display_name ?? "ACP"}`, `Ask ${acpSession.activeAgent?.display_name ?? "ACP"}`) : translateUi("输入消息…", "Enter a message…")} sendLabel={translateUi("发送侧边会话消息", "Send side conversation message")} stopLabel={translateUi("停止侧边会话生成", "Stop side conversation generation")}
            scrollButtonHostRef={setScrollButtonHost}
            value={inputDraft} onChange={updateDraft} onSubmit={() => void send()} onStop={() => void stop()} controls={modelControl}
            hasAttachments={pendingStickers.length > 0}
            onSelectSticker={sticker => setPendingStickers(current => current.some(item => item.id === sticker.id) ? current : [...current, sticker])}
          >
            <ComposerStickers stickers={pendingStickers} onRemove={id => setPendingStickers(current => current.filter(sticker => sticker.id !== id))} />
            <ACPPermissionBanner
              permissions={acpSession.pendingPermissions}
              onResolve={acpSession.resolvePermission}
            />
            {acpSession.isActive ? (
              <ACPSlashMenu
                query={inputDraft}
                commands={acpSession.binding?.available_commands_json ?? []}
                onSelect={(commandName) => {
                  updateDraft(`/${commandName} `);
                  composerRef.current?.focus({ preventScroll: true });
                }}
              />
            ) : null}
            {acpSession.attaching || acpSession.detaching ? <p role="status" className="mb-2 text-xs text-muted-foreground">{translateUi("正在切换模型…", "Switching model…")}</p> : null}
            {acpSession.error ? <p role="alert" className="mb-2 text-xs text-destructive">{acpSession.error}</p> : null}
            {sourceId ? <ConversationReferenceCard
              key={`${sourceId}:${selection?.id || "session"}`}
              title={source.data?.title || (initialSource?.session_id === sourceId && typeof initialSource.title === "string" ? initialSource.title : translateUi("来源会话", "Source conversation"))}
              selection={Boolean(selection)}
              status={selection ? translateUi("1 段原文", "1 source passage") : referenceUnavailable ? translateUi("无法读取，可移除后继续", "Unable to read. Remove it to continue") : referenceMessages.isPending ? translateUi("读取中…", "Loading…") : excerpts.length ? translateUi("最近 {v0} 条消息", "Latest {v0} messages", { v0: String(excerpts.length) }) : translateUi("暂无可引用的消息", "No messages available to reference")}
              excerpts={selection ? [{ id: selection.sourceMessageId, role: "assistant", text: selection.selectedText }] : excerpts}
              sourceHref={(id) => `/w/${encodeURIComponent(workspaceId)}/chat/${encodeURIComponent(sourceId)}?message=${encodeURIComponent(id)}`}
              onRemove={() => { if (selection && !activeSessionId) { onCloseSelection?.(); return; } setSelection(null); setReferenceOverride("removed"); }}
              actions={selection ? <div className="flex gap-1 px-2 pt-1">{(["define", "explain"] as const).map(action =>
                <Button key={action} aria-pressed={selection.action === action} onClick={() => setSelectionAction(action)} size="xs" type="button" variant={selection.action === action ? "secondary" : "ghost"}>{action === "define" ? "定义" : translateUi("解释", "Explain")}</Button>,
              )}</div> : undefined}
            /> : canAddReference ? <div className="rail-reference-add"><Button type="button" variant="ghost" size="xs" onClick={() => setReferenceOverride(workspaceTab!.mainSessionId!)}><Quote className="size-3.5" /> {translateUi("引用左侧会话", "Reference left conversation")}</Button></div> : null}
            {!acpSession.isActive && !modelsPending && !canSend ? <div className="mb-2 flex items-center justify-between gap-2 text-xs text-muted-foreground">
              <span>{translateUi("没有可用的模型，请先配置。", "No models available. Configure one first.")}</span>
              <Button onClick={() => navigate(`/w/${workspaceId}/settings/providers`)} size="xs" type="button" variant="outline">配置</Button>
            </div> : null}
            {selectedSession?.status === "closed" ? <p className="mb-2 text-xs text-muted-foreground">{translateUi("该会话已结束，请新建侧边对话。", "This conversation has ended. Start a new side conversation.")}</p> : null}
          </RailConversationComposer>
        </div>
      ) : (
        <div className="right-rail-empty right-rail-empty--tall">
          <MessageCircle className="size-5" />
          <strong>{translateUi("从会话列表选择一个分屏", "Select a conversation for split view")}</strong>
          <span>{translateUi("你可以保留当前学习页面，同时对照另一段对话。", "Keep your learning page open while viewing another conversation.")}</span>
        </div>
      )}
    </section>
  );
}

/** Session directory and full-rail preview share the resource document renderer. */
export function SessionFilePreviewRail(props: {workspaceId:string;projectId?:string | null;sessionId?:string;draftProjectId?:string;onOpenFile?:(sessionId:string,file:SessionFile)=>void}) {
  return <SessionFiles {...props} />;
}

function SessionFiles(props: Parameters<typeof SessionFilePreviewRail>[0]) {
  const deployment=useDesktopDeployment();
  if(deployment.isPending&&props.sessionId&&props.sessionId!=='new')return <p role="status">{translateUi('正在读取文件…','Loading files…')}</p>;
  return isNativeDesktop(deployment.data)
    ?<DesktopFileExplorer key={`${props.workspaceId}:${props.sessionId}:${props.draftProjectId ?? ''}`} {...props}/>
    :<ServerSessionFilePreviewRail {...props} projectId={deployment.data?.project_file_management ? props.projectId : null}/>;
}

function ServerSessionFilePreviewRail({
  projectId,
  draftProjectId,
  workspaceId,
  sessionId,
  onOpenFile,
}: {
  projectId?: string | null;
  draftProjectId?: string;
  workspaceId: string;
  sessionId?: string;
  onOpenFile?: (sessionId: string, file: SessionFile) => void;
}) {
  useUiLocale();
  const contextMenu = useContextMenu();
  const savedSessionId = sessionId && sessionId !== "new" ? sessionId : "";
  const effectiveProjectId = draftProjectId ?? projectId ?? undefined;
  const fileScope = savedSessionId || (effectiveProjectId ? `project:${effectiveProjectId}` : "");
  const enabled = Boolean(fileScope);
  const key = ["workspaces", workspaceId, "sessions", fileScope, "files"];
  const tree = useQuery({
    queryKey: [...key, "project-tree", projectId],
    queryFn: () => getProjectTree(fileScope),
    enabled: enabled && Boolean(projectId),
    retry: false,
  });
  const plainFiles = useQuery({
    queryKey: key,
    queryFn: () => listSessionFiles(fileScope),
    enabled: enabled && (!projectId || tree.isError),
    staleTime: 10_000,
  });
  const files = projectId && !tree.isError ? tree : plainFiles;
  const list = tree.data?.files ?? plainFiles.data ?? [];
  const scope = `${workspaceId}:${fileScope}`;
  const [selection, setSelection] = useState<{ scope: string; key: string } | null>(null);
  const selectedFile = selection?.scope === scope
    ? list.find((file) => fileKey(file) === selection.key) ?? null
    : null;
  const selectedButton = useRef<HTMLButtonElement | null>(null);
  const closeButton = useRef<HTMLButtonElement | null>(null);
  const [downloading, setDownloading] = useState(false);
  const [sort, setSort] = useSessionFileSort();
  useEffect(() => {
    setSelection(null);
  }, [scope]);
  useEffect(() => {
    if (selection?.scope === scope && files.isSuccess && !selectedFile) setSelection(null);
  }, [files.isSuccess, scope, selectedFile, selection]);
  const previewKey = selectedFile ? fileKey(selectedFile) : null;
  useEffect(() => {
    if (previewKey) closeButton.current?.focus();
  }, [previewKey]);

  function closePreview() {
    setSelection(null);
    requestAnimationFrame(() => selectedButton.current?.focus());
  }

  async function downloadSelected() {
    if ((!selectedFile?.file_id && !selectedFile?.path) || downloading) return;
    setDownloading(true);
    try {
      await downloadSessionFile(fileScope, selectedFile);
    } catch (reason) {
      toast.error(reason instanceof Error ? reason : translateUi("下载失败", "Download failed"));
    } finally { setDownloading(false); }
  }
  if (!enabled) {
    return (
      <section aria-label={translateUi("会话文件预览", "Conversation file preview")} className="right-rail-panel right-rail-files">
        <div className="right-rail-empty right-rail-empty--tall"><FolderOpen className="size-5" /><strong>{translateUi("新会话还没有文件", "No files in this new conversation yet")}</strong><span>{translateUi("上传或生成文件后，可在这里直接预览。", "Upload or generate files to preview them here.")}</span></div>
      </section>
    );
  }

  return (
    <section aria-label={translateUi("会话文件预览", "Conversation file preview")} className="right-rail-panel right-rail-files">
      <header className="right-rail-panel__header" hidden={Boolean(selectedFile)}>
        <div className="right-rail-panel__heading">
          <strong>{translateUi("会话文件", "Chat files")}</strong>
          <small>{list.length} {translateUi("个文件", " files")}</small>
        </div>
        <div className="right-rail-panel__header-actions">
          <SessionFileSortMenu sort={sort} onChange={setSort} />
          <Button
            aria-label={translateUi("刷新会话文件", "Refresh conversation files")}
            disabled={files.isFetching}
            onClick={() => void files.refetch()}
            size="icon-xs"
            title={translateUi("刷新会话文件", "Refresh conversation files")}
            variant="ghost"
          >
            <RefreshCw className={files.isFetching ? "size-3.5 animate-spin" : "size-3.5"} />
          </Button>
        </div>
      </header>
      {files.isPending ? (
        <div className="right-rail-empty right-rail-empty--tall"><LoaderCircle className="size-4 animate-spin" />{translateUi("正在读取文件…", "Loading files…")}</div>
      ) : files.isError && !list.length ? (
        <div className="right-rail-empty right-rail-empty--tall is-error">{translateUi("会话文件加载失败，请刷新重试。", "Conversation files failed to load. Refresh and retry.")}</div>
      ) : !list.length && !tree.data ? (
        <div className="right-rail-empty right-rail-empty--tall"><ImageIcon className="size-5" /><strong>{translateUi("还没有可预览的文件", "No files to preview yet")}</strong><span>{translateUi("引用资料、生成图片或下载文件后会显示在这里。", "Referenced sources, generated images and downloaded files appear here.")}</span></div>
      ) : (
        <>
          <div className="right-rail-files__list" aria-label={translateUi("文件列表", "File list")} hidden={Boolean(selectedFile)}>
            <ProjectFileTree key={scope} workspaceId={workspaceId} sessionId={fileScope} tree={tree.data} files={list} sort={sort} renderFile={(file, name) => {
              const { Icon, label } = fileKind(file.filename, file.mime_type);
              return (
                <button
                  aria-label={translateUi("预览 {v0}", "Preview {v0}", { v0: String(sessionFilePath(file)) })}
                  className="right-rail-file-card"
                  onClick={(event) => {
                    if (onOpenFile && fileScope) { onOpenFile(fileScope, file); return; }
                    selectedButton.current = event.currentTarget;
                    setSelection({ scope, key: fileKey(file) });
                  }}
                  title={sessionFilePath(file)}
                  type="button"
                >
                  <span className="right-rail-file-card__icon"><Icon className="size-4" /></span>
                  <span className="right-rail-file-card__copy"><strong>{name}</strong><small>{label} · {formatBytes(file.size_bytes)}</small></span>
                </button>
              );
            }} />
          </div>
          {selectedFile ? (
            <div className="right-rail-files__preview" onKeyDown={(event) => {
              if (event.key === "Escape" && !event.defaultPrevented) { event.stopPropagation(); closePreview(); }
            }}>
              <header {...contextMenu.bind({ kind: "file-preview", id: fileKey(selectedFile), title: selectedFile.filename, actions: () => [
                { id: "download", label: translateUi("下载文件", "Download file"), icon: <Download />, disabled: (!selectedFile.file_id && !selectedFile.path) || downloading, run: () => void downloadSelected() },
                { id: "close", label: translateUi("关闭预览", "Close preview"), icon: <X />, run: closePreview },
              ] })} className="right-rail-files__preview-head">
                <div className="min-w-0"><strong title={sessionFilePath(selectedFile)}>{selectedFile.filename}</strong><span title={sessionFilePath(selectedFile)}>{sessionFilePath(selectedFile)}</span></div>
                <div className="right-rail-files__preview-actions">
                  <Button aria-label={translateUi("下载文件", "Download file")} disabled={(!selectedFile.file_id && !selectedFile.path) || downloading} onClick={() => void downloadSelected()} size="icon-xs" title={translateUi("下载文件", "Download file")} variant="ghost"><Download className="size-3.5" /></Button>
                  <Button ref={closeButton} aria-label={translateUi("关闭预览，返回文件列表", "Close preview and return to file list")} onClick={closePreview} size="icon-xs" title={translateUi("关闭预览", "Close preview")} variant="ghost"><X className="size-4" /></Button>
                </div>
              </header>
              <div className="right-rail-files__preview-body">
                <SessionFilePreview key={fileKey(selectedFile)} workspaceId={workspaceId} sessionId={fileScope} file={selectedFile} />
              </div>
            </div>
          ) : null}
        </>
      )}
    </section>
  );
}
