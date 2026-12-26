import { fireEvent, screen, waitFor } from '@testing-library/react'
import { beforeEach, expect, it, vi } from 'vitest'
import { discoverProviderModels, listProviders } from '@/api/providers'
import { renderWithProviders } from '@/test/render'
import { useWorkspaceTextModels } from './compact-model-picker'

vi.mock('@/api/providers', () => ({ listProviders: vi.fn(), discoverProviderModels: vi.fn() }))

beforeEach(() => {
  vi.mocked(listProviders).mockResolvedValue([{
    id: 'saved', provider_type: 'openai_compatible_chat', display_name: 'Saved provider',
    enabled: true, remote_capability: true,
    capabilities: { default_model: 'model', discovered_model_ids: ['model'], model_states: { model: true } },
  }] as Awaited<ReturnType<typeof listProviders>>)
  vi.mocked(discoverProviderModels).mockReset().mockResolvedValue({
    provider_id: 'saved', status: 'cached',
    models: [{ id: 'model', enabled: true, remote: true, streaming: true, roles: ['llm'] }],
  })
})

function Probe() {
  const models = useWorkspaceTextModels('workspace')
  return <><button onClick={models.refetchModels}>Refresh</button>
    <span>{models.groups.flatMap(group => group.models).map(model => model.id).join(',')}</span>
    {models.modelError && <span role="alert">Refresh failed</span>}</>
}

it('only reads the saved directory on mount and performs live discovery on explicit refresh', async () => {
  renderWithProviders(<Probe />)
  await waitFor(() => expect(discoverProviderModels).toHaveBeenCalledExactlyOnceWith('saved', { cachedOnly: true }))
  await screen.findByText('model')
  fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
  await waitFor(() => expect(discoverProviderModels).toHaveBeenLastCalledWith('saved'))
  expect(discoverProviderModels).toHaveBeenCalledTimes(2)
})

it('keeps saved choices and reports a failed manual refresh without retrying', async () => {
  renderWithProviders(<Probe />)
  await waitFor(() => expect(discoverProviderModels).toHaveBeenCalledOnce())
  await screen.findByText('model')
  vi.mocked(discoverProviderModels).mockRejectedValue(new Error('upstream unavailable'))
  fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
  await screen.findByRole('alert')
  expect(screen.getByText('model')).toBeInTheDocument()
  expect(discoverProviderModels).toHaveBeenCalledTimes(2)
})
