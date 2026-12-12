import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { getMemoryPolicy, updateMemoryPolicy } from "@/api";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Switch } from "@/components/ui/switch";
import { useAuth } from "@/features/auth/auth-context-value";
import { useI18n } from "@/lib/i18n";
import { workspaceQueryKey } from "@/lib/query-keys";
import type { MemoryPolicyUpdateRequest } from "@/types/memory";

export function SessionMemoryDialog({ sessionId, title, onClose }: {
  sessionId: string;
  title: string;
  onClose: () => void;
}) {
  const { tx } = useI18n();
  const { workspaceId, effectivePermissions } = useAuth();
  const client = useQueryClient();
  const key = workspaceQueryKey(workspaceId, "memory-policy", sessionId);
  const { data, error } = useQuery({ queryKey: key, queryFn: () => getMemoryPolicy(sessionId) });
  const save = useMutation({
    mutationFn: (patch: MemoryPolicyUpdateRequest) =>
      updateMemoryPolicy({ ...patch, session_id: sessionId }, { headers: { "X-Workspace-ID": workspaceId } }),
    onSuccess: async policy => {
      if (policy.session_id === sessionId) client.setQueryData(key, policy);
      await Promise.all([
        client.invalidateQueries({ queryKey: key }),
        client.invalidateQueries({ queryKey: workspaceQueryKey(workspaceId, "sessions") }),
      ]);
    },
  });
  const canEdit = effectivePermissions.includes("workspace.write") || effectivePermissions.includes("workspace.manage");
  const locked = !canEdit || !data?.workspace_enabled || save.isPending || Boolean(error);
  const rows = [
    ["session_enabled", tx("使用共同记忆", "Use shared memory"), locked],
    ["session_recall_enabled", tx("读取已有记忆", "Read saved memories"), locked || !data?.session_enabled || data.workspace_recall_enabled === false],
    ["session_learning_enabled", tx("贡献新记忆", "Contribute memories"), locked || !data?.session_enabled || data.workspace_learning_enabled === false],
  ] as const;
  return (
    <Dialog open onOpenChange={open => { if (!open) onClose(); }}>
      <DialogContent className="gap-3 sm:max-w-sm">
        <DialogHeader>
          <DialogTitle>{tx("会话记忆", "Conversation memory")}</DialogTitle>
          <DialogDescription className="truncate" title={title}>{title}</DialogDescription>
        </DialogHeader>
        {data && <div>
          {rows.map(([field, label, disabled]) => (
            <label key={field} className="flex min-h-11 items-center justify-between gap-3 text-sm">
              {label}
              <Switch aria-label={label} checked={Boolean(data[field])} disabled={disabled}
                onCheckedChange={checked => save.mutate({ [field]: checked })} />
            </label>
          ))}
        </div>}
        {data && !data.workspace_enabled && <p className="text-xs text-muted-foreground">{tx("工作区共同记忆已关闭", "Shared memory is off for this workspace")}</p>}
        {!data && !error && <p role="status">{tx("正在加载…", "Loading…")}</p>}
        {(error || save.error) && <p role="alert" className="text-sm text-destructive">{(error ?? save.error)?.message}</p>}
      </DialogContent>
    </Dialog>
  );
}
