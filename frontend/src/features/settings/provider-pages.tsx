import { getLocale as uiLocale } from '@/lib/i18n'
import { tx as translateUi, useI18n as useUiLocale } from '@/lib/i18n'
import { useActionConfirmation } from "@/components/shared/use-action-confirmation";
import { ClearableSearchInput } from "@/components/shared/clearable-search-input";
import "./provider-settings-layout.css";
import { useAuth } from "@/features/auth/auth-context-value";
import { useSettingsDirty } from "@/lib/settings-dirty";
import { useListSelection } from "@/lib/list-selection";
import { currentWorkspaceQueryKey, workspaceQueryKey } from "@/lib/query-keys";
import {
  Children,
  isValidElement,
  useEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type FormEvent,
  type ReactNode,
  type SetStateAction,
} from "react";
import { Link, useSearchParams } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Activity,
  AlertTriangle,
  Bot,
  Check,
  LockKeyhole,
  Pencil,
  Plus,
  RefreshCcw,
  Search,
  Settings2,
  SlidersHorizontal,
  SquareCheck,
  Trash2,
  WalletCards,
} from "lucide-react";
import { toast } from '@/lib/notifications';

import deepseekMark from "@/assets/deepseek.svg";
import deepseekBrandMark from "@/assets/brands/si-deepseek.svg";
import anthropicMark from "@/assets/brands/si-anthropic.svg";
import baiduMark from "@/assets/brands/si-baidu.svg";
import bytedanceMark from "@/assets/brands/si-bytedance.svg";
import githubMark from "@/assets/brands/si-github.svg";
import googleGeminiMark from "@/assets/brands/si-googlegemini.svg";
import longcatMark from "@/assets/brands/longcat.svg";
import minimaxMark from "@/assets/brands/si-minimax.svg";
import modelscopeMark from "@/assets/brands/si-modelscope.svg";
import moonshotMark from "@/assets/brands/si-moonshot.svg";
import ollamaMark from "@/assets/brands/si-ollama.svg";
import openrouterMark from "@/assets/brands/si-openrouter.svg";
import qwenMark from "@/assets/brands/si-qwen.svg";
import xiaomiMark from "@/assets/brands/si-xiaomi.svg";
import openAiMark from "@/assets/openai.svg";
import { brandIcon } from "@/lib/brand-icons";
import {
  createProvider,
  deleteProvider,
  deleteProviderModel,
  discoverProviderModels,
  getProviderBalance,
  getProviderModelCapabilities,
  getProviderModelDefaults,
  getHostBridgeStatus,
  getSecretStoreStatus,
  listProviderCatalog,
  listProviders,
  pollCodexDeviceLogin,
  pollCopilotDeviceLogin,
  checkProviderConnectivity,
  rotateProviderSecret,
  startCopilotDeviceLogin,
  startCodexDeviceLogin,
  syncProviderModelCatalogDefaults,
  updateProviderModelCapabilities,
  updateProvider,
} from "@/api";
import { ApiError } from "@/api";
import {
  ErrorState,
  LoadingState,
  PageFrame,
  SectionHeading,
  StatePill,
  Surface,
} from "@/components/shared/page-elements";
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
  DialogTrigger,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Command,
  CommandEmpty,
  CommandInput,
  CommandItem,
  CommandList,
} from "@/components/ui/command";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Slider } from "@/components/ui/slider";
import { ScrollArea } from "@/components/ui/scroll-area";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible";
import { ChevronDown, ChevronRight, Ellipsis } from "lucide-react";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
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
import {
  BalanceQueryConfigDialog,
  CustomBalanceDialog,
} from "./balance-query";
import { ImportProviderPopover } from "./provider-import-popover";
import { ProviderBalanceStatus } from "./provider-balance-status";
import { ProviderSub2Api } from "./provider-sub2api";
import { parseModelIds } from "./provider-model-input";
import type {
  CodexDeviceLoginStart,
  CopilotDeviceLoginStart,
  HostBridgeStatus,
  Provider,
  ProviderBalance,
  ProviderModelCapabilities,
  ProviderModelCapabilityView,
  ProviderModelsResponse,
  ProviderModelStatesView,
  ProviderCreateRequest,
  ProviderUpdateRequest,
  ProviderRole,
  ProviderTypeCatalogItem,
  SpeechModelPreset,
  ReasoningParameter,
  SearchRoute,
  ThinkingMode,
} from "@/types/providers";
import {
  buildSpeechProviderPayload,
  speechDraftForModel,
  speechModelsForRole,
  type SpeechProviderDraft,
} from "./speech-provider-config";
import { ResidentAsrSection } from "./resident-asr-section";
import { Textarea } from "@/components/ui/textarea";
import { getThinkingLabel, isRealtimeTranscriptionModel, thinkingLabels } from "@/lib/model-choices";

import {
  mergeProviderModelLists,
  persistedProviderModels,
  providerDefaultModelId,
  sortProviderModels,
} from "./provider-model-lists";

function SearchableModelSelect({
  ariaLabel,
  children,
  onValueChange,
  value,
}: {
  ariaLabel?: string;
  children?: ReactNode;
  onValueChange: (value: string) => void;
  value: string;
}) {
  useUiLocale();
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState("");
  const models = (() => {
    const values = new Map<string, boolean>();
    const visit = (nodes: ReactNode) => {
      Children.forEach(nodes, (node) => {
        if (!isValidElement(node)) return;
        const props = node.props as {
          children?: ReactNode;
          disabled?: boolean;
          value?: unknown;
        };
        const itemValue = props.value;
        if (typeof itemValue === "string") {
          values.set(
            itemValue,
            (values.get(itemValue) ?? false) || props.disabled === true,
          );
        }
        visit(props.children);
      });
    };
    visit(children);
    return [...values].map(([id, disabled]) => ({ disabled, id }));
  })();
  // 过滤与排序在本地完成；cmdk 内建排序会移动 DOM 节点，与 ScrollArea 的包裹结构冲突
  const query = search.trim().toLowerCase();
  const visibleModels = query
    ? models
        .map((model) => {
          const id = model.id.toLowerCase();
          const score = id.includes(query)
            ? 0
            : fuzzyMatchesModelId(id, query)
              ? 1
              : -1;
          return { model, score };
        })
        .filter((entry) => entry.score >= 0)
        .sort((left, right) => left.score - right.score)
        .map((entry) => entry.model)
    : models;
  const selectedLabel = value || translateUi("选择已发现的模型", "Select a discovered model");

  return (
    <Popover
      onOpenChange={(nextOpen) => {
        setOpen(nextOpen);
        setSearch("");
      }}
      open={open}
    >
      <PopoverTrigger asChild>
        <button
          aria-expanded={open}
          aria-label={ariaLabel ?? translateUi("默认模型", "Default model")}
          className="flex h-7 w-full min-w-0 items-center justify-between gap-2 rounded-lg border border-input bg-transparent px-2.5 text-left font-mono text-xs whitespace-nowrap transition-colors outline-none hover:bg-muted/50 focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50"
          type="button"
        >
          <span className={value ? "truncate" : "truncate text-muted-foreground"}>
            {selectedLabel}
          </span>
          <Search className="size-3.5 shrink-0 text-muted-foreground" />
        </button>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-64 p-0">
        <Command shouldFilter={false}>
          <CommandInput
            onValueChange={setSearch}
            placeholder={translateUi("搜索模型名称…", "Search model names…")}
            value={search}
          />
          {/* CommandList 自带 no-scrollbar，改由 ScrollArea 承担滚动并常驻显示滚动条 */}
          <CommandList className="max-h-none">
            <ScrollArea
              className="[&>[data-slot=scroll-area-viewport]]:max-h-64"
              type="always"
            >
              <CommandEmpty>{translateUi("没有匹配的模型", "No matching models")}</CommandEmpty>
              {visibleModels.map(({ disabled, id: modelId }) => (
                <CommandItem
                  className="pr-4"
                  disabled={disabled}
                  key={modelId}
                  onSelect={() => {
                    if (disabled) return;
                    onValueChange(modelId);
                    setOpen(false);
                  }}
                  title={disabled ? translateUi("该模型已在供应商配置中停用", "This model is disabled in provider settings") : undefined}
                  value={modelId}
                >
                  <span
                    className={`truncate font-mono text-xs ${
                      disabled ? "text-muted-foreground" : ""
                    }`}
                  >
                    {modelId}
                  </span>
                  {disabled ? (
                    <span className="ml-auto flex shrink-0 items-center gap-1 text-[10px] text-muted-foreground">
                      <LockKeyhole className="size-3" />
                      {translateUi("已停用", "Disabled")}
                    </span>
                  ) : modelId === value ? (
                    <span className="ml-auto text-xs">✓</span>
                  ) : null}
                </CommandItem>
              ))}
            </ScrollArea>
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  );
}

/** 子序列式模糊匹配："glm5" 可命中 "glm-5.1"。 */
function fuzzyMatchesModelId(text: string, query: string): boolean {
  let index = 0;
  for (const char of text) {
    if (index < query.length && char === query[index]) index += 1;
  }
  return index === query.length;
}

