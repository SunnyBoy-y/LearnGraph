import { tx as translateUi, useI18n as useUiLocale } from '@/lib/i18n';
import { useActionConfirmation } from "@/components/shared/use-action-confirmation";
import { ClearableSearchInput } from "@/components/shared/clearable-search-input";
import "./provider-settings-layout.css";
import { useAuth } from "@/features/auth/auth-context-value";
import { useListSelection } from "@/lib/list-selection";
import { currentWorkspaceQueryKey, workspaceQueryKey } from "@/lib/query-keys";
import { useEffect, useMemo, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Activity,
  Bot,
  Pencil,
  RefreshCcw,
  Settings2,
  SlidersHorizontal,
  Trash2,
  WalletCards,
} from "lucide-react";
import { toast } from '@/lib/notifications';
import deepseekMark from "@/assets/deepseek.svg";
import openAiMark from "@/assets/openai.svg";
import { brandIcon } from "@/lib/brand-icons";
import {
  createProvider,
  deleteProvider,
  discoverProviderModels,
  getProviderBalance,
  getHostBridgeStatus,
  getSecretStoreStatus,
  listProviderCatalog,
  listProviders,
  checkProviderConnectivity,
  rotateProviderSecret,
  updateProvider,
} from "@/api";
import { ErrorState, LoadingState, PageFrame, SectionHeading, StatePill, Surface } from "@/components/shared/page-elements";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogMedia,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { ChevronRight } from "lucide-react";
import {
  isAnthropicProvider,
  isOfficialDeepSeekProvider,
  providerBalanceQueryConfig,
  providerBalanceQueryLastResult,
  providerSupportsBalance,
  providerExtraHeaders,
} from "@/types/providers";
import {
  formatBalanceQuerySummary,
  persistCustomBalanceResult,
  relativeTimeLabel,
  runCustomBalanceQuery,
} from "@/lib/balance-query";
import { BalanceQueryConfigDialog, CustomBalanceDialog } from "./balance-query";
import { ImportProviderPopover } from "./provider-import-popover";
import { ProviderSub2Api } from "./provider-sub2api";
import type { Provider, ProviderModelsResponse, ProviderUpdateRequest, ProviderRole } from "@/types/providers";
import { ResidentAsrSection } from "./resident-asr-section";
import { Textarea } from "@/components/ui/textarea";
import { isRealtimeTranscriptionModel } from "@/lib/model-choices";
import { mergeProviderModelLists, persistedProviderModels, providerDefaultModelId } from "./provider-model-lists";
import {
  HostBridgeHint,
  ImageSearchBadges,
  SearchableModelSelect,
  AsrTestedModesBadge,
} from "./provider-controls";
import { providerRoleLabel, IMAGE_SEARCH_MODE_FILTERS } from "./provider-options";
import { ProviderBalanceDialog } from "./provider-balance-dialog";
import {
  isOfficialOpenAiProvider,
  providerQuickBrand,
  stringifyExtraHeaders,
  isValidWsUrl,
  isValidHttpUrl,
  invalidBaseUrlMessage,
  missingApiPathHint,
  parseExtraHeadersInput,
} from "./provider-presets";
import { ProviderDialog } from "./provider-dialog";
import { modelProtocolLabel, savedModelProtocol } from "./model-protocols";
import { ModelCapabilitiesDialog } from "./model-capabilities-dialog";
import { ACPAgentsSettings } from "./acp-agents-settings";
import { AdvancedSettings } from "./settings-primitives";

export { ModelCapabilitiesDialog } from "./model-capabilities-dialog";
export { ModelOverrideDialog } from "./model-override-dialog";

const PROVIDER_ROLE_ORDER: ProviderRole[] = [
  "model", "vision", "image_generation", "search", "image_search",
  "fetch", "transcription", "tts", "embedding", "memory",
];

