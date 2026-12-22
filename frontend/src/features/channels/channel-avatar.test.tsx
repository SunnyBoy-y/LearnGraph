import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChannelAvatarNotch } from "./channel-avatar-notch";
import { channelAvatarState } from "./channel-avatar-state";
import type { MessagePart } from "@/types/sessions";

afterEach(() => vi.useRealTimers());
describe("Companion avatar state", () => {
  it("follows actual thinking, tool and approval states", () => {
    expect(channelAvatarState(false)).toBe("idle");
    expect(channelAvatarState(true)).toBe("thinking");
    expect(
      channelAvatarState(true, [
        { type: "tool_call", status: "streaming" } as MessagePart,
      ]),
    ).toBe("working");
    expect(
      channelAvatarState(true, [
        {
          type: "subagent_task",
          status: "completed",
          data: { status: "RUNNING" },
        } as MessagePart,
      ]),
    ).toBe("working");
    expect(
      channelAvatarState(true, [
        {
          type: "user_confirmation",
          status: "completed",
          data: { status: "pending" },
        } as MessagePart,
      ]),
    ).toBe("waiting");
    expect(channelAvatarState(true, [], true)).toBe("error");
  });
  it("does not pretend finished tools or approved cards are still active", () => {
    expect(
      channelAvatarState(true, [
        { type: "tool_call", status: "completed" },
        {
          type: "user_confirmation",
          status: "completed",
          data: { status: "approved" },
        },
      ] as MessagePart[]),
    ).toBe("thinking");
  });
  it("idles, loafs, and is immediately preempted by real work", () => {
    vi.useFakeTimers();
    const { rerender, unmount } = render(
      <ChannelAvatarNotch idleAfterMs={1000} />,
    );
    expect(screen.getByTestId("channel-avatar-notch")).toHaveAttribute(
      "data-avatar-state",
      "idle",
    );
    act(() => vi.advanceTimersByTime(1001));
    expect(screen.getByTestId("channel-avatar-notch")).toHaveAttribute(
      "data-avatar-state",
      "loafing",
    );
    rerender(<ChannelAvatarNotch state="thinking" idleAfterMs={1000} />);
    expect(screen.getByTestId("channel-avatar-notch")).toHaveAttribute(
      "data-avatar-state",
      "thinking",
    );
    act(() => vi.advanceTimersByTime(5000));
    expect(screen.getByTestId("channel-avatar-notch")).toHaveAttribute(
      "data-avatar-state",
      "thinking",
    );
    unmount();
    expect(vi.getTimerCount()).toBe(0);
  });
  it("reacts to a tap and returns from the gesture without starting a chat", () => {
    vi.useFakeTimers();
    render(<ChannelAvatarNotch />);
    fireEvent.click(screen.getByRole("button", { name: /点击打招呼/ }));
    expect(screen.getByTestId("channel-avatar-notch")).toHaveAttribute(
      "data-avatar-state",
      "greeting",
    );
    act(() => vi.advanceTimersByTime(2801));
    expect(screen.getByTestId("channel-avatar-notch")).toHaveAttribute(
      "data-avatar-state",
      "idle",
    );
  });
  it("keeps the character out of document flow instead of adding an avatar row", () => {
    render(<ChannelAvatarNotch />);
    expect(screen.getByTestId("channel-avatar-notch")).toHaveClass(
      "channel-avatar-notch",
    );
    expect(document.querySelector(".channel-conversation-identity")).toBeNull();
    expect(
      screen.getByRole("button", { name: /小愣 · 待机中/ }),
    ).toBeInTheDocument();
  });
});
