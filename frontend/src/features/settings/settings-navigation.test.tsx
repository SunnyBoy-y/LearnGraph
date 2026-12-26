import { useState } from 'react'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createMemoryRouter, RouterProvider, useLocation, useNavigate } from 'react-router-dom'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SettingsModal } from '@/components/layout/settings-modal'
import { PageIntro } from '@/components/shared/page-elements'
import { renderWithProviders } from '@/test/render'
import { SettingsTabs } from './settings-tabs'
import { useSettingsDirty } from '@/lib/settings-dirty'

afterEach(() => {
  delete window.__LEARNGRAPH_DESKTOP__
  vi.unstubAllEnvs()
})

function Draft() {
  const [value, setValue] = useState('')
  useSettingsDirty('draft-test', Boolean(value))
  return <input aria-label="未保存表单" value={value} onChange={event => setValue(event.target.value)}/>
}

function LocationText() {
  const location = useLocation()
  return <output aria-label="当前地址">{location.pathname}{location.search}</output>
}

describe('settings navigation', () => {
  it.each(['marker', 'build'])('hides native account and collaboration menus using the %s boundary', boundary => {
    if (boundary === 'marker') window.__LEARNGRAPH_DESKTOP__ = true
    else vi.stubEnv('MODE', 'desktop')
    const router = createMemoryRouter([{ path: '/w/:workspaceId/*', element: <SettingsModal open onClose={() => {}}><p>General settings</p></SettingsModal> }], { initialEntries: ['/w/ws/settings/general'] })
    render(<RouterProvider router={router} />)
    expect(screen.queryByRole('button', { name: '账户与安全', exact: true })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '工作区与协作', exact: true })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: '通用与个性化', exact: true })).toBeInTheDocument()
  })

  it('retains web account and collaboration menus', () => {
    const router = createMemoryRouter([{ path: '/w/:workspaceId/*', element: <SettingsModal open onClose={() => {}}><p>General settings</p></SettingsModal> }], { initialEntries: ['/w/ws/settings/general'] })
    render(<RouterProvider router={router} />)
    expect(screen.getByRole('button', { name: '账户与安全', exact: true })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '工作区与协作', exact: true })).toBeInTheDocument()
  })

  it('keeps explicit-save input across internal tabs and preserves unrelated URL parameters', async () => {
    const user = userEvent.setup()
    renderWithProviders(<><SettingsTabs items={[
      { id: 'first', label: '第一组', content: <input aria-label="连接草稿" defaultValue=""/> },
      { id: 'second', label: '第二组', content: <p>用量</p> },
    ]}/><LocationText/></>, { initialEntries: ['/w/ws/settings/models?currency=CNY'] })
    fireEvent.change(screen.getByRole('textbox', { name: '连接草稿' }), { target: { value: 'unsaved endpoint' } })
    await user.click(screen.getByRole('tab', { name: '第二组' }))
    expect(screen.queryByRole('textbox', { name: '连接草稿' })).not.toBeInTheDocument()
    expect(screen.getByLabelText('当前地址')).toHaveTextContent('currency=CNY')
    await user.click(screen.getByRole('tab', { name: '第一组' }))
    expect(screen.getByRole('textbox', { name: '连接草稿' })).toHaveValue('unsaved endpoint')
  })

  it('blocks category navigation without losing the draft when cancellation is chosen', async () => {
    const user = userEvent.setup()
    const confirm = vi.spyOn(window, 'confirm')
    const router = createMemoryRouter([{ path: '/w/:workspaceId/*', element: <SettingsModal open onClose={() => {}}><Draft/></SettingsModal> }], { initialEntries: ['/w/ws/settings/general'] })
    render(<RouterProvider router={router}/>)
    fireEvent.change(screen.getByRole('textbox', { name: '未保存表单' }), { target: { value: '保留修改' } })
    fireEvent.click(screen.getByRole('button', { name: '语音与音频', exact: true }))
    expect(await screen.findByRole('alertdialog', { name: '放弃未保存的修改？' })).toBeInTheDocument()
    expect(router.state.location.pathname).toBe('/w/ws/settings/general')
    const cancel = screen.getByRole('button', { name: '继续编辑' })
    expect(cancel).toHaveFocus()
    await user.click(cancel)
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument())
    expect(screen.getByRole('textbox')).toHaveValue('保留修改')
    fireEvent.click(screen.getByRole('button', { name: '语音与音频', exact: true }))
    await user.click(await screen.findByRole('button', { name: '放弃修改并离开' }))
    await waitFor(() => expect(router.state.location.pathname).toBe('/w/ws/settings/voice'))
    expect(confirm).not.toHaveBeenCalled()
  })

  it('guards browser back navigation and refresh for an explicit-save draft', async () => {
    const user = userEvent.setup()
    const router = createMemoryRouter([{ path: '/w/:workspaceId/*', element: <SettingsModal open onClose={() => {}}><Draft/></SettingsModal> }], { initialEntries: ['/w/ws/settings/memory', '/w/ws/settings/general'], initialIndex: 1 })
    render(<RouterProvider router={router}/>)
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'draft' } })
    await act(() => router.navigate(-1))
    expect(await screen.findByRole('alertdialog')).toBeInTheDocument()
    await user.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument())
    expect(router.state.location.pathname).toBe('/w/ws/settings/general')
    expect(screen.getByRole('textbox')).toHaveValue('draft')
    const unload = new Event('beforeunload', { cancelable: true })
    window.dispatchEvent(unload)
    expect(unload.defaultPrevented).toBe(true)
  })

  it('allows closing settings again after cancelling the discard dialog', async () => {
    const user = userEvent.setup()
    function ClosableSettings() {
      const navigate = useNavigate()
      return <SettingsModal open onClose={() => navigate('/w/ws/chat/new')}><Draft/></SettingsModal>
    }
    const router = createMemoryRouter([
      { path: '/w/:workspaceId/settings/*', element: <ClosableSettings/> },
      { path: '/w/:workspaceId/chat/new', element: <p>对话页面</p> },
    ], { initialEntries: ['/w/ws/settings/account'] })
    render(<RouterProvider router={router}/>)
    await user.type(screen.getByRole('textbox'), 'draft')
    await user.click(screen.getByRole('button', { name: '关闭设置' }))
    await user.click(await screen.findByRole('button', { name: '继续编辑' }))
    await user.click(screen.getByRole('button', { name: '关闭设置' }))
    await user.click(await screen.findByRole('button', { name: '放弃修改并离开' }))
    expect(await screen.findByText('对话页面')).toBeInTheDocument()
  })

  it('navigates directly when there are no unsaved changes', async () => {
    const router = createMemoryRouter([{ path: '/w/:workspaceId/*', element: <SettingsModal open onClose={() => {}}><Draft/></SettingsModal> }], { initialEntries: ['/w/ws/settings/general'] })
    render(<RouterProvider router={router}/>)
    fireEvent.click(screen.getByRole('button', { name: '语音与音频', exact: true }))
    await waitFor(() => expect(router.state.location.pathname).toBe('/w/ws/settings/voice'))
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
  })

  it('suppresses duplicate category PageIntro inside SettingsModal while rendering specific feature titles', () => {
    const router = createMemoryRouter([
      {
        path: '/w/:workspaceId/*',
        element: (
          <SettingsModal open onClose={() => {}}>
            <div>
              <PageIntro title="对话与学习" />
              <PageIntro title="表情管理" description="管理 AI 对话中使用的表情与情绪反馈。" />
            </div>
          </SettingsModal>
        ),
      },
    ], { initialEntries: ['/w/ws/settings/conversation'] })
    render(<RouterProvider router={router}/>)
    // Left nav + topbar have "对话与学习", but duplicate content-area heading is suppressed.
    expect(screen.queryByRole('heading', { name: '对话与学习' })).not.toBeInTheDocument()
    expect(screen.getByRole('heading', { name: '表情管理' })).toBeInTheDocument()
    expect(screen.getByText('管理 AI 对话中使用的表情与情绪反馈。')).toBeInTheDocument()
  })
})
