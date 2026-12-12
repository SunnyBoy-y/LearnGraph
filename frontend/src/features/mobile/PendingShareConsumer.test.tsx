import { act, cleanup, render, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MemoryRouter, useLocation } from 'react-router-dom'
import { PendingShareConsumer, PREFILL_COMPOSER_APPLIED_EVENT, PREFILL_COMPOSER_EVENT, PREFILL_COMPOSER_READY_EVENT, SHARE_INBOX_EVENT, type SharedComposerPayload } from './PendingShareConsumer'
import type { NativeShareInboxItem } from '@/lib/native-bridge'

const mocks = vi.hoisted(() => ({ upload: vi.fn(), error: vi.fn() }))
vi.mock('@/api/files', () => ({ uploadFile: mocks.upload }))
vi.mock('@/features/auth/auth-context-value', () => ({ useAuth: () => ({ workspaceId: 'ws' }) }))
vi.mock('@/lib/notifications', () => ({ toast: { error: mocks.error } }))

const inbox = new Map<string, NativeShareInboxItem>()
const clear = vi.fn((id: string) => inbox.delete(id))
const read = vi.fn(() => 'data:text/plain;base64,aGVsbG8=')
const deliveries: SharedComposerPayload[] = []
const receive = (event: Event) => { deliveries.push((event as CustomEvent<SharedComposerPayload>).detail) }
const text = (id: string): NativeShareInboxItem => ({ id, kind: 'text', text: id, imagePath: '', mime: 'text/plain', source: '' })
const file = (id: string): NativeShareInboxItem => ({ ...text(id), kind: 'file', name: `${id}.txt` })
function Location() { return <output data-testid="path">{useLocation().pathname}</output> }
function mount() { return render(<MemoryRouter initialEntries={['/w/ws/chat/existing']}><PendingShareConsumer /><Location /></MemoryRouter>) }
async function acknowledge() {
  await act(async () => { window.dispatchEvent(new CustomEvent(PREFILL_COMPOSER_APPLIED_EVENT, { detail: deliveries.at(-1)!.deliveryId })) })
}

beforeEach(() => {
  vi.clearAllMocks()
  inbox.clear()
  deliveries.length = 0
  read.mockReturnValue('data:text/plain;base64,aGVsbG8=')
  mocks.upload.mockResolvedValue({ id: 'uploaded-file' })
  Object.assign(window, { LearnGraphNative: {
    getInboxItems: () => JSON.stringify([...inbox.values()]),
    getInboxFileDataUrl: read, clearInboxItem: clear,
  } })
  window.addEventListener(PREFILL_COMPOSER_EVENT, receive)
})
afterEach(() => { cleanup(); vi.unstubAllGlobals(); window.removeEventListener(PREFILL_COMPOSER_EVENT, receive); Reflect.deleteProperty(window, 'LearnGraphNative') })

