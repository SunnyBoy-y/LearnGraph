import { useRef, useState, type FormEvent } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Ban, CheckCheck, ChevronLeft, ChevronRight, Eye, EyeOff, KeyRound, LogOut, RefreshCw, ShieldCheck, ShieldMinus, SquareCheck, UserPlus } from 'lucide-react'
import { createManagedUser, getManagedUser, listManagedUsers, resetManagedUserPassword, revokeManagedUserSessions, updateManagedUserAdmin, updateManagedUserStatus } from '@/api/control'
import { ClearableSearchInput } from '@/components/shared/clearable-search-input'
import { ErrorState, LoadingState } from '@/components/shared/page-elements'
import { useActionConfirmation } from '@/components/shared/use-action-confirmation'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { useAuth } from '@/features/auth/auth-context-value'
import { authErrorMessage } from '@/features/auth/auth-messages'
import { getPasswordRuleSummary, passwordRuleViolations } from '@/features/auth/password-rules'
import { useI18n, tx } from '@/lib/i18n'
import { useListSelection } from '@/lib/list-selection'
import { toast } from '@/lib/notifications'
import type { ManagedUser } from '@/types/control'

const pageSize = 20
type Status = 'active' | 'disabled'

function isManageable(user: ManagedUser, actorId: string) {
  return user.id !== actorId && user.id !== 'demo-user' && (user.status === 'active' || user.status === 'disabled')
}

function statusText(user: ManagedUser) {
  if (user.status === 'deleted') return tx('已注销', 'Deleted')
  if (user.status === 'active') return tx('正常', 'Active')
  if (user.id === 'demo-user') return tx('未启用', 'Off')
  return user.status === 'disabled' ? tx('已封禁', 'Banned') : user.status
}

function roleText(user: ManagedUser) {
  return user.is_system_admin ? tx('系统管理员', 'Admin') : tx('普通用户', 'User')
}

function fileSize(bytes: number) {
  if (bytes < 1024) return `${bytes} B`
  const scale = Math.min(3, Math.floor(Math.log(bytes) / Math.log(1024)))
  return `${(bytes / 1024 ** scale).toLocaleString(undefined, { maximumFractionDigits: 2 })} ${['B', 'KiB', 'MiB', 'GiB'][scale]}`
}

