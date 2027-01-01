import { renderHook } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import type { VoiceTask } from "@/features/voice/voice-tasks";
import { useConversationRounds } from "./use-conversation-rounds";

const { managed, rendered, acknowledge } = vi.hoisted(() => {
  const rendered = vi.fn();
  const tasks: VoiceTask[] = [];
  return { managed: vi.fn(() => ({ tasks, rendered })), rendered, acknowledge: vi.fn() };
});
vi.mock("@/features/voice/managed-session-tasks", () => ({ useManagedSessionTasks: managed }));
vi.mock("@/features/voice/voice-session-controller", () => ({ voiceSessionController: { acknowledgeScene: acknowledge } }));

it("uses the latest owner for delayed acknowledgements and ignores unrelated live tasks", () => {
  const voice = { sessionId: "A", tasks: [{ taskId: "task", status: "running" } as VoiceTask] };
  const { result, rerender } = renderHook(({ id, agent }) => useConversationRounds(id, agent, [], voice), {
    initialProps: { id: "A", agent: false },
  });
  const notify = result.current.acknowledgeRoundScene;
  expect(result.current.hasLiveTask(voice.tasks)).toBe(true);
  notify("task", ["scene"]);
  expect(acknowledge).toHaveBeenCalledWith("task", ["scene"], "rendered");
  rerender({ id: "B", agent: false });
  expect(result.current.hasLiveTask(voice.tasks)).toBe(false);
  expect(managed).toHaveBeenLastCalledWith("B");
  const tasks = result.current.roundTasks;
  expect(tasks).toEqual([]);
  rerender({ id: "B", agent: false });
  expect(result.current.roundTasks).toBe(tasks);
  notify("task", [], "failed");
  expect(rendered).toHaveBeenCalledWith("task", [], "failed");
  expect(acknowledge).toHaveBeenCalledTimes(1);
  rerender({ id: "B", agent: true });
  expect(managed).toHaveBeenLastCalledWith(null);
  rerender({ id: "new", agent: false });
  expect(managed).toHaveBeenLastCalledWith(null);
});
