import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { RotateCcw } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { toast } from '@/lib/notifications';
import { AppearanceSettings } from './appearance-settings';
import { LanguageSettings } from './language-settings';
import { LocationSettings } from '@/features/chat/location-controls';
import { useSettingsDirty } from '@/lib/settings-dirty';
import { useI18n } from '@/lib/i18n';
import { isNativeDesktopHost } from '@/lib/native-desktop';
import { ProfileEditor } from './profile-editor';
import { listSettings, updateSetting } from "@/api";
import { ErrorState, LoadingState, PageFrame, PageIntro, SectionHeading, Surface, } from "@/components/shared/page-elements";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue, } from "@/components/ui/select";
import { useAuth } from "@/features/auth/auth-context-value";
import { workspaceQueryKey } from "@/lib/query-keys";
import { BASE_STYLE_OPTIONS, CHARACTERISTIC_FIELDS, CHAT_RESPONSE_STYLE_SETTING_KEY, DEFAULT_RESPONSE_STYLE, getResponseStyleFromSettings, LEVEL_OPTIONS, type BaseStyle, type ResponseStyleConfig, type StyleLevel, } from "@/lib/response-style";
import type { WorkspaceSetting } from "@/types/settings";
function stylesEqual(a: ResponseStyleConfig, b: ResponseStyleConfig): boolean {
    return (a.base_style === b.base_style &&
        a.warmth === b.warmth &&
        a.enthusiasm === b.enthusiasm &&
        a.headings_and_lists === b.headings_and_lists &&
        a.emoji === b.emoji &&
        a.verbosity === b.verbosity);
}
export function PersonalizationPage() {
    const { isEn, tx } = useI18n();
    const { workspaceId } = useAuth();
    const queryClient = useQueryClient();
    const settings = useQuery({
        queryKey: workspaceQueryKey(workspaceId, "settings"),
        queryFn: listSettings,
    });
    const saved = useMemo(() => getResponseStyleFromSettings(settings.data), [settings.data]);
    const [draft, setDraft] = useState<ResponseStyleConfig>(saved);
    const previousSaved = useRef(saved);
    const previousWorkspace = useRef(workspaceId);
    useEffect(() => {
        const previous = previousSaved.current;
        const switched = previousWorkspace.current !== workspaceId;
        previousSaved.current = saved;
        previousWorkspace.current = workspaceId;
        setDraft(current => switched || stylesEqual(current, previous) ? saved : current);
    }, [saved, workspaceId]);
    const dirty = !stylesEqual(draft, saved);
    useSettingsDirty("response-style", dirty);
    const save = useMutation({
        mutationFn: (value: ResponseStyleConfig) => updateSetting(CHAT_RESPONSE_STYLE_SETTING_KEY, value),
        onError: (error: Error) => toast.error(error),
        onSuccess: (setting) => {
            queryClient.setQueryData<WorkspaceSetting[]>(workspaceQueryKey(workspaceId, "settings"), (current) => [
                ...(current ?? []).filter((item) => item.key !== setting.key),
                setting,
            ]);
            toast.success(tx("个性化设置已保存", "Personalization settings saved"));
        },
    });
    function updateField<K extends keyof ResponseStyleConfig>(key: K, value: ResponseStyleConfig[K]) {
        setDraft((current) => ({ ...current, [key]: value }));
    }
    if (settings.isPending) {
        return (<PageFrame>
        <LoadingState />
      </PageFrame>);
    }
    if (settings.isError) {
        return (<PageFrame>
        <ErrorState message={settings.error.message}/>
      </PageFrame>);
    }
    const baseOption = BASE_STYLE_OPTIONS.find((option) => option.value === draft.base_style);
    return (<PageFrame>
      <PageIntro description={tx("调整语言、外观与回答风格。明确的对话指令优先。", "Adjust language, appearance, and response style. Explicit chat instructions take priority.")} eyebrow={tx("Personalization", "Personalization")} title={tx("通用与个性化", "General & Personalization")}/>

      {isNativeDesktopHost() ? <Surface className="p-5">
        <SectionHeading title={tx("个人资料", "Personal profile")} description={tx("设置本机使用的昵称和头像。", "Set the nickname and avatar used on this device.")} />
        <div className="mt-5"><ProfileEditor /></div>
      </Surface> : null}
      <LanguageSettings />
      <AppearanceSettings />
      <LocationSettings />
      <Surface className="p-5">
        <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
          <SectionHeading title={tx("回答风格", "Response style")}/>
          <div className="flex shrink-0 flex-wrap items-center gap-2">
            {dirty ? <span role="status" className="text-xs text-muted-foreground">{tx("有未保存的修改", "Unsaved changes")}</span> : null}
            <Button disabled={stylesEqual(draft, DEFAULT_RESPONSE_STYLE) || save.isPending} onClick={() => setDraft({ ...DEFAULT_RESPONSE_STYLE })} size="sm" type="button" variant="outline">
              <RotateCcw className="size-4"/>
              {tx("恢复默认", "Reset")}
            </Button>
            <Button disabled={!dirty || save.isPending} onClick={() => save.mutate(draft)} size="sm" type="button">
              {save.isPending ? tx("保存中…", "Saving…") : tx("保存", "Save")}
            </Button>
          </div>
        </div>

        <div className="mt-4">
          <div className="space-y-3">
            <Label htmlFor="base-style">{tx("基础风格", "Base style")}</Label>
            <Select onValueChange={(value) => updateField("base_style", value as BaseStyle)} value={draft.base_style}>
              <SelectTrigger className="w-full max-w-md" id="base-style">
                <SelectValue placeholder={tx("选择风格", "Select a style")}/>
              </SelectTrigger>
              <SelectContent>
                {BASE_STYLE_OPTIONS.map((option) => (<SelectItem key={option.value} value={option.value}>
                    {isEn ? option.labelEn : option.label}
                  </SelectItem>))}
              </SelectContent>
            </Select>
            <p className="text-xs leading-5 text-muted-foreground">
              {isEn ? baseOption?.descriptionEn : baseOption?.description}
            </p>
          </div>
        </div>

        <div className="mt-4 divide-y">
          {CHARACTERISTIC_FIELDS.map((field) => (<div className="settings-row border-b last:border-b-0" key={field.key}>
              <div className="min-w-0">
                <p className="text-sm font-medium">{isEn ? field.labelEn : field.label}</p>
                {(isEn ? field.descriptionEn : field.description) ? <p className="mt-1 text-xs leading-5 text-muted-foreground">
                  {isEn ? field.descriptionEn : field.description}
                </p> : null}
              </div>
              <Select onValueChange={(value) => updateField(field.key, Number(value) as StyleLevel)} value={String(draft[field.key])}>
                <SelectTrigger aria-label={isEn ? field.labelEn : field.label} className="w-full sm:w-44">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {LEVEL_OPTIONS.map((option) => (<SelectItem key={option.value} value={String(option.value)}>
                      {isEn ? option.labelEn : option.label}
                    </SelectItem>))}
                </SelectContent>
              </Select>
            </div>))}
        </div>
      </Surface>




    </PageFrame>);
}
