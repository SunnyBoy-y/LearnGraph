import { QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createMemoryRouter, RouterProvider } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";

import { apiClient } from "@/api/client";
import { TooltipProvider } from "@/components/ui/tooltip";
import { clearSessionStream } from "@/lib/session-streams";
import { createTestQueryClient } from "@/test/render";
import type { Message, MessageRetryRequest, Session } from "@/types/sessions";
import { ChatCanvasPage } from "./chat-pages";

vi.mock("@/features/auth/auth-context-value", () => ({
  useAuth: () => ({ workspaceId: "test-workspace", effectivePermissions: [] }),
}));
vi.mock("@/api/acp", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/api/acp")>(),
  getACPSessionBinding: vi.fn(async () => null),
}));

function setup(withAnswer = true, disconnectAfterStart = false) {
  const sessionId = `replacement-${crypto.randomUUID()}`;
  const session = { id: sessionId, workspace_id: "test-workspace", title: "原会话",
    status: "active", memory_enabled: true, model_snapshot: {}, context_capsule: {},
  } as Session;
  const user: Message = { id: "original-user", workspace_id: "test-workspace", session_id: sessionId,
    parent_message_id: null, role: "user", version: 1, status: "completed", content: "原问题",
    parts: [{ id: "user-text", type: "text", status: "completed", content: "原问题" }],
    provider_trace: {}, created_at: "2026-12-22T01:00:00Z",
  };
  const answer: Message = { ...user, id: "original-answer", parent_message_id: user.id, role: "assistant",
    content: "原回答", parts: [{ id: "answer-text", type: "text", status: "completed", content: "原回答", data: { kind: "final_answer" } }],
    provider_trace: { provider_id: "replacement-provider", model_id: "test-model", thinking_mode: "off", agent_mode: false, web_search: false },
  };
  let rows = withAnswer ? [user, answer] : [user];
  const page = () => ({ items: rows, has_more_before: false, total_count: rows.length, oldest_id: user.id, newest_id: rows.at(-1)?.id });
  vi.spyOn(apiClient, "get").mockImplementation(async (path) => {
    if (path === "/sessions") return [session];
    if (path === `/sessions/${sessionId}`) return session;
    if (path === "/providers") return [{ id: "replacement-provider", provider_type: "openai_compatible_chat", display_name: "Test Model",
      enabled: true, remote_capability: true, capabilities: { default_model: "test-model" } }];
    if (path === "/providers/replacement-provider/models") return { models: [{ id: "test-model", roles: ["llm"], enabled: true, remote: true, streaming: true }] };
    if (path === "/settings") return [{ key: "chat.default_response_mode", value: { response_mode: "fast" } }, { key: "chat.suggested_prompts", value: { enabled: false } }];
    if (path === `/sessions/${sessionId}/messages`) return page();
    if (path === `/sessions/${sessionId}/messages/${answer.id}/events` && disconnectAfterStart) {
      return [
        { type: "message.failed", event_id: "old-event", sequence: 1, message_version_id: "stale" },
        { type: "message.completed", event_id: "finished", sequence: 2, message_id: answer.id,
          message_version_id: "current-answer-version", payload: { status: "completed", answer_parts: answer.parts } },
      ];
    }
    if (path.endsWith("/versions")) return [{ id: "current-answer-version", message_id: answer.id, version: answer.version, status: "completed", provider_trace: answer.provider_trace }];
    if (path === `/sessions/${sessionId}/messages/${answer.id}`) return { ...answer, message_version_id: "current-answer-version" };
    if (path === `/sessions/${sessionId}/messages/${user.id}`) return { ...user, message_version_id: "current-user-version" };
    return [];
  });
  vi.spyOn(apiClient, "getConditional").mockImplementation((async (path: string) => ({ notModified: false, etag: null,
    data: path === `/sessions/${sessionId}/messages` ? page() : await apiClient.get(path),
  })) as typeof apiClient.getConditional);
  const post = vi.spyOn(apiClient, "post").mockRejectedValue(new Error("Unexpected write"));
  const stream = vi.spyOn(apiClient, "postSse").mockImplementation((async function* (_path: string, body: MessageRetryRequest) {
    if (body.edited_content) {
      user.content = body.edited_content;
      user.parts = [{ ...user.parts[0], content: body.edited_content }];
    }
    answer.version = withAnswer ? 2 : 1;
    answer.content = "更新后的回答";
    answer.parts = [{ ...answer.parts[0], content: answer.content }];
    rows = [user, answer];
    for (const [index, type] of ["message.started", "message.completed"].entries()) {
      yield { event: type, data: { type, event_id: `replacement-event-${index}`, sequence: index + 1,
        message_id: answer.id, message_version_id: "current-answer-version",
        payload: { content: answer.content, status: "completed", answer_parts: answer.parts },
      } };
      if (disconnectAfterStart && index === 0) throw new Error("simulated disconnect");
    }
  }) as typeof apiClient.postSse);
  const router = createMemoryRouter([{ path: "/w/:workspaceId/chat/:sessionId", element: <ChatCanvasPage /> }],
    { initialEntries: [`/w/test-workspace/chat/${sessionId}`] });
  const queryClient = createTestQueryClient();
  const view = render(<QueryClientProvider client={queryClient}><TooltipProvider><RouterProvider router={router} /></TooltipProvider></QueryClientProvider>);
  return { ...view, router, post, stream, sessionId };
}

