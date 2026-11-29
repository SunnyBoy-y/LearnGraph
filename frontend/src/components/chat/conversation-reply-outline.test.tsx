import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConversationReplyOutline } from "./conversation-reply-outline";
import { MessageReading } from "./message-reading";

const rect = (top: number, height: number) => new DOMRect(0, top, 600, height);

function Chat({ extra = false }: { extra?: boolean }) {
  return <main className="workspace-main">
    <div className="workspace-topbar" data-testid="toolbar" />
    <div className="chat-canvas-page">
      <ConversationReplyOutline sessionId="example" />
      <div data-conversation-scroll data-testid="scroll">
        <div className="chat-messages-content">
          {["甲", "乙", "短回复"].map((name, index) => <div key={name} data-message-mount-id={name} data-testid={name}>
            <MessageReading managedOutline>
              <div className="message-text-block">
                {index < 2 ? [1, 2, 3, ...(extra && index === 0 ? [4] : [])].map(number =>
                  <h2 key={number}>{name}第 {number} 节</h2>) : <p>{name}</p>}
              </div>
            </MessageReading>
          </div>)}
        </div>
      </div>
      <div className="chat-composer-dock" data-testid="composer" />
    </div>
  </main>;
}

afterEach(() => vi.restoreAllMocks());

describe("ConversationReplyOutline", () => {
  it("keeps one stationary outline as chapters stream, selects the reading row with hysteresis, and hides on a short reply", async () => {
    let position = 0;
    let toolbarHeight = 36;
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      switch (this.dataset.testid) {
        case "scroll": return rect(0, 610);
        case "toolbar": return rect(0, toolbarHeight);
        case "composer": return rect(540, 70);
        case "甲": return rect(10 - position, 390);
        case "乙": return rect(428 - position, 432);
        case "短回复": return rect(888 - position, 60);
      }
      if (this.tagName === "H2") {
        const first = this.textContent?.startsWith("甲");
        const chapter = Number(this.textContent?.match(/\d/)?.[0]);
        return rect((first ? 26 : 444) + 100 * (chapter - 1) - position, 30);
      }
      return rect(0, 610);
    });
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(function (this: HTMLElement) {
      return this.hasAttribute("data-conversation-scroll") ? 610 : 0;
    });
    const { rerender } = render(<Chat />);
    const scroll = screen.getByTestId("scroll");
    Object.defineProperty(scroll, "scrollTop", { get: () => position });
    const trigger = screen.getByRole("button", { name: "目录" });
    expect(scroll).not.toContainElement(trigger);
    expect(trigger.closest(".conversation-reply-outline")).toHaveStyle("--outline-toolbar-bottom: 36px");
    fireEvent.click(trigger);
    const nav = within(screen.getByRole("navigation", { name: "回复目录" }));
    expect(nav.getAllByRole("listitem")).toHaveLength(3);
    expect(nav.getByRole("button", { name: "甲第 1 节" })).toHaveAttribute("aria-current", "location");

    rerender(<Chat extra />);
    expect(await nav.findByRole("button", { name: "甲第 4 节" })).toBeVisible();
    expect(screen.getByRole("button", { name: "目录" })).toBe(trigger);
    expect(trigger).toHaveAttribute("aria-expanded", "true");

    position = 40;
    fireEvent.scroll(scroll);
    await waitFor(() => expect(nav.getByRole("button", { name: "甲第 2 节" })).toHaveAttribute("aria-current", "location"));
    position = 309; // The reading line has crossed the gap midpoint by only 3px.
    toolbarHeight = 40;
    fireEvent.resize(window);
    await waitFor(() => expect(trigger.closest(".conversation-reply-outline")).toHaveStyle("--outline-toolbar-bottom: 40px"));
    expect(nav.getByRole("button", { name: "甲第 4 节" })).toBeVisible();
    position = 340;
    fireEvent.scroll(scroll);
    expect(await nav.findByRole("button", { name: "乙第 1 节" })).toHaveAttribute("aria-current", "location");
    expect(screen.getByRole("button", { name: "目录" })).toBe(trigger);

    const scrollTo = vi.fn();
    Object.defineProperty(scroll, "scrollTo", { value: scrollTo });
    fireEvent.click(nav.getByRole("button", { name: "乙第 2 节" }));
    expect(scrollTo).toHaveBeenCalledWith({ top: 440, behavior: "smooth" });
    expect(screen.getByRole("heading", { name: "乙第 2 节" })).toHaveFocus();
    expect(trigger).toHaveAttribute("aria-expanded", "false");

    position = 820;
    fireEvent.scroll(scroll);
    await waitFor(() => expect(screen.queryByRole("button", { name: "目录" })).not.toBeInTheDocument());
    position = 200;
    fireEvent.scroll(scroll);
    expect(await screen.findByRole("button", { name: "目录" })).toBe(trigger);
  });
});
