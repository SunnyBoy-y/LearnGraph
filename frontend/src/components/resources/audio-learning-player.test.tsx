import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { AudioLearningPlayer } from "./audio-learning-player";

describe("AudioLearningPlayer", () => {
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
});
