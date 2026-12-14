import { tx as translateUi, useI18n as useUiLocale } from '@/lib/i18n'
import { useSettingsDirty } from '@/lib/settings-dirty';
import { AdvancedSettings, SettingsSection } from './settings-primitives';
import { useEffect, useMemo, useState, type FormEvent } from "react";
import { useMutation, useQuery, useQueryClient, type UseQueryResult } from "@tanstack/react-query";
import { CircleAlert, Plus, RefreshCcw, SquareCheck } from "lucide-react";
import { Link, useParams } from "react-router-dom";
import { toast } from '@/lib/notifications';

import {
  createEgressApproval,
  decideEgressApproval,
  listEgressApprovals,
} from "@/api/egress";
import {
  createBrowserProfile,
  deleteBrowserProfile,
  listBrowserProfiles,
  revokeBrowserProfile,
  updateBrowserProfileStorageState,
} from "@/api/browser-profiles";
import {
  getFetchUserPolicy,
  getWebFetchSettings,
  listFetchAuthorizations,
  updateFetchUserPolicy,
  updateWebFetchSettings,
} from "@/api/fetch-authorizations";
import { listSandboxNetAudit } from "@/api/sandbox-net";
import { ClearableSearchInput } from "@/components/shared/clearable-search-input";
import {
  SandboxEgressSwitch,
  UnifiedAllowlistEditor,
} from "@/components/shared/domain-allowlist-editor";
import {
  EmptyState,
  ErrorState,
  LoadingState,
  PageFrame,
  PageIntro,
  SectionHeading,
  StatePill,
  Surface,
} from "@/components/shared/page-elements";
import { Pagination } from "@/components/shared/pagination";
import { useActionConfirmation } from "@/components/shared/use-action-confirmation";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { useListSelection } from "@/lib/list-selection";
import { isNativeDesktop, useDesktopDeployment } from "@/lib/deployment-profile";
import { workspaceResourcePrefix } from "@/lib/query-keys";
import type { WebFetchChannel, WebFetchRuntimeSettings } from "@/types/fetch-authorization";
import type {
  EgressAuthorizationDecision,
  EgressAuthorizationRequest,
} from "@/types/egress";

const FETCH_CHANNEL_LABELS: Record<WebFetchChannel, string> = {
  sandbox: "沙箱隔离抓取",
  remote: "远程抓取 Provider",
  hosted: "Qwen 托管抓取",
};

const STATUS_FILTERS: Array<{ value: string; label: string }> = [
  { value: "", get label() { return translateUi("全部", "All") } },
  { value: "pending", get label() { return translateUi("待审批", "Awaiting approval") } },
  { value: "approved", get label() { return translateUi("已允许", "Allowed") } },
  { value: "denied", get label() { return translateUi("已拒绝", "Denied") } },
  { value: "expired", get label() { return translateUi("已过期", "Expired") } },
  { value: "consumed", label: "已消费" },
];

function formatTime(value: string | null | undefined): string {
  if (!value) return "—";
  return new Date(value).toLocaleString();
}

function DecisionButtons({
  request,
  onDecide,
  busy,
}: {
  request: EgressAuthorizationRequest;
  onDecide: (decision: EgressAuthorizationDecision) => void;
  busy: boolean;
}) {
  useUiLocale();
  if (request.status !== "pending") return null;
  return (
    <div className="flex flex-wrap items-center gap-2">
      <Button disabled={busy} onClick={() => onDecide("allow_once")} size="sm" variant="outline">
        {translateUi("允许一次", "Allow once")}
      </Button>
      <Button
        disabled={busy}
        onClick={() => onDecide("allow_always")}
        size="sm"
        title="写入工作区出站允许列表"
        variant="outline"
      >
        {translateUi("总是允许", "Always allow")}
      </Button>
      <Button disabled={busy} onClick={() => onDecide("deny")} size="sm" variant="outline">
        {translateUi("拒绝", "Deny")}
      </Button>
    </div>
  );
}

