import { tx as translateUi, useI18n as useUiLocale } from '@/lib/i18n'
import { lazy, Suspense, useState, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { listPlugins, listProviders, togglePlugin } from "@/api";
import { useActionConfirmation } from "@/components/shared/use-action-confirmation";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { useAuth } from "@/features/auth/auth-context-value";
import { toast } from "@/lib/notifications";
import { workspaceQueryKey } from "@/lib/query-keys";
import type { BillingCurrency } from "@/types/usage";

const ProvidersPage = lazy(() => import("./provider-pages").then((m) => ({ default: m.ProvidersPage })));
const CatalogPanel = lazy(() => import("./usage-catalog").then((m) => ({ default: m.CatalogPanel })));
const EmailPanel = lazy(() => import("./usage-budget").then((m) => ({ default: m.EmailPanel })));
const SkillRevisionPanel = lazy(() => import("./control-pages").then((m) => ({ default: m.SkillRevisionPanel })));
const LocalProbePanel = lazy(() => import("./skills-hub-extras").then((m) => ({ default: m.LocalProbePanel })));

function Loading() {
  useUiLocale(); return <p className="text-sm text-muted-foreground" role="status">{translateUi("正在加载配置…", "Loading settings…")}</p>; }

function Section({ label, children }: { label: string; children: ReactNode }) {
  const [visited, setVisited] = useState(false);
  return <details className="min-w-0 rounded-md border" onToggle={(event) => { if (event.currentTarget.open) setVisited(true); }}>
    <summary className="cursor-pointer px-3 py-2 font-medium">{label}</summary>
    {visited && <div className="min-w-0 px-2 pb-2"><Suspense fallback={<Loading />}>{children}</Suspense></div>}
  </details>;
}

function PluginSettings() {
  useUiLocale();
  const { workspaceId } = useAuth();
  const client = useQueryClient();
  const key = workspaceQueryKey(workspaceId, "plugins");
  const plugins = useQuery({ queryKey: key, queryFn: listPlugins, refetchOnMount: "always" });
  const { confirm, dialog } = useActionConfirmation();
  const save = useMutation({
    mutationFn: ({ id, enabled }: { id: string; enabled: boolean }) => togglePlugin(id, { enabled }),
    onSuccess: async () => {
      toast.success("插件状态已更新");
      await client.invalidateQueries({ queryKey: key });
    },
  });
  if (plugins.isPending) return <Loading />;
  if (plugins.isError) return <p role="alert">{plugins.error.message}</p>;
  const available = plugins.data.filter((plugin) => plugin.plugin_type !== "agent_subapp");
  return <div className="divide-y">
    {dialog}
    {available.length === 0 && <p className="p-2 text-muted-foreground">没有可配置的插件。</p>}
    {available.map((plugin) => <div className="flex flex-wrap items-center justify-between gap-2 py-2" key={plugin.id}>
      <span className="min-w-0 break-words">{plugin.name} · {plugin.enabled ? translateUi("已启用", "Enabled") : translateUi("已停用", "Disabled")}</span>
      <Button type="button" size="xs" variant="outline" disabled={save.isPending} onClick={() => confirm({
        title: `${plugin.enabled ? translateUi("停用", "Disable") : translateUi("启用", "Enable")}「${plugin.name}」？`,
        description: "此设置对当前工作区生效。插件权限仍由扩展中心管理。",
        label: plugin.enabled ? "确认停用" : "确认启用",
        run: () => save.mutate({ id: plugin.id, enabled: !plugin.enabled }),
      })}>{plugin.enabled ? translateUi("停用", "Disable") : translateUi("启用", "Enable")}</Button>
    </div>)}
    {save.isError && <p role="alert">{save.error.message}</p>}
  </div>;
}

function ManualPrices() {
  const { workspaceId, userId } = useAuth();
  const [currency, setCurrency] = useState<BillingCurrency>("USD");
  const providers = useQuery({ queryKey: workspaceQueryKey(workspaceId, "providers"), queryFn: ({ signal }) =>
    listProviders({ signal, workspace: false, headers: { "X-Workspace-ID": workspaceId } }) });
  if (providers.isPending) return <Loading />;
  if (providers.isError) return <p role="alert">{providers.error.message}</p>;
  return <CatalogPanel key={currency} scope={{ workspaceId, userId, currency }} canManage canRefresh={false} manualOnly
    onCurrencyChange={setCurrency} providers={providers.data} historicalProviderNames={{}} />;
}

export type ManagementCardKind = "provider.configuration" | "billing.configuration" | "extensions.configuration";

export function ManagementSettingsCard({ kind }: { kind: ManagementCardKind }) {
  const { workspaceId, userId, effectivePermissions } = useAuth();
  if (!effectivePermissions.includes("workspace.manage")) return <p className="text-xs text-muted-foreground">仅有工作区管理权限的成员可以配置。</p>;
  switch (kind) {
    case "provider.configuration":
      return <Section label="管理连接和模型"><ProvidersPage embedded /></Section>;
    case "billing.configuration":
      return <div className="space-y-2">
        <Section label="手工模型价卡"><ManualPrices /></Section>
        <Dialog>
          <DialogTrigger asChild><Button size="sm" type="button" variant="outline">配置邮件告警</Button></DialogTrigger>
          <DialogContent className="max-h-[85dvh] overflow-y-auto sm:max-w-2xl">
            <DialogHeader><DialogTitle>邮件告警设置</DialogTitle><DialogDescription>邮件服务器、凭据及收件人设置仅在此表单中提交，不会写进回复。</DialogDescription></DialogHeader>
            <Suspense fallback={<Loading />}><EmailPanel scope={{ workspaceId, userId, currency: "USD" }} /></Suspense>
          </DialogContent>
        </Dialog>
      </div>;
    case "extensions.configuration":
      return <div className="space-y-2">
        <Section label="插件启停"><PluginSettings /></Section>
        <Section label="Skill 配置"><SkillRevisionPanel /></Section>
        <div className="flex flex-wrap gap-2">
          <Dialog>
            <DialogTrigger asChild><Button size="sm" type="button" variant="outline">配置本地 Skill 扫描</Button></DialogTrigger>
            <DialogContent className="max-h-[85dvh] overflow-y-auto sm:max-w-2xl">
              <DialogHeader><DialogTitle>本地 Skill 扫描</DialogTitle><DialogDescription>在专用表单中确认允许扫描的位置。此操作不会自动授权 Skill。</DialogDescription></DialogHeader>
              <Suspense fallback={<Loading />}><LocalProbePanel configureOnly /></Suspense>
            </DialogContent>
          </Dialog>
          <Button asChild size="sm" variant="outline"><Link to={`/w/${encodeURIComponent(workspaceId)}/settings/tools?tab=extensions&extensionTab=components`}>登记或授权可信组件</Link></Button>
        </div>
      </div>;
  }
}
