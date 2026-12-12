import { act, fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { pauseAllPreviews, resumeAllPreviews } from "@/lib/preview-pause-controller";
import { AudioLearningPlayer } from "./audio-learning-player";
import { AudioStudyProvider } from "./audio-study-provider";
import { useAudioStudy } from "./audio-study-context";

function Controls() {
  const study = useAudioStudy();
  return <>
    <button onClick={event => { event.currentTarget.dataset.accepted = String(study?.request({ start: 0.5, end: 2.2, action: "locate" })); }}>Locate cue</button>
    <button onClick={event => { event.currentTarget.dataset.accepted = String(study?.request({ start: 0.5, end: 2.2, action: "repeat", ownerId: "study-test" })); }}>Repeat cue</button>
    <button onClick={event => { event.currentTarget.dataset.accepted = String(study?.request({ start: 1, end: 99, action: "repeat" })); }}>Bad cue</button>
    <button onClick={event => { event.currentTarget.dataset.accepted = String(study?.request({ start: 0.5, end: 2.2, action: "stop-repeat", ownerId: "study-test" })); }}>Stop cue</button>
    <button onClick={event => { event.currentTarget.dataset.accepted = String(study?.request({ start: 3, end: 5, action: "repeat", ownerId: "other-test" })); }}>Other cue</button>
    <button onClick={event => { event.currentTarget.dataset.accepted = String(study?.request({ start: 0.5, end: 2.2, action: "repeat", ownerId: "other-test" })); }}>Same range other owner</button>
  </>;
}

describe("audio segment playback authority", () => {
  beforeEach(() => { vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {}); });
  function setup() {
    const view = render(<AudioStudyProvider><AudioLearningPlayer url="/first.wav" filename="First.wav" /><Controls /></AudioStudyProvider>);
    const audio = view.container.querySelector("audio")!;
    let paused = true;
    Object.defineProperty(audio, "duration", { configurable: true, value: 12 });
    Object.defineProperty(audio, "paused", { configurable: true, get: () => paused });
    const play = vi.spyOn(audio, "play").mockImplementation(async () => { paused = false; fireEvent.play(audio); });
    vi.spyOn(audio, "pause").mockImplementation(() => { paused = true; fireEvent.pause(audio); });
    fireEvent.loadedMetadata(audio);
    return { ...view, audio, play };
  }
  it("locates without autoplay and uses the existing A/B loop for explicit repeat", () => {
    const { audio, play } = setup();
    fireEvent.click(screen.getByRole("button", { name: "Locate cue" }));
    expect(audio.currentTime).toBe(0.5);
    expect(play).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Repeat cue" }));
    expect(play).toHaveBeenCalledOnce();
    expect(screen.getByRole("button", { name: "区间循环" })).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(screen.getByRole("button", { name: "Same range other owner" }));
    fireEvent.click(screen.getByRole("button", { name: "Stop cue" }));
    expect(screen.getByRole("button", { name: "Stop cue" })).toHaveAttribute("data-accepted", "false");
    expect(audio.paused).toBe(false);
    audio.currentTime = 2.3;
    fireEvent.timeUpdate(audio);
    expect(audio.currentTime).toBe(0.5);
    fireEvent.click(screen.getByRole("button", { name: "Bad cue" }));
    expect(screen.getByRole("button", { name: "Bad cue" })).toHaveAttribute("data-accepted", "false");
  });
  it("cannot bypass the global preview pause", () => {
    const { audio, play } = setup();
    fireEvent.click(screen.getByRole("button", { name: "Repeat cue" }));
    act(() => pauseAllPreviews());
    const calls = play.mock.calls.length;
    const position = audio.currentTime;
    fireEvent.click(screen.getByRole("button", { name: "Repeat cue" }));
    fireEvent.click(screen.getByRole("button", { name: "Locate cue" }));
    expect(screen.getByRole("button", { name: "Repeat cue" })).toHaveAttribute("data-accepted", "false");
    expect(play).toHaveBeenCalledTimes(calls);
    expect(audio.currentTime).toBe(position);
    act(() => resumeAllPreviews());
  });
  it("clears source-bound playback and fails closed before new metadata is ready", () => {
    const { rerender, play } = setup();
    fireEvent.click(screen.getByRole("button", { name: "Repeat cue" }));
    rerender(<AudioStudyProvider><AudioLearningPlayer url="/second.wav" filename="Second.wav" /><Controls /></AudioStudyProvider>);
    fireEvent.click(screen.getByRole("button", { name: "Repeat cue" }));
    expect(screen.getByRole("button", { name: "Repeat cue" })).toHaveAttribute("data-accepted", "false");
    expect(screen.getByRole("button", { name: "区间循环" })).toBeDisabled();
    expect(play).toHaveBeenCalledOnce();
    rerender(<AudioStudyProvider><Controls /></AudioStudyProvider>);
    fireEvent.click(screen.getByRole("button", { name: "Repeat cue" }));
    expect(screen.getByRole("button", { name: "Repeat cue" })).toHaveAttribute("data-accepted", "false");
  });

  it("releases only the matching active repeat without seeking or starting playback", () => {
    const { audio, play } = setup();
    fireEvent.click(screen.getByRole("button", { name: "Repeat cue" }));
    audio.currentTime = 1.3;
    fireEvent.click(screen.getByRole("button", { name: "Stop cue" }));
    expect(screen.getByRole("button", { name: "Stop cue" })).toHaveAttribute("data-accepted", "true");
    expect(audio.paused).toBe(true);
    expect(audio.currentTime).toBe(1.3);
    expect(play).toHaveBeenCalledOnce();
    expect(screen.getByRole("button", { name: "区间循环" })).toHaveAttribute("aria-pressed", "false");
    fireEvent.click(screen.getByRole("button", { name: "Other cue" }));
    fireEvent.click(screen.getByRole("button", { name: "Stop cue" }));
    expect(screen.getByRole("button", { name: "Stop cue" })).toHaveAttribute("data-accepted", "false");
    expect(audio.paused).toBe(false);
    expect(screen.getByRole("button", { name: "区间循环" })).toHaveAttribute("aria-pressed", "true");
  });

  it("does not resurrect a stopped practice repeat when global previews resume", () => {
    const { audio, play } = setup();
    fireEvent.click(screen.getByRole("button", { name: "Repeat cue" }));
    act(() => pauseAllPreviews());
    fireEvent.click(screen.getByRole("button", { name: "Stop cue" }));
    expect(screen.getByRole("button", { name: "Stop cue" })).toHaveAttribute("data-accepted", "true");
    act(() => resumeAllPreviews());
    expect(play).toHaveBeenCalledOnce();
    expect(audio.paused).toBe(true);
    expect(screen.getByRole("button", { name: "区间循环" })).toHaveAttribute("aria-pressed", "false");
  });

  it("does not revive a stopped repeat when its delayed play request completes", async () => {
    const { audio, play } = setup();
    let finish!: () => void;
    let paused = true;
    Object.defineProperty(audio, "paused", { configurable: true, get: () => paused });
    vi.mocked(audio.pause).mockImplementation(() => { paused = true; fireEvent.pause(audio); });
    play.mockImplementationOnce(() => new Promise<void>(resolve => { finish = () => { paused = false; fireEvent.play(audio); resolve(); }; }));
    fireEvent.click(screen.getByRole("button", { name: "Repeat cue" }));
    fireEvent.click(screen.getByRole("button", { name: "Stop cue" }));
    await act(async () => { finish(); });
    expect(audio.paused).toBe(true);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("ignores an old rejection after a newer repeat has taken over", async () => {
    const { audio, play } = setup();
    let fail!: (error: Error) => void;
    play.mockImplementationOnce(() => new Promise<void>((_resolve, reject) => { fail = reject; }));
    fireEvent.click(screen.getByRole("button", { name: "Repeat cue" }));
    fireEvent.click(screen.getByRole("button", { name: "Other cue" }));
    await act(async () => { fail(new Error("Late failure for the prior repeat")); });
    expect(audio.paused).toBe(false);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(audio.currentTime).toBe(3);
  });

  it("stops native audio when its preview is unmounted", () => {
    const { audio, unmount } = setup();
    fireEvent.click(screen.getByRole("button", { name: "Repeat cue" }));
    expect(audio.paused).toBe(false);
    unmount();
    expect(audio.paused).toBe(true);
  });

  it("ignores an old source's rejection after the replacement source starts", async () => {
    const { audio, play, rerender } = setup();
    let fail!: (error: Error) => void;
    play.mockImplementationOnce(() => new Promise<void>((_resolve, reject) => { fail = reject; }));
    fireEvent.click(screen.getByRole("button", { name: "Repeat cue" }));
    rerender(<AudioStudyProvider><AudioLearningPlayer url="/replacement.wav" filename="Replacement.wav" /><Controls /></AudioStudyProvider>);
    fireEvent.loadedMetadata(audio);
    fireEvent.click(screen.getByRole("button", { name: "Other cue" }));
    await act(async () => { fail(new Error("Late old-source failure")); });
    expect(audio.paused).toBe(false);
    expect(audio.currentTime).toBe(3);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });
});
