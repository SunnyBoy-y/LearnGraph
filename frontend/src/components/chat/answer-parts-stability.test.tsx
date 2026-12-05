import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { AnswerParts } from "./answer-parts";
import type { MessagePart } from "@/types/sessions";

const text: MessagePart = { id: "text", type: "text", status: "streaming", content: "Intro" };
const card: MessagePart = { id: "card", type: "ui", status: "streaming", content: "Card" };
const renderPart = (part: MessagePart) => <span key={part.id}>{part.content}</span>;

describe("streamed answer identity", () => {
  it("retains both DOM nodes when a side layout arrives", () => {
    const { rerender } = render(<AnswerParts parts={[text, card]} renderPart={renderPart} />);
    const intro = screen.getByText("Intro");
    const widget = screen.getByText("Card");
    rerender(<AnswerParts parts={[text, { ...card, data: { layout: "side" } }]} renderPart={renderPart} />);
    expect(screen.getByText("Intro")).toBe(intro);
    expect(screen.getByText("Card")).toBe(widget);
    expect(widget.parentElement).toHaveAttribute("data-answer-side", "artifact");
  });

  it("retains the continuation node when its persisted ID arrives", () => {
    const continuation = { ...text, id: "text:rich:42", content: "After" };
    const { rerender } = render(<AnswerParts parts={[text, card, continuation]} renderPart={renderPart} />);
    const after = screen.getByText("After");
    rerender(<AnswerParts parts={[text, card, { ...continuation, id: "persisted", status: "completed", data: { answer_render_key: continuation.id } }]} renderPart={renderPart} />);
    expect(screen.getByText("After")).toBe(after);
  });
});
