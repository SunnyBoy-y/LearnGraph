import '@/test/inactive-acp';
import { QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";

import { apiClient } from "@/api/client";
import { TooltipProvider } from "@/components/ui/tooltip";
import { workspaceQueryKey } from "@/lib/query-keys";
import { clearSessionStream } from "@/lib/session-streams";
import { createTestQueryClient } from "@/test/render";
import type {
  Message,
  MessageListPage,
  MessageSnapshot,
  Session,
  SessionCompaction,
  SessionMessageStreamData,
} from "@/types/sessions";
import { ChatCanvasPage } from "./chat-pages";

vi.mock("@/features/auth/auth-context-value", () => ({
  useAuth: () => ({ workspaceId: "test-workspace", effectivePermissions: [] }),
}));

const workspaceId = "test-workspace";

function makeSession(id: string): Session {
  return {
    id,
    workspace_id: workspaceId,
    title: `Conversation ${id}`,
    status: "active",
    memory_enabled: true,
    model_snapshot: {},
    context_capsule: {},
    graph_id: null,
    current_node_id: null,
    project_id: null,
    goal_id: null,
  } as Session;
}

function makePage(items: Message[]): MessageListPage {
  return {
    items,
    has_more_before: false,
    total_count: items.length,
    oldest_id: items[0]?.id ?? null,
    newest_id: items.at(-1)?.id ?? null,
  };
}

function setupMultiDevice(options: {
  sessionId: string;
  hideUsage?: boolean;
  compaction?: () => SessionCompaction | null;
  onMessagesGet: (callCount: number) => MessageListPage;
  onSnapshotGet: (callCount: number) => MessageSnapshot;
  onEventsGet: (
    afterEventId: string | undefined,
    callCount: number,
  ) => Promise<SessionMessageStreamData[]> | SessionMessageStreamData[];
}) {
  const queryClient = createTestQueryClient();
  const session = makeSession(options.sessionId);
  const provider = {
    id: "sync-provider",
    provider_type: "openai_compatible_chat",
    display_name: "Sync Model",
    enabled: true,
    remote_capability: true,
    capabilities: { default_model: "sync-model" },
  };
  const models = {
    provider_id: provider.id,
    status: "ok",
    models: [
      {
        id: "sync-model",
        roles: ["llm"],
        enabled: true,
        remote: true,
        streaming: true,
      },
    ],
  };
  const settings = [
    { key: "chat.context_usage", value: { enabled: !options.hideUsage } },
    { key: "chat.suggested_prompts", value: { enabled: false } },
    { key: "chat.default_response_mode", value: { response_mode: "fast" } },
  ];
  queryClient.setQueryData(workspaceQueryKey(workspaceId, "sessions"), [session]);
  queryClient.setQueryData(workspaceQueryKey(workspaceId, "providers"), [provider]);
  queryClient.setQueryData(
    workspaceQueryKey(workspaceId, "provider-models", provider.id),
    models,
  );
  queryClient.setQueryData(workspaceQueryKey(workspaceId, "settings"), settings);

  let messagesCalls = 0;
  let snapshotCalls = 0;
  let eventsCalls = 0;

  vi.spyOn(apiClient, "get").mockImplementation(async (path, reqOptions) => {
    if (path === "/providers") return [provider];
    if (path === `/providers/${provider.id}/models`) return models;
    if (path === "/settings") return settings;
    if (path === "/sandbox/agent/readiness") return { available: true };
    if (path === `/sessions/${options.sessionId}`) return session;
    if (path.endsWith("/context-summary")) return options.compaction?.() ?? null;
    if (path.endsWith("/context-usage")) return {
      session_id: session.id, compaction: options.compaction?.() ?? null,
      estimated_tokens: 4000, input_budget_tokens: 100000, compaction_threshold_tokens: 90000,
      remaining_tokens: 86000, used_ratio: 0.04, context_window_tokens: 100000, compaction_ratio: 0.9, message_count: 4,
    };
    if (path.endsWith("/events")) {
      eventsCalls += 1;
      const afterEventId =
        typeof reqOptions?.query?.after_event_id === "string"
          ? reqOptions.query.after_event_id
          : undefined;
      return options.onEventsGet(afterEventId, eventsCalls);
    }
    if (path.includes(`/sessions/${options.sessionId}/messages/`)) {
      snapshotCalls += 1;
      return options.onSnapshotGet(snapshotCalls);
    }
    return [];
  });

  vi.spyOn(apiClient, "getConditional").mockImplementation(async (path) => {
    if (path === `/sessions/${options.sessionId}/messages`) {
      messagesCalls += 1;
      return {
        notModified: false,
        etag: `etag-${messagesCalls}`,
        data: options.onMessagesGet(messagesCalls),
      };
    }
    return { notModified: false, etag: null, data: null };
  });

  const router = createMemoryRouter(
    [{ path: "/w/:workspaceId/chat/:sessionId", element: <ChatCanvasPage /> }],
    { initialEntries: [`/w/${workspaceId}/chat/${options.sessionId}`] },
  );

  render(
    <QueryClientProvider client={queryClient}>
      <TooltipProvider>
        <RouterProvider router={router} />
      </TooltipProvider>
    </QueryClientProvider>,
  );

  return {
    queryClient,
    getCounts: () => ({ messagesCalls, snapshotCalls, eventsCalls }),
  };
}

describe("multi-device passive session sync", () => {
  afterEach(() => {
    clearSessionStream("sync-session-1");
    clearSessionStream("sync-session-2");
    vi.restoreAllMocks();
  });

  it("receives incremental events from snapshot cursor without showing resume banner or looping on completion", async () => {
    const sessionId = "sync-session-1";
    const userMsg: Message = {
      id: "u1",
      workspace_id: workspaceId,
      session_id: sessionId,
      parent_message_id: null,
      role: "user",
      version: 1,
      status: "completed",
      content: "Explain graph sync",
      parts: [],
      provider_trace: {},
      created_at: "2026-11-28T09:00:00Z",
    };
    const inFlightMsg: Message = {
      id: "a1",
      workspace_id: workspaceId,
      session_id: sessionId,
      parent_message_id: "u1",
      role: "assistant",
      version: 1,
      status: "streaming",
      content: "已经生成的内容",
      parts: [
        {
          id: "part-1",
          type: "text",
          status: "streaming",
          content: "已经生成的内容",
          sequence: 0,
        },
      ],
      provider_trace: {},
      created_at: "2026-11-28T09:00:01Z",
    };
    const completedMsg: Message = {
      ...inFlightMsg,
      status: "completed",
      content: "已经生成的内容 + 新增内容",
      parts: [
        {
          id: "part-1",
          type: "text",
          status: "completed",
          content: "已经生成的内容 + 新增内容",
          sequence: 0,
        },
      ],
    };

    let finished = false;
    const seenAfterEventIds: Array<string | undefined> = [];

    const { getCounts, queryClient } = setupMultiDevice({
      sessionId,
      compaction: () => finished ? {
        id: 'summary-a0', session_id: sessionId, last_message_id: 'a0',
        turn_count: 1, message_count: 2, summary: 'Earlier constraints',
      } : null,
      onMessagesGet: () =>
        makePage([
          { ...userMsg, id: 'u0', content: 'Earlier question' },
          { ...completedMsg, id: 'a0', parent_message_id: 'u0', content: 'Earlier answer', parts: [] },
          userMsg, finished ? completedMsg : inFlightMsg,
        ]),
      onSnapshotGet: (call) => {
        if (call === 1) {
          return {
            ...inFlightMsg,
            message_version_id: "ver-1",
            last_event_id: "ev-2",
            last_sequence: 2,
            updated_at: "2026-11-28T09:00:02Z",
          };
        }
        finished = true;
        return {
          ...completedMsg,
          message_version_id: "ver-1",
          last_event_id: "ev-5",
          last_sequence: 5,
          updated_at: "2026-11-28T09:00:03Z",
        };
      },
      onEventsGet: (afterEventId) => {
        seenAfterEventIds.push(afterEventId);
        finished = true;
        return [
          // Duplicate older event (seq 2 <= snapshot seq 2) must be ignored
          {
            event_id: "ev-2",
            sequence: 2,
            session_id: sessionId,
            message_id: "a1",
            message_version_id: "ver-1",
            part_id: "part-1",
            type: "part.delta",
            event: "part.delta",
            part: {
              id: "part-1",
              type: "text",
              status: "streaming",
              content_delta: "DUPLICATE",
            },
          },
          // New incremental event (seq 3)
          {
            event_id: "ev-3",
            sequence: 3,
            session_id: sessionId,
            message_id: "a1",
            message_version_id: "ver-1",
            part_id: "part-1",
            type: "part.delta",
            event: "part.delta",
            part: {
              id: "part-1",
              type: "text",
              status: "streaming",
              content_delta: " + 新增内容",
            },
          },
          {
            event_id: "ev-4",
            sequence: 4,
            session_id: sessionId,
            message_id: "a1",
            message_version_id: "ver-1",
            part_id: null,
            type: "context.compaction.completed",
            payload: { estimated_tokens_before: 12_000, estimated_tokens_after: 4_000 },
          },
          // Terminal event
          {
            event_id: "ev-5",
            sequence: 5,
            session_id: sessionId,
            message_id: "a1",
            message_version_id: "ver-1",
            part_id: null,
            type: "message.completed",
            event: "message.completed",
            status: "completed",
            provider_trace: {},
          },
        ] as unknown as SessionMessageStreamData[];
      },
    });
    const invalidate = vi.spyOn(queryClient, "invalidateQueries");

    // Wait for snapshot hydration separately from rendering the replayed frame.
    await waitFor(() => expect(seenAfterEventIds).toEqual(["ev-2"]), { timeout: 5000 });
    await waitFor(() => {
      expect(screen.getByText("已经生成的内容 + 新增内容")).toBeInTheDocument();
    }, { timeout: 5000 });

    // Must never show the "正在续接生成任务" banner during normal cross-device sync
    expect(screen.queryByText("正在续接生成任务")).not.toBeInTheDocument();
    expect(
      screen.queryByText("检测到仍在生成的回答，正在从持久事件续接"),
    ).not.toBeInTheDocument();

    // Must never duplicate or wipe persisted content
    expect(screen.queryByText(/DUPLICATE/)).not.toBeInTheDocument();
    expect(seenAfterEventIds[0]).toBe("ev-2");
    expect(invalidate.mock.calls.map(([filters]) => filters?.queryKey).filter(
      (key) => key?.[2] === "context-usage",
    )).toEqual([workspaceQueryKey(workspaceId, "context-usage", sessionId)]);
    const divider = (await screen.findByText('上下文已压缩')).closest('.context-summary-divider')!;
    expect(divider.previousElementSibling).toHaveAttribute('data-message-mount-id', 'a0');
    expect(divider.nextElementSibling).toHaveAttribute('data-message-mount-id', 'u1');
    expect(vi.mocked(apiClient.get).mock.calls.some(([path]) => path.endsWith('/context-summary'))).toBe(false);

    // Wait a tick to ensure completion does not re-trigger another resume loop
    await new Promise((r) => setTimeout(r, 100));
    expect(getCounts().eventsCalls).toBe(1);
    expect(screen.queryByText("正在续接生成任务")).not.toBeInTheDocument();
  }, 15_000);

  it('anchors only the verified summary after paging, independent of the statistics setting', async () => {
    const sessionId = 'sync-session-1';
    const message: Message = {
      id: 'recent', session_id: sessionId, workspace_id: workspaceId, parent_message_id: null,
      role: 'user', version: 1, status: 'completed', content: 'Current question', parts: [],
      provider_trace: {}, created_at: '2026-11-28T09:00:00Z',
    };
    let summary: SessionCompaction | null = {
      id: 'original', session_id: sessionId, last_message_id: 'old', turn_count: 18, message_count: 37, summary: 'Old summary',
    };
    const { queryClient } = setupMultiDevice({
      sessionId, hideUsage: true, compaction: () => summary,
      onMessagesGet: () => makePage([message]),
      onSnapshotGet: () => { throw new Error('unexpected snapshot') }, onEventsGet: () => [],
    });
    await screen.findByText('Current question', { selector: '[data-message-mount-id="recent"] span' });
    await waitFor(() => expect(apiClient.get).toHaveBeenCalledWith(`/sessions/${sessionId}/context-summary`, expect.anything()));
    expect(screen.queryByText('上下文已压缩')).not.toBeInTheDocument();
    act(() => {
      queryClient.setQueryData(workspaceQueryKey(workspaceId, 'messages', sessionId), [
        { ...message, id: 'old', content: 'Earlier question' }, message,
      ]);
    });
    fireEvent.click(await screen.findByText('18 轮对话'));
    expect(screen.getByText('Old summary')).toBeVisible();
    const refresh = async () => {
      await act(async () => { await queryClient.invalidateQueries({queryKey: workspaceQueryKey(workspaceId, 'context-usage', sessionId)}) });
    };
    summary = { ...summary, id: 'updated', summary: 'New summary', turn_count: 19, last_message_id: 'recent' };
    await refresh();
    const latest = await screen.findByText('19 轮对话');
    expect(latest.closest('button')).toHaveAttribute('aria-expanded', 'false');
    expect(latest.closest('.context-summary-divider')?.previousElementSibling).toHaveAttribute('data-message-mount-id', 'recent');
    expect(screen.queryByText('Old summary')).not.toBeInTheDocument();
    summary = { ...summary, session_id: 'other-session' };
    await refresh();
    await waitFor(() => expect(screen.queryByText('上下文已压缩')).not.toBeInTheDocument());
    summary = { ...summary, session_id: sessionId };
    await refresh();
    expect(await screen.findByText('19 轮对话')).toBeVisible();
    summary = null;
    act(() => {
      queryClient.setQueryData(workspaceQueryKey(workspaceId, 'messages', sessionId), [
        { ...message, id: 'old', content: 'Edited question', version: 2 }, message,
      ]);
    });
    await waitFor(() => expect(screen.queryByText('上下文已压缩')).not.toBeInTheDocument());
  });

  it("shows reconnect notice only on real network error and clears on recovery", async () => {
    const sessionId = "sync-session-2";
    const userMsg: Message = {
      id: "u2",
      workspace_id: workspaceId,
      session_id: sessionId,
      parent_message_id: null,
      role: "user",
      version: 1,
      status: "completed",
      content: "Test reconnect",
      parts: [],
      provider_trace: {},
      created_at: "2026-11-28T09:00:00Z",
    };
    const inFlightMsg: Message = {
      id: "a2",
      workspace_id: workspaceId,
      session_id: sessionId,
      parent_message_id: "u2",
      role: "assistant",
      version: 1,
      status: "streaming",
      content: "部分回答",
      parts: [
        {
          id: "part-2",
          type: "text",
          status: "streaming",
          content: "部分回答",
          sequence: 0,
        },
      ],
      provider_trace: {},
      created_at: "2026-11-28T09:00:01Z",
    };
    const completedMsg: Message = {
      ...inFlightMsg,
      status: "completed",
      parts: [
        {
          id: "part-2",
          type: "text",
          status: "completed",
          content: "部分回答",
          sequence: 0,
        },
      ],
    };

    let finished = false;
    setupMultiDevice({
      sessionId,
      onMessagesGet: () =>
        makePage([userMsg, finished ? completedMsg : inFlightMsg]),
      onSnapshotGet: (call) => {
        if (call === 1) {
          return {
            ...inFlightMsg,
            message_version_id: "ver-1",
            last_event_id: "ev-1",
            last_sequence: 1,
            updated_at: "2026-11-28T09:00:02Z",
          };
        }
        if (call === 2) {
          // Keep streaming during the transient events failure
          return {
            ...inFlightMsg,
            message_version_id: "ver-1",
            last_event_id: "ev-1",
            last_sequence: 1,
            updated_at: "2026-11-28T09:00:02Z",
          };
        }
        finished = true;
        return {
          ...completedMsg,
          message_version_id: "ver-1",
          last_event_id: "ev-2",
          last_sequence: 2,
          updated_at: "2026-11-28T09:00:03Z",
        };
      },
      onEventsGet: (_afterEventId, call) => {
        if (call === 1) {
          throw new Error("Network timeout");
        }
        finished = true;
        return [
          {
            event_id: "ev-2",
            sequence: 2,
            session_id: sessionId,
            message_id: "a2",
            message_version_id: "ver-1",
            part_id: null,
            type: "message.completed",
            event: "message.completed",
            status: "completed",
            provider_trace: {},
          },
        ] as unknown as SessionMessageStreamData[];
      },
    });

    await waitFor(() => {
      expect(screen.getByText(/连接中断，正在重连（1\/5）/)).toBeInTheDocument();
    });

    await waitFor(
      () => {
        expect(
          screen.queryByText(/连接中断，正在重连/),
        ).not.toBeInTheDocument();
      },
      { timeout: 3000 },
    );
  });
});