export function AccountDirectory() {
  const { tx, isEn } = useI18n()
  const { userId, isSystemAdmin } = useAuth()
  const client = useQueryClient()
  const directoryKey = ['managed-users', userId]
  const users = useQuery({ queryKey: directoryKey, queryFn: listManagedUsers, enabled: isSystemAdmin, gcTime: 0, retry: false })
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState('all')
  const [page, setPage] = useState(0)
  const directory = useRef<HTMLElement>(null)
  const [detailsId, setDetailsId] = useState('')
  const [creating, setCreating] = useState(false)
  const { confirm, dialog } = useActionConfirmation()
  const accounts = users.data ?? []
  const needle = query.trim().toLowerCase()
  const filtered = accounts.filter(user => {
    const matches = filter === 'all' || (filter === 'admin' ? user.is_system_admin : user.status === filter)
    return matches && [user.username, user.display_name, user.email, user.id].some(s => s?.toLowerCase().includes(needle))
  })
  const pageCount = Math.max(1, Math.ceil(filtered.length / pageSize))
  const currentPage = Math.min(page, pageCount - 1)
  const rows = filtered.slice(currentPage * pageSize, (currentPage + 1) * pageSize)
  const manageable = rows.filter(user => isManageable(user, userId))
  const selection = useListSelection(manageable.map(user => user.id))
  const selected = manageable.filter(user => selection.selectedIds.has(user.id))
  const refresh = () => client.invalidateQueries({ queryKey: directoryKey })

  function goTo(next: number) {
    selection.clear()
    setPage(next)
  }

  function changePage(next: number) {
    goTo(next)
    directory.current?.scrollIntoView?.({ block: 'start' })
  }

  const changeStatus = useMutation({
    mutationFn: async ({ targets, status }: { targets: ManagedUser[]; status: Status }) => {
      const results = await Promise.allSettled(targets.map(user => updateManagedUserStatus(user.id, status)))
      const updated = results.flatMap(result => result.status === 'fulfilled' ? [result.value.id] : [])
      selection.removeIds(updated)
      await refresh()
      const failed = targets.length - updated.length
      if (!failed) toast.success(status === 'active' ? tx('已解封', 'Unbanned') : tx('已封禁', 'Banned'))
      else if (updated.length) toast.warning(tx(`已更新 ${updated.length} 个账号，${failed} 个失败`, `${updated.length} updated, ${failed} failed`))
      else toast.error(tx('账号状态更新失败', 'Could not update account status'))
    },
  })
  const changeAdmin = useMutation({
    mutationFn: (user: ManagedUser) => updateManagedUserAdmin(user.id, !user.is_system_admin),
    onSuccess: async () => { await refresh(); toast.success(tx('管理员权限已更新', 'Administrator access updated')) },
    onError: error => toast.error(error),
  })
  const revokeSessions = useMutation({
    mutationFn: revokeManagedUserSessions,
    onSuccess: async () => { await refresh(); toast.success(tx('该账号已在所有设备下线', 'Signed out on all devices')) },
    onError: error => toast.error(error),
  })
  const busy = changeStatus.isPending || changeAdmin.isPending || revokeSessions.isPending

  function requestChange(targets: ManagedUser[], status: Status) {
    const ban = status === 'disabled'
    const label = ban ? tx('封禁', 'Ban') : tx('解封', 'Unban')
    const subject = targets.length === 1 ? `@${targets[0].username}` : tx(`${targets.length} 个账号`, `${targets.length} accounts`)
    confirm({
      title: tx(`确认${label} ${subject}？`, `${label} ${subject}?`), label, destructive: ban,
      description: ban ? tx('所有设备的登录会话将失效，解封前无法重新登录。', 'All sessions will end. Sign-in is blocked until the account is unbanned.')
        : tx('账号将恢复登录权限，需要重新登录。', 'The user can sign in again. Previous sessions will stay signed out.'),
      run: () => changeStatus.mutate({ targets, status }),
    })
  }

  function requestAdminChange(user: ManagedUser) {
    const label = user.is_system_admin ? tx('撤销管理员', 'Remove admin') : tx('设为管理员', 'Make admin')
    confirm({
      title: tx(`确认将 @${user.username} 设为${user.is_system_admin ? '普通用户' : '系统管理员'}？`, `${label}: @${user.username}?`),
      label, destructive: true,
      description: user.is_system_admin ? tx('该用户将失去全站管理权限，所有设备需重新登录。', 'This removes site-wide access and signs the user out.')
        : tx('该用户将获得全站账号与系统配置管理权限，所有设备需重新登录。', 'This grants access to all accounts and system settings and requires a new sign-in.'),
      run: () => changeAdmin.mutate(user),
    })
  }

  function requestSignOut(user: ManagedUser) {
    confirm({
      title: tx(`确认让 @${user.username} 强制下线？`, `Sign @${user.username} out everywhere?`),
      description: tx('所有设备的登录会话将失效。该用户仍可使用原密码登录。', 'This ends all sessions. The user can sign in again with the same password.'),
      label: tx('强制下线', 'Sign out everywhere'), destructive: true,
      run: () => revokeSessions.mutate(user.id),
    })
  }

  if (!isSystemAdmin) return null
  if (users.isPending) return <LoadingState />
  if (users.isError) return <ErrorState message={users.error.message} onRetry={() => void users.refetch()} />
  const refreshText = tx('刷新用户目录', 'Refresh users')
  return <section ref={directory} aria-label={tx('用户目录', 'User directory')} className="@container min-w-0 scroll-mt-24 space-y-3">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h2 className="flex items-baseline gap-2 text-base font-semibold">
        {tx('用户目录', 'User directory')}<span className="text-sm font-normal tabular-nums text-muted-foreground">{accounts.length}</span>
      </h2>
      <div className="flex flex-wrap items-center gap-1.5">
        <Button aria-label={refreshText} title={refreshText} size="icon-sm" variant="ghost" disabled={busy || users.isFetching} onClick={() => void refresh()}>
          <RefreshCw className={users.isFetching ? 'motion-safe:animate-spin' : ''}/>
        </Button>
        <Button size="sm" variant={selection.multiSelect ? 'secondary' : 'outline'} aria-pressed={selection.multiSelect} disabled={busy || (!manageable.length && !selection.multiSelect)} onClick={selection.toggleMultiSelect}>
          <SquareCheck/>{selection.multiSelect ? tx('取消多选', 'Done') : tx('多选', 'Select')}
        </Button>
        <Button size="sm" disabled={busy} onClick={() => setCreating(true)}><UserPlus/>{tx('创建用户', 'Create user')}</Button>
      </div>
    </div>
    <div className="flex items-center gap-2">
      <ClearableSearchInput containerClassName="min-w-0 flex-1" inputClassName="h-9 text-sm" aria-label={tx('搜索用户', 'Search users')}
        placeholder={tx('用户名、名称或邮箱', 'Name or email')} value={query} disabled={busy}
        onChange={value => { setQuery(value); goTo(0) }}/>
      <select aria-label={tx('筛选用户', 'Filter users')} className="h-9 max-w-[42%] rounded-lg border bg-background px-2 text-sm" value={filter} disabled={busy}
        onChange={e => { setFilter(e.target.value); goTo(0) }}>
        <option value="all">{tx('全部用户', 'All users')}</option>
        <option value="active">{tx('正常', 'Active')}</option>
        <option value="disabled">{tx('已封禁或停用', 'Banned or off')}</option>
        <option value="admin">{tx('系统管理员', 'Administrators')}</option>
        <option value="deleted">{tx('已注销', 'Deleted')}</option>
      </select>
    </div>
    {selection.multiSelect && <div className="flex flex-wrap items-center gap-2 rounded-lg bg-muted/60 p-2 text-xs">
      <Label className="mr-auto text-xs"><Checkbox checked={selection.visibleCheckboxState} disabled={busy || !manageable.length}
        onCheckedChange={value => selection.toggleVisible(value === true)}/>{tx('全选本页', 'Select page')} ({selected.length})</Label>
      {(['active', 'disabled'] as const).map(status => {
        const targets = selected.filter(user => user.status !== status)
        return <Button key={status} size="sm" variant={status === 'disabled' ? 'destructive' : 'outline'} disabled={busy || !targets.length}
          onClick={() => requestChange(targets, status)}>{status === 'disabled' ? tx('批量封禁', 'Ban selected') : tx('批量解封', 'Unban selected')}</Button>
      })}
    </div>}
    <ul className="divide-y border-y">
      {rows.map(user => {
        const editable = isManageable(user, userId)
        const active = user.status === 'active'
        const name = user.display_name || user.username
        return <li className="flex min-w-0 items-center gap-2 py-3 @lg:gap-4" key={user.id}>
          {selection.multiSelect && <Checkbox aria-label={tx(`选择用户 ${user.username}`, `Select ${user.username}`)}
            disabled={busy || !editable} {...selection.checkboxProps(user.id)} />}
          <button type="button" className="flex min-w-0 flex-1 items-center gap-3 rounded-md text-left hover:text-primary"
            aria-label={tx(`查看用户 ${user.username}`, `View ${user.username}`)} onClick={() => setDetailsId(user.id)}>
            <span aria-hidden className="hidden size-9 shrink-0 place-items-center rounded-full bg-muted text-sm font-medium @md:grid">{Array.from(name)[0]?.toUpperCase()}</span>
            <span className="min-w-0">
              <span className="flex items-center gap-1.5 text-sm font-medium"><span className="truncate">{name}</span>
                {user.id === userId && <span className="shrink-0 text-xs text-muted-foreground">{tx('我', 'You')}</span>}
              </span>
              <span className="mt-0.5 block truncate text-xs text-muted-foreground">@{user.username}{user.email && ` · ${user.email}`}</span>
            </span>
          </button>
          <time dateTime={user.created_at} title={tx('注册时间', 'Registered')} className="hidden w-24 text-xs tabular-nums text-muted-foreground @2xl:block">
            {new Date(user.created_at).toLocaleDateString(isEn ? 'en-US' : 'zh-CN')}
          </time>
          <div className="flex shrink-0 flex-col items-end gap-1 text-xs @lg:flex-row @lg:items-center @lg:gap-3">
            <span className="flex items-center gap-1 @lg:w-24">{user.is_system_admin && <ShieldCheck className="size-3.5"/>}{roleText(user)}</span>
            <span className={`flex items-center gap-1.5 @lg:w-16 ${active ? 'text-emerald-700 dark:text-emerald-400' : user.status === 'disabled' && editable ? 'text-destructive' : 'text-muted-foreground'}`}>
              <span className="size-1.5 rounded-full bg-current"/>{statusText(user)}
            </span>
          </div>
          <div className="flex shrink-0 items-center gap-1">
            <Button size="sm" variant="ghost" onClick={() => setDetailsId(user.id)}>{tx('详情', 'Details')}</Button>
            {!selection.multiSelect && <Button size="sm" variant="outline" disabled={!editable || busy}
              className="hidden min-w-16 @lg:inline-flex" onClick={() => requestChange([user], active ? 'disabled' : 'active')}>
              {!editable ? tx('只读', 'Read only') : active ? tx('封禁', 'Ban') : tx('解封', 'Unban')}
            </Button>}
          </div>
        </li>
      })}
      {!rows.length && <li className="py-10 text-center text-sm text-muted-foreground">{tx('没有匹配的用户记录。', 'No matching users.')}</li>}
    </ul>
    <div className="flex flex-wrap items-center justify-between gap-2 text-xs tabular-nums text-muted-foreground">
      <span>{tx(`共 ${filtered.length} 个账号`, `${filtered.length} accounts`)}</span>
      {pageCount > 1 && <div className="flex items-center gap-2">
        <Button aria-label={tx('上一页', 'Previous page')} size="icon-sm" variant="outline" disabled={busy || !currentPage} onClick={() => changePage(currentPage - 1)}><ChevronLeft/></Button>
        {currentPage + 1} / {pageCount}
        <Button aria-label={tx('下一页', 'Next page')} size="icon-sm" variant="outline" disabled={busy || currentPage + 1 === pageCount} onClick={() => changePage(currentPage + 1)}><ChevronRight/></Button>
      </div>}
    </div>
    {creating && <CreateUser onClose={() => setCreating(false)} onCreated={() => {
      setCreating(false); setQuery(''); setFilter('all'); goTo(0); selection.exitMultiSelect(); void refresh()
    }}/>}
    {detailsId && <AccountDetails key={detailsId} id={detailsId} onClose={() => setDetailsId('')} busy={busy} onAdmin={requestAdminChange}
      onSignOut={requestSignOut} onReset={refresh}
      onStatus={user => requestChange([user], user.status === 'active' ? 'disabled' : 'active')}/>}
    {dialog}
  </section>
}

