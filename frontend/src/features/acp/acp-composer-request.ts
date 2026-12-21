import { tx } from '@/lib/i18n'

const MAX_ACP_CONTENT_LENGTH = 100_000

interface ACPComposerInput {
  text: string
  fileCount?: number
  stickerCount?: number
  longPaste?: string | null
  generationMode?: string
}

type ACPComposerRequest =
  | { ok: true; content: string }
  | { ok: false; message: string }

/** Validate before consuming the draft; the ACP composer currently sends text. */
export function buildACPComposerRequest(input: ACPComposerInput): ACPComposerRequest {
  if ((input.fileCount ?? 0) > 0 || (input.stickerCount ?? 0) > 0) {
    return {
      ok: false,
      message: tx(
        'ACP 会话暂不支持发送文件或表情。草稿已保留，请移除附件，或切回 LearnGraph 后发送。',
        'ACP conversations do not yet support files or stickers. Your draft was kept. Remove the attachments or switch to LearnGraph to send them.',
      ),
    }
  }
  if (input.generationMode === 'image') {
    return {
      ok: false,
      message: tx(
        'ACP 会话暂不支持绘图模式。草稿已保留，请切回文字模式或 LearnGraph 后发送。',
        'ACP conversations do not yet support image generation mode. Your draft was kept. Switch to text mode or LearnGraph to send it.',
      ),
    }
  }
  const pastedText = input.longPaste?.trim() ? input.longPaste : undefined
  const content = [input.text.trim(), pastedText].filter(Boolean).join('\n\n')
  if (!content) {
    return { ok: false, message: tx('请输入要发送的文字。', 'Enter a message to send.') }
  }
  if (content.length > MAX_ACP_CONTENT_LENGTH) {
    return {
      ok: false,
      message: tx(
        'ACP 消息不能超过 100,000 个字符。草稿已保留，请缩短粘贴文本后重试。',
        'ACP messages cannot exceed 100,000 characters. Your draft was kept. Shorten the pasted text and retry.',
      ),
    }
  }
  return { ok: true, content }
}
