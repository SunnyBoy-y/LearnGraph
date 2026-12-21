import { tx as translateUi, useI18n as useUiLocale } from '@/lib/i18n'
import { useSettingsDirty } from '@/lib/settings-dirty';
import { useId, useState, type FormEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, Pencil, Plus, X } from "lucide-react";
import { toast } from '@/lib/notifications';

import {
  getAccessAllowlist,
  getSandboxEgress,
  updateAccessAllowlist,
  updateSandboxEgress,
} from "@/api/settings";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";

const accessAllowlistQueryKey = ["access-allowlist"] as const;
const sandboxEgressQueryKey = ["sandbox-egress"] as const;

/**
 * 统一白名单（access.allowlist）：搜索、网页抓取与沙箱
 * 出站共用一层。白名单内域名一律不拦截；「全放行」开关则不拦截全部公网域名。
 */
export function UnifiedAllowlistEditor() {
  useUiLocale();
  const queryClient = useQueryClient();
  const policy = useQuery({
    queryKey: accessAllowlistQueryKey,
    queryFn: getAccessAllowlist,
  });
  const update = useMutation({
    mutationFn: updateAccessAllowlist,
    onSuccess: (next) => {
      queryClient.setQueryData(accessAllowlistQueryKey, next);
      toast.success("白名单已更新");
    },
    onError: (error) =>
      toast.error(error instanceof Error ? error : "白名单更新失败"),
  });
  if (policy.isPending) {
    return <p className="text-sm text-muted-foreground">正在读取白名单…</p>;
  }
  if (policy.isError) {
    return (
      <div className="flex items-center justify-between gap-3 text-sm text-destructive">
        <span>{policy.error.message || "白名单读取失败"}</span>
        <Button onClick={() => void policy.refetch()} size="sm" variant="outline">
          {translateUi("重试", "Retry")}
        </Button>
      </div>
    );
  }
  const data = policy.data;
  const toggleAllowAll = (checked: boolean) =>
    update.mutate({ ...data, allow_all: checked });
  return (
    <div className="space-y-4">
      <div className="flex items-start justify-between gap-4 rounded-lg border p-3">
        <div className="min-w-0 space-y-1">
          <p className="text-sm font-medium">不拦截全放行</p>
          <p className="text-xs text-muted-foreground">
            开启后，所有公网域名在搜索、网页抓取与沙箱出站时均不拦截、无需审批
            （内网、环回与云元数据地址仍被拒绝）。
          </p>
        </div>
        <Switch
          checked={data.allow_all}
          disabled={update.isPending}
          onCheckedChange={toggleAllowAll}
        />
      </div>
      {data.allow_all ? (
        <p className="rounded-lg border border-dashed px-3 py-5 text-center text-sm text-muted-foreground">
          已开启全放行：白名单列表暂不生效，可随时关闭后继续使用。
        </p>
      ) : (
        <DomainListEditor
          disabled={update.isPending}
          domains={data.allowed_domains}
          onChange={(domains) => update.mutate({ ...data, allowed_domains: domains })}
          placeholder="例如：example.com"
          emptyLabel="尚未设置白名单域名。"
        />
      )}
    </div>
  );
}

/** 沙箱联网开关：工作区级，仅公网，默认开启。 */
export function SandboxEgressSwitch() {
  useUiLocale();
  const queryClient = useQueryClient();
  const policy = useQuery({
    queryKey: sandboxEgressQueryKey,
    queryFn: getSandboxEgress,
  });
  const update = useMutation({
    mutationFn: updateSandboxEgress,
    onSuccess: (next) => {
      queryClient.setQueryData(sandboxEgressQueryKey, next);
      toast.success("沙箱联网设置已更新");
    },
    onError: (error) =>
      toast.error(error instanceof Error ? error : "沙箱联网设置更新失败"),
  });
  if (policy.isPending) {
    return <p className="text-sm text-muted-foreground">正在读取沙箱联网设置…</p>;
  }
  if (policy.isError) {
    return (
      <div className="flex items-center justify-between gap-3 text-sm text-destructive">
        <span>{policy.error.message || "沙箱联网设置读取失败"}</span>
        <Button onClick={() => void policy.refetch()} size="sm" variant="outline">
          {translateUi("重试", "Retry")}
        </Button>
      </div>
    );
  }
  const allow = policy.data?.allow_public_network ?? true;
  const toggle = (checked: boolean) =>
    update.mutate({ allow_public_network: checked });
  return (
    <div className="flex items-start justify-between gap-4 rounded-lg border p-3">
      <div className="min-w-0 space-y-1">
        <p className="text-sm font-medium">允许沙箱访问公网</p>
        <p className="text-xs text-muted-foreground">
          开启（默认）：沙箱可经出站代理访问所有公网域名；内网、本机与云元数据地址仍被拒绝。关闭后，沙箱完全断网，仅能按白名单审批出网。
        </p>
      </div>
      <Switch
        checked={allow}
        disabled={update.isPending}
        onCheckedChange={toggle}
      />
    </div>
  );
}

