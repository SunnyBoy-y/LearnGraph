import { tx as translateUi, useI18n as useUiLocale } from '@/lib/i18n'
import { useSettingsDirty } from '@/lib/settings-dirty';
import { listSettings, updateSetting } from "@/api";
import { ErrorState, LoadingState } from '@/components/shared/page-elements';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue, } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Input } from "@/components/ui/input";
import { currentWorkspaceQueryKey } from "@/lib/query-keys";
import type { AsrHotword } from "@/lib/workspace-settings";
import { CHAT_ASR_HOTWORDS_SETTING_KEY, CHAT_ASR_LANGUAGE_SETTING_KEY, CHAT_ASR_VAD_ADAPTIVE_SETTING_KEY, CHAT_ASR_VAD_MODE_SETTING_KEY, CHAT_DICTATION_CLEANUP_SETTING_KEY, isAsrVadAdaptive, isChatDictationCleanupEnabled, readAsrHotwords, readAsrLanguage, readAsrVadMode } from "@/lib/workspace-settings";
import type { WorkspaceSetting } from "@/types/settings";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Mic } from "lucide-react";
import { useAuth } from "@/features/auth/auth-context-value";
import { useState } from "react";
import { toast } from '@/lib/notifications';
import { AdvancedSettings, SettingRow, SettingsSection } from './settings-primitives';
function useVoiceInputSettings() {
    const queryClient = useQueryClient();
    const settingsQueryKey = currentWorkspaceQueryKey("settings");
    const requestOptions = { headers: { "X-Workspace-ID": String(settingsQueryKey[1]) } };
    const settings = useQuery({
        queryKey: settingsQueryKey,
        queryFn: listSettings,
        staleTime: 30000,
    });
    const saveDictationCleanup = useMutation({
        onMutate: () => settingsQueryKey,
        mutationFn: (enabled: boolean) => updateSetting(CHAT_DICTATION_CLEANUP_SETTING_KEY, { enabled }, requestOptions),
        onError: (error) => toast.error(error.message),
        onSuccess: (setting, _variables, originKey) => {
            queryClient.setQueryData<WorkspaceSetting[]>(originKey!, (current) => [
                ...(current ?? []).filter((item) => item.key !== setting.key),
                setting,
            ]);
            toast.success(translateUi("语音转写整理设置已更新", "Dictation cleanup settings updated"));
        },
    });
    const saveAsrLanguage = useMutation({
        onMutate: () => settingsQueryKey,
        mutationFn: (language: string) => updateSetting(CHAT_ASR_LANGUAGE_SETTING_KEY, language, requestOptions),
        onError: (error) => toast.error(error.message),
        onSuccess: (setting, _variables, originKey) => {
            queryClient.setQueryData<WorkspaceSetting[]>(originKey!, (current) => [
                ...(current ?? []).filter((item) => item.key !== setting.key),
                setting,
            ]);
            toast.success(translateUi("语音识别语言已更新", "Speech recognition language updated"));
        },
    });
    const saveAsrVadMode = useMutation({
        onMutate: () => settingsQueryKey,
        mutationFn: (mode: string) => updateSetting(CHAT_ASR_VAD_MODE_SETTING_KEY, mode, requestOptions),
        onError: (error) => toast.error(error.message),
        onSuccess: (setting, _variables, originKey) => {
            queryClient.setQueryData<WorkspaceSetting[]>(originKey!, (current) => [
                ...(current ?? []).filter((item) => item.key !== setting.key),
                setting,
            ]);
            toast.success(translateUi("VAD 分工模式已更新", "VAD mode updated"));
        },
    });
    const saveAsrVadAdaptive = useMutation({
        onMutate: () => settingsQueryKey,
        mutationFn: (enabled: boolean) => updateSetting(CHAT_ASR_VAD_ADAPTIVE_SETTING_KEY, enabled, requestOptions),
        onError: (error) => toast.error(error.message),
        onSuccess: (setting, _variables, originKey) => {
            queryClient.setQueryData<WorkspaceSetting[]>(originKey!, (current) => [
                ...(current ?? []).filter((item) => item.key !== setting.key),
                setting,
            ]);
            toast.success(translateUi("自适应底噪基线设置已更新", "Adaptive noise baseline settings updated"));
        },
    });
    const saveAsrHotwords = useMutation({
        onMutate: () => settingsQueryKey,
        mutationFn: (hotwords: AsrHotword[]) => updateSetting(CHAT_ASR_HOTWORDS_SETTING_KEY, hotwords, requestOptions),
        onError: (error) => toast.error(error.message),
        onSuccess: (setting, _variables, originKey) => {
            queryClient.setQueryData<WorkspaceSetting[]>(originKey!, (current) => [
                ...(current ?? []).filter((item) => item.key !== setting.key),
                setting,
            ]);
            toast.success(translateUi("ASR 热词表已更新", "ASR vocabulary updated"));
        },
    });
    const dictationCleanupEnabled = isChatDictationCleanupEnabled(settings.data);
    const asrLanguage = readAsrLanguage(settings.data);
    const asrVadMode = readAsrVadMode(settings.data);
    const asrVadAdaptive = isAsrVadAdaptive(settings.data);
    const asrHotwords = readAsrHotwords(settings.data);
    const [hotwordDraft, setHotwordDraft] = useState("");
    useSettingsDirty("asr-hotwords", Boolean(hotwordDraft.trim()));
    return { settings, dictationCleanupEnabled, saveDictationCleanup, asrLanguage, saveAsrLanguage, asrVadMode, saveAsrVadMode, asrVadAdaptive, saveAsrVadAdaptive, asrHotwords, saveAsrHotwords, setHotwordDraft, hotwordDraft };
}
export function VoiceInputSettings() {
    const { workspaceId } = useAuth();
    return <VoiceInputSettingsForm key={workspaceId}/>;
}
function VoiceInputSettingsForm() {
  useUiLocale();
    const { settings, dictationCleanupEnabled, saveDictationCleanup, asrLanguage, saveAsrLanguage, asrVadMode, saveAsrVadMode, asrVadAdaptive, saveAsrVadAdaptive, asrHotwords, saveAsrHotwords, setHotwordDraft, hotwordDraft } = useVoiceInputSettings();
    if (settings.isPending)
        return <LoadingState />;
    const readError = settings.error;
    if (readError)
        return <ErrorState message={readError.message}/>;
    return (<SettingsSection title={translateUi("语音输入与端点检测", "Voice input & endpoint detection")} description=""><SettingRow title={translateUi("语音转写智能整理", "Dictation cleanup")} description={translateUi("转录时用模型去除语气词并修正错字；每段语音会产生少量模型调用", "Use a model to remove filler words and correct transcription errors. Each segment uses a small model call")}><Switch aria-label={translateUi("语音转写智能整理", "Dictation cleanup")} checked={dictationCleanupEnabled} disabled={saveDictationCleanup.isPending} onCheckedChange={(enabled) => saveDictationCleanup.mutate(enabled)}/></SettingRow><div className="rounded-xl border p-4">
            <div className="flex items-center gap-3">
              <Mic className="size-5 shrink-0 text-primary"/>
              <div className="min-w-0">
                <p className="text-sm font-medium">{translateUi("语音输入（ASR）", "Voice input (ASR)")}</p>
                <p className="mt-1 text-xs text-muted-foreground">
                  {translateUi("麦克风听写的语言选择、热词表与本机/云端 VAD 分工", "Dictation language, vocabulary and local/cloud VAD settings")}
                </p>
              </div>
            </div>
            <div className="mt-3 grid gap-3 pl-8">
              <SettingRow title={translateUi("识别语言", "Recognition language")} description={translateUi("显式选择语言提升单语识别率；自动模式支持中英混说", "Choose a language for better monolingual recognition. Auto supports mixed Chinese and English")}><Select disabled={saveAsrLanguage.isPending} value={asrLanguage} onValueChange={(value) => saveAsrLanguage.mutate(value)}>
                  <SelectTrigger className="w-36" aria-label="ASR 识别语言">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="auto">{translateUi("自动（混说）", "Auto (mixed languages)")}</SelectItem>
                    <SelectItem value="zh-CN">{translateUi("中文", "Chinese")}</SelectItem>
                    <SelectItem value="en-US">{translateUi("英文", "English")}</SelectItem>
                  </SelectContent>
                </Select></SettingRow>
              <SettingRow title={translateUi("本机/云端 VAD 分工", "Local/cloud VAD")} description={translateUi("本机优先让实时模型也走分段上传省计费；云端仅调试用", "Local-first uses segment uploads to reduce realtime costs. Cloud mode is for debugging")}><Select disabled={saveAsrVadMode.isPending} value={asrVadMode} onValueChange={(value) => saveAsrVadMode.mutate(value)}>
                  <SelectTrigger className="w-36" aria-label={translateUi("VAD 分工模式", "VAD mode")}>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="auto">{translateUi("自动", "Auto")}</SelectItem>
                    <SelectItem value="local_only">{translateUi("本机优先", "Local first")}</SelectItem>
                    <SelectItem value="cloud_only">{translateUi("云端", "Cloud")}</SelectItem>
                  </SelectContent>
                </Select></SettingRow>
              <AdvancedSettings title="高级语音处理"><SettingRow title="自适应底噪基线" description={translateUi("学习环境底噪动态调整切段阈值，减少噪声被切成段", "Adapt segmentation thresholds to ambient noise to reduce false segments")}><Switch aria-label="自适应底噪基线" checked={asrVadAdaptive} disabled={saveAsrVadAdaptive.isPending} onCheckedChange={(enabled) => saveAsrVadAdaptive.mutate(enabled)}/></SettingRow></AdvancedSettings>
              <div className="grid gap-1">
                <p className="text-sm">{translateUi("热词表", "Vocabulary")}</p>
                <p className="text-xs text-muted-foreground">
                  {translateUi("术语/人名/代码标识符；paraformer-realtime-v2 原生支持，其他模型可能忽略", "Terms, names and code identifiers. Supported natively by paraformer-realtime-v2; other models may ignore them")}
                </p>
                <div className="flex flex-wrap items-center gap-1.5">
                  {asrHotwords.map((hotword, index) => (<span className="inline-flex items-center gap-1 rounded-full border bg-muted px-2 py-0.5 text-xs" key={`${hotword.text}-${index}`}>
                      {hotword.text}
                      <button disabled={saveAsrHotwords.isPending} aria-label={`删除热词 ${hotword.text}`} className="text-muted-foreground hover:text-destructive" onClick={() => saveAsrHotwords.mutate(asrHotwords.filter((item) => item.text !== hotword.text))} type="button">
                        ×
                      </button>
                    </span>))}
                  <Input disabled={saveAsrHotwords.isPending} aria-label={translateUi("新增 ASR 热词", "Add ASR vocabulary")} className="h-7 w-44 px-2 text-xs" onChange={(event) => setHotwordDraft(event.target.value)} onKeyDown={(event) => {
            if (event.nativeEvent.isComposing || saveAsrHotwords.isPending) return;
            if (event.key !== "Enter")
                return;
            const text = hotwordDraft.trim();
            if (!text)
                return;
            if (asrHotwords.some((item) => item.text === text)) {
                setHotwordDraft("");
                return;
            }
            saveAsrHotwords.mutate([...asrHotwords, { text }], { onSuccess: () => setHotwordDraft("") });
        }} placeholder={translateUi("输入热词后回车", "Enter a term and press Enter")} value={hotwordDraft}/>
                </div>
              </div>
            </div>
          </div></SettingsSection>);
}
