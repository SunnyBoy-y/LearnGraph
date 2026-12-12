import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { applyLocale } from "@/lib/i18n";
import { audioStudyTranscript } from "@/test/fixtures/audio-study";
import { AudioTranscriptPanel } from "./audio-transcript-panel";
import { AudioStudyContext, initialAudioStudyState, type AudioSegmentCommand } from "./audio-study-context";

const segments = [
  { start: 0.5, end: 2.2, text: "First private ASR reference." },
  { start: 3, end: 5, text: "Second private ASR reference." },
];
const record = { ...audioStudyTranscript, provider_trace: { transcript_timeline: { version: 1, source: "provider", segments } } };
const props = () => ({ record, loading: false, error: null, retrying: false, onReload: vi.fn(), transcribing: false, onTranscribe: vi.fn(), providerState: "missing" as const });
function context() { return { state: { ...initialAudioStudyState, ready: true, duration: 12 }, register: () => () => {}, publish: vi.fn(), request: vi.fn((_command: AudioSegmentCommand) => true) }; }

describe("original-audio segment dictation", () => {
  it("requires actual segment timestamps and never estimates them for a legacy transcript", () => {
    render(<AudioTranscriptPanel {...props()} record={audioStudyTranscript} />);
    expect(screen.queryByRole("tab", { name: "逐段听写" })).not.toBeInTheDocument();
  });

  it("opens without playback, writes or revealed references", async () => {
    const study = context();
    const callbacks = props();
    render(<AudioStudyContext.Provider value={study}><AudioTranscriptPanel {...callbacks} /></AudioStudyContext.Provider>);
    await userEvent.click(screen.getByRole("tab", { name: "逐段听写" }));
    expect(screen.queryByText(segments[0].text)).not.toBeInTheDocument();
    expect(screen.queryByText(segments[1].text)).not.toBeInTheDocument();
    expect(screen.queryByText(audioStudyTranscript.transcript)).not.toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "本段听写" })).toHaveValue("");
    expect(study.request).not.toHaveBeenCalled();
    expect(callbacks.onTranscribe).not.toHaveBeenCalled();
    expect(callbacks.onReload).not.toHaveBeenCalled();
  });

  it("retains each segment's temporary draft and re-hides references on navigation", async () => {
    const study = context();
    render(<AudioStudyContext.Provider value={study}><AudioTranscriptPanel {...props()} /></AudioStudyContext.Provider>);
    await userEvent.click(screen.getByRole("tab", { name: "逐段听写" }));
    const writes = vi.spyOn(Storage.prototype, "setItem");
    fireEvent.change(screen.getByRole("textbox", { name: "本段听写" }), { target: { value: "First independent draft" } });
    fireEvent.click(screen.getByRole("button", { name: "查看本段参考" }));
    expect(screen.getByRole("region", { name: "本段 ASR 参考" })).toHaveTextContent(segments[0].text);
    fireEvent.click(screen.getByRole("button", { name: "下一段听写" }));
    expect(screen.getByRole("textbox", { name: "本段听写" })).toHaveValue("");
    expect(screen.queryByText(segments[1].text)).not.toBeInTheDocument();
    fireEvent.change(screen.getByRole("textbox", { name: "本段听写" }), { target: { value: "Second independent draft" } });
    fireEvent.click(screen.getByRole("button", { name: "上一段听写" }));
    expect(screen.getByRole("textbox", { name: "本段听写" })).toHaveValue("First independent draft");
    expect(screen.queryByRole("region", { name: "本段 ASR 参考" })).not.toBeInTheDocument();
    expect(study.request).not.toHaveBeenCalled();
    expect(writes).not.toHaveBeenCalled();
    writes.mockRestore();
  });

  it("plays only explicitly, then releases only its own repeat when changing segments", async () => {
    const study = context();
    render(<AudioStudyContext.Provider value={study}><AudioTranscriptPanel {...props()} /></AudioStudyContext.Provider>);
    await userEvent.click(screen.getByRole("tab", { name: "逐段听写" }));
    fireEvent.click(screen.getByRole("button", { name: "复听本段" }));
    expect(study.request).toHaveBeenCalledExactlyOnceWith({ start: 0.5, end: 2.2, action: "repeat", ownerId: expect.any(String) });
    fireEvent.click(screen.getByRole("button", { name: "下一段听写" }));
    expect(study.request).toHaveBeenLastCalledWith({ ...study.request.mock.calls[0][0], action: "stop-repeat" });
    expect(study.request).toHaveBeenCalledTimes(2);
    fireEvent.click(screen.getByRole("button", { name: "定位本段" }));
    expect(study.request).toHaveBeenLastCalledWith({ start: 3, end: 5, action: "locate", ownerId: expect.any(String) });
  });

  it("stops its own repeat on mode exit while preserving segment and whole-audio drafts separately", async () => {
    const study = context();
    render(<AudioStudyContext.Provider value={study}><AudioTranscriptPanel {...props()} /></AudioStudyContext.Provider>);
    await userEvent.click(screen.getByRole("tab", { name: "盲听", exact: true }));
    fireEvent.change(screen.getByRole("textbox", { name: "我的听写" }), { target: { value: "Whole-audio draft" } });
    await userEvent.click(screen.getByRole("tab", { name: "逐段听写" }));
    fireEvent.change(screen.getByRole("textbox", { name: "本段听写" }), { target: { value: "Segment draft" } });
    fireEvent.click(screen.getByRole("button", { name: "复听本段" }));
    await userEvent.click(screen.getByRole("tab", { name: "盲听", exact: true }));
    expect(study.request).toHaveBeenLastCalledWith({ ...study.request.mock.calls[0][0], action: "stop-repeat" });
    expect(screen.getByRole("textbox", { name: "我的听写" })).toHaveValue("Whole-audio draft");
    await userEvent.click(screen.getByRole("tab", { name: "逐段听写" }));
    expect(screen.getByRole("textbox", { name: "本段听写" })).toHaveValue("Segment draft");
  });

  it("hides changed ASR text without replacing a draft at the same interval", async () => {
    const study = context();
    const view = render(<AudioStudyContext.Provider value={study}><AudioTranscriptPanel {...props()} /></AudioStudyContext.Provider>);
    await userEvent.click(screen.getByRole("tab", { name: "逐段听写" }));
    fireEvent.change(screen.getByRole("textbox", { name: "本段听写" }), { target: { value: "Keep original writing" } });
    fireEvent.click(screen.getByRole("button", { name: "查看本段参考" }));
    const revised = { ...record, provider_trace: { transcript_timeline: { version: 1, source: "provider", segments: [{ ...segments[0], text: "Revised reference" }] } } };
    view.rerender(<AudioStudyContext.Provider value={study}><AudioTranscriptPanel {...props()} record={revised} /></AudioStudyContext.Provider>);
    expect(screen.queryByText("Revised reference")).not.toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "本段听写" })).toHaveValue("Keep original writing");
    fireEvent.click(screen.getByRole("button", { name: "查看本段参考" }));
    expect(screen.getByRole("region", { name: "本段 ASR 参考" })).toHaveTextContent("Revised reference");
  });

  it("does not leak drafts into another file with the same segment timing", async () => {
    const view = render(<AudioTranscriptPanel {...props()} />);
    await userEvent.click(screen.getByRole("tab", { name: "逐段听写" }));
    fireEvent.change(screen.getByRole("textbox", { name: "本段听写" }), { target: { value: "First file answer" } });
    view.rerender(<AudioTranscriptPanel {...props()} record={{ ...record, file_id: "second-file" }} />);
    expect(screen.getByRole("textbox", { name: "本段听写" })).toHaveValue("");
  });

  it("does not expose the full transcript or lose drafts when optional timing disappears", async () => {
    const view = render(<AudioTranscriptPanel {...props()} />);
    await userEvent.click(screen.getByRole("tab", { name: "逐段听写" }));
    fireEvent.change(screen.getByRole("textbox", { name: "本段听写" }), { target: { value: "Retain this draft" } });
    fireEvent.click(screen.getByRole("button", { name: "查看本段参考" }));
    view.rerender(<AudioTranscriptPanel {...props()} record={{ ...record, provider_trace: {} }} />);
    expect(screen.getByRole("tab", { name: "逐段听写" })).toHaveAttribute("aria-selected", "true");
    expect(screen.queryByText(record.transcript)).not.toBeInTheDocument();
    expect(screen.getByText("当前没有可用的句段时间戳。")).toBeInTheDocument();
    view.rerender(<AudioTranscriptPanel {...props()} />);
    expect(screen.getByRole("textbox", { name: "本段听写" })).toHaveValue("Retain this draft");
    expect(screen.queryByRole("region", { name: "本段 ASR 参考" })).not.toBeInTheDocument();
  });

  it("keeps short/out-of-bounds/suspended intervals honest and usable drafts available", async () => {
    const study = context();
    const short = { ...record, provider_trace: { transcript_timeline: { version: 1, source: "provider", segments: [{ start: 0.5, end: 0.7, text: "Too short" }, { start: 10, end: 15, text: "Outside source" }] } } };
    const view = render(<AudioStudyContext.Provider value={study}><AudioTranscriptPanel {...props()} record={short} /></AudioStudyContext.Provider>);
    await userEvent.click(screen.getByRole("tab", { name: "逐段听写" }));
    expect(screen.getByRole("button", { name: "复听本段" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "定位本段" })).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: "下一段听写" }));
    expect(screen.getByRole("button", { name: "定位本段" })).toBeDisabled();
    expect(screen.getByRole("textbox", { name: "本段听写" })).toBeEnabled();
    view.rerender(<AudioStudyContext.Provider value={{ ...study, state: { ...study.state, suspended: true } }}><AudioTranscriptPanel {...props()} /></AudioStudyContext.Provider>);
    expect(screen.getByRole("button", { name: "定位本段" })).toBeDisabled();
    expect(study.request).not.toHaveBeenCalled();
  });

  it("does not claim a repeat that the player rejected", async () => {
    const study = context();
    study.request.mockReturnValue(false);
    render(<AudioStudyContext.Provider value={study}><AudioTranscriptPanel {...props()} /></AudioStudyContext.Provider>);
    await userEvent.click(screen.getByRole("tab", { name: "逐段听写" }));
    fireEvent.click(screen.getByRole("button", { name: "复听本段" }));
    expect(screen.getByRole("button", { name: "停止本段复听" })).toBeDisabled();
    expect(screen.getByRole("alert")).toBeInTheDocument();
  });

  it("provides English controls without starting speech synthesis", async () => {
    applyLocale("en-US");
    const study = context();
    render(<AudioStudyContext.Provider value={study}><AudioTranscriptPanel {...props()} /></AudioStudyContext.Provider>);
    await userEvent.click(screen.getByRole("tab", { name: "Segment dictation" }));
    expect(screen.getByRole("textbox", { name: "My segment dictation" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Reveal segment reference" })).toBeInTheDocument();
    expect(study.request).not.toHaveBeenCalled();
  });
});