function HostBridgeHint({ status }: { status?: HostBridgeStatus }) {
  useUiLocale();
  // 仅当工作区配置了依赖宿主服务的本地 loopback provider（Ollama 等）时提示；
  // 容器化部署按宿主访问策略分别展示：bridge（安全桥接）或 direct（可信桌面
  // 直连）；源码模式或无关 provider 不打扰。
  if (!status?.has_local_loopback_providers) return null;
  if (status.host_access_mode === "direct") {
    if (status.host_gateway_reachable === true) return null;
    return (
      <div className="mx-5 mt-5 rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900 dark:border-amber-900 dark:bg-amber-950/30 dark:text-amber-200">
        <p className="font-medium">{translateUi("可信桌面直连已启用，但宿主机网关不可达", "Trusted desktop access is enabled, but the host gateway is unreachable")}</p>
        <p className="mt-1 whitespace-pre-line text-xs leading-relaxed">
          {status.guidance}
        </p>
      </div>
    );
  }
  if (!status.host_bridge_url) return null;
  const ready = status.bridge_reachable === true && status.bridge_token_ready;
  const title = ready
    ? translateUi("宿主机 Host Service Bridge 已就绪", "Host Service Bridge is ready")
    : translateUi("要使用本机模型服务，请先启动宿主机 Host Service Bridge", "Start Host Service Bridge to use local model services");
  return (
    <div
      className={
        ready
          ? "mx-5 mt-5 rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-900 dark:border-emerald-900 dark:bg-emerald-950/30 dark:text-emerald-200"
          : "mx-5 mt-5 rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900 dark:border-amber-900 dark:bg-amber-950/30 dark:text-amber-200"
      }
    >
      <p className="font-medium">{title}</p>
      {!ready && (
        <p className="mt-1 whitespace-pre-line text-xs leading-relaxed">
          {status.guidance}
        </p>
      )}
      {ready && status.bridge_reachable === true && (
        <p className="mt-1 text-xs">
          bridge：{status.host_bridge_url}
          {status.auto_derived ? translateUi("（自动推导）", "(Automatic)") : ""}
        </p>
      )}
    </div>
  );
}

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
    mutationFn: discoverProviderModels,
    onSuccess: (result) => {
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
                {translateUi("共", "Total ")} {filteredProviders.length} {translateUi("个连接", " connections")}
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
                const supportsBalance = providerSupportsBalance(provider);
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
                const protocolDescription = isOfficialOpenAi
                  ? providerSpec?.label ?? provider.provider_type
                  : isDeepSeek
                    ? "OpenAI-compatible Chat"
                    : isAnthropic
                      ? "Anthropic Messages"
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
                        {!isModelProvider && provider.provider_type !== "local_mock" ? (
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
                        {!isModelProvider && providerSpec?.requires_base_url ? (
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

const IMAGE_SEARCH_MODE_FILTERS: Array<{
  value: "all" | "text" | "image" | "both";
  label: string;
}> = [
  { value: "all", get label() { return translateUi("全部", "All") } },
  { value: "text", get label() { return translateUi("文搜图", "Text-to-image search") } },
  { value: "image", get label() { return translateUi("图搜图", "Reverse image search") } },
  { value: "both", get label() { return translateUi("都支持", "Both supported") } },
];

/** 文搜图/图搜图供应商行内标签：免费徽标 + 能力 tag。 */
function ImageSearchBadges({ spec }: { spec: ProviderTypeCatalogItem }) {
  useUiLocale();
  const modes = spec.image_search_modes ?? [];
  const hasText = modes.includes("text");
  const hasImage = modes.includes("image");
  const modeLabel = hasText
    ? hasImage
      ? translateUi("都支持", "Both supported")
      : translateUi("仅文搜图", "Text-to-image search only")
    : hasImage
      ? translateUi("仅图搜图", "Reverse image search only")
      : null;
  return (
    <>
      {spec.is_free ? (
        <span className="rounded-md border border-emerald-500/30 bg-emerald-500/10 px-1.5 py-0.5 text-[10px] font-medium text-emerald-600 dark:text-emerald-400">
          {translateUi("免费", "Free")}
        </span>
      ) : null}
      {modeLabel ? (
        <span
          className={`rounded-md border px-1.5 py-0.5 text-[10px] font-medium ${
            hasText && hasImage
              ? "border-violet-500/30 bg-violet-500/10 text-violet-600 dark:text-violet-300"
              : "border-sky-500/30 bg-sky-500/10 text-sky-600 dark:text-sky-300"
          }`}
        >
          {modeLabel}
        </span>
      ) : null}
    </>
  );
}

function providerRoleLabel(role: ProviderRole) {
  switch (role) {
    case "model":
      return translateUi("模型", "Model");
    case "image_generation":
      return translateUi("图片生成", "Image generation");
    case "vision":
      return translateUi("识图 / 视觉", "Image understanding / vision");
    case "search":
      return translateUi("搜索", "Search");
    case "image_search":
      return translateUi("文搜图 / 图搜图", "Text / reverse image search");
    case "fetch":
      return "网页抓取";
    case "memory":
      return translateUi("共同记忆", "Shared memory");
    case "transcription":
      return translateUi("语音转写", "Transcription");
    case "tts":
      return translateUi("语音合成", "Text-to-speech");
    case "embedding":
      return "Embedding";
  }
}

function ProviderBalanceDialog({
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

function isOfficialOpenAiProvider(
  provider: Pick<Provider, "provider_type" | "base_url">,
) {
  if (
    !["openai_responses", "openai_images"].includes(provider.provider_type) ||
    !provider.base_url
  )
    return false;
  try {
    const url = new URL(provider.base_url);
    return (
      url.protocol === "https:" &&
      url.hostname.toLowerCase() === "api.openai.com" &&
      !url.port &&
      !url.username &&
      !url.password &&
      ["/", "/v1"].includes(url.pathname.replace(/\/+$/, "") || "/") &&
      !url.search &&
      !url.hash
    );
  } catch {
    return false;
  }
}

function stringifyExtraHeaders(headers: Record<string, string>): string {
  if (!Object.keys(headers).length) return "";
  return JSON.stringify(headers, null, 2);
}

function parseExtraHeadersInput(input: string): Record<string, string> {
  const trimmed = input.trim();
  if (!trimmed) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    throw new Error(translateUi("请求头必须是合法 JSON 对象，例如 {\"X-Foo\":\"bar\"}", "Headers must be a valid JSON object, for example {\"X-Foo\":\"bar\"}"));
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(translateUi("请求头必须是 JSON 对象（不是数组或字符串）", "Headers must be a JSON object, not an array or string"));
  }
  const headers: Record<string, string> = {};
  for (const [rawKey, rawValue] of Object.entries(
    parsed as Record<string, unknown>,
  )) {
    const key = String(rawKey).trim();
    const value =
      typeof rawValue === "string"
        ? rawValue.trim()
        : String(rawValue ?? "").trim();
    if (!key || !value) continue;
    headers[key] = value;
  }
  return headers;
}

type QuickProtocol = "openai" | "anthropic";

function deviceLogin(type: string) {
  return type === "github_copilot" || type === "codex_chatgpt";
}

type QuickProvider = {
  id: string;
  name: string;
  description: string;
  baseUrl: string;
  brandId: string;
  iconUrl: string;
  protocol: QuickProtocol;
  keyUrl?: string;
  defaultModel?: string;
  endpoints?: Partial<Record<QuickProtocol, string>>;
  models?: Partial<Record<QuickProtocol, string>>;
};

const QUICK_PROVIDERS: QuickProvider[] = [
  { id: "openai", name: "OpenAI", get description() { return translateUi("官方 Responses API", "Official Responses API") }, baseUrl: "https://api.openai.com/v1", brandId: "openai", iconUrl: openAiMark, protocol: "openai", keyUrl: "https://platform.openai.com/api-keys" },
  { id: "deepseek", name: "DeepSeek", get description() { return translateUi("OpenAI 兼容接口", "OpenAI-compatible API") }, baseUrl: "https://api.deepseek.com", brandId: "deepseek", iconUrl: deepseekBrandMark, protocol: "openai", keyUrl: "https://platform.deepseek.com/api_keys" },
  { id: "qwen", get name() { return translateUi("通义千问", "Qwen") }, get description() { return translateUi("阿里云 Model Studio", "Alibaba Cloud Model Studio") }, baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1", brandId: "qwen", iconUrl: qwenMark, protocol: "openai", keyUrl: "https://bailian.console.aliyun.com/?tab=model#/api-key" },
  { id: "gemini", name: "Google Gemini", get description() { return translateUi("OpenAI 兼容接口", "OpenAI-compatible API") }, baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai/", brandId: "gemini", iconUrl: googleGeminiMark, protocol: "openai", keyUrl: "https://aistudio.google.com/apikey" },
  { id: "mimo", name: "Xiaomi MiMo", get description() { return translateUi("OpenAI / Anthropic 兼容", "OpenAI / Anthropic compatible") }, baseUrl: "https://api.xiaomimimo.com/v1", brandId: "mimo", iconUrl: xiaomiMark, protocol: "openai", keyUrl: "https://platform.xiaomimimo.com/#/console/api-keys", defaultModel: "mimo-v2.5-pro", endpoints: { openai: "https://api.xiaomimimo.com/v1", anthropic: "https://api.xiaomimimo.com/anthropic" }, models: { openai: "mimo-v2.5-pro", anthropic: "mimo-v2.5-pro" } },
  { id: "anthropic", name: "Anthropic", description: "Claude Messages API", baseUrl: "https://api.anthropic.com", brandId: "anthropic", iconUrl: anthropicMark, protocol: "anthropic", keyUrl: "https://platform.claude.com/settings/keys" },
  { id: "qianfan", name: "Baidu Qianfan Coding Plan", get description() { return translateUi("Anthropic 兼容接口", "Anthropic-compatible API") }, baseUrl: "https://qianfan.baidubce.com/anthropic/coding", brandId: "qianfan", iconUrl: baiduMark, protocol: "anthropic", keyUrl: "https://console.bce.baidu.com/qianfan/ais/console/applicationConsole/application", defaultModel: "qianfan-code-latest", models: { anthropic: "qianfan-code-latest" } },
  { id: "volc_agentplan", get name() { return translateUi("火山 Agentplan", "Volcengine Agentplan") }, get description() { return translateUi("Anthropic 兼容接口", "Anthropic-compatible API") }, baseUrl: "https://ark.cn-beijing.volces.com/api/coding", brandId: "volc_agentplan", iconUrl: bytedanceMark, protocol: "anthropic", keyUrl: "https://www.volcengine.com/activity/codingplan", defaultModel: "ark-code-latest", models: { anthropic: "ark-code-latest" } },
  { id: "openrouter", name: "OpenRouter", get description() { return translateUi("Anthropic 兼容接口", "Anthropic-compatible API") }, baseUrl: "https://openrouter.ai/api", brandId: "openrouter", iconUrl: openrouterMark, protocol: "anthropic", keyUrl: "https://openrouter.ai/keys", defaultModel: "anthropic/claude-sonnet-5", models: { anthropic: "anthropic/claude-sonnet-5" } },
  { id: "longcat", name: "Longcat", get description() { return translateUi("Anthropic 兼容接口", "Anthropic-compatible API") }, baseUrl: "https://api.longcat.chat/anthropic", brandId: "longcat", iconUrl: longcatMark, protocol: "anthropic", keyUrl: "https://longcat.chat/platform/api_keys", defaultModel: "LongCat-2.0", models: { anthropic: "LongCat-2.0" } },
  { id: "kimi", name: "Kimi", get description() { return translateUi("Anthropic 兼容接口", "Anthropic-compatible API") }, baseUrl: "https://api.moonshot.cn/anthropic", brandId: "kimi", iconUrl: moonshotMark, protocol: "anthropic", keyUrl: "https://platform.kimi.com/console/api-keys", defaultModel: "kimi-k2.7-code", models: { anthropic: "kimi-k2.7-code" } },
  { id: "kimi_coding", name: "Kimi For Coding", get description() { return translateUi("Anthropic 兼容 Coding Plan", "Anthropic-compatible Coding Plan") }, baseUrl: "https://api.kimi.com/coding/", brandId: "kimi_coding", iconUrl: moonshotMark, protocol: "anthropic", keyUrl: "https://www.kimi.com/code/", defaultModel: "kimi-for-coding", models: { anthropic: "kimi-for-coding" } },
  { id: "modelscope", name: "ModelScope", get description() { return translateUi("Anthropic 兼容接口", "Anthropic-compatible API") }, baseUrl: "https://api-inference.modelscope.cn", brandId: "modelscope", iconUrl: modelscopeMark, protocol: "anthropic", keyUrl: "https://modelscope.cn/my/myaccesstoken", defaultModel: "ZhipuAI/GLM-5.1", models: { anthropic: "ZhipuAI/GLM-5.1" } },
  { id: "minimax", name: "MiniMax", get description() { return translateUi("OpenAI 兼容接口", "OpenAI-compatible API") }, baseUrl: "https://api.minimaxi.com/v1", brandId: "minimax", iconUrl: minimaxMark, protocol: "openai", keyUrl: "https://platform.minimaxi.com/user-center/basic-information/interface-key" },
  { id: "ollama", name: "Ollama", get description() { return translateUi("本地模型（无需 API Key）", "Local model (no API key)") }, baseUrl: "http://127.0.0.1:11434/v1", brandId: "ollama", iconUrl: ollamaMark, protocol: "openai" },
];

type RoleQuickProvider = {
  id: string;
  name: string;
  description: string;
  baseUrl: string;
  brandId?: string;
  iconUrl?: string;
  keyUrl?: string;
  providerType: string;
  protocol?: QuickProtocol;
  defaultModel?: string;
  endpoints?: QuickProvider["endpoints"];
  models?: QuickProvider["models"];
  isCustom?: boolean;
};

function roleQuickProviders(
  role: ProviderRole,
  catalog: ProviderTypeCatalogItem[],
): RoleQuickProvider[] {
  const findType = (providerType: string) =>
    catalog.find(
      (item) => item.create_allowed && item.provider_type === providerType,
    );
  const compatibleChat = findType("openai_compatible_chat");
  const qwenChat = findType("qwen");
  const ollamaChat = findType("ollama");
  const openAi = findType("openai_responses");
  const openAiVision = findType("openai_responses_vision");
  const compatibleVision = findType("openai_compatible_vision");
  const openAiImages = findType("openai_images");
  const compatibleTranscription = findType("openai_compatible_transcription");
  const compatibleEmbedding = findType("openai_compatible_embedding");
  const ollamaEmbedding = findType("ollama_embedding");

  if (role === "model") {
    const providers: RoleQuickProvider[] = QUICK_PROVIDERS.flatMap((preset) => {
      const providerType =
        preset.id === "openai"
          ? openAi?.provider_type
          : preset.id === "qwen"
            ? (qwenChat ?? compatibleChat)?.provider_type
            : preset.id === "ollama"
              ? ollamaChat?.provider_type
              : preset.protocol === "anthropic"
                ? findType("anthropic_messages")?.provider_type
                : compatibleChat?.provider_type;
      return providerType ? [{ ...preset, providerType }] : [];
    });
    const logins = catalog.filter((item) => item.create_allowed && deviceLogin(item.provider_type)).map((item) => ({
      id: item.provider_type,
      providerType: item.provider_type,
      name: item.provider_type === "codex_chatgpt" ? "ChatGPT" : item.label,
      description: translateUi("账号登录", "Sign in"),
      iconUrl: item.provider_type === "codex_chatgpt" ? openAiMark : githubMark,
      baseUrl: item.default_base_url ?? "",
    }));
    providers.splice(1, 0, ...logins);
    return providers;
  }

  if (role === "vision") {
    return QUICK_PROVIDERS.flatMap((preset) => {
      if (
        preset.id === "deepseek" ||
        preset.protocol === "anthropic"
      )
        return [];
      const providerType =
        preset.id === "openai"
          ? openAiVision?.provider_type
          : compatibleVision?.provider_type;
      return providerType ? [{ ...preset, providerType }] : [];
    });
  }

  if (role === "image_generation" && openAiImages) {
    const imageBrands = new Set(["openai", "gemini", "qwen"]);
    return QUICK_PROVIDERS.filter((preset) => imageBrands.has(preset.id)).map(
      (preset) => ({ ...preset, providerType: openAiImages.provider_type }),
    );
  }

  // Embedding / transcription: expose 通义千问 as a first-class quick brand
  // alongside OpenAI, both on the OpenAI-compatible wire protocol.
  if (role === "transcription" && compatibleTranscription) {
    return [
      {
        id: "qwen",
        name: translateUi("通义千问", "Qwen"),
        description: "DashScope ASR（qwen3-asr-flash）",
        baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
        brandId: "qwen",
        iconUrl: qwenMark,
        keyUrl:
          "https://bailian.console.aliyun.com/?tab=model#/api-key",
        providerType: compatibleTranscription.provider_type,
      },
      {
        id: "openai",
        name: "OpenAI",
        description: translateUi("官方 Audio Transcriptions", "Official Audio Transcriptions"),
        baseUrl: "https://api.openai.com/v1",
        brandId: "openai",
        iconUrl: openAiMark,
        keyUrl: "https://platform.openai.com/api-keys",
        providerType: compatibleTranscription.provider_type,
      },
    ];
  }

  if (role === "embedding" && compatibleEmbedding) {
    return [
      {
        id: "qwen",
        name: translateUi("通义千问", "Qwen"),
        description: "text-embedding-v4（DashScope）",
        baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
        brandId: "qwen",
        iconUrl: qwenMark,
        keyUrl:
          "https://bailian.console.aliyun.com/?tab=model#/api-key",
        providerType: compatibleEmbedding.provider_type,
      },
      {
        id: "openai",
        name: "OpenAI",
        description: translateUi("官方 Embeddings", "Official Embeddings"),
        baseUrl: "https://api.openai.com/v1",
        brandId: "openai",
        iconUrl: openAiMark,
        keyUrl: "https://platform.openai.com/api-keys",
        providerType: compatibleEmbedding.provider_type,
      },
      ...(ollamaEmbedding
        ? [
            {
              id: "ollama",
              name: "Ollama",
              description: translateUi("本地 Embeddings（nomic-embed-text 等）", "Local embeddings (such as nomic-embed-text)"),
              baseUrl: "http://127.0.0.1:11434/v1",
              brandId: "ollama",
              iconUrl: ollamaMark,
              providerType: ollamaEmbedding.provider_type,
            },
          ]
        : []),
    ];
  }

  return catalog
    .filter((item) => item.create_allowed && item.role === role)
    .map((item) => ({
      id: item.provider_type,
      name: item.label,
      description: item.is_free ? `免费 · ${item.description}` : item.description,
      baseUrl: item.default_base_url ?? "",
      brandId: item.brand_id ?? undefined,
      iconUrl:
        item.brand_id === "openai" || item.brand_id === "openai_compatible"
          ? openAiMark
          : (brandIcon(item.brand_id) ?? item.brand_icon_url ?? undefined),
      keyUrl: item.key_management_url ?? undefined,
      providerType: item.provider_type,
    }));
}

function CodexDeviceLoginPanel({
  hasCredential,
  onAuthorized,
}: {
  hasCredential: boolean;
  onAuthorized: (secret: string, planType: string | null) => void;
}) {
  useUiLocale();
  const [login, setLogin] = useState<CodexDeviceLoginStart | null>(null);
  const [error, setError] = useState<string>();
  const [waiting, setWaiting] = useState(false);

  const start = useMutation({
    mutationFn: startCodexDeviceLogin,
    onSuccess: (data) => {
      setError(undefined);
      setLogin(data);
      setWaiting(true);
      window.open(data.verification_url, "_blank", "noopener,noreferrer");
    },
    onError: (mutationError: Error) => setError(mutationError.message),
  });

  useEffect(() => {
    if (!login || !waiting) return;
    let cancelled = false;
    let polling = false;
    let consecutiveFailures = 0;
    // The device code expires after 15 minutes upstream; stop polling then so
    // a forgotten dialog cannot keep calling the login endpoint forever.
    const deadline = Date.now() + 15 * 60 * 1000;
    const timer = window.setInterval(async () => {
      if (cancelled || polling) return;
      if (Date.now() > deadline) {
        setWaiting(false);
        setError(translateUi("设备码已过期，请重新发起直登。", "Device code expired. Start sign-in again."));
        return;
      }
      polling = true;
      try {
        const result = await pollCodexDeviceLogin({
          device_auth_id: login.device_auth_id,
          user_code: login.user_code,
        });
        if (cancelled) return;
        consecutiveFailures = 0;
        setError(undefined);
        if (result.status !== "authorized" || !result.api_key) return;
        setWaiting(false);
        onAuthorized(result.api_key, result.plan_type);
        toast.success(translateUi("Codex 直登成功，凭据已填入", "Codex sign-in complete. Credentials filled in"));
      } catch (pollError) {
        if (cancelled) return;
        consecutiveFailures += 1;
        // A single proxy/network hiccup must not abort the device-code login:
        // keep polling and only give up after repeated consecutive failures.
        if (consecutiveFailures >= 3) {
          setWaiting(false);
          setError(
            pollError instanceof Error
              ? pollError.message
              : translateUi("Codex 直登轮询失败", "Codex sign-in polling failed"),
          );
        } else {
          setError(
            pollError instanceof Error
              ? `直登轮询暂时失败（${pollError.message}），正在重试…`
              : translateUi("直登轮询暂时失败，正在重试…", "Sign-in polling failed temporarily. Retrying…"),
          );
        }
      } finally {
        polling = false;
      }
    }, Math.max(1, login.interval_seconds) * 1000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [login, waiting, onAuthorized]);

  return (
    <div className="space-y-2 rounded-xl border bg-muted/25 p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-xs font-medium">
          {translateUi("使用 ChatGPT 账号直登（设备码授权）", "Sign in with ChatGPT (device authorization)")}
        </p>
        <Button
          disabled={start.isPending || waiting}
          onClick={() => start.mutate()}
          size="xs"
          type="button"
          variant="outline"
        >
          <LockKeyhole className="size-3" />
          {waiting ? translateUi("等待授权…", "Waiting for authorization…") : hasCredential ? translateUi("重新直登", "Sign in again") : translateUi("开始直登", "Start sign-in")}
        </Button>
      </div>
      {login ? (
        <div className="space-y-1.5">
          <p className="text-xs text-muted-foreground">
            {translateUi("在打开的页面输入配对码后完成授权；本页会自动收取凭据。", "Enter the pairing code on the opened page. Credentials will be received here automatically.")}
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <code className="rounded-md border bg-background px-2 py-1 font-mono text-sm tracking-widest">
              {login.user_code}
            </code>
            <a
              className="text-xs text-primary underline-offset-4 hover:underline"
              href={login.verification_url}
              rel="noreferrer"
              target="_blank"
            >
              {translateUi("重新打开授权页 ↗", "Reopen authorization page ↗")}
            </a>
          </div>
        </div>
      ) : null}
      {error ? (
        <p className="text-xs text-destructive" role="alert">
          {error}
        </p>
      ) : null}
    </div>
  );
}

function CopilotDeviceLoginPanel({
  hasCredential,
  onAuthorized,
}: {
  hasCredential: boolean;
  onAuthorized: (secret: string) => void;
}) {
  useUiLocale();
  const [login, setLogin] = useState<CopilotDeviceLoginStart | null>(null);
  const [error, setError] = useState<string>();
  const [waiting, setWaiting] = useState(false);

  const start = useMutation({
    mutationFn: startCopilotDeviceLogin,
    onSuccess: (data) => {
      setError(undefined);
      setLogin(data);
      setWaiting(true);
      window.open(data.verification_url, "_blank", "noopener,noreferrer");
    },
    onError: (mutationError: Error) => setError(mutationError.message),
  });

  useEffect(() => {
    if (!login || !waiting) return;
    let cancelled = false;
    let polling = false;
    let consecutiveFailures = 0;
    const deadline = Date.now() + 15 * 60 * 1000;
    const timer = window.setInterval(async () => {
      if (cancelled || polling) return;
      if (Date.now() > deadline) {
        setWaiting(false);
        setError(translateUi("GitHub 设备码已过期，请重新授权。", "GitHub device code expired. Authorize again."));
        return;
      }
      polling = true;
      try {
        const result = await pollCopilotDeviceLogin({
          device_auth_id: login.device_auth_id,
          user_code: login.user_code,
        });
        if (cancelled) return;
        consecutiveFailures = 0;
        setError(undefined);
        if (result.status !== "authorized" || !result.api_key) return;
        setWaiting(false);
        onAuthorized(result.api_key);
        toast.success(translateUi("GitHub Copilot 授权成功，凭据已填入", "GitHub Copilot authorized. Credentials filled in"));
      } catch (pollError) {
        if (cancelled) return;
        consecutiveFailures += 1;
        // A single proxy/network hiccup must not abort the device-code login:
        // keep polling and only give up after repeated consecutive failures.
        if (consecutiveFailures >= 3) {
          setWaiting(false);
          setError(
            pollError instanceof Error
              ? pollError.message
              : translateUi("GitHub Copilot 授权轮询失败", "GitHub Copilot authorization polling failed"),
          );
        } else {
          setError(
            pollError instanceof Error
              ? `授权轮询暂时失败（${pollError.message}），正在重试…`
              : translateUi("授权轮询暂时失败，正在重试…", "Authorization polling failed temporarily. Retrying…"),
          );
        }
      } finally {
        polling = false;
      }
    }, Math.max(1, login.interval_seconds) * 1000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [login, waiting, onAuthorized]);

  return (
    <div className="space-y-2 rounded-xl border bg-muted/25 p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-xs font-medium">{translateUi("使用 GitHub 账号授权 Copilot", "Authorize Copilot with GitHub")}</p>
        <Button
          disabled={start.isPending || waiting}
          onClick={() => start.mutate()}
          size="xs"
          type="button"
          variant="outline"
        >
          <LockKeyhole className="size-3" />
          {waiting ? translateUi("等待授权…", "Waiting for authorization…") : hasCredential ? translateUi("重新授权", "Authorize again") : translateUi("开始授权", "Start authorization")}
        </Button>
      </div>
      {login ? (
        <div className="space-y-1.5">
          <p className="text-xs text-muted-foreground">
            {translateUi("在 GitHub 页面输入配对码；完成后本页会自动收取凭据。", "Enter the pairing code on GitHub. Credentials will appear here automatically.")}
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <code className="rounded-md border bg-background px-2 py-1 font-mono text-sm tracking-widest">
              {login.user_code}
            </code>
            <a
              className="text-xs text-primary underline-offset-4 hover:underline"
              href={login.verification_url}
              rel="noreferrer"
              target="_blank"
            >
              {translateUi("重新打开授权页 ↗", "Reopen authorization page ↗")}
            </a>
          </div>
        </div>
      ) : null}
      {error ? <p className="text-xs text-destructive" role="alert">{error}</p> : null}
    </div>
  );
}

function QuickBrandIcon({ iconUrl, name }: { iconUrl?: string; name: string }) {
  const [failedUrl, setFailedUrl] = useState<string>();
  if (!iconUrl || failedUrl === iconUrl) {
    return <Bot className="size-4 text-foreground" />;
  }
  return (
    <img
      alt={`${name} 图标`}
      className="size-6 object-contain"
      onError={() => setFailedUrl(iconUrl)}
      src={iconUrl}
    />
  );
}

function normalizedQuickEndpoint(value: string) {
  return value.trim().replace(/\/+$/, "").toLowerCase();
}

/** Client-side interception of Base URLs the backend could never issue. */
function isValidHttpUrl(value: string): boolean {
  try {
    const parsed = new URL(value.trim());
    return (
      (parsed.protocol === "http:" || parsed.protocol === "https:") &&
      Boolean(parsed.hostname)
    );
  } catch {
    return false;
  }
}

function isValidWsUrl(value: string): boolean {
  try {
    const parsed = new URL(value.trim());
    return (parsed.protocol === "ws:" || parsed.protocol === "wss:") && Boolean(parsed.hostname);
  } catch {
    return false;
  }
}

function invalidBaseUrlMessage(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) return translateUi("Base URL 不能为空", "Base URL is required");
  if (!/^[a-z][a-z0-9+.-]*:/i.test(trimmed) && !trimmed.startsWith("//")) {
    return `Base URL 缺少协议前缀，请填写以 http:// 或 https:// 开头的完整地址（如 https://${trimmed.split(/\s+/)[0]}）`;
  }
  return translateUi("Base URL 必须以 http:// 或 https:// 开头，且包含有效的主机名", "Base URL must start with http:// or https:// and contain a valid hostname");
}

/** 官方预设端点的主机名集合。这些端点不带 /v1 也是正确地址（如 DeepSeek 官方），不应误报缺路径。 */
const KNOWN_OFFICIAL_ORIGINS = new Set(
  QUICK_PROVIDERS.flatMap((preset) => [
    preset.baseUrl,
    ...Object.values(preset.endpoints ?? {}),
  ])
    .filter((endpoint): endpoint is string => Boolean(endpoint))
    .map((endpoint) => {
      try {
        return new URL(endpoint).host.toLowerCase();
      } catch {
        return "";
      }
    })
    .filter(Boolean),
);

/**
 * 识别"看起来缺少 API 路径前缀"的 Base URL 并给出提示。
 *
 * OpenAI 兼容网关的 API 根地址通常以 /v1 结尾（如 http://localhost:8080/v1）。
 * 若填成不带路径的网页地址（如 http://localhost:8080），请求会打到网站首页，
 * 后端解析不到 SSE 流而报 "Compatible Chat stream ended before completion"。
 * 已包含 /v1、/api、/anthropic 等 API 段的地址或官方厂商端点不提示。
 */
function missingApiPathHint(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  if (KNOWN_OFFICIAL_ORIGINS.has(url.host.toLowerCase())) return null;
  const path = url.pathname.replace(/\/+$/, "");
  if (/(^|\/)(v\d+|api|anthropic|openai|compatible-mode|responses)(\/|$)/i.test(path)) {
    return null;
  }
  return `该地址看起来是网站首页而不是 API 端点。多数 OpenAI 兼容网关要求以 /v1 结尾（如 ${url.origin}/v1）；漏填会导致聊天报 "Compatible Chat stream ended before completion"。`;
}

function isKnownQuickEndpoint(preset: RoleQuickProvider, value: string) {
  const normalized = normalizedQuickEndpoint(value);
  return Boolean(normalized) && Object.values(
    preset.endpoints ?? { [preset.protocol ?? "openai"]: preset.baseUrl },
  ).some(
    (endpoint) =>
      Boolean(endpoint) && normalizedQuickEndpoint(endpoint ?? "") === normalized,
  );
}

function providerQuickBrand(provider: Provider): QuickProvider | undefined {
  // The DeepSeek quick preset is the official-channel identity. Relay
  // stations whose base URL or display name merely mentions DeepSeek must
  // fall back to the generic icon instead of the DeepSeek brand mark.
  const preset = QUICK_PROVIDERS.find((item) => {
    const brandId = String(provider.capabilities.brand_id ?? "").toLowerCase();
    const baseUrl = normalizedQuickEndpoint(provider.base_url ?? "");
    const name = provider.display_name.toLowerCase();
    return (
      item.brandId === brandId ||
      Object.values(item.endpoints ?? { [item.protocol]: item.baseUrl }).some(
        (endpoint) => normalizedQuickEndpoint(endpoint ?? "") === baseUrl,
      ) ||
      name.includes(item.id) ||
      name.includes(item.name.toLowerCase())
    );
  });
  if (!preset) return undefined;
  if (preset.id === "deepseek" && !isOfficialDeepSeekProvider(provider)) {
    return undefined;
  }
  return preset;
}

function ProviderDialog({
  busy,
  catalog,
  catalogError,
  catalogPending,
  initialRole,
  onCreate,
  secretStoreAvailable,
}: {
  busy: boolean;
  catalog: ProviderTypeCatalogItem[];
  catalogError?: string;
  catalogPending: boolean;
  initialRole?: ProviderRole;
  onCreate: (payload: ProviderCreateRequest) => Promise<Provider>;
  secretStoreAvailable: boolean;
}) {
  useUiLocale();
  const [open, setOpen] = useState(false);
  const submitting = useRef(false);
  async function completeCreate(payload: ProviderCreateRequest) {
    if (busy || submitting.current) return;
    submitting.current = true;
    try {
      await onCreate(payload);
      setKey("");
      setOpen(false);
    } catch { /* keep input on failure; parent mutation displays the error */ }
    finally { submitting.current = false; }
  }
  const creatable = catalog.filter((item) => item.create_allowed);
  const ROLE_ORDER: ProviderRole[] = [
    "model",
    "vision",
    "image_generation",
    "search",
    "image_search",
    "fetch",
    "transcription",
    "tts",
    "embedding",
    "memory",
  ];
  const roles = (
    [...new Set(creatable.map((item) => item.role))] as ProviderRole[]
  ).sort(
    (a, b) =>
      (ROLE_ORDER.indexOf(a) === -1 ? 99 : ROLE_ORDER.indexOf(a)) -
      (ROLE_ORDER.indexOf(b) === -1 ? 99 : ROLE_ORDER.indexOf(b)),
  );
  const compatiblePreset = catalog.find(
    (item) =>
      item.create_allowed && item.provider_type === "openai_compatible_chat",
  );
  const openAiPreset = catalog.find(
    (item) => item.create_allowed && item.provider_type === "openai_responses",
  );
  const [name, setName] = useState("DeepSeek");
  const [role, setRole] = useState<ProviderRole>("model");
  const [type, setType] = useState("openai_compatible_chat");
  const [baseUrl, setBaseUrl] = useState("https://api.deepseek.com");
  const [key, setKey] = useState("");
  const [headersText, setHeadersText] = useState("");
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [showAllVendors, setShowAllVendors] = useState(false);
  const [speechDraft, setSpeechDraft] = useState<SpeechProviderDraft>(() =>
    speechDraftForModel(),
  );
  // DeepSeek is no longer a separate protocol — it is an OpenAI-compatible preset.
  const [deepSeekPresetActive, setDeepSeekPresetActive] = useState(true);
  const [quickPreset, setQuickPreset] = useState<string>("deepseek");

  const selected = catalog.find((item) => item.provider_type === type);
  const roleTypes = creatable.filter((item) => item.role === role);
  const quickProviders = roleQuickProviders(role, catalog);
  const activeQuickProvider = quickProviders.find((item) => item.id === quickPreset);
  const customPreset = role === "vision"
    ? roleTypes.find((item) => item.provider_type === "openai_compatible_vision")
    : role === "model" ? compatiblePreset : roleTypes[0];
  const customCard = { id: "compatible", name: translateUi("自定义连接", "Custom connection"), description: translateUi("手动配置", "Manual configuration"), iconUrl: undefined };
  // Reserve one slot for the custom entry: 8 vendors on desktop, 5 on mobile.
  const featuredCards = quickProviders.slice(0, 8);
  if (!showAllVendors && activeQuickProvider && !featuredCards.slice(0, 5).includes(activeQuickProvider)) {
    const index = featuredCards.indexOf(activeQuickProvider);
    if (index >= 0) featuredCards.splice(index, 1);
    featuredCards.splice(4, 0, activeQuickProvider);
  }
  const vendorCards = showAllVendors
    ? [...quickProviders.slice(0, 8), customCard, ...quickProviders.slice(8)]
    : [...featuredCards.slice(0, 8), customCard];
  const isSpeechRole = role === "transcription" || role === "tts";
  const speechModels = speechModelsForRole(catalog, role);
  const selectedSpeechModel = speechModels.find(
    (model) => model.id === speechDraft.modelId,
  );

  function selectSpeechModel(model: SpeechModelPreset) {
    const current = speechDraft;
    const next = speechDraftForModel(model);
    setSpeechDraft({
      ...next,
      name: current.name.trim() && current.modelId === model.id ? current.name : next.name,
      apiKey: current.apiKey,
    });
    setType(model.provider_type);
    setBaseUrl(model.default_base_url);
    setName(next.name);
    setKey(current.apiKey);
  }

  useEffect(() => {
    if (!catalog.length) return;
    if (!catalog.some((item) => item.provider_type === type && item.create_allowed)) {
      const preferred =
        compatiblePreset ??
        openAiPreset ??
        catalog.find((item) => item.create_allowed);
      if (preferred) {
        setType(preferred.provider_type);
        setRole(preferred.role);
        if (preferred.provider_type === "openai_compatible_chat") {
          setBaseUrl("https://api.deepseek.com");
          setName("DeepSeek");
          setDeepSeekPresetActive(true);
        } else {
          setBaseUrl(preferred.default_base_url ?? "");
          setName(preferred.label);
          setDeepSeekPresetActive(false);
        }
      }
    }
  }, [catalog, type, compatiblePreset, openAiPreset]);

  function applyCatalogItem(next: ProviderTypeCatalogItem) {
    setType(next.provider_type);
    setRole(next.role);
    setDeepSeekPresetActive(false);
    // A stale quick preset would keep stamping its brand_id and key link onto
    // a protocol the user picked manually. Non-model roles list the same
    // provider types as quick cards, so keep those in sync instead.
    setQuickPreset(
      roleQuickProviders(next.role, catalog).some(
        (item) => item.id === next.provider_type,
      )
        ? next.provider_type
        : "",
    );
    setBaseUrl(next.default_base_url ?? "");
    const nextSpeechModel = (next.speech_models ?? [])[0];
    if (nextSpeechModel) {
      setSpeechDraft(speechDraftForModel(nextSpeechModel));
      setKey("");
    }
    if (next.provider_type === "openai_responses") {
      setName("OpenAI");
      return;
    }
    if (next.provider_type === "openai_images") {
      setName("OpenAI Images");
      return;
    }
    if (next.provider_type === "anthropic_messages") {
      setName("Anthropic");
      return;
    }
    if (next.provider_type === "openai_compatible_chat") {
      setName(translateUi("自定义兼容服务", "Custom compatible service"));
      return;
    }
    setName(next.label);
  }

  function selectRole(nextRole: ProviderRole) {
    setKey("");
    setHeadersText("");
    setShowAllVendors(false);
    setRole(nextRole);
    const nextSpeechModels = speechModelsForRole(catalog, nextRole);
    if (nextSpeechModels.length) {
      selectSpeechModel(nextSpeechModels[0]);
      return;
    }
    const first = creatable.find((item) => item.role === nextRole);
    if (first) {
      applyCatalogItem(first);
    }
  }

  function selectType(nextType: string) {
    const next = catalog.find((item) => item.provider_type === nextType);
    if (!next) return;
    if (deviceLogin(nextType) || deviceLogin(type)) {
      setKey("");
      setHeadersText("");
      applyCatalogItem(next);
      return;
    }
    if (role === "model" && next.role === "model") {
      const nextProtocol: QuickProtocol =
        next.provider_type === "anthropic_messages" ? "anthropic" : "openai";
      if (activeQuickProvider && isKnownQuickEndpoint(activeQuickProvider, baseUrl)) {
        const nextEndpoint = activeQuickProvider.endpoints?.[nextProtocol];
        if (nextEndpoint && ["anthropic_messages", "openai_compatible_chat"].includes(nextType)) {
          setBaseUrl(nextEndpoint);
        } else if (nextType !== type && !(activeQuickProvider.id === "openai" && nextType === "openai_compatible_chat")) {
          setKey("");
          setHeadersText("");
          applyCatalogItem(next);
          return;
        }
      }
      setType(next.provider_type);
      return;
    }
    applyCatalogItem(next);
  }

  function selectQuickProvider(kind: string) {
    if (kind !== quickPreset) {
      setKey("");
      setHeadersText("");
    }
    if (kind === "compatible") {
      if (!customPreset) return;
      applyCatalogItem(customPreset);
      setQuickPreset(kind);
      return;
    }
    const preset = quickProviders.find((item) => item.id === kind);
    if (!preset) return;
    const next = catalog.find(
      (item) =>
        item.create_allowed && item.provider_type === preset.providerType,
    );
    if (!next) return;
    if (role === "model" && preset.id === "deepseek") {
      setQuickPreset(preset.id);
      setType(next.provider_type);
      setRole(next.role);
      setBaseUrl(preset.baseUrl);
      setName(preset.name);
      setDeepSeekPresetActive(true);
      return;
    }
    setType(next.provider_type);
    setRole(next.role);
    setDeepSeekPresetActive(false);
    setBaseUrl(preset.baseUrl);
    setName(preset.name);
    setQuickPreset(preset.id);
  }

  // For vendor-neutral "compatible" types the key console only matches while
  // the Base URL still points at the prefilled official endpoint.
  const normalizedBaseUrl = baseUrl.trim().replace(/\/+$/, "");
  const endpointPreset = activeQuickProvider && isKnownQuickEndpoint(activeQuickProvider, baseUrl)
    ? activeQuickProvider : undefined;
  const quickKeyUrl = endpointPreset?.keyUrl;
  const specKeyUrl =
    selected?.key_management_url &&
    (normalizedBaseUrl ===
        (selected.default_base_url ?? "").replace(/\/+$/, ""))
      ? selected.key_management_url
      : undefined;
  const apiKeyUrl = quickKeyUrl ?? specKeyUrl;
  const isCodex = type === "codex_chatgpt";
  const isCopilot = type === "github_copilot";
  const activeProtocol: QuickProtocol =
    type === "anthropic_messages" ? "anthropic" : "openai";

  function submit(event: FormEvent) {
    event.preventDefault();
    if (!selected) return;
    if (isSpeechRole) {
      try {
        void completeCreate(buildSpeechProviderPayload(speechDraft, selectedSpeechModel));
      } catch (error) {
        toast.error(error instanceof Error ? error : translateUi("语音 Provider 配置不完整", "Speech provider configuration is incomplete"));
      }
      return;
    }
    // Intercept unusable endpoints before the request reaches the backend
    // probe: a URL without an http(s) protocol can never be issued.
    if (selected.requires_base_url && !trimmedBaseUrl) {
      toast.error(translateUi("该 Provider 需要填写 Base URL 才能创建", "This provider requires a base URL"));
      return;
    }
    if (trimmedBaseUrl && !baseUrlValid) {
      toast.error(invalidBaseUrlMessage(trimmedBaseUrl));
      return;
    }
    let extraHeaders: Record<string, string> = {};
    try {
      extraHeaders = parseExtraHeadersInput(headersText);
    } catch (error) {
      setShowAdvanced(true);
      toast.error(error instanceof Error ? error : translateUi("请求头格式不正确", "Invalid header format"));
      return;
    }
    const capabilities: Record<string, unknown> = {};
    if (Object.keys(extraHeaders).length) {
      capabilities.extra_headers = extraHeaders;
    }
    if (deepSeekPresetActive && endpointPreset?.id === "deepseek") {
      capabilities.model_family = "deepseek";
    }
    if (endpointPreset?.brandId) {
      capabilities.brand_id = endpointPreset.brandId;
    }
    if (role === "model" && endpointPreset?.defaultModel && !selected.supports_model_discovery) {
      capabilities.default_model = endpointPreset.models?.[activeProtocol] ?? endpointPreset.defaultModel;
    }
    if (role === "embedding" && endpointPreset?.brandId === "qwen") {
      capabilities.default_model = "text-embedding-v4";
      capabilities.default_embedding_model_id = "text-embedding-v4";
    }
    if (role === "embedding" && endpointPreset?.brandId === "openai") {
      capabilities.default_model = "text-embedding-3-small";
      capabilities.default_embedding_model_id = "text-embedding-3-small";
    }
    if (role === "embedding" && endpointPreset?.brandId === "ollama") {
      capabilities.default_model = "nomic-embed-text";
      capabilities.default_embedding_model_id = "nomic-embed-text";
    }
    void completeCreate({
      display_name: name.trim(),
      provider_type: selected.provider_type,
      base_url: trimmedBaseUrl || undefined,
      api_key: key.trim() || undefined,
      capabilities: Object.keys(capabilities).length ? capabilities : undefined,
    });
  }

  const isDeepSeekQuick = deepSeekPresetActive && endpointPreset?.id === "deepseek";
  const trimmedBaseUrl = baseUrl.trim();
  // The backend probe can never issue an endpoint without an http(s) protocol;
  // intercept such URLs before submission instead of surfacing a 500.
  const baseUrlValid =
    !trimmedBaseUrl || (role === "tts" ? isValidWsUrl(trimmedBaseUrl) : isValidHttpUrl(trimmedBaseUrl));
  const baseUrlPathHint = missingApiPathHint(trimmedBaseUrl);

  return (
    <Dialog
      open={open}
      onOpenChange={(open) => {
        if (busy || submitting.current) return;
        if (open) setShowAllVendors(false);
        setOpen(open);
        if (
          open &&
          initialRole &&
          creatable.some((item) => item.role === initialRole)
        ) {
          selectRole(initialRole);
        }
      }}
    >
      <DialogTrigger asChild>
        <Button disabled={catalogPending || Boolean(catalogError)} size="sm">
          <Plus className="size-4" />
          {translateUi("添加连接", "Add connection")}
        </Button>
      </DialogTrigger>
      <DialogContent className="max-h-[calc(100dvh-2rem)] overflow-hidden p-0 sm:max-w-2xl">
        <form
          className="flex min-h-0 max-h-[calc(100dvh-2rem)] flex-col"
          onSubmit={submit}
        >
          <DialogHeader className="shrink-0 px-4 pt-4 pr-12 sm:px-5">
            <DialogTitle>{translateUi("添加连接", "Add connection")}</DialogTitle>
            <DialogDescription className="sr-only">{translateUi("选择服务能力并配置连接。", "Choose a service capability and configure its connection.")}</DialogDescription>
          </DialogHeader>
          <div className="min-h-0 flex-1 space-y-3 overflow-y-auto px-4 py-3 sm:px-5">
            {catalogError ? (
              <p className="text-sm text-destructive" role="alert">
                {catalogError}
              </p>
            ) : null}
            <div className="space-y-2">
              <Label>{translateUi("服务能力", "Service capability")}</Label>
              <div
                className="flex flex-wrap gap-1"
                role="tablist"
                aria-label={translateUi("Provider 服务能力", "Provider capability")}
              >
                {roles.map((item) => (
                  <button
                    aria-selected={role === item}
                    className={`rounded-full border px-2.5 py-0.5 text-xs leading-5 font-medium transition-colors ${
                      role === item
                        ? "border-primary bg-primary text-primary-foreground"
                        : "border-border bg-background text-muted-foreground hover:border-primary/40 hover:text-foreground"
                    }`}
                    key={item}
                    onClick={() => selectRole(item)}
                    role="tab"
                    type="button"
                  >
                    {providerRoleLabel(item)}
                  </button>
                ))}
              </div>
            </div>
            {isSpeechRole ? (
              <div className="space-y-4 rounded-2xl border border-primary/20 bg-primary/[0.035] p-4">
                <div className="flex items-start justify-between gap-3">
                  <div>
                    <p className="text-sm font-semibold">{translateUi("选择已适配模型", "Select a supported model")}</p>
                    <p className="mt-1 text-xs leading-5 text-muted-foreground">
                      {translateUi("语音配置按模型能力生成，避免先选厂商再猜协议和参数。", "Speech settings follow model capabilities, including the required protocol and parameters.")}
                    </p>
                  </div>
                  <span className="rounded-full bg-primary/10 px-2 py-1 text-[10px] font-medium text-primary">
                    {role === "tts" ? "TTS" : "ASR"}
                  </span>
                </div>
                <div className="grid gap-2 sm:grid-cols-2">
                  {speechModels.map((model) => (
                    <button
                      aria-pressed={selectedSpeechModel?.id === model.id}
                      className={`rounded-xl border p-3 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${selectedSpeechModel?.id === model.id ? "border-primary bg-primary/10" : "border-border bg-background hover:border-primary/45"}`}
                      key={model.id}
                      onClick={() => selectSpeechModel(model)}
                      type="button"
                    >
                      <span className="block text-sm font-medium">{model.label}</span>
                      <span className="mt-1 block font-mono text-[11px] text-muted-foreground">{model.id}</span>
                      <span className="mt-1 line-clamp-2 block text-xs leading-5 text-muted-foreground">{model.description}</span>
                    </button>
                  ))}
                </div>
                {!speechModels.length ? (
                  <p className="rounded-lg border border-dashed p-3 text-xs text-muted-foreground">{translateUi("当前服务端尚未返回已适配的语音模型。", "The server has not returned any supported speech models.")}</p>
                ) : null}
                <div className="grid gap-3 sm:grid-cols-2">
                  <div className="space-y-2 sm:col-span-2">
                    <Label htmlFor="speech-name">{translateUi("显示名称", "Display name")}</Label>
                    <Input id="speech-name" value={speechDraft.name} onChange={(event) => setSpeechDraft((draft) => ({ ...draft, name: event.target.value }))} />
                  </div>
                  <div className="space-y-2 sm:col-span-2">
                    <Label htmlFor="speech-base-url">{translateUi("服务地址", "Service URL")}</Label>
                    <Input id="speech-base-url" value={speechDraft.baseUrl} onChange={(event) => { const value = event.target.value; setSpeechDraft((draft) => ({ ...draft, baseUrl: value })); setBaseUrl(value); }} placeholder={selectedSpeechModel?.default_base_url ?? "https://provider.example/v1"} />
                  </div>
                  {selectedSpeechModel?.purpose === "realtime" ? (
                    <div className="space-y-2 sm:col-span-2">
                      <Label htmlFor="speech-ws-url">{translateUi("实时 WebSocket 地址", "Realtime WebSocket URL")}</Label>
                      <Input id="speech-ws-url" value={speechDraft.websocketUrl} onChange={(event) => setSpeechDraft((draft) => ({ ...draft, websocketUrl: event.target.value }))} placeholder="wss://..." />
                    </div>
                  ) : null}
                  <div className="space-y-2 sm:col-span-2">
                    <Label htmlFor="speech-key">API Key{selected?.requires_secret ? translateUi("（必填）", "(Required)") : translateUi("（可选）", "(Optional)")}</Label>
                    <Input autoComplete="off" id="speech-key" type="password" value={speechDraft.apiKey} onChange={(event) => { const value = event.target.value; setSpeechDraft((draft) => ({ ...draft, apiKey: value })); setKey(value); }} placeholder={translateUi("仅提交一次", "Sent once only")} />
                  </div>
                  {selectedSpeechModel?.purpose === "tts" ? (
                    <>
                      <div className="space-y-2"><Label htmlFor="speech-voice">{translateUi("音色 ID", "Voice ID")}</Label><Input id="speech-voice" value={speechDraft.voice} onChange={(event) => setSpeechDraft((draft) => ({ ...draft, voice: event.target.value }))} /></div>
                      <div className="space-y-2"><Label htmlFor="speech-resource">{translateUi("资源 ID", "Resource ID")}</Label><Input id="speech-resource" value={speechDraft.resourceId} onChange={(event) => setSpeechDraft((draft) => ({ ...draft, resourceId: event.target.value }))} /></div>
                      <div className="space-y-2"><Label htmlFor="speech-rate">{translateUi("采样率", "Sample rate")}</Label><Input id="speech-rate" inputMode="numeric" value={speechDraft.sampleRate} onChange={(event) => setSpeechDraft((draft) => ({ ...draft, sampleRate: event.target.value }))} /></div>
                      <div className="space-y-2"><Label htmlFor="speech-speed">{translateUi("语速（-50 至 100）", "Speech rate (-50 to 100)")}</Label><Input id="speech-speed" inputMode="numeric" value={speechDraft.speechRate} onChange={(event) => setSpeechDraft((draft) => ({ ...draft, speechRate: event.target.value }))} /></div>
                    </>
                  ) : null}
                  {selectedSpeechModel?.purpose === "realtime" ? (
                    <>
                      <div className="space-y-2"><Label htmlFor="speech-sample-rate">{translateUi("采样率", "Sample rate")}</Label><Input id="speech-sample-rate" inputMode="numeric" value={speechDraft.sampleRate} onChange={(event) => setSpeechDraft((draft) => ({ ...draft, sampleRate: event.target.value }))} /></div>
                      <div className="space-y-2"><Label htmlFor="speech-silence">{translateUi("断句等待（毫秒）", "Endpoint delay (ms)")}</Label><Input id="speech-silence" inputMode="numeric" value={speechDraft.silenceMs} onChange={(event) => setSpeechDraft((draft) => ({ ...draft, silenceMs: event.target.value }))} /></div>
                      <div className="space-y-2"><Label htmlFor="speech-language">{translateUi("语言", "Language")}</Label><Input id="speech-language" value={speechDraft.language} onChange={(event) => setSpeechDraft((draft) => ({ ...draft, language: event.target.value }))} /></div>
                    </>
                  ) : null}
                </div>
              </div>
            ) : null}
            {!isSpeechRole ? <>
            <div className="space-y-2">
              <div className="flex items-center justify-between gap-2">
                <Label>{translateUi("快捷接入", "Quick setup")}</Label>
                {quickProviders.length > 5 ? (
                  <button
                    aria-controls="provider-create-vendors"
                    aria-expanded={showAllVendors}
                    className={`flex items-center gap-1 rounded-md px-1 py-0.5 text-xs text-muted-foreground hover:text-foreground ${quickProviders.length <= 8 ? "sm:hidden" : ""}`}
                    onClick={() => setShowAllVendors((current) => !current)}
                    type="button"
                  >
                    {showAllVendors ? translateUi("收起厂商", "Collapse providers") : translateUi("全部厂商", "All providers")}
                    <ChevronDown aria-hidden="true" className={`size-3.5 ${showAllVendors ? "rotate-180" : ""}`} />
                  </button>
                ) : null}
              </div>
              <div id="provider-create-vendors" className="grid grid-cols-2 gap-1.5 sm:grid-cols-3">
                {vendorCards.map((preset, index) => {
                  const custom = preset.id === "compatible";
                  const active = quickPreset === preset.id;
                  return (
                    <button
                      aria-pressed={active}
                      className={`${!showAllVendors && !custom && index >= 5 ? "hidden sm:flex" : "flex"} h-14 min-w-0 items-center gap-1.5 rounded-lg border px-2 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${active ? "border-primary bg-primary/10" : "border-border bg-background hover:border-primary/45 hover:bg-muted/35"}`}
                      disabled={catalogPending || (custom && !customPreset)}
                      key={preset.id}
                      onClick={() => selectQuickProvider(preset.id)}
                      title={`${preset.name} · ${preset.description}`}
                      type="button"
                    >
                      <span aria-hidden="true" className={`grid size-7 shrink-0 place-items-center rounded-md p-1 ${custom ? "bg-muted" : "bg-white ring-1 ring-black/5"}`}>
                        {custom ? <Plus className="size-4" /> : <QuickBrandIcon iconUrl={preset.iconUrl} name={preset.name} />}
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-xs font-medium">{preset.name}</span>
                        <span className="block truncate text-[10px] text-muted-foreground">{preset.description}</span>
                      </span>
                      {active ? <Check aria-hidden="true" className="size-3 shrink-0 text-primary" /> : null}
                    </button>
                  );
                })}
              </div>
            </div>
            <div className="flex items-center justify-between gap-2 border-t pt-3">
              <h3 className="text-sm font-semibold">{translateUi("连接配置", "Connection settings")}</h3>
              {endpointPreset ? (
                <span className="min-w-0 truncate text-xs text-muted-foreground">{endpointPreset.name} {translateUi("预设", "Preset")}</span>
              ) : null}
            </div>
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="min-w-0 space-y-1.5">
                <Label htmlFor="provider-name">{translateUi("显示名称", "Display name")}</Label>
                <Input id="provider-name" onChange={(event) => setName(event.target.value)} value={name} />
              </div>
              <div className="min-w-0 space-y-1.5">
                <Label htmlFor="provider-create-protocol">{translateUi("协议类型", "Protocol")}</Label>
                <Select disabled={!roleTypes.length} onValueChange={selectType} value={roleTypes.some((item) => item.provider_type === type) ? type : ""}>
                  <SelectTrigger id="provider-create-protocol" className="w-full">
                    <SelectValue placeholder={translateUi("当前能力下无可用协议", "No protocols available for this capability")}>
                      <span className="min-w-0 truncate">{roleTypes.find((item) => item.provider_type === type)?.label}</span>
                    </SelectValue>
                  </SelectTrigger>
                  <SelectContent position="popper" align="start" className="max-w-[calc(100vw-3rem)] sm:max-w-sm">
                    {roleTypes.map((item) => (
                      <SelectItem key={item.provider_type} value={item.provider_type} textValue={item.label} className="py-1.5 whitespace-normal">
                        <span className="block min-w-0">
                          <span className="block font-medium">{item.label}</span>
                          {item.description ? <span className="block text-xs leading-snug opacity-75">{item.description}</span> : null}
                        </span>
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            </div>
            <div className="space-y-2">
              <Label htmlFor="provider-url">
                Base URL{selected?.requires_base_url ? translateUi("（启用必填）", "(Required to enable)") : translateUi("（可选）", "(Optional)")}
              </Label>
              <Input
                id="provider-url"
                disabled={deviceLogin(type)}
                onChange={(event) => setBaseUrl(event.target.value)}
                placeholder={
                  isDeepSeekQuick
                    ? "https://api.deepseek.com"
                    : (selected?.default_base_url ?? "https://provider.example/v1")
                }
                value={baseUrl}
              />
              {trimmedBaseUrl && !baseUrlValid ? (
                <p className="text-xs text-destructive" role="alert">
                  {invalidBaseUrlMessage(trimmedBaseUrl)}
                </p>
              ) : null}
              {trimmedBaseUrl && baseUrlValid && baseUrlPathHint ? (
                <p className="text-xs text-amber-600 dark:text-amber-400" role="note">
                  {baseUrlPathHint}
                </p>
              ) : null}
            </div>
            <div className="space-y-2">
              <div className="flex items-center justify-between gap-2">
                <Label htmlFor="provider-key">
                  {isCodex
                    ? translateUi("Codex 凭据", "Codex credentials")
                    : isCopilot
                      ? translateUi("GitHub OAuth 凭据", "GitHub OAuth credentials")
                      : "API Key"}
                  {selected?.requires_secret ? translateUi("（启用必填）", "(Required to enable)") : translateUi("（可选）", "(Optional)")}
                </Label>
                {apiKeyUrl && !isCodex && !isCopilot ? (
                  <a
                    className="text-xs text-primary underline-offset-4 hover:underline"
                    href={apiKeyUrl}
                    rel="noreferrer"
                    target="_blank"
                  >
                    {translateUi("获取 API Key ↗", "Get API key ↗")}
                  </a>
                ) : null}
              </div>
              {isCodex ? (
                <CodexDeviceLoginPanel
                  hasCredential={Boolean(key)}
                  onAuthorized={(secret, planType) => {
                    setKey(secret);
                    setName(
                      planType ? `Codex（${planType}）` : translateUi("Codex 官方直登", "Official Codex sign-in"),
                    );
                  }}
                />
              ) : null}
              {isCopilot ? (
                <CopilotDeviceLoginPanel
                  hasCredential={Boolean(key)}
                  onAuthorized={(secret) => {
                    setKey(secret);
                    setName("GitHub Copilot");
                  }}
                />
              ) : null}
              <Input
                autoComplete="off"
                id="provider-key"
                onChange={(event) => setKey(event.target.value)}
                placeholder={
                  isCodex
                    ? translateUi("直登后自动填入，也可粘贴 ~/.codex/auth.json 内容", "Filled automatically after sign-in, or paste ~/.codex/auth.json")
                    : isCopilot
                      ? translateUi("授权后自动填入 GitHub OAuth token", "GitHub OAuth token is filled in after authorization")
                      : translateUi("仅提交一次", "Sent once only")
                }
                type="password"
                value={key}
              />
              {isCodex ? (
                <p className="text-xs leading-5 text-muted-foreground">
                  {translateUi("凭据为 ChatGPT OAuth 令牌，按订阅计划计费而非 API 额度。令牌会自动续期， 续期后的新令牌将加密保存。", "Uses ChatGPT OAuth tokens and your subscription, not API credits. Tokens refresh automatically and are stored encrypted.")}
                </p>
              ) : null}
              {isCopilot ? (
                <p className="text-xs leading-5 text-muted-foreground">
                  {translateUi("长期 GitHub OAuth token 会进入 Secret Store；调用时后端仅在内存中换取短期 Copilot token。", "The long-lived GitHub OAuth token is stored in the secret store. Short-lived Copilot tokens are exchanged in server memory only.")}
                </p>
              ) : null}
            </div>
            <Collapsible open={showAdvanced} onOpenChange={setShowAdvanced}>
              <CollapsibleTrigger asChild>
                <Button className="group -ml-2 gap-1 text-muted-foreground" size="sm" type="button" variant="ghost">
                  <ChevronRight aria-hidden="true" className="size-4 transition-transform group-data-[state=open]:rotate-90" />
                  {translateUi("高级配置", "Advanced configuration")}
                </Button>
              </CollapsibleTrigger>
              <CollapsibleContent className="space-y-2 pt-2">
                <Label htmlFor="provider-create-headers">{translateUi("自定义请求头（可选，中转站用）", "Custom headers (optional, for gateways)")}</Label>
                <Textarea
                  className="min-h-24 font-mono text-xs"
                  id="provider-create-headers"
                  onChange={(event) => setHeadersText(event.target.value)}
                  placeholder='{"X-Station-Token":"…"}'
                  value={headersText}
                />
                <p className="text-xs text-muted-foreground">
                  {translateUi("请输入 JSON 对象。Authorization / API Key 请使用上方凭据字段。", "Enter a JSON object. Use the credentials field above for Authorization or API keys.")}
                </p>
                {isDeepSeekQuick && type !== "openai_compatible_chat" ? (
                  <p className="text-xs text-muted-foreground">{translateUi("请确认 DeepSeek 端点支持所选协议。", "Confirm that the DeepSeek endpoint supports the selected protocol.")}</p>
                ) : null}
                {selected?.probe_notice ? (
                  <p className="text-xs text-muted-foreground">{translateUi("探测说明：", "Probe notes: ")}{selected.probe_notice}</p>
                ) : null}
                {selected?.documentation_url || isDeepSeekQuick ? (
                  <div className="flex flex-wrap gap-3 text-xs">
                    {selected?.documentation_url ? (
                      <a className="text-primary underline-offset-4 hover:underline" href={selected.documentation_url} rel="noreferrer" target="_blank">
                        {translateUi("官方文档 ↗", "Official documentation ↗")}
                      </a>
                    ) : null}
                    {isDeepSeekQuick ? (
                      <a className="text-primary underline-offset-4 hover:underline" href="https://api-docs.deepseek.com/" rel="noreferrer" target="_blank">
                        {translateUi("DeepSeek 文档 ↗", "DeepSeek documentation ↗")}
                      </a>
                    ) : null}
                  </div>
                ) : null}
              </CollapsibleContent>
            </Collapsible>
            {!secretStoreAvailable ? (
              <div className="flex items-start gap-2 rounded-xl border border-amber-200 bg-amber-50 p-3 text-xs text-amber-800 dark:border-amber-900 dark:bg-amber-950/25 dark:text-amber-200">
                <AlertTriangle className="mt-0.5 size-4 shrink-0" />
                {translateUi("当前系统安全凭据库不可用。可先不填 API Key 保存配置，恢复安全凭据库后再录入。", "The system credential store is unavailable. Save without an API key and add it when the store is restored.")}
              </div>
            ) : null}
            </> : null}
          </div>
          <DialogFooter className="mx-0 mb-0 shrink-0 flex-row justify-end rounded-none px-4 py-3 sm:px-5">
            <Button disabled={busy} onClick={() => { if (!submitting.current) setOpen(false); }} type="button" variant="outline">
              {translateUi("取消", "Cancel")}
            </Button>
            <Button
              disabled={
                busy || catalogPending || Boolean(catalogError) || !selected || !baseUrlValid ||
                (isSpeechRole ? !speechDraft.name.trim() || !selectedSpeechModel : !name.trim())
              }
              type="submit"
            >
              {busy ? translateUi("创建中…", "Creating…") : selected?.requires_secret && !(isSpeechRole ? speechDraft.apiKey : key).trim()
                ? translateUi("仅保存配置", "Save without connecting")
                : translateUi("保存并连接", "Save and connect")}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

const reasoningModes: Exclude<ThinkingMode, "off">[] = [
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];
const searchRoutes: SearchRoute[] = [
  "auto",
  "model_native",
  "external",
  "disabled",
  "local",
];

function normalizeDefaultSearchRoute(route: SearchRoute | undefined): SearchRoute {
  return route && searchRoutes.includes(route) ? route : "auto";
}

function normalizeReasoningParameter(value: unknown): ReasoningParameter {
  if (
    value === "reasoning_effort" ||
    value === "reasoning.effort" ||
    value === "enable_thinking" ||
    value === "thinking_budget" ||
    value === "thinking"
  ) {
    return value;
  }
  return "reasoning_effort";
}

function normalizeLoadedCapabilities(
  capabilities: ProviderModelCapabilities,
): ProviderModelCapabilities {
  const chatRatio = Number(capabilities.chat_compaction_ratio);
  const agentRatio = Number(capabilities.agent_compaction_ratio);
  const rawWindow = Number(capabilities.context_window_tokens);
  const contextWindow =
    Number.isFinite(rawWindow) && rawWindow >= 8_000 && rawWindow <= 10_000_000
      ? rawWindow
      : 256_000;
  const rawLimit = Number(capabilities.context_limit_tokens);
  const contextLimit =
    Number.isFinite(rawLimit) && rawLimit >= 8_000
      ? Math.min(rawLimit, contextWindow)
      : Math.min(204_000, contextWindow);
  return {
    ...capabilities,
    context_window_tokens: contextWindow,
    context_limit_tokens: contextLimit,
    context_window_source:
      contextWindow === rawWindow
        ? capabilities.context_window_source
        : "conservative_default",
    context_window_confidence:
      contextWindow === rawWindow
        ? capabilities.context_window_confidence
        : "unknown",
    reasoning_parameter: normalizeReasoningParameter(capabilities.reasoning_parameter),
    default_search_route: normalizeDefaultSearchRoute(capabilities.default_search_route),
    chat_compaction_ratio:
      Number.isFinite(chatRatio) && chatRatio >= 0.1 && chatRatio <= 1
        ? chatRatio
        : 0.9,
    agent_compaction_ratio:
      Number.isFinite(agentRatio) && agentRatio >= 0.1 && agentRatio <= 1
        ? agentRatio
        : 0.9,
  };
}

function emptyModelCapabilities(): ProviderModelCapabilities {
  return {
    // Unknown capabilities are explicitly opt-in, including the new max tier.
    reasoning_efforts: [],
    thinking_mapping: { off: null },
    default_thinking_mode: "off",
    reasoning_parameter: "reasoning_effort",
    thinking_required: false,
    hosted_web_search: false,
    hosted_web_fetch: false,
    hosted_image_search: false,
    supports_image_input: false,
    supports_video_input: false,
    supports_audio_input: false,
    supports_structured_output: false,
    supports_agent_tools: false,
    image_input_mode: "auto",
    default_search_route: "auto",
    capability_source: "user_declared",
    context_window_tokens: 256_000,
    context_limit_tokens: 204_000,
    context_window_source: "conservative_default",
    context_window_confidence: "unknown",
    max_output_tokens: 4_096,
    chat_compaction_ratio: 0.9,
    agent_compaction_ratio: 0.9,
  };
}

function parseThinkingMappingValue(
  value: string,
  parameter: ReasoningParameter,
): string | number | boolean | null {
  const normalized = value.trim();
  if (!normalized) return null;
  if (parameter === "enable_thinking") {
    return normalized.toLowerCase() === "true";
  }
  if (parameter === "thinking_budget") {
    const parsed = Number.parseInt(normalized, 10);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
  }
  return normalized;
}

function searchRouteLabel(route: SearchRoute) {
  switch (route) {
    case "model_native":
      return translateUi("仅原生", "Native only");
    case "external":
      return translateUi("仅外挂", "External only");
    case "auto":
      return translateUi("自动（有原生则原生，否则外挂搜索）", "Auto (native if available, otherwise external search)");
    case "disabled":
      return translateUi("关闭", "Off");
    case "local":
      return translateUi("本地搜索", "Local search");
  }
}

export function ModelCapabilitiesDialog({
  models,
  onClose,
  onConfigureBalance,
  onSaved,
  onSetDefault,
  onStatesSaved,
  provider,
}: {
  modelId: string;
  models: ProviderModelsResponse;
  onClose: () => void;
  onConfigureBalance: () => void;
  onSaved: (snapshot: ProviderModelCapabilityView) => void;
  onSetDefault: (modelId: string, modelStates?: Record<string, boolean>) => Promise<unknown>;
  /** Bulk model on/off switches committed; keeps the parent model cache fresh. */
  onStatesSaved: (result: ProviderModelStatesView) => void;
  provider: Provider;
}) {
  useUiLocale();
  const { confirm, dialog } = useActionConfirmation();
  const queryClient = useQueryClient();
  const providerWorkspaceId = String(currentWorkspaceQueryKey()[1]);
  const protocolCatalog = useQuery({
    queryKey: ["provider-catalog"],
    queryFn: listProviderCatalog,
  });
  const currentSpec = protocolCatalog.data?.find((item) => item.provider_type === provider.provider_type);
  const fixedLogin = deviceLogin(provider.provider_type);
  const protocolOptions = (protocolCatalog.data ?? []).filter((item) =>
    item.provider_type === provider.provider_type ||
    (!fixedLogin && !deviceLogin(item.provider_type) && item.create_allowed && item.role === currentSpec?.role),
  );
  // Per-model parameters open in a nested dialog.
  const [editModelId, setEditModelId] = useState<string | null>(null);
  const [baseUrl, setBaseUrl] = useState(provider.base_url ?? "");
  const [protocolType, setProtocolType] = useState(provider.provider_type);
  const [headers, setHeaders] = useState(() => stringifyExtraHeaders(providerExtraHeaders(provider)));
  const [savedConnection] = useState(() => ({ baseUrl, protocolType, headers }));
  const [showAddModel, setShowAddModel] = useState(false);
  const [secret, setSecret] = useState("");
  const [modelSearch, setModelSearch] = useState("");
  const [batchDeletingModels, setBatchDeletingModels] = useState(false);
  const [settingDefault, setSettingDefault] = useState(false);
  // The dialog can grow the list by pinning models manually, so it keeps its
  // own copy instead of reading the discovery-derived prop directly.
  const [modelsList, setModelsList] = useState(() => {
    const initial = mergeProviderModelLists(models, provider) ?? models;
    return { ...initial, models: sortProviderModels(initial.models) };
  });
  const [manualModelId, setManualModelId] = useState("");
  const [modelStates, setModelStates] = useState<Record<string, boolean>>(
    Object.fromEntries(modelsList.models.map((model) => [model.id, model.enabled !== false])),
  );
  const [defaultModelId, setDefaultModelId] = useState(() =>
    providerDefaultModelId(provider),
  );

  const latestModels = useQuery({
    gcTime: 0,
    queryKey: workspaceQueryKey(providerWorkspaceId, "provider-models", "capability-dialog", provider.id),
    queryFn: async () => {
      const result = await discoverProviderModels(provider.id);
      void queryClient.invalidateQueries({
        predicate: (query) =>
          query.queryKey[0] === "providers" ||
          (query.queryKey[0] === "workspace" &&
            query.queryKey[1] === providerWorkspaceId &&
            query.queryKey[2] === "providers"),
      });
      return result;
    },
    enabled: false,
    retry: false,
  });
  // Switches the user flipped in this dialog session are never overwritten by
  // a background refresh; everything else follows the persisted discovery.
  const touchedModelIds = useRef<Set<string>>(new Set());
  useEffect(() => {
    const discovered = latestModels.data ?? persistedProviderModels(provider);
    if (!discovered) return;
    const merged = mergeProviderModelLists(discovered, provider) ?? discovered;
    const mergedIds = new Set(merged.models.map((model) => model.id));
    setModelsList(merged);
    setModelStates((current) => {
      const next = { ...current };
      for (const model of merged.models) {
        if (touchedModelIds.current.has(model.id)) continue;
        next[model.id] = model.enabled !== false;
      }
      for (const id of Object.keys(next)) {
        if (!mergedIds.has(id)) delete next[id];
      }
      return next;
    });
  }, [latestModels.data, provider]);
  const addManualModel = useMutation({
    mutationFn: ({ ids }: { ids: string[]; select: boolean }) => syncProviderModelCatalogDefaults(provider.id, ids),
    onSuccess: (result, { select }) => {
      for (const model of result.models) {
        if (select) touchedModelIds.current.add(model.model_id);
        else touchedModelIds.current.delete(model.model_id);
      }
      setModelsList((current) => {
        const byId = new Map(current.models.map((model) => [model.id, model]));
        for (const snapshot of result.models) {
          const existing = byId.get(snapshot.model_id);
          byId.set(snapshot.model_id, {
            id: snapshot.model_id,
            roles: existing?.roles ?? ["llm"],
            streaming: existing?.streaming ?? true,
            remote: existing?.remote ?? true,
            enabled: snapshot.enabled ?? existing?.enabled ?? false,
            is_new: existing?.is_new,
            capabilities: snapshot.capabilities,
          });
        }
        return { ...current, models: sortProviderModels([...byId.values()]) };
      });
      setModelStates((current) => ({
        ...current,
        ...Object.fromEntries(
          result.models.map((model) => [
            model.model_id,
            select || (model.enabled ?? false),
          ]),
        ),
      }));
      setManualModelId("");
      for (const snapshot of result.models) onSaved(snapshot);
      void queryClient.invalidateQueries({ predicate: query => query.queryKey[0] === "providers" || (query.queryKey[0] === "workspace" && query.queryKey[1] === providerWorkspaceId && query.queryKey[2] === "providers") });
      toast.success(select ? translateUi("模型已添加，保存配置后启用", "Models added. Save settings to enable them.") :
        translateUi(`已添加 ${result.models.length} 个模型`, `Added ${result.models.length} models`));
    },
    onError: (error) => toast.error(error),
  });
  const removeModel = useMutation({
    mutationFn: (modelId: string) => deleteProviderModel(provider.id, modelId),
    onSuccess: (result) => {
      setModelsList((current) => ({
        ...current,
        models: current.models.filter((model) => model.id !== result.model_id),
      }));
      setModelStates((current) => {
        const next = { ...current };
        delete next[result.model_id];
        return next;
      });
      setDefaultModelId(result.default_model ?? "");
      queryClient.setQueryData<ProviderModelsResponse>(
        workspaceQueryKey(providerWorkspaceId, "provider-models", "capability-dialog", provider.id),
        (current) => current ? { ...current, models: current.models.filter((model) => model.id !== result.model_id) } : current,
      );
      void queryClient.invalidateQueries({ predicate: query => query.queryKey[0] === "providers" || (query.queryKey[0] === "workspace" && query.queryKey[1] === providerWorkspaceId && query.queryKey[2] === "providers") });
      toast.success(`已删除模型 ${result.model_id}`);
    },
    onError: (error) => toast.error(error),
  });
  const saveConfiguration = useMutation({
    mutationFn: (changes: ProviderUpdateRequest) => updateProvider(provider.id, changes, {
      headers: { "X-Workspace-ID": providerWorkspaceId },
    }),
    onSuccess: (updatedProvider, changes) => {
      setSecret("");
      queryClient.setQueryData<Provider[]>(workspaceQueryKey(providerWorkspaceId, "providers"), (current) =>
        current?.map((item) =>
          item.id === updatedProvider.id ? updatedProvider : item,
        ),
      );
      if (changes.model_states) {
        const states = updatedProvider.capabilities.model_states as Record<string, boolean> | undefined;
        onStatesSaved({
          provider_id: provider.id,
          states: states ?? changes.model_states,
          default_model: providerDefaultModelId(updatedProvider) || null,
        });
      }
      queryClient.removeQueries({ queryKey: workspaceQueryKey(providerWorkspaceId, "provider-model-capabilities", provider.id) });
      void queryClient.invalidateQueries({ queryKey: workspaceQueryKey(providerWorkspaceId, "provider-models", provider.id) });
      void queryClient.invalidateQueries({ queryKey: workspaceQueryKey(providerWorkspaceId, "provider-balance-status", provider.id) });
      void queryClient.invalidateQueries({ predicate: query => query.queryKey[0] === "providers" || (query.queryKey[0] === "workspace" && query.queryKey[1] === providerWorkspaceId && query.queryKey[2] === "providers") });
      toast.success(translateUi("供应商配置已保存", "Provider settings saved"));
      onClose();
    },
    onError: (error) => toast.error(error),
  });

  const connectionDirty = baseUrl.trim() !== savedConnection.baseUrl.trim() || protocolType !== savedConnection.protocolType || headers.trim() !== savedConnection.headers.trim();
  const modelsDirty = modelsList.models.some((model) => modelStates[model.id] !== (model.enabled !== false));
  const secretDirty = Boolean(secret.trim());
  const hasSaveableChanges = modelsDirty || connectionDirty || secretDirty;
  const unsavedSections = [
    modelsDirty && translateUi("模型开关", "Model availability"),
    connectionDirty && translateUi("连接配置", "Connection settings"),
    secretDirty && "Secret",
    Boolean(manualModelId.trim()) && translateUi("待添加的模型 ID", "Model IDs to add"),
  ].filter(Boolean);
  useSettingsDirty(`provider-configuration-${provider.id}`, unsavedSections.length > 0);
  const saving = saveConfiguration.isPending || addManualModel.isPending || settingDefault || removeModel.isPending || batchDeletingModels || latestModels.isFetching;
  const connectionPending = connectionDirty || secretDirty;
  const connectionUrl = baseUrl.trim();
  const selectedSpec = protocolOptions.find((item) => item.provider_type === protocolType);
  const urlError = !connectionUrl && selectedSpec?.requires_base_url
    ? translateUi("请填写 Base URL", "Base URL required")
    : connectionUrl && !isValidHttpUrl(connectionUrl) ? invalidBaseUrlMessage(connectionUrl) : null;
  const urlHint = urlError ? null : missingApiPathHint(connectionUrl);
  const configuredHeaderCount = (() => {
    try { return Object.keys(parseExtraHeadersInput(savedConnection.headers)).length; }
    catch { return 0; }
  })();

  function saveAll() {
    if (saving || !hasSaveableChanges || manualModelId.trim()) return;
    const changes: ProviderUpdateRequest = {};
    if (connectionDirty) {
      if (urlError) {
        toast.error(urlError);
        return;
      }
      try {
        changes.extra_headers = parseExtraHeadersInput(headers);
      } catch (error) {
        toast.error(error instanceof Error ? error : translateUi("请求头格式无效", "Invalid header format"));
        return;
      }
      if (protocolType !== savedConnection.protocolType) changes.provider_type = protocolType;
      if (!fixedLogin) changes.base_url = connectionUrl || null;
    }
    if (secretDirty) changes.api_key = secret.trim();
    if (modelsDirty) {
      changes.model_states = Object.fromEntries(modelsList.models
        .filter((model) => modelStates[model.id] !== (model.enabled !== false))
        .map((model) => [model.id, modelStates[model.id]]));
    }
    saveConfiguration.mutate(changes);
  }

  function addManualModelHandler(select = false) {
    if (saving || connectionPending) return;
    try {
      const ids = parseModelIds(manualModelId, modelsList.models.map((model) => model.id));
      if (!ids.length) { toast.error(translateUi("没有新的模型ID可添加", "No new model IDs to add")); return; }
      addManualModel.mutate({ ids, select });
    } catch (error) { toast.error(error instanceof Error ? error : translateUi("模型输入无效", "Invalid model input")); }
  }

  const overridesRaw = provider.capabilities.models;
  const overrideModelIds =
    overridesRaw &&
    typeof overridesRaw === "object" &&
    !Array.isArray(overridesRaw)
      ? Object.entries(overridesRaw as Record<string, ProviderModelCapabilities>)
        .filter(([, snapshot]) => snapshot?.override_fields?.length || snapshot?.capability_source === "user_declared")
        .map(([id]) => id)
      : [];
  const orderedModels = sortProviderModels(modelsList.models);
  const visibleModels = (() => {
    const query = modelSearch.trim().toLowerCase();
    if (!query) return orderedModels;
    return orderedModels
      .map((model) => ({
        model,
        score: model.id.toLowerCase().includes(query)
          ? 0
          : fuzzyMatchesModelId(model.id.toLowerCase(), query)
            ? 1
            : -1,
      }))
      .filter((entry) => entry.score >= 0)
      .sort(
        (left, right) =>
          left.score - right.score ||
          Number(Boolean(right.model.is_new)) - Number(Boolean(left.model.is_new)),
      )
      .map((entry) => entry.model);
  })();
  const targetModels = modelSearch.trim() ? visibleModels : orderedModels;
  const allTargetSelected =
    targetModels.length > 0 &&
    targetModels.every((model) => modelStates[model.id] === true);
  const anyTargetSelected = targetModels.some(
    (model) => modelStates[model.id] === true,
  );
  const enabledModelCount = orderedModels.filter(
    (model) => modelStates[model.id] === true,
  ).length;
  const newModelCount = orderedModels.filter((model) => model.is_new).length;
  const modelSelection = useListSelection(
    useMemo(() => visibleModels.map((model) => model.id), [visibleModels]),
    { allowEscapeInsideDialog: true },
  );
  const selectedModelIds = useMemo(
    () => orderedModels.map((model) => model.id).filter((id) => modelSelection.selectedIds.has(id)),
    [modelSelection.selectedIds, orderedModels],
  );
  async function deleteSelectedModels(ids: string[]) {
    if (!ids.length || batchDeletingModels) return;
    setBatchDeletingModels(true);
    try {
      const removedIds: string[] = [];
      let nextDefault = defaultModelId;
      // Each deletion may elect a new default. Use the last committed state.
      for (const id of ids) {
        try {
          const result = await deleteProviderModel(provider.id, id);
          removedIds.push(result.model_id);
          nextDefault = result.default_model ?? "";
        } catch {
          // Keep failed rows selected for the retry below.
        }
      }
      if (removedIds.length) {
        const drop = new Set(removedIds);
        setModelsList((current) => ({
          ...current,
          models: current.models.filter((model) => !drop.has(model.id)),
        }));
        setModelStates((current) => {
          const next = { ...current };
          for (const id of removedIds) delete next[id];
          return next;
        });
        setDefaultModelId(nextDefault);
        modelSelection.removeIds(removedIds);
        void queryClient.invalidateQueries({
          predicate: (query) =>
            query.queryKey[0] === "providers" ||
            (query.queryKey[0] === "workspace" &&
              query.queryKey[1] === providerWorkspaceId &&
              query.queryKey[2] === "providers"),
        });
      }
      const failed = ids.length - removedIds.length;
      if (failed === 0) toast.success(`已删除 ${removedIds.length} 个模型`);
      else if (removedIds.length > 0) toast.warning(`已删除 ${removedIds.length} 个模型，${failed} 个失败`);
      else toast.error(translateUi("批量删除模型失败", "Failed to delete selected models"));
    } finally {
      setBatchDeletingModels(false);
    }
  }
  const balanceConfig = providerBalanceQueryConfig(provider);
  const balanceLast = balanceConfig?.enabled
    ? providerBalanceQueryLastResult(provider)
    : null;
  function setTargetModelStates(enabled: boolean) {
    for (const model of targetModels) touchedModelIds.current.add(model.id);
    setModelStates((current) => ({ ...current, ...Object.fromEntries(targetModels.map((model) => [model.id, enabled])) }));
  }
  const requestClose = () => {
    if (saving) return;
    if (unsavedSections.length) {
      confirm({ title: translateUi("放弃修改？", "Discard changes?"), description: `尚未保存：${unsavedSections.join("、")}。`, label: translateUi("放弃修改", "Discard changes"), destructive: true, run: onClose });
    } else onClose();
  };
  return (
    <>
    <Dialog onOpenChange={(open) => { if (!open) requestClose(); }} open>
      <DialogContent className="h-[min(88dvh,860px)] overflow-hidden p-0 sm:max-w-3xl">
        {/* min-w-0：DialogContent 是 grid 容器，子项默认 min-width:auto，会被内容的
            min-content 撑到超过弹窗宽度；窄屏下即表现为「配置溢出窗口」——右侧内容
            被 overflow-hidden 直接裁掉。form 与滚动层都必须能收缩。 */}
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          <DialogHeader className="shrink-0 border-b px-5 py-5 pr-14">
            <DialogTitle>{translateUi("供应商配置", "Provider settings")}</DialogTitle>
          </DialogHeader>
          <div className="min-h-0 min-w-0 flex-1 overflow-y-auto overscroll-contain p-5">
            <div className="space-y-5">
              <section className="space-y-2.5" aria-labelledby="provider-model-list-title">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-baseline gap-x-2">
                    <h3 id="provider-model-list-title" className="text-sm font-semibold">{translateUi("模型列表", "Model list")}</h3>
                    <span className="text-xs text-muted-foreground">{translateUi("已启用", "Enabled")} {enabledModelCount} / {orderedModels.length} {translateUi("个模型", " models")}</span>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    {orderedModels.length > 0 ? (
                      <Button aria-pressed={modelSelection.multiSelect} disabled={batchDeletingModels} onClick={modelSelection.toggleMultiSelect} size="xs" type="button" variant={modelSelection.multiSelect ? "secondary" : "outline"}>
                        <SquareCheck className="size-3" />{modelSelection.multiSelect ? translateUi("退出多选", "Exit selection") : translateUi("多选", "Select multiple")}
                      </Button>
                    ) : null}
                    <Button type="button" size="xs" variant="outline" disabled={connectionPending || saving} onClick={() => void latestModels.refetch()}>
                      <RefreshCcw className="size-3" />{latestModels.isFetching ? translateUi("刷新中…", "Refreshing…") : translateUi("刷新模型", "Refresh models")}
                    </Button>
                    <Button aria-expanded={showAddModel} type="button" size="xs" variant="outline" disabled={saving || connectionPending || Boolean(manualModelId.trim())} onClick={() => setShowAddModel(!showAddModel)}>
                      <Plus className="size-3" />{translateUi("添加模型", "Add model")}
                    </Button>
                  </div>
                </div>
                {connectionPending && <p role="status" className="text-xs text-muted-foreground">{translateUi("连接有未保存的修改，保存后可刷新模型。", "Save connection changes before refreshing models.")}</p>}
                {showAddModel ? <div className="flex flex-wrap items-center gap-2">
                  <Textarea
                    aria-label={translateUi("批量添加模型", "Add multiple models")}
                    className="min-h-16 min-w-0 flex-1 font-mono text-xs"
                    disabled={saving}
                    onChange={(event) => setManualModelId(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
                        event.preventDefault();
                        addManualModelHandler();
                      }
                    }}
                    placeholder={translateUi("粘贴多个模型ID，每行一个；也支持逗号分隔", "Paste model IDs, one per line or separated by commas")}
                    value={manualModelId}
                  />
                  <Button
                    disabled={saving || connectionPending || !manualModelId.trim()}
                    onClick={() => addManualModelHandler()}
                    size="xs"
                    type="button"
                    variant="outline"
                  >
                    <Plus className="size-3" />
                    {addManualModel.isPending ? translateUi("添加中…", "Adding…") : translateUi("手动添加", "Add manually")}
                  </Button>
                  <Button disabled={saving || connectionPending || !manualModelId.trim()}
                    size="xs" type="button" onClick={() => addManualModelHandler(true)}>
                    {translateUi("添加并勾选", "Add and select")}
                  </Button>
                </div> : null}
                {latestModels.isError ? <p role="alert" className="text-xs text-destructive">{translateUi("模型刷新失败：", "Failed to refresh models: ")}{latestModels.error.message}{translateUi("；保留现有列表。", "; the current list was kept.")}</p> : null}
                <ClearableSearchInput aria-label={translateUi("搜索模型", "Search models")} onChange={setModelSearch} placeholder={translateUi("模糊搜索模型名称…", "Search model names…")} value={modelSearch} />
                {modelSelection.multiSelect && visibleModels.length > 0 ? (
                  <div className="flex flex-wrap items-center gap-2 rounded-lg border bg-muted/25 px-3 py-1.5 text-xs">
                    <label className="flex items-center gap-2">
                      <Checkbox
                        aria-label={translateUi("全选当前可见模型", "Select all visible models")}
                        checked={modelSelection.visibleCheckboxState}
                        disabled={batchDeletingModels}
                        onCheckedChange={(checked) => modelSelection.toggleVisible(checked === true)}
                      />
                      {translateUi("全选当前可见", "Select all visible")}
                    </label>
                    <span className="tabular-nums text-muted-foreground">{translateUi("已选", "Selected ")} {modelSelection.selectedCount} {translateUi("个", " items")}</span>
                    <div className="ml-auto flex flex-wrap items-center gap-1.5">
                      <Button disabled={saving || allTargetSelected} onClick={() => setTargetModelStates(true)} size="xs" type="button" variant="outline">{modelSearch.trim() ? translateUi("启用搜索结果", "Enable search results") : translateUi("全部启用", "Enable all")}</Button>
                      <Button disabled={saving || !anyTargetSelected} onClick={() => setTargetModelStates(false)} size="xs" type="button" variant="outline">{modelSearch.trim() ? translateUi("停用搜索结果", "Disable search results") : translateUi("全部停用", "Disable all")}</Button>
                      <Button
                        disabled={saving || batchDeletingModels || !selectedModelIds.length}
                        onClick={() =>
                          confirm({
                            title: `移除选中的 ${selectedModelIds.length} 个模型？`,
                            description: translateUi("将从该供应商配置中移除所选模型（若包含当前默认模型，需要重新设置默认模型）。", "Selected models will be removed from this provider. Set a new default if the current default is removed."),
                            label: `移除 ${selectedModelIds.length} 个`,
                            destructive: true,
                            run: () => void deleteSelectedModels(selectedModelIds),
                          })
                        }
                        size="xs"
                        type="button"
                        variant="destructive"
                      >
                        <Trash2 className="size-3" />
                        {translateUi("批量删除", "Delete selected")}
                      </Button>
                      {modelSelection.selectedCount > 0 ? (
                        <Button disabled={batchDeletingModels} onClick={modelSelection.clear} size="xs" type="button" variant="ghost">
                          {translateUi("取消选择", "Deselect")}
                        </Button>
                      ) : null}
                    </div>
                  </div>
                ) : null}
                {newModelCount > 0 ? (
                  <p className="text-xs text-muted-foreground">{translateUi("发现", "Discovered ")} {newModelCount} {translateUi("个新增模型（已置顶，默认未启用）", " new models (pinned, disabled by default)")}</p>
                ) : null}
                <div className="divide-y rounded-lg border">
                    {modelsList.models.length === 0 ? (
                      <p className="px-3 py-4 text-xs text-muted-foreground">{translateUi("尚未配置模型。可批量粘贴模型ID，或点击本面板「刷新模型列表」。", "No models configured. Paste model IDs or refresh the model list.")}</p>
                    ) : visibleModels.length === 0 ? (
                      <p className="px-3 py-4 text-xs text-muted-foreground">{translateUi("没有匹配的模型。", "No matching models.")}</p>
                    ) : null}
                    {visibleModels.map((model) => (
                    <div
                      className={`flex min-h-11 items-center gap-2 px-3 text-xs ${modelSelection.multiSelect && modelSelection.selectedIds.has(model.id) ? "bg-primary/5" : "hover:bg-muted/40"}`}
                      key={model.id}
                    >
                      {modelSelection.multiSelect ? (
                        <Checkbox
                          aria-label={`选择模型 ${model.id}`}
                          disabled={batchDeletingModels}
                          {...modelSelection.checkboxProps(model.id)}
                        />
                      ) : null}
                      <button type="button" disabled={saving || connectionPending} className="flex min-h-11 min-w-0 flex-1 items-center gap-1.5 text-left" title={`编辑 ${model.id}`} onClick={() => setEditModelId(model.id)}>
                        <span className="min-w-0 truncate font-mono">{model.id}</span>
                        {model.is_new ? (
                          <span className="shrink-0 rounded-md border border-primary/25 bg-primary/10 px-1.5 py-0.5 text-[10px] font-medium text-primary">
                            {translateUi("新增", "Add")}
                          </span>
                        ) : null}
                      </button>
                      {defaultModelId === model.id ? <span className="shrink-0 rounded bg-muted px-1.5 py-0.5">{translateUi("默认", "Default")}</span> : null}
                      {overrideModelIds.includes(model.id) ? <span className="shrink-0 text-muted-foreground">{translateUi("单独配置", "Configure model")}</span> : null}
                      <DropdownMenu>
                        <DropdownMenuTrigger asChild>
                          <Button disabled={saving || connectionPending} aria-label={`模型 ${model.id} 的更多操作`} size="icon-xs" type="button" variant="ghost"><Ellipsis /></Button>
                        </DropdownMenuTrigger>
                        <DropdownMenuContent align="end">
                          <DropdownMenuItem onSelect={() => setEditModelId(model.id)}>{translateUi("编辑", "Edit")}</DropdownMenuItem>
                          <DropdownMenuItem disabled={saving || defaultModelId === model.id || modelStates[model.id] !== true} onSelect={async () => {
                            try {
                              setSettingDefault(true);
                              await onSetDefault(model.id, model.enabled === false ? { [model.id]: true } : undefined);
                              if (model.enabled === false) {
                                setModelsList((current) => ({
                                  ...current,
                                  models: current.models.map((item) =>
                                    item.id === model.id ? { ...item, enabled: true, is_new: false } : item,
                                  ),
                                }));
                              }
                              setDefaultModelId(model.id);
                            } catch { /* parent mutation displays the actual PATCH failure */ }
                            finally { setSettingDefault(false); }
                          }}>{translateUi("设为默认", "Set as default")}</DropdownMenuItem>
                          <DropdownMenuItem onSelect={async () => {
                            try {
                              await navigator.clipboard.writeText(model.id);
                              toast.success(translateUi("已复制模型 ID", "Model ID copied"));
                            } catch {
                              toast.error(translateUi("无法访问剪贴板，请手动复制模型 ID", "Clipboard unavailable. Copy the model ID manually"));
                            }
                          }}>{translateUi("复制 ID", "Copy ID")}</DropdownMenuItem>
                          <DropdownMenuItem disabled={saving || removeModel.isPending || batchDeletingModels} variant="destructive" onSelect={() =>
                            confirm({
                              title: `移除模型「${model.id}」？`,
                              description: translateUi("移除后，刷新列表会继续隐藏该模型。可手动添加相同 ID 恢复。", "Refresh keeps this model hidden. Add the same ID manually to restore it."),
                              label: translateUi("移除", "Remove"),
                              destructive: true,
                              run: () => removeModel.mutate(model.id),
                            })
                          }>{translateUi("删除", "Delete")}</DropdownMenuItem>
                        </DropdownMenuContent>
                      </DropdownMenu>
                      <Switch
                        aria-label={`启用模型 ${model.id}`}
                        disabled={saving}
                        checked={modelStates[model.id] === true}
                        onCheckedChange={(checked) => {
                          touchedModelIds.current.add(model.id);
                          setModelStates((current) => ({
                            ...current,
                            [model.id]: checked,
                          }));
                        }}
                      />
                    </div>
                  ))}
                </div>
              </section>
              <section className="space-y-2.5 border-t pt-5" aria-labelledby="provider-connection-title">
                <div className="flex items-center justify-between gap-2">
                  <h3 id="provider-connection-title" className="text-sm font-semibold">{translateUi("连接配置", "Connection settings")}</h3>
                </div>
                <div className="provider-config-field">
                  <Label className="whitespace-nowrap" htmlFor="provider-config-protocol">{translateUi("协议类型", "Protocol")}</Label>
                  <Select disabled={saving || fixedLogin} onValueChange={(value) => {
                    const previous = selectedSpec?.default_base_url;
                    const next = protocolOptions.find((item) => item.provider_type === value);
                    if (previous && next?.default_base_url && normalizedQuickEndpoint(baseUrl) === normalizedQuickEndpoint(previous)) {
                      setBaseUrl(next.default_base_url);
                    }
                    setProtocolType(value);
                  }} value={protocolType}>
                    <SelectTrigger id="provider-config-protocol" className="!h-9 w-full min-w-0 sm:w-fit sm:max-w-full"><SelectValue /></SelectTrigger>
                    <SelectContent>
                      {protocolOptions.map((item) => (
                        <SelectItem key={item.provider_type} value={item.provider_type}>{item.label}</SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                <div className="provider-config-field">
                  <Label className="whitespace-nowrap" htmlFor="provider-config-url">Base URL</Label>
                  <div className="min-w-0">
                    <Input id="provider-config-url" className="h-9" disabled={saving || fixedLogin} aria-invalid={Boolean(urlError)} aria-describedby={urlError || urlHint ? "provider-config-url-note" : undefined} onChange={(event) => setBaseUrl(event.target.value)} value={fixedLogin ? currentSpec?.default_base_url ?? baseUrl : baseUrl} />
                    {urlError || urlHint ? (
                      <p id="provider-config-url-note" className={`mt-1 text-xs ${urlError ? "text-destructive" : "text-amber-700 dark:text-amber-400"}`} role={urlError ? "alert" : "note"}>{urlError || urlHint}</p>
                    ) : null}
                  </div>
                </div>
                <div className="provider-config-field">
                  <Label htmlFor="provider-config-secret">Secret</Label>
                  <Input id="provider-config-secret" autoComplete="new-password" className="h-9 min-w-0" disabled={saving} onChange={(event) => setSecret(event.target.value)} placeholder={translateUi("输入新 Secret", "Enter new secret")} type="password" value={secret} />
                </div>
                <Collapsible>
                  <CollapsibleTrigger className="group flex min-h-9 w-full flex-wrap items-center gap-x-2 rounded-md px-1 py-1 text-left text-sm hover:bg-muted" type="button">
                    <ChevronRight className="size-4 shrink-0 group-data-[state=open]:rotate-90" />
                    {translateUi("高级连接配置", "Advanced connection settings")}
                    <span className="text-xs text-muted-foreground">{translateUi("自定义请求头", "Custom headers")}{configuredHeaderCount > 0 ? ` · 已配置 ${configuredHeaderCount} 项` : ""}</span>
                  </CollapsibleTrigger>
                  <CollapsibleContent>
                    <div className="provider-config-field mt-2">
                      <Label className="whitespace-nowrap" htmlFor="provider-config-headers">{translateUi("请求头", "Headers")}</Label>
                      <Textarea id="provider-config-headers" disabled={saving} className="min-h-16 min-w-0 font-mono text-sm" placeholder={translateUi("JSON 对象，如 {\"X-Example\":\"value\"}", "JSON object, such as {\"X-Example\":\"value\"}")} onChange={(event) => setHeaders(event.target.value)} value={headers} />
                    </div>
                  </CollapsibleContent>
                </Collapsible>
              </section>
              <section className="space-y-2.5 border-t pt-5" aria-labelledby="provider-balance-title">
                <ProviderBalanceStatus providerId={provider.id} />
                <ProviderSub2Api provider={provider} />
                <Collapsible>
                  <CollapsibleTrigger className="group flex min-h-9 w-full items-center gap-2 rounded-md px-1 py-1 text-left text-sm hover:bg-muted" type="button">
                    <ChevronRight className="size-4 shrink-0 group-data-[state=open]:rotate-90" />
                    {translateUi("高级余额配置", "Advanced balance settings")}
                  </CollapsibleTrigger>
                  <CollapsibleContent>
                    <div className="flex flex-wrap items-center justify-between gap-2 py-2">
                      <div className="space-y-1 text-xs text-muted-foreground">
                        <p>{translateUi("自定义脚本仅供手动查询，浏览器不会自动轮询。", "Custom scripts run for manual queries only. The browser does not poll automatically.")}</p>
                        {balanceLast ? <p>{formatBalanceQuerySummary(balanceLast)} · {relativeTimeLabel(balanceLast.queried_at)}</p> : null}
                      </div>
                      <Button onClick={onConfigureBalance} size="xs" type="button" variant="outline">
                        <Settings2 className="size-3" />{translateUi("配置余额查询", "Configure balance queries")}
                      </Button>
                    </div>
                  </CollapsibleContent>
                </Collapsible>
              </section>
            </div>
          </div>
          {saveConfiguration.isError && (
            <p className="max-h-16 overflow-y-auto break-words px-5 py-1 text-sm text-destructive" role="alert">
              {saveConfiguration.error.message}
            </p>
          )}
          <DialogFooter className="mx-0 mb-0 shrink-0 rounded-none rounded-b-2xl px-5 py-4">
            <Button disabled={saving} onClick={requestClose} type="button" variant="outline">{translateUi("关闭", "Close")}</Button>
            <Button
              disabled={saving || !hasSaveableChanges || Boolean(manualModelId.trim()) || Boolean(connectionDirty && urlError)}
              onClick={saveAll}
              type="button"
            >
              {saveConfiguration.isPending ? translateUi("保存中…", "Saving…") : translateUi("保存配置", "Save settings")}
            </Button>
          </DialogFooter>
        </div>
      </DialogContent>
      {editModelId ? (
        <ModelOverrideDialog
          globalOverrideOn={false}
          modelId={editModelId}
          onClose={() => setEditModelId(null)}
          onSaved={onSaved}
          provider={provider}
        />
      ) : null}
    </Dialog>
    {dialog}
    </>
  );
}

function clampCompactionPercent(value: number): number {
  if (!Number.isFinite(value)) return 10;
  return Math.min(100, Math.max(10, Math.round(value)));
}

// Preview unsaved edits with the same output headroom and safety margin as
// clamp_max_output_tokens and ContextBudgetManager.evaluate in the backend.
function previewInputBudget(capabilities: ProviderModelCapabilities): number {
  const window = Math.min(capabilities.context_limit_tokens, capabilities.context_window_tokens);
  const headroom = Math.max(Math.min(12_288, Math.floor(window / 2)), Math.floor(window / 4));
  const output = Math.min(capabilities.max_output_tokens, Math.max(1, window - headroom));
  return Math.max(0, window - output - Math.max(512, Math.floor(window * 0.1)));
}

function CompactionRatioField({
  description,
  label,
  onChange,
  ratio,
  tokenLimit,
}: {
  description: string;
  label: string;
  onChange: (ratio: number) => void;
  ratio: number;
  tokenLimit: number;
}) {
  useUiLocale();
  const percent = clampCompactionPercent(ratio * 100);
  const effectiveThreshold = Math.max(1, Math.floor(tokenLimit * Math.min(0.75, ratio)));
  const preTurnThreshold = Math.max(1, Math.floor(tokenLimit * ratio));
  const updatePercent = (value: number) => onChange(clampCompactionPercent(value) / 100);

  return (
    <div className="space-y-3 rounded-lg border p-3">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <Label>{label}</Label>
          <p className="mt-1 text-xs text-muted-foreground">{description}</p>
        </div>
        <div className="text-xs tabular-nums text-muted-foreground">
          <p>{translateUi("实际门槛", "Effective")} {effectiveThreshold.toLocaleString()} tokens</p>
          {preTurnThreshold !== effectiveThreshold && (
            <p>{translateUi("轮前预检", "Pre-turn")} {preTurnThreshold.toLocaleString()} tokens</p>
          )}
        </div>
      </div>
      <Slider
        aria-label={`${label}百分比`}
        max={100}
        min={10}
        onValueChange={([value]) => updatePercent(value ?? percent)}
        step={1}
        value={[percent]}
      />
      <div className="flex flex-wrap items-center gap-2">
        {[30, 80].map((quickValue) => (
          <Button
            className="h-8 px-3 text-xs"
            key={quickValue}
            onClick={() => updatePercent(quickValue)}
            type="button"
            variant={percent === quickValue ? "default" : "outline"}
          >
            {quickValue}%
          </Button>
        ))}
        <div className="relative ml-auto w-24">
          <Input
            aria-label={`${label}比例`}
            className="h-8 pr-7 text-right tabular-nums"
            max={100}
            min={10}
            onChange={(event) => updatePercent(Number(event.target.value))}
            step={1}
            type="number"
            value={percent}
          />
          <span className="pointer-events-none absolute inset-y-0 right-2 flex items-center text-xs text-muted-foreground">
            %
          </span>
        </div>
      </div>
    </div>
  );
}

function capabilityContextError(capabilities: ProviderModelCapabilities): string | null {
  if (
    !Number.isFinite(capabilities.context_window_tokens) ||
    capabilities.context_window_tokens < 8_000 ||
    capabilities.context_window_tokens > 10_000_000
  ) {
    return translateUi("最大输入上下文必须在 8,000 到 10,000,000 tokens 之间", "Maximum input context must be between 8,000 and 10,000,000 tokens");
  }
  if (
    !Number.isFinite(capabilities.max_output_tokens) ||
    capabilities.max_output_tokens < 1 ||
    capabilities.max_output_tokens > 1_000_000
  ) {
    return translateUi("最大输出上下文必须在 1 到 1,000,000 tokens 之间", "Maximum output context must be between 1 and 1,000,000 tokens");
  }
  if (
    capabilities.chat_compaction_ratio < 0.1 ||
    capabilities.chat_compaction_ratio > 1 ||
    capabilities.agent_compaction_ratio < 0.1 ||
    capabilities.agent_compaction_ratio > 1
  ) {
    return translateUi("压缩门槛必须在 10% 到 100% 之间", "Compaction threshold must be between 10% and 100%");
  }
  return null;
}

function capabilitiesForSave(
  capabilities: ProviderModelCapabilities,
  baseline: ProviderModelCapabilities,
): ProviderModelCapabilities {
  const result = {
    ...capabilities,
    context_limit_tokens: Math.min(
      capabilities.context_limit_tokens,
      capabilities.context_window_tokens,
    ),
  };
  // Pre-field-tracking user snapshots represent full overrides. Keep that
  // contract unless the user explicitly restores automatic defaults.
  if (baseline.capability_source === "user_declared" && baseline.override_fields == null) {
    return result;
  }
  const fields = new Set(baseline.override_fields ?? []);
  for (const key of Object.keys(emptyModelCapabilities()) as (keyof ProviderModelCapabilities)[]) {
    if (key === "capability_source") continue;
    if (JSON.stringify(result[key]) !== JSON.stringify(baseline[key])) fields.add(key);
  }
  return { ...result, override_fields: [...fields] };
}

function CapabilityFormFields({
  capabilities,
  idPrefix,
  providerType,
  setCapabilities,
}: {
  capabilities: ProviderModelCapabilities;
  idPrefix: string;
  providerType: string;
  setCapabilities: Dispatch<SetStateAction<ProviderModelCapabilities>>;
}) {
  useUiLocale();
  const [showThinkingAdvanced, setShowThinkingAdvanced] = useState(false);
  const inputBudget = previewInputBudget(capabilities);
  const source = capabilities.capability_source === "provider_probe"
    ? translateUi("供应商探测", "Provider probe")
    : capabilities.capability_source === "runtime_observation"
      ? translateUi("调用记录", "Runtime observation")
      : capabilities.capability_source === "official_catalog"
        ? translateUi("模型目录", "Model catalog")
        : translateUi("手动声明", "Manual declaration");

  function toggleReasoningEffort(
    effort: Exclude<ThinkingMode, "off">,
    checked: boolean,
  ) {
    setCapabilities((current) => {
      const reasoning_efforts = checked
        ? [...new Set([...current.reasoning_efforts, effort])]
        : current.reasoning_efforts.filter((item) => item !== effort);
      return {
        ...current,
        reasoning_efforts,
        default_thinking_mode:
          !checked && current.default_thinking_mode === effort
            ? current.thinking_required ? reasoning_efforts[0] ?? "off" : "off"
            : current.default_thinking_mode,
      };
    });
  }

  return (
    <>
      <section className="space-y-4 rounded-xl border p-4">
        <div>
          <p className="text-sm font-semibold">{translateUi("上下文限制", "Context limits")}</p>
          <p className="mt-1 text-xs text-muted-foreground">
            {translateUi("分别设置模型可接收的最大输入和最大输出，并按模式控制历史消息压缩门槛。", "Set maximum input and output sizes, and history compaction thresholds for each mode.")}
          </p>
          <p className="mt-1 text-xs text-muted-foreground">
            {translateUi("当前输入上限来源：", "Input limit source: ")}{capabilities.context_window_source === "provider"
              ? translateUi("供应商声明", "Provider declaration")
              : capabilities.context_window_source === "official_catalog"
                ? translateUi("模型目录", "Model catalog")
                : capabilities.context_window_source === "user_declared"
                  ? translateUi("手动设置", "Manual setting")
                  : translateUi("默认值（供应商未提供，可手动调整）", "Default (not supplied by provider; editable)")}
          </p>
        </div>
        <div className="grid gap-4 sm:grid-cols-2">
          <Label className="block">
            {translateUi("最大输入上下文", "Maximum input context")}
            <Input
              className="mt-2"
              max={10_000_000}
              min={8_000}
              onChange={(event) => {
                const value = Number(event.target.value);
                setCapabilities((current) => ({
                  ...current,
                  context_window_tokens: value,
                  context_window_source: "user_declared",
                  context_window_confidence: "confirmed",
                }));
              }}
              type="number"
              value={capabilities.context_window_tokens}
            />
          </Label>
          <Label className="block">
            {providerType === "codex_chatgpt"
              ? translateUi("本地输出估算（服务端自行限额）", "Estimated output (server controls limit)")
              : translateUi("最大输出上下文", "Maximum output context")}
            <Input
              className="mt-2"
              max={1_000_000}
              min={1}
              onChange={(event) =>
                setCapabilities((current) => ({
                  ...current,
                  max_output_tokens: Number(event.target.value),
                }))
              }
              type="number"
              value={capabilities.max_output_tokens}
            />
          </Label>
        </div>
        <div className="grid gap-3 sm:grid-cols-2">
          <CompactionRatioField
            description={translateUi("极速与思考模式共用此门槛。", "Fast and Think modes share this threshold.")}
            label={translateUi("对话模式压缩门槛", "Chat compaction threshold")}
            onChange={(ratio) =>
              setCapabilities((current) => ({
                ...current,
                chat_compaction_ratio: ratio,
              }))
            }
            ratio={capabilities.chat_compaction_ratio}
            tokenLimit={inputBudget}
          />
          <CompactionRatioField
            description={translateUi("为后续工具调用和结果预留空间。", "Reserve space for subsequent tool calls and results.")}
            label={translateUi("智能体模式压缩门槛", "Agent compaction threshold")}
            onChange={(ratio) =>
              setCapabilities((current) => ({
                ...current,
                agent_compaction_ratio: ratio,
              }))
            }
            ratio={capabilities.agent_compaction_ratio}
            tokenLimit={inputBudget}
          />
        </div>
      </section>
      <section className="space-y-3 rounded-xl border p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <Label htmlFor={`${idPrefix}-default-thinking`}>{translateUi("默认思考模式", "Default reasoning")}</Label>
          <Select value={capabilities.default_thinking_mode}
            disabled={!capabilities.reasoning_efforts.length}
            onValueChange={(value) => value && setCapabilities((current) => ({
              ...current, default_thinking_mode: value as ThinkingMode,
            }))}>
            <SelectTrigger id={`${idPrefix}-default-thinking`}><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="off" disabled={capabilities.thinking_required}>{getThinkingLabel("off")}</SelectItem>
              {capabilities.reasoning_efforts.map((effort) =>
                <SelectItem value={effort} key={effort}>{getThinkingLabel(effort)}</SelectItem>)}
            </SelectContent>
          </Select>
        </div>
        <Collapsible
          open={showThinkingAdvanced}
          onOpenChange={setShowThinkingAdvanced}
        >
          <CollapsibleTrigger asChild>
            <button className="group flex w-full items-center justify-between gap-3 rounded-lg text-left">
              <span>
                <p className="text-sm font-semibold">{translateUi("推理强度与映射（高级）", "Reasoning effort & mapping (advanced)")}</p>
                <p className="mt-1 text-xs text-muted-foreground">
                  {translateUi("配置来源：", "Source: ")}{source}
                </p>
              </span>
              <ChevronDown className="size-4 shrink-0 text-muted-foreground transition-transform group-data-[state=open]:rotate-180" />
            </button>
          </CollapsibleTrigger>
          <CollapsibleContent className="space-y-3 pt-3">
        <div>
          <p className="text-sm font-semibold">{translateUi("推理强度与映射", "Reasoning effort & mapping")}</p>
          <p className="mt-1 text-xs text-muted-foreground">
            {translateUi("选择 LearnGraph 可以请求的级别，并映射为该 Provider 实际接受的参数值。", "Choose the effort levels LearnGraph can request and map them to provider parameter values.")}
          </p>
        </div>
        <div className="grid gap-3 sm:grid-cols-2">
          {reasoningModes.map((effort) => {
            const inputId = `${idPrefix}-${effort}`;
            const enabled = capabilities.reasoning_efforts.includes(effort);
            return (
              <div className="rounded-lg border p-3" key={effort}>
                <div className="flex items-center gap-2">
                  <Checkbox
                    checked={enabled}
                    id={inputId}
                    onCheckedChange={(checked) =>
                      toggleReasoningEffort(effort, checked === true)
                    }
                  />
                  <Label htmlFor={inputId}>{translateUi("支持", "Supported")} {thinkingLabels[effort]}（{effort}）</Label>
                </div>
                <Input
                  className="mt-3 h-8 font-mono text-xs"
                  disabled={!enabled}
                  onChange={(event) =>
                    setCapabilities((current) => ({
                      ...current,
                      thinking_mapping: {
                        ...current.thinking_mapping,
                        [effort]: parseThinkingMappingValue(
                          event.target.value,
                          current.reasoning_parameter,
                        ),
                      },
                    }))
                  }
                  placeholder={`实际参数值，默认 ${effort}`}
                  value={String(capabilities.thinking_mapping[effort] ?? "")}
                />
              </div>
            );
          })}
        </div>
        <div className="grid gap-4 sm:grid-cols-2">
          <div className="space-y-2">
            <Label>{translateUi("实际参数形状", "Parameter format")}</Label>
            <Select
              onValueChange={(value) =>
                value && setCapabilities((current) => ({
                  ...current,
                  reasoning_parameter: value as ReasoningParameter,
                }))
              }
              value={capabilities.reasoning_parameter}
            >
              <SelectTrigger>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="reasoning_effort">
                  reasoning_effort
                </SelectItem>
                <SelectItem value="reasoning.effort">
                  reasoning.effort
                </SelectItem>
                <SelectItem value="enable_thinking">
                  {translateUi("enable_thinking（布尔开关）", "enable_thinking (boolean)")}
                </SelectItem>
                <SelectItem value="thinking_budget">
                  {translateUi("thinking_budget（Token 预算）", "thinking_budget (token budget)")}
                </SelectItem>
                <SelectItem value="thinking">
                  thinking（adaptive / disabled）
                </SelectItem>
              </SelectContent>
            </Select>
          </div>
          <div className="flex items-center justify-between gap-4 rounded-lg border p-3">
            <Label htmlFor={`${idPrefix}-thinking-required`}>{translateUi("仅支持思考模式", "Reasoning mode only")}</Label>
            <Switch
              disabled={!capabilities.reasoning_efforts.length && !capabilities.thinking_required}
              checked={capabilities.thinking_required === true}
              id={`${idPrefix}-thinking-required`}
              onCheckedChange={(checked) =>
                setCapabilities((current) => ({
                  ...current,
                  thinking_required: checked,
                  default_thinking_mode:
                    checked && current.default_thinking_mode === "off"
                      ? current.reasoning_efforts.includes("medium")
                        ? "medium"
                        : current.reasoning_efforts[0] ?? "medium"
                      : current.default_thinking_mode,
                }))
              }
            />
          </div>
        </div>
          </CollapsibleContent>
        </Collapsible>
      </section>
      <section className="space-y-4 rounded-xl border p-4">
        <div>
          <p className="text-sm font-semibold">{translateUi("联网能力", "Web capabilities")}</p>
          <p className="mt-1 text-xs text-muted-foreground">
            {translateUi("设置模型是否可使用原生网页搜索，以及默认的联网方式。", "Configure native web search support and the default search route.")}
          </p>
        </div>
        <div className="flex items-center justify-between gap-4 rounded-lg border p-3">
          <Label htmlFor={`${idPrefix}-hosted-web-search`}>{translateUi("支持托管网页搜索", "Supports hosted web search")}</Label>
          <Switch
            checked={capabilities.hosted_web_search}
            id={`${idPrefix}-hosted-web-search`}
            onCheckedChange={(checked) =>
              setCapabilities((current) => ({
                ...current,
                hosted_web_search: checked,
                default_search_route:
                  !checked && current.default_search_route === "model_native"
                    ? "auto"
                    : current.default_search_route,
              }))
            }
          />
        </div>
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="flex items-center justify-between gap-4 rounded-lg border p-3">
            <Label htmlFor={`${idPrefix}-hosted-web-fetch`}>{translateUi("原生网页抓取", "Native web fetching")}</Label>
            <Switch
              checked={capabilities.hosted_web_fetch === true}
              id={`${idPrefix}-hosted-web-fetch`}
              onCheckedChange={(checked) =>
                setCapabilities((current) => ({
                  ...current,
                  hosted_web_fetch: checked,
                }))
              }
            />
          </div>
          <div className="flex items-center justify-between gap-4 rounded-lg border p-3">
            <Label htmlFor={`${idPrefix}-hosted-image-search`}>{translateUi("原生图片搜索", "Native image search")}</Label>
            <Switch
              checked={capabilities.hosted_image_search === true}
              id={`${idPrefix}-hosted-image-search`}
              onCheckedChange={(checked) =>
                setCapabilities((current) => ({
                  ...current,
                  hosted_image_search: checked,
                }))
              }
            />
          </div>
        </div>
        {providerType === "qwen" &&
        (capabilities.hosted_web_search ||
          capabilities.hosted_web_fetch ||
          capabilities.hosted_image_search) ? (
          <p className="rounded-lg border border-primary/25 bg-primary/5 px-3 py-2 text-xs leading-5">
            {translateUi("千问的原生工具调用可能单独计费，实际费用以当前账号账单为准。", "Qwen hosted tools may incur separate charges. Refer to your account bill.")}
          </p>
        ) : null}
        <div className="space-y-2">
          <Label>{translateUi("默认联网路由", "Default search route")}</Label>
          <Select
            onValueChange={(value) =>
              value && setCapabilities((current) => ({
                ...current,
                default_search_route: value as SearchRoute,
              }))
            }
            value={capabilities.default_search_route}
          >
            <SelectTrigger>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {searchRoutes.map((route) => (
                <SelectItem
                  disabled={
                    route === "model_native" && !capabilities.hosted_web_search
                  }
                  key={route}
                  value={route}
                >
                  {searchRouteLabel(route)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      </section>
      <section className="space-y-3 rounded-xl border p-4">
        <div>
          <p className="text-sm font-semibold">{translateUi("多模态输入", "Multimodal input")}</p>
          <p className="mt-1 text-xs text-muted-foreground">
            {translateUi("开启「支持图片输入」后，图片会从受授权对象存储直接传给本次模型调用。 未开启时默认走工作区「识图 / 视觉」Provider（外挂描述后再由本模型回答）。 图片不会写入消息正文。", "With image input enabled, authorized images are passed directly to the model. Otherwise, the workspace vision provider describes them first. Images are not written into message text.")}
          </p>
        </div>
        <div className="flex items-center justify-between gap-4 rounded-lg border p-3">
          <Label htmlFor={`${idPrefix}-supports-image-input`}>{translateUi("支持图片输入", "Supports image input")}</Label>
          <Switch
            checked={capabilities.supports_image_input}
            id={`${idPrefix}-supports-image-input`}
            onCheckedChange={(checked) =>
              setCapabilities((current) => ({
                ...current,
                supports_image_input: checked,
                // Native mode is only valid when image input is confirmed.
                image_input_mode:
                  checked
                    ? current.image_input_mode === "external_vision"
                      ? "external_vision"
                      : current.image_input_mode ?? "auto"
                    : current.image_input_mode === "native"
                      ? "auto"
                      : current.image_input_mode ?? "auto",
              }))
            }
          />
        </div>
        <div className="flex items-center justify-between gap-4 rounded-lg border p-3">
          <Label htmlFor={`${idPrefix}-supports-audio-input`}>{translateUi("支持原生音频输入", "Supports native audio input")}</Label>
          <Switch
            checked={capabilities.supports_audio_input === true}
            id={`${idPrefix}-supports-audio-input`}
            onCheckedChange={(checked) => setCapabilities((current) => ({ ...current, supports_audio_input: checked }))}
          />
        </div>
        <div className="flex items-center justify-between gap-4 rounded-lg border p-3">
          <Label htmlFor={`${idPrefix}-supports-video-input`}>{translateUi("支持视频理解", "Supports video understanding")}</Label>
          <Switch
            checked={capabilities.supports_video_input === true}
            id={`${idPrefix}-supports-video-input`}
            onCheckedChange={(checked) =>
              setCapabilities((current) => ({
                ...current,
                supports_video_input: checked,
              }))
            }
          />
        </div>
        {(capabilities.supports_audio_input || capabilities.supports_video_input) && (
          <p className="text-xs text-muted-foreground">
            {translateUi("音视频能力为模型声明，实际可用性取决于当前接口和账号。", "Declared media support depends on endpoint and account availability.")}
          </p>
        )}
        {providerType === "qwen" &&
        (capabilities.supports_image_input ||
          capabilities.supports_video_input) ? (
          <p className="rounded-lg border border-primary/25 bg-primary/5 px-3 py-2 text-xs leading-5">
            {translateUi("可将此模型作为其他文本模型的视觉伴随模型。视频理解会按采样帧计入输入 Token； 使用前请确认文件大小、时长与当前快照限制。", "Use this as a vision companion for text models. Sampled video frames count as input tokens. Check file size, duration and snapshot limits first.")}
          </p>
        ) : null}
        <div className="space-y-2">
          <Label>{translateUi("图片输入路径", "Image input route")}</Label>
          <Select
            onValueChange={(value) =>
              value && setCapabilities((current) => ({
                ...current,
                image_input_mode: value as
                  | "native"
                  | "external_vision"
                  | "auto",
                supports_image_input:
                  value === "native"
                    ? true
                    : current.supports_image_input,
              }))
            }
            value={capabilities.image_input_mode ?? "auto"}
          >
            <SelectTrigger>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="auto">
                {translateUi("自动（有原生用原生，否则外挂视觉）", "Auto (native if available, otherwise external vision)")}
              </SelectItem>
              <SelectItem
                disabled={!capabilities.supports_image_input}
                value="native"
              >
                {translateUi("原生多模态", "Native multimodal")}
              </SelectItem>
              <SelectItem value="external_vision">
                {translateUi("外挂识图 Provider", "External vision provider")}
              </SelectItem>
            </SelectContent>
          </Select>
        </div>
      </section>
    </>
  );
}

export function ModelOverrideDialog({
  globalOverrideOn,
  modelId,
  onClose,
  onSaved,
  provider,
}: {
  globalOverrideOn: boolean;
  modelId: string;
  onClose: () => void;
  onSaved: (snapshot: ProviderModelCapabilityView) => void;
  provider: Provider;
}) {
  useUiLocale();
  const { confirm, dialog } = useActionConfirmation();
  const [edited, setEdited] = useState(false);
  const [validationMessage, setValidationMessage] = useState("");
  useSettingsDirty(`model-parameters-${provider.id}-${modelId}`, edited);
  const queryClient = useQueryClient();
  const providerWorkspaceId = String(currentWorkspaceQueryKey()[1]);
  const capabilitiesQuery = useQuery({
    queryKey: workspaceQueryKey(providerWorkspaceId, "provider-model-capabilities", provider.id, modelId),
    queryFn: () => getProviderModelCapabilities(provider.id, modelId),
    retry: false,
  });
  const snapshotMissing =
    capabilitiesQuery.error instanceof ApiError &&
    capabilitiesQuery.error.code === "model_capabilities_not_found";
  const [capabilities, setCapabilities] =
    useState<ProviderModelCapabilities>(emptyModelCapabilities);
  const baseline = useRef<ProviderModelCapabilities>(emptyModelCapabilities());

  useEffect(() => {
    if (edited) return;
    if (capabilitiesQuery.data) {
      const next = capabilitiesQuery.data.capabilities;
      baseline.current = normalizeLoadedCapabilities({
        ...emptyModelCapabilities(),
        ...next,
        image_input_mode: next.image_input_mode ?? "auto",
        override_fields: next.override_fields ?? (next.capability_source === "user_declared" ? undefined : []),
      });
      setCapabilities(baseline.current);
    } else if (snapshotMissing) {
      baseline.current = { ...emptyModelCapabilities(), override_fields: [] };
      setCapabilities(baseline.current);
    }
  }, [capabilitiesQuery.data, snapshotMissing, edited]);

  const loadCatalogDefaults = useMutation({
    mutationFn: () => getProviderModelDefaults(modelId, provider.provider_type),
    onSuccess: (view) => {
      setEdited(true);
      const merged = {
        ...emptyModelCapabilities(),
        ...view.capabilities,
      } as ProviderModelCapabilities;
      baseline.current = normalizeLoadedCapabilities({
        ...merged,
        capability_source: "official_catalog",
        override_fields: [],
      });
      setCapabilities(baseline.current);
      toast.success(translateUi("保存后将恢复自动跟随模型目录", "Save to resume automatic catalog updates"));
    },
    onError: (error) => toast.error(error),
  });
  const save = useMutation({
    mutationFn: () =>
      updateProviderModelCapabilities(
        provider.id,
        modelId,
        capabilitiesForSave(capabilities, baseline.current),
      ),
    onSuccess: (snapshot) => {
      setEdited(false);
      void queryClient.invalidateQueries({ queryKey: workspaceQueryKey(providerWorkspaceId, "provider-models", provider.id) });
      queryClient.setQueryData(
        workspaceQueryKey(providerWorkspaceId, "provider-model-capabilities", provider.id, modelId),
        snapshot,
      );
      void queryClient.invalidateQueries({ predicate: query => query.queryKey[0] === "providers" || (query.queryKey[0] === "workspace" && query.queryKey[1] === providerWorkspaceId && query.queryKey[2] === "providers") });
      onSaved(snapshot);
      toast.success(translateUi("模型配置已保存", "Model settings saved"), { scope: `${providerWorkspaceId}:${provider.id}:${modelId}`, context: modelId });
      onClose();
    },
    // The dialog keeps the failed configuration and its retry button visible.
  });

  const terminalError = capabilitiesQuery.isError && !snapshotMissing;

  function submit(event: FormEvent) {
    event.preventDefault();
    if (save.isPending || loadCatalogDefaults.isPending) return;
    setValidationMessage("");
    if (capabilities.thinking_required && capabilities.default_thinking_mode === "off") {
      setValidationMessage(translateUi("仅支持思考模式时，请选择至少一个推理档位及默认模式", "Select a supported default for reasoning-only models."));
      return;
    }
    if (
      capabilities.default_thinking_mode !== "off" &&
      !capabilities.reasoning_efforts.includes(capabilities.default_thinking_mode)
    ) {
      setValidationMessage(translateUi("默认思考模式必须已列入支持的推理强度", "Default reasoning mode must be included in supported effort levels"));
      return;
    }
    if (
      capabilities.default_search_route === "model_native" &&
      !capabilities.hosted_web_search
    ) {
      setValidationMessage(translateUi("模型原生联网需要先确认托管网页搜索能力", "Confirm hosted web search support before enabling native search"));
      return;
    }
    const contextError = capabilityContextError(capabilities);
    if (contextError) {
      setValidationMessage(contextError);
      return;
    }
    save.mutate();
  }

  const requestClose = () => {
    if (save.isPending) return;
    if (edited) confirm({ title: translateUi("放弃修改？", "Discard changes?"), description: translateUi("模型参数尚未保存。", "Model parameters are not saved yet."), label: translateUi("放弃修改", "Discard changes"), destructive: true, run: onClose });
    else onClose();
  };
  return (
    <>
    <Dialog onOpenChange={(open) => { if (!open) requestClose(); }} open>
      <DialogContent className="h-[min(84dvh,780px)] overflow-hidden p-0 sm:max-w-2xl">
        {/* 与「供应商配置」同因：两层 min-w-0 防止窄屏下内容被撑出弹窗后裁掉。 */}
        <form inert={save.isPending} className="flex min-h-0 min-w-0 flex-1 flex-col" onSubmit={submit}>
          <DialogHeader className="shrink-0 border-b px-5 py-5 pr-14">
            <DialogTitle className="min-w-0 break-all font-mono text-base">{modelId}</DialogTitle>
            <DialogDescription>
              {translateUi("单模型参数配置，保存后仅对该模型生效。", "These settings apply to this model only after saving.")}
            </DialogDescription>
          </DialogHeader>
          <div className="min-h-0 min-w-0 flex-1 overflow-y-auto overscroll-contain px-5">
            {capabilitiesQuery.isPending ? (
              <div className="py-10">
                <LoadingState label={translateUi("正在读取已保存的能力快照…", "Loading saved capability snapshot…")} />
              </div>
            ) : terminalError ? (
              <div className="py-5">
                <ErrorState message={capabilitiesQuery.error.message} />
              </div>
            ) : (
              <div className="space-y-5 py-5">
                {globalOverrideOn ? (
                  <p className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800 dark:border-amber-900 dark:bg-amber-950/25 dark:text-amber-200">
                    {translateUi("单模型配置会直接保存并用于后续调用。", "Model settings are saved directly and used for subsequent calls.")}
                  </p>
                ) : null}
                {snapshotMissing ? (
                  <p className="rounded-lg bg-muted px-3 py-2 text-xs text-muted-foreground">
                    {translateUi("尚未保存过该模型的单独配置，以下为当前生效的默认参数。", "No custom settings saved for this model. Current defaults are shown below.")}
                  </p>
                ) : null}
                <CapabilityFormFields
                  capabilities={capabilities}
                  idPrefix={`model-${provider.id}-${modelId}`}
                  providerType={provider.provider_type}
                  setCapabilities={(next) => { setValidationMessage(""); save.reset(); setEdited(true); setCapabilities(next); }}
                />
                {validationMessage ? <p role="status" className="text-sm text-muted-foreground">{validationMessage}</p> : null}
                {save.isError ? (
                  <p className="text-sm text-destructive" role="alert">
                    {translateUi("未能保存配置：", "Failed to save settings: ")}{save.error.message}
                  </p>
                ) : null}
              </div>
            )}
          </div>
          <DialogFooter className="mx-0 mb-0 shrink-0 rounded-none rounded-b-2xl px-5 py-4">
            <Button
              className="mr-auto"
              disabled={
                loadCatalogDefaults.isPending || capabilitiesQuery.isPending || save.isPending
              }
              onClick={() => loadCatalogDefaults.mutate()}
              type="button"
              variant="outline"
            >
              {loadCatalogDefaults.isPending ? translateUi("读取中…", "Loading…") : translateUi("恢复自动更新", "Restore automatic updates")}
            </Button>
            <Button
              disabled={save.isPending}
              onClick={requestClose}
              type="button"
              variant="outline"
            >
              {translateUi("取消", "Cancel")}
            </Button>
            <Button
              disabled={
                capabilitiesQuery.isPending || terminalError || save.isPending || loadCatalogDefaults.isPending
              }
              type="submit"
            >
              {save.isPending ? translateUi("保存中…", "Saving…") : save.isError ? translateUi("重试保存", "Retry save") : translateUi("保存该模型配置", "Save model settings")}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
    {dialog}
    </>
  );
}


// ---- ASR/转写通道「已测试支持模式」标注 ----
// 各语音 ASR 接口协议不同（实时 WS / 分段上传 / 异步文件 / OpenAI 兼容），
// 必须按 (Provider × 模型 × 通道) 三元组人工标注真实网关的验收状态。

const ASR_TESTED_MODES = [
  "realtime_ws",
  "http_segments",
  "async_file",
  "openai_multipart",
] as const;

const ASR_TESTED_MODE_LABELS: Record<string, string> = {
  get realtime_ws() { return translateUi("实时 WS 流式", "Realtime WebSocket streaming") },
  get http_segments() { return translateUi("分段上传", "Segment uploads") },
  get async_file() { return translateUi("异步文件识别", "Asynchronous file transcription") },
  get openai_multipart() { return translateUi("OpenAI 兼容接口", "OpenAI-compatible API") },
};

function asrModeLabel(mode: string): string {
  return ASR_TESTED_MODE_LABELS[mode] ?? mode;
}

function readAsrModes(
  capabilities: Record<string, unknown> | undefined,
): { tested: string[]; untested: string[] } {
  const cap = capabilities ?? {};
  const asStrings = (value: unknown) =>
    Array.isArray(value)
      ? value.filter((item): item is string => typeof item === "string")
      : [];
  return {
    tested: asStrings(cap.tested_modes),
    untested: asStrings(cap.untested_modes),
  };
}

function AsrTestedModesBadge({
  capabilities,
  onSave,
}: {
  capabilities: Record<string, unknown> | undefined;
  onSave: (tested: string[], untested: string[]) => void;
}) {
  useUiLocale();
  const { tested, untested } = readAsrModes(capabilities);
  const cycle = (mode: string) => {
    const nextTested = new Set(tested);
    const nextUntested = new Set(untested);
    if (nextTested.has(mode)) {
      nextTested.delete(mode);
      nextUntested.add(mode);
    } else if (nextUntested.has(mode)) {
      nextUntested.delete(mode);
    } else {
      nextTested.add(mode);
    }
    onSave([...nextTested], [...nextUntested]);
  };
  return (
    <div className="grid gap-1">
      <span className="text-[10px] text-muted-foreground">
        {translateUi("已测试支持的模式（点击循环：未标注 → 已验证 → 未验证）", "Tested modes (click to cycle: unmarked → verified → unverified)")}
      </span>
      <div className="flex flex-wrap items-center gap-1">
        {ASR_TESTED_MODES.map((mode) => {
          const isTested = tested.includes(mode);
          const isUntested = untested.includes(mode);
          const label = isTested ? "✅" : isUntested ? "⚠️" : "○";
          return (
            <button
              key={mode}
              type="button"
              title={
                isTested
                  ? translateUi("已验证：点击改为未验证", "Verified: click to mark unverified")
                  : isUntested
                    ? translateUi("未验证：点击清除标注", "Unverified: click to clear")
                    : translateUi("未标注：点击标记为已验证", "Unmarked: click to verify")
              }
              className={`rounded-full border px-2 py-0.5 font-mono text-[10px] transition-colors ${
                isTested
                  ? "border-emerald-500/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400"
                  : isUntested
                    ? "border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-400"
                    : "border-border text-muted-foreground hover:bg-accent"
              }`}
              onClick={() => cycle(mode)}
            >
              {label} {asrModeLabel(mode)}
            </button>
          );
        })}
      </div>
      {!tested.length && !untested.length ? (
        <span className="text-[10px] text-muted-foreground/70">
          {translateUi("尚未标注测试状态；各语音 ASR 接口协议不同，请按真实网关验收后标注。", "Test status is not marked. ASR protocols vary; verify against the actual gateway before marking.")}
        </span>
      ) : null}
    </div>
  );
}
