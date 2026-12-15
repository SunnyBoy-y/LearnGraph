import { Checkbox } from '@/components/ui/checkbox'
import { tx } from '@/lib/i18n'

export function UpdateBackupOption({ checked, onChange }: { checked: boolean; onChange: (value: boolean) => void }) {
  return <div className="space-y-1.5">
    <label className="flex cursor-pointer items-center gap-2 text-sm font-medium">
      <Checkbox checked={checked} onCheckedChange={value => onChange(value === true)} />
      {tx('更新前自动备份主数据库', 'Back up the primary database before updating')}
    </label>
    {!checked && <p role="status" className="text-sm text-amber-700 dark:text-amber-400">
      {tx('本次将跳过备份。若需恢复数据，只能使用已有备份。', 'This update will skip backup. Data recovery will require an existing backup.')}
    </p>}
  </div>
}
