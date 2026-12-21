import "@/test/pdfjs-polyfills";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { UserMessageParts } from "./user-message-parts";
import type { MessagePart } from "@/types/sessions";

vi.mock("@/components/chat/chat-stream-part-renderer", () => ({
  ChatStreamPartRenderer: ({ part }: { part: MessagePart }) => (
    <div className="message-attachment message-attachment--image" data-testid={`part-${part.id}`}>
      {String(part.data?.filename ?? part.id)}
    </div>
  ),
}));

function attachmentPart(id: string, filename: string): MessagePart {
  return {
    id,
    type: "attachment",
    status: "completed",
    data: { filename, file_id: id, mime_type: "image/png" },
  };
}

function referencePart(id: string, sourceRole = "user"): MessagePart {
  return {
    id,
    type: "selection_quote",
    status: "completed",
    content: `引用内容 ${id}`,
    data: { source_session_id: "source-1", source_message_id: id, source_role: sourceRole },
  };
}

describe("UserMessageParts", () => {
  it("collapses conversation references into one row and toggles them together", async () => {
    const user = userEvent.setup();
    render(<UserMessageParts parts={[
      referencePart("quote-1"), referencePart("quote-2", "assistant"),
      referencePart("quote-3"), referencePart("quote-4", "assistant"),
    ]} />);

    const toggle = screen.getByRole("button", { name: "引用了 4 条消息" });
    expect(screen.getAllByRole("button")).toHaveLength(1);
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByTestId("part-quote-1")).not.toBeInTheDocument();

    await user.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    const content = document.getElementById(toggle.getAttribute("aria-controls")!);
    expect(content).not.toBeNull();
    for (const id of ["quote-1", "quote-2", "quote-3", "quote-4"]) {
      expect(within(content!).getByTestId(`part-${id}`)).toBeVisible();
    }
    expect(content?.textContent).toBe("quote-1quote-2quote-3quote-4");

    await user.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByTestId("part-quote-1")).not.toBeInTheDocument();
  });

  it("supports a single reference and keyboard activation", async () => {
    const user = userEvent.setup();
    render(<UserMessageParts parts={[referencePart("only-quote")]} />);
    const toggle = screen.getByRole("button", { name: "引用了 1 条消息" });
    await user.tab();
    expect(toggle).toHaveFocus();
    await user.keyboard("{Enter}");
    expect(screen.getByTestId("part-only-quote")).toBeVisible();
    await user.keyboard(" ");
    expect(toggle).toHaveAttribute("aria-expanded", "false");
  });

  it("keeps attachments, selected text, document selections and stickers outside the collapsed references", () => {
    const selection: MessagePart = { ...referencePart("selected"), data: { parent_session_id: "source-1" } };
    const document: MessagePart = { id: "document", type: "document_selection", status: "completed" };
    const sticker: MessagePart = { id: "sticker", type: "sticker", status: "completed" };
    render(<UserMessageParts includeStickers parts={[
      attachmentPart("img-1", "shot.png"), selection, document, sticker,
      referencePart("quote-1"), referencePart("quote-2"),
    ]} />);
    expect(screen.getByRole("button", { name: "引用了 2 条消息" })).toHaveAttribute("aria-expanded", "false");
    for (const id of ["img-1", "selected", "document", "sticker"]) {
      expect(screen.getByTestId(`part-${id}`)).toBeVisible();
    }
    expect(screen.queryByTestId("part-quote-1")).not.toBeInTheDocument();
    expect(screen.getByRole("group", { name: "消息附件" })).toContainElement(screen.getByTestId("part-img-1"));
  });

  it("keeps reference groups independent between user messages", async () => {
    const user = userEvent.setup();
    render(<>
      <UserMessageParts parts={[referencePart("first")]} />
      <UserMessageParts parts={[referencePart("second")]} />
    </>);
    const toggles = screen.getAllByRole("button", { name: "引用了 1 条消息" });
    await user.click(toggles[0]);
    expect(screen.getByTestId("part-first")).toBeVisible();
    expect(screen.queryByTestId("part-second")).not.toBeInTheDocument();
    expect(toggles[1]).toHaveAttribute("aria-expanded", "false");
  });

  it("wraps even a single attachment in the user-message-attachments group", () => {
    render(<UserMessageParts parts={[attachmentPart("img-1", "shot.png")]} />);
    const group = screen.getByRole("group", { name: "消息附件" });
    expect(group).toHaveClass("user-message-attachments");
    expect(screen.getByTestId("part-img-1")).toBeInTheDocument();
  });

  it("groups consecutive attachments into one user-message-attachments strip", () => {
    render(
      <UserMessageParts
        parts={[
          attachmentPart("img-1", "a.png"),
          attachmentPart("img-2", "b.png"),
          attachmentPart("img-3", "c.png"),
        ]}
      />,
    );
    const groups = screen.getAllByRole("group", { name: "消息附件" });
    expect(groups).toHaveLength(1);
    expect(groups[0]).toContainElement(screen.getByTestId("part-img-1"));
    expect(groups[0]).toContainElement(screen.getByTestId("part-img-2"));
    expect(groups[0]).toContainElement(screen.getByTestId("part-img-3"));
  });
});
