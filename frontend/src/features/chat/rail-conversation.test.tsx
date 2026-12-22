import "@/test/pdfjs-polyfills";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { listSessionMessages, listSessions, listSettings, streamSessionMessage } from "@/api";
import { listProviders, discoverProviderModels } from "@/api/providers";
import { renderWithProviders } from "@/test/render";
import { TooltipProvider } from "@/components/ui/tooltip";
import type { Message, Session } from "@/types/sessions";
import { RailConversationComposer, RailConversationMessage } from "./rail-conversation";
import { SideConversationRail } from "./right-rail-panels";
import { searchStickers } from "@/api/stickers";

vi.mock("@/api/stickers", async (importOriginal) => ({ ...await importOriginal<typeof import("@/api/stickers")>(), searchStickers: vi.fn(async () => ({ candidates: [], total: 0 })), getStickerPipeline: vi.fn(async () => ({ assets: [], packs: [] })) }));
vi.mock("@/components/chat/sticker-image", () => ({ StickerImage: ({ alt }: { alt: string }) => <img alt={alt} />, StickerPart: () => <span>表情消息</span> }));

vi.mock("@/api", () => ({
  listSessions: vi.fn(), listSessionMessages: vi.fn(), createSession: vi.fn(),
  cancelSessionMessage: vi.fn(), streamSessionMessage: vi.fn(),
  downloadFile: vi.fn(), listSessionFiles: vi.fn(), listSettings: vi.fn(),
}));

vi.mock("@/api/providers", () => ({ listProviders: vi.fn(), discoverProviderModels: vi.fn() }));
vi.mock("@/features/auth/auth-context-value", () => ({ useAuth: () => ({ workspaceId: "ws-1", userId: "user-1" }) }));
vi.mock("@/api/session-browser", () => ({
  getSession: vi.fn(async (id: string) => (await listSessions()).find(item => item.id === id)),
  listSessionPage: vi.fn(async () => ({ items: (await listSessions()).map(item => ({ ...item, has_children: false })), has_more: false, next_cursor: null, has_previous: false, previous_cursor: null })),
}));

function session(id: string, title: string): Session {
  return { id, title, workspace_id: "ws-1", goal_id: null, graph_id: null, project_id: null,
    parent_session_id: null, source_message_id: null, memory_enabled: false, pinned: false,
    model_snapshot: {}, status: "active", closed_at: null, archived_at: null,
    session_kind: "main", writeback_policy: "normal", context_capsule: {}, activity_summary: null,
    created_at: "2026-10-15T00:00:00Z", updated_at: "2026-10-15T00:00:00Z" };
}

beforeEach(() => {
  vi.mocked(listProviders).mockResolvedValue([]);
  vi.mocked(discoverProviderModels).mockResolvedValue({ provider_id: "none", status: "ok", models: [] });
  vi.mocked(listSessions).mockResolvedValue([session("main-1", "算法学习"), session("side-1", "二分查找")]);
  vi.mocked(listSessionMessages).mockResolvedValue([]);
  vi.mocked(listSettings).mockResolvedValue([]);
});

describe("side conversation picker", () => {
  it("combines current-session information with searchable session switching", async () => {
    const user = userEvent.setup();
    renderWithProviders(<TooltipProvider><SideConversationRail currentSessionId="main-1" workspaceId="ws-1" /></TooltipProvider>);
    const picker = await screen.findByRole("button", { name: "选择分屏会话" });
    await waitFor(() => expect(picker).toHaveTextContent("算法学习"));
    expect(picker).toHaveTextContent("主会话 · 当前主区");
    expect(screen.queryByLabelText("搜索会话")).not.toBeInTheDocument();
    await user.click(picker);
    await user.type(screen.getByLabelText("搜索会话"), "二分");
    await user.click(await screen.findByRole("button", { name: /二分查找.*主会话/ }));
    await waitFor(() => expect(picker).toHaveTextContent("二分查找"));
    expect(screen.queryByLabelText("搜索会话")).not.toBeInTheDocument();
    await waitFor(() => expect(listSessionMessages).toHaveBeenCalledWith("side-1", { compact: false }));
    expect(screen.queryByText("侧边问答 · 支持完整消息卡片与文件预览")).not.toBeInTheDocument();
  });

  it("honors focus on a newly selected side session", async () => {
    renderWithProviders(<TooltipProvider><SideConversationRail currentSessionId="main-1" focusSessionId="side-1" workspaceId="ws-1" /></TooltipProvider>);
    await waitFor(() => expect(screen.getByRole("button", { name: "选择分屏会话" })).toHaveTextContent("二分查找"));
  });
});

