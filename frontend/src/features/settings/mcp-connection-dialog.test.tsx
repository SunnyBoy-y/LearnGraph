import { cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { apiClient } from "@/api/client";
import * as deployment from "@/lib/deployment-profile";
import { renderWithProviders } from "@/test/render";
import type { MCPServer } from "@/types/extensions";
import { McpConnectionDialog } from "./mcp-connection-dialog";
import { InvokeMcpDialog } from "./extension-pages";

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

function edit(overrides: Partial<MCPServer> = {}) {
  const server = {
    id: "local", display_name: "Notes", endpoint_url: "https://notes.example/mcp",
    transport: "streamable_http", header_names: ["Authorization", "X-Team"],
    auth_mode: "none", auth_configured: true, agent_auto_invoke: false,
    ...overrides,
  } as MCPServer;
  const put = vi.spyOn(apiClient, "put").mockResolvedValue(server);
  renderWithProviders(<McpConnectionDialog server={server} onChanged={vi.fn()} />);
  fireEvent.click(screen.getByRole("button", { name: "编辑" }));
  return async () => {
    fireEvent.click(screen.getByRole("button", { name: "保存并扫描工具" }));
    await waitFor(() => expect(put).toHaveBeenCalledOnce());
    return put.mock.calls[0][1];
  };
}

describe("MCP connection editing", () => {
  it.each([
    ['macos', '/Users/me/MCP/server.py', true],
    ['windows', 'C:\\MCP\\server.py', true],
    [null, '/opt/server/main.py', false],
  ] as const)('checks the stdio runtime and shows its paths for %s', async (runtime, example, available) => {
    vi.spyOn(deployment, 'useDesktopDeployment').mockReturnValue({
      data: { native_runtime: runtime }, isPending: false, isError: false,
    } as ReturnType<typeof deployment.useDesktopDeployment>);
    vi.spyOn(apiClient, 'get').mockResolvedValue([{transport: 'stdio', available}]);
    renderWithProviders(<McpConnectionDialog onChanged={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', {name: '添加 MCP'}));
    fireEvent.change(screen.getByLabelText('传输方式'), {target: {value: 'stdio'}});
    expect(screen.getByLabelText('启动命令')).toHaveAttribute('placeholder', `python "${example}"`);
    const save = screen.getByRole('button', {name: '保存并运行扫描'});
    if (available) {
      expect(save).toBeEnabled();
    } else {
      expect(await screen.findByText(/当前服务的 stdio 不可用/)).toBeInTheDocument();
      expect(save).toBeDisabled();
    }
  });

  it("shows the response or error for the current manual test only", async () => {
    const invoke = vi.fn().mockResolvedValueOnce({ result_json: { structuredContent: { amount: 42 } } })
      .mockRejectedValueOnce(new Error("MCP 401"));
    renderWithProviders(<InvokeMcpDialog serverName="Orders" tools={["lookup_order", "list"]} busy={false} onInvoke={invoke} />);
    fireEvent.click(screen.getByText("手动测试"));
    const input = screen.getByLabelText("JSON 参数");
    fireEvent.change(input, { target: { value: '{"order":21}' } });
    fireEvent.click(screen.getByText("确认调用"));
    expect(await screen.findByText(/"amount": 42/)).toBeInTheDocument();
    expect(invoke).toHaveBeenCalledWith("lookup_order", { order: 21 });
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "list" } });
    expect(input).toHaveValue("{}");
    expect(screen.queryByText(/"amount": 42/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByText("确认调用"));
    expect(await screen.findByRole("alert")).toHaveTextContent("MCP 401");
  });

  it("persists the reviewed tool list and clears it when the endpoint changes", async () => {
    const save = edit({ max_concurrency: 3, parallel_policy: { mode: "readonly", allow: [], deny: [] } });
    fireEvent.click(screen.getByText("并行执行"));
    expect(screen.getByLabelText("调度策略")).toHaveValue("readonly");
    fireEvent.change(screen.getByLabelText(/^URL/), { target: { value: "https://new.example/mcp" } });
    expect(screen.getByLabelText("调度策略")).toHaveValue("auto");
    expect(screen.getByLabelText("服务并发上限")).toHaveValue(1);
    fireEvent.change(screen.getByLabelText("调度策略"), { target: { value: "custom" } });
    fireEvent.change(screen.getByLabelText("允许并行的只读工具"), { target: { value: "list, read，list" } });
    fireEvent.change(screen.getByLabelText("服务并发上限"), { target: { value: "16" } });
    expect(await save()).toMatchObject({
      parallel_policy: { mode: "custom", allow: ["list", "read"], deny: [] }, max_concurrency: 16,
    });
  });

  it("merges only the entered headers and exposes the Agent opt-in", async () => {
    const save = edit();
    const headers = screen.getByLabelText(/^Headers/);
    expect(headers).toHaveValue("");
    expect(screen.getByText(/已保存 Authorization、X-Team。/)).toBeInTheDocument();
    fireEvent.change(headers, { target: { value: "X-Team=next==" } });
    fireEvent.click(screen.getByRole("switch"));
    expect(await save()).toMatchObject({
      headers: { "X-Team": "next==" }, merge_headers: true, agent_auto_invoke: true,
    });
  });

  it("clears both stored headers and a legacy bearer on explicit reset", async () => {
    const save = edit({ header_names: [], auth_masked: "****test" });
    fireEvent.click(screen.getByText("清除全部"));
    expect(await save()).toMatchObject({ headers: {}, clear_bearer_token: true, agent_auto_invoke: false });
  });

  it("does not merge saved secrets on endpoint changes", async () => {
    const save = edit();
    fireEvent.change(screen.getByLabelText(/^URL/), { target: { value: "https://other.example/mcp" } });
    fireEvent.change(screen.getByLabelText(/^Headers/), { target: { value: "X-Team=other" } });
    expect(await save()).not.toHaveProperty("merge_headers");
  });
});
