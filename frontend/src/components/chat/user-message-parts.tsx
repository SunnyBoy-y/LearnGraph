import { ChevronDown, Quote } from "lucide-react";
import { tx as translateUi, useI18n as useUiLocale } from '@/lib/i18n'
import { ChatStreamPartRenderer } from "@/components/chat/chat-stream-part-renderer";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import type { MessagePart } from "@/types/sessions";

function isConversationReference(part: MessagePart) {
  return part.type === "selection_quote" &&
    typeof part.data?.source_session_id === "string" &&
    Boolean(part.data.source_session_id.trim());
}

function ConversationReferenceParts({ parts, siblingParts }: { parts: MessagePart[]; siblingParts: MessagePart[] }) {
  useUiLocale();
  return (
    <Collapsible className="max-w-full min-w-0 text-xs" defaultOpen={false}>
      <CollapsibleTrigger className="group flex min-h-10 max-w-full items-center gap-2 rounded-md px-3 py-2 text-muted-foreground transition-colors hover:bg-muted/50 focus-visible:outline-2 focus-visible:outline-ring">
        <Quote aria-hidden="true" className="size-3.5 shrink-0" />
        <span>{translateUi("引用了 {v0} 条消息", "Referenced {v0} messages", { v0: String(parts.length) })}</span>
        <ChevronDown aria-hidden="true" className="size-3.5 shrink-0 transition-transform group-data-[state=open]:rotate-180" />
      </CollapsibleTrigger>
      <CollapsibleContent className="mt-1 flex min-w-0 flex-col gap-2 [overflow-wrap:anywhere]">
        {parts.map(part => <ChatStreamPartRenderer key={part.id} part={part} siblingParts={siblingParts} />)}
      </CollapsibleContent>
    </Collapsible>
  );
}

export function UserMessageParts({
  parts,
  includeStickers = false,
}: {
  parts: MessagePart[];
  includeStickers?: boolean;
}) {
  useUiLocale();
  const groups: MessagePart[][] = [];
  for (const part of parts) {
    if (part.type === "attachment") {
      const previous = groups.at(-1);
      if (previous?.[0].type === "attachment") previous.push(part);
      else groups.push([part]);
    } else if (isConversationReference(part)) {
      const previous = groups.at(-1);
      if (previous && isConversationReference(previous[0])) previous.push(part);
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
        aria-label={translateUi("消息附件", "Message attachments")}
        className="user-message-attachments"
        key={group[0].id}
        role="group"
      >
        {group.map(renderPart)}
      </div>
    ) : isConversationReference(group[0]) ? (
      <ConversationReferenceParts key={group[0].id} parts={group} siblingParts={parts} />
    ) : (
      renderPart(group[0])
    ),
  );
}
