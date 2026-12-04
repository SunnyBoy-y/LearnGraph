import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render } from '@testing-library/react'
import QRCode from 'qrcode'
import { ApiError, apiClient } from '@/api/client'
import { IMChannelsSettings } from './im-channels-settings'

vi.mock('qrcode', () => ({
  default: { toDataURL: vi.fn(async () => 'data:image/png;base64,ZmFrZQ==') },
}))

vi.mock('@/lib/notifications', () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}))

vi.mock('@/features/auth/auth-context-value', () => ({
  useAuth: () => ({
    workspaceId: 'ws-personal-1',
    workspaceName: 'Personal',
    authenticated: true,
  }),
}))

function renderPanel() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  return render(
    <QueryClientProvider client={client}>
      <IMChannelsSettings />
    </QueryClientProvider>,
  )
}

describe('IMChannelsSettings', () => {
  beforeEach(() => {
    vi.mocked(QRCode.toDataURL).mockResolvedValue('data:image/png;base64,ZmFrZQ==')
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('distinguishes an identity-only token and requests only the selected reading permissions', async () => {
    const setup = {
      redirect_uri: 'https://learn.example.test/api/v1/im/feishu/oauth/callback',
      developer_url: 'https://open.feishu.cn/app/cli_test/safe',
      permissions_url: 'https://open.feishu.cn/app/cli_test/auth',
      read_scopes: { drive: 'drive:drive:readonly', document: 'docx:document:readonly', task: 'task:task:read', calendar: 'calendar:calendar:readonly' },
    }
    vi.spyOn(apiClient, 'get').mockImplementation(async path => path.endsWith('/oauth/setup') ? setup : {
      configured: path === '/im/feishu', personal_workspace: true, bound: true,
      app_id: 'cli_test', config_source: 'user',
      oauth_status: { authorized: true, scope: 'auth:user.id:read', read_permissions: {} },
    })
    const post = vi.spyOn(apiClient, 'post').mockResolvedValue({ ...setup, authorize_url: 'https://accounts.feishu.cn/open-apis/authen/v1/authorize', expires_in: 600 })
    const user = userEvent.setup()
    renderPanel()
    expect(await screen.findByText('账号已连接，缺少读取权限')).toBeVisible()
    expect(await screen.findByRole('link', { name: '打开飞书权限管理' })).toHaveAttribute('href', setup.permissions_url)
    await user.click(screen.getByRole('checkbox', { name: '任务' }))
    await user.click(screen.getByRole('checkbox', { name: '日历' }))
    await user.click(screen.getByRole('button', { name: '重新授权' }))
    expect(post).toHaveBeenCalledWith('/im/feishu/oauth/start', { read_features: ['drive', 'document'] }, expect.anything())
  })

  it('shows the exact callback, opens authorization through a link, and refreshes the account status', async () => {
    const setup = {
      redirect_uri: 'https://learn.example.test/api/v1/im/feishu/oauth/callback',
      developer_url: 'https://open.feishu.cn/app/cli_test/safe',
      scope: '',
    }
    let authorized = false
    vi.spyOn(apiClient, 'get').mockImplementation(async path => {
      if (path === '/im/feishu/oauth/setup') return setup
      return {
        configured: path === '/im/feishu', personal_workspace: true, bound: true,
        app_id: 'cli_test', config_source: 'user',
        oauth_status: { authorized, name: authorized ? '测试用户' : null, expires_at: authorized ? '2099-01-01' : null },
      }
    })
    const authorizeUrl = `https://accounts.feishu.cn/open-apis/authen/v1/authorize?redirect_uri=${encodeURIComponent(setup.redirect_uri)}`
    vi.spyOn(apiClient, 'post').mockResolvedValue({ ...setup, authorize_url: authorizeUrl, expires_in: 600 })
    const user = userEvent.setup()
    renderPanel()

    expect(await screen.findByText(setup.redirect_uri)).toBeVisible()
    expect(screen.getByRole('link', { name: '安全设置' })).toHaveAttribute('href', setup.developer_url)
    await user.click(screen.getByRole('button', { name: '授权访问飞书办公生态' }))
    const link = await screen.findByRole('link', { name: '前往飞书授权' })
    expect(link).toHaveAttribute('href', authorizeUrl)
    expect(link).toHaveAttribute('target', '_blank')
    expect(screen.getByText('未授权')).toBeVisible()
    authorized = true
    await user.click(screen.getByRole('button', { name: '刷新授权状态' }))
    expect(await screen.findByText('已授权 · 测试用户')).toBeVisible()
  })

  it('starts Feishu QR login, renders QR code, and supports manual config toggle', async () => {
    const getSpy = vi.spyOn(apiClient, 'get').mockImplementation(async path => {
      if (path === '/im/feishu') {
        return {
          configured: false,
          personal_workspace: true,
          bound: false,
          session_id: null,
          config_source: null,
          app_id: null,
        }
      }
      if (path === '/im/wechat') {
        return {
          configured: false,
          personal_workspace: true,
          bound: false,
          session_id: null,
          bot_id: null,
          session_expired: false,
          last_error: null,
        }
      }
      if (path === '/im/feishu/qr/fs-sid-1') {
        return { status: 'pending', interval: 5 }
      }
      throw new Error(`unexpected GET ${path}`)
    })

    const postSpy = vi.spyOn(apiClient, 'post').mockImplementation(async path => {
      if (path === '/im/feishu/qr') {
        return {
          session_id: 'fs-sid-1',
          qr_url: 'https://open.feishu.cn/page/launcher?user_code=CODE-1',
          user_code: 'CODE-1',
          expires_in: 600,
          interval: 5,
        }
      }
      throw new Error(`unexpected POST ${path}`)
    })

    const deleteSpy = vi.spyOn(apiClient, 'delete').mockResolvedValue({ cancelled: true })

    renderPanel()
    const user = userEvent.setup()

    const qrBtn = await screen.findByRole('button', { name: /扫码一键接入/ })
    await user.click(qrBtn)

    expect(await screen.findByRole('img', { name: '飞书扫码一键接入二维码' })).toBeInTheDocument()
    expect(screen.getByText('CODE-1')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: /在浏览器中打开授权页/ })).toHaveAttribute(
      'href',
      'https://open.feishu.cn/page/launcher?user_code=CODE-1',
    )
    expect(postSpy).toHaveBeenCalledWith('/im/feishu/qr', { domain: 'feishu' }, expect.anything())

    await user.click(screen.getByRole('button', { name: '取消' }))
    await waitFor(() => {
      expect(deleteSpy).toHaveBeenCalledWith('/im/feishu/qr/fs-sid-1', expect.anything())
    })

    await user.click(await screen.findByRole('button', { name: /手动配置 App ID \/ Secret/ }))
    expect(screen.getByLabelText('App ID')).toBeInTheDocument()
    expect(screen.getByLabelText('App Secret')).toBeInTheDocument()
    expect(getSpy).toHaveBeenCalledWith('/im/feishu', expect.anything())
  })

  it('starts WeChat QR login and opens viewable tutorials for both channels', async () => {
    vi.spyOn(apiClient, 'get').mockImplementation(async path => {
      if (path === '/im/feishu') {
        return {
          configured: false,
          personal_workspace: true,
          bound: false,
          session_id: null,
          config_source: null,
          app_id: null,
        }
      }
      if (path === '/im/wechat') {
        return {
          configured: false,
          personal_workspace: true,
          bound: false,
          session_id: null,
          bot_id: null,
          session_expired: false,
          last_error: null,
        }
      }
      throw new Error(`unexpected GET ${path}`)
    })

    vi.spyOn(apiClient, 'post').mockImplementation(async path => {
      if (path === '/im/wechat/qr') {
        return {
          session_id: 'wx-sid-1',
          qr_url: 'https://liteapp.weixin.qq.com/q/sample',
          expires_in: 300,
        }
      }
      throw new Error(`unexpected POST ${path}`)
    })
    vi.spyOn(apiClient, 'delete').mockResolvedValue({ cancelled: true })

    renderPanel()
    const user = userEvent.setup()

    const wechatQrBtn = await screen.findByRole('button', { name: /扫码登录微信/ })
    await user.click(wechatQrBtn)

    expect(await screen.findByRole('img', { name: '微信 ClawBot 扫码登录二维码' })).toBeInTheDocument()
    expect(screen.getByText(/请打开手机微信「扫一扫」扫描二维码/)).toBeInTheDocument()

    // Open WeChat tutorial dialog directly on WeChat tab
    await user.click(screen.getByRole('button', { name: /查看微信接入教程/ }))
    expect(await screen.findByRole('dialog')).toBeInTheDocument()
    expect(screen.getByText('消息渠道接入教程')).toBeInTheDocument()
    expect(screen.getByText('扫码授权接入步骤')).toBeInTheDocument()

    // Switch to Feishu tutorial tab inside dialog
    await user.click(screen.getByRole('tab', { name: '飞书接入教程' }))
    expect(await screen.findByText('方式一：扫码一键接入（推荐）')).toBeInTheDocument()
    expect(screen.getByText('方式二：手动配置企业自建应用')).toBeInTheDocument()
  })

  it('shows expired state and disconnect action for configured WeChat channel', async () => {
    vi.spyOn(apiClient, 'get').mockImplementation(async path => {
      if (path === '/im/feishu') {
        return {
          configured: false,
          personal_workspace: true,
          bound: false,
          session_id: null,
          config_source: null,
          app_id: null,
        }
      }
      if (path === '/im/wechat') {
        return {
          configured: true,
          personal_workspace: true,
          bound: true,
          session_id: 'sess-1',
          bot_id: 'bot_demo@im.bot',
          session_expired: true,
          last_error: '微信登录态已失效，请重新扫码登录。',
        }
      }
      throw new Error(`unexpected GET ${path}`)
    })
    const deleteSpy = vi.spyOn(apiClient, 'delete').mockResolvedValue({
      configured: false,
      personal_workspace: true,
      bound: false,
      session_id: null,
      bot_id: null,
      session_expired: false,
      last_error: null,
    })

    renderPanel()
    const user = userEvent.setup()

    expect(await screen.findByText('登录已失效')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /重新扫码登录/ })).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: '退出登录' }))
    await waitFor(() => {
      expect(deleteSpy).toHaveBeenCalledWith('/im/wechat/config', expect.anything())
    })
  })

  it('shows specific Feishu QR error message when Feishu service is unavailable', async () => {
    vi.spyOn(apiClient, 'get').mockImplementation(async path => {
      if (path === '/im/feishu') {
        return {
          configured: false,
          personal_workspace: true,
          bound: false,
          session_id: null,
          config_source: null,
          app_id: null,
        }
      }
      if (path === '/im/wechat') {
        return {
          configured: false,
          personal_workspace: true,
          bound: false,
          session_id: null,
          bot_id: null,
          session_expired: false,
          last_error: null,
        }
      }
      throw new Error(`unexpected GET ${path}`)
    })

    vi.spyOn(apiClient, 'post').mockRejectedValueOnce(
      new ApiError({
        status: 503,
        code: 'feishu_unavailable',
        message: 'Unable to reach Feishu registration service',
        method: 'POST',
        url: '/api/v1/im/feishu/qr',
      }),
    )

    renderPanel()
    const user = userEvent.setup()

    await user.click(await screen.findByRole('button', { name: /扫码一键接入/ }))
    expect(await screen.findByRole('alert')).toHaveTextContent('无法连接飞书授权服务，请检查网络后重试或点击「手动配置」。')
  })

  it('shows disconnected badges when unconfigured and retrying status with manual reconnect', async () => {
    vi.spyOn(apiClient, 'get').mockImplementation(async path => {
      if (path === '/im/feishu') {
        return {
          configured: true,
          personal_workspace: true,
          bound: true,
          session_id: 'fs-sess-1',
          config_source: 'user',
          app_id: 'cli_demo',
          connection_status: 'retrying',
          last_error: '飞书长连接已断开（退出码 1），正在自动重试',
          retry_count: 2,
          next_retry_in: 10,
        }
      }
      if (path === '/im/wechat') {
        return {
          configured: false,
          personal_workspace: true,
          bound: false,
          session_id: null,
          bot_id: null,
          session_expired: false,
          last_error: null,
          connection_status: 'disconnected',
        }
      }
      throw new Error(`unexpected GET ${path}`)
    })

    const postSpy = vi.spyOn(apiClient, 'post').mockImplementation(async path => {
      if (path === '/im/feishu/reconnect') {
        return {
          configured: true,
          personal_workspace: true,
          bound: true,
          session_id: 'fs-sess-1',
          config_source: 'user',
          app_id: 'cli_demo',
          connection_status: 'connecting',
          last_error: null,
          retry_count: 0,
          next_retry_in: null,
        }
      }
      throw new Error(`unexpected POST ${path}`)
    })

    renderPanel()
    const user = userEvent.setup()

    expect(await screen.findByText('自动重试中')).toBeInTheDocument()
    expect(screen.getByText('未连接')).toBeInTheDocument()
    expect(screen.getByText('飞书长连接已断开（退出码 1），正在自动重试')).toBeInTheDocument()
    expect(screen.getByText('约 10 秒后进行第 2 次自动重试')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: /立即重试/ }))
    await waitFor(() => {
      expect(postSpy).toHaveBeenCalledWith('/im/feishu/reconnect', {}, expect.anything())
    })
    expect(await screen.findByText('连接中')).toBeInTheDocument()
  })
})
