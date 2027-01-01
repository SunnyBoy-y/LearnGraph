import { afterEach, expect, it, vi } from "vitest";
import { cleanupDictation } from "@/api";
import { toast } from "@/lib/notifications";
import { deferred } from "@/test/async";
import { type DictationCleanupSession, DICTATION_CLEANUP_MAX_CHUNK_CHARS } from "./chat-dictation";
import { createDictationCleanup } from "./dictation-cleanup";

vi.mock("@/api", () => ({ cleanupDictation: vi.fn() }));
vi.mock("@/lib/notifications", () => ({ toast: { message: vi.fn() } }));
afterEach(() => vi.resetAllMocks());

function setup(pending: string, interim = "") {
  const session: DictationCleanupSession = {
    prefix: "prefix", pending, interim, cleaned: "", active: "", cleanupEnabled: true,
    degraded: false, failures: 0, inFlight: false, recognitionEnded: false, lastRendered: null,
    providerId: "provider", modelId: "model",
  };
  const active = { current: session };
  let text = "";
  const phase = vi.fn();
  const engine = createDictationCleanup(active, next => {
    text = typeof next === "function" ? next(text) : next;
  }, phase);
  engine.apply(session);
  return { active, session, engine, phase, text: () => text };
}

it("keeps raw chunks after repeated failures without paying for the remaining chunks", async () => {
  const input = "x".repeat(DICTATION_CLEANUP_MAX_CHUNK_CHARS * 3);
  const { session, engine, phase, text } = setup(input, "last");
  vi.mocked(cleanupDictation).mockRejectedValue(new Error("offline"));
  engine.finish(session);
  await vi.waitFor(() => expect(phase).toHaveBeenLastCalledWith(null));
  expect(cleanupDictation).toHaveBeenCalledTimes(2);
  expect(toast.message).toHaveBeenCalledOnce();
  expect(text()).toBe(`prefix ${input}last`);
  expect(session.degraded).toBe(true);
});

it("skipping an in-flight cleanup preserves the partial and suppresses further requests", async () => {
  const input = "a".repeat(DICTATION_CLEANUP_MAX_CHUNK_CHARS);
  const { session, engine, text } = setup(input, "end");
  const result = deferred<Awaited<ReturnType<typeof cleanupDictation>>>();
  vi.mocked(cleanupDictation).mockReturnValue(result.promise);
  engine.finish(session);
  expect(cleanupDictation).toHaveBeenCalledWith({ text: input, context: "prefix ", provider_id: "provider", model_id: "model" });
  engine.skip();
  result.resolve({ text: "late" } as Awaited<ReturnType<typeof cleanupDictation>>);
  await result.promise;
  expect(text()).toBe(`prefix ${input}end`);
  expect(session.cleaned).toBe(input + "end");
  expect(cleanupDictation).toHaveBeenCalledOnce();
});

it("does not end or overwrite a newer dictation session", async () => {
  const { active, session, engine, phase, text } = setup("first");
  vi.mocked(cleanupDictation).mockResolvedValue({ text: "late" } as Awaited<ReturnType<typeof cleanupDictation>>);
  engine.finish(session);
  active.current = { ...session, cleaned: "second", active: "", recognitionEnded: false };
  engine.apply(active.current);
  await Promise.resolve();
  expect(text()).toBe("prefix second");
  expect(phase.mock.calls).toEqual([["polishing"]]);
});
