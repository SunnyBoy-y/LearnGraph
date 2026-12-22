import { useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { workspaceQueryKey } from "@/lib/query-keys";
import { Loading, QueryError } from "./channel-workbench-ui";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Network, RefreshCw, Send, Wallet, ChevronRight } from "lucide-react";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import {
  listMcpServers,
  refreshMcpServer,
  authorizeMcpServer,
  invokeMcpTool,
} from "@/api/extensions";
import {
  isNativeDesktop,
  useDesktopDeployment,
} from "@/lib/deployment-profile";
import { McpStdioControls } from "@/features/settings/mcp-advanced-controls";
import {
  McpConnectionDialog,
  McpOAuthButton,
} from "@/features/settings/mcp-connection-dialog";
import { cn } from "@/lib/utils";
import type { MCPServer } from "@/types/extensions";

function Connector({
  server,
  onChanged,
}: {
  server: MCPServer;
  onChanged: () => void;
}) {
  const [tool, setTool] = useState("");
  const [args, setArgs] = useState("{}");
  const [result, setResult] = useState("");
  const deployment = useDesktopDeployment();
  const native = isNativeDesktop(deployment.data);
  const refresh = useMutation({
    mutationFn: () => refreshMcpServer(server.id, native),
    onSuccess: onChanged,
  });
  const authorize = useMutation({
    mutationFn: (decision: "allow_once" | "always") =>
      authorizeMcpServer(server.id, decision, server.required_permissions),
    onSuccess: onChanged,
  });
  const invoke = useMutation({
    mutationFn: async () => {
      const value = JSON.parse(args);
      if (!value || Array.isArray(value) || typeof value !== "object")
        throw new Error("参数应为 JSON 对象");
      return invokeMcpTool(server.id, tool, value, native);
    },
    onSuccess: (value) => setResult(JSON.stringify(value, null, 2)),
  });
  const error = refresh.error || authorize.error || invoke.error;
  return (
    <article className="channel-connector">
      <div className="channel-connector-heading">
        <span className="channel-tool-icon">
          <Network className="size-5" />
        </span>
        <div>
          <h3>{server.display_name}</h3>
          <small>
            {server.discovered_tools?.length ?? 0} 个工具 · {server.transport}
          </small>
        </div>
        <span
          className={cn(
            "channel-status",
            server.enabled && server.status === "enabled" && "is-ready",
          )}
        >
          {server.status === "enabled" && server.enabled
            ? "已连接"
            : server.status === "authorization_required"
              ? "待授权"
              : server.status === "ready_once"
                ? "允许本次"
                : server.status === "registered"
                  ? "待检测"
                  : server.status === "unavailable"
                    ? "不可用"
                    : server.status}
        </span>
      </div>
      <p>
        {server.endpoint_url || "本地连接器"}
        {server.last_error && (
          <span className="text-destructive"> · {server.last_error}</span>
        )}
      </p>
      <div className="channel-connector-actions">
        <Button
          variant="outline"
          size="xs"
          disabled={refresh.isPending}
          onClick={() => refresh.mutate()}
        >
          <RefreshCw
            className={cn("size-3", refresh.isPending && "animate-spin")}
          />
          检测工具
        </Button>
        <McpOAuthButton server={server} onChanged={onChanged} />
        <McpStdioControls server={server} onChanged={onChanged} />
        <McpConnectionDialog server={server} onChanged={onChanged} />
      </div>
      <details>
        <summary>
          工具与调用权限 <ChevronRight className="size-3" />
        </summary>
        <p className="text-xs">
          {server.required_permissions?.join(" · ") || "未声明额外权限"}
        </p>
        {!["enabled", "ready_once"].includes(server.status) && (
          <div className="channel-connector-actions">
            <Button
              size="xs"
              variant="outline"
              disabled={authorize.isPending}
              onClick={() => authorize.mutate("allow_once")}
            >
              允许本次
            </Button>
            <Button
              size="xs"
              disabled={authorize.isPending}
              onClick={() => authorize.mutate("always")}
            >
              允许持续使用
            </Button>
          </div>
        )}
        <ul>
          {(server.discovered_tools ?? []).map((name) => (
            <li key={name}>
              <button
                type="button"
                onClick={() => {
                  setTool(name);
                  setResult("");
                }}
              >
                <span>{name}</span>
                <ChevronRight className="size-3" />
              </button>
            </li>
          ))}
        </ul>
      </details>
      {error && (
        <p role="alert" className="text-destructive">
          {error.message}
        </p>
      )}
      <Dialog open={!!tool} onOpenChange={(open) => !open && setTool("")}>
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle>{tool}</DialogTitle>
            <DialogDescription>
              {server.display_name} · 执行前请检查参数；操作结果由连接器返回。
            </DialogDescription>
          </DialogHeader>
          <label>
            参数（JSON）
            <Textarea
              aria-label="连接器调用参数"
              className="min-h-32 font-mono"
              value={args}
              onChange={(e) => setArgs(e.target.value)}
            />
          </label>
          {invoke.isError && (
            <p role="alert" className="text-destructive">
              {invoke.error.message}
            </p>
          )}
          <Button disabled={invoke.isPending} onClick={() => invoke.mutate()}>
            {invoke.isPending ? "执行中…" : "执行工具"}
          </Button>
          {result && (
            <pre className="max-h-64 overflow-auto whitespace-pre-wrap text-xs">
              {result}
            </pre>
          )}
        </DialogContent>
      </Dialog>
    </article>
  );
}

