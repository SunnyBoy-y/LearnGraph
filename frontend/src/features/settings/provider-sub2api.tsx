import { useQuery } from "@tanstack/react-query";
import { RefreshCw } from "lucide-react";
import { executeProviderBalanceQuery } from "@/api/providers";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { useAuth } from "@/features/auth/auth-context-value";
import { workspaceQueryKey } from "@/lib/query-keys";
import type { Provider } from "@/types/providers";

function multiplier(value: unknown) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? `×${Number(value.toPrecision(12))}` : null;
}

async function queryRate(provider: Provider) {
  const base = new URL(provider.base_url!);
  if (base.search || base.hash) throw new Error("请使用不含查询参数的服务地址");
  const prefix = base.pathname.replace(/\/+$/, "").endsWith("/v1") ? "" : "/v1";
  const response = await executeProviderBalanceQuery(provider.id, {
    request: {
      method: "GET",
      url: `{{baseUrl}}${prefix}/sub2api/billing`,
      headers: { Authorization: "Bearer {{apiKey}}" },
    },
  });
  if ([401, 403].includes(response.status_code)) throw new Error("请检查密钥和分组权限");
  const info = response.payload as Record<string, unknown> | null;
  if (!response.ok || info?.object !== "sub2api.key_billing" || info.schema_version !== 1 ||
      info.billing_scope !== "token" || !multiplier(info.effective_rate_multiplier)) {
    throw new Error("该连接未提供兼容的 Sub2API 倍率接口");
  }
  return {
    effective: multiplier(info.effective_rate_multiplier),
    group: multiplier(info.group_rate_multiplier),
    user: multiplier(info.user_rate_multiplier),
    peak: info.peak_rate_enabled ? multiplier(info.applied_peak_multiplier) : null,
    time: typeof info.observed_at === "string" && Number.isFinite(Date.parse(info.observed_at))
      ? info.observed_at : response.queried_at,
  };
}

export function ProviderSub2Api({ provider, compact = false }: { provider: Provider; compact?: boolean }) {
  const { userId, effectivePermissions } = useAuth();
  const rate = useQuery({
    queryKey: workspaceQueryKey(provider.workspace_id, "sub2api-billing", userId,
      provider.id, provider.base_url, provider.secret_version),
    queryFn: () => queryRate(provider),
    enabled: false,
    retry: false,
  });
  if (!effectivePermissions?.includes("workspace.manage") || !provider.base_url ||
      provider.secret_status !== "active" || !provider.remote_capability) return null;
  const data = rate.isError ? undefined : rate.data;
  const content = (
    <div className="space-y-2 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-semibold">Sub2API · Token 倍率</h3>
        <Button type="button" size="xs" variant="outline" disabled={rate.isFetching} onClick={() => void rate.refetch()}>
          <RefreshCw className="size-3" />{rate.isFetching ? "查询中…" : "查询倍率"}
        </Button>
      </div>
      {rate.isError && <p role="alert" className="text-destructive">{rate.error.message}</p>}
      {data && <>
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 tabular-nums">
          <strong className="text-base text-teal-700 dark:text-teal-400">生效 {data.effective}</strong>
          {data.group && <span>分组 {data.group}</span>}
          {data.user && <span>用户 {data.user}</span>}
          {data.peak && <span>时段 {data.peak}</span>}
        </div>
        <p className="text-muted-foreground">{new Date(data.time).toLocaleString()} · 仅供核对，固定倍率可在价格配置中填写。</p>
      </>}
      {!data && !rate.isError && <p className="text-muted-foreground">按已保存的服务地址和密钥查询当前生效倍率。</p>}
    </div>
  );
  if (!compact) return content;
  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button type="button" size="xs" variant="outline">Sub2API {data?.effective ?? "倍率"}</Button>
      </PopoverTrigger>
      <PopoverContent className="w-80 max-w-[calc(100vw-2rem)]">{content}</PopoverContent>
    </Popover>
  );
}
