import "@/test/pdfjs-polyfills";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { discoverProviderModels, listProviders } from "@/api/providers";
import { listSessionMessages, listSessions } from "@/api/sessions";
import { documentPreviewFile as file, documentPreviewModels, documentPreviewProviders as providers } from "@/test/fixtures/document-model";
import { getSessionComposerPrefs } from "@/lib/session-composer-prefs";
import { renderWithProviders } from "@/test/render";
import { DocumentChatPanel } from "./document-chat-panel";

vi.mock("@/api/providers", () => ({ listProviders: vi.fn(), discoverProviderModels: vi.fn() }));
vi.mock("@/api/sessions", () => ({
  listSessions: vi.fn(), listSessionMessages: vi.fn(), createSession: vi.fn(),
  streamSessionMessage: vi.fn(), cancelSessionMessage: vi.fn(),
}));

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
  await screen.findByRole("menuitemradio", { name: /demo-model-b/ });
  return trigger;
}

describe("document chat model selector", () => {
  beforeEach(() => {
    vi.mocked(listProviders).mockResolvedValue(providers);
    vi.mocked(discoverProviderModels).mockImplementation(async (id) => ({
      provider_id: id, status: "ok", models: documentPreviewModels(providers.find((provider) => provider.id === id)!),
    }));
    vi.mocked(listSessions).mockResolvedValue([]);
    vi.mocked(listSessionMessages).mockResolvedValue([]);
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
    const slider = screen.getByRole("slider");
    vi.spyOn(slider, "getBoundingClientRect").mockReturnValue({ left: 0, width: 400 } as DOMRect);
    fireEvent(slider, new MouseEvent("pointerdown", { bubbles: true, clientX: 300 }));
    fireEvent.pointerUp(slider);
    expect(slider).toHaveAttribute("aria-valuenow", "3");
    await userEvent.keyboard("{Escape}");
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
    await userEvent.click(screen.getByRole("radio", { name: "极速" }));
    await userEvent.keyboard("{Escape}");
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
});