/** 网页抓取通道设置（工作区级：沙箱开关 + 通道优先级）。 */
function FetchChannelSettings({ nativeDesktop, settingsQuery }: {
  nativeDesktop: boolean;
  settingsQuery: UseQueryResult<WebFetchRuntimeSettings, Error>;
}) {
  useUiLocale();
  const queryClient = useQueryClient();
  const save = useMutation({
    mutationFn: updateWebFetchSettings,
    onSuccess: (next) => {
      toast.success("网页抓取设置已保存");
      queryClient.setQueryData(["fetch-authorization-settings"], next);
    },
    onError: (error) => toast.error(error.message),
  });
  const [sandboxEnabled, setSandboxEnabled] = useState(true);
  const [priority, setPriority] = useState<WebFetchChannel[]>([
    "sandbox",
    "remote",
    "hosted",
  ]);
  const data = settingsQuery.data;
  useEffect(() => {
    if (!data) return;
    setSandboxEnabled(data.sandbox_enabled);
    setPriority(data.priority);
  }, [data]);
  const dirty =
    !data ||
    data.sandbox_enabled !== sandboxEnabled ||
    JSON.stringify(data.priority) !== JSON.stringify(priority);
  const withRank = (channel: WebFetchChannel, rank: number) => {
    if (rank < 0) return priority;
    const others = priority.filter((item) => item !== channel);
    if (rank === 0) {
      if (others.length === 0) {
        toast.error("至少保留一个抓取通道");
        return priority;
      }
      return others;
    }
    const next = [...others];
    next.splice(Math.min(rank - 1, next.length), 0, channel);
    return next;
  };
  const effectiveLabel = data?.effective_channel === "native"
    ? translateUi("本机网络抓取", "Native host fetch")
    : data?.sandbox_effective && data.effective_channel === "sandbox"
    ? "沙箱隔离抓取"
    : data?.effective_channel === "remote"
      ? "远程抓取 Provider"
      : data?.effective_channel === "hosted"
        ? "Qwen 托管抓取"
        : "当前无可用抓取通道";
  if (settingsQuery.isPending) return <LoadingState label="正在读取抓取设置…" />;
  if (settingsQuery.isError) return <ErrorState message={settingsQuery.error.message} />;
  const channelSettings = (
    <div className="space-y-5">
      <div className="flex items-start justify-between gap-4">
        <div className="space-y-1">
          <p className="text-sm font-medium">沙箱隔离抓取</p>
          <p className="text-xs text-muted-foreground">
            优先在隔离容器中抓取网页，避免在主机进程解析不可信 HTML。
          </p>
          {data && !data.global_sandbox_gate ? (
            nativeDesktop ? (
              <p className="text-xs text-muted-foreground">
                本机抓取使用此电脑的网络，不需要开启沙箱抓取开关；该开关只影响 Docker/Web 部署的沙箱通道。
              </p>
            ) : (
              <p className="text-xs text-destructive" role="alert">
                全局沙箱抓取开关（LEARNGRAPH_SANDBOX_WEB_FETCH_ENABLED）已关闭。
              </p>
            )
          ) : null}
          {data && data.sandbox_enabled && data.global_sandbox_gate && data.allowlist_count === 0 && !data.allow_all ? (
            <p className="text-xs text-muted-foreground">
              尚未配置白名单域名，沙箱通道暂不可用。
            </p>
          ) : null}
          {data && data.sandbox_enabled && data.global_sandbox_gate && !data.egress_enabled ? (
            <p className="text-xs text-destructive" role="alert">
              沙箱网络出口（LEARNGRAPH_SANDBOX_EGRESS_ENABLED）已关闭。
            </p>
          ) : null}
          {data && data.sandbox_enabled && data.global_sandbox_gate && !data.image_available ? (
            <p className="text-xs text-destructive" role="alert">
              沙箱抓取镜像尚未就绪，请检查 Sandbox 运行时。
            </p>
          ) : null}
        </div>
        <Switch checked={sandboxEnabled} disabled={save.isPending} onCheckedChange={setSandboxEnabled} />
      </div>
      {data ? (
        <div className="flex flex-wrap gap-2">
          <StatePill
            label={data.sandbox_effective ? "沙箱抓取：就绪" : "沙箱抓取：未就绪"}
            status={data.sandbox_effective ? "healthy" : "warning"}
          />
          <StatePill
            label={data.remote_configured ? "远程 Provider：已配置" : "远程 Provider：未配置"}
            status={data.remote_configured ? "healthy" : "warning"}
          />
          <StatePill
            label={data.hosted_configured ? "Qwen 托管：已配置" : "Qwen 托管：未配置"}
            status={data.hosted_configured ? "healthy" : "warning"}
          />
        </div>
      ) : null}
      <div className="space-y-3">
        <p className="text-sm font-medium">抓取优先级（自上而下，不可用时自动回退）</p>
        {(["sandbox", "remote", "hosted"] as const).map((channel) => {
          const rank = priority.indexOf(channel) + 1;
          return (
            <div className="flex items-center justify-between gap-4 rounded-xl border border-muted bg-muted/20 px-4 py-3" key={channel}>
              <p className="text-sm font-medium">{FETCH_CHANNEL_LABELS[channel]}</p>
              <Select
                disabled={save.isPending}
                onValueChange={(value) => setPriority(withRank(channel, Number(value)))}
                value={String(rank)}
              >
                <SelectTrigger className="w-32">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="1">第 1 优先</SelectItem>
                  <SelectItem value="2">第 2 优先</SelectItem>
                  <SelectItem value="3">第 3 优先</SelectItem>
                  <SelectItem value="0">不启用</SelectItem>
                </SelectContent>
              </Select>
            </div>
          );
        })}
      </div>
      <div className="flex flex-wrap items-center justify-between gap-3 border-t pt-4">
        <StatePill
          label={`当前生效通道：${effectiveLabel}`}
          status={data?.effective_channel ? "healthy" : "failed"}
        />
        <Button disabled={!dirty || save.isPending} onClick={() => save.mutate({ sandbox_enabled: sandboxEnabled, priority })} size="sm">
          {save.isPending ? translateUi("保存中…", "Saving…") : "保存设置"}
        </Button>
      </div>
    </div>
  );
  if (!nativeDesktop || !data) return channelSettings;
  const nativeReady = data.native_effective === true && data.effective_channel === "native";
  const nativeStatusKnown = typeof data.native_effective === "boolean";
  const browserKnown = typeof data.native_browser_available === "boolean";
  const browserName = data.native_browser_name?.trim() || "Chrome / Edge";
  return (
    <div className="space-y-5">
      <section aria-label={translateUi("本机网页抓取", "Native web fetch")} className="space-y-3">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="space-y-1">
            <p className="text-sm font-medium">{translateUi("本机网络", "Host network")}</p>
            <p className="text-xs leading-5 text-muted-foreground">
              {translateUi("默认通过此电脑的网络抓取网页，遵循系统网络与代理设置。", "Web fetch uses this computer’s network and system proxy settings by default.")}
            </p>
          </div>
          <Button disabled={settingsQuery.isFetching} onClick={() => void settingsQuery.refetch()} size="sm" variant="outline">
            <RefreshCcw className="size-4" />
            {translateUi("刷新状态", "Refresh status")}
          </Button>
        </div>
        <div className="flex flex-wrap gap-2">
          <StatePill
            label={nativeReady
              ? translateUi("本机抓取：就绪", "Native fetch ready")
              : nativeStatusKnown
                ? translateUi("本机抓取：未就绪", "Native fetch unavailable")
                : translateUi("本机抓取状态待更新", "Native fetch status pending")}
            status={nativeReady ? "healthy" : "warning"}
          />
          <StatePill
            label={data.native_browser_available
              ? translateUi(`已检测到 ${browserName}`, `${browserName} detected`)
              : browserKnown
                ? translateUi("未检测到 Chrome / Edge", "Chrome / Edge not detected")
                : translateUi("浏览器状态待更新", "Browser status pending")}
            status={data.native_browser_available ? "healthy" : "warning"}
          />
          {nativeStatusKnown ? <StatePill
            label={data.allow_all
              ? translateUi("网络访问：不拦截", "Network access unrestricted")
              : translateUi("网络访问：按工作区策略", "Network access follows workspace policy")}
            status={data.allow_all ? "healthy" : "warning"}
          /> : null}
        </div>
        <p className="text-xs leading-5 text-muted-foreground">
          {!nativeStatusKnown
            ? translateUi("当前后端尚未返回本机抓取状态，请更新桌面运行时后刷新。", "Update the desktop runtime and refresh to retrieve native fetch status.")
            : !nativeReady
              ? translateUi("请刷新本机抓取状态，或重新打开桌面工作区。", "Refresh native fetch status or reopen the desktop workspace.")
            : data.native_browser_available
              ? translateUi("动态网页可使用检测到的浏览器加载。", "Dynamic pages can load using the detected browser.")
              : translateUi("基础网页抓取仍可使用；动态网页需要本机安装 Chrome 或 Edge，安装后刷新状态。", "Basic web fetch remains available. Install Chrome or Edge for dynamic pages, then refresh status.")}
        </p>
      </section>
      <AdvancedSettings
        title={translateUi("其他抓取通道", "Other fetch channels")}
        description={translateUi("管理沙箱、远程 Provider 与托管抓取的工作区偏好。本机通道由桌面运行时管理。", "Manage workspace preferences for sandbox, remote, and hosted fetch. The desktop runtime manages the native channel.")}
      >
        {channelSettings}
      </AdvancedSettings>
    </div>
  );
}

