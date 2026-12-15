import { useEffect, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Copy, ExternalLink, LogIn, RefreshCw, Unplug } from 'lucide-react'
import { apiClient, ApiError } from '@/api/client'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { useI18n } from '@/lib/i18n'
import { SettingsSection } from './settings-primitives'

type Status = { login: string | null; remaining: number | null; limit: number | null; user_code?: string; interval?: number }
type Action = 'start' | 'poll' | 'refresh' | 'disconnect'
const base = '/desktop/github'
const key = ['desktop-github']

export function GitHubSettings() {
  const { tx } = useI18n()
  const cache = useQueryClient()
  const preset = (import.meta.env.VITE_GITHUB_OAUTH_CLIENT_ID ?? '').trim()
  const configured = /^[A-Za-z0-9]{20}$/.test(preset)
  const [id, setId] = useState('')
  const clientId = configured ? preset : id.trim()
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'failed'>('idle')
  async function copyCode(code: string) {
    try {
      await navigator.clipboard.writeText(code)
      setCopyState('copied')
    } catch {
      setCopyState('failed')
    }
  }
  const status = useQuery({ queryKey: key, queryFn: () => apiClient.get<Status>(`${base}/status`), retry: false, refetchOnWindowFocus: false, gcTime: 0 })
  const { mutate, isPending, error, variables } = useMutation({
    mutationFn: (action: Action) => action === 'start'
      ? apiClient.post<Status>(`${base}/login`, { client_id: clientId })
      : apiClient.post<Status>(`${base}/control`, { action }),
    onSuccess: data => cache.setQueryData(key, data),
    onError: () => { void cache.invalidateQueries({ queryKey: key }) },
    retry: false,
    gcTime: 0,
  })
  const data = status.data
  useEffect(() => {
    if (!data?.user_code || isPending || error) return
    const timer = window.setTimeout(() => mutate('poll'), (data.interval || 5) * 1000 + 250)
    return () => window.clearTimeout(timer)
  }, [data, error, isPending, mutate, status.dataUpdatedAt])
  return <SettingsSection title={tx('GitHub 连接器', 'GitHub connector')} description={tx('仅限公开仓库读取：版本检查、Skill 导入和源码快照。退出桌面应用后登录失效。', 'Public read access for releases, Skill imports and source snapshots. Sign-in ends when the app exits.')}>
    <div className="space-y-3 py-3 text-sm">
      {status.isPending && <p role="status">{tx('正在检查连接…', 'Checking connection…')}</p>}
      {status.isError && <Button variant="outline" onClick={() => void status.refetch()}><RefreshCw/>{tx('重新检查连接', 'Retry connection')}</Button>}
      {data?.login ? <>
        <p role="status"><strong>@{data.login}</strong> · {tx('只读', 'Read only')}</p>
        <p className="text-muted-foreground">{tx('上次查询的 API 剩余额度', 'Last known API quota')}：<span className="tabular-nums">{data.remaining} / {data.limit}</span></p>
        <Button variant="outline" disabled={isPending} onClick={() => mutate('refresh')}><RefreshCw/>{tx('刷新额度', 'Refresh quota')}</Button>
      </> : data?.user_code ? <>
        <p role="status">{tx('等待 GitHub 授权，请在浏览器输入一次性验证码', 'Enter the one-time code in your browser')}</p>
        <div className="flex flex-wrap items-center gap-3">
          <code className="select-all text-lg font-semibold">{data.user_code}</code>
          <Button variant="outline" size="sm" onClick={() => void copyCode(data.user_code!)}><Copy/>{copyState === 'copied' ? tx('已复制', 'Copied') : tx('复制验证码', 'Copy code')}</Button>
          {copyState === 'failed' && <span role="alert">{tx('请手动复制验证码', 'Copy the code manually')}</span>}
        </div>
        <a className="inline-flex items-center gap-1 underline" href="https://github.com/login/device" target="_blank" rel="noopener noreferrer">github.com/login/device <ExternalLink size={14}/></a>
        {error && <Button variant="outline" disabled={isPending} onClick={() => mutate('poll')}>{tx('继续验证', 'Retry verification')}</Button>}
      </> : data ? <>
        {!configured && <div className="space-y-2">
          <label className="block font-medium" htmlFor="github-client">OAuth App Client ID</label>
          <Input id="github-client" className="max-w-xs" value={id} disabled={isPending} autoComplete="off" spellCheck={false} onChange={event => setId(event.target.value)} placeholder={tx('公开 Client ID，不是密钥', 'Public Client ID, not a secret')}/>
          <a className="inline-flex items-center gap-1 text-muted-foreground underline" href="https://github.com/settings/developers" target="_blank" rel="noopener noreferrer">{tx('GitHub OAuth Apps · 需启用 Device Flow', 'GitHub OAuth Apps · Device Flow required')} <ExternalLink size={14}/></a>
        </div>}
        <Button disabled={isPending || !/^[A-Za-z0-9]{20}$/.test(clientId)} onClick={() => { setCopyState('idle'); mutate('start') }}><LogIn/>{tx('连接 GitHub', 'Connect GitHub')}<ExternalLink/></Button>
      </> : null}
      {(data?.login || data?.user_code) && <div><Button variant="outline" disabled={isPending} onClick={() => mutate('disconnect')}><Unplug/>{data.login ? tx('断开本机连接', 'Disconnect locally') : tx('取消登录', 'Cancel sign-in')}</Button></div>}
      {isPending && variables !== 'poll' && <p role="status">{tx('处理中…', 'Working…')}</p>}
      {error && <p role="alert" className="text-destructive">{error instanceof ApiError ? error.message : tx('无法连接 GitHub，请重试。', 'Cannot connect to GitHub. Please retry.')}</p>}
    </div>
  </SettingsSection>
}
