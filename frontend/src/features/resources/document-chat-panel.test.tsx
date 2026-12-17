import "@/test/pdfjs-polyfills";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { discoverProviderModels, listProviders } from "@/api/providers";
import { listSessionMessages, listSessions } from "@/api/sessions";
import { documentPreviewFile as file, documentPreviewModels, documentPreviewProviders as providers } from "@/test/fixtures/document-model";
import { getSessionComposerPrefs } from "@/lib/session-composer-prefs";
import { renderWithProviders as renderWithTestProviders } from "@/test/render";
import { TooltipProvider } from "@/components/ui/tooltip";
import type { ReactElement } from "react";
import { searchStickers } from "@/api/stickers";
import { createSession, streamSessionMessage } from "@/api/sessions";
import { DocumentChatPanel } from "./document-chat-panel";

vi.mock("@/api/providers", () => ({ listProviders: vi.fn(), discoverProviderModels: vi.fn() }));
vi.mock("@/api/sessions", () => ({
  listSessions: vi.fn(), listSessionMessages: vi.fn(), createSession: vi.fn(),
  streamSessionMessage: vi.fn(), cancelSessionMessage: vi.fn(),
}));
vi.mock("@/features/auth/auth-context-value", () => ({ useAuth: () => ({ workspaceId: "test-workspace", userId: "test-user" }) }));
vi.mock("@/api/session-browser", () => ({ getSession: vi.fn(async (id: string) => ({ id, status: "active" })) }));
vi.mock("@/api/control", () => ({ getAgentSandboxReadiness: vi.fn(async () => ({ available: true })) }));
vi.mock("@/api/stickers", async (original) => ({ ...await original<typeof import("@/api/stickers")>(), searchStickers: vi.fn(async () => ({ candidates: [], total: 0 })), getStickerPipeline: vi.fn(async () => ({ assets: [], packs: [] })) }));
vi.mock("@/components/chat/sticker-image", () => ({ StickerImage: ({ alt }: { alt: string }) => <img alt={alt} />, StickerPart: () => <span>表情消息</span> }));

function renderWithProviders(ui: ReactElement) {
  return renderWithTestProviders(<TooltipProvider>{ui}</TooltipProvider>);
}

function renderPanel(sessionId = "") {
  const send = vi.fn();
  renderWithProviders(<DocumentChatPanel file={file} sessionId={sessionId} workspaceId={file.workspace_id}
    selection={null} onClearSelection={vi.fn()} onSessionChange={vi.fn()} onSendToFullChat={send} />);
  return send;
}

async function openMenu() {
  const trigger = screen.getByRole("button", { name: "选择响应模式、思考力度和模型" });
  await waitFor(() => expect(trigger).toBeEnabled());
  await userEvent.click(trigger);
  await userEvent.click(screen.getByRole("menuitem", { name: /^模型/ }));
  await screen.findByRole("menuitemradio", { name: /demo-model-b/ });
  return trigger;
}

