import '@/test/inactive-acp';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Route, Routes, useNavigate } from 'react-router-dom';
import { apiClient } from '@/api/client';
import type { Sticker } from '@/api/stickers';
import { TooltipProvider } from '@/components/ui/tooltip';
import { setSessionComposerPrefs } from '@/lib/session-composer-prefs';
import { getSessionStream } from '@/lib/session-streams';
import { deferred } from '@/test/async';
import { renderWithProviders } from '@/test/render';
import type { Session } from '@/types/sessions';
import { ChatCanvasPage } from './chat-pages';
import * as chatViewport from './chat-viewport';

vi.mock('@/features/auth/auth-context-value', () => ({
  useAuth: () => ({ workspaceId: 'test-workspace', userId: 'owner', effectivePermissions: [] }),
}));
vi.mock('@/components/chat/sticker-image', () => ({
  StickerImage: ({ alt }: { alt: string }) => <img alt={alt} />,
  StickerPart: () => <span>表情消息</span>,
}));

const stickers: Sticker[] = Array.from({ length: 5 }, (_, index) => ({
  id: `sticker-${index}`, pack_id: 'builtin', name: `表情${index + 1}`,
  content_hash: `hash-${index}`, mime_type: 'image/png', needs_description: false,
  semantics: {
    description: '日常回应', ocr: '', tags: [], emotion: [], intent: [],
    use_when: [], avoid_when: [], standalone: true,
  },
}));

function setup() {
  const records = ['active', 'other'].map(id => ({
    id, workspace_id: 'test-workspace', title: id, status: 'active',
    memory_enabled: true, model_snapshot: {}, context_capsule: {},
  } as Session));
  setSessionComposerPrefs('active', { responseMode: 'fast', thinkingMode: 'off' });
  vi.spyOn(apiClient, 'get').mockImplementation(async path => {
    if (path === '/sessions') return records;
    if (path === '/settings') return [];
    if (path === '/providers') return [{
      id: 'provider-1', provider_type: 'openai_compatible_chat', display_name: '测试模型',
      enabled: true, remote_capability: true, capabilities: { default_model: 'model-1' },
    }];
    if (path === '/providers/provider-1/models') return {
      provider_id: 'provider-1', status: 'ok',
      models: [{ id: 'model-1', roles: ['llm'], enabled: true, remote: true, streaming: true }],
    };
    if (path === '/stickers/search') return { method: 'keyword', total: stickers.length, candidates: stickers };
    if (path === '/stickers/pipeline') return { assets: [], packs: [], auto_analyze: false, available: false };
    if (path.endsWith('/messages')) return { items: [], total_count: 0, has_more_before: false };
    return [];
  });
  vi.spyOn(apiClient, 'postSse').mockImplementation(() => (async function* () {
    yield { event: 'message.completed', rawData: '', data: { type: 'message.completed', message_id: 'answer' } };
  })());
  function Page() {
    const navigate = useNavigate();
    return <>
      <button onClick={() => navigate('/w/test-workspace/chat/other')}>切换会话</button>
      <ChatCanvasPage />
    </>;
  }
  return renderWithProviders(<TooltipProvider><Routes>
    <Route path="/w/:workspaceId/chat/:sessionId" element={<Page />} />
  </Routes></TooltipProvider>, { initialEntries: ['/w/test-workspace/chat/active'] });
}

async function addSticker(index = 0) {
  fireEvent.click(await screen.findByRole('button', { name: '选择表情包' }));
  fireEvent.click(await screen.findByRole('button', { name: `添加表情：表情${index + 1}` }));
}

async function ready() {
  await waitFor(() => expect(apiClient.get).toHaveBeenCalledWith('/providers/provider-1/models', { noRetry: true, query: { cached_only: true } }));
}

beforeEach(() => {
  vi.spyOn(apiClient, 'getConditional').mockImplementation((async (path: string, _etag?: string | null, options?: Parameters<typeof apiClient.getConditional>[2]) => ({
    notModified: false, etag: null, data: await apiClient.get(path, options),
  })) as typeof apiClient.getConditional);
});