export function Connectors({
  workspaceId,
  onSettings,
  onLedger,
}: {
  workspaceId: string;
  onSettings: () => void;
  onLedger: () => void;
}) {
  const query = useQuery({
    queryKey: workspaceQueryKey(workspaceId, "channel-workbench", "connectors"),
    queryFn: listMcpServers,
  });
  const [search, setSearch] = useState("");
  return (
    <div className="channel-workbench-content" data-testid="channel-connectors">
      <div className="channel-page-heading">
        <div>
          <span className="channel-eyebrow">A LITTLE MORE CONNECTED</span>
          <h2>让助手，多一点本领。</h2>
          <p>连接常用应用，让对话里的想法真正落地。</p>
        </div>
        <McpConnectionDialog onChanged={() => void query.refetch()} />
      </div>
      <Input
        aria-label="搜索连接器"
        value={search}
        onChange={(e) => setSearch(e.target.value)}
        placeholder="搜索已连接的应用和工具"
      />
      <div className="channel-connector-grid">
        {!search && (
          <>
            <button
              className="channel-builtin-connector"
              onClick={onLedger}
              type="button"
            >
              <span className="channel-tool-icon">
                <Wallet className="size-5" />
              </span>
              <div>
                <strong>个人账本</strong>
                <small>记账、收支统计、导出 CSV</small>
              </div>
              <span className="channel-status is-ready">内置</span>
            </button>
            <button
              className="channel-builtin-connector"
              onClick={onSettings}
              type="button"
            >
              <span className="channel-tool-icon">
                <Send className="size-5" />
              </span>
              <div>
                <strong>微信与飞书</strong>
                <small>消息同步、任务投递、文件传输</small>
              </div>
              <ChevronRight className="size-4" />
            </button>
          </>
        )}
        {query.data
          ?.filter((s) =>
            (s.display_name + " " + (s.discovered_tools ?? []).join(" "))
              .toLowerCase()
              .includes(search.toLowerCase()),
          )
          .map((server) => (
            <Connector
              server={server}
              key={server.id}
              onChanged={() => void query.refetch()}
            />
          ))}
      </div>
      {query.isPending ? (
        <Loading />
      ) : query.isError ? (
        <QueryError retry={() => void query.refetch()} />
      ) : (
        !query.data?.length && (
          <div className="channel-empty">
            <Network className="size-7" />
            <p>连接你的第一个工具</p>
            <small>
              支持 MCP 市场、HTTP 与本地服务。添加后发现工具，再按需授权。
            </small>
          </div>
        )
      )}
    </div>
  );
}
