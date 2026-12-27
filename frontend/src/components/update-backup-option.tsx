import { Checkbox } from '@/components/ui/checkbox'
import { tx } from '@/lib/i18n'

export function UpdateBackupOption({ checked, onChange }: { checked: boolean; onChange: (value: boolean) => void }) {
  return <div className="space-y-1.5">
    <label className="flex cursor-pointer items-center gap-2 text-sm font-medium">
      <Checkbox checked={checked} onCheckedChange={value => onChange(value === true)} />
      {tx('更新前自动备份主数据库', 'Back up the primary database before updating')}
    </label>
    {!checked && <p role="status" className="text-sm text-muted-foreground">
      {tx('默认依靠数据库事务和程序版本回退，不额外保存整库副本。', 'Uses database transactions and application rollback without keeping an extra full database copy.')}
    </p>}
  </div>
}
