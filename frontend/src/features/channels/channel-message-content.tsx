import { MessagePartRenderer } from '@/components/chat/message-part-renderer'
import { MessageHistoryContext } from '@/components/chat/message-history-context'
import { groupPartsForDisplay } from '@/features/chat/chat-message-parts'
import { resolveArtifactMeta } from '@/features/chat/response-composer'
import { parseUISnapshot, type MediaItem } from '@/lib/stream-ui'
import type { ChannelMessageItem } from '@/api/channels'
import type { MessagePart } from '@/types/sessions'
import { ChannelIntelligentUI } from './channel-intelligent-ui'
import { PersistentChannelIntelligentUI } from './channel-intelligent-ui'
import type { CardActionRequest } from 'simple-intelligent-ui'

const OUTPUT_TYPES = new Set([
  'text', 'source_list', 'image', 'sticker', 'attachment', 'chart', 'svg', 'quiz', 'ui',
  'widget', 'component', 'magic_card', 'sandbox', 'sandbox_artifact', 'subapp_artifact',
])

export function channelAnswerParts(message: ChannelMessageItem, includeStreaming = false): MessagePart[] {
  if (message.direction !== 'outbound' || message.sender_role !== 'assistant') return []
  const candidates = (message.rich_parts ?? []).filter((part) =>
    OUTPUT_TYPES.has(part.type) && (part.status === 'completed' || (includeStreaming && part.status === 'streaming')),
  ).map((part, index) => ({ ...part, sequence: Number.isFinite(part.sequence) ? part.sequence : index }))
  return groupPartsForDisplay(candidates).flatMap(segment => segment.kind === 'parts' ? segment.parts : [])
}

export function channelAttachmentParts(message: ChannelMessageItem, answer = channelAnswerParts(message)) {
  const visibleFiles = new Set<string>()
  const addMedia = (media: MediaItem | null | undefined) => {
    if (media?.file_id && media.status === 'ready') visibleFiles.add(media.file_id)
  }
  for (const part of answer) {
    if (part.data?.state === 'removed') continue
    // Only rendered file outputs count. Citation/source metadata is not a preview.
    if (['image', 'attachment', 'svg', 'sandbox', 'sandbox_artifact'].includes(part.type)
      || (part.type === 'magic_card' && resolveArtifactMeta(part, answer).artifactType === 'svg')) {
      if (typeof part.data?.file_id === 'string') visibleFiles.add(part.data.file_id)
    }
    if (part.type !== 'ui') continue
    const snapshot = parseUISnapshot(part.data)
    if (snapshot?.component === 'image_block') {
      snapshot.image_items?.forEach(item => addMedia(item.media))
      snapshot.media?.forEach(addMedia)
    } else if (snapshot?.component === 'document') {
      for (const node of snapshot.blocks ?? []) {
        if (node.state === 'error' || !['image', 'image_group', 'gallery', 'image_block'].includes(node.type)) continue
        node.image_items.forEach(item => addMedia(item.media))
        node.media.forEach(addMedia)
      }
    }
  }
  // Keep failed native attachments visible, with the existing retry controls.
  return message.parts.filter((part) => !part.file_id || !visibleFiles.has(part.file_id)
    || !['accepted', 'delivered'].includes(part.delivery_status))
}

export function ChannelMessageContent({ message, answerParts, workspaceId, onCardAction }: { message: ChannelMessageItem; answerParts?: MessagePart[]; workspaceId?: string; onCardAction?: (request: CardActionRequest, slot: string, answerText: string) => Promise<void> }) {
  const answer = answerParts ?? channelAnswerParts(message)
  const parts: MessagePart[] = answer.some((part) => part.type === 'text' && part.content?.trim())
    ? answer
    : [{ id: `${message.id}-text`, type: 'text', status: 'completed', content: message.text }, ...answer]
  return (
    <MessageHistoryContext.Provider value>
      <div className="channel-message-content min-w-0 space-y-3 break-words text-[13.5px] leading-relaxed [overflow-wrap:anywhere]" data-testid="channel-rich-content">
        {parts.map((part) => part.type === 'text' && (part.content || '').toLowerCase().includes('<card')
          ? workspaceId && onCardAction
            ? <PersistentChannelIntelligentUI key={part.id} workspaceId={workspaceId} messageId={message.id} slot={part.id} text={part.content || ''} onAction={(request, index, answerText) => onCardAction(request, part.id + ':' + index, answerText)}/>
            : <ChannelIntelligentUI key={part.id} text={part.content || ''} disabled />
          : <MessagePartRenderer interactive={false} key={part.id} part={part} settled siblingParts={parts} />)}
      </div>
    </MessageHistoryContext.Provider>
  )
}