function AccountDetails({ id, busy, onClose, onAdmin, onStatus, onSignOut, onReset }: {
  id: string; busy: boolean; onClose: () => void; onAdmin: (user: ManagedUser) => void; onStatus: (user: ManagedUser) => void
  onSignOut: (user: ManagedUser) => void; onReset: () => Promise<void>
}) {
  const { tx, isEn } = useI18n()
  const { userId } = useAuth()
  const [resetting, setResetting] = useState(false)
  const detail = useQuery({ queryKey: ['managed-users', userId, id], queryFn: () => getManagedUser(id), gcTime: 0, retry: false })
  const user = detail.data
  const date = (value: string) => new Date(value).toLocaleString(isEn ? 'en-US' : 'zh-CN')
  if (resetting && user && isManageable(user, userId)) {
    return <ResetPassword user={user} onClose={() => setResetting(false)} onReset={onReset}/>
  }
  return <Dialog open onOpenChange={open => { if (!open) onClose() }}>
    <DialogContent className="max-h-[90dvh] overflow-y-auto">
      <DialogHeader>
        <DialogTitle>{tx('账号详情', 'Account details')}</DialogTitle>
        <DialogDescription className="break-all">{user && `@${user.username}`}</DialogDescription>
      </DialogHeader>
      {detail.isPending ? <LoadingState/> : detail.isError ? <ErrorState message={detail.error.message}/> : user && <>
        <dl className="min-w-0 divide-y text-sm">
          {[
            [tx('显示名称', 'Name'), user.display_name], [tx('邮箱', 'Email'), user.email || tx('未填写', 'Not set')],
            [tx('账号 ID', 'Account ID'), user.id], [tx('身份', 'Role'), roleText(user)], [tx('状态', 'Status'), statusText(user)],
            [tx('注册时间', 'Registered'), date(user.created_at)],
            [tx('最近登录', 'Last login'), user.last_login_at ? date(user.last_login_at) : tx('从未登录', 'Never')],
            [tx('密码', 'Password'), user.must_change_password ? tx('下次登录需改密', 'Change required') : tx('已设置', 'Set')],
            [tx('有效会话', 'Active sessions'), <span className="inline-flex flex-wrap items-center justify-end gap-2" key="sessions">
              {user.active_session_count}
              {user.active_session_count > 0 && isManageable(user, userId) && <Button size="xs" variant="outline" disabled={busy} onClick={() => onSignOut(user)}>
                <LogOut/>{tx('强制下线', 'Sign out everywhere')}
              </Button>}
            </span>],
            [tx('个人文件库', 'Personal library'), tx(`${user.file_count} 个 · ${fileSize(user.file_bytes)}`, `${user.file_count} files · ${fileSize(user.file_bytes)}`)],
          ].map(([label, value]) => <div key={String(label)} className="flex items-baseline justify-between gap-4 py-2">
            <dt className="shrink-0 text-muted-foreground">{label}</dt><dd className="min-w-0 text-right break-all">{value}</dd>
          </div>)}
        </dl>
        {isManageable(user, userId) ? <DialogFooter className="sm:flex-wrap">
          <Button variant="outline" className="sm:mr-auto" disabled={busy} onClick={() => setResetting(true)}>
            <KeyRound/>{tx('重置密码', 'Reset password')}
          </Button>
          {(user.status === 'active' || user.is_system_admin) && <Button variant="outline" disabled={busy} onClick={() => onAdmin(user)}>
            {user.is_system_admin ? <ShieldMinus/> : <ShieldCheck/>}{user.is_system_admin ? tx('撤销管理员', 'Remove admin') : tx('设为管理员', 'Make admin')}
          </Button>}
          <Button variant={user.status === 'active' ? 'destructive' : 'default'} disabled={busy} onClick={() => onStatus(user)}>
            {user.status === 'active' ? <><Ban/>{tx('封禁账号', 'Ban account')}</> : <><CheckCheck/>{tx('解封账号', 'Unban account')}</>}
          </Button>
        </DialogFooter> : <p className="text-xs text-muted-foreground">{user.id === 'demo-user' ? tx('演示账号由部署配置控制。', 'Demo access is configured on the host.')
          : user.id === userId ? tx('当前登录账号', 'Your account') : tx('此账号为只读。', 'Read-only account.')}</p>}
      </>}
    </DialogContent>
  </Dialog>
}