/** 纯域名列表编辑器（添加 / 编辑 / 删除），供统一白名单复用。 */
function DomainListEditor({
  domains,
  onChange,
  disabled,
  placeholder,
  emptyLabel,
}: {
  domains: string[];
  onChange: (domains: string[]) => void;
  disabled: boolean;
  placeholder: string;
  emptyLabel: string;
}) {
  useUiLocale();
  const [draft, setDraft] = useState("");
  const [editing, setEditing] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState("");
  const dirtyId = useId();
  useSettingsDirty(`domain-${dirtyId}`, Boolean(draft.trim()) || Boolean(editing && editDraft !== editing));
  const add = (event: FormEvent) => {
    event.preventDefault();
    const value = draft.trim();
    if (!value) return;
    onChange([...domains, value]);
    setDraft("");
  };
  const saveEdit = () => {
    if (!editing || !editDraft.trim()) return;
    onChange(domains.map((domain) => (domain === editing ? editDraft.trim() : domain)));
    setEditing(null);
    setEditDraft("");
  };
  return (
    <div className="space-y-4">
      <form className="flex flex-col gap-2 sm:flex-row" onSubmit={add}>
        <Input
          aria-label="添加白名单域名"
          disabled={disabled}
          onChange={(event) => setDraft(event.currentTarget.value)}
          placeholder={placeholder}
          value={draft}
        />
        <Button disabled={disabled || !draft.trim()} type="submit" variant="outline">
          <Plus className="size-4" />
          {translateUi("添加", "Add")}
        </Button>
      </form>
      {domains.length ? (
        <div className="divide-y rounded-lg border">
          {domains.map((domain) => {
            const isEditing = editing === domain;
            return (
              <div className="flex min-h-12 items-center gap-2 px-3 py-2" key={domain}>
                {isEditing ? (
                  <Input
                    aria-label={`编辑 ${domain}`}
                    autoFocus
                    className="h-8"
                    disabled={disabled}
                    onChange={(event) => setEditDraft(event.currentTarget.value)}
                    onKeyDown={(event) => {
                      if (event.key === "Enter") {
                        event.preventDefault();
                        saveEdit();
                      }
                    }}
                    value={editDraft}
                  />
                ) : (
                  <span className="min-w-0 flex-1 truncate font-mono text-sm">{domain}</span>
                )}
                {isEditing ? (
                  <>
                    <Button aria-label={`保存 ${domain}`} disabled={disabled || !editDraft.trim()} onClick={saveEdit} size="icon-sm" type="button" variant="ghost">
                      <Check className="size-4" />
                    </Button>
                    <Button aria-label={`取消编辑 ${domain}`} disabled={disabled} onClick={() => setEditing(null)} size="icon-sm" type="button" variant="ghost">
                      <X className="size-4" />
                    </Button>
                  </>
                ) : (
                  <>
                    <Button aria-label={`编辑 ${domain}`} disabled={disabled} onClick={() => { setEditing(domain); setEditDraft(domain); }} size="icon-sm" type="button" variant="ghost">
                      <Pencil className="size-4" />
                    </Button>
                    <Button aria-label={`删除 ${domain}`} className="text-muted-foreground hover:text-destructive" disabled={disabled} onClick={() => onChange(domains.filter((item) => item !== domain))} size="icon-sm" type="button" variant="ghost">
                      <X className="size-4" />
                    </Button>
                  </>
                )}
              </div>
            );
          })}
        </div>
      ) : (
        <p className="rounded-lg border border-dashed px-3 py-5 text-center text-sm text-muted-foreground">
          {emptyLabel}
        </p>
      )}
    </div>
  );
}