describe("document chat model selector", () => {
  it("offers setup when no model is configured", async () => {
    vi.mocked(listProviders).mockResolvedValue([]);
    renderPanel();
    expect(await screen.findByText("尚未配置可用模型")).toBeVisible();
    expect(screen.getByRole("button", { name: "去配置" })).toBeEnabled();
  });

  it("retries a failed document once and hides retry while processing", async () => {
    const retry = vi.fn();
    const pdf = { ...file, original_name: "report.pdf", mime_type: "application/pdf", parse_status: "failed", parse_capability: "pdf" };
    const props = { file: pdf, sessionId: "", workspaceId: file.workspace_id, selection: null, onClearSelection: vi.fn(), onSessionChange: vi.fn(), onIndexFile: retry };
    const view = renderWithProviders(<DocumentChatPanel {...props} />);
    await userEvent.click(await screen.findByRole("button", { name: "重新处理" }));
    expect(retry).toHaveBeenCalledWith(pdf);
    view.rerender(<TooltipProvider><DocumentChatPanel {...props} processingFiles={new Set([pdf.id])} /></TooltipProvider>);
    expect(screen.getByText("资料正在处理，请稍候")).toBeVisible();
    expect(screen.queryByRole("button", { name: "重新处理" })).toBeNull();
  });
  beforeEach(() => {
    vi.mocked(listProviders).mockResolvedValue(providers);
    vi.mocked(discoverProviderModels).mockImplementation(async (id) => ({
      provider_id: id, status: "ok", models: documentPreviewModels(providers.find((provider) => provider.id === id)!),
    }));
    vi.mocked(listSessions).mockResolvedValue([]);
    vi.mocked(listSessionMessages).mockResolvedValue([]);
    vi.mocked(createSession).mockResolvedValue({ id: "created-document-session", status: "active" } as Awaited<ReturnType<typeof createSession>>);
    vi.mocked(streamSessionMessage).mockImplementation(() => (async function* () {
      yield { event: "message.completed", rawData: "", data: { type: "message.completed" } };
    })());
  });

  it("appends a reading question without replacing the learner's draft, repeating it on refresh, or sending it", async () => {
    const send = vi.fn();
    const props = { file, sessionId: "", workspaceId: file.workspace_id, selection: null, onClearSelection: vi.fn(), onSessionChange: vi.fn(), onSendToFullChat: send };
    const view = renderWithProviders(<DocumentChatPanel {...props} />);
    const input = screen.getByRole("textbox", { name: "询问当前文档" });
    fireEvent.change(input, { target: { value: "Keep my existing question." } });
    const seed = { id: "reading-question", text: "Explain this word in context.", insertMode: "append" as const };
    view.rerender(<TooltipProvider><DocumentChatPanel {...props} questionSeed={seed} /></TooltipProvider>);
    await waitFor(() => expect(input).toHaveValue("Keep my existing question.\n\nExplain this word in context."));
    fireEvent.change(input, { target: { value: "My edited combined question." } });
    view.rerender(<TooltipProvider><DocumentChatPanel {...props} questionSeed={{ ...seed }} /></TooltipProvider>);
    expect(input).toHaveValue("My edited combined question.");
    expect(send).not.toHaveBeenCalled();
    expect(createSession).not.toHaveBeenCalled();
    expect(streamSessionMessage).not.toHaveBeenCalled();
  });

  it("does not prepend the generic selection question to a focused reading seed", async () => {
    renderWithProviders(<DocumentChatPanel file={file} sessionId="" workspaceId={file.workspace_id}
      selection={{ file_id: file.id, document_revision_id: "revision", chunk_id: "chunk", locator: { page: 1 }, locator_label: "page:1", selected_text: "bank" }}
      questionSeed={{ id: "focused-reading", text: "Explain bank in this sentence.", insertMode: "append" }}
      onClearSelection={vi.fn()} onSessionChange={vi.fn()} />);
    await waitFor(() => expect(screen.getByRole("textbox", { name: "询问当前文档" })).toHaveValue("Explain bank in this sentence."));
    expect(streamSessionMessage).not.toHaveBeenCalled();
  });

  it("preserves explicit legacy auto-submit behavior without reapplying an already consumed seed", async () => {
    const send = vi.fn();
    const seed = { id: "legacy-auto-seed", text: "An explicit legacy question." };
    const props = { file, sessionId: "existing-document-session", workspaceId: file.workspace_id, selection: null, autoSubmitSeed: true, questionSeed: seed, onClearSelection: vi.fn(), onSessionChange: vi.fn(), onSendToFullChat: send };
    const view = renderWithProviders(<DocumentChatPanel {...props} />);
    await waitFor(() => expect(send).toHaveBeenCalledOnce());
    expect(send).toHaveBeenCalledWith(seed.text, expect.anything());
    const input = screen.getByRole("textbox", { name: "询问当前文档" });
    fireEvent.change(input, { target: { value: "My subsequent question." } });
    view.rerender(<TooltipProvider><DocumentChatPanel {...props} questionSeed={{ ...seed }} /></TooltipProvider>);
    expect(input).toHaveValue("My subsequent question.");
    expect(send).toHaveBeenCalledOnce();
  });

  it("searches across providers and forwards the selected model and effort when sending", async () => {
    const send = renderPanel();
    const trigger = await openMenu();
    const search = screen.getByRole("textbox", { name: "搜索模型" });
    await userEvent.type(search, "nonexistent-model");
    expect(screen.queryByRole("menuitemradio")).not.toBeInTheDocument();
    await userEvent.clear(search);
    await userEvent.type(search, "demo-model-b");
    await userEvent.click(screen.getByRole("menuitemradio", { name: /demo-model-b/ }));
    await waitFor(() => expect(trigger).toHaveAttribute("title", expect.stringContaining("demo-model-b")));
    await userEvent.click(trigger);
    await userEvent.click(screen.getByRole("menuitem", { name: /^思考强度/ }));
    const slider = screen.getByRole("slider");
    vi.spyOn(slider, "getBoundingClientRect").mockReturnValue({ left: 0, width: 400 } as DOMRect);
    fireEvent(slider, new MouseEvent("pointerdown", { bubbles: true, clientX: 300 }));
    fireEvent.pointerUp(slider);
    expect(slider).toHaveAttribute("aria-valuenow", "3");
    await userEvent.keyboard("{Escape}{Escape}");
    expect(trigger).toHaveTextContent("高");
    await userEvent.type(screen.getByRole("textbox", { name: "询问当前文档" }), "请解释这张图{Enter}");
    expect(send).toHaveBeenCalledWith("请解释这张图", {
      providerId: providers[1].id, modelId: "demo-model-b", responseMode: "agentic", thinkingMode: "high",
    });
  });

  it("remembers model changes for an existing session and supports fast mode", async () => {
    const send = renderPanel("existing-document-session");
    const trigger = await openMenu();
    await userEvent.click(screen.getByRole("menuitemradio", { name: /demo-model-b/ }));
    expect(getSessionComposerPrefs("existing-document-session").modelId).toBe("demo-model-b");
    await userEvent.click(trigger);
    await userEvent.click(screen.getByRole("menuitem", { name: /^响应模式/ }));
    await userEvent.click(screen.getByRole("menuitemradio", { name: "极速" }));
    await userEvent.keyboard("{Escape}{Escape}");
    expect(trigger).toHaveTextContent("极速");
    expect(getSessionComposerPrefs("existing-document-session")).toMatchObject({ responseMode: "fast", thinkingMode: "off" });
    await userEvent.type(screen.getByRole("textbox", { name: "询问当前文档" }), "解释{Enter}");
    expect(send).toHaveBeenCalledWith("解释", expect.objectContaining({ thinkingMode: "off", responseMode: "fast" }));
  });

  it("disables the selector when no model provider is available", async () => {
    vi.mocked(listProviders).mockResolvedValue([]);
    renderPanel();
    await waitFor(() => expect(listProviders).toHaveBeenCalled());
    expect(screen.getByRole("button", { name: "选择响应模式、思考力度和模型" })).toBeDisabled();
  });

  it("renders a single compact header and displays the referenced filename once inside the composer", async () => {
    const onPickSession = vi.fn();
    const onAddFiles = vi.fn();
    renderWithProviders(
      <DocumentChatPanel
        compactHeader
        file={file}
        onAddFiles={onAddFiles}
        onClearSelection={vi.fn()}
        onPickSession={onPickSession}
        onSessionChange={vi.fn()}
        selection={null}
        sessionId=""
        workspaceId={file.workspace_id}
      />,
    );
    const sessionSwitcher = await screen.findByRole("button", { name: "切换关联会话" });
    await userEvent.click(sessionSwitcher);
    expect(onPickSession).toHaveBeenCalledTimes(1);
    expect(screen.getAllByText(file.original_name)).toHaveLength(1);
    await userEvent.click(screen.getByRole("button", { name: "添加其他资料到对话" }));
    expect(onAddFiles).toHaveBeenCalledTimes(1);
    expect(screen.getByText("一起阅读这份资料")).toBeInTheDocument();
  });

  it("clears draft on new-chat click even in a fresh session and supports local image attachments", async () => {
    renderPanel();
    const input = await screen.findByLabelText("询问当前文档");
    await userEvent.type(input, "临时草稿");
    expect(input).toHaveValue("临时草稿");
    await userEvent.click(screen.getByRole("button", { name: "新建文档学习对话" }));
    expect(input).toHaveValue("");

    const fileInput = document.querySelector('input[type="file"]') as HTMLInputElement;
    const img = new File(["png"], "diagram.png", { type: "image/png" });
    await userEvent.upload(fileInput, img);
    expect(await screen.findByLabelText("待发送图片")).toBeInTheDocument();
    expect(screen.getByText("diagram.png")).toBeInTheDocument();
  });

  it("uses the rail composer and keeps its model selector beside the input", async () => {
    renderPanel();
    const input = await screen.findByLabelText("询问当前文档");
    expect(input.closest("form")).toHaveClass("rail-chat-composer");
    const model = screen.getByRole("button", { name: "选择响应模式、思考力度和模型" });
    expect(model.closest(".chat-composer__end")).not.toBeNull();
    expect(model.closest("header")).toBeNull();
    fireEvent.change(input, { target: { value: "第一行\n第二行" } });
    expect(input.closest("form")).toHaveClass("is-expanded");
    fireEvent.change(input, { target: { value: "" } });
    expect(input.closest("form")).not.toHaveClass("is-expanded");
    expect(screen.getByRole("button", { name: "开始语音输入" })).toBeInTheDocument();
  });

  it("preserves Shift+Enter and IME composition instead of sending", async () => {
    const send = renderPanel();
    const input = screen.getByLabelText("询问当前文档");
    fireEvent.change(input, { target: { value: "待确认的输入" } });
    fireEvent.keyDown(input, { key: "Enter", shiftKey: true });
    fireEvent.keyDown(input, { key: "Enter", isComposing: true });
    expect(send).not.toHaveBeenCalled();
  });

  it("inserts emoji and sends sticker-only messages with the file context", async () => {
    vi.mocked(searchStickers).mockResolvedValue({ candidates: [{ id: "sticker-1", name: "测试表情", content_hash: "hash", needs_description: false, semantics: { description: "测试" } }], total: 1 } as Awaited<ReturnType<typeof searchStickers>>);
    renderWithProviders(<DocumentChatPanel file={file} sessionId="" workspaceId={file.workspace_id} selection={null} onClearSelection={vi.fn()} onSessionChange={vi.fn()} />);
    const picker = screen.getByRole("button", { name: "选择表情包" });
    await waitFor(() => expect(picker).toBeEnabled());
    await userEvent.click(picker);
    await userEvent.click(screen.getByRole("button", { name: "小表情", exact: true }));
    await userEvent.click(screen.getByRole("button", { name: "插入小表情：开心" }));
    expect(screen.getByLabelText("询问当前文档")).toHaveValue("😀");
    await userEvent.clear(screen.getByLabelText("询问当前文档"));
    await userEvent.click(picker);
    await userEvent.click(screen.getByRole("button", { name: "表情包", exact: true }));
    await userEvent.click(await screen.findByRole("button", { name: "添加表情：测试表情" }));
    expect(screen.getByRole("list", { name: "待发送表情" })).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "发送文档问题" }));
    await waitFor(() => expect(streamSessionMessage).toHaveBeenCalledWith("created-document-session", expect.objectContaining({ content: "", sticker_ids: ["sticker-1"], file_ids: [file.id] }), expect.anything()));
    expect(screen.queryByRole("list", { name: "待发送表情" })).not.toBeInTheDocument();
  });

  it("keeps pasted images in the document attachment pipeline", async () => {
    renderPanel();
    const image = new File(["png"], "pasted-diagram.png", { type: "image/png" });
    fireEvent.paste(screen.getByLabelText("询问当前文档"), { clipboardData: { files: [image] } });
    expect(await screen.findByLabelText("待发送图片")).toBeInTheDocument();
    expect(screen.getByText("pasted-diagram.png")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "移除 pasted-diagram.png" }));
    expect(screen.queryByLabelText("待发送图片")).not.toBeInTheDocument();
  });

  it("renders assistant messages with the shared rail actions and original-text navigation", async () => {
    const locate = vi.fn();
    vi.mocked(listSessionMessages).mockResolvedValue([{
      id: "answer-1", role: "assistant", status: "completed", content: "资料中的重点", provider_trace: {},
      parts: [{ id: "text-1", type: "text", status: "completed", content: "资料中的重点" }, {
        id: "selection-1", type: "document_selection", status: "completed", content: "引用原文",
        data: { file_id: file.id, document_revision_id: "revision-1", locator: { page: 2 }, locator_label: "第 2 页" },
      }],
    }] as Awaited<ReturnType<typeof listSessionMessages>>);
    renderWithProviders(<DocumentChatPanel file={file} sessionId="document-messages" workspaceId={file.workspace_id} selection={null} onClearSelection={vi.fn()} onSessionChange={vi.fn()} onLocateSelection={locate} />);
    expect(await screen.findByRole("button", { name: "复制全文" })).toBeInTheDocument();
    expect(document.querySelector(".right-rail-rich-message__content")).not.toBeNull();
    await userEvent.click(await screen.findByRole("button", { name: "定位原文" }));
    expect(locate).toHaveBeenCalledWith(expect.objectContaining({ file_id: file.id, locator: { page: 2 }, selected_text: "引用原文" }));
  });

  it("does not create duplicate sessions while a send is preparing", async () => {
    let finishCreate!: (session: Awaited<ReturnType<typeof createSession>>) => void;
    vi.mocked(createSession).mockReturnValue(new Promise((resolve) => { finishCreate = resolve; }));
    renderWithProviders(<DocumentChatPanel file={file} sessionId="" workspaceId={file.workspace_id} selection={null} onClearSelection={vi.fn()} onSessionChange={vi.fn()} />);
    const input = screen.getByLabelText("询问当前文档");
    await waitFor(() => expect(input).toBeEnabled());
    fireEvent.change(input, { target: { value: "解释文档" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(createSession).toHaveBeenCalledTimes(1));
    fireEvent.keyDown(input, { key: "Enter" });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(createSession).toHaveBeenCalledTimes(1);
    finishCreate({ id: "created-document-session", status: "active" } as Awaited<ReturnType<typeof createSession>>);
    await waitFor(() => expect(streamSessionMessage).toHaveBeenCalledTimes(1));
  });
});
