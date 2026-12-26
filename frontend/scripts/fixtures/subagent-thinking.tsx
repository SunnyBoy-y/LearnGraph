import { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import '@/index.css';
import { TooltipProvider } from '@/components/ui/tooltip';
import { AssistantMessage } from '@/features/chat/conversation-messages';
import { AuthContext, type AuthContextValue } from '@/features/auth/auth-context-value';
import { VoiceTaskCanvas } from '@/features/voice/voice-task-canvas';
import { emptyVoiceTaskState, mergeVoiceTaskSnapshots } from '@/features/voice/voice-tasks';
import type { Message, MessagePart } from '@/types/sessions';

const phases = ['任务执行中', '生成正文', '本轮完成'] as const;
const noop = () => {};
const body = '## 复习重点建议\n\n根据已核对的讲义，建议按选择、填空、简答、判断四类整理复习清单。\n\n### 简答题准备\n\n先整理关键概念、适用场景和完整作答步骤。这里是主代理的最终回答正文。';

export function Preview() {
  const [before, setBefore] = useState(false);
  const [phase, setPhase] = useState(2);
  const [dark, setDark] = useState(false);
  const [withReasoning, setWithReasoning] = useState(true);
  const [runId, setRunId] = useState(0);
  const [startedAt] = useState(() => new Date(Date.now() - 241_000).toISOString());
  const tasks = mergeVoiceTaskSnapshots(emptyVoiceTaskState(), ['1—6', '7—13'].map((lectures, index) => ({
    task_id: `preview-task-${index}`, title: `子代理任务 · 核对第 ${lectures} 讲`,
    status: phase === 0 ? 'RUNNING' : 'SUCCEEDED', created_at: startedAt, updated_at: startedAt,
    summary: phase === 0 ? undefined : '核对完成，已将本组讲义的复习建议交回主代理。',
  }))).tasks;
  const parts: MessagePart[] = [
    ...(withReasoning ? [{ id: 'plan', type: 'text' as const, status: 'completed' as const, sequence: 0,
      content: '我先核对第 1—13 讲的实际内容，再整理各类题型的复习重点。', data: { kind: 'commentary' } },
    { id: 'tool', type: 'tool_call' as const, status: 'completed' as const, sequence: 1,
      data: { tool_name: 'sandbox_list_files', input: {}, output: { files: 13 } } }] : []),
    ...(phase > 0 ? [{ id: 'answer', type: 'text' as const, status: phase === 2 ? 'completed' as const : 'streaming' as const,
      sequence: 2, content: body, data: { kind: 'final_answer' } }] : []),
  ];
  const message: Message = {
    id: 'temp-subagent-preview', session_id: 'preview', workspace_id: 'preview', role: 'assistant',
    parent_message_id: null, version: 1, status: phase === 2 ? 'completed' : 'streaming',
    content: phase > 0 ? body : '', parts, created_at: startedAt,
    provider_trace: { generation_started_at: startedAt, ...(phase > 0 ? { thinking_duration_ms: 241_000 } : {}) },
    ...(phase > 0 ? { finalAnswerStarted: { finalPartId: 'answer', thinkingDurationMs: 241_000 } } : {}),
  };
  const taskCards = <section aria-label="本轮产物" className="mt-4 space-y-2" data-task-round="preview-turn">
    <VoiceTaskCanvas tasks={tasks} label="本轮后台任务" />
  </section>;
  const button = 'rounded-md border px-3 py-2 text-sm aria-pressed:bg-muted';
  return <main className="mx-auto max-w-4xl space-y-6 px-4 py-8" data-preview-mode={before ? 'before' : 'after'} data-phase={phase}>
    <header className="space-y-3">
      <h1 className="text-xl font-semibold">子代理任务归入思维栏</h1>
      <p className="text-sm text-muted-foreground">模拟任务数据，使用实际消息和任务组件。修改前复现正文下方独立任务卡，修改后合入正文前的思维栏。</p>
      <div className="flex flex-wrap gap-2">
        <button className={button} type="button" aria-pressed={before} onClick={() => setBefore(!before)}>{before ? '查看修改后' : '查看修改前（复现）'}</button>
        <button className={button} type="button" aria-pressed={dark} onClick={() => { document.documentElement.classList.toggle('dark', !dark); setDark(!dark); }}>{dark ? '切换浅色' : '切换深色'}</button>
        <button className={button} type="button" aria-pressed={withReasoning} onClick={() => setWithReasoning(!withReasoning)}>{withReasoning ? '仅保留子代理任务' : '加入原有思考过程'}</button>
      </div>
      <div className="flex flex-wrap gap-2" aria-label="执行阶段">
        {phases.map((label, index) => <button className={button} type="button" key={label} aria-pressed={phase === index} onClick={() => {
          if (index === 0) setRunId(current => current + 1);
          setPhase(index);
        }}>{label}</button>)}
      </div>
    </header>
    <section className="rounded-lg border p-4 sm:p-6" aria-label="回复预览">
      <div className="mb-6 ml-auto max-w-xl rounded-2xl bg-muted px-4 py-3 text-sm">请核对第 1—13 讲内容，整理选择、填空、简答和判断题的复习重点。</div>
      <AssistantMessage key={`${before}-${withReasoning}-${runId}`} message={message} sessionId="preview" workspaceId="preview"
        onRetry={noop} onRetryClose={noop} onBranch={noop} onComponentAction={noop}
        thinkingChainDefaultOpen processContent={before ? undefined : taskCards} />
      {before ? taskCards : null}
    </section>
  </main>;
}

const unavailable = async (): Promise<never> => { throw new Error('Preview has no backend'); };
const auth: AuthContextValue = {
  authenticated: false, username: '', avatarUrl: null, workspaceId: 'preview', userId: '', workspaceName: '', isSystemAdmin: false,
  effectivePermissions: [], mustChangePassword: null, updateProfile: noop, setWorkspaceId: unavailable,
  login: unavailable, demoLogin: unavailable, register: unavailable, changePassword: unavailable, deleteAccount: unavailable, logout: unavailable,
};
const client = new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } } });
createRoot(document.getElementById('root')!).render(<AuthContext.Provider value={auth}><QueryClientProvider client={client}><MemoryRouter><TooltipProvider><Preview /></TooltipProvider></MemoryRouter></QueryClientProvider></AuthContext.Provider>);
