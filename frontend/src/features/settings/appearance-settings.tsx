import { tx as translateUi } from '@/lib/i18n'
import { listSettings } from '@/api'
import { patchUiPreferences } from '@/api/settings'
import { ErrorState, LoadingState } from '@/components/shared/page-elements'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Switch } from '@/components/ui/switch'
import { currentWorkspaceQueryKey } from '@/lib/query-keys'
import { applyAppearance, COLOR_THEMES, normalizeAppearance, readLocalAppearance, type AppearancePreferences } from '@/lib/appearance'
import { useI18n } from '@/lib/i18n'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Check, Monitor, Moon, Snowflake, Sun } from 'lucide-react'
import { useEffect, useId, useState, type CSSProperties } from 'react'
import { toast } from '@/lib/notifications'
import type { WorkspaceSetting } from '@/types/settings'
import { SettingsSection } from './settings-primitives'
import './appearance-settings.css'

const MODES = [
  { id: 'light', get label() { return translateUi("明亮", "Light") }, labelEn: 'Light', icon: Sun },
  { id: 'dark', get label() { return translateUi("深色", "Dark") }, labelEn: 'Dark', icon: Moon },
  { id: 'system', get label() { return translateUi("跟随系统", "System") }, labelEn: 'System', icon: Monitor },
] as const

export function AppearanceSettings() {
  const { isEn, tx } = useI18n()
  const queryClient = useQueryClient()
  const queryKey = currentWorkspaceQueryKey('settings')
  const settings = useQuery({ queryKey, queryFn: listSettings, staleTime: 30000 })
  const current = settings.data?.find(item => item.key === 'ui.preferences')?.value
  const [preferences, setPreferences] = useState(readLocalAppearance)
  const [customDraft, setCustomDraft] = useState(preferences.customColor)
  const [customError, setCustomError] = useState(false)
  const errorId = useId()
  useEffect(() => {
    if (!settings.isSuccess) return
    const next = applyAppearance(current)
    setPreferences(next)
    setCustomDraft(next.customColor)
  }, [current, settings.isSuccess])

  const save = useMutation({
    mutationFn: (value: Partial<AppearancePreferences>) => patchUiPreferences(value),
    onSuccess: (saved) => {
      queryClient.setQueryData<WorkspaceSetting[]>(queryKey, items => [
        ...(items ?? []).filter(item => item.key !== 'ui.preferences'), saved,
      ])
      void queryClient.invalidateQueries({ queryKey })
    },
    onError: (error) => {
      const previous = applyAppearance(current)
      setPreferences(previous)
      setCustomDraft(previous.customColor)
      toast.error(error, { errorSummary: tx("外观保存失败，已恢复原设置", "Failed to save appearance, restored previous setting") })
    },
  })

  function change(patch: Partial<AppearancePreferences>) {
    const next = normalizeAppearance({ ...preferences, ...patch })
    if (save.isPending) return
    applyAppearance(next)
    setPreferences(next)
    setCustomError(false)
    save.mutate(patch.customColor ? { ...patch, customColor: next.customColor } : patch)
  }
  function saveCustom() {
    if (!/^#[\da-f]{6}$/i.test(customDraft.trim())) { setCustomError(true); return }
    change({ colorTheme: 'custom', customColor: customDraft.trim() })
  }

  if (settings.isPending) return <LoadingState/>
  if (settings.error) return <ErrorState message={settings.error.message}/>
  return <SettingsSection title={tx('外观', 'Appearance')}>
    <fieldset className="appearance-fieldset" disabled={save.isPending}>
      <legend>{tx('显示模式', 'Display mode')}</legend>
      <div className="appearance-modes">
        {MODES.map(({ id, label, labelEn, icon: Icon }) => <label key={id} className="appearance-mode">
          <input type="radio" name={`${errorId}-mode`} value={id} checked={preferences.theme === id} onChange={() => change({ theme: id })}/>
          <span><Icon size={17}/>{isEn ? labelEn : label}{preferences.theme === id && <Check size={14} aria-hidden="true"/>}</span>
        </label>)}
      </div>
    </fieldset>
    <fieldset className="appearance-fieldset" disabled={save.isPending}>
      <legend>{tx('主题配色', 'Accent color')}</legend>
      <div className="appearance-palettes">
        {COLOR_THEMES.map(item => <label key={item.id} className="appearance-palette" style={{ '--palette-color': item.color } as CSSProperties}>
          <input type="radio" name={`${errorId}-palette`} value={item.id} checked={preferences.colorTheme === item.id} onChange={() => change({ colorTheme: item.id })}/>
          <span className="appearance-palette__body"><span className="appearance-palette__sample" aria-hidden="true"><i/><i/><i/></span>
            <span className="appearance-palette__name">{isEn ? item.labelEn : item.label}{preferences.colorTheme === item.id && <Check size={14} aria-hidden="true"/>}</span>
          </span>
        </label>)}
        <label className="appearance-palette" style={{ '--palette-color': preferences.customColor } as CSSProperties}>
          <input type="radio" name={`${errorId}-palette`} value="custom" checked={preferences.colorTheme === 'custom'} onChange={() => change({ colorTheme: 'custom' })}/>
          <span className="appearance-palette__body"><span className="appearance-palette__sample" aria-hidden="true"><i/><i/><i/></span><span className="appearance-palette__name">{tx('自定义', 'Custom')}{preferences.colorTheme === 'custom' && <Check size={14} aria-hidden="true"/>}</span></span>
        </label>
      </div>
      <div className="appearance-custom">
        <input type="color" aria-label={tx('拾取自定义主题色', 'Pick custom accent color')} value={/^#[\da-f]{6}$/i.test(customDraft) ? customDraft : preferences.customColor} onChange={event => { setCustomDraft(event.target.value); setCustomError(false) }}/>
        <Input aria-label={tx('自定义主题色 HEX', 'Custom accent color HEX')} aria-invalid={customError} aria-describedby={customError ? errorId : undefined} value={customDraft} maxLength={7} onChange={event => { setCustomDraft(event.target.value); setCustomError(false) }} onKeyDown={event => { if (event.key === 'Enter') saveCustom() }}/>
        <Button variant="outline" onClick={saveCustom}>{tx('应用颜色', 'Apply color')}</Button>
      </div>
      {customError && <p id={errorId} role="alert" className="text-xs text-destructive">{tx('请输入六位十六进制颜色，例如 #2563eb。', 'Enter a 6-digit hex color, such as #2563eb.')}</p>}
    </fieldset>
    <div className="flex items-center justify-between gap-4 py-2">
      <label htmlFor={`${errorId}-winter`} className="flex cursor-pointer items-center gap-2 text-sm font-medium">
        <Snowflake size={17} aria-hidden="true" />{tx('圣诞冬日装扮', 'Christmas winter theme')}
      </label>
      <Switch id={`${errorId}-winter`} checked={preferences.winterTheme} disabled={save.isPending}
        onCheckedChange={winterTheme => change({ winterTheme })} />
    </div>
    {save.isPending && <div className="appearance-note" role="status">{tx('正在保存外观…', 'Saving appearance…')}</div>}
  </SettingsSection>
}