export function ProvidersPage({ embedded = false }: { embedded?: boolean } = {}) {
  const { workspaceId } = useAuth();
  return <ProvidersPageForm key={workspaceId} embedded={embedded}/>;
}
function ProvidersPageForm({ embedded }: { embedded: boolean }) {
  useUiLocale();
  const frameClass = embedded ? "max-w-none px-0 pb-0 pt-0 sm:px-0 lg:pt-0" : undefined;
  const queryClient = useQueryClient();
  const providerWorkspaceId = String(currentWorkspaceQueryKey()[1]);
  const [searchParams, setSearchParams] = useSearchParams();
  const roleParam = searchParams.get("role");
  const initialRoleFilter: ProviderRole =
    roleParam && PROVIDER_ROLE_ORDER.includes(roleParam as ProviderRole)
      ? (roleParam as ProviderRole)
      : "model";
  const [roleFilter, setRoleFilter] = useState<ProviderRole>(initialRoleFilter);
  useEffect(() => {
    if (roleParam && PROVIDER_ROLE_ORDER.includes(roleParam as ProviderRole) && roleParam !== roleFilter) {
      setRoleFilter(roleParam as ProviderRole);
    }
  }, [roleParam, roleFilter]);
  const [providerSearch, setProviderSearch] = useState("");
  // 文搜图/图搜图 tab 内的能力筛选：all | text(文搜图) | image(图搜图) | both(都支持)
  const [imageModeFilter, setImageModeFilter] = useState<
    "all" | "text" | "image" | "both"
  >("all");
  const providers = useQuery({
    queryKey: workspaceQueryKey(providerWorkspaceId, "providers"),
    queryFn: listProviders,
  });
  const providerCatalog = useQuery({
    queryKey: ["provider-catalog"],
    queryFn: listProviderCatalog,
  });
  const secretStore = useQuery({
    queryKey: ["provider-secret-store"],
    queryFn: getSecretStoreStatus,
  });
  // 整体 Docker 部署下，本机模型服务需经宿主机 Host Service Bridge 转发。
  // 状态端点返回 bridge 可达性/token 就绪/是否存在依赖 bridge 的本地 provider，
  // 以及可直接展示的操作指引（guidance）。
  const hostBridge = useQuery({
    queryKey: ["provider-host-bridge-status"],
    queryFn: getHostBridgeStatus,
    staleTime: 30_000,
  });
  const [secretTarget, setSecretTarget] = useState<Provider | null>(null);
  const [secretValue, setSecretValue] = useState("");
  const [endpointTarget, setEndpointTarget] = useState<Provider | null>(null);
  const [endpointValue, setEndpointValue] = useState("");
  const [headersTarget, setHeadersTarget] = useState<Provider | null>(null);
  const [headersValue, setHeadersValue] = useState("");
  const [deleteTarget, setDeleteTarget] = useState<Provider | null>(null);
  const [balanceTarget, setBalanceTarget] = useState<Provider | null>(null);
  const [customBalanceTarget, setCustomBalanceTarget] =
    useState<Provider | null>(null);
  const [balanceQueryTarget, setBalanceQueryTarget] =
    useState<Provider | null>(null);
  const [models, setModels] = useState<Record<string, ProviderModelsResponse>>(
    {},
  );
  const [defaultModels, setDefaultModels] = useState<Record<string, string>>(
    {},
  );
  const [realtimeTranscriptionModels, setRealtimeTranscriptionModels] = useState<
    Record<string, string>
  >({});
  const [capabilityTarget, setCapabilityTarget] = useState<{
    provider: Provider;
    modelId: string;
  } | null>(null);
  useEffect(() => {
    if (!capabilityTarget) return;
    const latest = providers.data?.find((item) => item.id === capabilityTarget.provider.id);
    if (latest && latest !== capabilityTarget.provider) {
      setCapabilityTarget((current) => current && current.provider.id === latest.id ? { ...current, provider: latest } : current);
    }
  }, [providers.data, capabilityTarget]);

  const probe = useMutation({
    mutationFn: checkProviderConnectivity,
    onSuccess: ({ status, discovered_model_count: count }) => {
      if (status === "empty" || count === 0) {
        toast.warning(translateUi("模型目录为空，请核对地址和账号权限", "Empty model catalog. Check the URL and account access."));
      } else if (status === "healthy" && count !== undefined) {
        toast.success(translateUi(`目录可达，发现 ${count} 个模型，尚未验证生成`, `Catalog reachable. ${count} models found. Generation untested.`));
      } else if (status === "healthy" || status === "healthy_local") {
        toast.success(translateUi("连接检查通过", "Connection check passed"));
      } else {
        toast.warning(translateUi("尚未验证可用性，请核对连接及启用的模型", "Unverified. Check the connection and enabled models."));
      }
    },
    onError: (error) => toast.error(error),
  });
  const balance = useMutation({
    mutationFn: getProviderBalance,
    onError: (error) => toast.error(error),
  });
  const customBalance = useMutation({
    mutationFn: async (provider: Provider) => {
      const config = providerBalanceQueryConfig(provider);
      if (!config?.enabled) throw new Error(translateUi("尚未启用自定义余额查询", "Custom balance queries are not enabled"));
      const outcome = await runCustomBalanceQuery(provider.id, config);
      try {
        await persistCustomBalanceResult(outcome);
        void queryClient.invalidateQueries({ predicate: query => query.queryKey[0] === "providers" || (query.queryKey[0] === "workspace" && query.queryKey[1] === providerWorkspaceId && query.queryKey[2] === "providers") });
      } catch {
        // 缓存写入失败不影响本次查询结果展示。
      }
      return outcome;
    },
    onError: (error) => toast.error(error),
  });
  // Automatic remote balance requests are owned by the durable backend worker.
  const discover = useMutation({
    mutationFn: (providerId: string) => discoverProviderModels(providerId),
    onSuccess: (result) => {
      queryClient.setQueryData(
        workspaceQueryKey(providerWorkspaceId, "provider-models", result.provider_id), result,
      );
      setModels((current) => ({ ...current, [result.provider_id]: result }));
      if (result.warnings?.length) {
        toast.warning(
          `已发现 ${result.models.length} 个模型，其中 ${result.warnings.length} 个模型未提供上下文长度，已采用默认值，可在模型设置中调整`,
        );
      } else {
        toast.success(`已发现 ${result.models.length} 个模型`);
      }
      const configuredProvider = providers.data?.find(
        (provider) => provider.id === result.provider_id,
      );
      const configuredProviderRole = providerCatalog.data?.find(
        (item) => item.provider_type === configuredProvider?.provider_type,
      )?.role;
      const configuredModel =
        configuredProviderRole === "image_generation"
          ? configuredProvider?.capabilities.default_image_generation_model_id
          : configuredProviderRole === "transcription"
            ? configuredProvider?.capabilities.default_transcription_model_id
            : configuredProviderRole === "vision"
              ? configuredProvider?.capabilities.default_vision_model_id
                ?? configuredProvider?.capabilities.default_model
                : configuredProviderRole === "embedding"
                  ? configuredProvider?.capabilities.default_embedding_model_id
                    ?? configuredProvider?.capabilities.default_model
                  : configuredProvider?.capabilities.default_model;
      const fallbackModel =
        configuredProviderRole === "transcription"
          ? result.models.find(
              (model) => model.enabled !== false && !isRealtimeTranscriptionModel(model.id),
            )?.id
          : result.models.find((model) => model.enabled !== false)?.id;
      setDefaultModels((current) =>
        current[result.provider_id] ||
        (typeof configuredModel === "string" && configuredModel.trim()) ||
        !fallbackModel
          ? current
          : { ...current, [result.provider_id]: fallbackModel },
      );
      if (configuredProviderRole === "transcription") {
        const configuredRealtime =
          configuredProvider?.capabilities
            .default_realtime_transcription_model_id;
        const realtimeFallback = result.models.find(
          (model) => model.enabled !== false && isRealtimeTranscriptionModel(model.id),
        )?.id;
        setRealtimeTranscriptionModels((current) =>
          current[result.provider_id] ||
          (typeof configuredRealtime === "string" &&
            configuredRealtime.trim()) ||
          !realtimeFallback
            ? current
            : {
                ...current,
                [result.provider_id]: realtimeFallback,
              },
        );
      }
      void queryClient.invalidateQueries({ predicate: query => query.queryKey[0] === "providers" || (query.queryKey[0] === "workspace" && query.queryKey[1] === providerWorkspaceId && query.queryKey[2] === "providers") });
    },
    onError: (error) => toast.error(error),
  });
  const create = useMutation({
    mutationFn: (payload: Parameters<typeof createProvider>[0]) => createProvider(payload, { headers: { 'X-Workspace-ID': providerWorkspaceId } }),
    onSuccess: (provider) => {
      if (provider.enabled && provider.status === "healthy") {
        toast.success(translateUi("Provider 探测健康，已自动启用", "Provider is healthy and was enabled automatically"));
      } else if (provider.status === "probe_failed") {
        toast.warning(translateUi("Provider 已保存，但自动健康探测未通过", "Provider saved, but its health check failed"));
      } else {
        toast.success(translateUi("Provider 元数据已创建", "Provider metadata created"));
      }
      void queryClient.invalidateQueries({ predicate: query => query.queryKey[0] === "providers" || (query.queryKey[0] === "workspace" && query.queryKey[1] === providerWorkspaceId && query.queryKey[2] === "providers") });
    },
    onError: (error) => toast.error(error),
  });
  const update = useMutation({
    mutationFn: ({ id, ...changes }: ProviderUpdateRequest & { id: string }) =>
      updateProvider(id, changes),
    onSuccess: (provider, variables) => {
      const modelChanged = Object.entries(variables).some(([key, value]) => key.startsWith("default_") && value !== undefined);
      toast.success(modelChanged ? translateUi("默认模型已保存", "Default model saved") : variables.provider_priority !== undefined ? translateUi("优先级已保存", "Priority saved") : provider.enabled ? translateUi("供应商已启用", "Provider enabled") : translateUi("供应商已停用", "Provider disabled"));
      void queryClient.invalidateQueries({ predicate: query => query.queryKey[0] === "providers" || (query.queryKey[0] === "workspace" && query.queryKey[1] === providerWorkspaceId && query.queryKey[2] === "providers") });
    },
    onError: (error, variables) => {
      setDefaultModels((current) => { const next = { ...current }; delete next[variables.id]; return next; });
      toast.error(error);
    },
  });
  // ASR/转写通道「已测试支持模式」标注保存（tested_modes / untested_modes）。
  const updateTestedModes = useMutation({
    mutationFn: ({
      id,
      enabled,
      tested_modes,
      untested_modes,
    }: {
      id: string;
      enabled: boolean;
      tested_modes: string[];
      untested_modes: string[];
    }) => updateProvider(id, { enabled, tested_modes, untested_modes }),
    onSuccess: () => {
      toast.success(translateUi("转写通道测试标注已更新", "Transcription test status updated"));
      void queryClient.invalidateQueries({ predicate: query => query.queryKey[0] === "providers" || (query.queryKey[0] === "workspace" && query.queryKey[1] === providerWorkspaceId && query.queryKey[2] === "providers") });
    },
    onError: (error) => toast.error(error),
  });
  const updateEndpoint = useMutation({
    mutationFn: ({ id, baseUrl }: { id: string; baseUrl: string }) =>
      updateProvider(id, { base_url: baseUrl.trim() || null }),
    onSuccess: () => {
      setEndpointTarget(null);
      toast.success(translateUi("Provider Base URL 已更新", "Provider base URL updated"));
      void queryClient.invalidateQueries({ predicate: query => query.queryKey[0] === "providers" || (query.queryKey[0] === "workspace" && query.queryKey[1] === providerWorkspaceId && query.queryKey[2] === "providers") });
    },
    onError: (error) => toast.error(error),
  });
  const updateHeaders = useMutation({
    mutationFn: ({
      id,
      extraHeaders,
    }: {
      id: string;
      extraHeaders: Record<string, string>;
    }) => updateProvider(id, { extra_headers: extraHeaders }),
    onSuccess: () => {
      setHeadersTarget(null);
      setHeadersValue("");
      toast.success(translateUi("自定义请求头已更新", "Custom headers updated"));
      void queryClient.invalidateQueries({ predicate: query => query.queryKey[0] === "providers" || (query.queryKey[0] === "workspace" && query.queryKey[1] === providerWorkspaceId && query.queryKey[2] === "providers") });
    },
    onError: (error) => toast.error(error),
  });
  const rotateSecret = useMutation({
    mutationFn: ({ id, apiKey }: { id: string; apiKey: string }) =>
      rotateProviderSecret(id, apiKey),
    onSuccess: () => {
      setSecretTarget(null);
      setSecretValue("");
      toast.success(translateUi("Provider Secret 已轮换", "Provider secret rotated"));
      void queryClient.invalidateQueries({ predicate: query => query.queryKey[0] === "providers" || (query.queryKey[0] === "workspace" && query.queryKey[1] === providerWorkspaceId && query.queryKey[2] === "providers") });
    },
    onError: (error) => toast.error(error),
  });
  const remove = useMutation({
    mutationFn: deleteProvider,
    onSuccess: (_data, deletedId) => {
      setDeleteTarget(null);
      providerSelection.removeIds([deletedId]);
      setExpandedProviderIds((current) => {
        if (!current.has(deletedId)) return current;
        const next = new Set(current);
        next.delete(deletedId);
        return next;
      });
      toast.success(translateUi("Provider 实例已删除", "Provider deleted"));
      void queryClient.invalidateQueries({ predicate: query => query.queryKey[0] === "providers" || (query.queryKey[0] === "workspace" && query.queryKey[1] === providerWorkspaceId && query.queryKey[2] === "providers") });
    },
    onError: (error) => toast.error(error),
  });
  const { confirm: confirmProviderBatch, dialog: providerConfirmDialog } = useActionConfirmation();
  const [batchProviderBusy, setBatchProviderBusy] = useState(false);
  const [expandedProviderIds, setExpandedProviderIds] = useState<Set<string>>(
    () => new Set(),
  );
  const toggleProviderExpanded = (providerId: string) => {
    setExpandedProviderIds((current) => {
      const next = new Set(current);
      if (next.has(providerId)) next.delete(providerId);
      else next.add(providerId);
      return next;
    });
  };
  const catalogByType = useMemo(
    () => new Map((providerCatalog.data ?? []).map((item) => [item.provider_type, item])),
    [providerCatalog.data],
  );
  const filteredProviders = useMemo(
    () =>
      (providers.data ?? []).filter((provider) => {
        const search = providerSearch.trim().toLowerCase();
        if (
          search &&
          !`${provider.display_name} ${provider.base_url ?? ""} ${provider.provider_type}`
            .toLowerCase()
            .includes(search)
        ) {
          return false;
        }
        const providerRole = catalogByType.get(provider.provider_type)?.role;
        if (providerRole !== roleFilter) return false;
        if (roleFilter === "image_search" && imageModeFilter !== "all") {
          const modes =
            catalogByType.get(provider.provider_type)?.image_search_modes ?? [];
          if (imageModeFilter === "both") {
            if (!(modes.includes("text") && modes.includes("image"))) return false;
          } else if (!modes.includes(imageModeFilter)) {
            return false;
          }
        }
        return true;
      }),
    [catalogByType, imageModeFilter, providerSearch, providers.data, roleFilter],
  );
  const providerSelection = useListSelection(
    useMemo(() => filteredProviders.map((provider) => provider.id), [filteredProviders]),
    { alwaysActive: true },
  );
  const providerSelectionPrune = providerSelection.prune;
  useEffect(() => {
    if (!providers.data) return;
    const validIds = new Set(providers.data.map((provider) => provider.id));
    providerSelectionPrune(validIds);
    setExpandedProviderIds((current) => {
      let changed = false;
      const next = new Set<string>();
      for (const id of current) {
        if (validIds.has(id)) next.add(id);
        else changed = true;
      }
      return changed ? next : current;
    });
  }, [providerSelectionPrune, providers.data]);
  const selectedProviders = useMemo(
    () => (providers.data ?? []).filter((provider) => providerSelection.selectedIds.has(provider.id)),
    [providerSelection.selectedIds, providers.data],
  );

  if (providers.isPending)
    return (
      <PageFrame className={frameClass}>
        <LoadingState />
      </PageFrame>
    );
  if (providers.isError)
    return (
      <PageFrame className={frameClass}>
        <ErrorState message={providers.error.message} />
      </PageFrame>
    );
  // Prefer catalog roles so tabs stay stable even when a role has no instances yet.
  const catalogRoles = [
    ...new Set(
      (providerCatalog.data ?? [])
        .filter((item) => item.create_allowed || item.role)
        .map((item) => item.role),
    ),
  ] as ProviderRole[];
  const availableRoles = [...new Set([
    ...PROVIDER_ROLE_ORDER,
    ...(catalogRoles.length ? catalogRoles : providers.data.flatMap((provider) => {
      const role = catalogByType.get(provider.provider_type)?.role;
      return role ? [role] : [];
    })),
  ])].sort(
    (a, b) =>
      (PROVIDER_ROLE_ORDER.indexOf(a) === -1 ? 99 : PROVIDER_ROLE_ORDER.indexOf(a)) -
      (PROVIDER_ROLE_ORDER.indexOf(b) === -1 ? 99 : PROVIDER_ROLE_ORDER.indexOf(b)),
  );

  async function runProviderBatch(
    mode: "enable" | "disable" | "delete",
    targets: Provider[],
  ) {
    if (!targets.length || batchProviderBusy) return;
    setBatchProviderBusy(true);
    try {
      const results = await Promise.allSettled(
        targets.map((provider) =>
          mode === "delete"
            ? deleteProvider(provider.id)
            : updateProvider(provider.id, { enabled: mode === "enable" }),
        ),
      );
      const okIds: string[] = [];
      results.forEach((result, index) => {
        if (result.status === "fulfilled") okIds.push(targets[index].id);
      });
      if (mode === "delete") {
        providerSelection.removeIds(okIds);
        setExpandedProviderIds((current) => {
          let changed = false;
          const next = new Set(current);
          for (const id of okIds) {
            if (next.delete(id)) changed = true;
          }
          return changed ? next : current;
        });
      }
      void queryClient.invalidateQueries({
        predicate: (query) =>
          query.queryKey[0] === "providers" ||
          (query.queryKey[0] === "workspace" &&
            query.queryKey[1] === providerWorkspaceId &&
            query.queryKey[2] === "providers"),
      });
      const label = mode === "enable" ? translateUi("启用", "Enable") : mode === "disable" ? translateUi("停用", "Disable") : translateUi("删除", "Delete");
      const failed = targets.length - okIds.length;
      if (failed === 0) toast.success(`已${label} ${okIds.length} 个供应商`);
      else if (okIds.length > 0) toast.warning(`已${label} ${okIds.length} 个供应商，${failed} 个失败`);
      else toast.error(`批量${label}失败`);
    } finally {
      setBatchProviderBusy(false);
    }
  }
  return (
    <PageFrame className={frameClass}>
      <div className="flex justify-end">
          <div className="flex flex-wrap gap-2">
            <ProviderDialog
              busy={create.isPending}
              catalog={providerCatalog.data ?? []}
              catalogError={
                providerCatalog.isError ? providerCatalog.error.message : undefined
              }
              catalogPending={providerCatalog.isPending}
              existingNames={providers.data?.map((provider) => provider.display_name)}
              initialRole={roleFilter}
              onCreate={async (payload) => {
                const provider = await create.mutateAsync(payload);
                const role = catalogByType.get(provider.provider_type)?.role;
                if (role && ["model", "vision", "embedding"].includes(role)) {
                  setCapabilityTarget({ provider, modelId: providerDefaultModelId(provider) });
                }
                return provider;
              }}
              secretStoreAvailable={
                !secretStore.isPending && Boolean(secretStore.data?.available)
              }
            />
            <ImportProviderPopover />
          </div>
      </div>
      <HostBridgeHint status={hostBridge.data} />
      {roleFilter === "transcription" ? (
        <ResidentAsrSection
          catalog={providerCatalog.data ?? []}
          providers={providers.data ?? []}
          providersPending={providers.isPending}
          secretStoreAvailable={
            !secretStore.isPending && Boolean(secretStore.data?.available)
          }
        />
      ) : null}
      <Surface className="overflow-hidden">
        <div className="provider-list-heading border-b p-5">
          <SectionHeading title={translateUi("已配置连接", "Configured connections")} />
          <ClearableSearchInput
            aria-label={translateUi("搜索供应商", "Search providers")}
            containerClassName="w-full min-[721px]:w-64 lg:w-72"
            onChange={setProviderSearch}
            placeholder={translateUi("搜索名称、地址或协议…", "Search name, URL or protocol…")}
            value={providerSearch}
          />
        </div>
        <div className="border-b px-5 py-3">
          <div
            className="provider-role-switch"
            role="tablist"
            aria-label={translateUi("连接分类", "Connection category")}
          >
            {availableRoles.map((role) => (
              <button
                aria-selected={roleFilter === role}
                key={role}
                onClick={() => {
                  if (roleFilter !== role) {
                    setRoleFilter(role);
                    providerSelection.clear();
                    if (searchParams.has("role")) {
                      const next = new URLSearchParams(searchParams);
                      next.set("role", role);
                      setSearchParams(next, { replace: true });
                    }
                  }
                }}
                role="tab"
                type="button"
              >
                {providerRoleLabel(role)}
              </button>
            ))}
          </div>
        </div>
        {roleFilter === "model" ? (
          <div className="border-b px-5">
            <AdvancedSettings
              title={translateUi("ACP 接入", "ACP connections")}
              description={translateUi("连接本机代理，统一在对话模型选择器中使用其模型。", "Connect local agents and use their models in the conversation model picker.")}
            >
              <ACPAgentsSettings embedded />
            </AdvancedSettings>
          </div>
        ) : null}
        {roleFilter === "image_search" ? (
          <div className="border-b px-5 py-3">
            <p className="mb-2 text-xs font-medium text-muted-foreground">
              {translateUi("能力筛选", "Filter capabilities")}
            </p>
            <div className="flex flex-wrap gap-2">
              {IMAGE_SEARCH_MODE_FILTERS.map((option) => (
                <button
                  aria-pressed={imageModeFilter === option.value}
                  className={`rounded-full border px-3 py-1.5 text-xs font-medium transition-colors ${
                    imageModeFilter === option.value
                      ? "border-primary bg-primary text-primary-foreground"
                      : "border-border bg-background text-muted-foreground hover:border-primary/40 hover:text-foreground"
                  }`}
                  key={option.value}
                  onClick={() => setImageModeFilter(option.value)}
                  type="button"
                >
                  {option.label}
                </button>
              ))}
            </div>
          </div>
        ) : null}
        <div
          aria-label={translateUi("连接列表工具栏", "Connection list toolbar")}
          className="flex h-11 items-center justify-between gap-2 border-b bg-muted/15 px-5 text-xs"
          role="region"
        >
          <div className="flex min-w-0 items-center gap-3">
            <label className="flex cursor-pointer items-center gap-2.5 select-none">
              <Checkbox
                aria-label={translateUi("全选当前列表", "Select all listed")}
                checked={providerSelection.visibleCheckboxState}
                disabled={batchProviderBusy || filteredProviders.length === 0}
                onCheckedChange={(checked) =>
                  providerSelection.toggleVisible(checked === true)
                }
              />
              {providerSelection.selectedCount === 0 ? (
                <span className="whitespace-nowrap text-muted-foreground">
                  {translateUi("全选", "Select all")}
                </span>
              ) : null}
            </label>
            {providerSelection.selectedCount > 0 ? (
              <>
                <span
                  aria-live="polite"
                  className="font-medium tabular-nums whitespace-nowrap text-foreground"
                >
                  {translateUi("已选", "Selected ")} {providerSelection.selectedCount} {translateUi("项", " items")}
                </span>
                {providerSelection.otherSelectedCount > 0 ? (
                  <span className="hidden truncate text-muted-foreground sm:inline">
                    {translateUi("（另有", " (plus ")} {providerSelection.otherSelectedCount} {translateUi("项不在当前筛选）", " outside this filter)")}
                  </span>
                ) : null}
                <Button
                  className="h-6 px-1.5 text-xs font-normal text-muted-foreground hover:text-foreground"
                  disabled={batchProviderBusy}
                  onClick={providerSelection.clear}
                  size="xs"
                  type="button"
                  variant="ghost"
                >
                  {translateUi("取消选择", "Deselect")}
                </Button>
              </>
            ) : null}
          </div>
          <div className="flex shrink-0 items-center gap-1">
            {providerSelection.selectedCount === 0 ? (
              <span className="tabular-nums whitespace-nowrap text-muted-foreground">
                {translateUi("共", "Total ")} {filteredProviders.length} {roleFilter === "model" ? translateUi("个 API 连接", " API connections") : translateUi("个连接", " connections")}
              </span>
            ) : (
              <>
                <Button
                  disabled={
                    batchProviderBusy ||
                    !selectedProviders.some((provider) => !provider.enabled)
                  }
                  onClick={() =>
                    void runProviderBatch(
                      "enable",
                      selectedProviders.filter((provider) => !provider.enabled),
                    )
                  }
                  size="xs"
                  type="button"
                  variant="ghost"
                >
                  {translateUi("启用", "Enable")}
                </Button>
                <Button
                  disabled={
                    batchProviderBusy ||
                    !selectedProviders.some((provider) => provider.enabled)
                  }
                  onClick={() =>
                    void runProviderBatch(
                      "disable",
                      selectedProviders.filter((provider) => provider.enabled),
                    )
                  }
                  size="xs"
                  type="button"
                  variant="ghost"
                >
                  {translateUi("停用", "Disable")}
                </Button>
                <Button
                  className="text-destructive hover:bg-destructive/10 hover:text-destructive"
                  disabled={batchProviderBusy || selectedProviders.length === 0}
                  onClick={() =>
                    confirmProviderBatch({
                      title: `删除选中的 ${selectedProviders.length} 个供应商实例？`,
                      description:
                        translateUi("将删除所选实例的配置及其加密 Secret，历史用量记录保留。", "Selected provider configurations and encrypted secrets will be deleted. Usage history will be kept."),
                      label: `删除 ${selectedProviders.length} 项`,
                      destructive: true,
                      run: () => void runProviderBatch("delete", selectedProviders),
                    })
                  }
                  size="xs"
                  type="button"
                  variant="ghost"
                >
                  <Trash2 className="size-3.5" />
                  {translateUi("删除", "Delete")}
                </Button>
              </>
            )}
          </div>
        </div>
        <div className="provider-settings-container">
          <div className="divide-y" role="list">
              {filteredProviders.map((provider) => {
                const providerSpec = catalogByType.get(provider.provider_type);
                // Identity display (brand mark / "DeepSeek" badge) belongs to
                // the official channel only — relay stations that merely host
                // DeepSeek models must not be labelled DeepSeek.
                const isDeepSeek = isOfficialDeepSeekProvider(provider);
                const isAnthropic = isAnthropicProvider(provider);
                const isOfficialOpenAi = isOfficialOpenAiProvider(provider);
                const isModelProvider = providerSpec?.role === "model";
                const isImageGenerationProvider =
                  providerSpec?.role === "image_generation";
                const isVisionProvider = providerSpec?.role === "vision";
                const isTranscriptionProvider =
                  providerSpec?.role === "transcription";
                const isEmbeddingProvider = providerSpec?.role === "embedding";
                const isImageSearchProvider =
                  providerSpec?.role === "image_search";
                const supportsManagedModels = providerSpec?.supports_model_discovery === true;
                const hasConfigurableDefaultModel =
                  isModelProvider ||
                  isImageGenerationProvider ||
                  isTranscriptionProvider ||
                  isVisionProvider ||
                  isEmbeddingProvider ||
                  (isImageSearchProvider &&
                    providerSpec?.supports_model_discovery === true);
                const supportsModelDiscovery =
                  providerSpec?.supports_model_discovery === true;
                const supportsProbe = providerSpec?.supports_probe === true;
                // Balance covers DeepSeek plus every origin with a verified
                // key-based balance endpoint and one-api style relay stations.
                const supportsBalance = provider.provider_type !== "context_dev" && providerSupportsBalance(provider);
                const customBalanceEnabled =
                  providerBalanceQueryConfig(provider)?.enabled ?? false;
                const customBalanceLast = customBalanceEnabled
                  ? providerBalanceQueryLastResult(provider)
                  : null;
                const hasProbeConfiguration =
                  (!providerSpec?.requires_base_url || Boolean(provider.base_url)) &&
                  (!providerSpec?.requires_secret || provider.secret_status === "active");
                const configurationNotice = providerSpec?.requires_secret
                  ? translateUi("请先配置 Base URL 和有效 Secret 后再执行此操作", "Configure a base URL and valid secret before this operation")
                  : translateUi("请先配置 Base URL 后再执行此操作", "Configure a base URL before this operation");
                const configuredModelValue = isImageGenerationProvider
                  ? provider.capabilities.default_image_generation_model_id
                  : isTranscriptionProvider
                    ? provider.capabilities.default_transcription_model_id
                    : isVisionProvider
                      ? provider.capabilities.default_vision_model_id
                        ?? provider.capabilities.default_model
                      : isEmbeddingProvider
                        ? provider.capabilities.default_embedding_model_id
                          ?? provider.capabilities.default_model
                          : provider.capabilities.default_model;
                const configuredModel =
                  typeof configuredModelValue === "string"
                    ? configuredModelValue
                    : "";
                const modelValue =
                  defaultModels[provider.id] ?? configuredModel;
                const configuredRealtimeModelValue = isTranscriptionProvider
                  ? provider.capabilities.default_realtime_transcription_model_id
                  : undefined;
                const configuredRealtimeModel =
                  typeof configuredRealtimeModelValue === "string"
                    ? configuredRealtimeModelValue
                    : "";
                const realtimeModelValue =
                  realtimeTranscriptionModels[provider.id] ??
                  configuredRealtimeModel;
                const providerModels =
                  models[provider.id] ?? persistedProviderModels(provider);
                const storedTranscriptionModels = isTranscriptionProvider
                  ? (providerModels?.models ?? []).filter(
                      (model) => !isRealtimeTranscriptionModel(model.id),
                    )
                  : [];
                const realtimeTranscriptionOptions = isTranscriptionProvider
                  ? (providerModels?.models ?? []).filter((model) =>
                      isRealtimeTranscriptionModel(model.id),
                    )
                  : [];
                const capabilityModelValue =
                  modelValue.trim() || providerModels?.models[0]?.id || "";
                const priorityValue = (() => {
                  const value = provider.capabilities.provider_priority;
                  return typeof value === "number" && Number.isFinite(value)
                    ? Math.max(0, Math.round(value))
                    : 0;
                })();
                const customHeaderCount = Object.keys(
                  providerExtraHeaders(provider),
                ).length;
                const isSelected = providerSelection.selectedIds.has(provider.id);
                const isExpanded = expandedProviderIds.has(provider.id);
                const detailsPanelId = `provider-details-${provider.id}`;
                const protocolDescription = isModelProvider
                  ? modelProtocolLabel(savedModelProtocol(provider), catalogByType)
                  : providerSpec?.label ?? provider.provider_type;
                return (
                  <div
                    className={`provider-settings-list-row px-5 py-4 transition-colors ${
                      isSelected
                        ? "bg-muted/50 hover:bg-muted/65 dark:bg-muted/40 dark:hover:bg-muted/55"
                        : "hover:bg-muted/25"
                    }`}
                    data-selected={isSelected ? "true" : undefined}
                    key={provider.id}
                    role="listitem"
                  >
                    <div className="flex items-start gap-3.5 sm:items-center">
                      <div
                        className="relative z-10 flex h-8 shrink-0 items-center"
                        onClick={(event) => event.stopPropagation()}
                      >
                        <Checkbox
                          aria-label={`选择供应商 ${provider.display_name}`}
                          disabled={batchProviderBusy}
                          {...providerSelection.checkboxProps(provider.id)}
                        />
                      </div>
                      <div className="flex min-w-0 flex-1 flex-wrap items-center justify-between gap-x-3 gap-y-2">
                        <button
                          aria-controls={detailsPanelId}
                          aria-expanded={isExpanded}
                          aria-label={`${provider.display_name} ${protocolDescription}`}
                          className="flex min-w-[min(100%,14rem)] flex-1 cursor-pointer items-center gap-3 rounded-md text-left outline-none focus-visible:ring-2 focus-visible:ring-ring"
                          onClick={() => toggleProviderExpanded(provider.id)}
                          type="button"
                        >
                          <span className="grid size-8 shrink-0 place-items-center rounded-lg bg-white p-1 shadow-sm ring-1 ring-black/5">
                            {providerQuickBrand(provider) ? (
                              <img
                                alt=""
                                aria-hidden="true"
                                className="size-5 object-contain"
                                src={providerQuickBrand(provider)!.iconUrl}
                              />
                            ) : providerSpec?.brand_id === "openai" ||
                              providerSpec?.brand_id === "openai_compatible" ? (
                              <img
                                alt=""
                                aria-hidden="true"
                                className="size-4"
                                src={openAiMark}
                              />
                            ) : providerSpec &&
                              (brandIcon(providerSpec.brand_id) ??
                                providerSpec.brand_icon_url) ? (
                              <img
                                alt=""
                                aria-hidden="true"
                                className="size-4"
                                onError={(event) => {
                                  event.currentTarget.style.display = "none";
                                }}
                                src={
                                  brandIcon(providerSpec.brand_id) ??
                                  providerSpec.brand_icon_url ??
                                  undefined
                                }
                              />
                            ) : isOfficialOpenAi ? (
                              <img
                                alt=""
                                aria-hidden="true"
                                className="size-4"
                                src={openAiMark}
                              />
                            ) : isDeepSeek ? (
                              <img
                                alt=""
                                aria-hidden="true"
                                className="size-4"
                                src={deepseekMark}
                              />
                            ) : (
                              <Bot className="size-4" />
                            )}
                          </span>
                          <span className="min-w-0 flex-1">
                            <span className="flex flex-wrap items-center gap-1.5">
                              <span className="font-medium text-foreground">
                                {provider.display_name}
                              </span>
                              {providerSpec?.role === "image_search" ? (
                                <ImageSearchBadges spec={providerSpec} />
                              ) : null}
                              {isOfficialOpenAi ? (
                                <span className="rounded-md border border-foreground/15 bg-foreground/[0.04] px-1.5 py-0.5 text-[10px] font-medium text-foreground">
                                  {translateUi("OpenAI 官方", "Official OpenAI")}
                                </span>
                              ) : isDeepSeek ? (
                                <span className="rounded-md border border-[#4d6bfe]/30 bg-[#4d6bfe]/10 px-1.5 py-0.5 text-[10px] font-medium text-[#4d6bfe]">
                                  DeepSeek
                                </span>
                              ) : isAnthropic ? (
                                <span className="rounded-md border border-amber-500/30 bg-amber-500/10 px-1.5 py-0.5 text-[10px] font-medium text-amber-700 dark:text-amber-300">
                                  Anthropic
                                </span>
                              ) : null}
                            </span>
                            <span className="mt-0.5 block text-xs text-muted-foreground">
                              {protocolDescription}
                              {customHeaderCount > 0
                                ? ` · ${customHeaderCount} 个自定义请求头`
                                : ""}
                            </span>
                          </span>
                        </button>
                        <div className="ml-auto flex shrink-0 items-center gap-2 sm:gap-2.5">
                          <div className="flex flex-col items-end gap-1 sm:items-start">
                            <StatePill
                              status={provider.enabled ? "enabled" : "disabled"}
                            />
                            {customBalanceLast ? (
                              <p
                                className={`text-[10px] ${
                                  customBalanceLast.is_valid === false
                                    ? "text-destructive"
                                    : "text-muted-foreground"
                                }`}
                                title={translateUi("自定义余额查询的缓存结果", "Cached custom balance query result")}
                              >
                                {formatBalanceQuerySummary(customBalanceLast)} ·{" "}
                                {relativeTimeLabel(customBalanceLast.queried_at)}
                              </p>
                            ) : null}
                          </div>
                          <Button
                            disabled={
                              update.isPending ||
                              (hasConfigurableDefaultModel &&
                                !provider.enabled &&
                                !(isTranscriptionProvider
                                  ? modelValue.trim() || realtimeModelValue.trim()
                                  : modelValue.trim()))
                            }
                            onClick={() =>
                              update.mutate({
                                id: provider.id,
                                enabled: !provider.enabled,
                                default_model:
                                  isModelProvider ||
                                  isEmbeddingProvider
                                    ? modelValue.trim() || undefined
                                    : undefined,
                                default_image_generation_model_id:
                                  isImageGenerationProvider
                                    ? modelValue.trim() || undefined
                                    : undefined,
                                default_transcription_model_id:
                                  isTranscriptionProvider && modelValue.trim()
                                    ? modelValue.trim()
                                    : undefined,
                                default_realtime_transcription_model_id:
                                  isTranscriptionProvider && realtimeModelValue.trim()
                                    ? realtimeModelValue.trim()
                                    : undefined,
                                default_vision_model_id: isVisionProvider
                                  ? modelValue.trim() || undefined
                                  : undefined,
                              })
                            }
                            size="xs"
                            type="button"
                            variant={provider.enabled ? "ghost" : "default"}
                          >
                            {provider.enabled ? translateUi("停用", "Disable") : translateUi("启用", "Enable")}
                          </Button>
                          <button
                            aria-controls={detailsPanelId}
                            aria-expanded={isExpanded}
                            aria-label={
                              isExpanded
                                ? `收起 ${provider.display_name} 连接详情`
                                : `展开 ${provider.display_name} 连接详情`
                            }
                            className="inline-flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                            onClick={() => toggleProviderExpanded(provider.id)}
                            type="button"
                          >
                            <ChevronRight
                              aria-hidden="true"
                              className={`size-4 transition-transform duration-150 ${
                                isExpanded ? "rotate-90" : ""
                              }`}
                            />
                          </button>
                        </div>
                      </div>
                    </div>
                    {isExpanded ? (
                      <div
                        className="mt-4 space-y-4 border-t pt-4"
                        id={detailsPanelId}
                      >
                        <div>
                          <p className="mb-1 text-xs text-muted-foreground">
                            API Key
                          </p>
                          <p>{provider.api_key_masked ?? translateUi("未保存", "Unsaved")}</p>
                        </div>
                        <div>{isTranscriptionProvider ? (
                        <>
                          <div className="grid min-w-64 gap-3">
                          <div className="grid gap-1">
                            <Label className="text-[10px] text-muted-foreground">
                              {translateUi("文件转写模型（上传音频 / HTTP）", "File transcription model (audio upload / HTTP)")}
                            </Label>
                            {storedTranscriptionModels.length ? (
                              <SearchableModelSelect
                                onValueChange={(value) => {
                                  setDefaultModels((current) => ({
                                    ...current,
                                    [provider.id]: value,
                                  }));
                                  update.mutate({
                                    id: provider.id,
                                    enabled: provider.enabled,
                                    default_transcription_model_id: value,
                                  });
                                }}
                                value={modelValue}
                              >
                                <SelectTrigger className="h-7 w-64 font-mono text-xs">
                                  <SelectValue placeholder={translateUi("选择非 realtime 模型", "Select a non-realtime model")} />
                                </SelectTrigger>
                                <SelectContent className="max-h-72 overflow-y-auto">
                                  {storedTranscriptionModels.map((model) => (
                                    <SelectItem key={model.id} value={model.id}>
                                      {model.id}
                                    </SelectItem>
                                  ))}
                                </SelectContent>
                              </SearchableModelSelect>
                            ) : (
                              <Input
                                aria-label={`${provider.display_name} 文件转写模型`}
                                className="h-7 w-64 font-mono text-xs"
                                onChange={(event) =>
                                  setDefaultModels((current) => ({
                                    ...current,
                                    [provider.id]: event.target.value,
                                  }))
                                }
                                onBlur={(event) => {
                                  const value = event.target.value.trim();
                                  if (!value || isRealtimeTranscriptionModel(value)) return;
                                  update.mutate({
                                    id: provider.id,
                                    enabled: provider.enabled,
                                    default_transcription_model_id: value,
                                  });
                                }}
                                placeholder={translateUi("如 qwen3-asr-flash", "For example: qwen3-asr-flash")}
                                value={modelValue}
                              />
                            )}
                            {modelValue && isRealtimeTranscriptionModel(modelValue) ? (
                              <p className="text-[10px] text-destructive">
                                {translateUi("文件模型不能使用 realtime 型号。", "File transcription cannot use a realtime model.")}
                              </p>
                            ) : null}
                          </div>
                          <div className="grid gap-1">
                            <Label className="text-[10px] text-muted-foreground">
                              {translateUi("实时听写模型（麦克风 / WebSocket）", "Realtime dictation model (microphone / WebSocket)")}
                            </Label>
                            {realtimeTranscriptionOptions.length ? (
                              <SearchableModelSelect
                                onValueChange={(value) => {
                                  setRealtimeTranscriptionModels((current) => ({
                                    ...current,
                                    [provider.id]: value,
                                  }));
                                  update.mutate({
                                    id: provider.id,
                                    enabled: provider.enabled,
                                    default_realtime_transcription_model_id: value,
                                  });
                                }}
                                value={realtimeModelValue}
                              >
                                <SelectTrigger className="h-7 w-64 font-mono text-xs">
                                  <SelectValue placeholder={translateUi("选择 realtime 模型", "Select a realtime model")} />
                                </SelectTrigger>
                                <SelectContent className="max-h-72 overflow-y-auto">
                                  {realtimeTranscriptionOptions.map((model) => (
                                    <SelectItem key={model.id} value={model.id}>
                                      {model.id}
                                    </SelectItem>
                                  ))}
                                </SelectContent>
                              </SearchableModelSelect>
                            ) : (
                              <Input
                                aria-label={`${provider.display_name} 实时听写模型`}
                                className="h-7 w-64 font-mono text-xs"
                                onChange={(event) =>
                                  setRealtimeTranscriptionModels((current) => ({
                                    ...current,
                                    [provider.id]: event.target.value,
                                  }))
                                }
                                onBlur={(event) => {
                                  const value = event.target.value.trim();
                                  if (!value || !isRealtimeTranscriptionModel(value)) return;
                                  update.mutate({
                                    id: provider.id,
                                    enabled: provider.enabled,
                                    default_realtime_transcription_model_id: value,
                                  });
                                }}
                                placeholder={translateUi("如 paraformer-realtime-v2", "For example: paraformer-realtime-v2")}
                                value={realtimeModelValue}
                              />
                            )}
                            {realtimeModelValue &&
                            !isRealtimeTranscriptionModel(realtimeModelValue) ? (
                              <p className="text-[10px] text-destructive">
                                {translateUi("实时听写模型必须是 realtime 型号。", "Realtime dictation requires a realtime model.")}
                              </p>
                            ) : null}
                          </div>
                        </div>
                        <AsrTestedModesBadge
                          capabilities={provider.capabilities}
                          onSave={(tested, untested) =>
                            updateTestedModes.mutate({
                              id: provider.id,
                              enabled: provider.enabled,
                              tested_modes: tested,
                              untested_modes: untested,
                            })
                          }
                        />
                        </>
                      ) : hasConfigurableDefaultModel &&
                      (providerModels?.models.length ?? 0) > 0 ? (
                        <SearchableModelSelect
                          onValueChange={(value) => {
                            setDefaultModels((current) => ({ ...current, [provider.id]: value }));
                            update.mutate({
                              id: provider.id,
                              enabled: provider.enabled,
                              default_model:
                                isModelProvider ||
                                isEmbeddingProvider
                                  ? value
                                  : undefined,
                              default_image_generation_model_id: isImageGenerationProvider ? value : undefined,
                              default_transcription_model_id: isTranscriptionProvider ? value : undefined,
                              default_vision_model_id: isVisionProvider ? value : undefined,
                            });
                          }}
                          value={modelValue}
                        >
                          <SelectTrigger
                            aria-label={`${provider.display_name} 默认模型`}
                            className="h-7 w-full min-w-0 font-mono text-xs"
                          >
                            <SelectValue placeholder={translateUi("选择已发现的模型", "Select a discovered model")} />
                          </SelectTrigger>
                          <SelectContent className="max-h-72 overflow-y-auto">
                            {(providerModels?.models ?? []).map((model) => (
                              <SelectItem
                                className="font-mono text-xs"
                                disabled={model.enabled === false}
                                key={model.id}
                                value={model.id}
                              >
                                {model.id}
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </SearchableModelSelect>
                      ) : hasConfigurableDefaultModel ? (
                        <Input aria-label={`${provider.display_name} 默认模型`} className="h-7 min-w-0 w-full font-mono text-xs"
                          disabled={update.isPending}
                          onBlur={(event) => {
                            const next = event.currentTarget.value.trim();
                            if (next && next !== configuredModel && !update.isPending) {
                              update.mutate({ id: provider.id,
                                default_model: isModelProvider || isEmbeddingProvider ? next : undefined,
                                default_image_generation_model_id: isImageGenerationProvider ? next : undefined,
                                default_transcription_model_id: isTranscriptionProvider ? next : undefined,
                                default_vision_model_id: isVisionProvider ? next : undefined,
                              });
                            }
                          }}
                          onChange={(event) => setDefaultModels((current) => ({ ...current, [provider.id]: event.target.value }))}
                          onKeyDown={(event) => {
                            if (event.key === "Enter" && !event.nativeEvent.isComposing) {
                              event.currentTarget.blur();
                            }
                          }}
                          placeholder={translateUi("手动输入模型 ID", "Enter model ID manually")} value={modelValue} />
                      ) : (
                        <p className="text-xs text-muted-foreground">
                          {providerSpec
                            ? `${providerRoleLabel(providerSpec.role)}服务不设置默认模型`
                            : translateUi("不适用", "Not applicable")}
                        </p>
                      )}</div><div><div className="flex flex-wrap justify-start gap-2">
                        <div className="flex items-center gap-1.5 rounded-lg border px-2 py-1">
                          <span className="text-[10px] text-muted-foreground">{translateUi("优先级", "Priority")}</span>
                          <Input
                            aria-label={`${provider.display_name} 供应商优先级`}
                            className="h-6 w-12 px-1 text-center text-xs"
                            defaultValue={priorityValue}
                            min={0}
                            max={10000}
                            onBlur={(event) => {
                              const next = Math.max(0, Math.min(10000, Math.round(Number(event.target.value) || 0)));
                              if (next !== priorityValue) {
                                update.mutate({
                                  id: provider.id,
                                  provider_priority: next,
                                });
                              }
                            }}
                            type="number"
                          />
                        </div>
                        {supportsModelDiscovery ? (
                          <Button
                            disabled={discover.isPending || !hasProbeConfiguration}
                            onClick={() => discover.mutate(provider.id)}
                            size="xs"
                            title={hasProbeConfiguration ? undefined : configurationNotice}
                            variant="outline"
                          >
                            <RefreshCcw className="size-3" />
                            {translateUi("发现模型", "Discover models")}
                          </Button>
                        ) : null}
                        {supportsProbe ? (
                          <Button
                            disabled={probe.isPending || !hasProbeConfiguration}
                            onClick={() => probe.mutate(provider.id)}
                            size="xs"
                            title={
                              hasProbeConfiguration
                                ? providerSpec?.probe_notice ?? undefined
                                : configurationNotice
                            }
                            variant="outline"
                          >
                            <Activity className="size-3" />
                            {translateUi("检查连接", "Check connection")}
                          </Button>
                        ) : null}
                        {isModelProvider && <ProviderSub2Api compact provider={provider} />}
                        {supportsBalance ? (
                          <Button
                            disabled={
                              customBalanceEnabled
                                ? customBalance.isPending
                                : balance.isPending || !hasProbeConfiguration
                            }
                            onClick={() => {
                              if (customBalanceEnabled) {
                                customBalance.reset();
                                setCustomBalanceTarget(provider);
                                customBalance.mutate(provider);
                                return;
                              }
                              balance.reset();
                              setBalanceTarget(provider);
                              balance.mutate(provider.id);
                            }}
                            size="xs"
                            title={
                              customBalanceEnabled
                                ? translateUi("使用自定义脚本查询余额", "Query balance using a custom script")
                                : hasProbeConfiguration
                                  ? translateUi("按需读取当前账户余额 / 用量", "Read account balance / usage on demand")
                                  : configurationNotice
                            }
                            variant="outline"
                          >
                            <WalletCards className="size-3" />
                            {!customBalanceEnabled &&
                            provider.provider_type === "codex_chatgpt"
                              ? translateUi("查询用量", "Query usage")
                              : translateUi("查询余额", "Query balance")}
                          </Button>
                        ) : null}
                        {!isModelProvider && provider.provider_type !== "local_mock" && provider.provider_type !== "context_dev" ? (
                          <Button
                            onClick={() => setBalanceQueryTarget(provider)}
                            size="xs"
                            title={translateUi("配置余额查询方式：官方内置或自定义脚本", "Configure balance queries: built-in or custom script")}
                            variant="outline"
                          >
                            <Settings2 className="size-3" />
                            {translateUi("余额配置", "Balance settings")}
                          </Button>
                        ) : null}
                        {supportsManagedModels ? (
                          <Button
                            onClick={() =>
                              setCapabilityTarget({
                                provider,
                                modelId: capabilityModelValue,
                              })
                            }
                            size="xs"
                            title={translateUi("模型能力、模型开关、连接与余额查询统一在这里配置", "Configure model capabilities, availability, connections and balance queries here")}
                            variant="outline"
                          >
                            <SlidersHorizontal className="size-3" />
                            {translateUi("供应商配置", "Provider settings")}
                          </Button>
                        ) : null}
                        {!isModelProvider && providerSpec?.requires_base_url && provider.provider_type !== "context_dev" ? (
                          <Button
                            disabled={updateEndpoint.isPending}
                            onClick={() => {
                              setEndpointTarget(provider);
                              setEndpointValue(provider.base_url ?? "");
                            }}
                            size="xs"
                            variant="outline"
                          >
                            <Pencil className="size-3" />
                            URL
                          </Button>
                        ) : null}
                        {!isModelProvider && provider.provider_type !== "local_mock" ? (
                          <Button
                            disabled={updateHeaders.isPending}
                            onClick={() => {
                              setHeadersTarget(provider);
                              setHeadersValue(
                                stringifyExtraHeaders(providerExtraHeaders(provider)),
                              );
                            }}
                            size="xs"
                            title={translateUi("配置中转站/代理所需的自定义请求头", "Configure custom headers for a gateway or proxy")}
                            variant="outline"
                          >
                            Headers
                          </Button>
                        ) : null}

                        {!isModelProvider && provider.provider_type !== "local_mock" ? (
                          <Button
                            disabled={rotateSecret.isPending}
                            onClick={() => {
                              setSecretValue("");
                              setSecretTarget(provider);
                            }}
                            size="xs"
                            variant="outline"
                          >
                            {translateUi("轮换 Secret", "Rotate secret")}
                          </Button>
                        ) : null}
                        <Button
                          disabled={remove.isPending}
                          onClick={() => setDeleteTarget(provider)}
                          size="xs"
                          variant="ghost"
                        >
                          <Trash2 className="size-3" />
                          {translateUi("删除", "Delete")}
                        </Button>
                      </div></div></div>
                    ) : null}
                  </div>
                );
              })}
              {filteredProviders.length === 0 ? (
                <div className="px-5 py-10 text-center text-sm text-muted-foreground">
                  {providerSearch.trim()
                    ? `没有匹配「${providerSearch.trim()}」的连接。`
                    : roleFilter === "tts" ? (
                        <div className="flex flex-col items-center gap-3">
                          <p>
                            {translateUi(
                              "当前「语音合成」分类下还没有实例。未配置语音模型时默认使用系统语音。",
                              "No instances under Text-to-speech yet. System speech is used by default when no cloud voice model is configured.",
                            )}
                          </p>
                          {providerWorkspaceId ? (
                            <Button asChild size="sm" variant="outline">
                              <Link to={`/w/${providerWorkspaceId}/settings/voice?tab=tts`}>
                                {translateUi("前往语音合成设置", "Go to Text-to-speech settings")}
                              </Link>
                            </Button>
                          ) : null}
                        </div>
                      ) : (
                        `当前「${providerRoleLabel(roleFilter)}」分类下还没有实例。`
                      )}
                </div>
              ) : null}
          </div>
        </div>
      </Surface>
      <Dialog
        onOpenChange={(open) => {
          if (!open && !rotateSecret.isPending) {
            setSecretTarget(null);
            setSecretValue("");
          }
        }}
        open={Boolean(secretTarget)}
      >
        <DialogContent>
          <form
            onSubmit={(event) => {
              event.preventDefault();
              if (secretTarget && secretValue) {
                rotateSecret.mutate({
                  id: secretTarget.id,
                  apiKey: secretValue,
                });
              }
            }}
          >
            <DialogHeader>
              <DialogTitle>
                {translateUi("轮换", "Rotate ")} {secretTarget?.display_name} {translateUi("的 Secret", " secret")}
              </DialogTitle>
              <DialogDescription>
                {translateUi("新 Secret 只提交给后端一次；成功后旧密文立即被替换。", "The new secret is sent to the server once. On success, the old encrypted secret is replaced immediately.")}
              </DialogDescription>
            </DialogHeader>
            <div className="space-y-2 py-5">
              <Label htmlFor="provider-secret-rotation">{translateUi("新 API Key", "New API key")}</Label>
              <Input
                autoComplete="off"
                id="provider-secret-rotation"
                onChange={(event) => setSecretValue(event.currentTarget.value)}
                type="password"
                value={secretValue}
              />
              {rotateSecret.isError ? (
                <p className="text-xs text-destructive" role="alert">
                  {rotateSecret.error.message}
                </p>
              ) : null}
            </div>
            <DialogFooter>
              <Button
                disabled={rotateSecret.isPending}
                onClick={() => setSecretTarget(null)}
                type="button"
                variant="outline"
              >
                {translateUi("取消", "Cancel")}
              </Button>
              <Button
                disabled={rotateSecret.isPending || !secretValue}
                type="submit"
              >
                {rotateSecret.isPending ? translateUi("轮换中…", "Rotating…") : translateUi("确认轮换", "Confirm rotation")}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
      <Dialog
        onOpenChange={(open) => {
          if (!open && !updateEndpoint.isPending) {
            setEndpointTarget(null);
            setEndpointValue("");
          }
        }}
        open={Boolean(endpointTarget)}
      >
        <DialogContent>
          <form
            onSubmit={(event) => {
              event.preventDefault();
              if (!endpointTarget) return;
              const trimmed = endpointValue.trim();
              const endpointSpec = catalogByType.get(endpointTarget.provider_type);
              const valid = endpointSpec?.role === "tts"
                ? isValidWsUrl(trimmed)
                : isValidHttpUrl(trimmed);
              if (trimmed && !valid) {
                toast.error(invalidBaseUrlMessage(trimmed));
                return;
              }
              updateEndpoint.mutate({
                id: endpointTarget.id,
                baseUrl: endpointValue,
              });
            }}
          >
            {(() => {
              const spec = endpointTarget
                ? catalogByType.get(endpointTarget.provider_type)
                : undefined;
              const trimmedEndpoint = endpointValue.trim();
              const endpointUsesWebSocket = spec?.role === "tts";
              const endpointValid =
                !trimmedEndpoint || (endpointUsesWebSocket
                  ? isValidWsUrl(trimmedEndpoint)
                  : isValidHttpUrl(trimmedEndpoint));
              const endpointPathHint = missingApiPathHint(trimmedEndpoint);
              return (
                <>
                  <DialogHeader>
                    <DialogTitle>{translateUi("编辑 Provider Base URL", "Edit provider base URL")}</DialogTitle>
                    <DialogDescription>
                      {endpointTarget?.display_name} {translateUi("的连接地址由后端保存并在下次调用时生效。可填写官方地址或自定义网关。", " connection URL is saved on the server and used on the next call. Use an official URL or custom gateway.")}
                    </DialogDescription>
                  </DialogHeader>
                  <div className="space-y-4 py-5">
                    <div className="space-y-2">
                      <Label htmlFor="provider-endpoint-edit">Base URL</Label>
                      <Input
                        aria-invalid={Boolean(trimmedEndpoint) && !endpointValid}
                        id="provider-endpoint-edit"
                        onChange={(event) => setEndpointValue(event.currentTarget.value)}
                        placeholder={spec?.default_base_url ?? (endpointUsesWebSocket ? "wss://provider.example/tts" : "https://provider.example/v1")}
                        value={endpointValue}
                      />
                      {trimmedEndpoint && !endpointValid ? (
                        <p className="text-xs text-destructive" role="alert">
                          {invalidBaseUrlMessage(trimmedEndpoint)}
                        </p>
                      ) : spec?.default_base_url ? (
                        <p className="text-xs text-muted-foreground">
                          {translateUi("官方默认地址：", "Official default URL: ")}
                          <button
                            className="ml-1 font-mono text-primary underline-offset-2 hover:underline"
                            onClick={() => setEndpointValue(spec.default_base_url ?? "")}
                            type="button"
                          >
                            {spec.default_base_url}
                          </button>
                        </p>
                      ) : (
                        <p className="text-xs text-muted-foreground">
                          {endpointUsesWebSocket
                            ? translateUi("TTS 连接地址必须使用 ws:// 或 wss:// 协议。", "TTS connection URLs must use ws:// or wss://.")
                            : translateUi("支持官方 API 或兼容网关地址。OpenAI 兼容网关的 API 地址通常以 /v1 结尾（如 http://localhost:8080/v1）。", "Use an official API or compatible gateway URL. OpenAI-compatible URLs usually end in /v1, such as http://localhost:8080/v1.")}
                        </p>
                      )}
                      {endpointValid && endpointPathHint ? (
                        <p className="text-xs text-amber-600 dark:text-amber-400" role="note">
                          {endpointPathHint}
                        </p>
                      ) : null}
                    </div>
                    {spec?.documentation_url || spec?.key_management_url ? (
                      <div className="flex flex-wrap gap-3 text-xs">
                        {spec.documentation_url ? (
                          <a
                            className="text-primary underline-offset-4 hover:underline"
                            href={spec.documentation_url}
                            rel="noreferrer"
                            target="_blank"
                          >
                            {translateUi("官方文档", "Official documentation")}
                          </a>
                        ) : null}
                        {spec.key_management_url ? (
                          <a
                            className="text-primary underline-offset-4 hover:underline"
                            href={spec.key_management_url}
                            rel="noreferrer"
                            target="_blank"
                          >
                            {translateUi("获取或管理 API Key", "Get or manage API keys")}
                          </a>
                        ) : null}
                      </div>
                    ) : null}
                    {updateEndpoint.isError ? (
                      <p className="text-sm text-destructive" role="alert">
                        {updateEndpoint.error.message}
                      </p>
                    ) : null}
                  </div>
                  <DialogFooter>
                    <Button
                      disabled={updateEndpoint.isPending}
                      onClick={() => setEndpointTarget(null)}
                      type="button"
                      variant="outline"
                    >
                      {translateUi("取消", "Cancel")}
                    </Button>
                    <Button
                      disabled={
                        updateEndpoint.isPending ||
                        !endpointValue.trim() ||
                        !endpointValid
                      }
                      type="submit"
                    >
                      {updateEndpoint.isPending ? translateUi("保存中…", "Saving…") : translateUi("保存地址", "Save URL")}
                    </Button>
                  </DialogFooter>
                </>
              );
            })()}
          </form>
        </DialogContent>
      </Dialog>
      <Dialog
        onOpenChange={(open) => {
          if (!open && !updateHeaders.isPending) {
            setHeadersTarget(null);
            setHeadersValue("");
          }
        }}
        open={Boolean(headersTarget)}
      >
        <DialogContent className="sm:max-w-lg">
          <form
            onSubmit={(event) => {
              event.preventDefault();
              if (!headersTarget) return;
              try {
                const parsed = parseExtraHeadersInput(headersValue);
                updateHeaders.mutate({
                  id: headersTarget.id,
                  extraHeaders: parsed,
                });
              } catch (error) {
                toast.error(
                  error instanceof Error ? error.message : translateUi("请求头格式不正确", "Invalid header format"),
                );
              }
            }}
          >
            <DialogHeader>
              <DialogTitle>{translateUi("自定义请求头", "Custom headers")}</DialogTitle>
              <DialogDescription>
                {headersTarget?.display_name}
                {translateUi("。用于对接中转站/代理站所需的专用请求头。不要在这里填写 Authorization / API Key——密钥仍走 Secret Store。", ". Use custom headers required by your gateway or proxy. Do not enter Authorization or API keys here; secrets use the secret store.")}
              </DialogDescription>
            </DialogHeader>
            <div className="space-y-3 py-5">
              <div className="space-y-2">
                <Label htmlFor="provider-extra-headers">{translateUi("请求头（JSON 对象）", "Headers (JSON object)")}</Label>
                <Textarea
                  className="min-h-36 font-mono text-xs"
                  id="provider-extra-headers"
                  onChange={(event) => setHeadersValue(event.currentTarget.value)}
                  placeholder='{"X-Station-Token":"…","X-Custom":"value"}'
                  value={headersValue}
                />
                <p className="text-xs leading-5 text-muted-foreground">
                  {translateUi("留空并保存可清除全部自定义请求头。最多 32 项； Authorization / x-api-key / Cookie 等会被后端忽略。", "Save an empty value to clear custom headers. Up to 32 entries. Authorization, x-api-key and Cookie are ignored by the server.")}
                </p>
              </div>
              {updateHeaders.isError ? (
                <p className="text-sm text-destructive" role="alert">
                  {updateHeaders.error.message}
                </p>
              ) : null}
            </div>
            <DialogFooter>
              <Button
                disabled={updateHeaders.isPending}
                onClick={() => {
                  setHeadersTarget(null);
                  setHeadersValue("");
                }}
                type="button"
                variant="outline"
              >
                {translateUi("取消", "Cancel")}
              </Button>
              <Button disabled={updateHeaders.isPending} type="submit">
                {updateHeaders.isPending ? translateUi("保存中…", "Saving…") : translateUi("保存请求头", "Save headers")}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
      <ProviderBalanceDialog
        error={balance.error}
        isPending={balance.isPending}
        onClose={() => {
          setBalanceTarget(null);
          balance.reset();
        }}
        onRetry={() => {
          if (!balanceTarget) return;
          balance.reset();
          balance.mutate(balanceTarget.id);
        }}
        result={balance.data}
        target={balanceTarget}
      />
      <CustomBalanceDialog
        error={customBalance.error}
        isPending={customBalance.isPending}
        onClose={() => {
          setCustomBalanceTarget(null);
          customBalance.reset();
        }}
        onRetry={() => {
          if (!customBalanceTarget) return;
          const fresh =
            providers.data?.find(
              (item) => item.id === customBalanceTarget.id,
            ) ?? customBalanceTarget;
          customBalance.reset();
          customBalance.mutate(fresh);
        }}
        result={customBalance.data}
        target={customBalanceTarget}
      />
      <BalanceQueryConfigDialog
        onClose={() => setBalanceQueryTarget(null)}
        target={balanceQueryTarget}
      />
      <AlertDialog
        onOpenChange={(open) => {
          if (!open && !remove.isPending) setDeleteTarget(null);
        }}
        open={Boolean(deleteTarget)}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogMedia className="bg-destructive/10 text-destructive">
              <Trash2 />
            </AlertDialogMedia>
            <AlertDialogTitle>
              {translateUi("删除", "Delete")} {deleteTarget?.display_name}？
            </AlertDialogTitle>
            <AlertDialogDescription>
              {translateUi("将删除 Provider 配置及其加密 Secret。历史用量记录会保留，但此实例之后不能再被调用。", "The provider configuration and encrypted secret will be deleted. Usage history is preserved, but this provider can no longer be used.")}
            </AlertDialogDescription>
          </AlertDialogHeader>
          {remove.isError ? (
            <p className="text-sm text-destructive" role="alert">
              {remove.error.message}
            </p>
          ) : null}
          <AlertDialogFooter>
            <AlertDialogCancel disabled={remove.isPending}>{translateUi("取消，保留", "Cancel and keep")}</AlertDialogCancel>
            <AlertDialogAction
              disabled={remove.isPending}
              onClick={(event) => {
                event.preventDefault();
                if (deleteTarget) remove.mutate(deleteTarget.id);
              }}
              variant="destructive"
            >
              {remove.isPending ? translateUi("正在删除…", "Deleting…") : translateUi("确认删除", "Confirm deletion")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      {capabilityTarget ? (
        <ModelCapabilitiesDialog
          key={`${capabilityTarget.provider.id}:${capabilityTarget.modelId}`}
          modelId={capabilityTarget.modelId}
          models={
            mergeProviderModelLists(
              models[capabilityTarget.provider.id],
              capabilityTarget.provider,
            ) ?? {
              provider_id: capabilityTarget.provider.id,
              status: "manual",
              models: capabilityTarget.modelId
                ? [
                    {
                      id: capabilityTarget.modelId,
                      roles: ["llm"],
                      streaming: true,
                      remote: true,
                      enabled: true,
                    },
                  ]
                : [],
            }
          }
          onClose={() => {
            setModels((current) => {
              const next = { ...current };
              delete next[capabilityTarget.provider.id];
              return next;
            });
            setCapabilityTarget(null);
          }}
          onConfigureBalance={() =>
            setBalanceQueryTarget(capabilityTarget.provider)
          }
          onSaved={(snapshot) => {
            setModels((current) => {
              const discovered = current[snapshot.provider_id];
              if (!discovered) return current;
              const exists = discovered.models.some(
                (model) => model.id === snapshot.model_id,
              );
              return {
                ...current,
                [snapshot.provider_id]: {
                  ...discovered,
                  models: exists
                    ? discovered.models.map((model) =>
                        model.id === snapshot.model_id
                          ? { ...model, capabilities: snapshot.capabilities }
                          : model,
                      )
                    : [
                        ...discovered.models,
                        {
                          id: snapshot.model_id,
                          roles: ["llm"],
                          streaming: true,
                          remote: true,
                          enabled: false,
                          capabilities: snapshot.capabilities,
                        },
                      ],
                },
              };
            });
            void queryClient.invalidateQueries({ predicate: query => query.queryKey[0] === "providers" || (query.queryKey[0] === "workspace" && query.queryKey[1] === providerWorkspaceId && query.queryKey[2] === "providers") });
          }}
          onStatesSaved={(result) => {
            // The discovery cache must never shadow the just-persisted toggle
            // state: refresh the cached rows so the row's default-model picker
            // grays out disabled models and the next dialog opens with the
            // switches the user actually saved.
            setModels((current) => {
              const discovered = current[result.provider_id];
              if (!discovered) return current;
              return {
                ...current,
                [result.provider_id]: {
                  ...discovered,
                  models: discovered.models.map((model) => ({
                    ...model,
                    enabled: result.states[model.id] ?? model.enabled,
                  })),
                },
              };
            });
            // A user-picked default that was just disabled must not keep
            // shadowing the backend's re-derived default model.
            setDefaultModels((current) => {
              const override = current[result.provider_id];
              if (override && result.states[override] === false) {
                const next = { ...current };
                delete next[result.provider_id];
                return next;
              }
              return current;
            });
            void queryClient.invalidateQueries({ predicate: query => query.queryKey[0] === "providers" || (query.queryKey[0] === "workspace" && query.queryKey[1] === providerWorkspaceId && query.queryKey[2] === "providers") });
          }}
          onSetDefault={(nextModelId, modelStates) => {
            const provider = capabilityTarget.provider;
            const spec = catalogByType.get(provider.provider_type);
            return update.mutateAsync({
              id: provider.id,
              model_states: modelStates,
              default_model:
                spec?.role === "model" || spec?.role === "embedding"
                  ? nextModelId
                  : undefined,
              default_image_generation_model_id:
                spec?.role === "image_generation" ? nextModelId : undefined,
              default_transcription_model_id:
                spec?.role === "transcription" ? nextModelId : undefined,
              default_vision_model_id:
                spec?.role === "vision" ? nextModelId : undefined,
            }).then((updated) => {
              setDefaultModels((current) => ({ ...current, [provider.id]: nextModelId }));
              return updated;
            });
          }}
          provider={capabilityTarget.provider}
        />
      ) : null}
      {providerConfirmDialog}
    </PageFrame>
  );
}