describe('sticker message drafts', () => {
  it('opens emoji directly from the phone input, restores focus and replaces only the selection', async () => {
    vi.spyOn(chatViewport, 'usePhoneLayout').mockReturnValue(true);
    setup();
    await ready();
    const input = screen.getByRole('combobox', { name: '输入消息' }) as HTMLTextAreaElement;
    const trigger = within(input.form!).getByRole('button', { name: '选择表情包' });
    fireEvent.click(trigger);
    const sheet = screen.getByRole('dialog', { name: '表情与颜文字' });
    const grip = within(sheet).getByRole('button', { name: '展开面板' });
    fireEvent.click(grip);
    expect(grip).toHaveAttribute('aria-expanded', 'true');
    fireEvent.keyDown(grip, { key: 'Escape' });
    await waitFor(() => expect(trigger).toHaveFocus());
    fireEvent.change(input, { target: { value: '甲乙丙' } });
    input.setSelectionRange(1, 2);
    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole('button', { name: '插入小表情：开心' }));
    expect(input).toHaveValue('甲😀丙');
    await waitFor(() => expect(input).toHaveFocus());
    expect(apiClient.postSse).not.toHaveBeenCalled();
  });

  it('inserts emoji and kaomoji at the selection and sends them as text', async () => {
    const view = setup();
    await ready();
    const input = screen.getByRole('combobox', { name: '输入消息' }) as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: '你好世界' } });
    input.setSelectionRange(2, 4);
    fireEvent.click(screen.getByRole('button', { name: '选择表情包' }));
    fireEvent.click(screen.getByRole('button', { name: '小表情' }));
    fireEvent.click(screen.getByRole('button', { name: '插入小表情：开心' }));
    expect(input).toHaveValue('你好😀');
    input.setSelectionRange(input.value.length, input.value.length);
    fireEvent.click(screen.getByRole('button', { name: '选择表情包' }));
    fireEvent.click(screen.getByRole('button', { name: '颜文字' }));
    fireEvent.click(screen.getByRole('button', { name: '插入颜文字：开心' }));
    expect(input).toHaveValue('你好😀(＾▽＾)');
    fireEvent.submit(view.container.querySelector('form')!);
    await waitFor(() => expect(apiClient.postSse).toHaveBeenCalledTimes(1));
    expect(vi.mocked(apiClient.postSse).mock.calls[0][1]).toMatchObject({ content: '你好😀(＾▽＾)' });
  });
  it('adds and removes a sticker without sending or changing the text', async () => {
    setup();
    await ready();
    fireEvent.change(screen.getByRole('combobox', { name: '输入消息' }), { target: { value: '今天完成任务了' } });
    await addSticker();
    const draft = screen.getByRole('list', { name: '待发送表情' });
    expect(within(draft).getByRole('img', { name: '表情1' })).toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: '输入消息' })).toHaveValue('今天完成任务了');
    expect(apiClient.postSse).not.toHaveBeenCalled();
    fireEvent.click(within(draft).getByRole('button', { name: '移除表情：表情1' }));
    expect(screen.queryByRole('list', { name: '待发送表情' })).not.toBeInTheDocument();
    expect(apiClient.postSse).not.toHaveBeenCalled();
  });

  it('does not let an old selection animation frame close a rapidly reopened picker', async () => {
    setup();
    await ready();
    const frames: FrameRequestCallback[] = [];
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation(callback => { frames.push(callback); return frames.length; });
    await addSticker(0);
    fireEvent.click(screen.getByRole('button', { name: '选择表情包' }));
    const next = await screen.findByRole('button', { name: '添加表情：表情2' });
    act(() => { for (const callback of frames.splice(0)) callback(performance.now()); });
    expect(next.isConnected).toBe(true);
    expect(screen.getByRole('button', { name: '添加表情：表情2' })).toBe(next);
    fireEvent.click(next);
    expect(within(screen.getByRole('list', { name: '待发送表情' })).getAllByRole('listitem')).toHaveLength(2);
  });

  it('sends text and multiple stickers in the same request only on submit', async () => {
    const view = setup();
    await ready();
    fireEvent.change(screen.getByRole('combobox', { name: '输入消息' }), { target: { value: '一起庆祝' } });
    await addSticker(0);
    await addSticker(1);
    expect(apiClient.postSse).not.toHaveBeenCalled();
    fireEvent.submit(view.container.querySelector('form')!);
    await waitFor(() => expect(apiClient.postSse).toHaveBeenCalledTimes(1));
    expect(vi.mocked(apiClient.postSse).mock.calls[0][1]).toMatchObject({
      content: '一起庆祝', sticker_ids: ['sticker-0', 'sticker-1'],
    });
    expect(screen.queryByRole('list', { name: '待发送表情' })).not.toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: '输入消息' })).toHaveValue('');
  });

  it('supports sticker-only messages through the normal send button and deduplicates selections', async () => {
    setup();
    await ready();
    await addSticker(0);
    await addSticker(0);
    expect(within(screen.getByRole('list', { name: '待发送表情' })).getAllByRole('listitem')).toHaveLength(1);
    expect(apiClient.postSse).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '发送消息' }));
    await waitFor(() => expect(apiClient.postSse).toHaveBeenCalledTimes(1));
    expect(vi.mocked(apiClient.postSse).mock.calls[0][1]).toMatchObject({
      content: '[表情]', sticker_ids: ['sticker-0'],
    });
  });

  it('limits drafts to four stickers and removes the last one with Backspace', async () => {
    setup();
    await ready();
    for (let index = 0; index < 5; index++) await addSticker(index);
    expect(within(screen.getByRole('list', { name: '待发送表情' })).getAllByRole('listitem')).toHaveLength(4);
    fireEvent.keyDown(screen.getByRole('combobox', { name: '输入消息' }), { key: 'Backspace' });
    expect(within(screen.getByRole('list', { name: '待发送表情' })).getAllByRole('listitem')).toHaveLength(3);
    expect(apiClient.postSse).not.toHaveBeenCalled();
  });

  it('isolates unsent stickers when switching conversations', async () => {
    setup();
    await ready();
    await addSticker();
    fireEvent.click(screen.getByRole('button', { name: '切换会话' }));
    await waitFor(() => expect(screen.queryByRole('list', { name: '待发送表情' })).not.toBeInTheDocument());
    expect(apiClient.postSse).not.toHaveBeenCalled();
  });

  it('keeps stickers in the queued snapshot while editing the message in place', async () => {
    const view = setup();
    await ready();
    const release = deferred<void>();
    vi.mocked(apiClient.postSse).mockImplementation(() => (async function* () {
      await release.promise;
      yield { event: 'message.completed', rawData: '', data: { type: 'message.completed', message_id: 'answer' } };
    })());
    fireEvent.change(screen.getByRole('combobox', { name: '输入消息' }), { target: { value: '第一条' } });
    fireEvent.submit(view.container.querySelector('form')!);
    await waitFor(() => expect(apiClient.postSse).toHaveBeenCalledTimes(1));
    expect(getSessionStream('active')).toBeDefined();
    await addSticker();
    fireEvent.submit(view.container.querySelector('form')!);
    const queue = await screen.findByRole('region', { name: '待发送队列' });
    expect(within(queue).getByLabelText('1 张表情')).toBeInTheDocument();
    expect(screen.queryByRole('list', { name: '待发送表情' })).not.toBeInTheDocument();
    expect(apiClient.postSse).toHaveBeenCalledTimes(1);
    fireEvent.click(within(queue).getByRole('button', { name: '重新编辑' }));
    expect(view.container.querySelector('form')).toHaveAttribute('data-queue-editing', 'true');
    expect(screen.getByRole('button', { name: '保存修改' })).toBeInTheDocument();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.queryByRole('list', { name: '待发送表情' })).not.toBeInTheDocument();
    expect(within(queue).getByLabelText('1 张表情')).toBeInTheDocument();
    await act(async () => { release.resolve(); });
    await waitFor(() => expect(getSessionStream('active')).toBeUndefined());
    expect(apiClient.postSse).toHaveBeenCalledTimes(1);
  });

  it('does not clear a newer draft when an explicitly queued sticker is sent', async () => {
    const view = setup();
    await ready();
    vi.spyOn(apiClient, 'post').mockImplementation(async (path, body) => {
      if (path.endsWith('/queued-turns')) return { ...Object(body), id: 'sticker-turn' };
      if (path.endsWith('/sticker-turn/claim')) return { id: 'sticker-turn', content: '', claim_token: 'claim-1' };
      throw new Error(`Unexpected queue request ${path}`);
    });
    const release = deferred<void>();
    let invocation = 0;
    vi.mocked(apiClient.postSse).mockImplementation(() => (async function* () {
      if (invocation++ === 0) await release.promise;
      yield { event: 'message.completed', rawData: '', data: { type: 'message.completed', message_id: 'answer' } };
    })());
    fireEvent.change(screen.getByRole('combobox', { name: '输入消息' }), { target: { value: '第一条' } });
    fireEvent.submit(view.container.querySelector('form')!);
    await waitFor(() => expect(apiClient.postSse).toHaveBeenCalledTimes(1));
    await addSticker(0);
    fireEvent.submit(view.container.querySelector('form')!);
    await screen.findByRole('region', { name: '待发送队列' });
    fireEvent.change(screen.getByRole('combobox', { name: '输入消息' }), { target: { value: '继续编辑，暂不发送' } });
    await addSticker(1);
    await act(async () => { release.resolve(); });
    await waitFor(() => expect(apiClient.postSse).toHaveBeenCalledTimes(2));
    expect(vi.mocked(apiClient.postSse).mock.calls[1][1]).toMatchObject({
      content: '[表情]', sticker_ids: ['sticker-0'], queued_turn_token: 'claim-1',
    });
    expect(screen.getByRole('combobox', { name: '输入消息' })).toHaveValue('继续编辑，暂不发送');
    expect(within(screen.getByRole('list', { name: '待发送表情' })).getByRole('img', { name: '表情2' })).toBeInTheDocument();
    await waitFor(() => expect(getSessionStream('active')).toBeUndefined());
  });
});
