import { useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import {
  Check,
  Download,
  FileText,
  ListTodo,
  LoaderCircle,
  Network,
  Wallet,
} from "lucide-react";
import { listAgentTasks } from "@/api/agent-tasks";
import { channelTasks } from "@/api/channel-tasks";
import { downloadFile, listSessionFiles } from "@/api/files";
import { listMcpServers } from "@/api/extensions";
import { downloadBlobInBrowser } from "@/lib/browser-download";
import { workspaceQueryKey } from "@/lib/query-keys";
import { ChannelTasksDialog } from "./channel-tasks-dialog";
import type { ChannelConversationSummary } from "@/api/channels";

export function ChannelAssistantResources({
  workspaceId,
  sessionId,
  conversation,
  onApps,
  onLedger,
}: {
  workspaceId: string;
  sessionId?: string;
  conversation?: ChannelConversationSummary | null;
  onApps: () => void;
  onLedger: () => void;
}) {
  const [tab, setTab] = useState<"tasks" | "files" | "apps">("tasks");
  const tasks = useQuery({
    queryKey: workspaceQueryKey(
      workspaceId,
      "channel-workbench",
      "inspector-tasks",
      conversation?.id ?? sessionId ?? "",
    ),
    enabled: tab === "tasks" && !!(conversation?.id || sessionId),
    queryFn: async () => {
      if (conversation)
        return (await channelTasks.list(conversation.id)).tasks.map((task) => ({
          id: task.id,
          title: task.goal,
          status: task.status,
        }));
      return (
        await listAgentTasks({ chatSessionId: sessionId, limit: 20 })
      ).tasks.map((task) => ({
        id: task.id,
        title: task.title,
        status: task.status,
      }));
    },
    refetchInterval: tab === "tasks" ? 10000 : false,
  });
  const files = useQuery({
    queryKey: workspaceQueryKey(
      workspaceId,
      "channel-workbench",
      "inspector-files",
      sessionId ?? "",
    ),
    enabled: tab === "files" && !!sessionId,
    queryFn: () => listSessionFiles(sessionId!),
  });
  const apps = useQuery({
    queryKey: workspaceQueryKey(workspaceId, "channel-workbench", "connectors"),
    enabled: tab === "apps",
    queryFn: listMcpServers,
  });
  const download = useMutation({
    mutationFn: async ({ id, name }: { id: string; name: string }) =>
      downloadBlobInBrowser(await downloadFile(id), name),
  });
  const selected = tab === "tasks" ? tasks : tab === "files" ? files : apps;
  const hasSource =
    tab === "tasks"
      ? !!(conversation || sessionId)
      : tab === "files"
        ? !!sessionId
        : true;
  return (
    <section className="channel-inspector-resources" aria-label="助手资源">
      <div
        className="channel-inspector-tabs"
        role="tablist"
        aria-label="任务、资料与应用"
      >
        {(["tasks", "files", "apps"] as const).map((value, index) => (
          <button
            key={value}
            type="button"
            role="tab"
            id={"channel-resource-tab-" + value}
            aria-selected={tab === value}
            aria-controls="channel-resource-panel"
            onClick={() => setTab(value)}
          >
            {["任务", "资料", "应用"][index]}
          </button>
        ))}
      </div>
      <div
        className="channel-inspector-panel"
        role="tabpanel"
        id="channel-resource-panel"
        aria-labelledby={"channel-resource-tab-" + tab}
      >
        {hasSource && selected.isPending ? (
          <p>
            <LoaderCircle className="size-4 animate-spin" />
            正在加载…
          </p>
        ) : selected.isError ? (
          <p role="alert">
            加载失败{" "}
            <button type="button" onClick={() => void selected.refetch()}>
              重试
            </button>
          </p>
        ) : tab === "tasks" ? (
          <>
            {!tasks.data?.length && (
              <p>
                <ListTodo className="size-5" />
                还没有后台任务<small>在对话中交给助手一件事。</small>
              </p>
            )}
            {tasks.data?.map((task) => (
              <div className="channel-inspector-item" key={task.id}>
                <Check className="size-3.5" />
                <span>
                  {task.title}
                  <small>{task.status}</small>
                </span>
              </div>
            ))}
            {conversation && (
              <ChannelTasksDialog
                workspaceId={workspaceId}
                conversationId={conversation.id}
                title={conversation.title}
              />
            )}
          </>
        ) : tab === "files" ? (
          <>
            {!files.data?.length && (
              <p>
                <FileText className="size-5" />
                这里收好你的资料<small>对话中的附件和产物会出现在这里。</small>
              </p>
            )}
            {files.data?.map((file, index) => (
              <button
                key={file.file_id || file.path || index}
                type="button"
                disabled={!file.file_id || download.isPending}
                className="channel-inspector-item"
                onClick={() =>
                  file.file_id &&
                  download.mutate({ id: file.file_id, name: file.filename })
                }
              >
                <FileText className="size-3.5" />
                <span>
                  {file.filename}
                  <small>
                    {file.origin === "user_attachment"
                      ? "上传的资料"
                      : "会话文件"}
                  </small>
                </span>
                <Download className="size-3" />
              </button>
            ))}
            {download.isError && <p role="alert">下载失败，请重试。</p>}
          </>
        ) : (
          <>
            <button
              className="channel-inspector-item"
              type="button"
              onClick={onLedger}
            >
              <Wallet className="size-4" />
              <span>
                个人账本<small>内置 · 记账与导出</small>
              </span>
            </button>
            {apps.data?.map((app) => (
              <button
                type="button"
                key={app.id}
                className="channel-inspector-item"
                onClick={onApps}
              >
                <Network className="size-4" />
                <span>
                  {app.display_name}
                  <small>{app.discovered_tools.length} 个工具</small>
                </span>
              </button>
            ))}
          </>
        )}
        {sessionId && tab === "tasks" && tasks.data?.length ? (
          <Link
            className="channel-inspector-source"
            to={"/w/" + workspaceId + "/chat/" + sessionId}
          >
            打开来源会话与任务
          </Link>
        ) : null}
      </div>
    </section>
  );
}