/** 出站审批：待审批队列 + 新建请求 + 历史记录。 */
function EgressApprovalQueue() {
  useUiLocale();
  const queryClient = useQueryClient();
  const { workspaceId = "" } = useParams();
  const [statusFilter, setStatusFilter] = useState("");
  const [search, setSearch] = useState("");
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(20);
  const [hostname, setHostname] = useState("");
  const [purpose, setPurpose] = useState("");
  const [batchBusy, setBatchBusy] = useState(false);
  const { confirm, dialog } = useActionConfirmation();
  useSettingsDirty("egress-request", Boolean(hostname.trim() || purpose.trim()));
  const queryPrefix = workspaceResourcePrefix(workspaceId, "egress-approvals");
  const approvals = useQuery({
    queryKey: [...queryPrefix, statusFilter],
    queryFn: () => listEgressApprovals({ status: statusFilter || undefined, limit: 100 }),
    enabled: Boolean(workspaceId),
  });
  const invalidate = async () => {
    await queryClient.invalidateQueries({ queryKey: queryPrefix });
  };
  const create = useMutation({
    mutationFn: () =>
      createEgressApproval({ hostname: hostname.trim(), purpose: purpose.trim() || undefined }),
    onError: (error) => toast.error(error.message),
    onSuccess: async (request) => {
      if (request.status === "approved") {
        toast.success("该主机在白名单内，已自动放行");
      } else {
        toast.success("已创建审批请求");
      }
      setHostname("");
      setPurpose("");
      await invalidate();
    },
  });
  const decide = useMutation({
    mutationFn: ({ id, decision }: { id: string; decision: EgressAuthorizationDecision }) =>
      decideEgressApproval(id, decision),
    onError: (error) => toast.error(error.message),
    onSuccess: async (result) => {
      toast.success(
        result.decision === "allow_once"
          ? "已允许本次访问"
          : result.decision === "allow_always"
            ? "已写入总是允许列表"
            : "已拒绝该主机",
      );
      await invalidate();
    },
  });
  function handleCreate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!hostname.trim()) {
      toast.error("请输入主机名");
      return;
    }
    create.mutate();
  }
  const items = approvals.data?.items ?? [];
  const filteredItems = useMemo(() => {
    const source = approvals.data?.items ?? [];
    const q = search.trim().toLocaleLowerCase();
    if (!q) return source;
    return source.filter((item) =>
      `${item.hostname} ${item.capability} ${item.requested_by}`
        .toLocaleLowerCase()
        .includes(q),
    );
  }, [approvals.data?.items, search]);
  const totalPages = Math.max(1, Math.ceil(filteredItems.length / pageSize));
  const safePage = Math.min(page, totalPages);
  const pagedItems = filteredItems.slice((safePage - 1) * pageSize, safePage * pageSize);
  const pendingPageIds = useMemo(
    () => pagedItems.filter((item) => item.status === "pending").map((item) => item.id),
    [pagedItems],
  );
  const selection = useListSelection(pendingPageIds);
  const selectedPending = useMemo(
    () => (approvals.data?.items ?? []).filter((item) => item.status === "pending" && selection.selectedIds.has(item.id)),
    [approvals.data?.items, selection.selectedIds],
  );

  async function runBatchDecision(decision: EgressAuthorizationDecision) {
    if (!selectedPending.length || batchBusy) return;
    setBatchBusy(true);
    try {
      const results = await Promise.allSettled(
        selectedPending.map((item) => decideEgressApproval(item.id, decision)),
      );
      const okIds: string[] = [];
      results.forEach((result, index) => {
        if (result.status === "fulfilled") okIds.push(selectedPending[index].id);
      });
      selection.removeIds(okIds);
      await invalidate();
      const label =
        decision === "allow_once"
          ? translateUi("允许一次", "Allow once")
          : decision === "allow_always"
            ? translateUi("总是允许", "Always allow")
            : translateUi("拒绝", "Deny");
      const failed = selectedPending.length - okIds.length;
      if (failed === 0) toast.success(`已${label} ${okIds.length} 条出站请求`);
      else if (okIds.length > 0) toast.warning(`已${label} ${okIds.length} 条，${failed} 条失败`);
      else toast.error(`批量${label}失败`);
    } finally {
      setBatchBusy(false);
    }
  }

  return (
    <div className="space-y-4">
      <Surface className="p-4">
        <SectionHeading title="新建审批请求" />
        <form className="mt-3 flex flex-wrap items-end gap-3" onSubmit={handleCreate}>
          <div className="min-w-52 flex-1">
            <Label htmlFor="egress-hostname">主机名</Label>
            <Input id="egress-hostname" onChange={(event) => setHostname(event.target.value)} placeholder="api.example.com" value={hostname} />
          </div>
          <div className="min-w-52 flex-1">
            <Label htmlFor="egress-purpose">用途（可选）</Label>
            <Input id="egress-purpose" onChange={(event) => setPurpose(event.target.value)} placeholder="如：拉取评测数据" value={purpose} />
          </div>
          <Button disabled={create.isPending} type="submit">
            <Plus className="size-4" />
            创建请求
          </Button>
        </form>
      </Surface>
      <Surface className="p-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <SectionHeading title="审批队列" />
          <div className="flex flex-wrap items-center gap-1.5">
            {STATUS_FILTERS.map((option) => (
              <Button
                key={option.value}
                className={statusFilter === option.value ? "bg-muted" : ""}
                onClick={() => {
                  setStatusFilter(option.value);
                  setPage(1);
                }}
                size="sm"
                type="button"
                variant="ghost"
              >
                {option.label}
              </Button>
            ))}
            {items.some((item) => item.status === "pending") ? (
              <Button
                aria-pressed={selection.multiSelect}
                disabled={batchBusy}
                onClick={selection.toggleMultiSelect}
                size="sm"
                type="button"
                variant={selection.multiSelect ? "secondary" : "outline"}
              >
                <SquareCheck className="size-4" />
                {selection.multiSelect ? translateUi("退出多选", "Exit selection") : translateUi("多选", "Select multiple")}
              </Button>
            ) : null}
          </div>
        </div>
        {items.length > 0 ? (
          <ClearableSearchInput
            aria-label="搜索审批队列"
            containerClassName="mt-3 max-w-sm"
            inputClassName="h-8 text-xs"
            onChange={(next) => {
              setSearch(next);
              setPage(1);
            }}
            placeholder="搜索主机名、能力或请求者…"
            value={search}
          />
        ) : null}
        {selection.multiSelect && pendingPageIds.length > 0 ? (
          <div
            aria-label="审批队列批量操作"
            className="mt-3 flex flex-wrap items-center gap-2 rounded-xl border bg-muted/25 px-3 py-2 text-xs"
            role="region"
          >
            <label className="flex items-center gap-2 text-sm">
              <Checkbox
                aria-label="全选本页待审批"
                checked={selection.visibleCheckboxState}
                disabled={batchBusy}
                onCheckedChange={(checked) => selection.toggleVisible(checked === true)}
              />
              全选本页待审批
            </label>
            <span className="tabular-nums text-muted-foreground">
              {translateUi("已选", "Selected ")} {selection.selectedCount} {translateUi("条", " items")}
            </span>
            <div className="ml-auto flex flex-wrap items-center gap-1.5">
              <Button
                disabled={batchBusy || !selectedPending.length}
                onClick={() => void runBatchDecision("allow_once")}
                size="xs"
                type="button"
                variant="outline"
              >
                {translateUi("允许一次", "Allow once")}
              </Button>
              <Button
                disabled={batchBusy || !selectedPending.length}
                onClick={() =>
                  confirm({
                    title: `总是允许选中的 ${selectedPending.length} 个主机？`,
                    description: "对应主机将加入总是允许列表，后续同域名出站将不再拦截。",
                    label: `总是允许 ${selectedPending.length} 项`,
                    run: () => void runBatchDecision("allow_always"),
                  })
                }
                size="xs"
                type="button"
                variant="outline"
              >
                {translateUi("总是允许", "Always allow")}
              </Button>
              <Button
                disabled={batchBusy || !selectedPending.length}
                onClick={() =>
                  confirm({
                    title: `拒绝选中的 ${selectedPending.length} 条审批请求？`,
                    description: "请求方此次出站访问将被拦截。",
                    label: `拒绝 ${selectedPending.length} 项`,
                    destructive: true,
                    run: () => void runBatchDecision("deny"),
                  })
                }
                size="xs"
                type="button"
                variant="destructive"
              >
                批量拒绝
              </Button>
            </div>
          </div>
        ) : null}
        {approvals.isPending ? (
          <LoadingState label="正在读取审批请求…" />
        ) : approvals.isError ? (
          <ErrorState message={approvals.error.message} onRetry={() => void approvals.refetch()} />
        ) : filteredItems.length === 0 ? (
          <EmptyState
            description={search.trim() ? "没有匹配的审批请求" : statusFilter ? "该状态下暂无审批请求" : "暂无审批请求。白名单内的主机会自动放行，不会出现在这里"}
            title="没有审批请求"
          />
        ) : (
          <>
            <ul className="mt-3 divide-y">
              {pagedItems.map((request) => (
                <li key={request.id} className={`flex flex-col gap-2 py-3 first:pt-1 last:pb-1 ${selection.multiSelect && selection.selectedIds.has(request.id) ? "rounded-md bg-primary/5 px-2" : ""}`}>
                  <div className="flex flex-wrap items-center gap-2">
                    {selection.multiSelect && request.status === "pending" ? (
                      <Checkbox
                        aria-label={`选择出站请求 ${request.hostname}`}
                        disabled={batchBusy}
                        {...selection.checkboxProps(request.id)}
                      />
                    ) : null}
                    <code className="text-sm font-semibold">{request.hostname}</code>
                    <StatePill status={request.status} />
                    {request.allow_always && <Badge variant="outline">{translateUi("总是允许", "Always allow")}</Badge>}
                    {request.decided_by === "system:allowlist" && <Badge variant="outline">白名单自动放行</Badge>}
                  </div>
                  <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground">
                    <span>能力：{request.capability}</span>
                    <span>请求者：{request.requested_by}</span>
                    <span>创建：{formatTime(request.created_at)}</span>
                    <span>过期：{formatTime(request.expires_at)}</span>
                  </div>
                  <DecisionButtons busy={decide.isPending || batchBusy} onDecide={(decision) => decide.mutate({ id: request.id, decision })} request={request} />
                </li>
              ))}
            </ul>
            {filteredItems.length > pageSize ? (
              <div className="mt-4 border-t pt-3">
                <Pagination
                  onPageChange={setPage}
                  onPageSizeChange={(size) => {
                    setPageSize(size);
                    setPage(1);
                  }}
                  page={safePage}
                  pageSize={pageSize}
                  total={filteredItems.length}
                />
              </div>
            ) : null}
          </>
        )}
      </Surface>
      {approvals.data && approvals.data.total > (approvals.data?.items.length ?? 0) && (
        <div className="flex items-center gap-2 text-xs text-muted-foreground">
          <CircleAlert className="size-3.5" />
          仅拉取最近 {approvals.data.items.length} 条（服务端共 {approvals.data.total} 条）
        </div>
      )}
      <div className="flex justify-end">
        <Button disabled={approvals.isFetching} onClick={() => void approvals.refetch()} size="sm" variant="ghost">
          <RefreshCcw className="size-4" />
          {translateUi("刷新", "Refresh")}
        </Button>
      </div>
      {dialog}
    </div>
  );
}

