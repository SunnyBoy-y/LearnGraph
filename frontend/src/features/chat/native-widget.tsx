import { lazy, Suspense, useContext, useState } from "react";
import { useIsFetching, useQueryClient } from "@tanstack/react-query";
import { Bot, Brain, ClipboardCheck, ListChecks, Images, Plug, RefreshCw, Settings2, Activity, Globe } from "lucide-react";
import { InteractiveCard, MediaCard } from "./interactive-cards";
import { LocationControls } from "./location-controls";
import { WeatherCard } from "./weather-card";
import { NativeSettingsPanel } from "@/features/settings/native-settings-panel";
import { Button } from "@/components/ui/button";
import { GenerationConfigMenu } from "@/components/chat/generation-config";
import { NativeModelSettingsContext } from "./native-widget-context";
import { useAuth } from "@/features/auth/auth-context-value";
import { IMChannelsSettings } from "@/features/settings/im-channels-settings";
import { MemoryDraftReview } from "@/features/memory/components/memory-pending-confirmation-panel";
import { thinkingLabels } from "@/lib/model-choices";
import type { MemoryPolicyIntent } from "@/features/settings/memory-policy-card";

const MemoryPolicyCard = lazy(() => import("@/features/settings/memory-policy-card").then((m) => ({ default: m.MemoryPolicyCard })));
const ManagementSettingsCard = lazy(() => import("@/features/settings/management-settings-card").then((m) => ({ default: m.ManagementSettingsCard })));

function SettingsContent({ children }: { children: React.ReactNode }) {
  return <div className="min-w-0 px-3 pb-3 text-sm"><Suspense fallback={<p role="status">正在加载配置…</p>}>{children}</Suspense></div>;
}

type Variant = "inline" | "page" | "sidebar";
const registry = {
  "card.form": { title: "表单", icon: ListChecks },
  "card.review": { title: "审核", icon: ClipboardCheck },
  "card.progress": { title: "任务进度", icon: Activity },
  "card.media": { title: "多媒体", icon: Images },
  "location.request": { title: "当前位置", icon: Globe },
  "card.service": { title: "外部服务", icon: Globe },
  native_settings: { title: "工作区设置", icon: Settings2 },
  "connector.manager": { title: "消息连接器", icon: Plug },
  "model.settings": { title: "对话模型设置", icon: Bot },
  "memory.diff": { title: "记忆变更", icon: Brain },
  "memory.policy": { title: "记忆策略", icon: Brain },
  "models.functional_defaults": { title: "功能默认模型", icon: Bot },
  "provider.configuration": { title: "供应商与模型配置", icon: Settings2 },
  "billing.configuration": { title: "计费与告警", icon: Activity },
  "extensions.configuration": { title: "扩展配置", icon: Plug },
} as const;

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

const statusLabels: Record<string, string> = {
  connected: "已连接", disconnected: "未连接", connecting: "连接中", retrying: "重连中", expired: "授权过期", error: "连接异常",
};

function ConnectorSnapshot({ data }: { data: unknown }) {
  const snapshot = record(data);
  if (snapshot.available !== true) return <p className="px-3 pb-3 text-sm text-muted-foreground">{snapshot.reason === "personal_workspace_required" ? "仅个人工作区可查询连接器。" : "连接器状态不可用。"}</p>;
  const observedAt = typeof snapshot.observed_at === "string" ? new Date(snapshot.observed_at) : null;
  return <div className="space-y-2 px-3 pb-3 text-sm">
    <p className="text-xs text-muted-foreground">历史快照{observedAt && Number.isFinite(observedAt.getTime()) ? ` · ${observedAt.toLocaleString()}` : ""}</p>
    {([['feishu', '飞书'], ['wechat', '个人微信']] as const).map(([id, label]) => {
      const status = record(snapshot[id]);
      const text = typeof status.connection_status === "string" && Object.hasOwn(statusLabels, status.connection_status) ? statusLabels[status.connection_status] : "未知";
      return <div key={id} className="flex justify-between gap-2 border-t pt-2"><span>{label}</span><span>{text}{status.bound === true ? " · 已绑定" : ""}</span></div>;
    })}
  </div>;
}

