import '@/test/inactive-acp';
import { QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import { describe, expect, it, vi } from 'vitest';
import { apiClient } from '@/api/client';
import * as userParts from '@/components/chat/user-message-parts';
import { TooltipProvider } from '@/components/ui/tooltip';
import { clearDraftSessionId } from '@/lib/draft-session';
import { abortSessionStream } from '@/lib/session-streams';
import { deferred } from '@/test/async';
import { createTestQueryClient } from '@/test/render';
import type { Message, Session } from '@/types/sessions';
import { ChatCanvasPage } from './chat-pages';

vi.mock('@/features/auth/auth-context-value', () => ({
  useAuth: () => ({ workspaceId: 'test-workspace', effectivePermissions: [] }),
}));

const question = '请解释进程和线程的区别';

function setup(draftTitle?: string) {
  clearDraftSessionId();
  const workspaceId = 'test-workspace';
  const acceptance = deferred<void>();
  const finish = deferred<void>();
  const sessions: Session[] = [];
  const histories = new Map<string, Message[]>();
  const creations = new Map<string, Session>();
  const session = (id: string, title: string) => ({
    id, workspace_id: workspaceId, title, status: 'active', memory_enabled: true,
    model_snapshot: {}, context_capsule: {}, project_id: null, graph_id: null, goal_id: null,
  } as Session);
  const message = (id: string, sid: string, role: Message['role'], content: string, parent: string | null = null): Message => ({
    id, workspace_id: workspaceId, session_id: sid, role, content, parent_message_id: parent,
    version: 1, status: 'completed', provider_trace: {}, created_at: '2026-12-22T01:00:00Z',
    parts: [{ id: `${id}-text`, type: 'text', status: 'completed', content }],
  });
  if (!draftTitle) {
    sessions.push(session('previous-session', '已有会话'));
    histories.set('previous-session', [
      message('previous-user', 'previous-session', 'user', question),
      message('previous-answer', 'previous-session', 'assistant', '上一轮的回答', 'previous-user'),
    ]);
  }
  const page = (id: string) => {
    const items = histories.get(id) ?? [];
    return { items, total_count: items.length, has_more_before: false, oldest_id: items[0]?.id, newest_id: items.at(-1)?.id };
  };
  vi.spyOn(apiClient, 'get').mockImplementation(async (path) => {
    if (path === '/sessions') return [...sessions];
    if (path === '/providers') return [{ id: 'repeat-provider', provider_type: 'openai_compatible_chat',
      display_name: '测试模型', enabled: true, remote_capability: true, capabilities: { default_model: 'repeat-model' } }];
    if (path === '/providers/repeat-provider/models') return { models: [{ id: 'repeat-model', roles: ['llm'], enabled: true, remote: true, streaming: true }] };
    if (path === '/settings') return [
      { key: 'chat.default_response_mode', value: { response_mode: 'fast' } },
      { key: 'chat.suggested_prompts', value: { enabled: false } },
    ];
    const [, resource, sid, messages, mid] = path.split('/');
    if (resource === 'sessions' && sid) {
      if (messages === 'messages' && mid) return histories.get(sid)?.find(item => item.id === mid);
      if (path.endsWith('/messages')) return page(sid);
      return sessions.find(item => item.id === sid);
    }
    return [];
  });
  vi.spyOn(apiClient, 'getConditional').mockImplementation((async (path: string) => ({
    notModified: false, etag: null, data: await apiClient.get(path),
  })) as typeof apiClient.getConditional);
  const post = vi.spyOn(apiClient, 'post').mockImplementation(async (path, _body, options) => {
    if (path === '/sessions') {
      const key = new Headers(options?.headers).get('Idempotency-Key')!;
      if (!creations.has(key)) {
        const created = session(`created-${creations.size + 1}`, draftTitle!);
        creations.set(key, created);
        sessions.push(created);
      }
      return creations.get(key);
    }
    if (path.endsWith('/auto-title')) return sessions.find(item => path.includes(`/${item.id}/`));
    throw new Error(`Unexpected write: ${path}`);
  });
  let turns = 0;
  const stream = vi.spyOn(apiClient, 'postSse').mockImplementation((path) => (async function* () {
    const sid = path.split('/')[2];
    const turn = ++turns;
    await acceptance.promise;
    const user = message(`user-${turn}`, sid, 'user', question);
    const answer = message(`answer-${turn}`, sid, 'assistant', `本轮回答${turn}`, user.id);
    histories.set(sid, [...(histories.get(sid) ?? []), user, answer]);
    yield { event: 'message.accepted', rawData: '', data: { type: 'message.accepted', message_id: answer.id, payload: { user_message_id: user.id } } };
    yield { event: 'part.delta', rawData: '', data: { type: 'part.delta', part: { ...answer.parts[0], status: 'streaming', content_delta: answer.content } } };
    await finish.promise;
    yield { event: 'message.completed', rawData: '', data: { type: 'message.completed', message_id: answer.id } };
  })());
  const router = createMemoryRouter([{ path: '/w/:workspaceId/chat/:sessionId', element: <ChatCanvasPage /> }], {
    initialEntries: [`/w/${workspaceId}/chat/${draftTitle ? 'new' : 'previous-session'}`],
  });
  const queryClient = createTestQueryClient();
  const view = render(<QueryClientProvider client={queryClient}><TooltipProvider><RouterProvider router={router} /></TooltipProvider></QueryClientProvider>);
  const send = async () => {
    await screen.findByText('极速');
    await waitFor(() => expect(apiClient.get).toHaveBeenCalledWith('/providers/repeat-provider/models', { noRetry: true, query: { cached_only: true } }));
    const composer = view.container.querySelector('textarea')!;
    fireEvent.change(composer, { target: { value: question } });
    fireEvent.submit(composer.closest('form')!);
  };
  const close = async () => {
    sessions.forEach(item => abortSessionStream(item.id));
    await act(async () => { acceptance.resolve(); finish.resolve(); });
    view.unmount();
    clearDraftSessionId();
  };
  return { ...view, router, post, stream, acceptance, finish, sessions, send, close };
}

describe('repeated message session ownership', () => {
  it('does not render unchanged question bodies while typing, and edits the correct row', async () => {
    const renderParts = vi.spyOn(userParts, 'UserMessageParts');
    const view = setup();
    try {
      await screen.findByText('上一轮的回答');
      expect(renderParts).toHaveBeenCalled();
      const composer = view.container.querySelector('textarea')!;
      renderParts.mockClear();
      for (const value of ['n', 'ne', 'new']) fireEvent.change(composer, { target: { value } });
      expect(composer.value).toBe('new');
      expect(renderParts).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole('button', { name: '编辑消息' }));
      const edit = screen.getByRole('textbox', { name: '编辑消息' });
      expect(edit).toHaveValue(question);
      fireEvent.change(edit, { target: { value: '另一个问题' } });
      fireEvent.click(screen.getByRole('button', { name: '取消' }));
      expect(view.container.querySelector('[data-message-id="previous-user"] [data-message-selectable-text]')?.textContent).toBe(question);
      expect(composer.value).toBe('new');
    } finally {
      renderParts.mockRestore();
      await view.close();
    }
  });

  it('appends an identical question without replacing the previous turn while acceptance is delayed', async () => {
    const view = setup();
    try {
      await screen.findByText('上一轮的回答');
      await view.send();
      await waitFor(() => expect(view.stream).toHaveBeenCalledTimes(1));
      await waitFor(() => expect(view.container.querySelectorAll('[data-message-id].is-user')).toHaveLength(2));
      expect(screen.getByText('上一轮的回答')).toBeInTheDocument();
      expect(view.router.state.location.pathname).toBe('/w/test-workspace/chat/previous-session');
      await act(async () => { view.acceptance.resolve(); });
      await screen.findByText('本轮回答1');
      expect(screen.getByText('上一轮的回答')).toBeInTheDocument();
      expect(view.container.querySelectorAll('[data-message-id].is-user')).toHaveLength(2);
    } finally { await view.close(); }
  });

  it.each(['新会话', 'New chat', '目标调研'])('creates distinct sessions for identical first messages after a draft titled %s', async (title) => {
    const view = setup(title);
    try {
      view.acceptance.resolve();
      await view.send();
      await waitFor(() => expect(view.router.state.location.pathname).toBe('/w/test-workspace/chat/created-1'));
      await screen.findByText('本轮回答1');
      await act(async () => { await view.router.navigate('/w/test-workspace/chat/new'); });
      await waitFor(() => expect(view.container.querySelector('.chat-canvas-page')).toHaveAttribute('data-session-id', 'new'));
      await view.send();
      await waitFor(() => expect(view.stream).toHaveBeenCalledTimes(2));
      expect(view.stream.mock.calls.map(([path]) => path)).toEqual([
        '/sessions/created-1/messages/stream', '/sessions/created-2/messages/stream',
      ]);
      expect(view.router.state.location.pathname).toBe('/w/test-workspace/chat/created-2');
      expect(view.sessions).toHaveLength(2);
    } finally { await view.close(); }
  });
});
