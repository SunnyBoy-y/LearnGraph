import { fireEvent, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Route, Routes } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { apiClient } from "@/api/client";
import { CompactModelPicker } from "@/components/shared/compact-model-picker";
import { TooltipProvider } from "@/components/ui/tooltip";
import { ChannelHubPage } from "@/features/channels/channel-hub-page";
import { RailConversationComposer } from "@/features/chat/rail-conversation";
import { MemoryReportComposer } from "@/features/memory/components/memory-report-composer";
import { ScheduleDiscovery } from "@/features/schedules/schedule-discovery";
import { startDictationOrchestrator, type DictationOrchestratorOptions } from "@/lib/dictation-orchestrator";
import { renderWithProviders } from "@/test/render";

vi.mock("@/features/auth/auth-context-value", () => ({
  useAuth: () => ({ workspaceId: "ws-1", user: { id: "u-1", username: "tester" } }),
}));

vi.mock("@/lib/dictation-orchestrator", () => ({
  dictationOrchestratorSupported: () => true,
  startDictationOrchestrator: vi.fn(),
}));

vi.mock("@/features/settings/im-channels-settings", () => ({
  IMChannelsSettings: () => <div data-testid="mock-im-settings" />,
}));

describe("every composer exposes microphone dictation and model selection", () => {
  let channelModel: { preferred_provider_id: string | null; preferred_model_id: string | null };
  beforeEach(() => {
    vi.restoreAllMocks();
    channelModel = { preferred_provider_id: null, preferred_model_id: null };
    vi.spyOn(apiClient, "patch").mockImplementation(async (_path, body) => {
      const selection = body as { provider_id: string | null; model_id: string | null };
      channelModel = { preferred_provider_id: selection.provider_id, preferred_model_id: selection.model_id };
      return channelModel;
    });
    Element.prototype.scrollIntoView = vi.fn();
    vi.spyOn(apiClient, "get").mockImplementation(async (path: string) => {
      if (path === "/providers") {
        return [
          {
            id: "prov-1",
            provider_type: "openai_compatible_chat",
            display_name: "Test Provider",
            enabled: true,
            remote_capability: true,
            capabilities: {
              default_model: "model-alpha",
              discovered_model_ids: ["model-alpha", "model-beta"],
            },
          },
          {
            id: "asr-1",
            provider_type: "openai_compatible_transcription",
            display_name: "ASR",
            enabled: true,
            remote_capability: true,
            capabilities: { default_transcription_model_id: "whisper-1" },
          },
        ];
      }
      if (path === "/providers/prov-1/models") {
        return {
          provider_id: "prov-1",
          status: "ok",
          models: [
            { id: "model-alpha", roles: ["llm"], enabled: true, remote: true, streaming: true },
            { id: "model-beta", roles: ["llm"], enabled: true, remote: true, streaming: true },
          ],
        };
      }
      if (path === "/settings") return [];
      if (path === "/schedules/suggestions") return { suggestions: [] };
      if (path === "/living-agent/identities") return [];
      if (path === "/im/hub/conversations") {
        return {
          personal_workspace: true,
          durable_queue_enabled: true,
          conversations: [
            {
              id: "conv-1",
              platform: "wechat",
              title: "微信 · 学习助手",
              connection: "wechat:bot1",
              external_conversation_id: "wx_1",
              configured: true,
              bound: true,
              connected: true,
              connection_status: "connected",
              session_expired: false,
              can_send: true,
              can_send_reason: null,
              has_context_token: true,
              last_error: null,
              default_session_id: null,
              ...channelModel,
              active_reply_in_progress: false,
              last_message_at: null,
              last_message_preview: "",
              message_count: 0,
            },
          ],
        };
      }
      if (path.startsWith("/im/hub/conversations/conv-1/messages")) {
        return {
          conversation_id: "conv-1",
          platform: "wechat",
          title: "微信 · 学习助手",
          default_session_id: null,
          messages: [],
        };
      }
      return [];
    });
  });

  it("CompactModelPicker lists workspace models and notifies selection", async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    renderWithProviders(
      <CompactModelPicker
        workspaceId="ws-1"
        providerId=""
        modelId=""
        onChange={onChange}
        ariaLabel="选择通用模型"
      />,
    );
    const trigger = screen.getByRole("button", { name: "选择通用模型" });
    await waitFor(() => expect(trigger).toBeEnabled());
    await user.click(trigger);
    const option = await screen.findByRole("menuitemradio", { name: /model-beta/ });
    await user.click(option);
    expect(onChange).toHaveBeenCalledWith({ providerId: "prov-1", modelId: "model-beta" });
  });

  it("RailConversationComposer renders microphone button and writes dictated text", async () => {
    let options!: DictationOrchestratorOptions;
    vi.mocked(startDictationOrchestrator).mockImplementation(async (value) => {
      options = value;
      return { stop: async () => { options.onFinal("侧边对话语音测试"); }, abort: vi.fn() };
    });
    const onChange = vi.fn();
    renderWithProviders(
      <TooltipProvider>
        <RailConversationComposer
          workspaceId="ws-1"
          value=""
          onChange={onChange}
          onSubmit={vi.fn()}
          onStop={vi.fn()}
          busy={false}
          label="侧边会话输入"
          placeholder="输入消息…"
          sendLabel="发送侧边会话消息"
        />
      </TooltipProvider>,
    );
    await waitFor(() => expect(apiClient.get).toHaveBeenCalledWith("/providers", undefined));
    const mic = screen.getByRole("button", { name: "开始语音输入" });
    await waitFor(() => expect(mic).toBeEnabled());
    fireEvent.click(mic);
    await screen.findByRole("button", { name: "停止语音输入" });
    fireEvent.click(screen.getByRole("button", { name: "停止语音输入" }));
    await waitFor(() => expect(onChange).toHaveBeenCalledWith("侧边对话语音测试"));
  });

  it("MemoryReportComposer exposes microphone button alongside model picker", () => {
    renderWithProviders(
      <TooltipProvider>
        <MemoryReportComposer
          busy={false}
          draft=""
          inputRef={{ current: null }}
          modelId=""
          onClearSelection={vi.fn()}
          onDraftChange={vi.fn()}
          onModelChange={vi.fn()}
          onSubmit={vi.fn()}
          providerId=""
          selection={null}
        />
      </TooltipProvider>,
    );
    expect(screen.getByRole("button", { name: "选择记忆整理模型" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "开始语音输入" })).toBeInTheDocument();
  });

  it("ScheduleDiscovery exposes both model picker and microphone button", async () => {
    renderWithProviders(
      <TooltipProvider>
        <ScheduleDiscovery workspaceId="ws-1" onManualCreate={vi.fn()} />
      </TooltipProvider>,
    );
    expect(screen.getByRole("button", { name: "选择定时任务对话模型" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "开始语音输入" })).toBeInTheDocument();
  });

  it("ChannelHubPage exposes model picker in agent mode and microphone button, and forwards chosen model", async () => {
    const user = userEvent.setup();
    const postSpy = vi.spyOn(apiClient, "post").mockResolvedValue({
      mode: "agent",
      ok: true,
      partial: false,
      message: null,
    });
    renderWithProviders(
      <TooltipProvider>
        <Routes>
          <Route path="/w/:workspaceId/channels" element={<ChannelHubPage />} />
        </Routes>
      </TooltipProvider>,
      { initialEntries: ["/w/ws-1/channels"] },
    );
    const modelBtn = await screen.findByRole("button", { name: "选择渠道对话模型" });
    expect(screen.getByRole("button", { name: "开始语音输入" })).toBeInTheDocument();
    await waitFor(() => expect(modelBtn).toBeEnabled());
    await user.click(modelBtn);
    await user.click(await screen.findByRole("menuitemradio", { name: /model-beta/ }));
    await waitFor(() => expect(modelBtn).toHaveTextContent("model-beta"));
    await waitFor(() => expect(modelBtn).toBeEnabled());
    const textarea = screen.getByPlaceholderText(/输入任务，让 AI 处理并发送到微信/);
    await user.type(textarea, "帮我整理今天的学习计划");
    await user.click(screen.getByRole("button", { name: "发送" }));
    await waitFor(() =>
      expect(postSpy).toHaveBeenCalledWith(
        "/im/hub/conversations/conv-1/send",
        expect.objectContaining({
          mode: "agent",
          provider_id: "prov-1",
          model_id: "model-beta",
        }),
        undefined,
      ),
    );
  });
});
