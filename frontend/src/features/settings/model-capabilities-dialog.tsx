import { tx as translateUi, useI18n as useUiLocale } from '@/lib/i18n';
import { useActionConfirmation } from "@/components/shared/use-action-confirmation";
import { ClearableSearchInput } from "@/components/shared/clearable-search-input";
import { useSettingsDirty } from "@/lib/settings-dirty";
import { useListSelection } from "@/lib/list-selection";
import { currentWorkspaceQueryKey, workspaceQueryKey } from "@/lib/query-keys";
import { useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Plus, RefreshCcw, Settings2, SquareCheck, Trash2 } from "lucide-react";
import { toast } from '@/lib/notifications';
import {
  deleteProviderModel,
  discoverProviderModels,
  listProviderCatalog,
  syncProviderModelCatalogDefaults,
  updateProvider,
} from "@/api";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { ChevronRight, Ellipsis } from "lucide-react";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import {
  providerBalanceQueryConfig,
  providerBalanceQueryLastResult,
  providerExtraHeaders,
} from "@/types/providers";
import { formatBalanceQuerySummary, relativeTimeLabel } from "@/lib/balance-query";
import { ProviderBalanceStatus } from "./provider-balance-status";
import { ProviderSub2Api } from "./provider-sub2api";
import { parseModelIds } from "./provider-model-input";
import type {
  Provider,
  ProviderModelCapabilities,
  ProviderModelCapabilityView,
  ProviderModelsResponse,
  ProviderModelStatesView,
  ProviderUpdateRequest,
} from "@/types/providers";
import { Textarea } from "@/components/ui/textarea";
import {
  mergeProviderModelLists,
  persistedProviderModels,
  providerDefaultModelId,
  sortProviderModels,
} from "./provider-model-lists";
import { deviceLogin, fuzzyMatchesModelId } from "./provider-options";
import { changedService, modelProtocolError, modelProtocolNotice, modelProtocolOptions, modelProtocolUrl, ollamaProtocol, pastedModelEndpoint, savedModelProtocol } from "./model-protocols";
import {
  stringifyExtraHeaders,
  isValidHttpUrl,
  invalidBaseUrlMessage,
  missingApiPathHint,
  parseExtraHeadersInput,
  normalizedQuickEndpoint,
} from "./provider-presets";
import { ModelOverrideDialog } from "./model-override-dialog";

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
  // Per-model parameters open in a nested dialog.
  const [editModelId, setEditModelId] = useState<string | null>(null);
  const [baseUrl, setBaseUrl] = useState(provider.base_url ?? "");
  const [protocolType, setProtocolType] = useState(() => savedModelProtocol(provider));
  const protocolOptions = currentSpec?.role === "model"
    ? modelProtocolOptions(protocolCatalog.data ?? [], protocolType, provider.provider_type, baseUrl)
    : (protocolCatalog.data ?? []).filter((item) => item.provider_type === provider.provider_type ||
        (!fixedLogin && !deviceLogin(item.provider_type) && item.create_allowed && item.role === currentSpec?.role));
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
  const protocolChanged = protocolType !== savedConnection.protocolType;
  const changingOrigin = protocolChanged && provider.secret_status === "active" && changedService(savedConnection.baseUrl, connectionUrl);
  const needsKey = !secretDirty && (changingOrigin || (protocolChanged && provider.enabled && selectedSpec?.requires_secret && provider.secret_status !== "active"));
  const urlError = !connectionUrl && selectedSpec?.requires_base_url
    ? translateUi("请填写 Base URL", "Base URL required")
    : connectionUrl && !isValidHttpUrl(connectionUrl) ? invalidBaseUrlMessage(connectionUrl)
    : currentSpec?.role === "model" && (protocolChanged || connectionUrl !== savedConnection.baseUrl.trim())
      ? modelProtocolError(connectionUrl, protocolType, protocolCatalog.data ?? []) : null;
  const urlHint = urlError || protocolType === "gemini_native" ? null : modelProtocolNotice(connectionUrl, protocolType) ?? missingApiPathHint(connectionUrl);
  const configuredHeaderCount = (() => {
    try { return Object.keys(parseExtraHeadersInput(savedConnection.headers)).length; }
    catch { return 0; }
  })();

  function saveAll() {
    if (saving || !hasSaveableChanges || manualModelId.trim() || needsKey) return;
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
      if (protocolChanged) {
        const format = ollamaProtocol(protocolCatalog.data ?? [], provider.provider_type, protocolType);
        if (format) changes.model_protocol = format;
        else changes.provider_type = protocolType;
      }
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
                  <Label className="whitespace-nowrap" htmlFor="provider-config-protocol">{fixedLogin ? translateUi("接入方式", "Connection method") : translateUi("协议类型", "Protocol")}</Label>
                  <Select disabled={saving || fixedLogin} onValueChange={(value) => {
                    const previous = selectedSpec?.default_base_url;
                    const next = protocolOptions.find((item) => item.provider_type === value);
                    if (currentSpec?.role === "model") {
                      setBaseUrl(modelProtocolUrl(baseUrl, value, protocolCatalog.data ?? []));
                    } else if (previous && next?.default_base_url && normalizedQuickEndpoint(baseUrl) === normalizedQuickEndpoint(previous)) {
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
                    <Input id="provider-config-url" className="h-9" disabled={saving || fixedLogin} aria-invalid={Boolean(urlError)} aria-describedby={urlError || urlHint ? "provider-config-url-note" : undefined} onChange={(event) => setBaseUrl(event.target.value)} value={fixedLogin ? currentSpec?.default_base_url ?? baseUrl : baseUrl}
                      onPaste={(event) => {
                        const input = event.currentTarget;
                        if (currentSpec?.role !== "model" || input.selectionStart !== 0 || input.selectionEnd !== input.value.length) return;
                        const endpoint = pastedModelEndpoint(event.clipboardData.getData("text"), protocolOptions, protocolCatalog.data);
                        if (!endpoint) return;
                        event.preventDefault();
                        setBaseUrl(endpoint.baseUrl);
                        setProtocolType(endpoint.type);
                      }} />
                    {urlError || urlHint ? (
                      <p id="provider-config-url-note" className={`mt-1 text-xs ${urlError ? "text-destructive" : "text-amber-700 dark:text-amber-400"}`} role={urlError ? "alert" : "note"}>{urlError || urlHint}</p>
                    ) : null}
                  </div>
                </div>
                <div className="provider-config-field">
                  <Label htmlFor="provider-config-secret">Secret</Label>
                  <Input id="provider-config-secret" autoComplete="new-password" className="h-9 min-w-0" disabled={saving} aria-invalid={Boolean(needsKey)} onChange={(event) => setSecret(event.target.value)} placeholder={translateUi("输入新 Secret", "Enter new secret")} type="password" value={secret} />
                </div>
                {needsKey && <p className="text-xs text-destructive" role="alert">{changingOrigin
                  ? translateUi("服务地址和协议均已更改，请重新填写 API Key。", "Enter a new API key for this service and protocol.")
                  : translateUi("切换后需要 API Key，原连接尚未保存密钥。", "The new protocol needs an API key. This connection has no saved key.")}</p>}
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
              disabled={saving || !hasSaveableChanges || Boolean(manualModelId.trim()) || Boolean(connectionDirty && urlError) || Boolean(needsKey)}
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