function ResetPassword({ user, onClose, onReset }: { user: ManagedUser; onClose: () => void; onReset: () => Promise<void> }) {
  const { tx } = useI18n()
  const [visible, setVisible] = useState(false)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  const toggleLabel = visible ? tx('隐藏临时密码', 'Hide temporary password') : tx('显示临时密码', 'Show temporary password')

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (pending) return
    const form = event.currentTarget
    const data = new FormData(form)
    const temporary = String(data.get('temporary'))
    const current = String(data.get('current'))
    const violation = passwordRuleViolations(temporary)[0]
    if (violation) return setError(violation)
    if (temporary !== data.get('confirm')) return setError(tx('两次输入的临时密码不一致。', 'Temporary passwords do not match.'))
    if (temporary === current) return setError(tx('临时密码不能与管理员密码相同。', 'Do not reuse your administrator password.'))
    setPending(true)
    setVisible(false)
    setError('')
    try {
      // Keep both passwords out of the query client's mutation cache.
      await resetManagedUserPassword(user.id, current, temporary)
      form.reset()
      toast.success(tx(`已重置 @${user.username} 的密码`, `Password reset for @${user.username}`))
      await onReset()
      onClose()
    } catch (reason) {
      setError(authErrorMessage(reason))
      setPending(false)
    }
  }

  return <Dialog open onOpenChange={open => { if (!open && !pending) onClose() }}>
    <DialogContent className="max-h-[90dvh] overflow-y-auto" showCloseButton={!pending}>
      <DialogHeader className="min-w-0">
        <DialogTitle className="pr-6 leading-snug wrap-anywhere">{tx(`重置 @${user.username} 的密码`, `Reset password for @${user.username}`)}</DialogTitle>
        <DialogDescription>{tx('所有设备将立即下线。用户下次登录时必须先修改临时密码。', 'All sessions will end. The user must change the temporary password at next sign-in.')}
          {user.status === 'disabled' && tx(' 重置不会解除封禁。', ' The account will remain banned.')}
        </DialogDescription>
      </DialogHeader>
      <form className="grid min-w-0 gap-4" onSubmit={submit} onChange={() => setError('')}>
        <div className="grid gap-2">
          <Label htmlFor="reset-temporary">{tx('临时密码', 'Temporary password')}</Label>
          <div className="relative">
            <Input id="reset-temporary" aria-describedby="reset-rule" className="pr-10" name="temporary" autoComplete="new-password"
              type={visible ? 'text' : 'password'} spellCheck={false} maxLength={1024} required disabled={pending}/>
            <Button type="button" variant="ghost" size="icon-sm" className="absolute top-1/2 right-1 -translate-y-1/2"
              aria-label={toggleLabel} title={toggleLabel} disabled={pending} onClick={() => setVisible(!visible)}>{visible ? <EyeOff/> : <Eye/>}</Button>
          </div>
          <p id="reset-rule" className="text-xs text-muted-foreground">{getPasswordRuleSummary()}</p>
        </div>
        <Label className="grid gap-2">{tx('确认临时密码', 'Confirm temporary password')}
          <Input name="confirm" type="password" autoComplete="new-password" required maxLength={1024} disabled={pending}/></Label>
        <Label className="grid gap-2">{tx('你的管理员密码', 'Your administrator password')}
          <Input name="current" type="password" autoComplete="current-password" required maxLength={1024} disabled={pending}/></Label>
        {error && <p role="alert" className="text-sm wrap-anywhere text-destructive">{error}</p>}
        <DialogFooter>
          <Button variant="outline" type="button" disabled={pending} onClick={onClose}>{tx('取消', 'Cancel')}</Button>
          <Button type="submit" disabled={pending}><KeyRound/>{pending ? tx('正在重置…', 'Resetting…') : tx('确认重置', 'Confirm reset')}</Button>
        </DialogFooter>
      </form>
    </DialogContent>
  </Dialog>
}

