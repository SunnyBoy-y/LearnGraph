import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// Hold disk reads independently of synchronous localStorage, as on a cold WebView.
function delayedDatabase() {
  const reads: Array<{ result?: unknown; onsuccess?: () => void }> = []
  const disk = new Map<string, unknown>()
  vi.stubGlobal('indexedDB', { open: () => {
    const request = { result: { transaction: () => ({ objectStore: () => ({
      get: () => { const read = {}; reads.push(read); return read },
      put: (value: unknown, key: string) => disk.set(key, structuredClone(value)),
    }) }) }, onsuccess: undefined as undefined | (() => void) }
    queueMicrotask(() => request.onsuccess?.())
    return request
  } })
  return { reads, disk }
}

beforeEach(() => vi.resetModules())
afterEach(() => vi.unstubAllGlobals())

describe('composer restoration after a refresh during a reply', () => {
  it('does not restore sent text from IndexedDB over the synchronous cleared draft', async () => {
    const { reads } = delayedDatabase()
    const owner = 'refresh:accepted'
    localStorage.setItem('lg:composer-state:v2:' + owner, JSON.stringify({
      version: 2, updatedAt: 200, fields: { text: '', longPaste: null, pendingFiles: [], stickers: [] },
    }))
    const { readComposerField } = await import('./composer-session-state')
    expect(readComposerField(owner, 'text', '')).toBe('')
    await vi.waitFor(() => expect(reads).toHaveLength(1))
    reads[0].result = { updatedAt: 200, fields: { text: '已经发送的问题', longPaste: '已发送的长文本', pendingFiles: [{ id: 'sent' }], stickers: [{ id: 'sent' }] } }
    reads[0].onsuccess?.()
    expect(readComposerField(owner, 'text', '')).toBe('')
    expect(readComposerField(owner, 'longPaste', null)).toBeNull()
    expect(readComposerField(owner, 'pendingFiles', [])).toEqual([])
    expect(readComposerField(owner, 'stickers', [])).toEqual([])
  })

  it('preserves the next draft during promotion and ignores a late disk read', async () => {
    const { reads } = delayedDatabase()
    vi.spyOn(Date, 'now').mockReturnValue(1000)
    const { readComposerField, writeComposerField, promoteComposerScope } = await import('./composer-session-state')
    const source = 'refresh:new', target = 'refresh:session'
    writeComposerField(source, 'text', '下一条尚未发送的问题', '')
    readComposerField(target, 'text', '')
    await vi.waitFor(() => expect(reads).toHaveLength(2))
    promoteComposerScope(source, target, 'session')
    expect(JSON.parse(localStorage.getItem('lg:composer-state:v2:' + target)!).updatedAt).toBeGreaterThan(1000)
    reads[1].result = { updatedAt: 1, fields: { text: '已经发送的问题' } }
    reads[1].onsuccess?.()
    expect(readComposerField(target, 'text', '')).toBe('下一条尚未发送的问题')
    reads[0].result = { updatedAt: 1000, fields: { text: '已经发送的问题' } }
    reads[0].onsuccess?.()
    expect(readComposerField(source, 'text', '')).toBe('')
  })

  it('does not bring back submitted local attachments from an older disk snapshot', async () => {
    const { reads } = delayedDatabase()
    const owner = 'refresh:cleared-files'
    localStorage.setItem('lg:composer-state:v2:' + owner, JSON.stringify({
      version: 2, updatedAt: 200, fields: { text: '', files: [] },
    }))
    const { readComposerField } = await import('./composer-session-state')
    expect(readComposerField(owner, 'files', [])).toEqual([])
    await vi.waitFor(() => expect(reads).toHaveLength(1))
    reads[0].result = { updatedAt: 200, fields: { files: [{ type: 'file', filename: 'sent.txt', url: 'https://example.com/sent.txt' }] } }
    reads[0].onsuccess?.()
    expect(readComposerField(owner, 'files', [])).toEqual([])
  })

  it('restores binary attachments and queued turns alongside the authoritative text', async () => {
    const { reads } = delayedDatabase()
    const owner = 'refresh:pending-files'
    localStorage.setItem('lg:composer-state:v2:' + owner, JSON.stringify({
      version: 2, updatedAt: 200, fields: { text: '下一条草稿', files: [{ type: 'file', filename: 'pending.txt', localFileMissing: true }] },
    }))
    const { readComposerField } = await import('./composer-session-state')
    expect(readComposerField(owner, 'text', '')).toBe('下一条草稿')
    await vi.waitFor(() => expect(reads).toHaveLength(1))
    const file = new File(['pending bytes'], 'pending.txt', { type: 'text/plain' })
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:revived')
    const attachment = { type: 'file', filename: file.name, localFile: file }
    reads[0].result = { updatedAt: 200, fields: { text: '旧文字', files: [attachment], queue: [{ id: 'queued', saving: true, files: [attachment] }] } }
    reads[0].onsuccess?.()
    expect(readComposerField(owner, 'text', '')).toBe('下一条草稿')
    expect(readComposerField<Array<{ localFile: File }>>(owner, 'files', [])[0].localFile).toBe(file)
    expect(readComposerField(owner, 'queue', [])).toEqual([{ id: 'queued', saving: false, files: [{ ...attachment, url: 'blob:revived' }] }])
  })

  it('still restores the complete draft when synchronous storage is unavailable', async () => {
    const { reads } = delayedDatabase()
    const { readComposerField } = await import('./composer-session-state')
    expect(readComposerField('refresh:idb-only', 'text', '')).toBe('')
    await vi.waitFor(() => expect(reads).toHaveLength(1))
    reads[0].result = { updatedAt: 100, fields: { text: '尚未发送的草稿' } }
    reads[0].onsuccess?.()
    expect(readComposerField('refresh:idb-only', 'text', '')).toBe('尚未发送的草稿')
  })
})
