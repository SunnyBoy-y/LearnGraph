import { listSettings } from '@/api'
import { patchUiPreferences } from '@/api/settings'
import { currentWorkspaceQueryKey } from '@/lib/query-keys'
import {
  applyLocale,
  detectSystemLocale,
  getLocalePreference,
  setLocalePreference,
  useI18n,
  type LocalePreference,
} from '@/lib/i18n'
import { toast } from '@/lib/notifications'
import type { WorkspaceSetting } from '@/types/settings'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Check, Globe, Languages, Monitor } from 'lucide-react'
import { useEffect, useId, useState } from 'react'
import { SettingsSection } from './settings-primitives'
import './appearance-settings.css'

export function LanguageSettings() {
  const { preference, setPreference, tx } = useI18n()
  const queryClient = useQueryClient()
  const queryKey = currentWorkspaceQueryKey('settings')
  const settings = useQuery({ queryKey, queryFn: listSettings, staleTime: 30000 })
  const current = settings.data?.find(item => item.key === 'ui.preferences')?.value
  const [previousPref, setPreviousPref] = useState<LocalePreference>(getLocalePreference)
  const fieldId = useId()

  useEffect(() => {
    if (!settings.isSuccess) return
    const applied = applyLocale(current)
    setPreviousPref(applied.preference)
  }, [current, settings.isSuccess])

  const save = useMutation({
    mutationFn: (locale: LocalePreference) => patchUiPreferences({ locale }),
    onSuccess: (saved) => {
      queryClient.setQueryData<WorkspaceSetting[]>(queryKey, items => [
        ...(items ?? []).filter(item => item.key !== 'ui.preferences'),
        saved,
      ])
      void queryClient.invalidateQueries({ queryKey })
    },
    onError: (error) => {
      setLocalePreference(previousPref)
      toast.error(
        tx(
          `语言保存失败，已恢复原设置：${error.message}`,
          `Failed to save language, restored previous setting: ${error.message}`,
        ),
      )
    },
  })

  const systemDetected = detectSystemLocale()
  const systemLabel = systemDetected === 'en-US' ? 'English' : '简体中文'
  const options: Array<{ id: LocalePreference; label: string; icon: typeof Monitor }> = [
    { id: 'system', label: tx(`跟随系统 (${systemLabel})`, `System (${systemLabel})`), icon: Monitor },
    { id: 'zh-CN', label: '简体中文', icon: Languages },
    { id: 'en-US', label: 'English', icon: Globe },
  ]

  function change(next: LocalePreference) {
    if (save.isPending) return
    setPreviousPref(preference)
    setPreference(next)
    save.mutate(next)
  }

  return (
    <SettingsSection title={tx('语言', 'Language')}>
      <fieldset className="appearance-fieldset" disabled={save.isPending}>
        <legend>{tx('界面语言', 'Interface language')}</legend>
        <div className="appearance-modes">
          {options.map(({ id, label, icon: Icon }) => (
            <label key={id} className="appearance-mode">
              <input
                type="radio"
                name={`${fieldId}-locale`}
                value={id}
                checked={preference === id}
                onChange={() => change(id)}
              />
              <span>
                <Icon size={17} />
                {label}
                {preference === id && <Check size={14} aria-hidden="true" />}
              </span>
            </label>
          ))}
        </div>
      </fieldset>
      {save.isPending && (
        <div className="appearance-note" role="status">
          {tx('正在保存语言…', 'Saving language…')}
        </div>
      )}
    </SettingsSection>
  )
}