function CreateUser({ onClose, onCreated }: { onClose: () => void; onCreated: () => void }) {
  const { tx } = useI18n()
  const create = useMutation({ mutationFn: createManagedUser, onSuccess: () => { toast.success(tx('用户已创建', 'User created')); onCreated() } })
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const data = new FormData(event.currentTarget)
    create.mutate({
      username: String(data.get('username')).trim(), display_name: String(data.get('display_name')).trim(),
      email: String(data.get('email')).trim() || undefined, password: String(data.get('password')),
      is_system_admin: data.has('is_system_admin'),
    })
  }
  return <Dialog open onOpenChange={open => { if (!open && !create.isPending) onClose() }}>
    <DialogContent className="max-h-[90dvh] overflow-y-auto" aria-describedby={undefined}>
      <DialogTitle>{tx('创建用户', 'Create user')}</DialogTitle>
      <form className="grid min-w-0 gap-4" onSubmit={submit}>
        <Label className="grid gap-2">{tx('用户名', 'Username')}<Input autoComplete="off" name="username" required minLength={3} maxLength={120}/></Label>
        <Label className="grid gap-2">{tx('显示名称', 'Display name')}<Input name="display_name" required maxLength={160}/></Label>
        <Label className="grid gap-2">{tx('邮箱（可选）', 'Email (optional)')}<Input name="email" type="email" maxLength={320}/></Label>
        <Label className="grid gap-2">{tx('初始密码', 'Initial password')}<Input autoComplete="new-password" name="password" type="password" minLength={8} required placeholder={tx('至少 8 位，含字母和数字', '8+ characters with letters and numbers')}/></Label>
        <Label><Checkbox name="is_system_admin"/>{tx('系统管理员', 'System administrator')}</Label>
        {create.isError && <p role="alert" className="text-sm break-words text-destructive">{create.error.message}</p>}
        <DialogFooter><Button variant="outline" type="button" disabled={create.isPending} onClick={onClose}>{tx('取消', 'Cancel')}</Button>
          <Button type="submit" disabled={create.isPending}><UserPlus/>{tx('创建', 'Create')}</Button></DialogFooter>
      </form>
    </DialogContent>
  </Dialog>
}
