import { authStore } from '@/api/auth-store'
import { ApiError } from '@/api/client'
import { abortFileChunks, completeFileChunks, getFile, stageFileChunks, uploadFile } from '@/api/files'
import type { ChunkUploadSession } from '@/api/files'
import { isImageNameOrMime } from '@/lib/chat-attachment-policy'
import { compressChatImage } from '@/lib/chat-image-upload'
import { hashFileSha256 } from '@/lib/file-hash'
import { tx } from '@/lib/i18n'
import type { FileRecord } from '@/types/files'

type ImageDraft = {
  owner: string
  controller: AbortController
  uploadId?: string
  prepared: Promise<{ file: File; session: ChunkUploadSession | null; refused?: ApiError }>
  sending?: Promise<FileRecord>
}

// The composer and its queued snapshot share the original File, including on
// session switches. Do not put promises, tokens or server handles into IndexedDB.
const drafts = new WeakMap<File, ImageDraft>()
let decoding = Promise.resolve()
const editLimit = 50 * 1024 * 1024

function owner(workspaceId: string) {
  const session = authStore.getSession()
  return session?.workspaceId === workspaceId ? `${workspaceId}:${session.userId ?? ''}` : ''
}

function options(workspaceId: string) {
  return { headers: { 'X-Workspace-ID': workspaceId } }
}

function checkOwner(workspaceId: string, draft: ImageDraft) {
  if (!draft.owner || draft.owner !== owner(workspaceId) || draft.controller.signal.aborted) {
    throw new DOMException('Attachment no longer active', 'AbortError')
  }
}

function discard(workspaceId: string, draft: ImageDraft) {
  const id = draft.uploadId
  draft.uploadId = undefined
  if (id && draft.owner === owner(workspaceId)) {
    void abortFileChunks(id, options(workspaceId)).catch(() => { /* Server expiry covers offline clients. */ })
  }
}

function start(workspaceId: string, original: File, editing: boolean) {
  const current = drafts.get(original)
  const identity = owner(workspaceId)
  if (current && current.owner === identity) return current
  const controller = new AbortController()
  const { signal } = controller
  // Serial decoding bounds the peak canvas/bitmap memory for a multi-photo paste.
  const compressed = decoding.then(() => signal.aborted ? original : compressChatImage(original, signal))
  decoding = compressed.then(() => undefined, () => undefined)
  const draft: ImageDraft = {
    controller, owner: identity,
    prepared: compressed.catch(() => original).then(async file => {
      if (file.size === 0 || (editing && file.size > editLimit)) return { file, session: null }
      try {
        const sha256 = await hashFileSha256(file).catch(() => null)
        checkOwner(workspaceId, draft)
        const session = await stageFileChunks(file, { source: 'chat_attachment', signal, ...options(workspaceId) }, {
          sha256, onStart: id => { draft.uploadId = id }, checkOwner: () => checkOwner(workspaceId, draft),
        })
        checkOwner(workspaceId, draft)
        return { file, session }
      } catch (error) {
        discard(workspaceId, draft)
        if (error instanceof ApiError && [401, 403, 413, 415, 429].includes(error.status)) {
          return { file, session: null, refused: error }
        }
        return { file, session: null }
      }
    }),
  }
  drafts.set(original, draft)
  return draft
}

export function preuploadChatImage(workspaceId: string, file: File, editing: boolean) {
  if (owner(workspaceId) && isImageNameOrMime(file.name, file.type)) start(workspaceId, file, editing)
}

export function cancelChatImage(workspaceId: string, file: File) {
  const draft = drafts.get(file)
  if (!draft || draft.sending || draft.owner !== owner(workspaceId)) return
  drafts.delete(file)
  draft.controller.abort()
  discard(workspaceId, draft)
}

async function publish(workspaceId: string, draft: ImageDraft, editing: boolean) {
  const { file, session, refused } = await draft.prepared
  checkOwner(workspaceId, draft)
  if (!file.size) throw new Error(tx('没有读到图片内容，已保留草稿。', 'No image bytes were received. Draft kept.'))
  if (refused?.code === 'workspace_storage_quota_exceeded') {
    throw new Error(tx('工作区剩余空间不足，已保留草稿。释放空间后可直接重发。', 'Not enough workspace storage. Draft kept; retry after freeing space.'))
  }
  if (refused?.status === 413) {
    throw new Error(tx('已尝试压缩，但图片仍超出当前上传上限。草稿已保留。', 'The image still exceeds the upload limit. Draft kept.'))
  }
  if (refused) throw refused
  if (editing && file.size > editLimit) {
    throw new Error(tx('自动压缩后参考图仍超过 50 MiB，已保留草稿。', 'The reference image still exceeds 50 MiB after compression. Draft kept.'))
  }
  if (session) {
    try {
      if (session.existing_file) return await getFile(session.existing_file.id, options(workspaceId))
      return await completeFileChunks(session, options(workspaceId))
    } catch (error) {
      if (!(error instanceof ApiError) || (error.status !== 404 && error.code !== 'upload_checksum_mismatch')) throw error
      // Expired staging or a library file deleted while composing: the local
      // draft is authoritative and can be sent without another selection.
      checkOwner(workspaceId, draft)
    }
  }
  return uploadFile(file, { source: 'chat_attachment', ...options(workspaceId) })
}

export function sendChatImage(workspaceId: string, file: File, editing: boolean) {
  const draft = start(workspaceId, file, editing)
  draft.sending ??= publish(workspaceId, draft, editing).catch(error => {
    discard(workspaceId, draft)
    if (drafts.get(file) === draft) drafts.delete(file)
    throw error
  })
  return draft.sending
}