describe("shared rail composer", () => {
  it("keeps the model opening and updates visible through tool rounds and settlement", () => {
    const opening = { id: 'opening', type: 'text', sequence: 0, status: 'completed', content: '我先检查会话附件。', data: { kind: 'plan_narration' } };
    const tool = { id: 'tool', type: 'tool_call', sequence: 1, status: 'completed', content: '', data: { tool_name: 'list_session_files' } };
    const update = { id: 'update', type: 'text', sequence: 2, status: 'completed', content: '附件目录为空，我接着核对学习目标。', data: { kind: 'commentary' } };
    const answer = { id: 'answer', type: 'text', sequence: 3, status: 'completed', content: '当前会话没有附件，也没有绑定学习目标。', data: { kind: 'final_answer' } };
    const message = { id: 'progress-message', workspace_id: 'ws-1', session_id: 'side-1', role: 'assistant', status: 'streaming', parts: [opening, tool], provider_trace: {}, created_at: '2026-12-22T00:00:00Z' } as Message;
    const view = renderWithProviders(<RailConversationMessage message={message} />);
    expect(screen.getByText(opening.content).closest('.thinking-chain')).toBeNull();
    view.rerender(<RailConversationMessage message={{ ...message, parts: [opening, tool, update, answer] } as Message} />);
    expect(screen.getByText(opening.content)).toBeVisible();
    expect(screen.getByText(update.content)).toBeVisible();
    expect(screen.getByText(update.content).closest('.thinking-chain')).toBeNull();
    view.rerender(<RailConversationMessage message={{ ...message, status: 'completed', parts: [opening, tool, update, answer] } as Message} />);
    expect(screen.getByText(opening.content)).toBeVisible();
    expect(screen.getByText(answer.content)).toBeVisible();
    expect(screen.getByText(opening.content).compareDocumentPosition(screen.getByText(answer.content)) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("shows a stopped ACP response as cancelled instead of an unclassified error", () => {
    const message = { id: 'cancelled-acp', workspace_id: 'ws-1', session_id: 'side-1',
      role: 'assistant', content: '已生成的部分回答', status: 'cancelled', parts: [],
      provider_trace: { transport: 'acp' } } as Message;
    renderWithProviders(<RailConversationMessage message={message} />);
    expect(screen.getByText('生成已取消，可以重新生成。')).toBeInTheDocument();
    expect(screen.queryByText('本次回答未能完成')).not.toBeInTheDocument();
  });
  it("inserts emoji at the current selection", async () => {
    const onChange = vi.fn();
    renderWithProviders(<TooltipProvider><RailConversationComposer value="前后" onChange={onChange} onSubmit={vi.fn()} onStop={vi.fn()} busy={false} onSelectSticker={vi.fn()} label="表情输入" placeholder="输入" sendLabel="发送" /></TooltipProvider>);
    const input = screen.getByLabelText("表情输入") as HTMLTextAreaElement;
    input.setSelectionRange(1, 1);
    await userEvent.click(screen.getByRole("button", { name: "选择表情包" }));
    await userEvent.click(screen.getByRole("button", { name: "小表情", exact: true }));
    await userEvent.click(screen.getByRole("button", { name: "插入小表情：开心" }));
    expect(onChange).toHaveBeenCalledWith("前😀后");
  });

  it("sends selected stickers through the side conversation request", async () => {
    vi.mocked(listProviders).mockResolvedValue([{
      id: "provider-1", provider_type: "openai_compatible_chat", display_name: "测试模型",
      enabled: true, remote_capability: true, capabilities: { default_model: "model-1" },
    }] as Awaited<ReturnType<typeof listProviders>>);
    vi.mocked(discoverProviderModels).mockResolvedValue({ provider_id: "provider-1", status: "ok", models: [{ id: "model-1", roles: ["llm"], enabled: true, remote: true, streaming: true }] });
    vi.mocked(searchStickers).mockResolvedValue({ candidates: [{ id: "sticker-1", name: "测试表情", needs_description: false, content_hash: "hash-1", semantics: { description: "测试" } }], total: 1 } as Awaited<ReturnType<typeof searchStickers>>);
    vi.mocked(streamSessionMessage).mockImplementation(() => (async function* () {
      yield { event: "message.completed", rawData: "", data: { type: "message.completed" } };
    })());
    renderWithProviders(<TooltipProvider><SideConversationRail currentSessionId="main-1" workspaceId="ws-1" /></TooltipProvider>);
    await waitFor(() => expect(screen.getByLabelText("侧边会话输入")).not.toBeDisabled());
    const modelTrigger = screen.getByRole("button", { name: "选择响应模式、思考力度和模型" });
    expect(modelTrigger).toHaveClass("chat-composer__mode");
    expect(modelTrigger.closest(".chat-composer__end")).not.toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "选择表情包" }));
    await userEvent.click(await screen.findByRole("button", { name: "添加表情：测试表情" }));
    expect(screen.getByRole("list", { name: "待发送表情" })).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "发送侧边会话消息" }));
    await waitFor(() => expect(streamSessionMessage).toHaveBeenCalledWith("main-1", expect.objectContaining({ content: "", sticker_ids: ["sticker-1"] }), expect.anything()));
    expect(screen.queryByRole("list", { name: "待发送表情" })).not.toBeInTheDocument();
  });
  it("expands multiline drafts and collapses when cleared", () => {
    const onChange = vi.fn();
    const props = { onChange, onSubmit: vi.fn(), onStop: vi.fn(), busy: false, label: "多行输入", placeholder: "输入", sendLabel: "发送" };
    const view = renderWithProviders(<RailConversationComposer {...props} value={"第一行\n第二行"} />);
    expect(screen.getByLabelText("多行输入").closest("form")).toHaveClass("is-expanded");
    view.rerender(<RailConversationComposer {...props} value="" />);
    expect(screen.getByLabelText("多行输入").closest("form")).not.toHaveClass("is-expanded");
  });

  it("allows sending stickers without text", async () => {
    const onSubmit = vi.fn();
    renderWithProviders(<RailConversationComposer value="" hasAttachments onChange={vi.fn()} onSubmit={onSubmit} onStop={vi.fn()} busy={false} label="表情输入" placeholder="输入" sendLabel="发送表情" />);
    await userEvent.click(screen.getByRole("button", { name: "发送表情" }));
    expect(onSubmit).toHaveBeenCalledTimes(1);
  });
  function renderComposer(busy = false, disabled = false) {
    const onSubmit = vi.fn();
    const onStop = vi.fn();
    renderWithProviders(<RailConversationComposer value="追问" onChange={vi.fn()} onSubmit={onSubmit}
      onStop={onStop} busy={busy} disabled={disabled} label="追问输入" placeholder="输入消息" sendLabel="发送追问" />);
    return { input: screen.getByLabelText("追问输入"), onSubmit, onStop };
  }

  it("sends on Enter while preserving Shift+Enter and IME composition", async () => {
    const { input, onSubmit } = renderComposer();
    fireEvent.keyDown(input, { key: "Enter", shiftKey: true });
    fireEvent.keyDown(input, { key: "Enter", isComposing: true });
    expect(onSubmit).not.toHaveBeenCalled();
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
  });

  it("stops an active response without sending another message", async () => {
    const { input, onSubmit, onStop } = renderComposer(true);
    fireEvent.keyDown(input, { key: "Enter" });
    await userEvent.click(screen.getByRole("button", { name: "停止生成" }));
    expect(onSubmit).not.toHaveBeenCalled();
    expect(onStop).toHaveBeenCalledTimes(1);
  });

  it("disables submission while the conversation is unavailable", () => {
    const { input, onSubmit } = renderComposer(false, true);
    expect(input).toBeDisabled();
    expect(screen.getByRole("button", { name: "发送追问" })).toBeDisabled();
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onSubmit).not.toHaveBeenCalled();
  });
});
