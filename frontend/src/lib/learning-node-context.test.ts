import { afterEach, expect, it, vi } from "vitest";
import {
  clearLearningNodeContext,
  isLearningNodeComposerDraft,
  learningNodeComposerDraft,
  readLearningNodeContext,
  storeLearningNodeContext,
} from "./learning-node-context";
import { publishLearningNodeContext } from "./session-graph-binding";

afterEach(() => {
  vi.restoreAllMocks();
  clearLearningNodeContext();
});

it("keeps existing storage, draft routes, and session boundaries compatible", () => {
  const key = "learngraph:active-learning-node";
  sessionStorage.setItem(key, "invalid");
  expect(readLearningNodeContext()).toBeUndefined();
  sessionStorage.setItem(key, JSON.stringify({ graphId: "g" }));
  expect(readLearningNodeContext("a")).toEqual({ graphId: "g" });
  const context = { graphId: "g", nodeIds: ["1", "2"], sessionId: "a", learningPackage: true, openKey: "x" };
  storeLearningNodeContext(context);
  expect(readLearningNodeContext("b")).toBeUndefined();
  expect(readLearningNodeContext("a")).toEqual(context);
  clearLearningNodeContext();
  expect(sessionStorage.getItem(key)).toBeNull();
});

it("publishes exactly once even without storage; local writes do not publish", () => {
  const selected = vi.fn();
  const context = { graphId: "g", nodeId: "n" };
  window.addEventListener("learngraph:learning-node-selected", selected);
  try {
    storeLearningNodeContext(context);
    expect(selected).not.toHaveBeenCalled();
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("full"); });
    publishLearningNodeContext(context);
    expect(selected).toHaveBeenCalledTimes(1);
    expect(selected.mock.calls[0][0].detail).toEqual(context);
  } finally {
    window.removeEventListener("learngraph:learning-node-selected", selected);
  }
});

it("replaces only blank or generated drafts when selecting a node", () => {
  expect(isLearningNodeComposerDraft("  ")).toBe(true);
  expect(isLearningNodeComposerDraft(learningNodeComposerDraft("A"), "A")).toBe(true);
  expect(isLearningNodeComposerDraft("什么是 B？")).toBe(true);
  expect(isLearningNodeComposerDraft("什么是 B？\n举个例子", "B")).toBe(false);
  expect(isLearningNodeComposerDraft("My draft", "A")).toBe(false);
});
