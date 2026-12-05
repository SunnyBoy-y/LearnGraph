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

  it("shows unclassified text while streaming and folds it only after explicit process classification", () => {
    const stream = [part("session1", "text", 1), part("think1", "reasoning_content", 2), part("tool1", "tool_call", 3)];
    expect(groupPartsForDisplay(stream, { live: true }).map(s => [s.kind, s.parts.map(p => p.id)]))
      .toEqual([["chain", ["think1", "tool1"]], ["parts", ["session1"]]]);
    const promoted = [{ ...stream[0], id: "plan1", data: { kind: "plan_narration" } }, ...stream.slice(1)];
    expect(groupPartsForDisplay(promoted, { live: true }).map(s => [s.kind, s.parts.map(p => p.id)]))
      .toEqual([["chain", ["plan1", "think1", "tool1"]]]);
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
});
