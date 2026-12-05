import "@/test/pdfjs-polyfills";
import { render, screen } from "@testing-library/react";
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

describe("UserMessageParts", () => {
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
