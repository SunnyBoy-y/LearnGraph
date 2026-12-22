import { useEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronRight, Sparkles, X } from "lucide-react";
import type { CardActionRequest } from "simple-intelligent-ui";
import { channelWorkspace } from "@/api/channel-workspace";
import { uploadFile } from "@/api/files";
import {
  cancelSessionMessage,
  listSessionMessages,
  streamSessionMessage,
} from "@/api/sessions";
import type {
  ChannelConversationSummary,
  ChannelMessageItem,
} from "@/api/channels";
import { CompactModelPicker } from "@/components/shared/compact-model-picker";
import { MessagePartRenderer } from "@/components/chat/message-part-renderer";
import {
  applyStreamUpdates,
  streamData,
} from "@/features/chat/chat-stream-updates";
import { workspaceQueryKey } from "@/lib/query-keys";
import { toast } from "@/lib/notifications";
import { cn } from "@/lib/utils";
import type { Message, MessagePart } from "@/types/sessions";
import { channelAnswerParts } from "./channel-message-content";
import { ChannelTools } from "./channel-tools";
import {
  COMPANION_NAME,
  WORKBENCH_LINKS,
  type ChannelWorkbenchView,
} from "./channel-companion";
import { ChannelComposer } from "./channel-composer";
import { ChannelAvatar } from "./channel-avatar";
import { ChannelAvatarNotch } from "./channel-avatar-notch";
import { channelAvatarState } from "./channel-avatar-state";
import {
  ChannelIntelligentUI,
  PersistentChannelIntelligentUI,
} from "./channel-intelligent-ui";
import { Ledger, ledgerPayload } from "./channel-ledger";
import { Connectors } from "./channel-connectors";
import { Feed } from "./channel-feed";
import { QueryError } from "./channel-workbench-ui";
import "./channel-workbench.css";

function botDisplayParts(message: Message): MessagePart[] {
  const controls = message.parts.filter((part) =>
    [
      "user_confirmation",
      "fetch_authorization",
      "egress_authorization",
      "fetch_setup_notice",
      "subagent_task",
      "sandbox_status",
      "error",
    ].includes(part.type),
  );
  const answer = channelAnswerParts(
    {
      direction: "outbound",
      sender_role: "assistant",
      rich_parts: message.parts,
    } as ChannelMessageItem,
    true,
  );
  if (!answer.length && message.content)
    answer.push({
      id: message.id + "-text",
      type: "text",
      status: "completed",
      content: message.content,
    });
  return [...controls, ...answer];
}

function BotIntelligentText({
  part,
  workspaceId,
  messageId,
  slot,
  disabled,
  onAction,
}: {
  part: MessagePart;
  workspaceId: string;
  messageId: string;
  slot: string;
  disabled: boolean;
  onAction: (
    request: CardActionRequest,
    index: number,
    answerText: string,
  ) => Promise<void>;
}) {
  if ((part.content || "").toLowerCase().includes("<card"))
    return (
      <PersistentChannelIntelligentUI
        workspaceId={workspaceId}
        messageId={messageId}
        slot={slot}
        text={part.content || ""}
        streaming={part.status === "streaming"}
        disabled={disabled}
        onAction={onAction}
      />
    );
  return (
    <ChannelIntelligentUI
      text={part.content || ""}
      streaming={part.status === "streaming"}
      disabled={disabled}
      onAction={onAction}
    />
  );
}

export function ChannelWorkbenchNav({
  view,
  onChange,
}: {
  view: ChannelWorkbenchView;
  onChange: (view: ChannelWorkbenchView) => void;
}) {
  return (
    <div className="channel-workbench-nav" aria-label="助手工作台">
      <div className="channel-section-label">学伴与应用</div>
      <button
        className={cn(
          "channel-companion-entry",
          view === "companion" && "is-selected",
        )}
        onClick={() => onChange("companion")}
        aria-pressed={view === "companion"}
        data-testid="channel-companion-entry"
        type="button"
      >
        <ChannelAvatar />
        <span>
          <strong>{COMPANION_NAME}</strong>
          <small>你的专属学伴</small>
        </span>
        <ChevronRight className="size-3.5" />
      </button>
      <div className="channel-workbench-shortcuts">
        {WORKBENCH_LINKS.slice(1).map((item) => (
          <button
            key={item.id}
            type="button"
            aria-pressed={view === item.id}
            onClick={() => onChange(item.id)}
            className={cn(view === item.id && "is-selected")}
          >
            <item.icon className="size-4" />
            <span>{item.label}</span>
          </button>
        ))}
      </div>
    </div>
  );
}

