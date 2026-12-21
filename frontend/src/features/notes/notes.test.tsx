import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { apiClient } from '@/api/client'
import { NotesLibrary } from './notes'

function renderNotes(onBack?: () => void) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={client}>
      <NotesLibrary workspaceId="ws-1" compact onBack={onBack} />
    </QueryClientProvider>,
  )
}

describe('NotesLibrary', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
    vi.spyOn(apiClient, 'get').mockResolvedValue([
      { id: 'n1', title: 'Beta 笔记', revision: 1, updated_at: '2026-12-20T10:00:00Z', pending: 0 },
      { id: 'n2', title: 'Alpha 笔记', revision: 1, updated_at: '2026-12-19T10:00:00Z', pending: 0 },
      { id: 'n3', title: 'Gamma 笔记', revision: 1, updated_at: '2026-12-21T10:00:00Z', pending: 0 },
    ])
  })

  it('sorts notes by recent by default and toggles to sort by name', async () => {
    const user = userEvent.setup()
    renderNotes()

    await screen.findByText('Gamma 笔记')
    const getTitles = () =>
      screen
        .getAllByRole('button')
        .map(btn => btn.textContent ?? '')
        .filter(text => text.includes('笔记') && !text.includes('新建笔记'))

    expect(getTitles().map(t => t.slice(0, 5))).toEqual(['Gamma', 'Beta ', 'Alpha'])
    expect(screen.queryByRole('button', { name: '返回' })).not.toBeInTheDocument()

    const sortBtn = screen.getByRole('button', { name: '按名称排序' })
    expect(sortBtn).toHaveAttribute('aria-pressed', 'false')
    await user.click(sortBtn)

    expect(screen.getByRole('button', { name: '按最近修改排序' })).toHaveAttribute('aria-pressed', 'true')
    expect(getTitles().map(t => t.slice(0, 5))).toEqual(['Alpha', 'Beta ', 'Gamma'])
  })
})
