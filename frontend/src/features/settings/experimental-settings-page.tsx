import { tx as translateUi, useI18n as useUiLocale } from '@/lib/i18n'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { updateSetting } from '@/api/settings'
import { FlaskConical } from 'lucide-react'
import { ErrorState, LoadingState, PageFrame, PageIntro } from '@/components/shared/page-elements'
import { Switch } from '@/components/ui/switch'
import { useAuth } from '@/features/auth/auth-context-value'
import { toast } from '@/lib/notifications'
import { workspaceQueryKey } from '@/lib/query-keys'
import { LIVING_AGENT_EXPERIMENT_KEY } from '@/lib/workspace-settings'
import type { WorkspaceSetting } from '@/types/settings'
import { SettingRow, SettingsSection } from './settings-primitives'
import { useExperimentalFeatures } from './use-experimental-features'

export function ExperimentalSettingsPage() {
  useUiLocale();
  const { workspaceId } = useAuth()
  const queryClient = useQueryClient()
  const { settings, livingAgentEnabled } = useExperimentalFeatures()
  const save = useMutation({
    mutationFn: ({ enabled, workspace }: { enabled: boolean; workspace: string }) =>
      updateSetting(LIVING_AGENT_EXPERIMENT_KEY, enabled, { headers: { 'X-Workspace-ID': workspace } }),
    onError: (error: Error) => toast.error(error.message),
    onSuccess: async (setting, { workspace }) => {
      const key = workspaceQueryKey(workspace, 'settings')
      await queryClient.cancelQueries({ queryKey: key, exact: true })
      queryClient.setQueryData<WorkspaceSetting[]>(key, (previous) => [
        ...(previous ?? []).filter((item) => item.key !== setting.key),
        setting,
      ])
      void queryClient.invalidateQueries({ queryKey: workspaceQueryKey(workspace, 'channel-hub', 'conversations') })
    },
  })

  return <PageFrame>
    <PageIntro title={translateUi("实验性功能", "Experimental")} />
    <p className="mb-4 flex items-center gap-2 rounded-lg bg-muted px-3 py-2.5 text-sm text-muted-foreground">
      <FlaskConical aria-hidden className="size-4 shrink-0" />
      实验性功能，还不完善。
    </p>
    {settings.isPending ? <LoadingState /> : settings.error ? <ErrorState message={settings.error.message} /> : (
      <SettingsSection divided>
        <SettingRow title="TA 的一生（小猫）" htmlFor="experiment-living-agent"
          description="此开关对当前工作区生效。关闭后隐藏入口并停止后台活动；开启后，是否主动运行仍由小猫页面内的开关决定。">
          <Switch id="experiment-living-agent" checked={livingAgentEnabled} disabled={save.isPending}
            onCheckedChange={(enabled) => save.mutate({ enabled, workspace: workspaceId })} />
        </SettingRow>
      </SettingsSection>
    )}
  </PageFrame>
}
