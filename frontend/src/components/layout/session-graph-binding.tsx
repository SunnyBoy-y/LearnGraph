import { tx as translateUi, useI18n as useUiLocale } from '@/lib/i18n'
import { GitBranch, LoaderCircle, Network, X } from "lucide-react";
import {
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
} from "@/components/ui/dropdown-menu";
import { useSessionGraphBinding } from "@/lib/session-graph-binding";

export function SessionGraphBindingMenu({ workspaceId, sessionId }: { workspaceId: string; sessionId?: string }) {
  useUiLocale();
  const { session, graphs, graph, binding, boundNodeId, boundNode, bindingPending, bindGraph, clearGraph, bindNode } = useSessionGraphBinding(workspaceId, sessionId);
  return (
    <section aria-label={translateUi("当前会话图谱绑定", "Conversation graph link")} className="session-graph-binding">
      <div className="session-graph-binding__summary">
        <span>{translateUi("当前会话", "Current conversation")}</span>
        <strong>{binding?.graphTitle ?? translateUi("未绑定图谱", "No graph linked")}</strong>
        <small>{binding ? boundNodeId ? `绑定节点：${boundNode?.label ?? translateUi("读取中…", "Loading…")}` : translateUi("未绑定具体节点", "No node linked") : translateUi("选择图谱后可绑定节点", "Select a graph to link a node")}</small>
      </div>
      {bindingPending ? <DropdownMenuItem disabled><LoaderCircle className="size-3.5 animate-spin" />{translateUi("正在更新绑定…", "Updating link…")}</DropdownMenuItem> : null}
      {binding ? (
        <DropdownMenuItem disabled={bindingPending} onSelect={(event) => { event.preventDefault(); void clearGraph(); }}>
          <X className="size-3.5" />{translateUi("解绑图谱", "Unlink graph")}
        </DropdownMenuItem>
      ) : (
        <DropdownMenuSub>
          <DropdownMenuSubTrigger disabled={!session || bindingPending}><Network className="size-3.5" />{translateUi("绑定图谱", "Link graph")}</DropdownMenuSubTrigger>
          <DropdownMenuSubContent className="max-h-80 w-60 overflow-y-auto">
            <DropdownMenuLabel>{translateUi("绑定到当前会话", "Link to current conversation")}</DropdownMenuLabel>
            {graphs.isPending ? <DropdownMenuItem disabled>{translateUi("正在读取图谱…", "Loading graph…")}</DropdownMenuItem> : graphs.isError ? <DropdownMenuItem onSelect={(event) => { event.preventDefault(); void graphs.refetch(); }}>{translateUi("重新读取图谱", "Reload graph")}</DropdownMenuItem> : !graphs.data?.length ? <DropdownMenuItem disabled>{translateUi("暂无可绑定图谱", "No graphs available to link")}</DropdownMenuItem> : graphs.data.map((item) => (
              <DropdownMenuItem key={item.id} disabled={bindingPending || item.status !== "published" || Boolean(session?.goal_id && session.goal_id !== item.goal_id)} onSelect={(event) => { event.preventDefault(); void bindGraph(item); }}>
                <Network className="size-3.5" /><span className="min-w-0 truncate">{item.title}</span>
              </DropdownMenuItem>
            ))}
          </DropdownMenuSubContent>
        </DropdownMenuSub>
      )}
      {binding ? <>
        <DropdownMenuSeparator />
        {boundNodeId ? (
          <DropdownMenuItem disabled={bindingPending} onSelect={(event) => { event.preventDefault(); void bindNode(null); }}><X className="size-3.5" />{translateUi("解绑节点", "Unlink node")}</DropdownMenuItem>
        ) : (
          <DropdownMenuSub>
            <DropdownMenuSubTrigger disabled={bindingPending}><GitBranch className="size-3.5" />{translateUi("绑定节点", "Link node")}</DropdownMenuSubTrigger>
            <DropdownMenuSubContent className="max-h-80 w-60 overflow-y-auto">
              {graph.isPending ? <DropdownMenuItem disabled>{translateUi("正在读取节点…", "Loading nodes…")}</DropdownMenuItem> : graph.isError ? <DropdownMenuItem onSelect={(event) => { event.preventDefault(); void graph.refetch(); }}>{translateUi("重新读取节点", "Reload nodes")}</DropdownMenuItem> : !graph.data?.nodes.length ? <DropdownMenuItem disabled>{translateUi("暂无可绑定节点", "No nodes available to link")}</DropdownMenuItem> : graph.data.nodes.map((node) => (
                <DropdownMenuItem key={node.id} disabled={bindingPending} onSelect={(event) => { event.preventDefault(); void bindNode(node.id); }}><span className="min-w-0 truncate">{node.label}</span></DropdownMenuItem>
              ))}
            </DropdownMenuSubContent>
          </DropdownMenuSub>
        )}
        <small className="text-muted-foreground">{translateUi("切换图谱或节点前，请先解绑对应绑定。", "Unlink the current graph or node before switching.")}</small>
      </> : null}
    </section>
  );
}
