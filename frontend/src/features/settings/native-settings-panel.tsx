import { tx as translateUi, useI18n as useUiLocale } from '@/lib/i18n'
import { useEffect, useId, useRef, useState, type CSSProperties } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, ChevronRight, Monitor, Moon, Sun } from "lucide-react";
import { applyNativeSetting, readNativeSettings, type NativeSetting, type SettingValue } from "@/api/native-settings";
import { listSettings } from "@/api/settings";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { SearchableFeatureModelSelect } from "@/components/shared/feature-model-select";
import { Switch } from "@/components/ui/switch";
import { applyAppearance, COLOR_THEMES, DEFAULT_APPEARANCE } from "@/lib/appearance";
import { workspaceQueryKey } from "@/lib/query-keys";
import type { WorkspaceSetting } from "@/types/settings";
import "@/features/settings/appearance-settings.css";

type Control = Extract<NativeSetting, { available: true }>;
const themeIcons = { light: Sun, dark: Moon, system: Monitor };
const colorThemeHex = new Map<string, string>(COLOR_THEMES.map((item) => [item.id, item.color]));
const HEX_COLOR_RE = /^#[\da-f]{6}$/i;

export function ThemeModePicker({ label, value, options, disabled, onChange }: {
  label: string; value: SettingValue; options: Control["options"]; disabled: boolean; onChange: (value: SettingValue) => void;
}) {
  const id = useId();
  return <fieldset className="appearance-fieldset min-w-0" disabled={disabled}>
    <legend>{label}</legend>
    <div className="appearance-modes">{options.map((option) => {
      const Icon = themeIcons[option.value as keyof typeof themeIcons];
      return <label className="appearance-mode" key={String(option.value)}>
        <input type="radio" name={id} checked={value === option.value} onChange={() => onChange(option.value)} />
        <span>{Icon && <Icon size={17} aria-hidden="true" />}{option.label}{value === option.value && <Check size={14} aria-hidden="true" />}</span>
      </label>;
    })}</div>
  </fieldset>;
}

export function ColorThemePicker({ label, value, options, customColor, disabled, onChange }: {
  label: string; value: SettingValue; options: Control["options"]; customColor: string; disabled: boolean; onChange: (value: SettingValue) => void;
}) {
  useUiLocale();
  const id = useId();
  const errorId = useId();
  const normalizedCustom = HEX_COLOR_RE.test(customColor) ? customColor.toLowerCase() : DEFAULT_APPEARANCE.customColor;
  const [customDraft, setCustomDraft] = useState(normalizedCustom);
  const [customError, setCustomError] = useState(false);
  useEffect(() => {
    setCustomDraft(normalizedCustom);
    setCustomError(false);
  }, [normalizedCustom]);

  function saveCustom() {
    const trimmed = customDraft.trim();
    if (!HEX_COLOR_RE.test(trimmed)) {
      setCustomError(true);
      return;
    }
    setCustomError(false);
    onChange(trimmed.toLowerCase());
  }

  return <fieldset className="appearance-fieldset min-w-0" disabled={disabled}>
    <legend>{label}</legend>
    <div className="appearance-palettes">{options.map((option) => {
      const optionId = String(option.value);
      const swatchColor = optionId === "custom" ? normalizedCustom : (colorThemeHex.get(optionId) ?? DEFAULT_APPEARANCE.customColor);
      return <label className="appearance-palette" key={optionId} style={{ "--palette-color": swatchColor } as CSSProperties}>
        <input type="radio" name={id} value={optionId} checked={value === option.value} onChange={() => onChange(option.value)} />
        <span className="appearance-palette__body">
          <span className="appearance-palette__sample" aria-hidden="true" />
          <span className="appearance-palette__name">{option.label}{value === option.value && <Check size={14} aria-hidden="true" />}</span>
        </span>
      </label>;
    })}</div>
    <div className="appearance-custom flex-wrap">
      <input type="color" aria-label={translateUi("拾取自定义主题色", "Pick custom accent color")} value={HEX_COLOR_RE.test(customDraft) ? customDraft : normalizedCustom}
        onChange={(event) => { setCustomDraft(event.target.value); setCustomError(false); }} />
      <Input aria-label={translateUi("自定义主题色 HEX", "Custom accent color HEX")} aria-invalid={customError} aria-describedby={customError ? errorId : undefined}
        value={customDraft} maxLength={7}
        onChange={(event) => { setCustomDraft(event.target.value); setCustomError(false); }}
        onKeyDown={(event) => { if (event.key === "Enter") { event.preventDefault(); saveCustom(); } }} />
      <Button type="button" variant="outline" size="sm" onClick={saveCustom}>{translateUi("应用颜色", "Apply color")}</Button>
    </div>
    {customError && <p id={errorId} role="alert" className="mt-1.5 text-xs text-destructive">{translateUi("请输入六位十六进制颜色，例如 #2563eb。", "Enter a 6-digit hex color, such as #2563eb.")}</p>}
  </fieldset>;
}

