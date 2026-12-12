import { useState } from "react";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { audioStudyTimedTranscript } from "@/test/fixtures/audio-study";
import { readAudioTimeline } from "@/lib/audio-timeline";
import { applyLocale } from "@/lib/i18n";
import { AudioSegmentDictation } from "./audio-segment-dictation";
import { AudioStudyContext, initialAudioStudyState, type AudioSegmentCommand } from "./audio-study-context";

const record = audioStudyTimedTranscript;
const segments = readAudioTimeline(record);
const study = { state: { ...initialAudioStudyState, ready: true, duration: 12 }, register: () => () => {}, publish: vi.fn(), request: vi.fn((_command: AudioSegmentCommand) => true) };
function Harness({ current = record, lines = segments }: { current?: typeof record; lines?: typeof segments }) {
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  return <AudioStudyContext.Provider value={study}><AudioSegmentDictation record={current} segments={lines} drafts={drafts} onDraftChange={(key, value) => setDrafts(previous => ({ ...previous, [key]: value }))} /></AudioStudyContext.Provider>;
}
const draft = () => screen.getByRole("textbox", { name: "本段听写" });
const compare = () => screen.getByRole("button", { name: "对照草稿", exact: true });
const type = (text: string) => fireEvent.change(draft(), { target: { value: text } });
beforeEach(() => { vi.clearAllMocks(); });

