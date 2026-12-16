import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { Eye, Pencil } from 'lucide-react'
import { ApiError } from '@/api/client'
import { readNativeText, saveNativeText } from '@/api/desktop-files'
import { Button } from '@/components/ui/button'
import { tx, useI18n } from '@/lib/i18n'
import { toast } from '@/lib/notifications'

interface EditorState {
  content: string
  status: 'loading' | 'pending' | 'saving' | 'saved' | 'error'
  error?: string
}

function errorMessage(error: unknown) {
  if (error instanceof ApiError) {
    switch (error.code) {
      case 'native_code_changed':
        return tx('磁盘上的文件已变更，自动保存已暂停。请先复制你的修改再重新载入。', 'The file changed on disk. Copy your changes before reloading.')
      case 'native_code_encoding':
        return tx('仅支持编辑 UTF-8 文本文件。', 'Only UTF-8 text files can be edited.')
      case 'native_code_too_large':
      case 'native_file_too_large':
      case 'native_io_request_limit':
        return tx('编辑内容超过 1 MiB。', 'Editing is limited to 1 MiB.')
    }
  }
  return tx('读写失败，请检查文件是否存在及读写权限。', 'Check that the file exists and is writable.')
}

// A preview tab unmounts on navigation. Keep the writer alive until the last edit reaches disk.
const drafts = new Map<string, NativeDraft>()

class NativeDraft {
  state: EditorState = {content: '', status: 'loading'}
  private listeners = new Set<() => void>()
  private timer?: number
  private saving?: Promise<boolean>
  private savedText = ''
  private sha256 = ''

  private readonly key: string
  private readonly scope: string
  private readonly path: string
  private readonly onSaved: () => void

  constructor(key: string, scope: string, path: string, onSaved: () => void) {
    this.key = key
    this.scope = scope
    this.path = path
    this.onSaved = onSaved
  }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }
  snapshot = () => this.state

  private emit(state: EditorState) {
    this.state = state
    this.listeners.forEach(listener => listener())
  }

  get loaded() { return Boolean(this.sha256) }

  async load() {
    this.emit({...this.state, status: 'loading'})
    try {
      const file = await readNativeText(this.scope, this.path)
      this.sha256 = file.sha256
      this.savedText = file.content.replace(/\r\n?/g, '\n')
      if (drafts.get(this.key) === this) drafts.delete(this.key)
      this.emit({content: this.savedText, status: 'saved'})
    } catch (error) {
      this.emit({...this.state, status: 'error', error: errorMessage(error)})
    }
  }

  change(content: string) {
    drafts.set(this.key, this)
    this.emit({content, status: 'pending'})
    window.clearTimeout(this.timer)
    this.timer = window.setTimeout(() => void this.flush(), 400)
  }

  flush(): Promise<boolean> {
    window.clearTimeout(this.timer)
    if (this.saving) return this.saving
    if (this.state.status === 'loading') return Promise.resolve(false)
    if (!this.loaded) return Promise.resolve(true)
    this.saving = this.saveChanges().finally(() => { this.saving = undefined })
    return this.saving
  }

  private async saveChanges() {
    try {
      while (this.state.content !== this.savedText) {
        const content = this.state.content
        this.emit({content, status: 'saving'})
        const result = await saveNativeText(this.scope, this.path, this.sha256, content)
        this.sha256 = result.sha256
        this.savedText = content
        this.onSaved()
      }
      if (drafts.get(this.key) === this) drafts.delete(this.key)
      this.emit({content: this.savedText, status: 'saved'})
      return true
    } catch (error) {
      const message = errorMessage(error)
      this.emit({...this.state, status: 'error', error: message})
      if (!this.listeners.size) toast.error(`${this.path} · ${message}`)
      return false
    }
  }
}

export function NativeTextEditor({workspaceId, scope, path, children}: {
  workspaceId: string; scope: string; path: string; children: ReactNode
}) {
  useI18n()
  const client = useQueryClient()
  const key = JSON.stringify([workspaceId, scope, path])
  const [draft] = useState(() => drafts.get(key) ?? new NativeDraft(key, scope, path, () => {
    // A save atomically replaces the file. Stale directory rows carry the old file identity.
    const sessions = ['workspaces', workspaceId, 'sessions']
    client.removeQueries({queryKey: sessions, type: 'inactive', predicate: query => query.queryKey[4] === 'native-directory'})
    void client.invalidateQueries({queryKey: sessions, predicate: query => query.queryKey[4] === 'native-directory' ||
      (query.queryKey[3] === scope && query.queryKey[4] === 'file-preview')})
  }))
  const state = useSyncExternalStore(draft.subscribe, draft.snapshot)
  const [editing, setEditing] = useState(() => drafts.has(key))
  const [confirmReload, setConfirmReload] = useState(false)
  const loaded = draft.loaded
  const area = useRef<HTMLTextAreaElement>(null)
  useEffect(() => {
    if (editing && loaded) area.current?.focus()
  }, [editing, loaded])
  useEffect(() => () => {
    if (draft.state.status === 'pending') void draft.flush()
  }, [draft])

  async function preview() {
    if (!editing || state.status === 'loading') return
    if (draft.loaded && !(await draft.flush())) return
    setEditing(false)
    setConfirmReload(false)
  }
  const status = state.status === 'saved' ? tx('已保存', 'Saved')
    : state.status === 'loading' ? tx('读取中…', 'Loading…')
    : state.status === 'error' ? tx('未保存', 'Unsaved') : tx('保存中…', 'Saving…')
  return <div className="native-text-editor">
    <div className="native-text-editor__bar">
      <div className="native-text-editor__modes" role="group" aria-label={tx('文件模式', 'File mode')}>
        <button type="button" aria-pressed={!editing} onClick={() => void preview()}><Eye/>{tx('预览', 'Preview')}</button>
        <button type="button" aria-pressed={editing} onClick={() => {
          if (editing) return
          setEditing(true)
          void draft.load()
        }}><Pencil/>{tx('编辑', 'Edit')}</button>
      </div>
      {editing && <small aria-live="polite">{status}</small>}
    </div>
    {!editing ? children : <>
      {state.status === 'error' && <div role="alert" className="native-text-editor__error">
        <span>{state.error}</span>
        <div className="mt-1 flex flex-wrap gap-1">
          {!confirmReload && <Button size="xs" variant="outline" onClick={() => void (draft.loaded ? draft.flush() : draft.load())}>{tx('重试', 'Retry')}</Button>}
          {draft.loaded && <Button size="xs" variant="outline" onClick={() => {
            if (!confirmReload) { setConfirmReload(true); return }
            setConfirmReload(false)
            void draft.load()
          }}>{confirmReload ? tx('丢弃修改并重新载入', 'Discard changes and reload') : tx('重新载入', 'Reload')}</Button>}
          {confirmReload && <Button size="xs" variant="ghost" onClick={() => setConfirmReload(false)}>{tx('取消', 'Cancel')}</Button>}
        </div>
      </div>}
      {draft.loaded && <textarea ref={area} aria-label={tx('编辑文件内容', 'Edit file contents')} disabled={state.status === 'loading'}
        spellCheck={false} value={state.content} onChange={event => { setConfirmReload(false); draft.change(event.target.value) }}
        onBlur={() => { if (state.status === 'pending') void draft.flush() }}
        onKeyDown={event => {
          if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
            event.preventDefault()
            void draft.flush()
          }
        }}/>}
    </>}
  </div>
}