describe('pending Android shares', () => {
  it('delivers shares when randomUUID is unavailable on an HTTP origin', async () => {
    const getRandomValues = globalThis.crypto.getRandomValues.bind(globalThis.crypto)
    vi.stubGlobal('crypto', { getRandomValues })
    inbox.set('http-share', text('http-share'))
    mount()
    await waitFor(() => expect(deliveries.length).toBeGreaterThan(0))
    expect(deliveries[0].deliveryId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    await acknowledge()
    expect(inbox.size).toBe(0)
  })
  it('keeps text until the destination composer acknowledges it', async () => {
    inbox.set('hello', text('hello'))
    const view = mount()
    await waitFor(() => expect(deliveries.length).toBeGreaterThan(0))
    expect(view.getByTestId('path').textContent).toBe('/w/ws/chat/new')
    expect(deliveries[0].text).toBe('hello')
    expect(clear).not.toHaveBeenCalled()
    await acknowledge()
    expect(clear).toHaveBeenCalledExactlyOnceWith('hello')
  })

  it('uploads a file and only clears its own acknowledged item', async () => {
    inbox.set('file', file('file'))
    mount()
    await waitFor(() => expect(deliveries.length).toBeGreaterThan(0))
    inbox.set('later', text('later'))
    expect(mocks.upload.mock.calls[0][0]).toMatchObject({ name: 'file.txt', type: 'text/plain' })
    expect(deliveries[0].files).toEqual([{ id: 'uploaded-file' }])
    await acknowledge()
    expect(inbox.has('later')).toBe(true)
    expect(inbox.has('file')).toBe(false)
  })

  it('retains unreadable files and shows an error', async () => {
    inbox.set('file', file('file'))
    read.mockReturnValue('')
    mount()
    await waitFor(() => expect(mocks.error).toHaveBeenCalledOnce())
    expect(inbox.has('file')).toBe(true)
    expect(mocks.upload).not.toHaveBeenCalled()
    expect(clear).not.toHaveBeenCalled()
  })

  it('retains failed uploads and retries when the app returns to the foreground', async () => {
    inbox.set('file', file('file'))
    mocks.upload.mockRejectedValueOnce(new Error('offline'))
    mount()
    await waitFor(() => expect(mocks.error).toHaveBeenCalledOnce())
    expect(clear).not.toHaveBeenCalled()
    act(() => window.dispatchEvent(new Event('focus')))
    await waitFor(() => expect(deliveries.length).toBeGreaterThan(0))
    await acknowledge()
    expect(mocks.upload).toHaveBeenCalledTimes(2)
    expect(inbox.size).toBe(0)
  })

  it('consumes a second share without remounting the page', async () => {
    inbox.set('first', text('first'))
    mount()
    await waitFor(() => expect(deliveries.length).toBeGreaterThan(0))
    await acknowledge()
    inbox.set('second', text('second'))
    act(() => window.dispatchEvent(new Event(SHARE_INBOX_EVENT)))
    await waitFor(() => expect(deliveries.at(-1)?.text).toBe('second'))
    await acknowledge()
    expect(inbox.size).toBe(0)
  })

  it('redelivers the same batch to a slowly mounted composer instead of dropping it', async () => {
    inbox.set('hello', text('hello'))
    mount()
    await waitFor(() => expect(deliveries.length).toBeGreaterThan(0))
    const id = deliveries[0].deliveryId
    act(() => window.dispatchEvent(new Event(PREFILL_COMPOSER_READY_EVENT)))
    expect(deliveries.at(-1)?.deliveryId).toBe(id)
    expect(clear).not.toHaveBeenCalled()
    await acknowledge()
  })

  it('ignores acknowledgements for another batch', async () => {
    inbox.set('hello', text('hello'))
    mount()
    await waitFor(() => expect(deliveries.length).toBeGreaterThan(0))
    act(() => window.dispatchEvent(new CustomEvent(PREFILL_COMPOSER_APPLIED_EVENT, { detail: 'another-batch' })))
    expect(clear).not.toHaveBeenCalled()
  })

  it('does not upload the same file twice while handling repeated foreground events', async () => {
    inbox.set('file', file('file'))
    let resolve!: (file: { id: string }) => void
    mocks.upload.mockImplementation(() => new Promise((done) => { resolve = done }))
    mount()
    await waitFor(() => expect(mocks.upload).toHaveBeenCalledOnce())
    act(() => { window.dispatchEvent(new Event('focus')); window.dispatchEvent(new Event(SHARE_INBOX_EVENT)) })
    await act(async () => resolve({ id: 'uploaded' }))
    await waitFor(() => expect(deliveries.length).toBeGreaterThan(0))
    expect(mocks.upload).toHaveBeenCalledOnce()
    await acknowledge()
  })

  it('does not discard failed files when successful text is acknowledged', async () => {
    inbox.set('hello', text('hello'))
    inbox.set('broken', file('broken'))
    mocks.upload.mockRejectedValueOnce(new Error('offline'))
    mount()
    await waitFor(() => expect(deliveries.length).toBeGreaterThan(0))
    await acknowledge()
    expect([...inbox.keys()]).toEqual(['broken'])
  })
})