function RefreshConnectors({ workspaceId }: { workspaceId: string }) {
  const client = useQueryClient();
  const fetching = useIsFetching({ predicate: ({ queryKey }) => queryKey[1] === workspaceId && (queryKey[0] === "im-feishu" || queryKey[0] === "im-wechat") });
  return <Button type="button" size="sm" variant="ghost" disabled={fetching > 0} onClick={() => void Promise.all(
    ["im-feishu", "im-wechat"].map((key) => client.invalidateQueries({ queryKey: [key, workspaceId], exact: true })),
  )}><RefreshCw aria-hidden="true" />刷新</Button>;
}

function ModelSettings() {
  const settings = useContext(NativeModelSettingsContext);
  const [open, setOpen] = useState(false);
  if (!settings) return <p className="px-3 pb-3 text-sm text-muted-foreground">请在原会话中调整模型。</p>;
  return <div className="space-y-2 px-3 pb-3 text-sm">
    <p className="break-all">{settings.modelId || "尚未选择模型"}</p>
    <p className="text-xs text-muted-foreground">思考强度：{thinkingLabels[settings.thinkingMode]} · 仅影响本会话后续发送</p>
    <GenerationConfigMenu {...settings} open={open} onOpenChange={setOpen} layout="inline" trigger={<Button type="button" size="sm" variant="outline">调整模型和思考强度</Button>} />
  </div>;
}

function LocationWidget({ sessionId, purpose, initial, interactive }: {
  sessionId?: string; purpose: 'weather' | 'location'; initial?: unknown; interactive: boolean;
}) {
  const [snapshot, setSnapshot] = useState<unknown>();
  const [editing, setEditing] = useState(false);
  const [loading, setLoading] = useState(false);
  const activeData = snapshot ?? initial;
  if (purpose === 'weather' && initial) {
    const canEdit = Boolean(interactive && sessionId);
    return (
      <WeatherCard
        data={activeData}
        loading={loading}
        interactive={interactive}
        editingLocation={canEdit && editing}
        onToggleLocation={canEdit ? () => setEditing((open) => !open) : undefined}
        locationEditor={
          canEdit && sessionId ? (
            <LocationControls
              sessionId={sessionId}
              purpose="weather"
              onBusyChange={setLoading}
              onForecast={setSnapshot}
              onDone={() => setEditing(false)}
            />
          ) : null
        }
      />
    );
  }
  return <>
    {activeData && purpose === 'weather'
      ? <div className="px-3 pb-2"><WeatherCard data={activeData} loading={loading} interactive={interactive} /></div>
      : <p className="px-3 pb-2 text-sm">尚未取得可用位置，请使用设备定位或选择城市。</p>}
    {interactive && sessionId && ((initial && !editing)
      ? <div className="px-3 pb-3"><Button type="button" size="sm" variant="outline" onClick={() => setEditing(true)}>修改位置</Button></div>
      : <LocationControls sessionId={sessionId} purpose={purpose} onBusyChange={setLoading} onForecast={setSnapshot} />)}
  </>;
}

