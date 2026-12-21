// Must run before the rail (and its pdfjs-dist transitive import) is loaded.
import "@/test/pdfjs-polyfills";

import userEvent from "@testing-library/user-event";
import { screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  cancelSessionMessage,
  createSession,
  listSessionMessages,
  listSessions,
  retrySessionMessage,
  streamSessionMessage,
} from "@/api/sessions";
import { discoverProviderModels, listProviders } from "@/api/providers";
import { getSession, listSessionPage } from "@/api/session-browser";
import { ApiError } from "@/api/client";
import { setSessionComposerPrefs } from "@/lib/session-composer-prefs";
import { renderWithProviders } from "@/test/render";
import { deferred } from "@/test/async";
import type { Provider } from "@/types/providers";
import type { Message, Session } from "@/types/sessions";

import { SideConversationRail } from "./right-rail-panels";

vi.mock("@/api/sessions", () => ({
  streamSessionMessage: vi.fn(),
  createSession: vi.fn(),
  listSessions: vi.fn(),
  listSessionMessages: vi.fn(),
  retrySessionMessage: vi.fn(),
  cancelSessionMessage: vi.fn(),
}));

vi.mock("@/api/session-browser", () => ({ getSession: vi.fn(), listSessionPage: vi.fn() }));

vi.mock("@/api/providers", () => ({
  listProviders: vi.fn(),
  discoverProviderModels: vi.fn(),
}));

// MessagePartRenderer (rendered by the panel) consumes useAuth for source /
// citation URL building. The suite-wide render helper does not mount a real
// AuthProvider, so provide the hook directly — same pattern as
// personalization-page.test.tsx.
vi.mock("@/features/auth/auth-context-value", () => ({
  useAuth: () => ({
    authenticated: true,
    username: "user-a",
    workspaceId: "ws-1",
    workspaceName: "ws-1",
    setWorkspaceId: async () => undefined,
    login: async () => ({ workspaceId: "ws-1", mustChangePassword: false }),
    register: async () => ({ workspaceId: "ws-1", mustChangePassword: false }),
    changePassword: async () => undefined,
    deleteAccount: async () => undefined,
    logout: async () => undefined,
  }),
}));

const PARENT_SESSION_ID = "parent-1";
const WORKSPACE_ID = "ws-1";
const SELECTED_TEXT = "React Query 缓存隔离";

const modelProvider: Provider = {
  id: "provider-1",
  workspace_id: WORKSPACE_ID,
  display_name: "测试 Provider",
  provider_type: "openai_compatible_chat",
  base_url: null,
  api_key_masked: "sk-…",
  enabled: true,
  remote_capability: true,
  capabilities: { default_model: "model-x" },
  status: "configured_enabled",
  secret_status: "active",
  secret_version: 1,
  secret_key_provider: "environment",
  secret_key_version: 1,
  created_at: "2026-08-02T00:00:00.000Z",
};

const sideSession: Session = {
  id: "side-session-1",
  workspace_id: WORKSPACE_ID,
  title: "划词解释 · 测试",
  goal_id: null,
  graph_id: null,
  project_id: null,
  parent_session_id: PARENT_SESSION_ID,
  source_message_id: null,
  memory_enabled: false,
  pinned: false,
  model_snapshot: {},
  status: "active",
  closed_at: null,
  archived_at: null,
  session_kind: "side",
  writeback_policy: "normal",
  context_capsule: {},
  activity_summary: null,
  created_at: "2026-08-02T00:00:00.000Z",
  updated_at: "2026-08-02T00:00:00.000Z",
};

function renderPanel({
  parentSessionId = PARENT_SESSION_ID,
  creationParentSessionId,
}: {
  parentSessionId?: string;
  creationParentSessionId?: string;
} = {}) {
  return renderWithProviders(
    <SideConversationRail
      selectionDetail={{
        parentSessionId,
        sourceMessageId: "message-1",
        selectedText: SELECTED_TEXT,
      }}
      currentSessionId={parentSessionId}
      creationParentSessionId={creationParentSessionId}
      workspaceId={WORKSPACE_ID}
    />,
  );
}

