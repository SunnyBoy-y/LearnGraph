import { screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { apiClient } from '@/api/client'
import { renderWithProviders } from '@/test/render'
import { InteractiveCard } from './interactive-cards'

describe('long-running goal progress cards', () => {
  it('shows actual round count without a budget or completion percentage', async () => {
    vi.spyOn(apiClient, 'get').mockResolvedValue({ status: 'running', used: 7, total: null, summary: '正在核对出处' })
    renderWithProviders(<InteractiveCard resource={{ title: '报告进展', kind: 'progress' }} partId="progress-1" workspaceId="workspace-1" />)
    expect(await screen.findByText('执行中 · 已推进 7 轮')).toBeVisible()
    expect(screen.getByText('正在核对出处')).toBeVisible()
    expect(screen.queryByRole('progressbar')).not.toBeInTheDocument()
  })
})