export function NativeWidget({ data, interactive, variant = "inline", partId }: { data: unknown; interactive: boolean; variant?: Variant; partId?: string }) {
  const { workspaceId } = useAuth();
  const descriptor = record(data);
  const id = descriptor.widget;
  if (descriptor.version !== 1 || typeof id !== "string" || !Object.hasOwn(registry, id)) return <p className="text-sm text-muted-foreground">当前版本不支持此原生控件。</p>;
  const key = id as keyof typeof registry;
  const title = key === "card.service" && record(descriptor.snapshot).kind === "weather" ? "天气预报" : registry[key].title;
  const Icon = registry[key].icon;
  const mode = descriptor.state_mode;
  const resource = record(descriptor.resource);
  const draftId = resource.draft_id;
  const policySessionId = resource.session_id;
  const policyIntent: MemoryPolicyIntent | undefined =
    resource.intent === "enable" || resource.intent === "disable" || resource.intent === "configure"
      ? resource.intent
      : undefined;
  const settingsKeys = Array.isArray(resource.keys) ? resource.keys.filter((item): item is string => typeof item === "string").slice(0, 16) : null;
  const liveConnector = key === "connector.manager" && mode === "live";
  if (key === "card.service") {
    if (mode === "snapshot" && record(descriptor.snapshot).kind === "weather") {
      return (
        <LocationWidget
          key={`${workspaceId}:${partId}`}
          sessionId={typeof policySessionId === "string" ? policySessionId : undefined}
          purpose="weather"
          initial={descriptor.snapshot}
          interactive={interactive}
        />
      );
    }
    return null;
  }
  if (
    interactive &&
    mode === "live" &&
    key === "memory.policy" &&
    typeof policySessionId === "string" &&
    policySessionId.length > 0 &&
    policySessionId.length <= 36
  ) {
    return (
      <Suspense fallback={<section aria-label={title} className="min-w-0 rounded-2xl border border-border bg-card px-5 py-4 text-sm text-muted-foreground"><p role="status">正在加载配置…</p></section>}>
        <MemoryPolicyCard
          key={`${workspaceId}:${policySessionId}:${policyIntent ?? "default"}`}
          sessionId={policySessionId}
          intent={policyIntent}
        />
      </Suspense>
    );
  }
  return <section aria-label={title} className="min-w-0 rounded-xl border border-border bg-card text-card-foreground">
    <header className="flex min-h-11 flex-wrap items-center justify-between gap-x-2 px-3 py-1">
      <h3 className="flex items-center gap-2 text-sm font-semibold"><Icon aria-hidden="true" className="size-4" />{title}</h3>
      {interactive && liveConnector && <RefreshConnectors workspaceId={workspaceId} />}
    </header>
    {key === "connector.manager" && mode === "snapshot" ? <ConnectorSnapshot data={descriptor.snapshot} />
      : !interactive ? <p className="px-3 pb-3 text-xs text-muted-foreground">请在原会话中操作。</p>
      : key === "location.request" && mode === "live" && typeof policySessionId === 'string' ? <LocationWidget key={`${workspaceId}:${partId}`} sessionId={policySessionId} purpose={resource.purpose === 'weather' ? 'weather' : 'location'} interactive />
      : key === "card.media" && mode === "snapshot" ? <MediaCard resource={record(descriptor.resource)} workspaceId={workspaceId} />
      : (key === "card.form" || key === "card.review" || key === "card.progress") && mode === "live" && partId ? <InteractiveCard key={`${workspaceId}:${partId}`} partId={partId} resource={record(descriptor.resource)} workspaceId={workspaceId} />
      : key === "native_settings" && mode === "live" && settingsKeys ? <NativeSettingsPanel key={workspaceId} workspaceId={workspaceId}
          keys={settingsKeys} suggestions={record(resource.suggested_values)} />
      : mode === "live" && key === "models.functional_defaults" && settingsKeys?.length ? <NativeSettingsPanel key={workspaceId} workspaceId={workspaceId} keys={settingsKeys} suggestions={{}} />
      : mode === "live" && (key === "provider.configuration" || key === "billing.configuration" || key === "extensions.configuration") ? <SettingsContent><ManagementSettingsCard key={`${workspaceId}:${key}`} kind={key} /></SettingsContent>
      : liveConnector ? <IMChannelsSettings variant={variant} />
      : key === "model.settings" && mode === "live" ? <ModelSettings />
      : key === "memory.diff" && mode === "transaction" && typeof draftId === "string" && draftId.length > 0 && draftId.length <= 64 ? <MemoryDraftReview key={`${workspaceId}:${draftId}`} draftId={draftId} workspaceId={workspaceId} />
      : <p className="px-3 pb-3 text-sm text-muted-foreground">控件数据不可用。</p>}
  </section>;
}
