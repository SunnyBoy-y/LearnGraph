import { describe, expect, it } from 'vitest'
import { buildACPComposerRequest } from './acp-composer-request'

describe('ACP composer input', () => {
  it('includes pasted text in the persisted prompt instead of dropping it', () => {
    expect(buildACPComposerRequest({ text: '  总结这段文字  ', longPaste: '完整的粘贴内容' }))
      .toEqual({ ok: true, content: '总结这段文字\n\n完整的粘贴内容' })
  })
  it('accepts pasted text without a separate message', () => {
    expect(buildACPComposerRequest({ text: '', longPaste: '只发送粘贴文本' }))
      .toEqual({ ok: true, content: '只发送粘贴文本' })
  })
  it('preserves indentation and trailing newlines in pasted source text', () => {
    const pasted = '    indented_code()\n\n'
    expect(buildACPComposerRequest({ text: '', longPaste: pasted }))
      .toEqual({ ok: true, content: pasted })
  })
  it.each([
    { fileCount: 1 },
    { stickerCount: 1 },
    { generationMode: 'image' },
  ])('rejects unsupported input before the caller clears its draft: %o', (extra) => {
    const input = { text: '请看附件', longPaste: '保留的长文本', ...extra }
    const before = structuredClone(input)
    const result = buildACPComposerRequest(input)
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.message).toContain('草稿已保留')
    expect(input).toEqual(before)
  })
  it('rejects oversized pasted content without truncation', () => {
    expect(buildACPComposerRequest({ text: '问题', longPaste: 'a'.repeat(100_000) }).ok).toBe(false)
  })
  it('does not manufacture a prompt for empty input', () => {
    expect(buildACPComposerRequest({ text: '  ', longPaste: '\n' }).ok).toBe(false)
  })
})
