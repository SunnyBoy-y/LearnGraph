import { tx as translateUi, useI18n as useUiLocale } from '@/lib/i18n'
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
  useUiLocale();
  return <div className="min-w-0 px-3 pb-3 text-sm"><Suspense fallback={<p role="status">{translateUi("正在加载配置…", "Loading settings…")}</p>}>{children}</Suspense></div>;
}

type Variant = "inline" | "page" | "sidebar";
const registry = {
  "card.form": { title: "表单", icon: ListChecks },
  "card.review": { title: "审核", icon: ClipboardCheck },
  "card.progress": { get title() { return translateUi("任务进度", "Task progress") }, icon: Activity },
  "card.media": { title: "多媒体", icon: Images },
  "location.request": { get title() { return translateUi("当前位置", "Current location") }, icon: Globe },
  "card.service": { get title() { return translateUi("外部服务", "External services") }, icon: Globe },
  native_settings: { get title() { return translateUi("工作区设置", "Workspace settings") }, icon: Settings2 },
  "connector.manager": { get title() { return translateUi("消息连接器", "Messaging connectors") }, icon: Plug },
  "model.settings": { get title() { return translateUi("对话模型设置", "Chat model settings") }, icon: Bot },
  "memory.diff": { get title() { return translateUi("记忆变更", "Memory changes") }, icon: Brain },
  "memory.policy": { title: "记忆策略", icon: Brain },
  "models.functional_defaults": { get title() { return translateUi("功能默认模型", "Default task models") }, icon: Bot },
  "provider.configuration": { get title() { return translateUi("供应商与模型配置", "Provider & model settings") }, icon: Settings2 },
  "billing.configuration": { get title() { return translateUi("计费与告警", "Billing & alerts") }, icon: Activity },
  "extensions.configuration": { get title() { return translateUi("扩展配置", "Extension settings") }, icon: Plug },
} as const;

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

const statusLabels: Record<string, string> = {
  get connected() { return translateUi("已连接", "Connected") }, get disconnected() { return translateUi("未连接", "Disconnected") }, connecting: "连接中", get retrying() { return translateUi("重连中", "Reconnecting") }, get expired() { return translateUi("授权过期", "Authorization expired") }, get error() { return translateUi("连接异常", "Connection error") },
};

function ConnectorSnapshot({ data }: { data: unknown }) {
  useUiLocale();
  const snapshot = record(data);
  if (snapshot.available !== true) return <p className="px-3 pb-3 text-sm text-muted-foreground">{snapshot.reason === "personal_workspace_required" ? translateUi("仅个人工作区可查询连接器。", "Connectors are available in personal workspaces only.") : translateUi("连接器状态不可用。", "Connector status unavailable.")}</p>;
  const observedAt = typeof snapshot.observed_at === "string" ? new Date(snapshot.observed_at) : null;
  return <div className="space-y-2 px-3 pb-3 text-sm">
    <p className="text-xs text-muted-foreground">{translateUi("历史快照", "Historical snapshot")}{observedAt && Number.isFinite(observedAt.getTime()) ? ` · ${observedAt.toLocaleString()}` : ""}</p>
    {([['feishu', translateUi("飞书", "Feishu")], ['wechat', translateUi("个人微信", "Personal WeChat")]] as const).map(([id, label]) => {
      const status = record(snapshot[id]);
      const text = typeof status.connection_status === "string" && Object.hasOwn(statusLabels, status.connection_status) ? statusLabels[status.connection_status] : "未知";
      return <div key={id} className="flex justify-between gap-2 border-t pt-2"><span>{label}</span><span>{text}{status.bound === true ? " · 已绑定" : ""}</span></div>;
    })}
  </div>;
}

function RefreshConnectors({ workspaceId }: { workspaceId: string }) {
  useUiLocale();
  const client = useQueryClient();
  const fetching = useIsFetching({ predicate: ({ queryKey }) => queryKey[1] === workspaceId && (queryKey[0] === "im-feishu" || queryKey[0] === "im-wechat") });
  return <Button type="button" size="sm" variant="ghost" disabled={fetching > 0} onClick={() => void Promise.all(
    ["im-feishu", "im-wechat"].map((key) => client.invalidateQueries({ queryKey: [key, workspaceId], exact: true })),
  )}><RefreshCw aria-hidden="true" />{translateUi("刷新", "Refresh")}</Button>;
}

function ModelSettings() {
  useUiLocale();
  const settings = useContext(NativeModelSettingsContext);
  const [open, setOpen] = useState(false);
  if (!settings) return <p className="px-3 pb-3 text-sm text-muted-foreground">{translateUi("请在原会话中调整模型。", "Change the model in the original conversation.")}</p>;
  return <div className="space-y-2 px-3 pb-3 text-sm">
    <p className="break-all">{settings.modelId || translateUi("尚未选择模型", "No model selected")}</p>
    <p className="text-xs text-muted-foreground">{translateUi("思考强度：", "Reasoning effort: ")}{thinkingLabels[settings.thinkingMode]} {translateUi("· 仅影响本会话后续发送", "· Applies to subsequent messages in this conversation only")}</p>
    <GenerationConfigMenu {...settings} open={open} onOpenChange={setOpen} layout="inline" trigger={<Button type="button" size="sm" variant="outline">{translateUi("调整模型和思考强度", "Change model and reasoning effort")}</Button>} />
  </div>;
}

function LocationWidget({ sessionId, purpose, initial, interactive }: {
  sessionId?: string; purpose: 'weather' | 'location'; initial?: unknown; interactive: boolean;
}) {
  useUiLocale();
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
      : <p className="px-3 pb-2 text-sm">{translateUi("尚未取得可用位置，请使用设备定位或选择城市。", "No location available. Use device location or choose a city.")}</p>}
    {interactive && sessionId && ((initial && !editing)
      ? <div className="px-3 pb-3"><Button type="button" size="sm" variant="outline" onClick={() => setEditing(true)}>{translateUi("修改位置", "Change location")}</Button></div>
      : <LocationControls sessionId={sessionId} purpose={purpose} onBusyChange={setLoading} onForecast={setSnapshot} />)}
  </>;
}

export function NativeWidget({ data, interactive, variant = "inline", partId }: { data: unknown; interactive: boolean; variant?: Variant; partId?: string }) {
  useUiLocale();
  const { workspaceId } = useAuth();
  const descriptor = record(data);
  const id = descriptor.widget;
  if (descriptor.version !== 1 || typeof id !== "string" || !Object.hasOwn(registry, id)) return <p className="text-sm text-muted-foreground">{translateUi("当前版本不支持此原生控件。", "This native control is not supported in this version.")}</p>;
  const key = id as keyof typeof registry;
  const title = key === "card.service" && record(descriptor.snapshot).kind === "weather" ? translateUi("天气预报", "Weather forecast") : registry[key].title;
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
      <Suspense fallback={<section aria-label={title} className="min-w-0 rounded-2xl border border-border bg-card px-5 py-4 text-sm text-muted-foreground"><p role="status">{translateUi("正在加载配置…", "Loading settings…")}</p></section>}>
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
      : !interactive ? <p className="px-3 pb-3 text-xs text-muted-foreground">{translateUi("请在原会话中操作。", "Use the original conversation for this action.")}</p>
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
      : <p className="px-3 pb-3 text-sm text-muted-foreground">{translateUi("控件数据不可用。", "Control data unavailable.")}</p>}
  </section>;
}