/** 我的个人白名单：聊天授权卡片「以后都允许」写入的域名（仅当前用户）。 */
function PersonalFetchAllowlist() {
  useUiLocale();
  const queryClient = useQueryClient();
  const { workspaceId = "" } = useParams();
  const queryKey = [
    ...workspaceResourcePrefix(workspaceId, "fetch-authorizations"),
    "user-policy",
  ];
  const policy = useQuery({
    queryKey,
    queryFn: getFetchUserPolicy,
    enabled: Boolean(workspaceId),
  });
  const update = useMutation({
    mutationFn: updateFetchUserPolicy,
    onSuccess: (next) => {
      queryClient.setQueryData(queryKey, next);
      toast.success("个人白名单已更新");
    },
    onError: (error) => toast.error(error.message),
  });
  const domains = policy.data?.allowed_domains ?? [];
  const remove = (domain: string) => {
    if (!policy.data) return;
    update.mutate({
      ...policy.data,
      allowed_domains: domains.filter((item) => item !== domain),
    });
  };
  if (policy.isPending) return <LoadingState label="正在读取个人白名单…" />;
  if (policy.isError) {
    return (
      <div className="flex items-center justify-between gap-3 text-sm text-destructive">
        <span>{policy.error.message || "个人白名单读取失败"}</span>
        <Button onClick={() => void policy.refetch()} size="sm" variant="outline">
          {translateUi("重试", "Retry")}
        </Button>
      </div>
    );
  }
  return (
    <div className="space-y-3">
      <p className="text-xs leading-5 text-muted-foreground">
        聊天授权卡片中选择「以后都允许」的域名写入这里，仅对当前用户生效；
        网页抓取判定时与工作区白名单、统一白名单取并集。在此删除即从个人白名单移除。
      </p>
      {domains.length ? (
        <div className="flex flex-wrap gap-2">
          {domains.map((domain) => (
            <Badge className="gap-1.5 py-1" key={domain} variant="secondary">
              {domain}
              <button
                aria-label={`从个人白名单移除 ${domain}`}
                className="text-muted-foreground hover:text-destructive"
                disabled={update.isPending}
                onClick={() => remove(domain)}
                type="button"
              >
                ×
              </button>
            </Badge>
          ))}
        </div>
      ) : (
        <p className="rounded-lg border border-dashed px-3 py-4 text-center text-sm text-muted-foreground">
          暂无个人白名单域名。在聊天授权卡片中选择「以后都允许」后，域名会出现在这里。
        </p>
      )}
    </div>
  );
}

