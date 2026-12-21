import { getLocale as uiLocale } from '@/lib/i18n';
import { tx as translateUi, useI18n as useUiLocale } from '@/lib/i18n';
import { RefreshCcw } from "lucide-react";
import { LoadingState, StatePill } from "@/components/shared/page-elements";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import type { Provider, ProviderBalance } from "@/types/providers";

export function ProviderBalanceDialog({
  error,
  isPending,
  onClose,
  onRetry,
  result,
  target,
}: {
  error: Error | null;
  isPending: boolean;
  onClose: () => void;
  onRetry: () => void;
  result: ProviderBalance | undefined;
  target: Provider | null;
}) {
  useUiLocale();
  const visibleResult = result?.provider_id === target?.id ? result : undefined;
  const loading = isPending || (!error && !visibleResult);

  return (
    <Dialog onOpenChange={(open) => !open && onClose()} open={Boolean(target)}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>
            {visibleResult?.vendor_label
              ? `${visibleResult.vendor_label} 账户余额`
              : translateUi("账户余额", "Account balance")}
          </DialogTitle>
          <DialogDescription>
            {target?.display_name ?? "Provider"}
            {translateUi("。余额仅在你主动查询时从已配置的账户读取。", ". Balance is read from the configured account only when you request it.")}
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-4 py-1">
          {loading ? (
            <div className="py-3">
              <LoadingState label={translateUi("正在读取账户余额…", "Loading account balance…")} />
            </div>
          ) : error ? (
            <div className="rounded-xl border border-destructive/30 bg-destructive/5 p-4" role="alert">
              <p className="font-medium text-destructive">{translateUi("余额查询未完成", "Balance query incomplete")}</p>
              <p className="mt-1 text-sm leading-6 text-muted-foreground">
                {error.message}
              </p>
            </div>
          ) : visibleResult ? (
            <>
              <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border bg-muted/20 px-4 py-3">
                <StatePill
                  label={visibleResult.is_available ? translateUi("账户余额可用", "Balance available") : translateUi("账户余额不足", "Insufficient balance")}
                  status={visibleResult.is_available ? "healthy" : "failed"}
                />
                <p className="text-xs text-muted-foreground">
                  {translateUi("查询于", "Queried at ")} {formatProviderBalanceTimestamp(visibleResult.queried_at)}
                </p>
              </div>
              {visibleResult.usage_windows?.length ? (
                <div className="overflow-hidden rounded-xl border">
                  {visibleResult.usage_windows.map((usageWindow) => (
                    <section
                      className="border-b p-4 last:border-b-0"
                      key={usageWindow.label}
                    >
                      <div className="flex items-baseline justify-between gap-3">
                        <p className="text-sm font-medium">{usageWindow.label}</p>
                        <p className="font-mono text-sm font-semibold">
                          {translateUi("已用", "Used ")} {usageWindow.used_percent.toFixed(0)}%
                        </p>
                      </div>
                      <div className="mt-2 h-2 overflow-hidden rounded-full bg-muted">
                        <div
                          className={`h-full rounded-full ${
                            usageWindow.used_percent >= 90
                              ? "bg-destructive"
                              : "bg-primary"
                          }`}
                          style={{
                            width: `${Math.min(100, Math.max(0, usageWindow.used_percent))}%`,
                          }}
                        />
                      </div>
                      {usageWindow.resets_at ? (
                        <p className="mt-2 text-xs text-muted-foreground">
                          {translateUi("将于", "Scheduled for ")} {formatProviderBalanceTimestamp(usageWindow.resets_at)}{" "}
                          {translateUi("重置", "Reset")}
                        </p>
                      ) : null}
                    </section>
                  ))}
                </div>
              ) : null}
              {visibleResult.balance_infos.length ? (
                <div className="overflow-hidden rounded-xl border">
                  {visibleResult.balance_infos.map((balanceInfo) => (
                    <section
                      className="border-b p-4 last:border-b-0"
                      key={balanceInfo.currency}
                    >
                      <div className="flex items-baseline justify-between gap-3">
                        <p className="text-sm font-medium">{balanceInfo.currency}</p>
                        <p className="font-mono text-base font-semibold">
                          {formatProviderBalanceAmount(
                            balanceInfo.total_balance,
                            balanceInfo.currency,
                          )}
                        </p>
                      </div>
                      {balanceInfo.granted_balance !== null ||
                      balanceInfo.topped_up_balance !== null ? (
                        <dl className="mt-3 grid grid-cols-2 gap-x-5 gap-y-2 text-xs">
                          {balanceInfo.granted_balance !== null ? (
                            <div>
                              <dt className="text-muted-foreground">{translateUi("赠送余额", "Promotional balance")}</dt>
                              <dd className="mt-1 font-mono">
                                {formatProviderBalanceAmount(
                                  balanceInfo.granted_balance,
                                  balanceInfo.currency,
                                )}
                              </dd>
                            </div>
                          ) : null}
                          {balanceInfo.topped_up_balance !== null ? (
                            <div>
                              <dt className="text-muted-foreground">{translateUi("充值余额", "Paid balance")}</dt>
                              <dd className="mt-1 font-mono">
                                {formatProviderBalanceAmount(
                                  balanceInfo.topped_up_balance,
                                  balanceInfo.currency,
                                )}
                              </dd>
                            </div>
                          ) : null}
                        </dl>
                      ) : null}
                    </section>
                  ))}
                </div>
              ) : !visibleResult.usage_windows?.length ? (
                <p className="rounded-xl border border-dashed p-4 text-sm text-muted-foreground">
                  {translateUi("未返回可展示的币种余额。", "No currency balances were returned.")}
                </p>
              ) : null}
              {visibleResult.notice ? (
                <p className="rounded-xl border bg-muted/35 p-3 text-xs leading-5 text-muted-foreground">
                  {visibleResult.notice}
                </p>
              ) : null}
              <p className="text-xs leading-5 text-muted-foreground">
                {translateUi("结果不会写入 Provider 配置；关闭后如需更新，请再次主动查询。", "Results are not saved to provider settings. Query again to refresh them.")}
              </p>
            </>
          ) : null}
        </div>
        <DialogFooter>
          <Button onClick={onClose} type="button" variant="outline">
            {translateUi("关闭", "Close")}
          </Button>
          {!loading ? (
            <Button onClick={onRetry} type="button">
              <RefreshCcw className="size-4" />
              {error ? translateUi("重试查询", "Retry query") : translateUi("刷新余额", "Refresh balance")}
            </Button>
          ) : null}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function formatProviderBalanceAmount(amount: string, currency: "CNY" | "USD") {
  return `${currency === "CNY" ? "¥" : "$"}${amount}`;
}

function formatProviderBalanceTimestamp(value: string) {
  return new Intl.DateTimeFormat(uiLocale(), {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(new Date(value));
}
