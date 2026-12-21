import { selectionToolbarPoint } from "@/features/chat/text-selection";
import type { MessageSelectionContext } from "@/types/sessions";

export type TextSelectionMenu = MessageSelectionContext & {
  /** False when the browser selection could not be mapped onto durable content. */
  contentMatched: boolean;
  left: number;
  occurrenceIndex: number;
  top: number;
};

export function readTextSelection(): TextSelectionMenu | null {
  const selection = window.getSelection();
  if (!selection || selection.rangeCount === 0 || selection.isCollapsed)
    return null;
  const selectedText = selection.toString().trim().slice(0, 500);
  if (!selectedText) return null;
  const range = selection.getRangeAt(0);
  const startElement =
    range.startContainer instanceof HTMLElement
      ? range.startContainer
      : range.startContainer.parentElement;
  const endElement =
    range.endContainer instanceof HTMLElement
      ? range.endContainer
      : range.endContainer.parentElement;
  const selectableStart = startElement?.closest<HTMLElement>(
    "[data-message-selectable-text]",
  );
  const selectableEnd = endElement?.closest<HTMLElement>(
    "[data-message-selectable-text]",
  );
  // Cross-message selections stay unsupported; multi-block text inside one
  // selectable root (tables, lists, multiple markdown paragraphs) is fine.
  if (!selectableStart || selectableStart !== selectableEnd) return null;
  const messageElement = selectableStart.closest<HTMLElement>("[data-message-id]");
  const sourceMessageId = messageElement?.dataset.messageId;
  if (
    !messageElement ||
    !sourceMessageId ||
    sourceMessageId.startsWith("temp") ||
    sourceMessageId === "welcome-local" ||
    messageElement.dataset.selectionDisabled === "true"
  )
    return null;
  const contentElement = selectableStart;
  let prefix = "";
  let suffix = "";
  let occurrenceIndex = 0;
  try {
    const before = range.cloneRange();
    before.selectNodeContents(contentElement);
    before.setEnd(range.startContainer, range.startOffset);
    prefix = before.toString().slice(-500);
    const precedingText = before.toString();
    // Count prior exact occurrences of the *raw* browser selection; multi-line
    // selections rarely collide exactly, so this is only a soft preference.
    let precedingOffset = 0;
    while (precedingOffset <= precedingText.length - selectedText.length) {
      const occurrence = precedingText.indexOf(selectedText, precedingOffset);
      if (occurrence < 0) break;
      occurrenceIndex += 1;
      precedingOffset = occurrence + Math.max(1, selectedText.length);
    }
    const after = range.cloneRange();
    after.selectNodeContents(contentElement);
    after.setStart(range.endContainer, range.endOffset);
    suffix = after.toString().slice(0, 500);
  } catch {
    const allText = contentElement.textContent ?? "";
    const selectedIndex = allText.indexOf(selectedText);
    if (selectedIndex >= 0) {
      prefix = allText.slice(Math.max(0, selectedIndex - 500), selectedIndex);
      suffix = allText.slice(
        selectedIndex + selectedText.length,
        selectedIndex + selectedText.length + 500,
      );
    }
  }
  const point = selectionToolbarPoint(range);
  if (!point) return null;
  return {
    source_message_id: sourceMessageId,
    selected_text: selectedText,
    prefix,
    suffix,
    occurrenceIndex,
    contentMatched: false,
    left: point.left,
    top: point.top,
  };
}

export function selectionRequestContext(
  selection: TextSelectionMenu,
): MessageSelectionContext | null {
  if (!selection.contentMatched) return null;
  return {
    source_message_id: selection.source_message_id,
    selected_text: selection.selected_text,
    prefix: selection.prefix,
    suffix: selection.suffix,
  };
}
