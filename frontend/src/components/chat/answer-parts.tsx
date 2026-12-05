import { cloneElement, isValidElement, type ReactNode } from "react";
import { ChatStreamPartRenderer } from "./chat-stream-part-renderer";
import { ContextReferences } from "./context-references";
import { groupAnswerParts, QuestionSetPager } from "./question-set-pager";
import { SandboxImageStrip } from "./sandbox-image-artifact";
import type { TrustedComponentAction } from "./trusted-component-renderer";
import type { MessagePart } from "@/types/sessions";

/** The answer body shared by ordinary messages and managed child results. */
export function AnswerParts({ parts, siblingParts = parts, interactive = true, onAction, renderPart }: {
  parts: MessagePart[];
  siblingParts?: MessagePart[];
  interactive?: boolean;
  onAction?: (action: TrustedComponentAction) => void | Promise<void>;
  renderPart?: (part: MessagePart) => ReactNode;
}) {
  const render = renderPart ?? ((part: MessagePart) => <ChatStreamPartRenderer
    key={part.id} part={part} siblingParts={siblingParts} interactive={interactive}
    onAction={onAction} streaming={part.status === "streaming" || part.status === "pending"} />);
  const slot = (part: MessagePart, side?: "text" | "artifact") => {
    const key = typeof part.data?.answer_render_key === "string" ? part.data.answer_render_key : part.id;
    // The render identity survives the handoff from projected to persisted text.
    const rendered = render(part);
    return <div className="answer-part-slot" data-answer-side={side} key={key}>{isValidElement(rendered) ? cloneElement(rendered, { key }) : rendered}</div>;
  };
  return <>{groupAnswerParts(parts).flatMap((group) => {
    if (group.kind === "question_set") return <QuestionSetPager
      key={`question-set-${group.parts[0].id}`}
      interactive={interactive}
      questions={group.questions}
      storageKey={group.parts[0].id}
      onSubmit={onAction ? submission => void onAction({
        componentId: group.questions[0]?.componentId ?? group.parts[0].id,
        componentType: group.questions.length > 1 ? "question_set" : group.questions[0]?.componentType ?? "question_set",
        event: "submit",
        payload: { answer: submission.summaryText, summaryText: submission.summaryText, results: submission.results,
          labels: submission.results.flatMap(item => item.labels), graded_count: submission.gradedCount, correct_count: submission.correctCount },
      }) : undefined} />;
    if (group.kind === "image_strip") return <SandboxImageStrip key={`image-strip-${group.parts[0]?.id ?? "empty"}`} parts={group.parts} />;
    if (group.kind === "context_references") return <ContextReferences key={`context-references-${group.parts[0].id}`} parts={group.parts} renderPart={render} />;
    if (group.kind === "side_pair") return [slot(group.text, "text"), slot(group.artifact, "artifact")];
    return slot(group.part);
  })}</>;
}