describe("chat answer replacement", () => {
  afterEach(() => vi.restoreAllMocks());

  it("replays the current version after disconnect without submitting a second regeneration", async () => {
    const view = setup(true, true);
    const user = userEvent.setup();
    try {
      await user.click(await screen.findByRole("button", { name: "重新生成" }));
      await user.click(await screen.findByRole("menuitem", { name: /^重新生成/ }));
      await waitFor(() => expect(apiClient.get).toHaveBeenCalledWith(
        `/sessions/${view.sessionId}/messages/original-answer/events`,
        expect.objectContaining({ query: { after_event_id: "replacement-event-0", message_version_id: "current-answer-version" } }),
      ));
      await screen.findByText("更新后的回答");
      expect(screen.queryByText("原回答")).not.toBeInTheDocument();
      expect(view.stream).toHaveBeenCalledTimes(1);
      expect(view.router.state.location.pathname).toBe(`/w/test-workspace/chat/${view.sessionId}`);
    } finally {
      clearSessionStream(view.sessionId);
      view.unmount();
    }
  });

  it("regenerates the current answer without creating a conversation or a version selector", async () => {
    const view = setup();
    const user = userEvent.setup();
    try {
      await user.click(await screen.findByRole("button", { name: "重新生成" }));
      expect(await screen.findByText("配置仅本次生效，新回答将替换当前回答。")).toBeInTheDocument();
      await user.click(await screen.findByRole("menuitem", { name: /^重新生成/ }));
      await waitFor(() => expect(view.stream).toHaveBeenCalledWith(
        `/sessions/${view.sessionId}/messages/original-answer/retry`,
        expect.not.objectContaining({ edited_content: expect.anything() }), expect.anything(),
      ));
      await screen.findByText("更新后的回答");
      expect(screen.queryByText("原回答")).not.toBeInTheDocument();
      expect(view.router.state.location.pathname).toBe(`/w/test-workspace/chat/${view.sessionId}`);
      expect(view.post.mock.calls.some(([path]) => path.includes("/branch") || path === "/sessions")).toBe(false);
      const assistant = view.container.querySelector('[data-message-id="original-answer"]');
      if (!assistant) throw new Error("Expected the original answer row");
      fireEvent.mouseEnter(assistant);
      await waitFor(() => expect(apiClient.get).toHaveBeenCalledWith(
        `/sessions/${view.sessionId}/messages/original-answer/versions`,
      ));
      expect(view.container.querySelector(".chat-message-version-row")).toBeNull();
    } finally {
      clearSessionStream(view.sessionId);
      view.unmount();
    }
  });

  it.each([true, false])("edits and resends in the original session (existing answer: %s)", async (withAnswer) => {
    const view = setup(withAnswer);
    try {
      fireEvent.click(await screen.findByRole("button", { name: "编辑消息" }));
      fireEvent.change(screen.getByRole("textbox", { name: "编辑消息" }), { target: { value: "修改后的问题" } });
      fireEvent.click(screen.getByRole("button", { name: "保存并重新回答" }));
      await waitFor(() => expect(view.stream).toHaveBeenCalledWith(
        `/sessions/${view.sessionId}/messages/original-user/retry`,
        expect.objectContaining({ edited_content: "修改后的问题" }), expect.anything(),
      ));
      await screen.findByText("更新后的回答");
      await waitFor(() => expect(screen.queryByRole("button", { name: "保存并重新回答" })).not.toBeInTheDocument());
      expect(view.router.state.location.pathname).toBe(`/w/test-workspace/chat/${view.sessionId}`);
      expect(view.post.mock.calls.some(([path]) => path.includes("/branch") || path === "/sessions")).toBe(false);
      expect(screen.queryByText("原回答")).not.toBeInTheDocument();
      expect(screen.queryByText("版本：")).not.toBeInTheDocument();
    } finally {
      clearSessionStream(view.sessionId);
      view.unmount();
    }
  });
});