describe("explicit draft/ASR text comparison", () => {
  it("starts hidden and refuses an empty draft without playback", () => {
    render(<Harness />);
    expect(compare()).toBeDisabled();
    expect(screen.queryByRole("region", { name: "听写文本对照" })).not.toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "本段 ASR 参考" })).not.toBeInTheDocument();
    expect(study.request).not.toHaveBeenCalled();
  });

  it("shows both exact texts only on demand, without writes or a score", () => {
    render(<Harness />);
    type("The library open at nine");
    const writes = vi.spyOn(Storage.prototype, "setItem");
    fireEvent.click(compare());
    expect(screen.getByRole("region", { name: "本次对照草稿" }).textContent).toBe("The library open at nine");
    expect(screen.getByRole("region", { name: "本段 ASR 参考" }).textContent).toBe(segments[0].text);
    expect(screen.getByText("以下仅标出文本对齐差异，不计分。ASR 参考可能有误。")).toBeInTheDocument();
    expect(screen.queryByRole("progressbar")).not.toBeInTheDocument();
    expect(screen.queryByText(segments[1].text)).not.toBeInTheDocument();
    expect(screen.queryByText(record.transcript)).not.toBeInTheDocument();
    expect(draft()).toHaveValue("The library open at nine");
    expect(study.request).not.toHaveBeenCalled();
    expect(writes).not.toHaveBeenCalled();
    writes.mockRestore();
  });

  it("invalidates after editing and does not resurrect an old comparison after undo", () => {
    render(<Harness />);
    type("First draft"); fireEvent.click(compare());
    type("Revised draft");
    expect(screen.queryByRole("region", { name: "听写文本对照" })).not.toBeInTheDocument();
    expect(screen.getByRole("region", { name: "本段 ASR 参考" }).textContent).toBe(segments[0].text);
    expect(screen.getByText("草稿已修改，可重新对照。")).toBeInTheDocument();
    type("First draft");
    expect(screen.queryByRole("region", { name: "听写文本对照" })).not.toBeInTheDocument();
    fireEvent.click(compare());
    expect(screen.getByRole("region", { name: "听写文本对照" })).toBeInTheDocument();
  });

  it("hides the entire comparison and keeps manual reveal independent", () => {
    render(<Harness />);
    type("Independent draft"); fireEvent.click(compare());
    fireEvent.click(screen.getByRole("button", { name: "隐藏本段参考", exact: true }));
    expect(screen.queryByRole("region", { name: "听写文本对照" })).not.toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "本段 ASR 参考" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "查看本段参考", exact: true }));
    expect(screen.getByRole("region", { name: "本段 ASR 参考" }).textContent).toBe(segments[0].text);
    expect(screen.queryByRole("region", { name: "听写文本对照" })).not.toBeInTheDocument();
    expect(draft()).toHaveValue("Independent draft");
  });

  it("retains a draft but hides comparison when the provider reference changes", () => {
    const view = render(<Harness />);
    type("Keep my draft"); fireEvent.click(compare());
    view.rerender(<Harness current={{ ...record, updated_at: "2026-12-12T01:00:00Z" }} lines={[{ ...segments[0], text: "A revised provider reference." }]} />);
    expect(draft()).toHaveValue("Keep my draft");
    expect(screen.queryByRole("region", { name: "听写文本对照" })).not.toBeInTheDocument();
    expect(screen.queryByText("A revised provider reference.")).not.toBeInTheDocument();
    fireEvent.click(compare());
    expect(screen.getByRole("region", { name: "本段 ASR 参考" }).textContent).toBe("A revised provider reference.");
  });

  it.each(["workspace_id", "file_id", "id"] as const)("does not leak comparison or draft into another %s", field => {
    const view = render(<Harness />);
    type("Private draft"); fireEvent.click(compare());
    view.rerender(<Harness current={{ ...record, [field]: "other-scope" }} />);
    expect(draft()).toHaveValue("");
    expect(screen.queryByRole("region", { name: "听写文本对照" })).not.toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "本段 ASR 参考" })).not.toBeInTheDocument();
  });

  it("keeps segment drafts while re-hiding comparison on navigation", () => {
    render(<Harness />);
    type("First draft"); fireEvent.click(compare());
    fireEvent.click(screen.getByRole("button", { name: "下一段听写" }));
    expect(draft()).toHaveValue("");
    expect(screen.queryByRole("region", { name: "本段 ASR 参考" })).not.toBeInTheDocument();
    type("Second draft");
    fireEvent.click(screen.getByRole("button", { name: "上一段听写" }));
    expect(draft()).toHaveValue("First draft");
    expect(screen.queryByRole("region", { name: "听写文本对照" })).not.toBeInTheDocument();
  });

  it("does not acquire, stop or alter repeat playback while comparing or editing", () => {
    const view = render(<Harness />);
    type("Independent draft");
    fireEvent.click(screen.getByRole("button", { name: "复听本段" }));
    const command = study.request.mock.calls[0][0];
    fireEvent.click(compare()); type("Changed draft");
    expect(study.request).toHaveBeenCalledTimes(1);
    expect(command).toMatchObject({ action: "repeat", start: 0.5, end: 2.2 });
    view.unmount();
    expect(study.request).toHaveBeenCalledTimes(2);
    expect(study.request).toHaveBeenLastCalledWith({ ...command, action: "stop-repeat" });
  });

  it("keeps over-limit drafts editable and the full reference manually available", () => {
    render(<Harness />);
    const long = "x".repeat(4001);
    type(long);
    expect(compare()).toBeDisabled();
    expect(draft()).toHaveValue(long);
    fireEvent.click(screen.getByRole("button", { name: "查看本段参考" }));
    expect(screen.getByRole("region", { name: "本段 ASR 参考" }).textContent).toBe(segments[0].text);
  });

  it("does not equate identical text with a correct or independent answer", () => {
    render(<Harness />);
    type(segments[0].text); fireEvent.click(compare());
    expect(screen.getByText("草稿与当前转写文本相同；这不代表听写正确。")).toBeInTheDocument();
    expect(document.querySelectorAll("[data-dictation-difference]")).toHaveLength(0);
  });

  it("falls back to plain reference when local comparison is unavailable", () => {
    render(<Harness />);
    type("Different draft");
    const segmenter = vi.spyOn(Intl, "Segmenter").mockImplementation(() => { throw new Error("Unavailable fixture"); });
    try {
      fireEvent.click(compare());
      expect(screen.queryByRole("region", { name: "听写文本对照" })).not.toBeInTheDocument();
      expect(screen.getByRole("region", { name: "本段 ASR 参考" }).textContent).toBe(segments[0].text);
      expect(screen.getByText("本次差异对照未完成；草稿与参考未改写。")).toBeInTheDocument();
    } finally { segmenter.mockRestore(); }
  });

  it("provides English controls without calling a provider or synthesizer", () => {
    applyLocale("en-US");
    render(<Harness />);
    fireEvent.change(screen.getByRole("textbox", { name: "My segment dictation" }), { target: { value: "My own writing" } });
    fireEvent.click(screen.getByRole("button", { name: "Compare draft", exact: true }));
    expect(screen.getByRole("region", { name: "Compared draft" }).textContent).toBe("My own writing");
    expect(study.request).not.toHaveBeenCalled();
    act(() => applyLocale("zh-CN"));
    expect(screen.getByRole("region", { name: "本次对照草稿" })).toBeInTheDocument();
  });
});