const FETCH_STATUS_FILTERS: Array<{ value: string; label: string }> = [
  { value: "", get label() { return translateUi("全部", "All") } },
  { value: "pending", get label() { return translateUi("待审批", "Awaiting approval") } },
  { value: "approved", get label() { return translateUi("已允许", "Allowed") } },
  { value: "denied", get label() { return translateUi("已拒绝", "Denied") } },
];

const FETCH_STATUS_LABELS: Record<string, string> = {
  get pending() { return translateUi("待审批", "Awaiting approval") },
  get approved() { return translateUi("已允许", "Allowed") },
  get denied() { return translateUi("已拒绝", "Denied") },
};

function decisionLabel(decision: string | null): string | null {
  if (decision === "allow_once") return translateUi("允许一次", "Allow once");
  if (decision === "allow_always") return "已入个人白名单";
  if (decision === "deny") return translateUi("已拒绝", "Denied");
  return null;
}

/** 网页抓取审批记录：聊天内授权卡片的持久化历史（fetch_authorization_requests）。 */
function FetchApprovalHistory() {
  useUiLocale();
  const { workspaceId = "" } = useParams();
  const [statusFilter, setStatusFilter] = useState("");
  const [search, setSearch] = useState("");
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(20);
  const queryPrefix = workspaceResourcePrefix(workspaceId, "fetch-authorizations");
  const history = useQuery({
    queryKey: [...queryPrefix, "history", statusFilter],
    queryFn: () => listFetchAuthorizations({ status: statusFilter || undefined, limit: 100 }),
    enabled: Boolean(workspaceId),
  });
  const items = history.data?.items ?? [];
  const filteredItems = useMemo(() => {
    const source = history.data?.items ?? [];
    const q = search.trim().toLocaleLowerCase();
    if (!q) return source;
    return source.filter((item) =>
      `${item.hostname} ${item.requested_url ?? ""} ${item.requested_by}`
        .toLocaleLowerCase()
        .includes(q),
    );
  }, [history.data?.items, search]);
  const totalPages = Math.max(1, Math.ceil(filteredItems.length / pageSize));
  const safePage = Math.min(page, totalPages);
  const pagedItems = filteredItems.slice((safePage - 1) * pageSize, safePage * pageSize);
  return (
    <Surface className="p-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <SectionHeading
          description="聊天内网页抓取授权卡片的审批记录，持久化存储；「以后都允许」同时写入个人白名单。"
          title="网页抓取审批记录"
        />
        <div className="flex flex-wrap gap-1.5">
          {FETCH_STATUS_FILTERS.map((option) => (
            <Button
              key={option.value}
              className={statusFilter === option.value ? "bg-muted" : ""}
              onClick={() => {
                setStatusFilter(option.value);
                setPage(1);
              }}
              size="sm"
              type="button"
              variant="ghost"
            >
              {option.label}
            </Button>
          ))}
        </div>
      </div>
      {items.length > 0 ? (
        <ClearableSearchInput
          aria-label="搜索抓取审批记录"
          containerClassName="mt-3 max-w-sm"
          inputClassName="h-8 text-xs"
          onChange={(next) => {
            setSearch(next);
            setPage(1);
          }}
          placeholder="搜索域名、URL 或请求者…"
          value={search}
        />
      ) : null}
      {history.isPending ? (
        <LoadingState label="正在读取审批记录…" />
      ) : history.isError ? (
        <ErrorState message={history.error.message} onRetry={() => void history.refetch()} />
      ) : filteredItems.length === 0 ? (
        <EmptyState
          description={
            search.trim()
              ? "没有匹配的抓取审批记录"
              : statusFilter
                ? "该状态下暂无审批记录"
                : "暂无审批记录。聊天内抓取需要授权时会生成记录并持久化保存"
          }
          title="没有审批记录"
        />
      ) : (
        <>
          <ul className="mt-3 divide-y">
            {pagedItems.map((request) => {
              const decision = decisionLabel(request.decision);
              return (
                <li key={request.id} className="flex flex-col gap-2 py-3 first:pt-1 last:pb-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <code className="text-sm font-semibold">{request.hostname}</code>
                    <StatePill
                      label={FETCH_STATUS_LABELS[request.status] ?? request.status}
                      status={request.status}
                    />
                    {request.decision === "allow_always" && (
                      <Badge variant="outline">已入个人白名单</Badge>
                    )}
                  </div>
                  {request.requested_url && request.requested_url !== request.hostname && (
                    <p className="min-w-0 truncate text-xs text-muted-foreground">
                      {request.requested_url}
                    </p>
                  )}
                  <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground">
                    <span>请求者：{request.requested_by}</span>
                    <span>创建：{formatTime(request.created_at)}</span>
                    <span>
                      决定：
                      {request.decided_at
                        ? `${decision ?? request.decision ?? "—"} · ${formatTime(request.decided_at)}`
                        : "—"}
                    </span>
                  </div>
                </li>
              );
            })}
          </ul>
          {filteredItems.length > pageSize ? (
            <div className="mt-4 border-t pt-3">
              <Pagination
                onPageChange={setPage}
                onPageSizeChange={(size) => {
                  setPageSize(size);
                  setPage(1);
                }}
                page={safePage}
                pageSize={pageSize}
                total={filteredItems.length}
              />
            </div>
          ) : null}
        </>
      )}
      {history.data && history.data.total > items.length && (
        <div className="flex items-center gap-2 text-xs text-muted-foreground">
          <CircleAlert className="size-3.5" />
          仅显示前 {items.length} 条（共 {history.data.total} 条）
        </div>
      )}
      <div className="flex justify-end">
        <Button
          disabled={history.isFetching}
          onClick={() => void history.refetch()}
          size="sm"
          variant="ghost"
        >
          <RefreshCcw className="size-4" />
          {translateUi("刷新", "Refresh")}
        </Button>
      </div>
    </Surface>
  );
}

