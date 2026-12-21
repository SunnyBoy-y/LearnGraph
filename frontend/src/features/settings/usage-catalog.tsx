import { tx as translateUi, useI18n as useUiLocale } from '@/lib/i18n'
import { useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, Plus, RefreshCw } from "lucide-react";

import {
  getModelsDevStatus,
  listManualPrices,
  listPriceCatalog,
  refreshModelsDevSnapshot,
  removeManualPrice,
  updateProvider,
  upsertManualPrice,
} from "@/api";
import { refreshLiteLLMPrices, type UsageScope } from "@/api/usage";
import { ClearableSearchInput } from "@/components/shared/clearable-search-input";
import { Pagination } from "@/components/shared/pagination";
import { useActionConfirmation } from "@/components/shared/use-action-confirmation";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { adaptivePollInterval } from "@/lib/network-quality";
import { validMoney } from "@/lib/money";
import { toast } from "@/lib/notifications";
import { billingQueryKey, workspaceQueryKey } from "@/lib/query-keys";
import { cn } from "@/lib/utils";
import type { Provider } from "@/types/providers";
import type {
  BillingCurrency,
  ManualPriceUpsert,
  PriceCatalogItem,
  UsageEvent,
} from "@/types/usage";
import { ProviderSub2Api } from "./provider-sub2api";
import { BackfillPrices, UpstreamPrices } from "./usage-prices";
import {
  USAGE_CARD_CLASS,
  field,
  formatFeatureLabel,
  formatRateMoney,
  optionalMoney,
  resolveProviderInfo,
  stamp,
} from "./usage-formatting";
import {
  CurrencySelect,
  MoneyInput,
  QuerySection,
  ScopeFields,
} from "./usage-shared";

const CATALOG_PAGE_SIZE = 100;

function priceSource(item: PriceCatalogItem) {
  if (item.source === "sub2api") return `Sub2API · ${item.conditions.group_name} ×${item.conditions.token_multiplier}`;
  if (item.source === "official_rule") return "官方价格";
  return item.source === "litellm" ? "LiteLLM" : "models.dev";
}