function ControlRow({ control, suggestion, disabled, onApply }: {
  control: Control; suggestion: unknown; disabled: boolean; onApply: (value: SettingValue, revision: string) => void;
}) {
  useUiLocale();
  const id = useId();
  const [draft, setDraft] = useState<{ value: string; revision: string }>();
  const saved = String(control.value ?? "");
  const value = draft?.value ?? saved;
  const conflicted = draft !== undefined && draft.revision !== control.revision;
  const unavailableModel = control.component === "model_picker" && !control.options.some((option) => option.value === value);
  const apply = (value: SettingValue) => onApply(value, control.revision);
  const edit = (value: string) => setDraft({ value, revision: control.revision });
  const manual = control.apply_mode === "manual";
  const hexSuggestion = control.component === "color_theme_picker" && typeof suggestion === "string" && HEX_COLOR_RE.test(suggestion)
    ? suggestion.toLowerCase() : undefined;
  const suggested = control.options.find((option) => option.value === suggestion)?.label ??
    (hexSuggestion ? `自定义（${hexSuggestion}）` : undefined) ??
    (control.component === "switch" && typeof suggestion === "boolean" ? suggestion ? "开启" : translateUi("关闭", "Close") : undefined);
  return <div className="min-w-0 space-y-2 border-t border-border py-3">
    {control.component === "theme_picker" ? <ThemeModePicker label={control.label} value={control.value} options={control.options} disabled={disabled} onChange={apply} />
      : control.component === "color_theme_picker" ? <ColorThemePicker label={control.label} value={control.value} options={control.options}
          customColor={control.custom_color ?? DEFAULT_APPEARANCE.customColor} disabled={disabled} onChange={apply} />
      : control.component === "radio" ? <fieldset disabled={disabled} className="space-y-2">
        <legend className="font-medium">{control.label}</legend>
        <RadioGroup
          className="flex flex-wrap gap-x-4 gap-y-2"
          disabled={disabled}
          value={String(control.value ?? "")}
          onValueChange={(next) => {
            const option = control.options.find((item) => String(item.value) === next);
            if (option) apply(option.value);
          }}
        >
          {control.options.map((option) => (
            <label className="flex cursor-pointer items-center gap-2" key={String(option.value)}>
              <RadioGroupItem value={String(option.value)} />
              <span>{option.label}</span>
            </label>
          ))}
        </RadioGroup>
      </fieldset> : control.component === "model_picker" ? <div className="min-w-0">
        <p className="font-medium">{control.label}</p>
        <SearchableFeatureModelSelect ariaLabel={control.label} disabled={disabled} onValueChange={(next) => edit(next === "automatic" ? "" : next)}
          options={control.options.filter((item): item is { value: string; label: string } => typeof item.value === "string").map((item) => ({ ...item, value: item.value || "automatic" }))}
          placeholder="当前模型不可用" value={value || "automatic"} />
      </div> : <div className="flex flex-wrap items-center justify-between gap-2">
        <label htmlFor={id} className="font-medium">{control.label}</label>
        {control.component === "switch" ? <Switch id={id} checked={control.value === true} disabled={disabled} onCheckedChange={apply} />
          : control.component === "number_input" ? <Input id={id} className="w-36" inputMode="decimal" maxLength={40} value={value} disabled={disabled} onChange={(event) => edit(event.target.value)} />
          : <select id={id} className="h-8 min-w-0 max-w-full rounded-lg border border-input bg-background px-2.5 text-sm text-foreground" value={manual ? value : saved} disabled={disabled}
              onChange={(event) => {
                const option = control.options.find((item) => String(item.value) === event.target.value);
                if (!option) return;
                if (manual) edit(String(option.value));
                else apply(option.value);
              }}>
              {unavailableModel && <option value={value} disabled>当前模型不可用</option>}
              {control.options.map((option) => <option key={String(option.value)} value={String(option.value)}>{option.label}</option>)}
            </select>}
      </div>}
    {suggested && <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
      {hexSuggestion && <span className="inline-block size-3 shrink-0 rounded-full border border-border" style={{ backgroundColor: hexSuggestion }} aria-hidden="true" />}
      <span>AI 建议：{suggested}（未自动应用）</span>
    </p>}
    {control.component === "number_input" && <p className="text-xs text-muted-foreground">{control.budget_disabled ? "策略已停用；应用后将启用。" : `当前上限：${control.value ?? "未设置"}。`} 全工作区，按 UTC 自然日重置。</p>}
    {manual && <div className="flex flex-wrap items-center justify-end gap-2">
      {conflicted && <><span className="text-xs text-muted-foreground">设置已更新，请重新编辑。</span><Button type="button" size="xs" variant="outline" onClick={() => setDraft(undefined)}>使用最新值</Button></>}
      <Button type="button" size="xs" disabled={disabled || conflicted || unavailableModel || (value === saved && !control.budget_disabled) || (control.component === "number_input" && !/^\d+(?:\.\d+)?$/.test(value))}
        onClick={() => onApply(value, draft?.revision ?? control.revision)}>{translateUi("应用", "Apply")}</Button>
    </div>}
  </div>;
}

