import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/api/voice", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/api/voice")>(),
  getVoiceCapabilities: async () => ({ agent_capabilities: [], voice_provider_ready: true }),
}));

import { VoiceLatencyRail } from "./voice-debug-panel";
import { VOICE_LATENCY_HOLD_MS, type VoiceLatencyStage } from "./voice-latency";
import { markVoiceLatency, resetVoiceLatency } from "./voice-latency-store";
import { ingestVoiceRtviMessage, voiceSessionController as controller } from "./voice-session-controller";

function renderRail(sessionId = "call") {
  return render(<VoiceLatencyRail workspaceId="workspace" sessionId={sessionId} />);
}

let readySequence = 0;
function ready() {
  const event_seq = ++readySequence;
  act(() => ingestVoiceRtviMessage(JSON.stringify({
    label: "rtvi-ai", type: "server-message",
    data: { event: { event_id: `ready-${event_seq}`, event_seq, type: "session.ready", payload: {} } },
  })));
}

function mark(stage: VoiceLatencyStage, at: number, detail?: string) {
  markVoiceLatency({ stage, at, detail, source: stage === "userDone" ? "rtvi" : "ledger" });
}

function voiceTurn(start: number, latency: number) {
  mark("userDone", start);
  mark("botSpeaking", start + latency);
  mark("answerDone", start + latency + 30);
}

function toggleDiagnostics() {
  fireEvent.click(screen.getByText("高级诊断"));
}

describe("VoiceLatencyRail", () => {
  beforeEach(async () => {
    controller.open("workspace", "call");
    resetVoiceLatency();
    await Promise.resolve();
  });

  afterEach(() => {
    cleanup();
    controller.disconnect({ preserveLatency: false });
  });

  it("未连接只显示简洁空态，字幕计数器默认折叠", () => {
    const { container } = renderRail();
    expect(screen.getByRole("status").textContent).toBe("未连接");
    expect(screen.getByText("等待语音通话")).toBeTruthy();
    expect(screen.queryByRole("region", { name: "阶段瀑布图" })).toBeNull();
    expect(container.querySelector("details")?.open).toBe(false);
    toggleDiagnostics();
    expect(container.querySelector("details")?.open).toBe(true);
    expect(screen.getByText(/queued 0/)).toBeTruthy();
    expect(screen.queryByText(/最近接受/)).toBeNull();
  });

  it("通话中只在采集到有效事件后显示数字，瀑布图按同一时间轴保留重叠", () => {
    renderRail();
    ready();
    expect(screen.getByRole("status").textContent).toBe("通话中");
    expect(screen.getByText("等待延迟数据")).toBeTruthy();
    expect(screen.getByText(/麦克风降噪/)).toBeTruthy();
    act(() => {
      mark("userStarted", 50);
      mark("userDone", 100);
      mark("llmStart", 125);
      mark("llmFirst", 225);
      mark("asrFinal", 250, "今天的天气");
      mark("sentenceQueued", 300);
      mark("botSpeaking", 400);
    });
    expect(screen.getByLabelText("端到端延迟").textContent).toBe("300 ms");
    const waterfall = screen.getByRole("region", { name: "阶段瀑布图" });
    expect(within(waterfall).getByText("150 ms")).toBeTruthy();
    expect(within(waterfall).getAllByText("100 ms")).toHaveLength(2);
    expect(waterfall.querySelector('[data-stage="llm"] span[style]')?.getAttribute("style")).toContain("8.333");
    expect(waterfall.querySelector('[data-stage="asr"] span[style]')?.getAttribute("style")).toContain("50%");
    expect(screen.queryByText(/TTS 首帧|打断响应/)).toBeNull();
    toggleDiagnostics();
    expect(screen.getByText(/识别：今天的天气/)).toBeTruthy();
    expect(screen.getByText(/导师出声：.*账本事件/)).toBeTruthy();
  });

  it("乱序阶段不显示；识别起点的读数不会混入语音延迟趋势", () => {
    ready();
    mark("userStarted", 50);
    mark("asrFinal", 170);
    mark("llmFirst", 200);
    mark("llmStart", 250);
    mark("botSpeaking", 400);
    renderRail();
    expect(screen.queryByLabelText("端到端延迟")).toBeNull();
    expect(screen.getByLabelText("识别落定 → 播放开始信号").textContent).toBe("230 ms");
    expect(screen.queryByRole("region", { name: "阶段瀑布图" })).toBeNull();
    expect(screen.queryByRole("region", { name: "延迟趋势" })).toBeNull();
  });

  it("字幕与回合诊断保留挂起和丢弃计数", () => {
    markVoiceLatency({ at: 100, source: "ledger", stage: "sentenceQueued", turnId: "unknown" });
    renderRail();
    toggleDiagnostics();
    expect(screen.getByText(/待归位 1 · 丢弃无主事件 0/)).toBeTruthy();
    act(() => mark("userStarted", 100 + VOICE_LATENCY_HOLD_MS + 1));
    expect(screen.getByText(/待归位 0 · 丢弃无主事件 1/)).toBeTruthy();
  });

  it("挂断后保留可用结果，最后一个未完成轮次不覆盖读数；更多菜单可清空", async () => {
    ready();
    voiceTurn(100, 300);
    voiceTurn(500, 240);
    mark("userStarted", 800);
    renderRail();
    expect(screen.getByText("第 3 轮正在采集")).toBeTruthy();
    act(() => controller.disconnect());
    expect(screen.getByRole("status").textContent).toBe("通话结束");
    expect(screen.getByLabelText("端到端延迟").textContent).toBe("240 ms");
    expect(screen.getByRole("img", { name: /第 1 轮：300 ms；第 2 轮：240 ms/ })).toBeTruthy();
    expect(screen.queryByText(/麦克风降噪/)).toBeNull();
    expect(screen.queryByText("清空记录")).toBeNull();
    fireEvent.keyDown(screen.getByRole("button", { name: "语音延迟更多操作" }), { key: "Enter" });
    fireEvent.click(await screen.findByRole("menuitem", { name: "清空记录" }));
    expect(screen.getByText("本次通话没有可用的延迟数据")).toBeTruthy();
  });

  it("零样本的通话也可结束，切换会话不显示上一通的结果", () => {
    ready();
    act(() => controller.disconnect());
    const { rerender } = renderRail();
    expect(screen.getByRole("status").textContent).toBe("通话结束");
    expect(screen.getByText("本次通话没有可用的延迟数据")).toBeTruthy();
    rerender(<VoiceLatencyRail workspaceId="workspace" sessionId="other" />);
    expect(screen.getByRole("status").textContent).toBe("未连接");
    act(() => controller.open("workspace", "other"));
    expect(screen.getByText("等待语音通话")).toBeTruthy();
  });

  it("打字回合单独命名且不进入语音趋势", () => {
    ready();
    voiceTurn(100, 300);
    markVoiceLatency({ stage: "userDone", at: 500, source: "typed", kind: "text" });
    mark("botSpeaking", 700);
    renderRail();
    expect(screen.getByLabelText("文字发送 → 播放开始信号").textContent).toBe("200 ms");
    expect(screen.getByRole("img", { name: "第 1 轮：300 ms" })).toBeTruthy();
  });
});
