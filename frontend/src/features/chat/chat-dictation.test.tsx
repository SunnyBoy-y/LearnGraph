import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { Route, Routes } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { apiClient } from "@/api/client";
import { TooltipProvider } from "@/components/ui/tooltip";
import { deferred } from "@/test/async";
import { renderWithProviders } from "@/test/render";
import { startDictationOrchestrator, type DictationOrchestratorOptions } from "@/lib/dictation-orchestrator";
import { ChatCanvasPage } from "./chat-pages";
import * as chatViewport from "./chat-viewport";

vi.mock("@/features/auth/auth-context-value", () => ({ useAuth: () => ({ workspaceId: "test-workspace", username: "tester", effectivePermissions: [] }) }));
vi.mock("@/lib/dictation-orchestrator", () => ({ dictationOrchestratorSupported: () => true, startDictationOrchestrator: vi.fn() }));

describe("composer ASR", () => {
  let cleanupEnabled = false;
  beforeEach(() => {
    cleanupEnabled = false;
    vi.spyOn(apiClient, "get").mockImplementation(async (path) => {
      if (path === "/providers") return [
        { id: "model", provider_type: "openai_compatible_chat", display_name: "模型", enabled: true, remote_capability: true, capabilities: { default_model: "test-model" } },
        { id: "asr", provider_type: "openai_compatible_transcription", display_name: "ASR", enabled: true, remote_capability: true, capabilities: { default_transcription_model_id: "whisper-1" } },
      ];
      if (path === "/providers/model/models") return { provider_id: "model", status: "ok", models: [{ id: "test-model", roles: ["llm"], enabled: true, remote: true, streaming: true }] };
      if (path === "/settings") return [
        { key: "chat.default_response_mode", value: { response_mode: "fast" } },
        ...(cleanupEnabled ? [{ key: "chat.dictation_cleanup", value: { enabled: true } }] : []),
      ];
      return [];
    });
    vi.spyOn(apiClient, "post").mockRejectedValue(new Error("Unexpected write"));
    vi.spyOn(apiClient, "postSse").mockImplementation(() => (async function* () {})());
  });

  async function open() {
    const view = renderWithProviders(<TooltipProvider><Routes><Route path="/w/:workspaceId/chat/:sessionId" element={<ChatCanvasPage />} /></Routes></TooltipProvider>, { initialEntries: ["/w/test-workspace/chat/new"] });
    await waitFor(() => expect(screen.getByRole("button", { name: "开始语音输入" })).toBeEnabled());
    return { ...view, input: view.container.querySelector("textarea")! };
  }
  async function hold(input: HTMLTextAreaElement) {
    fireEvent.pointerDown(input, { button: 0, clientY: 300, pointerId: 1, pointerType: "mouse" });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 550)); });
    await waitFor(() => expect(startDictationOrchestrator).toHaveBeenCalledOnce());
  }

  it("retains edits made after stop while the single cleanup request finishes", async () => {
    cleanupEnabled = true;
    const result = deferred<{ text: string }>();
    let options!: DictationOrchestratorOptions;
    vi.mocked(startDictationOrchestrator).mockImplementation(async value => {
      options = value;
      return { stop: vi.fn(async () => {}), abort: vi.fn() };
    });
    const input = (await open()).input;
    const cleanup = vi.fn(() => result.promise);
    vi.mocked(apiClient.post).mockImplementation(async path => {
      if (path === "/sessions/dictation/cleanup") return cleanup();
      throw new Error("Unexpected write");
    });
    fireEvent.click(screen.getByRole("button", { name: "开始语音输入" }));
    await screen.findByRole("button", { name: "停止语音输入" });
    act(() => options.onFinal("原始听写"));
    expect(input).toHaveValue("原始听写");
    expect(cleanup).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "停止语音输入" }));
    await waitFor(() => expect(cleanup).toHaveBeenCalledOnce());
    fireEvent.change(input, { target: { value: "手动修改" } });
    await act(async () => { result.resolve({ text: "迟到的整理结果" }); await result.promise; });
    expect(input).toHaveValue("手动修改");
    expect(cleanup).toHaveBeenCalledOnce();
    expect(apiClient.postSse).not.toHaveBeenCalled();
  });

  it("starts configured ASR on hold and waits for the final result after release", async () => {
    let options!: DictationOrchestratorOptions;
    const drain = deferred<void>();
    const upload = vi.spyOn(apiClient, "upload").mockResolvedValue({ text: "真正的 ASR 转写" });
    const stop = vi.fn(async () => { await drain.promise; options.onFinal(await options.transcribeSegment(new Blob(["audio"], { type: "audio/webm" }))); });
    vi.mocked(startDictationOrchestrator).mockImplementation(async (value) => { options = value; return { stop, abort: vi.fn() }; });
    const { input } = await open();
    await hold(input);
    expect(options.transcribeSegment).toBeTypeOf("function");
    fireEvent.pointerUp(input, { clientY: 300, pointerId: 1 });
    expect(stop).toHaveBeenCalledOnce();
    expect(screen.getByRole("status", { name: "正在转写语音" })).toBeInTheDocument();
    expect(apiClient.post).not.toHaveBeenCalledWith("/sessions", expect.anything(), expect.anything());
    expect(apiClient.postSse).not.toHaveBeenCalled();
    await act(async () => { drain.resolve(); });
    expect(upload).toHaveBeenCalledWith("/sessions/dictation/transcriptions", expect.any(FormData));
    const form = upload.mock.calls[0][1];
    expect(form.get("provider_id")).toBe("asr");
    expect(form.get("model_id")).toBe("whisper-1");
    await waitFor(() => expect(apiClient.post).toHaveBeenCalledWith("/sessions", expect.anything(), expect.anything()));
  });

  it("stops a late ASR startup when released during microphone permission", async () => {
    const startup = deferred<{ stop: () => Promise<void>; abort: () => void }>();
    vi.mocked(startDictationOrchestrator).mockReturnValue(startup.promise);
    const { input } = await open();
    await hold(input);
    fireEvent.pointerUp(input, { clientY: 300 });
    const stop = vi.fn().mockResolvedValue(undefined);
    await act(async () => startup.resolve({ stop, abort: vi.fn() }));
    expect(stop).toHaveBeenCalledOnce();
    expect(screen.queryByRole("status", { name: "正在转写语音" })).not.toBeInTheDocument();
    expect(apiClient.post).not.toHaveBeenCalledWith("/sessions", expect.anything(), expect.anything());
    expect(apiClient.postSse).not.toHaveBeenCalled();
  });

  it.each(["swipe", "cancel", "unmount"])("aborts late startup after %s without sending", async (cancel) => {
    const startup = deferred<{ stop: () => Promise<void>; abort: () => void }>();
    vi.mocked(startDictationOrchestrator).mockReturnValue(startup.promise);
    const { input, unmount } = await open();
    await hold(input);
    if (cancel === "unmount") unmount();
    else if (cancel === "cancel") fireEvent.pointerCancel(input);
    else fireEvent.pointerUp(input, { clientY: 150 });
    const abort = vi.fn();
    const stop = vi.fn();
    await act(async () => startup.resolve({ stop, abort }));
    expect(abort).toHaveBeenCalled();
    expect(stop).not.toHaveBeenCalled();
    expect(apiClient.post).not.toHaveBeenCalledWith("/sessions", expect.anything(), expect.anything());
    expect(apiClient.postSse).not.toHaveBeenCalled();
  });

  it("keeps only cancel, stop and send alongside live transcription on mobile", async () => {
    vi.spyOn(chatViewport, "usePhoneLayout").mockReturnValue(true);
    let options!: DictationOrchestratorOptions;
    const abort = vi.fn();
    vi.mocked(startDictationOrchestrator).mockImplementation(async value => {
      options = value;
      return { stop: vi.fn(), abort };
    });
    const { input } = await open();
    fireEvent.click(screen.getByRole("button", { name: "开始语音输入" }));
    const bar = (await screen.findByRole("status", { name: "正在聆听" })).closest<HTMLElement>(".chat-voice-bar")!;
    expect(within(bar).getAllByRole("button").map(button => button.getAttribute("aria-label")))
      .toEqual(["取消语音输入", "停止语音输入", "发送语音转写"]);
    expect(input).toHaveValue("");
    act(() => options.onPartial("对。嗯。"));
    expect(input).toHaveValue("对。嗯。");
    expect(within(bar).queryByRole("button", { name: "语音输入选项" })).toBeNull();
    fireEvent.click(within(bar).getByRole("button", { name: "取消语音输入" }));
    expect(abort).toHaveBeenCalledOnce();
    expect(input).toHaveValue("");
    expect(apiClient.postSse).not.toHaveBeenCalled();
  });

  it("shows the dotted bar for click dictation and preserves stop-time text", async () => {
    let options!: DictationOrchestratorOptions;
    const drain = deferred<void>();
    const stop = vi.fn(async () => {
      options.onFinal("停止后返回的文字");
      await drain.promise;
    });
    vi.mocked(startDictationOrchestrator).mockImplementation(async (value) => {
      options = value;
      return { stop, abort: vi.fn() };
    });
    const { input } = await open();
    fireEvent.click(screen.getByRole("button", { name: "开始语音输入" }));
    await screen.findByRole("button", { name: "取消语音输入" });
    expect(screen.getByRole("button", { name: "语音输入选项" })).toBeEnabled();
    await act(async () => {});
    fireEvent.click(screen.getByRole("button", { name: "停止语音输入" }));
    expect(stop).toHaveBeenCalledOnce();
    await waitFor(() => expect(input.value).toBe("停止后返回的文字"));
    expect(screen.getByRole("status", { name: "正在转写语音" })).toBeInTheDocument();
    await act(async () => { drain.resolve(); });
    await waitFor(() => expect(screen.queryByRole("button", { name: "取消语音输入" })).not.toBeInTheDocument());
    expect(input).toHaveValue("停止后返回的文字");
    expect(apiClient.postSse).not.toHaveBeenCalled();
  });
});