export function NativeSettingsPanel({ workspaceId, keys, suggestions }: { workspaceId: string; keys: string[]; suggestions: Record<string, unknown> }) {
  useUiLocale();
  const client = useQueryClient();
  const key = workspaceQueryKey(workspaceId, "native-settings");
  const settingsKey = workspaceQueryKey(workspaceId, "settings");
  const controls = useQuery({ queryKey: key, queryFn: ({ signal }) => readNativeSettings(signal), refetchOnMount: "always", refetchOnWindowFocus: "always" });
  const settings = useQuery({ queryKey: settingsKey, queryFn: listSettings, enabled: false });
  const lastSettings = useRef(settings.data);
  const [category, setCategory] = useState<string>();
  const [formVersion, setFormVersion] = useState(0);
  useEffect(() => {
    if (lastSettings.current === settings.data) return;
    lastSettings.current = settings.data;
    void client.invalidateQueries({ queryKey: workspaceQueryKey(workspaceId, "native-settings") });
  }, [settings.data, client, workspaceId]);
  useEffect(() => client.getQueryCache().subscribe((event) => {
    if (event.type !== "updated" || event.action.type !== "success") return;
    const [scope, id, family] = event.query.queryKey;
    if (scope === "workspace" && id === workspaceId && (family === "usage" || family === "providers")) {
      void client.invalidateQueries({ queryKey: workspaceQueryKey(workspaceId, "native-settings") });
    }
  }), [client, workspaceId]);
  const save = useMutation({
    mutationFn: ({ id, value, revision }: { id: string; value: SettingValue; revision: string }) => applyNativeSetting(id, value, revision),
    onSuccess: async (saved, variables) => {
      if (saved) {
        if (saved.key === "ui.preferences") applyAppearance(saved.value);
        client.setQueryData<WorkspaceSetting[]>(settingsKey, (current) => current ? [...current.filter((item) => item.key !== saved.key), saved] : undefined);
      }
      await Promise.all([
        client.invalidateQueries({ queryKey: key }),
        ...(saved ? [client.invalidateQueries({ queryKey: settingsKey })] : []),
        ...(variables.id === "chat.suggested_prompts" ? [client.invalidateQueries({ queryKey: ["suggested-prompts"] })] : []),
        ...(variables.id === "usage.daily_budget" ? [client.invalidateQueries({ queryKey: workspaceQueryKey(workspaceId, "usage") })] : []),
      ]);
      setFormVersion((value) => value + 1);
    },
    onError: () => client.invalidateQueries({ queryKey: key }),
  });
  if (controls.isPending) return <p className="p-3 text-sm" role="status">正在读取设置…</p>;
  if (controls.isError) return <div className="p-3 text-sm" role="alert">设置读取失败。 <Button type="button" variant="outline" size="xs" onClick={() => void controls.refetch()}>{translateUi("重试", "Retry")}</Button></div>;
  const available = controls.data.filter((item): item is Control => item.available);
  const categories = [...new Set(available.map((item) => item.category))];
  const visible = keys.length ? keys : available.filter((item) => item.category === category).map((item) => item.key);
  return <div className="px-3 pb-2 text-sm">
    {!keys.length && (category ? <Button type="button" variant="ghost" size="xs" onClick={() => { setCategory(undefined); save.reset(); }}>返回全部设置</Button>
      : <div>{categories.map((item) => <button type="button" key={item} className="flex w-full items-center justify-between border-t px-1 py-3 text-left hover:bg-muted" onClick={() => setCategory(item)}>{item}<ChevronRight className="size-4" aria-hidden="true" /></button>)}</div>)}
    {visible.map((id) => {
      const control = available.find((item) => item.key === id);
      return control ? <ControlRow key={`${id}:${save.variables?.id === id ? formVersion : 0}`} control={control} suggestion={suggestions[id]}
        disabled={!control.editable || save.isPending} onApply={(value, revision) => save.mutate({ id, value, revision })} />
        : <p key={id} className="border-t py-3 text-muted-foreground">此设置已不可用。</p>;
    })}
    {visible.length > 0 && !available.some((item) => item.editable) && <p className="py-2 text-xs text-muted-foreground">仅工作区管理员可修改。</p>}
    {save.isPending && <p role="status" className="py-1 text-xs text-muted-foreground">{translateUi("正在保存…", "Saving…")}</p>}
    {save.isError && <p role="alert" className="py-1 text-xs text-destructive">{save.error.message}</p>}
  </div>;
}
