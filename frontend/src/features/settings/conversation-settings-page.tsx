import { tx as translateUi, useI18n as useUiLocale } from '@/lib/i18n'
import { useAuth } from '@/features/auth/auth-context-value';
import { getMemoryEnhancement, listSettings, updateMemoryEnhancement, updateSetting } from "@/api";
import { ErrorState, LoadingState, PageFrame, PageIntro } from '@/components/shared/page-elements';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue, } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { usePerformancePreferences } from "@/features/chat/stream-stats";
import { workspaceQueryKey } from "@/lib/query-keys";
import type { ResponseMode } from "@/lib/session-composer-prefs";
import { CHAT_CONTEXT_USAGE_SETTING_KEY, CHAT_DEFAULT_RESPONSE_MODE_SETTING_KEY, CHAT_SUGGESTED_PROMPTS_SETTING_KEY, CHAT_THINKING_CHAIN_DEFAULT_SETTING_KEY, areChatSuggestedPromptsEnabled, isChatContextUsageEnabled, readChatDefaultResponseMode, readChatThinkingChainDefault } from "@/lib/workspace-settings";
import type { MemoryEnhancementUpdateRequest } from "@/types/memory";
import type { WorkspaceSetting } from "@/types/settings";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import { useLocation, useSearchParams } from "react-router-dom";
import { toast } from '@/lib/notifications';
import { ArchivedSessionsPage } from './archived-sessions-page';
import { AdvancedSettings, SettingRow, SettingsSection } from './settings-primitives';
import { SettingsTabs } from './settings-tabs';
import { StickerSettingsPanel } from './sticker-settings';

function useConversationSettingsPage() {
    const auth = useAuth();
    const queryClient = useQueryClient();
    const settingsQueryKey = workspaceQueryKey(auth.workspaceId, "settings");
    const settings = useQuery({
        queryKey: settingsQueryKey,
        queryFn: listSettings,
        staleTime: 30000,
    });
    const performance = usePerformancePreferences(auth.workspaceId);
    const saveSuggestedPrompts = useMutation({
        mutationFn: (enabled: boolean) => updateSetting(CHAT_SUGGESTED_PROMPTS_SETTING_KEY, { enabled }),
        onError: (error) => toast.error(error.message),
        onSuccess: (setting) => {
            queryClient.setQueryData<WorkspaceSetting[]>(settingsQueryKey, (current) => [
                ...(current ?? []).filter((item) => item.key !== setting.key),
                setting,
            ]);
            queryClient.removeQueries({ queryKey: ["suggested-prompts"] });
            toast.success(translateUi("对话问题提示设置已更新", "Conversation suggestions updated"));
        },
    });
    const saveContextUsage = useMutation({
        mutationFn: (enabled: boolean) => updateSetting(CHAT_CONTEXT_USAGE_SETTING_KEY, { enabled }),
        onError: (error) => toast.error(error.message),
        onSuccess: (setting) => {
            queryClient.setQueryData<WorkspaceSetting[]>(settingsQueryKey, (current) => [
                ...(current ?? []).filter((item) => item.key !== setting.key),
                setting,
            ]);
            toast.success(translateUi("上下文用量显示设置已更新", "Context usage display updated"));
        },
    });
    const saveDefaultResponseMode = useMutation({
        mutationFn: (response_mode: ResponseMode) => updateSetting(CHAT_DEFAULT_RESPONSE_MODE_SETTING_KEY, { response_mode }),
        onError: (error) => toast.error(error.message),
        onSuccess: (setting) => {
            queryClient.setQueryData<WorkspaceSetting[]>(settingsQueryKey, (current) => [
                ...(current ?? []).filter((item) => item.key !== setting.key),
                setting,
            ]);
            toast.success(translateUi("默认响应模式已更新", "Default response mode updated"));
        },
    });
    const saveThinkingChainDefault = useMutation({
        mutationFn: (default_state: "open" | "collapsed") => updateSetting(CHAT_THINKING_CHAIN_DEFAULT_SETTING_KEY, { default_state }),
        onError: (error) => toast.error(error.message),
        onSuccess: (setting) => {
            queryClient.setQueryData<WorkspaceSetting[]>(settingsQueryKey, (current) => [
                ...(current ?? []).filter((item) => item.key !== setting.key),
                setting,
            ]);
            toast.success(translateUi("思维链默认状态已更新", "Default reasoning display updated"));
        },
    });
    const memoryEnhancement = useQuery({
        queryKey: workspaceQueryKey(auth.workspaceId, "memory-enhancement"),
        queryFn: getMemoryEnhancement,
        staleTime: 30000,
    });
    const saveMemoryEnhancement = useMutation({
        mutationFn: (updates: MemoryEnhancementUpdateRequest) => updateMemoryEnhancement(updates),
        onError: (error) => toast.error(error.message),
        onSuccess: (view) => {
            queryClient.setQueryData(workspaceQueryKey(auth.workspaceId, "memory-enhancement"), view);
            toast.success(view.cache_invalidated
                ? translateUi("已切换语义检索模型：需重建索引后才能恢复语义检索", "Semantic retrieval model changed. Rebuild the index to resume semantic retrieval")
                : translateUi("记忆设置已更新", "Memory settings updated"));
        },
    });
    const suggestedPromptsEnabled = areChatSuggestedPromptsEnabled(settings.data);
    const contextUsageEnabled = isChatContextUsageEnabled(settings.data);
    const defaultResponseMode = readChatDefaultResponseMode(settings.data);
    const thinkingChainDefaultOpen = readChatThinkingChainDefault(settings.data);
    return { settings, memoryEnhancement, saveDefaultResponseMode, defaultResponseMode, suggestedPromptsEnabled, saveSuggestedPrompts, saveThinkingChainDefault, thinkingChainDefaultOpen, saveMemoryEnhancement, contextUsageEnabled, saveContextUsage, performance };
}

