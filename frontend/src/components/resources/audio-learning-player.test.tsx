import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { pauseAllPreviews, resumeAllPreviews } from "@/lib/preview-pause-controller";

import { AudioLearningPlayer } from "./audio-learning-player";

describe("AudioLearningPlayer", () => {
  beforeEach(() => {
    vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
  });

  it("guards non-finite durations, clears stale errors on load, and retries after error", async () => {
    const { container } = render(
      <AudioLearningPlayer url="/api/v1/files/f1/stream?ticket=t&playable=1" filename="7532720031601277192_0.ogg" />,
    );
    const audio = container.querySelector("audio") as HTMLAudioElement;
    expect(audio).toBeTruthy();

    Object.defineProperty(audio, "duration", { configurable: true, value: Number.POSITIVE_INFINITY });
    fireEvent(audio, new Event("durationchange"));
    expect(screen.getByText("0:00 / 0:00")).toBeInTheDocument();

    const loadSpy = vi.spyOn(audio, "load").mockImplementation(() => {});
    const playSpy = vi.spyOn(audio, "play").mockResolvedValue(undefined);
    Object.defineProperty(audio, "error", { configurable: true, value: { code: 4 } });

    fireEvent(audio, new Event("error"));
    expect(screen.getByRole("alert")).toHaveTextContent("当前浏览器无法解码此音频");

    fireEvent.click(screen.getByRole("button", { name: "播放" }));
    await waitFor(() => {
      expect(loadSpy).toHaveBeenCalledOnce();
      expect(playSpy).toHaveBeenCalledOnce();
    });
    expect(screen.queryByRole("alert")).toBeNull();

    Object.defineProperty(audio, "duration", { configurable: true, value: 4.2 });
    fireEvent(audio, new Event("loadedmetadata"));
    expect(screen.getByText("0:00 / 0:04")).toBeInTheDocument();
  });

  function setup() {
    const view = render(<AudioLearningPlayer url="/first.wav" filename="Listening.wav" />);
    const audio = view.container.querySelector("audio")!;
    let paused = true;
    Object.defineProperty(audio, "duration", { configurable: true, value: 12 });
    Object.defineProperty(audio, "paused", { configurable: true, get: () => paused });
    const play = vi.spyOn(audio, "play").mockImplementation(async () => {
      paused = false;
      fireEvent.play(audio);
    });
    const pause = vi.spyOn(audio, "pause").mockImplementation(() => {
      paused = true;
      fireEvent.pause(audio);
    });
    fireEvent.loadedMetadata(audio);
    const at = (time: number) => {
      audio.currentTime = time;
      fireEvent.timeUpdate(audio);
    };
    const markRange = (start = 2.2, end = 5.7) => {
      at(start);
      fireEvent.click(screen.getByRole("button", { name: "设为起点 A" }));
      at(end);
      fireEvent.click(screen.getByRole("button", { name: "设为终点 B" }));
    };
    return { ...view, audio, at, markRange, play, pause };
  }

  it("keeps range controls disabled until finite metadata is available", () => {
    render(<AudioLearningPlayer url="/first.wav" filename="Listening.wav" />);
    expect(screen.getByRole("button", { name: "设为起点 A" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "设为终点 B" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "区间循环" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "清除复听区间" })).toBeDisabled();
  });

  it("marks a range without autoplay and loops only while playing", () => {
    const { audio, at, markRange, play } = setup();
    markRange();
    expect(audio.currentTime).toBe(2.2);
    expect(play).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "区间循环" })).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(screen.getByRole("button", { name: "播放" }));
    at(5.8);
    expect(audio.currentTime).toBe(2.2);
    fireEvent.click(screen.getByRole("button", { name: "暂停" }));
    at(6);
    expect(audio.currentTime).toBe(6);
    expect(play).toHaveBeenCalledOnce();
  });

  it("exits the loop on an outside seek, keeps markers, and can re-enable it", () => {
    const { audio, markRange } = setup();
    markRange();
    fireEvent.click(screen.getByRole("button", { name: "回到开头" }));
    expect(audio.currentTime).toBe(0);
    expect(screen.getByRole("button", { name: "区间循环" })).toHaveAttribute("aria-pressed", "false");
    expect(screen.getByRole("button", { name: "区间循环" })).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: "区间循环" }));
    expect(audio.currentTime).toBe(2.2);
    expect(screen.getByRole("button", { name: "区间循环" })).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(screen.getByRole("button", { name: "清除复听区间" }));
    expect(screen.getByRole("button", { name: "区间循环" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "设为终点 B" })).toBeDisabled();
    expect(audio.currentTime).toBe(2.2);
  });

  it("rejects reversed or too short ranges and resets B when A is re-marked", () => {
    const { at, markRange } = setup();
    markRange();
    at(8);
    fireEvent.click(screen.getByRole("button", { name: "设为起点 A" }));
    expect(screen.getByRole("button", { name: "区间循环" })).toBeDisabled();
    at(7);
    expect(screen.getByRole("button", { name: "设为终点 B" })).toBeDisabled();
    at(8.2);
    expect(screen.getByRole("button", { name: "设为终点 B" })).toBeDisabled();
    at(8.5);
    expect(screen.getByRole("button", { name: "设为终点 B" })).toBeEnabled();
    at(12);
    expect(screen.getByRole("button", { name: "设为起点 A" })).toBeDisabled();
  });

  it("clears the range when sources change or metadata invalidates the range", () => {
    const { audio, markRange, rerender } = setup();
    markRange();
    Object.defineProperty(audio, "duration", { configurable: true, value: 4 });
    fireEvent.durationChange(audio);
    expect(screen.getByRole("button", { name: "区间循环" })).toBeDisabled();
    Object.defineProperty(audio, "duration", { configurable: true, value: 12 });
    fireEvent.loadedMetadata(audio);
    markRange();
    rerender(<AudioLearningPlayer url="/second.wav" filename="Second.wav" />);
    expect(screen.getByRole("button", { name: "区间循环" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "清除复听区间" })).toBeDisabled();
  });

  it("does not restart an ended range while the global preview pause is held", () => {
    const { audio, markRange, play } = setup();
    markRange(2, 12);
    fireEvent.click(screen.getByRole("button", { name: "播放" }));
    fireEvent.ended(audio);
    expect(audio.currentTime).toBe(2);
    expect(play).toHaveBeenCalledTimes(2);
    fireEvent.click(screen.getByRole("button", { name: "暂停" }));
    fireEvent.click(screen.getByRole("button", { name: "播放" }));
    act(() => pauseAllPreviews());
    const calls = play.mock.calls.length;
    fireEvent.ended(audio);
    expect(play).toHaveBeenCalledTimes(calls);
    act(() => resumeAllPreviews());
  });
});
