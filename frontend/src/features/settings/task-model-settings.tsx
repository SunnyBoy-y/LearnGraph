import { tx as translateUi, useI18n as useUiLocale } from '@/lib/i18n'
import { Input } from '@/components/ui/input';
import { Button } from '@/components/ui/button';
import { AdvancedSettings } from './settings-primitives';
import { useSettingsDirty } from '@/lib/settings-dirty';
import { Link } from 'react-router-dom';
import { discoverProviderModels, getMemoryEnhancement, listProviderCatalog, listProviders, listSettings, updateMemoryEnhancement, updateProvider, updateSetting } from "@/api";
import { FEATURE_MODEL_DEFAULT, FEATURE_MODEL_FOLLOW_CONVERSATION, SearchableFeatureModelSelect, featureModelValue, parseFeatureModelValue, useFeatureModelChoices, withConfiguredModelChoice, } from "@/components/shared/feature-model-select";
import { ErrorState, LoadingState } from '@/components/shared/page-elements';
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle, } from "@/components/ui/alert-dialog";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue, } from "@/components/ui/select";
import { useAuth } from "@/features/auth/auth-context-value";
import { workspaceQueryKey } from "@/lib/query-keys";
import { CHAT_AUTO_TITLE_MODEL_SETTING_KEY, CHAT_DICTATION_CLEANUP_MODEL_SETTING_KEY, CHAT_SUGGESTED_PROMPTS_MODEL_SETTING_KEY, PRACTICE_EXERCISE_MODEL_SETTING_KEY, readChatFeatureModelSetting } from "@/lib/workspace-settings";
import type { MemoryEnhancementUpdateRequest } from "@/types/memory";
import type { WorkspaceSetting } from "@/types/settings";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import { toast } from '@/lib/notifications';
import { SettingRow, SettingsSection } from './settings-primitives';
function useTaskModelSettings() {
    const auth = useAuth();
    const requestOptions = { headers: { 'X-Workspace-ID': auth.workspaceId } };
    const queryClient = useQueryClient();
    const settingsQueryKey = workspaceQueryKey(auth.workspaceId, "settings");
    const settings = useQuery({
        queryKey: settingsQueryKey,
        queryFn: listSettings,
        staleTime: 30000,
    });
    const providers = useQuery({
        queryKey: workspaceQueryKey(auth.workspaceId, "providers"),
        queryFn: listProviders,
        staleTime: 30000,
    });
    const { choices: featureModelChoices } = useFeatureModelChoices();
    const memoryEnhancement = useQuery({
        queryKey: workspaceQueryKey(auth.workspaceId, "memory-enhancement"),
        queryFn: getMemoryEnhancement,
        staleTime: 30000,
    });
    const [embeddingModelDraft, setEmbeddingModelDraft] = useState('');
    useSettingsDirty('embedding-model-draft', Boolean(embeddingModelDraft.trim() && embeddingModelDraft.trim() !== memoryEnhancement.data?.embedding.model_id));
    const [pendingEmbeddingSwitch, setPendingEmbeddingSwitch] = useState<MemoryEnhancementUpdateRequest | null>(null);
    const saveMemoryEnhancement = useMutation({
    onMutate: () => auth.workspaceId,
        mutationFn: (updates: MemoryEnhancementUpdateRequest) => updateMemoryEnhancement(updates, requestOptions),
        onError: (error) => toast.error(error.message),
        onSuccess: (view, updates, workspaceId) => {
            if (updates.embedding?.provider_id !== undefined || (updates.embedding?.model_id && updates.embedding.model_id === embeddingModelDraft.trim())) setEmbeddingModelDraft('');
            queryClient.setQueryData(workspaceQueryKey(workspaceId!, "memory-enhancement"), view);
            toast.success(view.cache_invalidated
                ? "已切换 Embedding 模型：语义召回已降级，需重建索引"
                : translateUi("记忆设置已更新", "Memory settings updated"));
        },
    });
    const embeddingSwitchInvalidates = (patch: MemoryEnhancementUpdateRequest): boolean => {
        const current = memoryEnhancement.data;
        if (!current || !(current.indexed_memories > 0))
            return false;
        const target = patch.embedding;
        if (!target)
            return false;
        const providerChanged = target.provider_id !== undefined &&
            target.provider_id !== current.embedding.provider_id;
        const modelChanged = target.model_id !== undefined &&
            target.model_id !== current.embedding.model_id;
        return providerChanged || modelChanged;
    };
    const applyEmbeddingPatch = (patch: MemoryEnhancementUpdateRequest) => {
        if (embeddingSwitchInvalidates(patch)) {
            setPendingEmbeddingSwitch(patch);
            return;
        }
        saveMemoryEnhancement.mutate(patch);
    };
    const providerCatalog = useQuery({
        queryKey: ["provider-catalog"],
        queryFn: listProviderCatalog,
        staleTime: 30000,
    });
    const embeddingProviders = useMemo(() => {
        const roleByType = new Map((providerCatalog.data ?? []).map((item) => [item.provider_type, item.role]));
        const rows = (providers.data ?? []).filter((provider) => provider.enabled && roleByType.get(provider.provider_type) === "embedding");
        // A previously configured provider (for example an OpenAI-compatible chat
        // row that also serves /embeddings) stays selectable after this list
        // narrowed to the dedicated embedding role.
        const configuredId = memoryEnhancement.data?.embedding.provider_id;
        if (configuredId && !rows.some((row) => row.id === configuredId)) {
            const configured = (providers.data ?? []).find((row) => row.id === configuredId);
            if (configured)
                rows.push(configured);
        }
        return rows;
    }, [providerCatalog.data, providers.data, memoryEnhancement.data]);
    const selectedEmbeddingProvider = embeddingProviders.find((provider) => provider.id === memoryEnhancement.data?.embedding.provider_id);
    const embeddingDiscovery = useQuery({
        queryKey: workspaceQueryKey(auth.workspaceId, "settings-embedding-models", selectedEmbeddingProvider?.id, selectedEmbeddingProvider?.base_url, selectedEmbeddingProvider?.provider_type),
        queryFn: () => discoverProviderModels(selectedEmbeddingProvider!.id),
        staleTime: 30000,
        retry: false,
        enabled: Boolean(selectedEmbeddingProvider?.enabled),
    });
    const embeddingModels = (embeddingDiscovery.data?.models ?? []).filter((model) => model.enabled !== false);
    const configuredEmbeddingModelId = memoryEnhancement.data?.embedding.model_id ?? "";
    const configuredEmbeddingModelNotice = !selectedEmbeddingProvider
        ? "当前配置，连接不可用"
        : !selectedEmbeddingProvider.enabled
            ? "当前配置，服务已停用"
            : embeddingDiscovery.data?.models.some((model) => model.id === configuredEmbeddingModelId && model.enabled === false)
                ? "当前配置，模型已停用"
                : embeddingDiscovery.isError
                    ? "当前配置，发现失败，待验证"
                    : !embeddingDiscovery.isSuccess
                        ? "当前配置，待验证"
                        : "当前配置，未发现";
    const visibleEmbeddingModels = configuredEmbeddingModelId &&
        !embeddingModels.some((model) => model.id === configuredEmbeddingModelId)
        ? [
            ...embeddingModels,
            {
                id: configuredEmbeddingModelId,
                roles: ["embedding"],
                streaming: false,
                remote: true,
                enabled: false,
            },
        ]
        : embeddingModels;
    const saveFeatureModel = useMutation({
        onMutate: () => settingsQueryKey,
        mutationFn: ({ key, provider_id, model_id, }: {
            key: string;
            provider_id: string | null;
            model_id: string | null;
        }) => updateSetting(key, { provider_id, model_id }, requestOptions),
        onError: (error) => toast.error(error.message),
        onSuccess: (setting, _variables, originKey) => {
            queryClient.setQueryData<WorkspaceSetting[]>(originKey!, (current) => [
                ...(current ?? []).filter((item) => item.key !== setting.key),
                setting,
            ]);
            if (setting.key === CHAT_SUGGESTED_PROMPTS_MODEL_SETTING_KEY) {
                queryClient.removeQueries({ queryKey: ["suggested-prompts"] });
            }
            toast.success("功能模型设置已更新");
        },
    });
    const autoTitleModel = useMemo(() => readChatFeatureModelSetting(settings.data, CHAT_AUTO_TITLE_MODEL_SETTING_KEY), [settings.data]);
    const suggestedPromptsModel = useMemo(() => readChatFeatureModelSetting(settings.data, CHAT_SUGGESTED_PROMPTS_MODEL_SETTING_KEY), [settings.data]);
    const dictationCleanupModel = useMemo(() => readChatFeatureModelSetting(settings.data, CHAT_DICTATION_CLEANUP_MODEL_SETTING_KEY), [settings.data]);
    const exerciseModel = useMemo(() => readChatFeatureModelSetting(settings.data, PRACTICE_EXERCISE_MODEL_SETTING_KEY), [settings.data]);
    const memoryExtractionCfg = memoryEnhancement.data?.extraction;
    const memoryFollowsConversation = memoryExtractionCfg?.follow_conversation === true;
    const memoryModelValue = memoryFollowsConversation
        ? FEATURE_MODEL_FOLLOW_CONVERSATION
        : featureModelValue(memoryExtractionCfg?.provider_id || null, memoryExtractionCfg?.model_id || null);
    const memoryModelChoices = withConfiguredModelChoice(featureModelChoices, memoryExtractionCfg?.provider_id ?? "", memoryExtractionCfg?.model_id ?? "", (providers.data ?? []).find((item) => item.id === memoryExtractionCfg?.provider_id)?.display_name);
    const [embeddingDimensionsDraft, setEmbeddingDimensionsDraft] = useState('');
    const [embeddingQueryInstDraft, setEmbeddingQueryInstDraft] = useState('');
    const [embeddingDocInstDraft, setEmbeddingDocInstDraft] = useState('');
    useEffect(() => {
        const caps = selectedEmbeddingProvider?.capabilities;
        const dim = caps && typeof caps.embedding_dimensions === 'number' ? String(caps.embedding_dimensions) : '';
        const qInst = caps && typeof caps.embedding_query_instruction === 'string' ? caps.embedding_query_instruction : '';
        const dInst = caps && typeof caps.embedding_document_instruction === 'string' ? caps.embedding_document_instruction : '';
        setEmbeddingDimensionsDraft(dim);
        setEmbeddingQueryInstDraft(qInst);
        setEmbeddingDocInstDraft(dInst);
    }, [selectedEmbeddingProvider?.id, selectedEmbeddingProvider?.capabilities]);
    const saveEmbeddingProviderParams = useMutation({
        onMutate: () => auth.workspaceId,
        mutationFn: (payload: { dimensions: string; queryInst: string; docInst: string }) => {
            if (!selectedEmbeddingProvider) throw new Error("请先选择 Embedding Provider");
            const parsedDim = payload.dimensions.trim() === '' ? 0 : Math.max(0, Math.min(16384, Math.round(Number(payload.dimensions) || 0)));
            return updateProvider(
                selectedEmbeddingProvider.id,
                {
                    embedding_dimensions: parsedDim,
                    embedding_query_instruction: payload.queryInst,
                    embedding_document_instruction: payload.docInst,
                },
                requestOptions,
            );
        },
        onError: (error) => toast.error(error.message),
        onSuccess: (_updated, _vars, workspaceId) => {
            void queryClient.invalidateQueries({ queryKey: workspaceQueryKey(workspaceId!, "providers") });
            void queryClient.invalidateQueries({ queryKey: workspaceQueryKey(workspaceId!, "memory-enhancement") });
            toast.success("已更新 Embedding 维度与指令配置（若已开启语义检索将自动后台重建索引）");
        },
    });
    const savedDim = selectedEmbeddingProvider?.capabilities && typeof selectedEmbeddingProvider.capabilities.embedding_dimensions === 'number'
        ? String(selectedEmbeddingProvider.capabilities.embedding_dimensions)
        : '';
    const savedQueryInst = selectedEmbeddingProvider?.capabilities && typeof selectedEmbeddingProvider.capabilities.embedding_query_instruction === 'string'
        ? selectedEmbeddingProvider.capabilities.embedding_query_instruction
        : '';
    const savedDocInst = selectedEmbeddingProvider?.capabilities && typeof selectedEmbeddingProvider.capabilities.embedding_document_instruction === 'string'
        ? selectedEmbeddingProvider.capabilities.embedding_document_instruction
        : '';
    const manualModelChanged = Boolean(embeddingModelDraft.trim() && embeddingModelDraft.trim() !== configuredEmbeddingModelId);
    const manualParamsChanged = embeddingDimensionsDraft !== savedDim || embeddingQueryInstDraft !== savedQueryInst || embeddingDocInstDraft !== savedDocInst;
    const manualDirty = manualModelChanged || manualParamsChanged;
    async function saveManualEmbeddingConfig() {
        if (!selectedEmbeddingProvider?.enabled || !manualDirty) return;
        if (manualParamsChanged) {
            await saveEmbeddingProviderParams.mutateAsync({
                dimensions: embeddingDimensionsDraft,
                queryInst: embeddingQueryInstDraft,
                docInst: embeddingDocInstDraft,
            });
        }
        if (manualModelChanged) {
            applyEmbeddingPatch({ embedding: { model_id: embeddingModelDraft.trim() } });
        }
    }
    return { embeddingModelDraft, setEmbeddingModelDraft, embeddingDimensionsDraft, setEmbeddingDimensionsDraft, embeddingQueryInstDraft, setEmbeddingQueryInstDraft, embeddingDocInstDraft, setEmbeddingDocInstDraft, saveEmbeddingProviderParams, manualDirty, saveManualEmbeddingConfig, settings, memoryEnhancement, providers, saveFeatureModel, featureModelChoices, autoTitleModel, suggestedPromptsModel, dictationCleanupModel, exerciseModel, saveMemoryEnhancement, memoryModelChoices, memoryModelValue, auth, embeddingProviders, applyEmbeddingPatch, selectedEmbeddingProvider, embeddingDiscovery, visibleEmbeddingModels, configuredEmbeddingModelNotice, pendingEmbeddingSwitch, setPendingEmbeddingSwitch };
}
export function TaskModelSettings() {
    const { workspaceId } = useAuth();
    return <TaskModelSettingsForm key={workspaceId}/>;
}
function TaskModelSettingsForm() {
  useUiLocale();
    const { embeddingModelDraft, setEmbeddingModelDraft, embeddingDimensionsDraft, setEmbeddingDimensionsDraft, embeddingQueryInstDraft, setEmbeddingQueryInstDraft, embeddingDocInstDraft, setEmbeddingDocInstDraft, saveEmbeddingProviderParams, manualDirty, saveManualEmbeddingConfig, settings, memoryEnhancement, providers, saveFeatureModel, featureModelChoices, autoTitleModel, suggestedPromptsModel, dictationCleanupModel, exerciseModel, saveMemoryEnhancement, memoryModelChoices, memoryModelValue, auth, embeddingProviders, applyEmbeddingPatch, selectedEmbeddingProvider, embeddingDiscovery, visibleEmbeddingModels, configuredEmbeddingModelNotice, pendingEmbeddingSwitch, setPendingEmbeddingSwitch } = useTaskModelSettings();
    const ollamaConnectionFailed = ["ollama", "ollama_embedding"].includes(selectedEmbeddingProvider?.provider_type ?? "") &&
        /connection refused|econnrefused|errno 111|10061|all connection attempts failed/i.test(embeddingDiscovery.error?.message ?? "");
    const optionsFor = (configured: typeof autoTitleModel) => withConfiguredModelChoice(featureModelChoices, configured.provider_id ?? '', configured.model_id ?? '', providers.data?.find(item => item.id === configured.provider_id)?.display_name).map(choice => ({ value: choice.value, label: choice.label + (featureModelChoices.some(item => item.value === choice.value) ? '' : '（当前配置，未发现或已停用）') }));
    if (settings.isPending || memoryEnhancement.isPending || providers.isPending)
        return <LoadingState />;
    const readError = settings.error ?? memoryEnhancement.error ?? providers.error;
    if (readError)
        return <ErrorState message={readError.message}/>;
    return (<SettingsSection><SettingRow title="生成标题模型" description="首条用户消息后的自动命名"><SearchableFeatureModelSelect ariaLabel="生成标题模型" disabled={saveFeatureModel.isPending || providers.isPending} onValueChange={(value) => {
            const parsed = parseFeatureModelValue(value);
            saveFeatureModel.mutate({ key: CHAT_AUTO_TITLE_MODEL_SETTING_KEY, ...parsed });
        }} options={[{ value: "default", label: "跟随对话模型" }, ...optionsFor(autoTitleModel)]} placeholder="跟随对话模型" value={featureModelValue(autoTitleModel.provider_id, autoTitleModel.model_id)}/></SettingRow><SettingRow title="生成下一步问题提示模型" description="空会话与每轮完成后的追问建议"><SearchableFeatureModelSelect ariaLabel="生成下一步问题提示模型" disabled={saveFeatureModel.isPending || providers.isPending} onValueChange={(value) => {
            const parsed = parseFeatureModelValue(value);
            saveFeatureModel.mutate({ key: CHAT_SUGGESTED_PROMPTS_MODEL_SETTING_KEY, ...parsed });
        }} options={[{ value: "default", label: "跟随对话模型" }, ...optionsFor(suggestedPromptsModel)]} placeholder="跟随对话模型" value={featureModelValue(suggestedPromptsModel.provider_id, suggestedPromptsModel.model_id)}/></SettingRow><SettingRow title="语音转写整理模型" description="听写时的语气词去除与错字修正；建议选择低价的快速模型"><SearchableFeatureModelSelect ariaLabel="语音转写整理模型" disabled={saveFeatureModel.isPending || providers.isPending} onValueChange={(value) => {
            const parsed = parseFeatureModelValue(value);
            saveFeatureModel.mutate({ key: CHAT_DICTATION_CLEANUP_MODEL_SETTING_KEY, ...parsed });
        }} options={[{ value: "default", label: "跟随对话模型" }, ...optionsFor(dictationCleanupModel)]} placeholder="跟随对话模型" value={featureModelValue(dictationCleanupModel.provider_id, dictationCleanupModel.model_id)}/></SettingRow><SettingRow title="练习出题与判分模型" description="复习与练习中心的出题与简答题判分；建议选择支持思考的强模型，未配置时跟随对话模型"><SearchableFeatureModelSelect ariaLabel="练习出题与判分模型" disabled={saveFeatureModel.isPending || providers.isPending} onValueChange={(value) => {
            const parsed = parseFeatureModelValue(value);
            saveFeatureModel.mutate({ key: PRACTICE_EXERCISE_MODEL_SETTING_KEY, ...parsed });
        }} options={[{ value: "default", label: "跟随对话模型" }, ...optionsFor(exerciseModel)]} placeholder="跟随对话模型" value={featureModelValue(exerciseModel.provider_id, exerciseModel.model_id)}/></SettingRow><SettingRow title="记忆整理模型" description="记忆整理未指定模型时使用工作区默认模型；后台会话摘要需要明确指定模型。"><SearchableFeatureModelSelect ariaLabel="记忆整理模型" disabled={saveMemoryEnhancement.isPending || memoryEnhancement.isPending || providers.isPending} onValueChange={(value) => {
            const follow_conversation = value === FEATURE_MODEL_FOLLOW_CONVERSATION;
            const parsed = parseFeatureModelValue(value);
            const patch = { provider_id: follow_conversation ? "" : (parsed.provider_id ?? ""), model_id: follow_conversation ? "" : (parsed.model_id ?? ""), follow_conversation };
            saveMemoryEnhancement.mutate({ extraction: patch, summarization: patch });
        }} options={[{ value: FEATURE_MODEL_DEFAULT, label: translateUi("未配置", "Not configured") }, { value: FEATURE_MODEL_FOLLOW_CONVERSATION, label: "跟随对话模型" }, ...memoryModelChoices.map((choice) => ({ value: choice.value, label: choice.label + (featureModelChoices.some(item => item.value === choice.value) ? '' : '（当前配置，未发现或已停用）') }))]} placeholder={translateUi("未配置", "Not configured")} value={memoryModelValue}/></SettingRow><div className="rounded-xl border p-4">
            <p className="text-sm font-medium">Embedding 模型</p>
            <p className="mt-1 text-xs text-muted-foreground">
              语义检索召回使用；在
              <Link className="underline underline-offset-2" to={`/w/${auth.workspaceId}/settings/models`}>
                Provider 管理
              </Link>
              的「Embedding」分类下创建服务
            </p>
            <Select disabled={saveMemoryEnhancement.isPending ||
            memoryEnhancement.isPending ||
            providers.isPending} onValueChange={(provider_id) => {
            const provider = embeddingProviders.find((item) => item.id === provider_id);
            const defaultModel = provider?.capabilities.default_embedding_model_id;
            applyEmbeddingPatch({
                embedding: {
                    provider_id: provider_id === "none" ? "" : provider_id,
                    model_id: typeof defaultModel === "string" ? defaultModel : "",
                },
            });
        }} value={memoryEnhancement.data?.embedding.provider_id || "none"}>
              <SelectTrigger aria-label="Embedding Provider" className="mt-3">
                <SelectValue placeholder="选择 Embedding Provider"/>
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="none">{translateUi("未配置", "Not configured")}</SelectItem>
                {memoryEnhancement.data?.embedding.provider_id && !selectedEmbeddingProvider ? <SelectItem value={memoryEnhancement.data.embedding.provider_id} disabled>当前连接已删除或不可访问</SelectItem> : null}
                {embeddingProviders.map((item) => (<SelectItem key={item.id} value={item.id} disabled={!item.enabled}>
                    {item.display_name}{!item.enabled ? "（已停用）" : ""}
                  </SelectItem>))}
              </SelectContent>
            </Select>
            <SearchableFeatureModelSelect ariaLabel="Embedding 模型" disabled={saveMemoryEnhancement.isPending || memoryEnhancement.isPending || !selectedEmbeddingProvider?.enabled || embeddingDiscovery.isPending || visibleEmbeddingModels.length === 0} onValueChange={(model_id) => applyEmbeddingPatch({ embedding: { model_id } })} options={visibleEmbeddingModels.map((model) => ({ value: model.id, label: `${model.id}${model.enabled === false ? `（${configuredEmbeddingModelNotice}）` : ""}` }))} placeholder={!selectedEmbeddingProvider ? "请先选择 Embedding Provider" : embeddingDiscovery.isPending ? "正在发现 Embedding 模型…" : visibleEmbeddingModels.length === 0 ? "该 Provider 尚无已启用的已发现模型" : "选择 Embedding 模型"} value={memoryEnhancement.data?.embedding.model_id || ""}/>

            {selectedEmbeddingProvider?.enabled && visibleEmbeddingModels.length === 0 && !embeddingDiscovery.isPending && !embeddingDiscovery.error ? (
              <div className="mt-3 space-y-1.5 rounded-lg border border-dashed p-3">
                <p className="text-xs text-muted-foreground">未从服务端发现模型列表，可直接手动输入 Embedding 模型 ID：</p>
                <div className="flex flex-wrap gap-2">
                  <Input aria-label="快捷输入 Embedding 模型 ID" value={embeddingModelDraft} placeholder={memoryEnhancement.data?.embedding.model_id || '例如 text-embedding-v4 / bge-m3'} onChange={event => setEmbeddingModelDraft(event.target.value)} className="flex-1"/>
                  <Button size="sm" variant="outline" disabled={!embeddingModelDraft.trim() || saveMemoryEnhancement.isPending} onClick={() => applyEmbeddingPatch({ embedding: { model_id: embeddingModelDraft.trim() } })}>保存模型</Button>
                </div>
              </div>
            ) : null}

            {memoryEnhancement.data?.embedding.provider_id && memoryEnhancement.data?.embedding.model_id && !memoryEnhancement.data?.embedding.enabled ? (
              <p className="mt-2 text-xs text-amber-600 dark:text-amber-400">
                已选定 Embedding 模型，但语义检索开关尚未开启；请前往
                <Link className="mx-1 underline underline-offset-2" to={`/w/${auth.workspaceId}/settings/memory`}>
                  记忆与检索
                </Link>
                开启语义检索以生效。
              </p>
            ) : null}

            {embeddingDiscovery.error ? <div role="alert" className="mt-3 space-y-2 text-xs">
              <p className="text-destructive">无法发现检索模型：{embeddingDiscovery.error.message}</p>
              {ollamaConnectionFailed ? <div className="space-y-1 text-muted-foreground">
                <p>Ollama 服务连接被拒绝，请在运行 Ollama 的电脑上打开 Ollama 应用，或在终端运行 <code>ollama serve</code>。</p>
                <p>若 LearnGraph 运行于 Docker，请检查容器到 Ollama 所在宿主机的连接和端口（默认 11434）；容器中的 127.0.0.1 指向容器自身。</p>
                <p>服务启动后重新发现模型。当前模型配置已保留，手动输入模型 ID 无法修复连接问题。</p>
              </div> : <p className="text-muted-foreground">请检查 Provider 服务地址和连接状态后重试。仅当服务可连接但不支持模型列表时，在高级区域手动输入模型 ID。</p>}
              <div className="flex flex-wrap items-center gap-2">
                <Button size="sm" variant="outline" onClick={() => void embeddingDiscovery.refetch()} disabled={embeddingDiscovery.isFetching}>{embeddingDiscovery.isFetching ? "正在重新发现…" : "重新发现模型"}</Button>
                <Link className="underline underline-offset-2" to={`/w/${auth.workspaceId}/settings/models`}>检查 Provider 配置</Link>
              </div>
            </div> : null}
            <AdvancedSettings title="手动配置检索模型" description="用于手动指定未发现的模型 ID，以及覆盖输出维度或模型检索指令前缀（留空使用模型默认）。">
              <SettingRow title="Embedding 模型 ID">
                <Input aria-label="手动 Embedding 模型 ID" value={embeddingModelDraft} placeholder={memoryEnhancement.data?.embedding.model_id || '输入模型 ID'} onChange={event => setEmbeddingModelDraft(event.target.value)}/>
              </SettingRow>
              {selectedEmbeddingProvider?.enabled ? (
                <>
                  <SettingRow title="输出维度（Dimensions）" description="仅部分模型支持变维度（如 text-embedding-3 / v4 / qwen3-embedding），留空或填 0 使用模型默认。">
                    <Input aria-label="Embedding 输出维度" type="number" min={0} max={16384} value={embeddingDimensionsDraft} placeholder="默认（如 1024 / 512）" onChange={event => setEmbeddingDimensionsDraft(event.target.value)}/>
                  </SettingRow>
                  <SettingRow title="Query 指令前缀" description="检索提问时附加的前缀，留空按模型自动匹配。">
                    <Input aria-label="Embedding Query 指令前缀" value={embeddingQueryInstDraft} placeholder="留空使用模型默认指令" onChange={event => setEmbeddingQueryInstDraft(event.target.value)}/>
                  </SettingRow>
                  <SettingRow title="Document 指令前缀" description="构建记忆索引时附加的前缀，留空按模型自动匹配。">
                    <Input aria-label="Embedding Document 指令前缀" value={embeddingDocInstDraft} placeholder="留空使用模型默认指令" onChange={event => setEmbeddingDocInstDraft(event.target.value)}/>
                  </SettingRow>
                </>
              ) : null}
              <div className="flex justify-end pt-1">
                <Button size="sm" variant="outline" disabled={!selectedEmbeddingProvider?.enabled || !manualDirty || saveEmbeddingProviderParams.isPending || saveMemoryEnhancement.isPending} onClick={() => void saveManualEmbeddingConfig()}>
                  {saveEmbeddingProviderParams.isPending || saveMemoryEnhancement.isPending ? translateUi("保存中…", "Saving…") : translateUi("保存配置", "Save settings")}
                </Button>
              </div>
            </AdvancedSettings>
            <Link className="mt-3 inline-block text-xs underline underline-offset-4" to={`/w/${auth.workspaceId}/settings/memory`}>管理检索索引</Link>
            <AlertDialog open={pendingEmbeddingSwitch !== null} onOpenChange={(open) => {
            if (!open)
                setPendingEmbeddingSwitch(null);
        }}>
              <AlertDialogContent>
                <AlertDialogHeader>
                  <AlertDialogTitle>
                    切换 Embedding 模型会使现有向量缓存失效
                  </AlertDialogTitle>
                  <AlertDialogDescription>
                    新模型下的记忆需要重新生成索引（确认切换后若已开启语义检索，将自动在后台重建索引并清理旧模型缓存）。
                    记忆内容本身不会丢失。
                  </AlertDialogDescription>
                </AlertDialogHeader>
                <AlertDialogFooter>
                  <AlertDialogCancel>{translateUi("取消", "Cancel")}</AlertDialogCancel>
                  <AlertDialogAction onClick={() => {
            const patch = pendingEmbeddingSwitch;
            setPendingEmbeddingSwitch(null);
            if (patch)
                saveMemoryEnhancement.mutate(patch);
        }}>
                    确认切换
                  </AlertDialogAction>
                </AlertDialogFooter>
              </AlertDialogContent>
            </AlertDialog>
          </div></SettingsSection>);
}