export function ConversationSettingsPage() {
  useUiLocale();
    const location = useLocation();
    const [params, setParams] = useSearchParams();
    const hash = location.hash || (typeof window !== "undefined" ? window.location.hash : "");

    useEffect(() => {
        const tabParam = params.get("tab");
        if (tabParam === "market" || (!tabParam && (hash === "#stickers" || hash === "#sticker-market"))) {
            const updated = new URLSearchParams(params);
            updated.set("tab", "stickers");
            setParams(updated, { replace: true });
        }
    }, [hash, params, setParams]);

    const { settings, memoryEnhancement, saveDefaultResponseMode, defaultResponseMode, suggestedPromptsEnabled, saveSuggestedPrompts, saveThinkingChainDefault, thinkingChainDefaultOpen, saveMemoryEnhancement, contextUsageEnabled, saveContextUsage, performance } = useConversationSettingsPage();
    if (settings.isPending || memoryEnhancement.isPending)
        return <LoadingState />;
    const readError = settings.error ?? memoryEnhancement.error;
    if (readError)
        return <ErrorState message={readError.message} />;

    const behaviorContent = (
        <>
            <SettingsSection title="默认行为" description="">
                <SettingRow title={translateUi("默认响应模式", "Default response mode")} description={translateUi("新建对话时的默认状态：极速 / 智能体；已有会话仍记住各自上次选择", "Default for new chats: Fast / Agent. Existing chats remember their last selection")}>
                    <Select disabled={saveDefaultResponseMode.isPending} onValueChange={(value) => saveDefaultResponseMode.mutate(value as ResponseMode)} value={defaultResponseMode}>
                        <SelectTrigger aria-label={translateUi("默认响应模式", "Default response mode")} className="w-[8.5rem] shrink-0">
                            <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                            <SelectItem value="fast">{translateUi("极速", "Fast")}</SelectItem>
                            <SelectItem value="agentic">{translateUi("智能体", "Agent")}</SelectItem>
                        </SelectContent>
                    </Select>
                </SettingRow>
                <SettingRow title={translateUi("生成下一步问题提示", "Generate follow-up suggestions")} description={translateUi("关闭后不会请求提示生成", "No suggestions are generated when disabled")}>
                    <Switch aria-label={translateUi("生成下一步问题提示", "Generate follow-up suggestions")} checked={suggestedPromptsEnabled} disabled={saveSuggestedPrompts.isPending} onCheckedChange={(enabled) => saveSuggestedPrompts.mutate(enabled)} />
                </SettingRow>
                <SettingRow title={translateUi("思考过程默认显示状态", "Default reasoning display")} description={translateUi("默认折叠，可改为展开；最终回答开始时自动收起，也可随时手动展开查看。", "Collapsed by default. You can expand it; it collapses when the final answer starts and can be reopened anytime.")}>
                    <Select disabled={saveThinkingChainDefault.isPending} onValueChange={(value) => saveThinkingChainDefault.mutate(value as "open" | "collapsed")} value={thinkingChainDefaultOpen ? "open" : "collapsed"}>
                        <SelectTrigger aria-label={translateUi("思维链处理中默认状态", "Default reasoning display while processing")} className="w-[8.5rem] shrink-0">
                            <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                            <SelectItem value="open">{translateUi("展开", "Expand")}</SelectItem>
                            <SelectItem value="collapsed">{translateUi("折叠", "Collapse")}</SelectItem>
                        </SelectContent>
                    </Select>
                </SettingRow>
            </SettingsSection>
            <SettingsSection title={translateUi("上下文管理", "Context management")} description="">
                <SettingRow title="自动压缩长对话（会话摘要）" description={translateUi("自动压缩长对话，与长期记忆整理共用模型。", "Automatically compact long conversations using the memory organization model.")}>
                    <Switch aria-label={translateUi("会话摘要", "Conversation summary")} checked={memoryEnhancement.data?.summarization.enabled ?? false} disabled={memoryEnhancement.isPending || saveMemoryEnhancement.isPending} onCheckedChange={(enabled) => saveMemoryEnhancement.mutate({ summarization: { enabled } })} />
                </SettingRow>
                <SettingRow title={translateUi("上下文用量显示", "Context usage display")} description={translateUi("在输入框下方显示会话统计，悬停或点击查看上下文用量详情。", "Show conversation statistics below the composer. Hover or click for context usage details.")}>
                    <Switch aria-label={translateUi("上下文用量显示", "Context usage display")} checked={contextUsageEnabled} disabled={saveContextUsage.isPending} onCheckedChange={(enabled) => saveContextUsage.mutate(enabled)} />
                </SettingRow>
            </SettingsSection>
            <AdvancedSettings title={translateUi("高级诊断", "Diagnostics")} description={translateUi("响应性能指标 · 随当前账号和工作区同步", "Response performance · Synced for this account and workspace")}>
                <SettingsSection title={translateUi("响应性能指标", "Response performance metrics")} description="">
                    <SettingRow title={translateUi("显示流式指标", "Show streaming metrics")} description={translateUi("在回答中显示生成速度与 Token 用量。", "Show generation speed and token usage in responses.")}>
                        <Switch aria-label={translateUi("显示流式指标", "Show streaming metrics")} checked={performance.showStreamStats} disabled={!performance.ready} onCheckedChange={(value) => void performance.save('stream_stats', value)} />
                    </SettingRow>
                    <SettingRow title={translateUi("显示缓存命中", "Show cache hits")} description={translateUi("显示缓存读取比例。", "Show the cache read ratio.")}>
                        <Switch aria-label={translateUi("显示缓存命中", "Show cache hits")} checked={performance.showCacheHit} disabled={!performance.ready} onCheckedChange={(value) => void performance.save('cache_hit', value)} />
                    </SettingRow>
                </SettingsSection>
            </AdvancedSettings>
        </>
    );

    return (
        <PageFrame>
            <PageIntro
                description={translateUi("设置新对话的默认行为、表情反馈与已归档会话。", "Manage new chat defaults, sticker feedback and archived conversations.")}
                title="对话与学习"
            />
            <SettingsTabs
                items={[
                    { id: "behavior", label: translateUi("对话行为", "Chat behavior"), content: behaviorContent },
                    { id: "stickers", label: translateUi("表情管理", "Manage stickers"), content: <StickerSettingsPanel /> },
                    { id: "archived", label: translateUi("已归档会话", "Archived conversations"), content: <ArchivedSessionsPage embedded /> },
                ]}
            />
        </PageFrame>
    );
}
