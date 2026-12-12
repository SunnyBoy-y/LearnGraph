import { render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { useMessageHistory } from '@/components/chat/message-history-context'
import type { ChannelMessageItem } from '@/api/channels'
import { ChannelMessageContent, channelAnswerParts, channelAttachmentParts } from './channel-message-content'

vi.mock('@/components/chat/message-part-renderer', () => ({
  MessagePartRenderer: ({ part, interactive, siblingParts }: { part: { type: string; content?: string }; interactive: boolean; siblingParts: unknown[] }) => {
    const history = useMessageHistory()
    return <div data-testid="shared-part" data-history={String(history)} data-interactive={String(interactive)} data-siblings={siblingParts.length}>{part.type}:{part.content}</div>
  },
}))

const message = (extra: Partial<ChannelMessageItem> = {}) => ({
  id: 'm', direction: 'outbound', sender_role: 'assistant', text: 'Native summary', parts: [], ...extra,
}) as ChannelMessageItem

describe('channel rich history', () => {
  it('retains completed quiz cards as answer content', () => {
    const parts = channelAnswerParts(message({ rich_parts: [{ id: 'quiz', type: 'quiz', status: 'completed', data: {
      prompt: '选择传输层协议', options: [{ id: 'a', label: 'TCP' }, { id: 'b', label: 'HTTP' }],
    } }] }))
    expect(parts.map(part => part.type)).toEqual(['quiz'])
  })
  it('uses the main renderer in order, without duplicating the native summary or enabling live actions', () => {
    render(<ChannelMessageContent message={message({ rich_parts: [
      { id: 'a', type: 'text', status: 'completed', content: 'before' },
      { id: 'b', type: 'svg', status: 'completed' },
      { id: 'c', type: 'chart', status: 'completed' },
      { id: 'd', type: 'magic_card', status: 'completed' },
      { id: 'e', type: 'text', status: 'completed', content: 'after' },
    ] })} />)
    expect(screen.getAllByTestId('shared-part').map((el) => el.textContent)).toEqual(['text:before', 'svg:', 'chart:', 'magic_card:', 'text:after'])
    expect(screen.queryByText(/Native summary/)).not.toBeInTheDocument()
    for (const el of screen.getAllByTestId('shared-part')) {
      expect(el).toHaveAttribute('data-history', 'true')
      expect(el).toHaveAttribute('data-interactive', 'false')
      expect(el).toHaveAttribute('data-siblings', '5')
    }
  })

  it('renders old text-only messages and keeps the summary when a snapshot contains only a canvas', () => {
    const { rerender } = render(<ChannelMessageContent message={message()} />)
    expect(screen.getByText('text:Native summary')).toBeInTheDocument()
    rerender(<ChannelMessageContent message={message({ rich_parts: [{ id: 'canvas', type: 'ui', status: 'completed' }] })} />)
    expect(screen.getAllByTestId('shared-part')).toHaveLength(2)
  })

  it('never renders process, approvals, unfinished parts, or inbound snapshots', () => {
    const rich_parts: ChannelMessageItem['rich_parts'] = [
      { id: 'secret', type: 'reasoning_content', status: 'completed' },
      { id: 'tool', type: 'tool_call', status: 'completed' },
      { id: 'approval', type: 'egress_authorization', status: 'completed' },
      { id: 'live', type: 'chart', status: 'streaming' },
    ]
    expect(channelAnswerParts(message({ rich_parts }))).toEqual([])
    expect(channelAnswerParts(message({ direction: 'inbound', rich_parts: [{ id: 'x', type: 'chart', status: 'completed' }] }))).toEqual([])
  })

  it('deduplicates accepted files represented in canvases but preserves failed native files for retry', () => {
    const value = message({ rich_parts: [{ id: 'canvas', type: 'sandbox_artifact', status: 'completed', data: { file_id: 'f' } }], parts: [
      { id: 'accepted', file_id: 'f', delivery_status: 'accepted' },
      { id: 'failed', file_id: 'f', delivery_status: 'failed' },
      { id: 'other', file_id: 'other', delivery_status: 'accepted' },
    ] as ChannelMessageItem['parts'] })
    expect(channelAttachmentParts(value).map((part) => part.id)).toEqual(['failed', 'other'])
  })

  it('preserves attachments that are only cited, or whose empty canvas cannot render', () => {
    const value = message({ rich_parts: [
      { id: 'sources', type: 'source_list', status: 'completed', data: { sources: [{ file_id: 'cited' }] } },
      { id: 'empty', type: 'sandbox_artifact', status: 'completed', data: { file_id: 'empty-file', size_bytes: 0 } },
      { id: 'chart', type: 'chart', status: 'completed', data: { sources: [{ file_id: 'chart-source' }] } },
    ], parts: [
      { id: 'cited-attachment', file_id: 'cited', delivery_status: 'accepted' },
      { id: 'empty-attachment', file_id: 'empty-file', delivery_status: 'accepted' },
      { id: 'chart-source-attachment', file_id: 'chart-source', delivery_status: 'delivered' },
    ] as ChannelMessageItem['parts'] })
    expect(channelAttachmentParts(value).map(part => part.id)).toEqual(['cited-attachment', 'empty-attachment', 'chart-source-attachment'])
  })

  it('uses the main answer composition to place legacy canvas references between adjacent text', () => {
    const answer = channelAnswerParts(message({ rich_parts: [
      { id: 'text', type: 'text', status: 'completed', content: 'Before [[artifact:block_id:flow]] After', data: { kind: 'final_answer' } },
      { id: 'flow', type: 'svg', status: 'completed', data: { block_id: 'flow', view_box: '0 0 320 180' } },
    ] }))
    expect(answer.map(part => part.type)).toEqual(['text', 'svg', 'text'])
    expect(answer.filter(part => part.type === 'text').map(part => part.content)).toEqual(['Before ', ' After'])
  })

  it('keeps completed process narration out of the answer body just like the main conversation', () => {
    const answer = channelAnswerParts(message({ rich_parts: [
      { id: 'plan', type: 'text', status: 'completed', content: 'I will inspect the tools.', data: { kind: 'plan_narration' } },
      { id: 'answer', type: 'text', status: 'completed', content: 'Final answer.', data: { kind: 'final_answer', answer_flow: 'ordinal' } },
    ] }))
    expect(answer.map(part => part.id)).toEqual(['answer'])
  })

  it('deduplicates only ready images actually rendered by a valid StreamUI image block', () => {
    const value = message({ rich_parts: [{ id: 'pictures', type: 'ui', status: 'completed', data: {
      protocol: 'suip/0.1', block_id: 'pictures', component: 'image_block', revision: 1, state: 'completed',
      props: { title: 'Images' }, rows: [], nodes: [], edges: [], items: [],
      media: [
        { url: 'https://images.example.com/visible.png', file_id: 'visible', status: 'ready' },
        { url: 'https://images.example.com/unavailable.png', file_id: 'unavailable', status: 'failed' },
      ],
    } }], parts: [
      { id: 'visible-file', file_id: 'visible', delivery_status: 'accepted' },
      { id: 'unavailable-file', file_id: 'unavailable', delivery_status: 'accepted' },
    ] as ChannelMessageItem['parts'] })
    expect(channelAttachmentParts(value).map(part => part.id)).toEqual(['unavailable-file'])
  })
})