/** 前端沙箱联网审计：MagicCard / HTML 预览沙箱的免审批网络直连记录。 */
function SandboxNetAuditHistory() {
  useUiLocale();
  const { workspaceId = "" } = useParams();
  const queryPrefix = workspaceResourcePrefix(workspaceId, "sandbox-net-audit");
  const audit = useQuery({
    queryKey: [...queryPrefix, "history"],
    queryFn: () => listSandboxNetAudit({ limit: 100 }),
    enabled: Boolean(workspaceId),
  });
  const items = audit.data?.items ?? [];
  return (
    <Surface className="p-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <SectionHeading
          description="聊天内 MagicCard / HTML 预览沙箱发起的网络请求（免审批直连，仅记录目标与方法，不含查询参数与凭据）。"
          title="前端沙箱联网记录"
        />
      </div>
      {audit.isPending ? (
        <LoadingState label="正在读取联网记录…" />
      ) : audit.isError ? (
        <ErrorState message={audit.error.message} onRetry={() => void audit.refetch()} />
      ) : items.length === 0 ? (
        <EmptyState
          description="暂无联网记录。沙箱内代码发起 fetch 后会在这里留下只读记录。"
          title="没有联网记录"
        />
      ) : (
        <ul className="mt-3 divide-y">
          {items.map((entry) => {
            const details = entry.details ?? {};
            const target = typeof details.target === "string" ? details.target : "—";
            const method = typeof details.method === "string" ? details.method : "GET";
            const status = typeof details.status === "number" ? details.status : null;
            const size =
              typeof details.size_bytes === "number" ? `${details.size_bytes} B` : null;
            return (
              <li key={entry.id} className="flex flex-col gap-1.5 py-3 first:pt-1 last:pb-1">
                <div className="flex flex-wrap items-center gap-2">
                  <code className="text-sm font-semibold">{method}</code>
                  <code className="min-w-0 flex-1 truncate text-sm">{target}</code>
                  <StatePill
                    label={
                      entry.outcome === "denied"
                        ? "已拦截"
                        : status != null
                          ? status < 400
                            ? translateUi("成功", "Succeeded")
                            : status < 500
                              ? `错误 ${status}`
                              : `失败 ${status}`
                          : entry.outcome
                      }
                    status={
                      entry.outcome === "denied" || (status != null && status >= 400)
                        ? "danger"
                        : "healthy"
                    }
                  />
                </div>
                <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground">
                  <span>时间：{formatTime(entry.created_at)}</span>
                  {size ? <span>大小：{size}</span> : null}
                  {entry.outcome === "denied" && typeof details.reason === "string" ? (
                    <span>{translateUi("原因：", "Reason: ")}{details.reason}</span>
                  ) : null}
                </div>
              </li>
            );
          })}
        </ul>
      )}
      <div className="flex justify-end">
        <Button
          disabled={audit.isFetching}
          onClick={() => void audit.refetch()}
          size="sm"
          variant="ghost"
        >
          <RefreshCcw className="size-4" />
          {translateUi("刷新", "Refresh")}
        </Button>
      </div>
    </Surface>
  );
}