export function CatalogPanel({
  scope,
  canManage,
  canRefresh,
  providers,
  historicalProviderNames,
  manualOnly = false,
  priceTarget,
  onCurrencyChange,
  onBackToOverview,
}: {
  scope: UsageScope;
  canManage: boolean;
  canRefresh: boolean;
  providers: Provider[];
  historicalProviderNames: Readonly<Record<string, string>>;
  onCurrencyChange: (next: BillingCurrency) => void;
  manualOnly?: boolean;
  priceTarget?: UsageEvent;
  onBackToOverview?: () => void;
}) {
  useUiLocale();
  const client = useQueryClient();
  const { confirm, dialog } = useActionConfirmation();
  const key = (...parts: unknown[]) =>
    billingQueryKey(scope.workspaceId, scope.userId ?? "", scope.currency, ...parts);
  const status = useQuery({
    queryKey: key("models-dev"),
    queryFn: ({ signal }) => getModelsDevStatus(scope, signal),
    enabled: !manualOnly,
    refetchInterval: () => adaptivePollInterval(60_000),
  });
  const catalog = useQuery({
    queryKey: key("catalog", status.data?.fetched_at, status.data?.litellm_fetched_at),
    queryFn: ({ signal }) => listPriceCatalog(scope, signal),
    enabled: !manualOnly,
  });
  const manual = useQuery({
    queryKey: key("manual"),
    queryFn: ({ signal }) => listManualPrices(scope, signal),
  });
  const [search, setSearch] = useState("");
  const [page, setPage] = useState(0);
  const [draft, setDraft] = useState<ManualPriceUpsert | null>(null);
  const [channel, setChannel] = useState("");

  const binding = useMutation({
    mutationFn: (provider: Provider) =>
      updateProvider(
        provider.id,
        { billing_currency: scope.currency },
        { workspace: false, headers: { "X-Workspace-ID": scope.workspaceId } },
      ),
    onSuccess: () => client.invalidateQueries({ queryKey: workspaceQueryKey(scope.workspaceId) }),
    onError: (error) => toast.error(error),
  });
  const invalidate = () =>
    client.invalidateQueries({
      queryKey: workspaceQueryKey(scope.workspaceId, "usage", "native-v2", scope.userId),
    });
  const refresh = useMutation({
    mutationFn: () => refreshModelsDevSnapshot(scope),
    onSuccess: invalidate,
    onError: (error) => toast.error(error),
  });
  const refreshSupplement = useMutation({
    mutationFn: () => refreshLiteLLMPrices(scope),
    onSuccess: invalidate,
    onError: (error) => toast.error(error),
  });
  const remove = useMutation({
    mutationFn: (id: string) => removeManualPrice(id, scope),
    onSuccess: invalidate,
    onError: (error) => toast.error(error),
  });
  const save = useMutation({
    mutationFn: (form: FormData) => {
      const providerId = field(form, "provider_id");
      if (providerId === "*") throw new Error("请选择具体服务连接");
      let conditions: Record<string, unknown>;
      let units: Record<string, string>;
      try {
        conditions = JSON.parse(field(form, "conditions") || "{}");
        units = JSON.parse(field(form, "rates_by_unit") || "{}");
      } catch {
        throw new Error("计价条件和单位价格必须是 JSON 对象");
      }
      if (
        !conditions ||
        Array.isArray(conditions) ||
        typeof conditions !== "object" ||
        !units ||
        Array.isArray(units) ||
        typeof units !== "object"
      ) {
        throw new Error("请输入 JSON 对象");
      }
      if (Object.values(units).some((value) => typeof value !== "string" || !validMoney(value))) {
        throw new Error('单位价格使用非负金额字符串，例如 {"seconds":"0.02"}');
      }
      const multiplier = optionalMoney(form, "token_multiplier");
      if (multiplier !== null) conditions.token_multiplier = multiplier;
      else delete conditions.token_multiplier;
      return upsertManualPrice(
        {
          provider_id: providerId,
          model_id: field(form, "model_id"),
          feature: field(form, "feature"),
          currency: scope.currency,
          input_per_million: optionalMoney(form, "input") ?? "0",
          cached_input_per_million: optionalMoney(form, "cached"),
          cache_write_per_million: optionalMoney(form, "write"),
          output_per_million: optionalMoney(form, "output") ?? "0",
          fixed_per_call: optionalMoney(form, "fixed") ?? "0",
          conditions,
          rates_by_unit: units,
        },
        scope,
      );
    },
    onSuccess: async () => {
      setDraft(null);
      await invalidate();
    },
    onError: (error) => toast.error(error),
  });

  const activeProvidersMap = useMemo(
    () => new Map(providers.map((p) => [p.id, p])),
    [providers],
  );
  const rows = useMemo(
    () =>
      (catalog.data ?? []).filter((item) =>
        `${item.source} ${item.provider_key} ${item.model_id}`.toLowerCase().includes(search.toLowerCase()),
      ),
    [catalog.data, search],
  );

  const targetProvider = priceTarget && activeProvidersMap.get(priceTarget.provider_id);
  function copy(item?: PriceCatalogItem, target?: UsageEvent) {
    setDraft({
      provider_id: target?.provider_id ?? "*",
      model_id: target?.model_id ?? item?.model_id ?? "",
      feature: "*",
      currency: scope.currency,
      input_per_million: item?.native_input_per_million ?? "",
      cached_input_per_million: item?.native_cached_input_per_million,
      cache_write_per_million: item?.native_cache_write_per_million,
      output_per_million: item?.native_output_per_million ?? "",
      fixed_per_call: item?.native_fixed_per_call ?? "0",
      conditions: item?.conditions ?? {},
      rates_by_unit: item?.rates_by_unit ?? {},
    });
  }

  return (
    <div className="space-y-4">
      {dialog}

      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h3 className="text-sm font-semibold">价格配置 · {scope.currency}</h3>
          <p className="mt-0.5 text-xs text-muted-foreground">
            {manualOnly ? "按服务连接配置手动覆盖价格。" : "优先采用手动价和上游价，供应商未收录的模型按原厂同型号计价。"}
          </p>
        </div>
        <div className="flex items-center gap-2">
          <CurrencySelect currency={scope.currency} onChange={onCurrencyChange} />
          {onBackToOverview && <Button onClick={onBackToOverview} size="sm" type="button" variant="outline">
            <ArrowLeft className="size-3.5" />
            返回概览
          </Button>}
        </div>
      </div>

      {!manualOnly && <>
      {canManage && <>
        <div className="flex flex-wrap items-center gap-2">
          <BackfillPrices scope={scope} />
          <span className="text-xs text-muted-foreground">全部历史缺价记录，含归档和各币种</span>
        </div>
        <UpstreamPrices scope={scope} providers={providers} initial={targetProvider?.id} />
      </>}
      {canManage && priceTarget && targetProvider && (
        <section className={cn(USAGE_CARD_CLASS, "space-y-3 p-4")}>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h4 className="break-all text-sm font-semibold">{targetProvider.display_name} · {priceTarget.model_id}</h4>
            <ProviderSub2Api compact provider={targetProvider} />
          </div>
          <p className="text-xs text-muted-foreground">手动价按档保存，历史缺价记录可在保存后补算。</p>
          <QuerySection query={catalog} loadingLabel="匹配同名模型…">
            {(items) => {
              const matches = items.filter((item) => item.model_id === priceTarget.model_id);
              if (!matches.length) return <p className="text-xs">当前币种未找到同名模型。</p>;
              const channels = [...new Set(matches.map((item) => item.provider_key))].sort();
              const selected = channels.includes(channel) ? channel : "";
              return <>
                <label className="flex flex-wrap items-center gap-2 text-xs">
                  参考渠道
                  <select className="h-8 rounded-md border bg-background px-2" value={selected}
                    onChange={(event) => setChannel(event.target.value)}>
                    <option value="">全部渠道（{channels.length}）</option>
                    {channels.map((key) => <option key={key} value={key}>{key}</option>)}
                  </select>
                </label>
                <div className="max-h-64 divide-y overflow-y-auto border-y">
                  {matches.filter((item) => !selected || item.provider_key === selected).map((item) => (
                    <div key={item.catalog_id} className="flex flex-wrap items-center justify-between gap-2 py-2 pr-2 text-xs">
                      <div className="space-y-1">
                        <p className="font-medium">{item.provider_key} · {priceSource(item)}</p>
                        <p className="text-muted-foreground">输入 {String(item.conditions.min_input_tokens ?? 0)}–{String(item.conditions.max_input_tokens ?? "∞")} Token</p>
                      </div>
                      <div className="space-y-1 tabular-nums">
                        <p>每百万输入 / 输出　{formatRateMoney(item.native_input_per_million, scope.currency)} / {formatRateMoney(item.native_output_per_million, scope.currency)}</p>
                        <p className="text-muted-foreground">每百万缓存读 / 写　{formatRateMoney(item.native_cached_input_per_million, scope.currency)} / {item.conditions.cache_write_per_million_by_ttl ? "按时长分档" : formatRateMoney(item.native_cache_write_per_million, scope.currency)}</p>
                      </div>
                      <Button size="xs" variant="outline" onClick={() => copy(item, priceTarget)}>采用基价</Button>
                    </div>
                  ))}
                </div>
              </>;
            }}
          </QuerySection>
          <Button size="xs" onClick={() => copy(undefined, priceTarget)}>手动填写单价</Button>
        </section>
      )}
      <section className={cn(USAGE_CARD_CLASS, "space-y-2.5 p-4")}>
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h4 className="text-sm font-semibold">价格来源：models.dev</h4>
            <p className="mt-0.5 text-xs text-muted-foreground">
              每日同步原币价格，按渠道和 API 模型 ID 精确匹配。
            </p>
          </div>
          {canRefresh ? (
            <Button
              disabled={refresh.isPending}
              onClick={() => refresh.mutate()}
              size="sm"
              type="button"
              variant="outline"
            >
              <RefreshCw className={cn("size-3.5", refresh.isPending && "animate-spin")} />
              刷新 models.dev
            </Button>
          ) : null}
        </div>
        <QuerySection loadingLabel="正在加载目录状态…" query={status}>
          {(value) => (
            <div className="space-y-1 text-xs">
              <p>
                <a
                  className="break-all underline underline-offset-2"
                  href={value.source}
                  rel="noreferrer"
                  target="_blank"
                >
                  models.dev 实时价格目录
                </a>{" "}
                · 全部币种共 {value.priced_model_count} 条模型价格
              </p>
              <p className="text-muted-foreground">
                上次成功同步：
                {value.origin === "bundled" || !value.fetched_at
                  ? "尚未联网同步"
                  : stamp(value.fetched_at)}{" "}
                ·{" "}
                {value.auto_refresh_enabled
                  ? value.stale
                    ? "等待自动同步"
                    : `下次更新：${value.next_refresh_at ? stamp(value.next_refresh_at) : "待安排"}`
                  : "自动更新已关闭"}
              </p>
              {value.stale ? (
                <p className="text-amber-600 dark:text-amber-400">
                  {value.origin === "network" || value.origin === "network_cache"
                    ? "价格缓存待更新，暂时沿用最近一次成功同步的价格。"
                    : "价格目录等待首次同步；未收录的模型可设置手动价格。"}
                </p>
              ) : null}
            </div>
          )}
        </QuerySection>
        <div className="flex flex-wrap items-center justify-between gap-3 border-t pt-3">
          <div className="space-y-1">
            <h4 className="text-sm font-semibold">补充价格 · LiteLLM</h4>
            <p className="text-xs text-muted-foreground">
              {status.data?.litellm_fetched_at
                ? `${status.data.litellm_tariffs} 个美元价档 · ${stamp(status.data.litellm_fetched_at)}`
                : "等待首次同步美元价格"}
            </p>
            <p className="text-xs text-muted-foreground">自定义中转可从下方目录复制基价，核对模型、币种和倍率后保存。</p>
          </div>
          {canRefresh && <Button size="sm" type="button" variant="outline"
            disabled={refreshSupplement.isPending} onClick={() => refreshSupplement.mutate()}>
            <RefreshCw className={cn("size-3.5", refreshSupplement.isPending && "animate-spin")} />
            刷新 LiteLLM
          </Button>}
        </div>
      </section>

      <section className={cn(USAGE_CARD_CLASS, "space-y-3 p-4")}>
        <div>
          <h4 className="text-sm font-semibold">服务连接结算币种</h4>
          <p className="mt-0.5 text-xs text-muted-foreground">
            有两种原币报价时，按服务商实际结算币种选择；已有账单保留调用时的币种。
          </p>
        </div>
        <div className="divide-y">
          {providers
            .filter((provider) => provider.remote_capability)
            .map((provider) => (
              <div
                className="flex flex-wrap items-center justify-between gap-2 py-2 text-xs first:pt-0 last:pb-0"
                key={provider.id}
              >
                <span>
                  <span className="font-medium text-foreground">{provider.display_name}</span>
                  <span className="text-muted-foreground">
                    {" "}
                    · {String(provider.capabilities.billing_currency ?? "按模型原价")}
                  </span>
                </span>
                {canManage && provider.capabilities.billing_currency !== scope.currency ? (
                  <Button
                    disabled={binding.isPending}
                    onClick={() => binding.mutate(provider)}
                    size="xs"
                    type="button"
                    variant="outline"
                  >
                    设置为 {scope.currency}
                  </Button>
                ) : null}
              </div>
            ))}
        </div>
      </section>
      </>}

      <div className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h4 className="text-sm font-semibold">{scope.currency} 手动价格</h4>
            <p className="mt-0.5 text-xs text-muted-foreground">
              手动价格仅覆盖所选服务连接、币种、功能和计价条件，每日同步会保留。
            </p>
          </div>
          {canManage ? (
            <Button onClick={() => copy()} size="sm" type="button">
              <Plus className="size-3.5" />
              添加手动价格
            </Button>
          ) : null}
        </div>

        <QuerySection loadingLabel="正在加载手动价格…" query={manual}>
          {(items) =>
            items.length ? (
              <div className="grid gap-3 sm:grid-cols-2">
                {items.map((item) => {
                  const providerInfo = resolveProviderInfo(
                    item.provider_id,
                    activeProvidersMap,
                    historicalProviderNames,
                  );
                  return (
                    <section
                      className={cn(USAGE_CARD_CLASS, "min-w-0 space-y-2 p-4")}
                      key={item.id}
                    >
                      {item.provider_id === "*" ? (
                        <p className="text-xs text-amber-600 dark:text-amber-400">
                          该历史价格尚未绑定服务连接，暂不用于新调用。请编辑并选择具体连接。
                        </p>
                      ) : null}
                      <h5 className="break-all font-medium text-sm">{item.model_id}</h5>
                      <p
                        className="text-xs text-muted-foreground"
                        title={`${item.provider_id} / ${item.feature ?? "*"}`}
                      >
                        {providerInfo.name} · {formatFeatureLabel(item.feature ?? "*")} · v{item.version}
                      </p>
                      <p className="text-xs tabular-nums">
                        {translateUi("输入", "Input")} {formatRateMoney(item.input_per_million, item.currency)} / 输出{" "}
                        {formatRateMoney(item.output_per_million, item.currency)}（每百万 Tokens）
                      </p>
                      <p className="text-xs text-muted-foreground tabular-nums">
                        缓存读取{" "}
                        {formatRateMoney(
                          item.cached_input_per_million,
                          item.currency,
                        )}{" "}
                        / 写入{" "}
                        {formatRateMoney(
                          item.cache_write_per_million,
                          item.currency,
                        )}{" "}
                        / 单次 {formatRateMoney(item.fixed_per_call, item.currency)}
                      </p>
                      {item.cached_input_per_million === null ||
                      item.cache_write_per_million === null ? (
                        <p className="text-[11px] text-muted-foreground">
                          未配置对应费率的缓存用量将标为待核实。
                        </p>
                      ) : null}
                      {Object.entries(item.rates_by_unit ?? {}).map(([unit, rate]) => (
                        <p className="text-xs" key={unit}>
                          每 {unit}：{formatRateMoney(rate, item.currency)}
                        </p>
                      ))}
                      {Object.keys(item.conditions ?? {}).length > 0 ? (
                        <p className="break-all font-mono text-[11px] text-muted-foreground">
                          {JSON.stringify(item.conditions)}
                        </p>
                      ) : null}
                      {canManage ? (
                        <div className="flex gap-2 pt-1">
                          <Button
                            onClick={() =>
                              setDraft({
                                ...item,
                                conditions: Object.fromEntries(
                                  Object.entries(item.conditions ?? {}).filter(
                                    ([name]) => name !== "native_schema",
                                  ),
                                ),
                              })
                            }
                            size="xs"
                            type="button"
                            variant="outline"
                          >
                            {translateUi("编辑", "Edit")}
                          </Button>
                          <Button
                            disabled={remove.isPending}
                            onClick={() =>
                              confirm({
                                title: `删除手动价格「${item.model_id}」？`,
                                description: "删除后该模型将回退到价格目录或未定价状态。",
                                label: translateUi("确认删除", "Confirm deletion"),
                                destructive: true,
                                run: () => remove.mutate(item.id),
                              })
                            }
                            size="xs"
                            type="button"
                            variant="outline"
                          >
                            删除此价格
                          </Button>
                        </div>
                      ) : null}
                    </section>
                  );
                })}
              </div>
            ) : (
              <p className="text-xs text-muted-foreground">
                {translateUi("暂无", "None yet")} {scope.currency} 手动覆盖价格，默认按价格目录计价。
              </p>
            )
          }
        </QuerySection>
      </div>

      {!manualOnly && <div className="space-y-3">
        <ClearableSearchInput
          aria-label="搜索模型价格"
          onChange={(value) => {
            setSearch(value);
            setPage(0);
          }}
          placeholder="搜索供应商或模型"
          value={search}
        />
        <QuerySection loadingLabel="正在加载价格目录…" query={catalog}>
          {() => (
            <section className={cn(USAGE_CARD_CLASS, "overflow-x-auto")}>
              <table className="w-full min-w-[860px] text-left text-xs">
                <thead className="border-b bg-muted/35 text-muted-foreground">
                  <tr>
                    {[
                      "来源 / 供应商",
                      translateUi("模型", "Model"),
                      "输入 / 输出（每百万）",
                      "缓存读取 / 写入（每百万）",
                      "固定费用 / 单位价",
                      "计价条件",
                      "",
                    ].map((label, index) => (
                      <th className="p-3 font-medium" key={index}>
                        {label}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody className="divide-y">
                  {rows
                    .slice(page * CATALOG_PAGE_SIZE, (page + 1) * CATALOG_PAGE_SIZE)
                    .map((item) => (
                      <tr className="align-top hover:bg-muted/20" key={item.catalog_id}>
                        <td className="p-3">
                          {priceSource(item)}
                          <br />
                          {item.provider_key}
                          <br />
                          {item.source_url && <a
                            className="underline underline-offset-2"
                            href={item.source_url}
                            rel="noreferrer"
                            target="_blank"
                          >
                            原始来源
                          </a>}
                        </td>
                        <td className="max-w-56 break-all p-3 font-mono">{item.model_id}</td>
                        <td className="whitespace-nowrap p-3 font-mono tabular-nums">
                          {formatRateMoney(item.native_input_per_million, item.currency)}
                          <br />
                          {formatRateMoney(item.native_output_per_million, item.currency)}
                        </td>
                        <td className="whitespace-nowrap p-3 font-mono tabular-nums">
                          {formatRateMoney(
                            item.native_cached_input_per_million,
                            item.currency,
                          )}
                          {item.native_cached_input_per_million === null ? (
                            <span className="block font-sans text-[11px] text-muted-foreground">
                              未提供
                            </span>
                          ) : null}
                          <br />
                          {formatRateMoney(
                            item.native_cache_write_per_million,
                            item.currency,
                          )}
                          {item.native_cache_write_per_million === null ? (
                            <span className="block font-sans text-[11px] text-muted-foreground">
                              {item.conditions.cache_write_per_million_by_ttl ? "按时长分档" : "未提供"}
                            </span>
                          ) : null}
                        </td>
                        <td className="whitespace-nowrap p-3 tabular-nums">
                          每次 {formatRateMoney(item.native_fixed_per_call, item.currency)}
                          {Object.entries(item.rates_by_unit).map(([unit, rate]) => (
                            <p key={unit}>
                              每 {unit}：{formatRateMoney(rate, item.currency)}
                            </p>
                          ))}
                        </td>
                        <td className="max-w-60 break-all p-3 font-mono text-[11px] text-muted-foreground">
                          {item.conditions.peak_windows && Array.isArray(item.conditions.peak_windows) ? (
                            <span>{String(item.conditions.time_zone)} · 高峰 ×{String(item.conditions.peak_multiplier)}
                              <br />{item.conditions.peak_windows.join(" / ")}
                              {item.conditions.require_holiday_calendar === true && <><br />周一至周五，节假日除外</>}
                            </span>
                          ) : JSON.stringify(item.conditions)}
                        </td>
                        <td className="p-3">
                          {canManage ? (
                            <Button
                              onClick={() => copy(item)}
                              size="xs"
                              type="button"
                              variant="outline"
                            >
                              填入手动价格
                            </Button>
                          ) : null}
                        </td>
                      </tr>
                    ))}
                </tbody>
              </table>
            </section>
          )}
        </QuerySection>
        <Pagination
          onPageChange={(nextPage) => setPage(nextPage - 1)}
          page={page + 1}
          pageSize={CATALOG_PAGE_SIZE}
          total={rows.length}
        />
      </div>}

      <Dialog open={draft !== null} onOpenChange={(open) => !open && setDraft(null)}>
        <DialogContent className="max-h-[85vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>原币手动价格 · {scope.currency}</DialogTitle>
            <DialogDescription>
              币种由当前窗口固定。请输入该供应商实际公布的价格。
            </DialogDescription>
          </DialogHeader>
          {draft ? (
            <form
              className="grid gap-3"
              key={JSON.stringify(draft)}
              onSubmit={(event) => {
                event.preventDefault();
                save.mutate(new FormData(event.currentTarget));
              }}
            >
              <ScopeFields
                feature={draft.feature}
                historicalProviderNames={historicalProviderNames}
                modelId={draft.model_id}
                providerId={draft.provider_id}
                providers={providers}
                requiredProvider
              />
              <div className="grid gap-3 sm:grid-cols-2">
                <MoneyInput
                  label="输入 / 百万 Tokens"
                  name="input"
                  required
                  value={draft.input_per_million}
                />
                <MoneyInput
                  label="输出 / 百万 Tokens"
                  name="output"
                  required
                  value={draft.output_per_million}
                />
                <MoneyInput
                  label="缓存读取 / 百万（空白待核实）"
                  name="cached"
                  value={draft.cached_input_per_million}
                />
                <MoneyInput
                  label="缓存写入 / 百万（空白待核实）"
                  name="write"
                  value={draft.cache_write_per_million}
                />
                <MoneyInput
                  label="单次固定费用"
                  name="fixed"
                  value={draft.fixed_per_call}
                />
                <MoneyInput
                  label="Token 固定倍率（默认 1）"
                  name="token_multiplier"
                  value={String(draft.conditions?.token_multiplier ?? "")}
                />
              </div>
              <label className="grid gap-1 text-sm">
                计价条件
                <Textarea
                  className="font-mono text-xs"
                  defaultValue={JSON.stringify(Object.fromEntries(Object.entries(draft.conditions ?? {}).filter(([key]) => key !== "token_multiplier")), null, 2)}
                  name="conditions"
                  rows={3}
                />
              </label>
              <label className="grid gap-1 text-sm">
                非 Token 单位价格
                <Textarea
                  className="font-mono text-xs"
                  defaultValue={JSON.stringify(draft.rates_by_unit ?? {}, null, 2)}
                  name="rates_by_unit"
                  rows={2}
                />
              </label>
              <Button disabled={save.isPending} type="submit">
                保存此价格
              </Button>
            </form>
          ) : null}
        </DialogContent>
      </Dialog>
    </div>
  );
}
