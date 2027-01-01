import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '@/api/client'
import { sendChatMedia } from './chat-media-upload'

const fakes = vi.hoisted(() => ({ session: vi.fn(), compress: vi.fn(), upload: vi.fn() }))
vi.mock('@/api/auth-store', () => ({ authStore: { getSession: fakes.session } }))
vi.mock('@/api/files', () => ({ uploadFile: fakes.upload }))
vi.mock('@/lib/chat-media-compression', () => ({ compressChatMedia: fakes.compress }))

const source = new File(['0123456789'], 'lecture.mp4', { type: 'video/mp4' })
const smaller = new File(['123'], 'lecture.mp4', { type: 'video/mp4' })
const tooLarge = (code = 'file_too_large', max_bytes = 5) => new ApiError({
  status: 413, code, message: code, details: { max_bytes }, method: 'POST', url: '/files/uploads/init',
})

describe('oversized chat uploads', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    fakes.session.mockReturnValue({ workspaceId: 'ws', userId: 'actor' })
    fakes.compress.mockResolvedValue(smaller)
  })
  it('uses the actual server limit once, preserving workspace and original file', async () => {
    const close = vi.fn()
    fakes.upload.mockRejectedValueOnce(tooLarge()).mockResolvedValueOnce({ id: 'copy' })
    expect(await sendChatMedia('ws', source, () => close)).toEqual({ id: 'copy' })
    expect(fakes.compress).toHaveBeenCalledWith(source, 5)
    expect(fakes.upload).toHaveBeenLastCalledWith(smaller, {
      source: 'chat_attachment', headers: { 'X-Workspace-ID': 'ws' }, forceChunked: true,
    })
    expect(close).toHaveBeenCalledOnce()
    expect(source.size).toBe(10)
  })
  it('never loops when the second request also fails', async () => {
    fakes.upload.mockRejectedValue(tooLarge())
    await expect(sendChatMedia('ws', source, () => vi.fn())).rejects.toMatchObject({ status: 413 })
    expect(fakes.upload).toHaveBeenCalledTimes(2)
  })
  it.each([tooLarge('workspace_storage_quota_exceeded'), tooLarge('forbidden'), tooLarge('file_too_large', 20), new Error('network')])(
    'does not transcode for unrelated failures', async error => {
      fakes.upload.mockRejectedValueOnce(error)
      await expect(sendChatMedia('ws', source, () => vi.fn())).rejects.toBe(error)
      expect(fakes.compress).not.toHaveBeenCalled()
      expect(fakes.upload).toHaveBeenCalledOnce()
    },
  )
  it('does not send the copy to a different workspace after encoding', async () => {
    fakes.upload.mockRejectedValueOnce(tooLarge())
    fakes.compress.mockImplementationOnce(() => {
      fakes.session.mockReturnValue({ workspaceId: 'other', userId: 'actor' })
      return smaller
    })
    await expect(sendChatMedia('ws', source, () => vi.fn())).rejects.toMatchObject({ name: 'AbortError' })
    expect(fakes.upload).toHaveBeenCalledOnce()
  })
})