/**
 * 搜索与抓取：统一白名单（搜索 / 抓取 / 出站一层放行）+ 全放行开关 +
 * 网页抓取通道 + 出站审批。替代原「访问与审批」「Egress 审批」「搜索与研究」。
 */
function BrowserProfilesSection() {
  useUiLocale();
  const queryClient = useQueryClient();
  const profilesQuery = useQuery({
    queryKey: ["browser-profiles"],
    queryFn: listBrowserProfiles,
  });
  const [name, setName] = useState("");
  const [domainsText, setDomainsText] = useState("");
  const [storageStateText, setStorageStateText] = useState("");
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingStateText, setEditingStateText] = useState("");

  const invalidate = () => queryClient.invalidateQueries({ queryKey: ["browser-profiles"] });

  const createMutation = useMutation({
    mutationFn: () => {
      const domains = domainsText.split(/[\s,]+/).map((s) => s.trim()).filter(Boolean);
      let parsedState: Record<string, unknown> | undefined;
      if (storageStateText.trim()) {
        parsedState = JSON.parse(storageStateText) as Record<string, unknown>;
      }
      return createBrowserProfile({ name: name.trim(), allowed_domains: domains, storage_state: parsedState });
    },
    onSuccess: () => {
      setName("");
      setDomainsText("");
      setStorageStateText("");
      invalidate();
      toast.success("浏览器 Profile 已创建");
    },
    onError: (err) => toast.error(err instanceof Error ? err.message : "创建失败"),
  });

  const updateStateMutation = useMutation({
    mutationFn: ({ id, raw }: { id: string; raw: string }) =>
      updateBrowserProfileStorageState(id, JSON.parse(raw) as Record<string, unknown>),
    onSuccess: () => {
      setEditingId(null);
      setEditingStateText("");
      invalidate();
      toast.success("登录态已加密保存");
    },
    onError: (err) => toast.error(err instanceof Error ? err.message : "更新失败"),
  });

  const revokeMutation = useMutation({
    mutationFn: revokeBrowserProfile,
    onSuccess: () => {
      invalidate();
      toast.success("已撤销登录态授权");
    },
    onError: (err) => toast.error(err instanceof Error ? err.message : "撤销失败"),
  });

  const deleteMutation = useMutation({
    mutationFn: deleteBrowserProfile,
    onSuccess: () => {
      invalidate();
      toast.success("Profile 已删除");
    },
    onError: (err) => toast.error(err instanceof Error ? err.message : translateUi("删除失败", "Failed to delete")),
  });

  const items = profilesQuery.data?.items ?? [];
  return (
    <Surface className="space-y-5 p-5">
      <SectionHeading
        description="为需要登录的网站创建隔离的浏览器 Profile（加密保存 Playwright storage_state，严格限制绑定域名）。"
        title="登录态浏览器 Profile"
      />
      <div className="grid gap-3 md:grid-cols-2">
        <div className="space-y-1.5">
          <Label htmlFor="bp-name">Profile 名称</Label>
          <Input
            id="bp-name"
            placeholder="例如：Linux.do"
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="bp-domains">绑定域名（逗号或空格分隔）</Label>
          <Input
            id="bp-domains"
            placeholder="例如：linux.do"
            value={domainsText}
            onChange={(e) => setDomainsText(e.target.value)}
          />
        </div>
      </div>
      <div className="space-y-1.5">
        <Label htmlFor="bp-state">初始 Playwright storage_state JSON（可选）</Label>
        <textarea
          id="bp-state"
          className="min-h-20 w-full rounded-md border bg-background px-3 py-2 text-xs font-mono"
          placeholder='{"cookies": [...], "origins": [...]}'
          value={storageStateText}
          onChange={(e) => setStorageStateText(e.target.value)}
        />
      </div>
      <div className="flex justify-end">
        <Button
          size="sm"
          disabled={!name.trim() || !domainsText.trim() || createMutation.isPending}
          onClick={() => createMutation.mutate()}
        >
          <Plus className="mr-1.5 h-3.5 w-3.5" />
          {createMutation.isPending ? translateUi("创建中…", "Creating…") : "创建 Profile"}
        </Button>
      </div>
      {profilesQuery.isPending ? (
        <LoadingState label="正在读取浏览器 Profile…" />
      ) : items.length === 0 ? (
        <EmptyState description="创建后可在隔离浏览器中按需传入 profile_id 读取受限页面。" title="暂无浏览器 Profile" />
      ) : (
        <div className="space-y-3">
          {items.map((item) => (
            <div className="rounded-xl border border-muted bg-muted/20 p-4 space-y-3" key={item.id}>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="space-y-1">
                  <div className="flex items-center gap-2">
                    <span className="text-sm font-medium">{item.name}</span>
                    <Badge variant="outline" className="font-mono text-[11px]">{item.id}</Badge>
                  </div>
                  <p className="text-xs text-muted-foreground">
                    绑定域名：{item.allowed_domains.join(", ")} · Cookie 数：{item.cookie_count}
                  </p>
                </div>
                <div className="flex items-center gap-2">
                  <StatePill
                    label={item.has_session ? "已授权" : item.status === "revoked" ? "已撤销" : "未导入会话"}
                    status={item.has_session ? "healthy" : "warning"}
                  />
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => {
                      setEditingId(editingId === item.id ? null : item.id);
                      setEditingStateText("");
                    }}
                  >
                    导入会话
                  </Button>
                  {item.has_session ? (
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={revokeMutation.isPending}
                      onClick={() => revokeMutation.mutate(item.id)}
                    >
                      {translateUi("撤销", "Undo")}
                    </Button>
                  ) : null}
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={deleteMutation.isPending}
                    onClick={() => deleteMutation.mutate(item.id)}
                  >
                    {translateUi("删除", "Delete")}
                  </Button>
                </div>
              </div>
              {editingId === item.id ? (
                <div className="space-y-2 border-t pt-3">
                  <textarea
                    className="min-h-20 w-full rounded-md border bg-background px-3 py-2 text-xs font-mono"
                    placeholder='粘贴 Playwright storage_state JSON: {"cookies": [...], "origins": [...]}'
                    value={editingStateText}
                    onChange={(e) => setEditingStateText(e.target.value)}
                  />
                  <div className="flex justify-end gap-2">
                    <Button size="sm" variant="ghost" onClick={() => setEditingId(null)}>{translateUi("取消", "Cancel")}</Button>
                    <Button
                      size="sm"
                      disabled={!editingStateText.trim() || updateStateMutation.isPending}
                      onClick={() => updateStateMutation.mutate({ id: item.id, raw: editingStateText })}
                    >
                      加密保存
                    </Button>
                  </div>
                </div>
              ) : null}
            </div>
          ))}
        </div>
      )}
    </Surface>
  );
}

