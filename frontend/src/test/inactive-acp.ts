import { vi } from 'vitest'

// Ordinary chat suites keep the real ACP hook, but have no configured agents
// or session binding. Do not let their catch-all API mocks return [] as a
// binding when the chat page adds ACP queries. ACP suites mock their own API.
vi.mock('@/api/acp', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/api/acp')>(),
  listACPAgents: async () => [],
  getACPSessionBinding: async () => null,
}))
