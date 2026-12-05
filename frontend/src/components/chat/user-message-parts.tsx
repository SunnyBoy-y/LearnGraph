import { ChatStreamPartRenderer } from "@/components/chat/chat-stream-part-renderer";
import type { MessagePart } from "@/types/sessions";

export function UserMessageParts({
  parts,
  includeStickers = false,
}: {
  parts: MessagePart[];
  includeStickers?: boolean;
}) {
  const groups: MessagePart[][] = [];
  for (const part of parts) {
    if (part.type === "attachment") {
      const previous = groups.at(-1);
      if (previous?.[0].type === "attachment") previous.push(part);
      else groups.push([part]);
    } else if (
      part.type === "document_selection" ||
      part.type === "selection_quote" ||
      (includeStickers && part.type === "sticker")
    ) {
      groups.push([part]);
    }
  }

  const renderPart = (part: MessagePart) => (
    <ChatStreamPartRenderer key={part.id} part={part} siblingParts={parts} />
  );

  return groups.map((group) =>
    group[0].type === "attachment" ? (
      <div
        aria-label="消息附件"
        className="user-message-attachments"
        key={group[0].id}
        role="group"
      >
        {group.map(renderPart)}
      </div>
    ) : (
      renderPart(group[0])
    ),
  );
}
