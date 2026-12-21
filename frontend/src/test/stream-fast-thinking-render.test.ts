import { describe, expect, it } from 'vitest'

import { groupPartsForDisplay } from '@/features/chat/chat-message-parts'
import { applyStreamUpdates } from '@/features/chat/chat-stream-updates'
import type { Message, MessagePart } from '@/types/sessions'

function message(overrides: Partial<Message> & { id: string }): Message {
  return {
    workspace_id: 'ws',
    session_id: 'sess',
    parent_message_id: null,
    role: 'assistant',
    version: 1,
    status: 'streaming',
    content: '',
    parts: [],
    provider_trace: {},
    created_at: new Date().toISOString(),
    ...overrides,
  }
}

function streamEvents(textId: string, reasoningId?: string) {
  const events: Array<{ type?: string; part?: MessagePart; payload?: Record<string, unknown> }> = [
    { type: 'part.started', part: { id: 'ack-persisted', type: 'acknowledgement', status: 'pending', content: '正在思考' } as MessagePart },
    { type: 'part.started', part: { id: textId, type: 'text', status: 'pending', content: '' } as MessagePart },
  ];
  if (reasoningId) {
    events.push(
      { type: 'part.delta', part: { id: reasoningId, type: 'reasoning_content', status: 'streaming', content_delta: '让我想想：', sequence: 2, data: {} } as MessagePart },
      { type: 'part.delta', part: { id: reasoningId, type: 'reasoning_content', status: 'streaming', content_delta: '先分析问题。', sequence: 2, data: {} } as MessagePart },
    );
  }
  events.push(
    // answer.started：final_part_id / boundary_sequence 在 payload 里（后端 _event_envelope）
    { type: 'answer.started', payload: { final_part_id: textId, boundary_sequence: 1, thinking_duration_ms: 1234 } },
    { type: 'part.delta', part: { id: textId, type: 'text', status: 'streaming', content_delta: '你好', sequence: 1, data: {} } as MessagePart },
    { type: 'part.delta', part: { id: textId, type: 'text', status: 'streaming', content_delta: '，世界', sequence: 1, data: {} } as MessagePart },
  );
  return events;
}

describe('流式消息合并', () => {
  it('重试时允许清空旧正文和元数据，后续增量保留原顺序', () => {
    const text = { id: 'text', type: 'text', status: 'streaming' } as const
    const initial = message({
      id: 'reply',
      parts: [{ ...text, sequence: 7, content: '旧内容', data: { stale: true } }],
    })
    const result = applyStreamUpdates(initial, [
      { type: 'part.replaced', part: { ...text, content: '', data: { attempt: 2 } } },
      { type: 'part.delta', part: { ...text, content_delta: '新内容', data: { kind: 'final_answer' } } },
    ])
    expect(result.parts[0].content).toBe('新内容')
    expect(result.parts[0].sequence).toBe(7)
    expect(result.parts[0].data).toEqual({ attempt: 2, kind: 'final_answer' })
    expect(initial.parts[0].content).toBe('旧内容')
    expect(initial.parts[0].data).toEqual({ stale: true })
  })

  it('收到真实图片时移除临时占位，保留其他消息片段', () => {
    const initial = message({
      id: 'reply',
      parts: [
        { id: 'intro', type: 'text', status: 'completed', content: '图示' },
        { id: 'temp', type: 'image', status: 'pending', data: { optimistic: true } },
      ],
    })
    const result = applyStreamUpdates(initial, [
      { type: 'part.completed', part: { id: 'real', type: 'image', status: 'completed' } },
    ])
    expect(result.parts.map(part => part.id)).toEqual(['intro', 'real'])
    expect(result.parts[0]).toBe(initial.parts[0])
    expect(result.parts[1].sequence).toBe(1)
  })

  it('旧事件缺失边界字段时，未分类的流式正文仍然可见', () => {
    const textId = 'text-record-id-bug';
    const assistant = message({
      id: 'temp-assistant-bug',
      parts: [{ id: 'temp-ack', type: 'acknowledgement', status: 'pending', content: '' }],
    });

    const state = applyStreamUpdates(assistant, streamEvents(textId).map((event) =>
      event.type === 'answer.started' ? { type: event.type } : event,
    ));
    expect(state.finalAnswerStarted?.finalPartId).toBeUndefined();
    expect(state.finalAnswerStarted?.boundarySequence).toBeUndefined();

    const segments = groupPartsForDisplay(state.parts, {
      boundary: state.finalAnswerStarted,
      live: state.status === 'streaming',
    });
    const chain = segments.find((s) => s.kind === 'chain');
    const answer = segments.find((s) => s.kind === 'parts');
    // 正文显示不再依赖最终边界必须先于 token 到达。
    expect(chain?.kind === 'chain' ? chain.parts.some((p) => p.type === 'text' && p.content === '你好，世界') : false).toBe(false);
    expect(answer?.kind === 'parts' ? answer.parts.some((p) => p.type === 'text' && p.content === '你好，世界') : false).toBe(true);
  })

  it('从 payload 读取边界，极速模式文本流式显示在正文', () => {
    const textId = 'text-record-id-1';
    const assistant = message({
      id: 'temp-assistant-1',
      parts: [{ id: 'temp-ack-1', type: 'acknowledgement', status: 'pending', content: '' }],
    });

    const state = applyStreamUpdates(assistant, streamEvents(textId));
    expect(state.finalAnswerStarted?.finalPartId).toBe(textId);
    expect(state.finalAnswerStarted?.boundarySequence).toBe(1);
    expect(state.finalAnswerStarted?.thinkingDurationMs).toBe(1234);

    const textPart = state.parts.find((p) => p.type === 'text');
    expect(textPart?.content).toBe('你好，世界');

    const segments = groupPartsForDisplay(state.parts, {
      boundary: state.finalAnswerStarted,
      live: state.status === 'streaming',
    });
    const chain = segments.find((s) => s.kind === 'chain');
    const answer = segments.find((s) => s.kind === 'parts');
    expect(answer?.kind === 'parts' ? answer.parts.some((p) => p.type === 'text' && p.content === '你好，世界') : false).toBe(true);
    expect(chain?.kind === 'chain' ? chain.parts.some((p) => p.type === 'text' && p.content === '你好，世界') : false).toBe(false);
  })

  it('思考模式将推理过程和流式正文分开显示', () => {
    const textId = 'text-record-id-2';
    const reasoningId = 'reasoning-record-id-2';
    const assistant = message({
      id: 'temp-assistant-2',
      parts: [{ id: 'temp-ack-2', type: 'acknowledgement', status: 'pending', content: '' }],
    });

    const state = applyStreamUpdates(assistant, streamEvents(textId, reasoningId));

    const segments = groupPartsForDisplay(state.parts, {
      boundary: state.finalAnswerStarted,
      live: state.status === 'streaming',
    });
    const chain = segments.find((s) => s.kind === 'chain');
    const answer = segments.find((s) => s.kind === 'parts');
    expect(chain?.kind === 'chain' ? chain.parts.some((p) => p.type === 'reasoning_content') : false).toBe(true);
    expect(answer?.kind === 'parts' ? answer.parts.some((p) => p.type === 'text' && p.content === '你好，世界') : false).toBe(true);
  })
})
