import '@/test/pdfjs-polyfills';
import { fireEvent, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { renderWithProviders } from '@/test/render';
import type { Message } from '@/types/sessions';
import { AssistantMessage } from './conversation-messages';

vi.mock('@/features/auth/auth-context-value', () => ({
  useAuth: () => ({ workspaceId: 'test-workspace' }),
}));

const message: Message = {
  id: 'temp-task-answer', session_id: 'parent', workspace_id: 'test-workspace',
  role: 'assistant', status: 'completed', version: 1, parent_message_id: null,
  content: '最终回答正文', created_at: '2026-12-23T00:00:00Z',
  provider_trace: { thinking_duration_ms: 14_000 },
  parts: [{ id: 'answer', type: 'text', status: 'completed', content: '最终回答正文', data: { kind: 'final_answer' } }],
};
const callbacks = { onRetry: vi.fn(), onRetryClose: vi.fn(), onBranch: vi.fn(), onComponentAction: vi.fn() };
const taskContent = (text = '子代理任务已完成') => <section aria-label="本轮后台任务">{text}</section>;

function reply(shown = message, content = taskContent()) {
  return <AssistantMessage {...callbacks} message={shown} sessionId="parent" workspaceId="test-workspace"
    processContent={content} thinkingChainDefaultOpen />;
}

describe('background tasks in the answer process fold', () => {
  it.each([false, true])('uses one collapsed fold before the body, with existing reasoning: %s', hasReasoning => {
    const shown = hasReasoning ? { ...message, parts: [
      { id: 'reasoning', type: 'reasoning_summary' as const, status: 'completed' as const, content: '核对资料' },
      ...message.parts,
    ] } : message;
    const view = renderWithProviders(reply(shown));
    const trigger = screen.getByRole('button', { name: '展开思维链条' });
    const body = screen.getByText('最终回答正文');
    expect(view.container.querySelectorAll('.thinking-chain')).toHaveLength(1);
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByText('子代理任务已完成')).not.toBeInTheDocument();
    expect(trigger.compareDocumentPosition(body) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    fireEvent.click(trigger);
    expect(screen.getByText('子代理任务已完成').closest('.thinking-chain__content')).not.toBeNull();
    expect(body.closest('.thinking-chain')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '收起思维链条' }));
    expect(screen.queryByText('子代理任务已完成')).not.toBeInTheDocument();
    expect(body).toBeVisible();
  });

  it('collapses task-only processing when the final answer starts and keeps it folded on completion', async () => {
    const running: Message = { ...message, status: 'streaming', content: '', parts: [] };
    const view = renderWithProviders(reply(running, taskContent('子代理执行中')));
    expect(screen.getByRole('button', { name: '收起思维链条' })).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByText('子代理执行中')).toBeVisible();
    view.rerender(reply({ ...message, status: 'streaming', finalAnswerStarted: { finalPartId: 'answer', thinkingDurationMs: 14_000 } }));
    await waitFor(() => expect(screen.getByRole('button', { name: '展开思维链条' })).toHaveAttribute('aria-expanded', 'false'));
    expect(screen.getByText('最终回答正文')).toBeVisible();
    view.rerender(reply());
    expect(screen.getByRole('button', { name: '展开思维链条' })).toHaveAttribute('aria-expanded', 'false');
  });

  it('refreshes task status through message memoization without changing the answer object', () => {
    const view = renderWithProviders(reply());
    fireEvent.click(screen.getByRole('button', { name: '展开思维链条' }));
    view.rerender(reply(message, taskContent('子代理结果已更新')));
    expect(screen.getByText('子代理结果已更新')).toBeVisible();
    expect(screen.queryByText('子代理任务已完成')).not.toBeInTheDocument();
  });

  it('does not add a thinking fold to a plain answer without background tasks', () => {
    renderWithProviders(<AssistantMessage {...callbacks} message={message} sessionId="parent" workspaceId="test-workspace" />);
    expect(screen.queryByRole('button', { name: '展开思维链条' })).not.toBeInTheDocument();
    expect(screen.getByText('最终回答正文')).toBeVisible();
  });
});
