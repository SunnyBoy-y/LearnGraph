import { describe, expect, it } from "vitest";
import type { MessagePart } from "@/types/sessions";
import { groupPartsForDisplay } from "./chat-message-parts";

function part(id: string, type: MessagePart["type"], sequence: number, kind?: string): MessagePart {
  return { id, type, sequence, content: id, status: "streaming", data: kind ? { kind } : {} };
}
const visible = (parts: MessagePart[], live = true, finalPartId?: string) =>
  groupPartsForDisplay(parts, { live, boundary: finalPartId ? { finalPartId } : undefined })
    .flatMap((segment) => segment.parts.filter((p) => p.content?.trim()).map((p) => p.content));

describe("text/reasoning stream presentation", () => {
  it("does not create an empty process block beside a model update", () => {
    const draft = { ...part("draft", "text", 0), content: "" };
    const update = part("update", "text", 1, "commentary");
    expect(groupPartsForDisplay([draft, update], { live: true }))
      .toEqual([{ kind: "parts", parts: [update] }]);
  });
  it.each(["plan_narration", "commentary", "progress"])("keeps %s visible between successive tool rounds through reload", (kind) => {
    const parts = [
      part("opening", "text", 0, kind),
      part("tool1", "tool_call", 1),
      part("update", "text", 2, kind),
      part("tool2", "tool_call", 3),
      part("answer", "text", 4, "final_answer"),
    ];
    for (const live of [true, false]) {
      expect(groupPartsForDisplay(parts, { live }).map(s => [s.kind, s.parts.map(p => p.id)]))
        .toEqual([["parts", ["opening"]], ["chain", ["tool1"]], ["parts", ["update"]], ["chain", ["tool2"]], ["parts", ["answer"]]]);
    }
  });

  it("omits completed empty file artifacts during streaming and history replay", () => {
    const empty: MessagePart = { id: "empty", type: "sandbox_artifact", status: "completed", data: { file_id: "empty-file", size_bytes: 0 } };
    const ready: MessagePart = { id: "ready", type: "sandbox_artifact", status: "completed", data: { file_id: "ready-file", size_bytes: 4188 } };
    for (const live of [true, false]) {
      expect(groupPartsForDisplay([empty, ready], { live }).flatMap((segment) => segment.parts.map((item) => item.id))).toEqual(["ready"]);
      expect(groupPartsForDisplay([empty], { live })).toEqual([]);
    }
    const pending = { ...empty, id: "pending", status: "streaming" as const, data: { file_id: "pending-file", size_bytes: 0 } };
    const unknownSize = { ...empty, id: "unknown", data: { file_id: "unknown-file" } };
    const withPreview = { ...empty, id: "preview", data: { file_id: "preview-file", size_bytes: 0, preview_html: "<p>内容</p>" } };
    expect(groupPartsForDisplay([pending, unknownSize, withPreview]).flatMap((segment) => segment.parts.map((item) => item.id)))
      .toEqual(["pending", "unknown", "preview"]);
  });

  it("keeps a chart between prose sections as they arrive and after settlement", () => {
    const intro = part("intro", "text", 0, "final_answer");
    const chart = part("chart", "chart", 1);
    const outro = part("outro", "text", 2);
    expect(visible([intro, chart])).toEqual(["intro", "chart"]);
    expect(visible([intro, chart, outro])).toEqual(["intro", "chart", "outro"]);
    expect(visible([{ ...intro, data: { ...intro.data, answer_flow: "ordinal" } }, chart], false)).toEqual(["intro", "chart"]);
  });

  it("projects a file reference using the same UTF-16 continuation key as history", () => {
    const prefix = "📘 Before[[artifact:file_id:id-1|layout=side]]";
    const intro = { ...part("intro", "text", 0, "final_answer"), content: `${prefix}After` };
    const image = { ...part("image", "image", 1), data: { file_id: "id-1" } };
    const result = groupPartsForDisplay([intro, image], { live: true }).flatMap(segment => segment.parts);
    expect(result.map(item => item.id)).toEqual(["intro", "image", `intro:rich:${prefix.length}`]);
    expect(result[1].data?.layout).toBe("side");
  });
  it("reproduces the old premature final_answer classification jump", () => {
    const draft = part("session1", "text", 1, "final_answer");
    const reasoning = part("think1", "reasoning_content", 2);
    const tool = part("tool1", "tool_call", 3);
    expect(visible([draft, reasoning, tool])).toEqual(["think1", "tool1", "session1"]);
    expect(visible([{ ...draft, data: { kind: "plan_narration" } }, reasoning, tool]))
      .toEqual(["session1", "think1", "tool1"]);
  });

  it("keeps opening text visible when a tool round classifies it as narration", () => {
    const stream = [part("session1", "text", 1), part("think1", "reasoning_content", 2), part("tool1", "tool_call", 3)];
    expect(groupPartsForDisplay(stream, { live: true }).map(s => [s.kind, s.parts.map(p => p.id)]))
      .toEqual([["chain", ["think1", "tool1"]], ["parts", ["session1"]]]);
    const promoted = [{ ...stream[0], id: "plan1", data: { kind: "plan_narration" } }, ...stream.slice(1)];
    expect(groupPartsForDisplay(promoted, { live: true }).map(s => [s.kind, s.parts.map(p => p.id)]))
      .toEqual([["parts", ["plan1"]], ["chain", ["think1", "tool1"]]]);
  });

  it("preserves the requested five-block order through final boundary and reload", () => {
    const stream = [
      part("session1", "text", 1, "plan_narration"),
      part("think1", "reasoning_content", 2),
      part("tool1", "tool_call", 3),
      part("think2", "reasoning_content", 5),
      part("session2", "text", 6),
    ];
    const expected = ["session1", "think1", "tool1", "think2", "session2"];
    expect(visible(stream)).toEqual(expected);
    expect(visible(stream, true, "session2")).toEqual(expected);
    const history = stream.map((p) => ({ ...p, status: "completed" as const, data: p.id === "session2" ? { kind: "final_answer" } : p.data }));
    expect(visible(history, false)).toEqual(expected);
  });

  it("keeps ordinary no-tool final answers outside the thinking fold", () => {
    const stream = [part("answer", "text", 1, "final_answer"), part("think", "reasoning_content", 2)];
    expect(groupPartsForDisplay(stream, { live: true, boundary: { finalPartId: "answer" } })
      .map((s) => [s.kind, s.parts.map((p) => p.id)]))
      .toEqual([["chain", ["think"]], ["parts", ["answer"]]]);
  });

  it("defers leading unreferenced interactive choice cards after text in ordinal flow", () => {
    const quiz: MessagePart = {
      id: "quiz-1",
      type: "component",
      sequence: 1,
      status: "completed",
      data: { component_type: "single_choice", component_id: "cmp_1" },
    };
    const answer: MessagePart = {
      id: "answer-1",
      type: "text",
      sequence: 2,
      content: "第一站考点解析",
      status: "completed",
      data: { kind: "final_answer", answer_flow: "ordinal" },
    };
    expect(
      groupPartsForDisplay([quiz, answer], { live: true })
        .flatMap((s) => s.parts.map((p) => p.id)),
    ).toEqual(["answer-1", "quiz-1"]);
    expect(
      groupPartsForDisplay([quiz, answer], { live: false })
        .flatMap((s) => s.parts.map((p) => p.id)),
    ).toEqual(["answer-1", "quiz-1"]);
  });

  it("places component_id-referenced interactive cards inline within text", () => {
    const quiz: MessagePart = {
      id: "quiz-1",
      type: "component",
      sequence: 1,
      status: "completed",
      data: { component_type: "single_choice", component_id: "cmp_1" },
    };
    const prefix = "第一站讲解[[artifact:component_id:cmp_1]]";
    const answer: MessagePart = {
      id: "answer-1",
      type: "text",
      sequence: 2,
      content: `${prefix}下一站预告`,
      status: "completed",
      data: { kind: "final_answer", answer_flow: "ordinal" },
    };
    expect(
      groupPartsForDisplay([quiz, answer], { live: true })
        .flatMap((s) => s.parts.map((p) => p.id)),
    ).toEqual(["answer-1", "quiz-1", `answer-1:rich:${prefix.length}`]);
  });
});