export function SearchFetchPage() {
  useUiLocale();
  const deployment = useDesktopDeployment();
  const settingsQuery = useQuery({
    queryKey: ["fetch-authorization-settings"],
    queryFn: getWebFetchSettings,
  });
  const nativeDesktop = isNativeDesktop(deployment.data) || settingsQuery.data?.native_effective === true;
  const { workspaceId = "" } = useParams();
  const egressPrefix = workspaceResourcePrefix(workspaceId, "egress-approvals");
  const pending = useQuery({
    queryKey: [...egressPrefix, "pending"],
    queryFn: () => listEgressApprovals({ status: "pending", limit: 100 }),
    enabled: Boolean(workspaceId),
  });
  const pendingItems = pending.data?.items ?? [];
  const accessPolicy = (
      <Surface className="space-y-5 p-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <SectionHeading
            description="一层白名单：白名单内域名，搜索、抓取与出站均不拦截、无需审批。"
            title="拦截策略"
          />
          <StatePill
            label={
              pending.isLoading
                ? translateUi("读取中…", "Loading…")
                : pendingItems.length
                  ? `${pendingItems.length} 条待审批`
                  : "无待审批"
            }
            status={pendingItems.length ? "warning" : "healthy"}
          />
        </div>
        <UnifiedAllowlistEditor />
        <div className="border-t pt-5">
          <SectionHeading
            description="聊天授权卡片中选择「以后都允许」写入的域名，仅对当前用户生效。"
            title="我的个人白名单"
          />
          <div className="mt-3">
            <PersonalFetchAllowlist />
          </div>
        </div>
      </Surface>
  );
  return (
    <PageFrame>
      <PageIntro
        description={nativeDesktop
          ? translateUi("管理本机网页抓取、浏览器与搜索服务。", "Manage native web fetch, browser capabilities, and search services.")
          : "统一管理搜索、网页抓取与沙箱出站的拦截策略与审批。"}
        eyebrow="Search, fetch & egress"
        title="搜索与抓取"
      />
      <SettingsSection title="搜索能力" description="搜索服务连接统一在模型与服务中管理。"><Button asChild variant="outline" size="sm"><Link to={`/w/${workspaceId}/settings/models?role=search`}>管理搜索服务连接</Link></Button></SettingsSection>
      {!nativeDesktop ? accessPolicy : null}
      <Surface className="space-y-5 p-5">
        <SectionHeading
          description="网页抓取走哪个通道（工作区级，对所有会话生效）。"
          title="网页抓取通道"
        />
        <FetchChannelSettings nativeDesktop={nativeDesktop} settingsQuery={settingsQuery} />
      </Surface>
      <BrowserProfilesSection />
      {!nativeDesktop ? <EgressApprovalQueue /> : null}
      <AdvancedSettings title="高级工具设置" description="沙箱联网控制、抓取审批历史与出站诊断">
        {nativeDesktop ? <>{accessPolicy}<EgressApprovalQueue /></> : null}
        <Surface className="space-y-5 p-5">
        <SectionHeading
          description="控制沙箱（Agent 代码执行环境）的出站网络。关闭时沙箱完全断网，仅能按白名单审批出网。"
          title="沙箱联网"
        />
        <SandboxEgressSwitch />
      </Surface><FetchApprovalHistory/><SandboxNetAuditHistory/></AdvancedSettings>
    </PageFrame>
  );
}
