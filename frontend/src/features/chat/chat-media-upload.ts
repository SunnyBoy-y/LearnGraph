import { authStore } from '@/api/auth-store'
import { ApiError } from '@/api/client'
import { uploadFile } from '@/api/files'
import { isAudioNameOrMime, isSpecialBinaryName, isVideoNameOrMime } from '@/lib/chat-attachment-policy'
import { tx } from '@/lib/i18n'

let encoding = Promise.resolve()

export async function sendChatMedia(workspaceId: string, file: File, onCompress: () => () => void) {
  const session = authStore.getSession()
  const options = { source: 'chat_attachment' as const, headers: { 'X-Workspace-ID': workspaceId } }
  try {
    return await uploadFile(file, options)
  } catch (error) {
    if (!(error instanceof ApiError) || error.status !== 413 || error.code !== 'file_too_large' ||
        isSpecialBinaryName(file.name) || !(isAudioNameOrMime(file.name, file.type) || isVideoNameOrMime(file.name, file.type))) throw error
    const limit = (error.details as { max_bytes?: number } | null)?.max_bytes
    if (!limit || !Number.isSafeInteger(limit) || limit <= 0 || limit >= file.size) throw error
    const checkOwner = () => {
      const current = authStore.getSession()
      if (!session || session.workspaceId !== workspaceId || current?.workspaceId !== workspaceId ||
          current.userId !== session.userId) throw new DOMException('Attachment owner changed', 'AbortError')
    }
    checkOwner()
    const close = onCompress()
    let copy: File
    try {
      const job = encoding.then(async () => {
        checkOwner()
        const { compressChatMedia } = await import('@/lib/chat-media-compression')
        return compressChatMedia(file, limit)
      })
      encoding = job.then(() => undefined, () => undefined)
      copy = await job
    } catch (cause) {
      if (cause instanceof DOMException && cause.name === 'AbortError') throw cause
      throw new Error(tx('当前设备未能在上传限额内生成完整的音视频副本，原文件未更改。',
        'This device could not fit the complete recording within the upload limit. Your original is unchanged.'), { cause })
    } finally {
      close()
    }
    checkOwner()
    return uploadFile(copy, { ...options, forceChunked: true })
  }
}
