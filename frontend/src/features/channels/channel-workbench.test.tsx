import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { apiClient } from "@/api/client";
import { ChannelWorkbench } from "./channel-workbench";
import { ChannelAssistantResources } from "./channel-assistant-resources";
import { PersistentChannelIntelligentUI } from "./channel-intelligent-ui";
import { channelAnswerParts } from "./channel-message-content";
import type { ChannelMessageItem } from "@/api/channels";

function wrapper(children: React.ReactNode) {
  return render(
    <QueryClientProvider
      client={
        new QueryClient({
          defaultOptions: {
            queries: { retry: false },
            mutations: { retry: false },
          },
        })
      }
    >
      <MemoryRouter>{children}</MemoryRouter>
    </QueryClientProvider>,
  );
}
const props = {
  workspaceId: "ws",
  onChange: vi.fn(),
  onBack: vi.fn(),
  onSettings: vi.fn(),
  conversations: [],
};
beforeEach(() => {
  vi.restoreAllMocks();
  Element.prototype.scrollIntoView = vi.fn();
});

describe("channel workbench", () => {
  it("restores a running server turn and can stop it after reopening the workbench", async () => {
    let cancelled = false;
    vi.spyOn(apiClient, "get").mockImplementation(async (path) =>
      path.includes("/messages")
        ? {
            items: [
              {
                id: "running",
                role: "assistant",
                status: cancelled ? "cancelled" : "streaming",
                parts: [],
                content: "",
                created_at: "2026-12-21T00:00:00Z",
              },
            ],
          }
        : path === "/sandbox/agent-tasks"
          ? { tasks: [] }
          : [],
    );
    const post = vi
      .spyOn(apiClient, "post")
      .mockImplementation(async (path) => {
        if (path.endsWith("/cancel")) {
          cancelled = true;
          return undefined;
        }
        return { session_id: "native" };
      });
    wrapper(<ChannelWorkbench {...props} view="companion" />);
    await userEvent.click(
      await screen.findByRole("button", { name: "停止小愣生成" }),
    );
    expect(post).toHaveBeenCalledWith(
      "/sessions/native/messages/running/cancel",
    );
    expect(
      await screen.findByRole("button", { name: "发送给小愣" }),
    ).toBeInTheDocument();
  });
  it("scopes inspector jobs and files to the selected session", async () => {
    const get = vi
      .spyOn(apiClient, "get")
      .mockImplementation(async (path) =>
        path === "/sandbox/agent-tasks"
          ? { tasks: [{ id: "job", title: "整理学习资料", status: "RUNNING" }] }
          : [],
      );
    wrapper(
      <ChannelAssistantResources
        workspaceId="ws"
        sessionId="native"
        onApps={vi.fn()}
        onLedger={vi.fn()}
      />,
    );
    expect(await screen.findByText("整理学习资料")).toBeInTheDocument();
    expect(get).toHaveBeenCalledWith("/sandbox/agent-tasks", {
      query: { chat_session_id: "native", limit: 20 },
    });
    await userEvent.click(
      screen.getByRole("tab", { name: "资料", exact: true }),
    );
    await waitFor(() =>
      expect(get).toHaveBeenCalledWith("/sessions/native/files"),
    );
  });
  it("opens an independent assistant without an IM binding and streams to its own session", async () => {
    vi.spyOn(apiClient, "get").mockImplementation(async (path) =>
      path.includes("/messages") ? { items: [] } : [],
    );
    const post = vi
      .spyOn(apiClient, "post")
      .mockResolvedValue({ session_id: "native" });
    const stream = vi
      .spyOn(apiClient, "postSse")
      .mockImplementation(async function* () {
        yield {
          event: "message.completed",
          data: { type: "message.completed" },
          rawData: "",
        };
      });
    wrapper(<ChannelWorkbench {...props} view="companion" />);
    const input = screen.getByRole("textbox", { name: "给小愣的消息" });
    await waitFor(() => expect(input).toBeEnabled());
    await userEvent.type(input, "开始学习");
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "发送给小愣" })).toBeEnabled(),
    );
    await userEvent.click(screen.getByRole("button", { name: "发送给小愣" }));
    await waitFor(() => expect(stream).toHaveBeenCalled());
    expect(post).toHaveBeenCalledWith("/im/hub/workbench/assistant", {});
    expect(stream.mock.calls[0][0]).toBe("/sessions/native/messages/stream");
    expect(stream.mock.calls[0][1]).toMatchObject({
      content: "开始学习",
      agent_mode: true,
    });
  });

  it("does not create an assistant session when only opening connectors", async () => {
    vi.spyOn(apiClient, "get").mockResolvedValue([]);
    const post = vi.spyOn(apiClient, "post").mockResolvedValue({});
    wrapper(<ChannelWorkbench {...props} view="connectors" />);
    expect(await screen.findByText("连接你的第一个工具")).toBeInTheDocument();
    expect(post).not.toHaveBeenCalled();
  });

  it("keeps streaming answer cards visible while excluding process output", () => {
    const message = {
      direction: "outbound",
      sender_role: "assistant",
      rich_parts: [
        {
          id: "live",
          type: "text",
          status: "streaming",
          content: '<card title="计划">',
        },
        {
          id: "reasoning",
          type: "reasoning_content",
          status: "streaming",
          content: "private",
        },
      ],
    } as ChannelMessageItem;
    expect(channelAnswerParts(message)).toEqual([]);
    expect(channelAnswerParts(message, true).map((p) => p.id)).toEqual([
      "live",
    ]);
  });

  it("restores card drafts and saves a successful action with the server revision", async () => {
    vi.spyOn(apiClient, "get").mockResolvedValue({
      version: 3,
      records: { 0: { status: "open", values: { note: "已保存的草稿" } } },
    });
    const put = vi
      .spyOn(apiClient, "put")
      .mockImplementation(async (_path, payload) => ({
        version: 4,
        ...(payload as object),
      }));
    const action = vi.fn().mockResolvedValue(undefined);
    wrapper(
      <PersistentChannelIntelligentUI
        workspaceId="ws"
        messageId="m"
        slot="p"
        text={
          '<card title="练习"><input name="note" label="备注"/><button primary submit action="continue">继续学习</button></card>'
        }
        onAction={action}
      />,
    );
    expect(await screen.findByDisplayValue("已保存的草稿")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "继续学习" }));
    await waitFor(() => expect(action).toHaveBeenCalledOnce());
    expect(action.mock.calls[0][2]).toContain("已保存的草稿");
    expect(action.mock.calls[0][2]).not.toContain("form_value");
    await waitFor(() =>
      expect(put).toHaveBeenCalledWith(
        "/im/hub/workbench/cards/m/p",
        expect.objectContaining({
          expected_version: 3,
          records: expect.objectContaining({
            0: expect.objectContaining({ status: "done" }),
          }),
        }),
      ),
    );
  });

  it("keeps a failed action editable and does not store a successful receipt", async () => {
    vi.spyOn(apiClient, "get").mockResolvedValue({ version: 0, records: {} });
    const put = vi.spyOn(apiClient, "put").mockResolvedValue({});
    wrapper(
      <PersistentChannelIntelligentUI
        workspaceId="ws"
        messageId="m"
        slot="p"
        text={'<card title="测试"><button primary submit>确认</button></card>'}
        onAction={async () => {
          throw new Error("服务未接收");
        }}
      />,
    );
    await userEvent.click(
      await screen.findByRole("button", { name: "确认", exact: true }),
    );
    expect(await screen.findByText("服务未接收")).toBeInTheDocument();
    expect(put).not.toHaveBeenCalled();
  });
});