export function ChannelWorkbench({
  workspaceId,
  view,
  onChange,
  onBack,
  onSettings,
  conversations,
}: {
  workspaceId: string;
  view: Exclude<ChannelWorkbenchView, "im">;
  onChange: (view: ChannelWorkbenchView) => void;
  onBack: () => void;
  onSettings: () => void;
  conversations: ChannelConversationSummary[];
}) {
  const queryClient = useQueryClient();
  const [draft, setDraft] = useState("");
  const [error, setError] = useState("");
  const [sending, setSending] = useState(false);
  const inFlight = useRef(false);
  const [files, setFiles] = useState<Array<{ id: string; name: string }>>([]);
  const [uploading, setUploading] = useState(false);
  const [model, setModel] = useState({ providerId: "", modelId: "" });
  const [live, setLive] = useState<Message[]>([]);
  const controller = useRef<AbortController | null>(null);
  const activeMessage = useRef("");
  const bottom = useRef<HTMLDivElement>(null);
  const nearBottom = useRef(true);
  const input = useRef<HTMLTextAreaElement>(null);
  const session = useQuery({
    queryKey: workspaceQueryKey(workspaceId, "channel-workbench", "assistant"),
    queryFn: channelWorkspace.assistant,
    retry: false,
    enabled: view === "companion",
  });
  const sessionId = session.data?.session_id;
  const messagesKey = workspaceQueryKey(
    workspaceId,
    "channel-workbench",
    "messages",
    sessionId ?? "",
  );
  const history = useQuery({
    queryKey: messagesKey,
    queryFn: () => listSessionMessages(sessionId!),
    enabled: !!sessionId && view === "companion",
    refetchInterval: (query) =>
      sending
        ? false
        : query.state.data?.some(
              (message) =>
                message.role === "assistant" &&
                ["pending", "streaming", "running"].includes(message.status),
            )
          ? 1000
          : 15000,
  });
  const remoteMessage = history.data
    ?.filter(
      (message) =>
        message.role === "assistant" &&
        ["pending", "streaming", "running"].includes(message.status),
    )
    .at(-1);
  const busy = sending || Boolean(remoteMessage);
  const avatarState = channelAvatarState(
    busy,
    live.find((message) => message.role === "assistant")?.parts ??
      remoteMessage?.parts ??
      [],
    Boolean(error && !error.startsWith("已停止")),
  );
  useEffect(() => () => controller.current?.abort(), []);
  useEffect(() => {
    if (view !== "companion" || !nearBottom.current) return;
    const frame = requestAnimationFrame(() =>
      bottom.current?.scrollIntoView({ block: "end" }),
    );
    return () => cancelAnimationFrame(frame);
  }, [live, history.data?.length, view]);
  async function attach(selected: File[]) {
    if (!selected.length || uploading || busy) return;
    setUploading(true);
    try {
      for (const file of selected.slice(0, Math.max(0, 10 - files.length))) {
        const saved = await uploadFile(file, { source: "chat_attachment" });
        setFiles((previous) => [
          ...previous,
          { id: saved.id, name: saved.original_name || file.name },
        ]);
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "附件上传失败");
    } finally {
      setUploading(false);
    }
  }
  async function send(text = draft, idempotencyKey?: string): Promise<void> {
    if (
      !sessionId ||
      inFlight.current ||
      Boolean(remoteMessage) ||
      uploading ||
      (!text.trim() && !files.length)
    )
      throw new Error("请等待助手就绪");
    inFlight.current = true;
    text = text.trim() || "请结合附件，帮助我理解和学习其中的内容。";
    setError("");
    setDraft("");
    setSending(true);
    controller.current = new AbortController();
    const skeleton = (role: string): Message => ({
      id: "local-" + crypto.randomUUID(),
      workspace_id: workspaceId,
      session_id: sessionId,
      parent_message_id: null,
      role,
      version: 1,
      status: "streaming",
      content: role === "user" ? text : "",
      parts: [],
      provider_trace: {},
      created_at: new Date().toISOString(),
    });
    const user = skeleton("user");
    let assistant = skeleton("assistant");
    let terminal = false;
    setLive([user, assistant]);
    try {
      for await (const event of streamSessionMessage(
        sessionId,
        {
          content: text,
          file_ids: idempotencyKey ? [] : files.map((file) => file.id),
          agent_mode: true,
          provider_id: model.providerId || undefined,
          model_id: model.modelId || undefined,
        },
        {
          signal: controller.current.signal,
          headers: idempotencyKey
            ? { "Idempotency-Key": idempotencyKey }
            : undefined,
        },
      )) {
        const data: Record<string, unknown> = {
          ...streamData(event.data),
          type: streamData(event.data).type || event.event,
        };
        if (typeof data.message_id === "string") {
          activeMessage.current = data.message_id;
          assistant.id = data.message_id;
        }
        const payload = data.payload as Record<string, unknown> | undefined;
        if (
          data.type === "message.accepted" &&
          typeof payload?.user_message_id === "string"
        )
          user.id = payload.user_message_id;
        assistant = applyStreamUpdates(assistant, [data]);
        setLive([{ ...user }, { ...assistant }]);
        if (
          data.type === "message.failed" ||
          data.type === "message.cancelled"
        ) {
          terminal = true;
          throw new Error(
            data.type === "message.cancelled"
              ? "已停止生成"
              : "助手生成失败，请检查模型连接后重试",
          );
        }
        if (data.type === "message.completed") terminal = true;
      }
      if (!terminal) throw new Error("连接已中断，请刷新历史确认生成结果");
      const persisted = await listSessionMessages(sessionId);
      queryClient.setQueryData(messagesKey, persisted);
      setLive([]);
      if (!idempotencyKey) setFiles([]);
    } catch (cause) {
      setError(
        cause instanceof DOMException && cause.name === "AbortError"
          ? "已停止等待，可在历史中查看已保存的消息。"
          : cause instanceof Error
            ? cause.message
            : "发送失败，请重试",
      );
      setDraft(text);
      throw cause;
    } finally {
      inFlight.current = false;
      setSending(false);
      controller.current = null;
      activeMessage.current = "";
      void queryClient.invalidateQueries({ queryKey: messagesKey });
    }
  }
  async function action(
    request: CardActionRequest,
    id: string,
    index: number,
    answerText: string,
  ) {
    if (
      request.action.action === "ledger.save" ||
      request.action.type === "ledger.save"
    ) {
      await channelWorkspace.saveEntry(
        ledgerPayload(request, id + ":" + index),
      );
      void queryClient.invalidateQueries({
        queryKey: workspaceQueryKey(workspaceId, "channel-workbench", "ledger"),
      });
      toast.success("已保存到账本");
      return;
    }
    await send(
      answerText || request.button_text || "确认交互卡片",
      "siu:" + id + ":" + index,
    );
  }
  const messages = [
    ...(history.data ?? []).filter((m) => !live.some((l) => l.id === m.id)),
    ...live,
  ];
  const heading = WORKBENCH_LINKS.find((l) => l.id === view)!;
  return (
    <div className="channel-workbench" data-testid="channel-workbench">
      <section className="channel-workbench-main">
        <ChannelTools
          label={heading.label}
          onBack={onBack}
          onChange={onChange}
          onSettings={onSettings}
          workspaceId={workspaceId}
          sessionId={sessionId}
          busy={busy}
        />
        {view === "companion" && (
          <ChannelAvatarNotch state={uploading ? "working" : avatarState} />
        )}
        <div
          className={cn(
            "channel-workbench-scroll",
            view === "companion" && "is-chat",
          )}
          data-testid="channel-workbench-scroll"
          onScroll={(event) => {
            const el = event.currentTarget;
            nearBottom.current =
              el.scrollHeight - el.scrollTop - el.clientHeight < 120;
          }}
        >
          {view === "ledger" ? (
            <Ledger workspaceId={workspaceId} />
          ) : view === "connectors" ? (
            <Connectors
              workspaceId={workspaceId}
              onSettings={onSettings}
              onLedger={() => onChange("ledger")}
            />
          ) : view === "feed" ? (
            <Feed
              workspaceId={workspaceId}
              conversations={conversations}
              onDiscuss={(text) => {
                setDraft(text);
                onChange("companion");
                input.current?.focus();
              }}
            />
          ) : (
            <>
              {!messages.length && (
                <div className="channel-companion-welcome">
                  <h2>你好，我是{COMPANION_NAME}。</h2>
                  <p>陪你连接知识，也照顾生活的小事。</p>
                  <div className="channel-prompt-chips">
                    {[
                      "用交互卡片帮我制定本周学习计划",
                      "帮我记一笔支出",
                      "把复杂概念变成可探索的图解",
                    ].map((prompt) => (
                      <button
                        type="button"
                        key={prompt}
                        onClick={() => {
                          setDraft(prompt);
                          input.current?.focus();
                        }}
                      >
                        <Sparkles className="size-3" />
                        {prompt}
                        <ChevronRight className="size-3" />
                      </button>
                    ))}
                  </div>
                </div>
              )}
              {session.isError && (
                <QueryError retry={() => void session.refetch()} />
              )}
              {history.isError && (
                <QueryError retry={() => void history.refetch()} />
              )}
              <div className="channel-bot-messages">
                {messages.map((message) => (
                  <article
                    key={message.id}
                    className={cn(
                      "channel-bot-message",
                      message.role === "user" && "is-user",
                    )}
                  >
                    <header>
                      {message.role !== "user" && (
                        <ChannelAvatar
                          busy={
                            busy &&
                            message.id ===
                              (activeMessage.current || remoteMessage?.id)
                          }
                        />
                      )}
                      <span>
                        {message.role === "user" ? "你" : COMPANION_NAME}
                      </span>
                    </header>
                    {message.role === "user" ? (
                      <p>{message.content}</p>
                    ) : (
                      <div>
                        {!botDisplayParts(message).length && busy ? (
                          <div className="channel-thinking">
                            <i />
                            <i />
                            <i />
                          </div>
                        ) : null}
                        {botDisplayParts(message).map((part, index) =>
                          part.type === "text" ? (
                            <BotIntelligentText
                              key={
                                message.id +
                                ":" +
                                message.version +
                                ":" +
                                part.id
                              }
                              part={part}
                              workspaceId={workspaceId}
                              messageId={message.id}
                              slot={message.version + ":" + index}
                              disabled={busy}
                              onAction={(request, cardIndex, answerText) =>
                                action(
                                  request,
                                  message.id +
                                    ":" +
                                    message.version +
                                    ":" +
                                    index,
                                  cardIndex,
                                  answerText,
                                )
                              }
                            />
                          ) : (
                            <MessagePartRenderer
                              key={part.id}
                              part={part}
                              siblingParts={message.parts}
                              interactive={!busy}
                              settled={part.status === "completed"}
                              onAction={async (value) => {
                                await send(
                                  "请继续处理交互操作：" +
                                    JSON.stringify(value),
                                );
                              }}
                            />
                          ),
                        )}
                      </div>
                    )}
                  </article>
                ))}
              </div>
              <div ref={bottom} />
            </>
          )}
        </div>
        {view === "companion" && (
          <ChannelComposer
            workspaceId={workspaceId}
            inputRef={input}
            label={`给${COMPANION_NAME}的消息`}
            value={draft}
            onChange={setDraft}
            onSubmit={(text) => send(text).catch(() => false)}
            placeholder={`给${COMPANION_NAME}发消息…`}
            sendLabel={`发送给${COMPANION_NAME}`}
            stopLabel={`停止${COMPANION_NAME}生成`}
            busy={busy}
            disabled={!sessionId || history.isPending}
            uploading={uploading}
            fileCount={files.length}
            attachLabel={`给${COMPANION_NAME}添加附件`}
            onFiles={attach}
            controls={
              <CompactModelPicker
                workspaceId={workspaceId}
                providerId={model.providerId}
                modelId={model.modelId}
                onChange={setModel}
                disabled={busy}
              />
            }
            onStop={async () => {
              try {
                const messageId = activeMessage.current || remoteMessage?.id;
                if (messageId && sessionId)
                  await cancelSessionMessage(sessionId, messageId);
                controller.current?.abort();
                void queryClient.invalidateQueries({
                  queryKey: messagesKey,
                });
              } catch (cause) {
                setError(
                  cause instanceof Error ? cause.message : "停止失败，请重试",
                );
              }
            }}
          >
            {error && (
              <div className="channel-composer-error" role="alert">
                {error}
                <button
                  onClick={() => setError("")}
                  aria-label="关闭错误提示"
                  type="button"
                >
                  <X className="size-3" />
                </button>
              </div>
            )}
            <div className="channel-attached-files">
              {files.map((file) => (
                <span key={file.id}>
                  {file.name}
                  <button
                    type="button"
                    disabled={busy}
                    aria-label={"移除附件 " + file.name}
                    onClick={() =>
                      setFiles((previous) =>
                        previous.filter((item) => item.id !== file.id),
                      )
                    }
                  >
                    <X className="size-3" />
                  </button>
                </span>
              ))}
            </div>
          </ChannelComposer>
        )}
      </section>
    </div>
  );
}
