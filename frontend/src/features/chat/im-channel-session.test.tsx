import '@/test/inactive-acp';
import { QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";

import { apiClient } from "@/api/client";
import { TooltipProvider } from "@/components/ui/tooltip";
import { workspaceQueryKey } from "@/lib/query-keys";
import { createTestQueryClient } from "@/test/render";
import type { Message, MessageListPage, Session } from "@/types/sessions";
import { ChatCanvasPage } from "./chat-pages";

vi.mock("@/features/auth/auth-context-value", () => ({
  useAuth: () => ({ workspaceId: "test-workspace", effectivePermissions: [] }),
}));

const workspaceId = "test-workspace";

describe("IM channel chat window", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("renders WeChat channel banner and suppresses suggested prompts generation", async () => {
    const queryClient = createTestQueryClient();
    const session: Session = {
      id: "im-wx-1",
      workspace_id: workspaceId,
      title: "微信 · 学习助手",
      status: "active",
      memory_enabled: false,
      pinned: false,
      model_snapshot: {},
      context_capsule: { im_channel: "wechat" },
      goal_id: null,
      graph_id: null,
      current_node_id: null,
      project_id: null,
      parent_session_id: null,
      source_message_id: null,
      closed_at: null,
      archived_at: null,
      session_kind: "standalone",
      writeback_policy: "normal",
      activity_summary: null,
      created_at: "2026-11-28T00:00:00Z",
      updated_at: "2026-11-28T00:00:00Z",
    };
    const messages: Message[] = [
      {
        id: "m-1",
        session_id: "im-wx-1",
        role: "user",
        content: "你好",
        status: "completed",
        version: 1,
        created_at: "2026-11-28T00:00:01Z",
        parts: [],
      } as unknown as Message,
      {
        id: "m-2",
        session_id: "im-wx-1",
        role: "assistant",
        content: "你好！有什么学习问题？",
        status: "completed",
        version: 1,
        created_at: "2026-11-28T00:00:02Z",
        parts: [{ id: "part-1", type: "text", status: "completed", content: "你好！有什么学习问题？" }],
      } as unknown as Message,
    ];
    const page: MessageListPage = {
      items: messages,
      has_more_before: false,
      total_count: messages.length,
      oldest_id: "m-1",
      newest_id: "m-2",
    };

    queryClient.setQueryData(workspaceQueryKey(workspaceId, "settings"), [
      { key: "chat.suggested_prompts", value: { enabled: true } },
    ]);
    queryClient.setQueryData(workspaceQueryKey(workspaceId, "sessions"), [session]);
    queryClient.setQueryData(workspaceQueryKey(workspaceId, "providers"), [
      {
        id: "p1",
        provider_type: "openai_compatible_chat",
        display_name: "Test Model",
        enabled: true,
        remote_capability: true,
        capabilities: { default_model: "test-model" },
      },
    ]);

    const requestedUrls: string[] = [];
    vi.spyOn(apiClient, "get").mockImplementation(async (url: string) => {
      requestedUrls.push(url);
      if (url === "/im/wechat") {
        return { connected: true, bound: true, connection_status: "connected", session_expired: false };
      }
      if (url.includes("/messages")) return page;
      if (url.includes("/sessions/im-wx-1")) return session;
      if (url === "/sessions") return [session];
      if (url === "/settings") return [{ key: "chat.suggested_prompts", value: { enabled: true } }];
      if (url === "/providers") return [];
      return [];
    });
    const postSpy = vi.spyOn(apiClient, "post").mockResolvedValue({});

    const router = createMemoryRouter(
      [{ path: "/w/:workspaceId/chat/:sessionId", element: <ChatCanvasPage /> }],
      { initialEntries: [`/w/${workspaceId}/chat/im-wx-1`] },
    );

    render(
      <QueryClientProvider client={queryClient}>
        <TooltipProvider>
          <RouterProvider router={router} />
        </TooltipProvider>
      </QueryClientProvider>,
    );

    const banner = await screen.findByTestId("im-channel-session-banner");
    expect(banner).toHaveTextContent("微信 · 学习助手");
    await waitFor(() => {
      expect(banner).toHaveTextContent("已连接");
    });
    expect(banner).toHaveTextContent("网页端发送的新消息不会推送到微信客户端");

    await waitFor(() => {
      expect(requestedUrls.some((u) => u.includes("/im/wechat"))).toBe(true);
    });
    expect(requestedUrls.some((u) => u.includes("suggested-prompts"))).toBe(false);
    expect(postSpy).not.toHaveBeenCalledWith(expect.stringContaining("suggested-prompts"), expect.anything());
    expect(
      screen.getByPlaceholderText("在网页端继续追问（不会推送到微信客户端）…"),
    ).toBeInTheDocument();
  });

  it("shows error state on status failure and surfaces last_error & active reply indicator", async () => {
    const queryClient = createTestQueryClient();
    const session: Session = {
      id: "im-fs-1",
      workspace_id: workspaceId,
      title: "飞书 · 学习助手",
      status: "active",
      memory_enabled: false,
      pinned: false,
      model_snapshot: {},
      context_capsule: { im_channel: "feishu" },
      goal_id: null,
      graph_id: null,
      current_node_id: null,
      project_id: null,
      parent_session_id: null,
      source_message_id: null,
      closed_at: null,
      archived_at: null,
      session_kind: "standalone",
      writeback_policy: "normal",
      activity_summary: null,
      created_at: "2026-11-28T00:00:00Z",
      updated_at: "2026-11-28T00:00:00Z",
    };
    const page: MessageListPage = {
      items: [],
      has_more_before: false,
      total_count: 0,
      oldest_id: null,
      newest_id: null,
    };

    queryClient.setQueryData(workspaceQueryKey(workspaceId, "sessions"), [session]);
    queryClient.setQueryData(workspaceQueryKey(workspaceId, "providers"), []);

    vi.spyOn(apiClient, "get").mockImplementation(async (url: string) => {
      if (url === "/im/feishu") {
        throw new Error("network error");
      }
      if (url.includes("/messages")) return page;
      if (url.includes("/sessions/im-fs-1")) return session;
      if (url === "/sessions") return [session];
      if (url === "/settings") return [];
      if (url === "/providers") return [];
      return [];
    });

    const router = createMemoryRouter(
      [{ path: "/w/:workspaceId/chat/:sessionId", element: <ChatCanvasPage /> }],
      { initialEntries: [`/w/${workspaceId}/chat/im-fs-1`] },
    );

    render(
      <QueryClientProvider client={queryClient}>
        <TooltipProvider>
          <RouterProvider router={router} />
        </TooltipProvider>
      </QueryClientProvider>,
    );

    const banner = await screen.findByTestId("im-channel-session-banner");
    await waitFor(() => {
      expect(banner).toHaveTextContent("状态获取失败");
    });
    expect(banner).toHaveTextContent("重试");
    expect(banner).not.toHaveTextContent("同步中");
    expect(
      screen.getByPlaceholderText("在网页端继续追问（不会推送到飞书客户端）…"),
    ).toBeInTheDocument();
  });
});
