import { afterEach, describe, expect, it, vi } from 'vitest'
import { ApiClient, apiClient } from './client'
import { discoverProviderModels } from './providers'

afterEach(() => vi.restoreAllMocks())

describe('provider model discovery', () => {
  it('reads saved model directories for passive model selectors', async () => {
    const result = { provider_id: 'saved', status: 'cached', models: [] }
    const get = vi.spyOn(apiClient, 'get').mockResolvedValue(result)
    await expect(discoverProviderModels('saved', { cachedOnly: true })).resolves.toEqual(result)
    expect(get).toHaveBeenCalledExactlyOnceWith('/providers/saved/models', {
      noRetry: true, query: { cached_only: true },
    })
  })

  it.each([502, 504])('sends one request when explicit discovery fails with %s', async (status) => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response(
      JSON.stringify({ error: { code: 'provider_http_error', message: 'upstream unavailable' } }),
      { status, headers: { 'Content-Type': 'application/json' } },
    ))
    const client = new ApiClient({ fetch: fetcher, accessToken: () => null, workspaceId: () => null })
    const get = vi.spyOn(apiClient, 'get').mockImplementation(client.get.bind(client))
    await expect(discoverProviderModels('offline')).rejects.toMatchObject({ status })
    expect(get).toHaveBeenCalledWith('/providers/offline/models', { noRetry: true, query: undefined })
    expect(fetcher).toHaveBeenCalledTimes(1)
  })
})
