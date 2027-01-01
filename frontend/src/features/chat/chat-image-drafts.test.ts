import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { authStore } from '@/api/auth-store'
import { apiClient, ApiError } from '@/api/client'
import { uploadFile } from '@/api/files'
import { cancelChatImage, preuploadChatImage, sendChatImage } from './chat-image-drafts'

const photo = (contents = 'abc') => new File([contents], 'photo.jpg', { type: 'image/jpeg', lastModified: 1 })
const session = {
  upload_id: 'draft1', filename: 'photo.jpg', chunk_size: 65536, total_size: 3,
  total_chunks: 1, uploaded_chunks: [], already_exists: false, existing_file: null,
}
const stored = { id: 'file1', original_name: 'photo.jpg' }

function transport() {
  const post = vi.spyOn(apiClient, 'post').mockImplementation(async path =>
    path.endsWith('/init') ? session : stored)
  const put = vi.spyOn(apiClient, 'putRaw').mockResolvedValue({})
  const remove = vi.spyOn(apiClient, 'delete').mockResolvedValue({})
  const upload = vi.spyOn(apiClient, 'upload').mockResolvedValue(stored)
  return { post, put, remove, upload }
}

describe('chat image staging', () => {
  beforeEach(() => {
    localStorage.clear()
    authStore.setSession({ workspaceId: 'w', userId: 'u', accessToken: 'test' })
  })
  afterEach(() => {
    vi.restoreAllMocks()
    authStore.clear()
  })

  it('starts before send, joins a pending upload and publishes exactly once', async () => {
    const { post, put, upload, remove } = transport()
    let resume!: () => void
    put.mockImplementationOnce(() => new Promise<void>(resolve => { resume = resolve }))
    const file = photo()
    preuploadChatImage('w', file, false)
    preuploadChatImage('w', file, false)
    await vi.waitFor(() => expect(put).toHaveBeenCalledTimes(1))
    expect(post.mock.calls.map(args => args[0])).toEqual(['/files/uploads/init'])
    expect(post.mock.calls[0][1]).toMatchObject({ source: 'chat_attachment', total_size: 3 })
    const sent = sendChatImage('w', file, false)
    expect(sendChatImage('w', file, false)).toBe(sent)
    expect(post).toHaveBeenCalledTimes(1)
    resume()
    expect(await sent).toEqual(stored)
    cancelChatImage('w', file)
    expect(remove).not.toHaveBeenCalled()
    expect(post.mock.calls.map(args => args[0])).toEqual(['/files/uploads/init', '/files/uploads/draft1/complete'])
    expect(upload).not.toHaveBeenCalled()
  })

  it('never joins different files with colliding name, timestamp and size', async () => {
    const { post, put } = transport()
    post.mockResolvedValueOnce(session).mockResolvedValueOnce({ ...session, upload_id: 'draft2' })
    const a = photo(), b = photo('xyz')
    preuploadChatImage('w', a, false)
    preuploadChatImage('w', b, false)
    await vi.waitFor(() => expect(put).toHaveBeenCalledTimes(2))
    expect(new Set(put.mock.calls.map(args => args[0]))).toEqual(new Set(['/files/uploads/draft1/chunks/0', '/files/uploads/draft2/chunks/0']))
    expect(Object.keys(localStorage).some(key => key.includes('chunk-upload'))).toBe(false)
  })

  it('aborts a pending PUT and discards only its temporary ID', async () => {
    const { remove, post, put } = transport()
    put.mockImplementationOnce((_path, _body, options) => new Promise((_resolve, reject) => {
      options?.signal?.addEventListener('abort', () => reject(options.signal?.reason))
    }))
    const file = photo()
    preuploadChatImage('w', file, false)
    await vi.waitFor(() => expect(put).toHaveBeenCalledTimes(1))
    cancelChatImage('w', file)
    expect(put.mock.calls[0][2]?.signal?.aborted).toBe(true)
    expect(remove.mock.calls.map(args => args[0])).toEqual(['/files/uploads/draft1'])
    expect(post).toHaveBeenCalledTimes(1)
  })

  it('recovers from expired staging using the local file and no extra user action', async () => {
    const { post, upload } = transport()
    post.mockResolvedValueOnce(session).mockRejectedValueOnce(new ApiError({
      status: 404, code: 'upload_session_not_found', message: 'expired', method: 'POST', url: '',
    }))
    const file = photo()
    preuploadChatImage('w', file, false)
    expect(await sendChatImage('w', file, false)).toEqual(stored)
    expect(upload).toHaveBeenCalledTimes(1)
    expect((upload.mock.calls[0][1] as FormData).get('file')).toBe(file)
  })

  it('reuses existing content without ever deleting a library record', async () => {
    const { post, put, remove } = transport()
    post.mockResolvedValue({ ...session, upload_id: '', already_exists: true, existing_file: stored })
    const read = vi.spyOn(apiClient, 'get').mockResolvedValue(stored)
    const file = photo()
    preuploadChatImage('w', file, false)
    expect(await sendChatImage('w', file, false)).toEqual(stored)
    expect(read.mock.calls[0][0]).toBe('/files/file1')
    const other = photo()
    preuploadChatImage('w', other, false)
    await vi.waitFor(() => expect(post).toHaveBeenCalledTimes(2))
    cancelChatImage('w', other)
    expect(put).not.toHaveBeenCalled()
    expect(remove).not.toHaveBeenCalled()
  })

  it('does not hide a persistent failure and can retry the same selected File', async () => {
    const { post, upload } = transport()
    post.mockRejectedValueOnce(new Error('offline'))
    upload.mockRejectedValueOnce(new Error('still offline'))
    const file = photo()
    preuploadChatImage('w', file, false)
    await expect(sendChatImage('w', file, false)).rejects.toThrow('still offline')
    expect(await sendChatImage('w', file, false)).toEqual(stored)
  })

  it('never falls back to multipart after a quota refusal, then can retry after space is freed', async () => {
    const { post, upload } = transport()
    post.mockRejectedValueOnce(new ApiError({
      status: 413, code: 'workspace_storage_quota_exceeded', message: 'quota', method: 'POST', url: '',
    }))
    const file = photo()
    preuploadChatImage('w', file, false)
    await expect(sendChatImage('w', file, false)).rejects.toThrow(/空间不足|storage/)
    expect(upload).not.toHaveBeenCalled()
    expect(await sendChatImage('w', file, false)).toEqual(stored)
  })

  it('does not stage documents, inactive workspaces or send after a workspace change', async () => {
    const { post, put } = transport()
    preuploadChatImage('w', new File(['x'], 'notes.txt'), false)
    preuploadChatImage('other', photo(), false)
    const file = photo()
    preuploadChatImage('w', file, false)
    authStore.setWorkspaceId('other')
    await expect(sendChatImage('w', file, false)).rejects.toMatchObject({ name: 'AbortError' })
    expect(post).not.toHaveBeenCalled()
    expect(put).not.toHaveBeenCalled()
  })

  it('keeps normal library upload and resume semantics', async () => {
    const { post, put } = transport()
    const progress = vi.fn()
    expect(await uploadFile(photo(), { source: 'library_upload', forceChunked: true, onProgress: progress })).toEqual(stored)
    expect(post.mock.calls[0][1]).toMatchObject({ source: 'library_upload' })
    expect(put).toHaveBeenCalledTimes(1)
    expect(progress).toHaveBeenLastCalledWith(expect.objectContaining({ percent: 100, resumed: false }))
    expect(Object.keys(localStorage).some(key => key.includes('chunk-upload'))).toBe(false)
  })
})
