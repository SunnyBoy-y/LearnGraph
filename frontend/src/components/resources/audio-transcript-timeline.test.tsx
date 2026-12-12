import { fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { audioStudyTranscript } from "@/test/fixtures/audio-study";
import { AudioTranscriptTimeline } from "./audio-transcript-timeline";
import { AudioTranscriptPanel } from "./audio-transcript-panel";
import { AudioStudyContext, initialAudioStudyState } from "./audio-study-context";

function record(segments: unknown[]) {
  return { ...audioStudyTranscript, provider_trace: { transcript_timeline: { version: 1, source: "provider", segments } } };
}
function context() { return { state: { ...initialAudioStudyState, ready: true, duration: 100, currentTime: 0.5 }, register: () => () => {}, publish: vi.fn(), request: vi.fn(() => true) }; }

describe("provider timeline controls", () => {
  it("paginates real segments and issues only explicit, scoped commands", async () => {
    const study = context();
    const data = record(Array.from({ length: 30 }, (_, index) => ({ start: index + 0.1, end: index + 0.9, text: `Segment ${index + 1}` })));
    render(<AudioStudyContext.Provider value={study}><AudioTranscriptTimeline record={data} /></AudioStudyContext.Provider>);
    await userEvent.click(screen.getByText("句段时间轴", { exact: false }));
    expect(study.request).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "下一页句段" }));
    fireEvent.click(screen.getByRole("button", { name: "定位第 26 段" }));
    expect(study.request).toHaveBeenCalledExactlyOnceWith({ start: 25.1, end: 25.9, action: "locate" });
  });
  it("does not stretch short intervals or enable out-of-bounds/suspended playback", async () => {
    const study = context();
    const data = record([{ start: 0.5, end: 0.7, text: "Short" }, { start: 80, end: 200, text: "Outside source" }]);
    const view = render(<AudioStudyContext.Provider value={study}><AudioTranscriptTimeline record={data} /></AudioStudyContext.Provider>);
    await userEvent.click(screen.getByText("句段时间轴", { exact: false }));
    expect(screen.getByRole("button", { name: "定位第 1 段" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "复听第 1 段" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "定位第 2 段" })).toBeDisabled();
    view.rerender(<AudioStudyContext.Provider value={{ ...study, state: { ...study.state, suspended: true } }}><AudioTranscriptTimeline record={data} /></AudioStudyContext.Provider>);
    expect(screen.getByRole("button", { name: "定位第 1 段" })).toBeDisabled();
  });
  it("keeps the full original transcript and hides segment text while blind", async () => {
    const data = { ...record([{ start: 0.5, end: 2.2, text: "Private segment reference" }]), transcript: "Full original text stays unchanged." };
    const props = { record: data, loading: false, error: null, retrying: false, onReload: vi.fn(), transcribing: false, onTranscribe: vi.fn(), providerState: "missing" as const };
    const view = render(<AudioTranscriptPanel {...props} />);
    expect(screen.getByText(data.transcript)).toBeInTheDocument();
    await userEvent.click(screen.getByRole("tab", { name: "盲听", exact: true }));
    expect(screen.queryByText("Private segment reference")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "核对文稿" }));
    expect(within(screen.getByRole("region", { name: "ASR 参考文稿" })).getByText("Private segment reference")).toBeInTheDocument();
    view.rerender(<AudioTranscriptPanel {...props} record={{ ...data, provider_trace: record([{ start: 0.5, end: 2.2, text: "New reference text" }]).provider_trace }} />);
    expect(screen.queryByText("New reference text")).not.toBeInTheDocument();
    expect(props.onTranscribe).not.toHaveBeenCalled();
  });
});
