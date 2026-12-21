import { useRef, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Calculator, RefreshCw } from "lucide-react";
import { backfillPrices, syncSub2ApiPrices, type UsageFilters, type UsageScope } from "@/api/usage";
import { Button } from "@/components/ui/button";
import { workspaceQueryKey } from "@/lib/query-keys";
import type { Provider } from "@/types/providers";

function useRefreshUsage(scope: UsageScope) {
  const client = useQueryClient();
  return () => client.invalidateQueries({
    queryKey: workspaceQueryKey(scope.workspaceId, "usage", "native-v2", scope.userId),
  });
}

export function BackfillPrices({ scope, filters, onUpdated }: {
  scope: UsageScope; filters?: UsageFilters; onUpdated?: () => void;
}) {
  const refresh = useRefreshUsage(scope);
  const action = useMutation({
    mutationFn: () => backfillPrices(scope, filters ?? {}, !filters),
    onSuccess: async () => {
      onUpdated?.();
      await refresh();
    },
  });
  const result = action.data;
  return (
    <div className="flex flex-wrap items-center gap-2 text-xs">
      <Button type="button" variant="outline" size="sm" disabled={action.isPending}
        onClick={() => action.mutate()}>
        <Calculator className="size-3.5" />
        {action.isPending ? "补算中…" : "一键补齐官方价格"}
      </Button>
      {result && <span role="status">
        已补算 {result.updated} 条（USD {result.USD}，CNY {result.CNY}）
        {result.missing_usage > 0 && ` · 用量待核实 ${result.missing_usage}`}
        {result.missing_price > 0 && ` · 缺少适用价格 ${result.missing_price}`}
      </span>}
      {action.isError && <span role="alert" className="text-destructive">{action.error.message}</span>}
    </div>
  );
}

const selectClass = "h-8 min-w-0 max-w-full rounded-md border bg-background px-2 text-xs";

export function UpstreamPrices({ scope, providers, initial }: {
  scope: UsageScope; providers: Provider[]; initial?: string;
}) {
  const [providerId, setProviderId] = useState(initial ?? "");
  const [group, setGroup] = useState("");
  const [zone, setZone] = useState("Asia/Shanghai");
  const tokenInput = useRef<HTMLInputElement>(null);
  const endpoint = providers.find(provider => provider.id === providerId)?.base_url;
  function login() {
    const token = tokenInput.current?.value.trim();
    return endpoint ? { token: token ?? "", endpoint } : undefined;
  }
  const refresh = useRefreshUsage(scope);
  const lookup = useMutation({ mutationFn: () => syncSub2ApiPrices(scope, providerId, undefined, false, zone, login()) });
  const sync = useMutation({
    mutationFn: (remove: boolean) => syncSub2ApiPrices(scope, providerId, remove ? undefined : Number(group),
      remove, zone, remove ? undefined : login()),
    onSuccess: async () => {
      if (tokenInput.current) tokenInput.current.value = "";
      lookup.reset();
      setGroup("");
      await refresh();
    },
  });
  const groups = lookup.data?.groups;
  const busy = lookup.isPending || sync.isPending;
  return (
    <section className="space-y-2 border-y py-3 text-xs">
      <h4 className="font-semibold">Sub2API 上游价格 · USD</h4>
      <div className="flex flex-wrap items-center gap-2">
        <select aria-label="上游服务连接" className={selectClass} value={providerId} disabled={busy}
          onChange={e => { setProviderId(e.target.value); setGroup(""); lookup.reset(); sync.reset(); }}>
          <option value="">选择服务连接</option>
          {providers.filter(p => p.remote_capability && p.base_url).map(p =>
            <option key={p.id} value={p.id}>{p.display_name}</option>)}
        </select>
        <Button size="sm" variant="outline" type="button" disabled={busy || !providerId}
          onClick={() => { setGroup(""); sync.reset(); lookup.mutate(); }}>
          <RefreshCw className="size-3.5" />{lookup.isPending ? "读取中…" : "获取上游价格"}
        </Button>
        {providerId && <Button size="sm" variant="ghost" disabled={busy} type="button"
          onClick={() => sync.mutate(true)}>清除上游价</Button>}
      </div>
      {endpoint && <div className="flex flex-wrap items-center gap-2">
        <span className="break-all text-muted-foreground">{endpoint}</span>
        <input key={`${providerId}:${endpoint}`} ref={tokenInput} type="password" autoComplete="off" disabled={busy}
          className={`${selectClass} w-56`} placeholder="Sub2API 登录令牌（可选）"
          aria-label="Sub2API 登录令牌" onChange={() => { lookup.reset(); sync.reset(); setGroup(""); }} />
      </div>}
      {groups && (groups.length ? <div className="flex flex-wrap items-center gap-2">
        <select aria-label="Sub2API 分组" className={selectClass} value={group} disabled={busy}
          onChange={e => { setGroup(e.target.value); sync.reset(); }}>
          <option value="">选择密钥所属分组</option>
          {groups.map(g => <option key={g.id} value={g.id}>{g.name} · ×{g.multiplier} · {g.models} 个模型</option>)}
        </select>
        <input aria-label="分组峰谷时区" className={`${selectClass} w-36`} value={zone}
          disabled={busy} onChange={e => setZone(e.target.value)} />
        <Button type="button" size="sm" disabled={!group || busy} onClick={() => sync.mutate(false)}>
          {sync.isPending ? "同步中…" : "应用分组价"}
        </Button>
      </div> : <p>没有公开分组</p>)}
      {(lookup.error || sync.error) && <p role="alert" className="text-destructive">{(lookup.error ?? sync.error)?.message}</p>}
      {sync.data && <p role="status">{sync.data.imported ? `已同步 ${sync.data.imported} 个模型的分组价` : "已清除上游价"}</p>}
    </section>
  );
}