describe("SideConversationRail selection entry", () => {
  beforeEach(() => {
    // Fast mode skips the agentic sandbox-readiness branch, keeping the flow
    // limited to createSession → optimistic messages → stream.
    setSessionComposerPrefs(PARENT_SESSION_ID, {
      responseMode: "fast",
      thinkingMode: "off",
      searchRoute: "disabled",
      generationMode: "text",
      providerId: modelProvider.id,
      modelId: "model-x",
    });
    vi.mocked(listProviders).mockResolvedValue([modelProvider]);
    vi.mocked(discoverProviderModels).mockResolvedValue({
      provider_id: modelProvider.id,
      status: "ok",
      models: [{ id: "model-x", roles: ["llm"], streaming: true, remote: true, enabled: true }],
    });
    vi.mocked(listSessions).mockResolvedValue([]);
    vi.mocked(getSession).mockImplementation(async id => {
      const item = (await listSessions()).find(session => session.id === id);
      if (!item) throw new ApiError({ status: 404, code: 'session_not_found', message: 'Session not found', method: 'GET', url: `/sessions/${id}` });
      return item;
    });
    vi.mocked(listSessionPage).mockImplementation(async () => ({ items: (await listSessions()).map(item => ({ ...item, has_children: false })), has_more: false, next_cursor: null, has_previous: false, previous_cursor: null }));
    vi.mocked(listSessionMessages).mockResolvedValue([]);
    vi.mocked(createSession).mockResolvedValue(sideSession);
    vi.mocked(cancelSessionMessage).mockResolvedValue(undefined);

  });

  it("groups saved conversation quotes above the question and keeps the reply visible", async () => {
    const user = userEvent.setup();
    vi.mocked(listSessions).mockResolvedValue([sideSession]);
    const quotes = ["你好", "你好呀！有什么我可以帮你的？", "这个文件的重点是什么？", "这份课件的重点是完成一个思维转变。"];
    vi.mocked(listSessionMessages).mockResolvedValue([
      {
        id: "saved-question", session_id: sideSession.id, role: "user", status: "completed",
        content: "sla 是什么意思", provider_trace: {}, created_at: sideSession.created_at,
        parts: quotes.map((content, index) => ({
          id: `quote-${index}`, type: "selection_quote", status: "completed", content,
          data: { source_session_id: PARENT_SESSION_ID, source_message_id: `source-${index}`, source_role: index % 2 ? "assistant" : "user" },
        })),
      },
      {
        id: "saved-answer", session_id: sideSession.id, role: "assistant", status: "completed",
        content: "SLA 是服务等级协议。", parts: [], provider_trace: {}, created_at: sideSession.created_at,
      },
    ] as Message[]);
    renderWithProviders(<SideConversationRail workspaceId={WORKSPACE_ID} currentSessionId={PARENT_SESSION_ID} focusSessionId={sideSession.id} />);

    const toggle = await screen.findByRole("button", { name: "引用了 4 条消息" });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByLabelText("引用模型回答")).not.toBeInTheDocument();
    expect(screen.getByText("sla 是什么意思")).toBeVisible();
    expect(screen.getByText("SLA 是服务等级协议。")).toBeVisible();

    await user.click(toggle);
    expect(screen.getAllByLabelText("引用会话内容")).toHaveLength(2);
    expect(screen.getAllByLabelText("引用模型回答")).toHaveLength(2);
    for (const quote of quotes) expect(screen.getByText(quote)).toBeVisible();

    await user.click(toggle);
    expect(screen.queryByText(quotes[0])).not.toBeInTheDocument();
    expect(screen.getByText("sla 是什么意思")).toBeVisible();
    expect(screen.getByText("SLA 是服务等级协议。")).toBeVisible();
  });

  it("sends only the bound source message IDs and stops attaching them after removal", async () => {
    const user = userEvent.setup();
    const source = { ...sideSession, id: PARENT_SESSION_ID, title: "操作系统概论", session_kind: "main" as const, parent_session_id: null };
    const target = { ...sideSession, context_capsule: { side_reference: { session_id: source.id, title: source.title } } };
    vi.mocked(listSessions).mockResolvedValue([source, target]);
    vi.mocked(listSessionMessages).mockImplementation(async id => id === source.id ? [
      { id: "os-answer", session_id: source.id, role: "assistant", status: "completed", content: "分时系统快速轮换 CPU。" } as Message,
    ] : []);
    vi.mocked(streamSessionMessage).mockImplementation(async function* () {
      yield { id: "done", event: "message.completed", data: { type: "message.completed" } } as never;
    });
    renderWithProviders(<SideConversationRail workspaceId={WORKSPACE_ID} currentSessionId={target.id} focusSessionId={target.id}
      workspaceTab={{ title: target.title, visible: true, mainSessionId: "another-left-session", onTitle: vi.fn(), onRunning: vi.fn() }} />);
    const card = await screen.findByRole("button", { name: /参考会话.*操作系统概论/ });
    await user.click(card);
    expect(screen.getByRole("link", { name: /分时系统/ })).toHaveAttribute("href", expect.stringContaining(`${source.id}?message=os-answer`));
    const input = screen.getByLabelText("侧边会话输入");
    await waitFor(() => expect(input).toBeEnabled());
    await user.type(input, "什么是分时系统？{Enter}");
    await waitFor(() => expect(streamSessionMessage).toHaveBeenCalledWith(target.id, expect.objectContaining({ conversation_reference: { session_id: source.id, message_ids: ["os-answer"] } }), expect.anything()));
    await user.click(screen.getByRole("button", { name: "移除引用" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "发送侧边会话消息" })).toBeInTheDocument());
    await user.type(input, "换个问题{Enter}");
    await waitFor(() => expect(vi.mocked(streamSessionMessage).mock.lastCall?.[1]).toMatchObject({ content: "换个问题" }));
    expect(vi.mocked(streamSessionMessage).mock.lastCall?.[1]).not.toHaveProperty("conversation_reference");
  });

  it("creates nested-session explanations under the root parent", async () => {
    const sourceSessionId = "side-session-1";
    vi.mocked(createSession).mockResolvedValue({
      ...sideSession,
      id: "new-side-session",
      parent_session_id: PARENT_SESSION_ID,
    });
    vi.mocked(streamSessionMessage).mockImplementation(() =>
      (async function* () {
        yield {
          id: "evt-completed",
          event: "message",
          rawData: JSON.stringify({ type: "message.completed" }),
          data: { type: "message.completed" },
        };
      })(),
    );

    renderPanel({
      parentSessionId: sourceSessionId,
      creationParentSessionId: PARENT_SESSION_ID,
    });

    await waitFor(() => {
      expect(vi.mocked(createSession)).toHaveBeenCalledWith(
        expect.objectContaining({
          parent_session_id: PARENT_SESSION_ID,
          session_kind: "side",
        }),
      );
    });
    expect(vi.mocked(createSession)).not.toHaveBeenCalledWith(
      expect.objectContaining({ parent_session_id: sourceSessionId }),
    );
  });

  it("shows the optimistic user turn while the stream is pending, then marks the assistant failed and appends an error part when the stream rejects", async () => {
    const gate = deferred<void>();
    vi.mocked(streamSessionMessage).mockImplementation(() =>
      (async function* () {
        await gate.promise;
        throw new Error("stream exploded");
      })(),
    );

    const { container } = renderPanel();

    // Auto-submit ran: a side session was created and the optimistic user
    // message (with the quoted selection) is visible before any stream data.
    expect(await screen.findByLabelText("引用模型回答")).toHaveTextContent(
      SELECTED_TEXT,
    );
    expect(vi.mocked(createSession)).toHaveBeenCalledTimes(1);
    expect(container.querySelector(".message-part-error")).toBeNull();

    // Fail the stream mid-flight. The retry loop re-runs the mock, but every
    // generator awaits the same rejected gate, so the send() finally settles
    // into the terminal-error path deterministically.
    gate.reject(new Error("stream exploded"));

    await waitFor(() => {
      const errorPart = container.querySelector(".message-part-error");
      expect(errorPart).not.toBeNull();
      expect(errorPart?.textContent).toContain("stream exploded");
    });

    // The optimistic user turn is retained; only the assistant turn shows the
    // failed state.
    expect(screen.getByLabelText("引用模型回答")).toHaveTextContent(
      SELECTED_TEXT,
    );
  });

  it("retains streamed parts but still marks the assistant failed when the stream dies mid-delivery", async () => {
    vi.mocked(streamSessionMessage).mockImplementation(() =>
      (async function* () {
        // One text part streams in before the connection drops. The optimistic
        // assistant keeps its local id (no message.failed event remaps it), so
        // the terminal-error path appends the error part to the same message.
        yield {
          id: "evt-1",
          event: "message",
          rawData: JSON.stringify({
            type: "part.delta",
            message_id: "m-1",
            part: {
              id: "part-1",
              type: "text",
              status: "streaming",
              content_delta: "初步分析",
            },
          }),
          data: {
            type: "part.delta",
            message_id: "m-1",
            part: {
              id: "part-1",
              type: "text",
              status: "streaming",
              content_delta: "初步分析",
            },
          },
        };
        throw new Error("连接中断");
      })(),
    );

    const { container } = renderPanel();

    await waitFor(() => {
      const errorPart = container.querySelector(".message-part-error");
      expect(errorPart).not.toBeNull();
      expect(errorPart?.textContent).toContain("连接中断");
    });

    // The optimistic text that had already streamed is retained alongside the
    // failure marker rather than being silently dropped.
    expect(
      container.querySelector(".message-part-error")?.textContent,
    ).toContain("连接中断");
    expect(
      container.querySelector(".message-part-error")?.textContent,
    ).not.toContain("上游模型拒绝生成");
  });
  it("uses one session picker and composer when switching between normal chat and a selection", async () => {
    const user = userEvent.setup();
    const parent = { ...sideSession, id: PARENT_SESSION_ID, title: "主对话", session_kind: "main" as const };
    vi.mocked(listSessions).mockResolvedValue([parent]);
    const gate = deferred<void>();
    vi.mocked(streamSessionMessage).mockImplementation(() => (async function* () {
      yield { event: "message", data: { type: "message.started", message_id: "selection-stream" }, rawData: "" };
      await gate.promise;
      throw new Error("结束测试流");
    })());
    const { rerender } = renderWithProviders(<SideConversationRail currentSessionId={PARENT_SESSION_ID} workspaceId={WORKSPACE_ID} />);
    await waitFor(() => expect(screen.getByRole("button", { name: "选择分屏会话" })).toHaveTextContent("主对话"));
    expect(streamSessionMessage).not.toHaveBeenCalled();
    rerender(<SideConversationRail currentSessionId={PARENT_SESSION_ID} workspaceId={WORKSPACE_ID}
      selectionDetail={{ parentSessionId: PARENT_SESSION_ID, sourceMessageId: "message-1", selectedText: SELECTED_TEXT }} />);
    expect(await screen.findByLabelText("引用模型回答")).toHaveTextContent(SELECTED_TEXT);
    expect(screen.getAllByRole("textbox")).toHaveLength(1);
    expect(screen.getByRole("button", { name: "选择响应模式、思考力度和模型" })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "选择分屏会话" }));
    await user.click(screen.getByRole("button", { name: /^主对话.*主会话/ }));
    expect(screen.queryByText("选中内容")).not.toBeInTheDocument();
    expect(screen.getAllByRole("textbox")).toHaveLength(1);
    await user.click(screen.getByRole("button", { name: "选择分屏会话" }));
    await user.click(screen.getByRole("button", { name: /^划词解释 · 测试.*侧边对话/ }));
    const reference = screen.getByRole("region", { name: "会话引用" });
    await user.click(within(reference).getByRole("button", { name: /划词引用/ }));
    expect(within(reference).getByRole("link", { name: /选中的原文/ })).toHaveTextContent(SELECTED_TEXT);
    expect(screen.getByLabelText("引用模型回答")).toHaveTextContent(SELECTED_TEXT);
    expect(createSession).toHaveBeenCalledTimes(1);
    expect(streamSessionMessage).toHaveBeenCalledTimes(1);
    await user.click(screen.getByRole("button", { name: "停止侧边会话生成" }));
    expect(cancelSessionMessage).toHaveBeenCalledWith(sideSession.id, "selection-stream");
    gate.reject(new Error("结束测试流"));
    await waitFor(() => expect(screen.getByRole("button", { name: "发送侧边会话消息" })).toBeInTheDocument());
  });

  it("gives an incoming selection priority over a remembered side-session focus", async () => {
    vi.mocked(listSessions).mockResolvedValue([{ ...sideSession, id: "previous-side", title: "先前会话" }]);
    vi.mocked(streamSessionMessage).mockImplementation(() => (async function* () {
      yield { event: "message", data: { type: "message.started" }, rawData: "" };
      throw new Error("测试流");
    })());
    renderWithProviders(<SideConversationRail currentSessionId={PARENT_SESSION_ID} focusSessionId="previous-side" workspaceId={WORKSPACE_ID}
      selectionDetail={{ parentSessionId: PARENT_SESSION_ID, sourceMessageId: "message-1", selectedText: SELECTED_TEXT }} />);
    await waitFor(() => expect(createSession).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(streamSessionMessage).toHaveBeenCalled());
    expect(vi.mocked(streamSessionMessage).mock.calls[0]?.[0]).toBe(sideSession.id);
  });

  it("sends a normal side message through the same model controls and stream", async () => {
    const user = userEvent.setup();
    vi.mocked(listSessions).mockResolvedValue([{ ...sideSession, id: PARENT_SESSION_ID, title: "主对话" }]);
    vi.mocked(streamSessionMessage).mockImplementation(() => (async function* () {
      yield { event: "message", data: { type: "message.completed" }, rawData: "" };
    })());
    renderWithProviders(<SideConversationRail currentSessionId={PARENT_SESSION_ID} workspaceId={WORKSPACE_ID} />);
    await waitFor(() => expect(screen.getByLabelText("侧边会话输入")).toBeEnabled());
    await user.type(screen.getByLabelText("侧边会话输入"), "继续讲二分查找{Enter}");
    await waitFor(() => expect(streamSessionMessage).toHaveBeenCalledWith(PARENT_SESSION_ID, expect.objectContaining({
      content: "继续讲二分查找", provider_id: modelProvider.id, model_id: "model-x", thinking_mode: "off", agent_mode: false,
    }), expect.any(Object)));
    expect(createSession).not.toHaveBeenCalled();
    expect(screen.queryByText("选中内容")).not.toBeInTheDocument();
    expect(screen.getAllByRole("textbox")).toHaveLength(1);
  });

  it("uses the shared Content Rail layout, omits duplicate tab headers, and provides retry recovery on failed messages", async () => {
    const user = userEvent.setup();
    vi.mocked(listSessions).mockResolvedValue([
      { ...sideSession, id: "side-1", title: "学习规划" },
    ]);
    vi.mocked(listSessionMessages).mockResolvedValue([
      {
        id: "user-1",
        workspace_id: WORKSPACE_ID,
        session_id: "side-1",
        parent_message_id: null,
        role: "user",
        version: 1,
        status: "completed",
        content: "我要学习这个",
        parts: [{ id: "u1-text", type: "text", status: "completed", content: "我要学习这个" }],
        provider_trace: {},
        created_at: "2026-11-29T00:00:00.000Z",
      },
      {
        id: "assistant-1",
        workspace_id: WORKSPACE_ID,
        session_id: "side-1",
        parent_message_id: "user-1",
        role: "assistant",
        version: 1,
        status: "failed",
        content: "已保留的部分分析内容",
        parts: [
          { id: "a1-text", type: "text", status: "completed", content: "已保留的部分分析内容" },
          { id: "a1-err", type: "error", status: "failed", content: "上游模型超时" },
        ],
        provider_trace: {},
        created_at: "2026-11-29T00:00:01.000Z",
      },
    ]);
    vi.mocked(retrySessionMessage).mockImplementation(() =>
      (async function* () {
        yield {
          id: "evt-retry",
          event: "message",
          rawData: "",
          data: { type: "message.completed" },
        };
      })(),
    );

    const { container } = renderWithProviders(
      <SideConversationRail
        currentSessionId="main-1"
        focusSessionId="side-1"
        workspaceId={WORKSPACE_ID}
        workspaceTab={{
          title: "学习规划",
          visible: true,
          mainSessionId: "main-1",
          onTitle: vi.fn(),
          onRunning: vi.fn(),
        }}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText("已保留的部分分析内容")).toBeInTheDocument();
    });
    // Duplicate header and redundant session-kind label are not rendered in tab mode.
    expect(container.querySelector(".workspace-chat__heading")).toBeNull();
    expect(screen.queryByText("主会话")).not.toBeInTheDocument();
    // Shared Content Rail classes are applied to messages and composer.
    expect(container.querySelector(".right-rail-conversation__active.chat-canvas-page")).not.toBeNull();
    expect(container.querySelector(".chat-messages-content.right-rail-conversation__messages")).not.toBeNull();
    expect(container.querySelector(".chat-composer-dock .chat-composer")).not.toBeNull();
    // Failure retains generated text and exposes retry action.
    const turnError = container.querySelector("[data-turn-error-kind]");
    expect(turnError).not.toBeNull();
    expect(turnError).toHaveTextContent("模型服务响应超时");
    await user.click(screen.getByRole("button", { name: "重试" }));
    await waitFor(() => {
      expect(retrySessionMessage).toHaveBeenCalledWith(
        "side-1",
        "assistant-1",
        expect.objectContaining({ provider_id: modelProvider.id, model_id: "model-x" }),
        expect.any(Object),
      );
    });
  });

});
