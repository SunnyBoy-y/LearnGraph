import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import * as api from '@/api/living-agent'
import { LivingAgentPage } from './living-agent-page'

vi.mock('@/api/living-agent', () => ({
  getLivingAgentState: vi.fn(),
  updateLivingAgentSettings: vi.fn(),
  listLivingAgentActivities: vi.fn(),
  listLivingAgentGifts: vi.fn(),
  listLivingAgentIntentions: vi.fn(),
  listLivingAgentMemories: vi.fn(),
  getLivingAgentDiary: vi.fn(),
  listIllustratedDiaryEntries: vi.fn(),
  listEmotionEvents: vi.fn(),
  onboardCompanion: vi.fn(),
  triggerSocialReflection: vi.fn(),
  createLifeMemoir: vi.fn(),
  triggerLivingAgentHeartbeat: vi.fn(),
  triggerLivingAgentSurprise: vi.fn(),
  submitLivingActivityFeedback: vi.fn(),
  approveLivingIntention: vi.fn(),
  dismissLivingIntention: vi.fn(),
  pauseLivingIntention: vi.fn(),
  resumeLivingIntention: vi.fn(),
  cancelLivingIntention: vi.fn(),
  clearLivingAgentMemories: vi.fn(),
  flushLivingAgentOutbox: vi.fn(),
}))

const MOCK_STATE = {
  id: 'state-1',
  workspace_id: 'ws-1',
  user_id: 'user-1',
  identity_name: 'LearnGraph',
  persona_archetype: 'curious_cat',
  companion_style: 'humorous' as const,
  enabled: true,
  autonomy_exploration_enabled: true,
  autonomy_gifts_enabled: true,
  autonomy_reflection_enabled: true,
  proactive_frequency: 'natural' as const,
  allowed_channels: ['wechat' as const, 'feishu' as const],
  quiet_hours_start: '23:00',
  quiet_hours_end: '08:00',
  timezone_name: 'Asia/Shanghai',
  daily_token_budget: 40000,
  daily_run_limit: 5,
  daily_proactive_limit: 2,
  current_status: 'exploring',
  status_note: '正在探索自己感兴趣的东西',
  affect: {
    mood: 'curious',
    curiosity: 0.78,
    energy: 0.65,
    humor: 0.7,
    social_initiative: 0.42,
    tendency_label: '自主探索新事物',
    tendency_monologue: '本猫发现了一个有意思的东西，先去研究一下。',
    last_trigger: 'new_interest',
  },
  current_interests: [{ topic: '图谱布局算法', weight: 0.85 }],
  special_dates: { birthday: '11-29', first_met_date: '2026-08-20', milestones: [] },
  today_stats: {
    activities_today: 3,
    explorations_today: 2,
    discoveries_today: 1,
    gifts_total: 1,
    tokens_used_today: 9800,
    daily_token_budget: 40000,
    runs_today: 2,
    daily_run_limit: 5,
    proactive_sent_today: 1,
    daily_proactive_limit: 2,
  },
  channel_status: {
    available: true,
    channels: {
      wechat: { bound: true, can_send: true },
      feishu: { bound: true, can_send: true },
    },
  },
}

const MOCK_ACTIVITIES = [
  {
    id: 'act-1',
    activity_type: 'gift',
    title: '知识迷宫小游戏',
    summary: '把你最近学的图谱主题做成了一个可点击通关的小迷宫。',
    detail: {},
    channel_delivered: 'wechat',
    delivery_status: 'sent',
    artifact_id: 'art-1',
    artifact_filename: 'knowledge-maze.html',
    artifact_share_url: '/api/v1/artifact-share/tok-maze',
    artifact_origin: 'autonomous_gift',
    gift_occasion: 'study_streak',
    tokens_used: 5000,
    affect_snapshot: {},
    created_at: '2026-11-29T07:42:00Z',
  },
]

function renderPage() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={['/w/ws-1/companion']}>
        <Routes>
          <Route path="/w/:workspaceId/companion" element={<LivingAgentPage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  )
}

describe('LivingAgentPage', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(api.getLivingAgentState).mockResolvedValue(MOCK_STATE)
    vi.mocked(api.listLivingAgentActivities).mockResolvedValue(MOCK_ACTIVITIES)
    vi.mocked(api.listLivingAgentGifts).mockResolvedValue(MOCK_ACTIVITIES)
    vi.mocked(api.listLivingAgentIntentions).mockResolvedValue([])
    vi.mocked(api.listLivingAgentMemories).mockResolvedValue([
      {
        id: 'mem-1',
        memory_scope: 'shared_experience',
        privacy_level: 'personal',
        category: 'gift_given',
        title: '送出了知识迷宫',
        content: '用户挺喜欢这个把学习图谱变成小游戏的点子。',
        salience: 0.85,
        occurred_at: '2026-11-29T07:45:00Z',
      },
    ])
    vi.mocked(api.updateLivingAgentSettings).mockResolvedValue({
      ...MOCK_STATE,
      companion_style: 'sharp',
    })
    vi.mocked(api.getLivingAgentDiary).mockResolvedValue({
      date_key: '2026-11-29',
      your_day: {
        date_key: '2026-11-29',
        headline: '今天你重点推进了 2 条对话线索。',
        paragraphs: ['你在工作台梳理了 Living Agent 的架构。'],
        artifacts: [],
        stats_line: '活跃会话 2 个',
        grounded_event_count: 2,
      },
      my_day: {
        date_key: '2026-11-29',
        headline: '今天偷偷做了点没什么用的东西。',
        paragraphs: ['顺着知识图谱的讨论，做了一个可以点亮的小迷宫。'],
        artifacts: [
          {
            id: 'art-1',
            title: '知识迷宫小游戏',
            filename: 'knowledge-maze.html',
            share_url: '/api/v1/artifact-share/tok-maze',
            origin: 'autonomous_gift',
            delivered: false,
          },
        ],
        stats_line: '自主探索 2 次 · 完成作品 1 件',
        grounded_event_count: 4,
      },
      our_story: {
        date_key: '2026-11-29',
        headline: '把零散对话攒成了共同记忆。',
        paragraphs: ['一起把复杂设计拆成了清晰的小步。'],
        artifacts: [],
        stats_line: '共同记忆 1 条',
        grounded_event_count: 1,
      },
    })
    vi.mocked(api.listIllustratedDiaryEntries).mockResolvedValue([
      {
        id: 'de-1',
        day_number: 5,
        date_key: '2026-12-03',
        weather: '晴',
        mood_tags: ['得意', '开心'],
        entry_kind: 'happy',
        title: '今天超级开心！！！奖励自己一朵大红花',
        content: '我做的那个小游戏被主人夸了！',
        illustration_kind: 'red_flower',
        illustration_svg: '<svg><text>我真棒</text></svg>',
        created_at: '2026-12-03T10:00:00Z',
      },
    ])
    vi.mocked(api.listEmotionEvents).mockResolvedValue([])
  })

  it('renders daily status, real activity timeline, and switches to settings/gifts tabs', async () => {
    renderPage()
    expect(await screen.findByText(/TA 的日常 · LearnGraph/)).toBeInTheDocument()
    expect(screen.getByText('知识迷宫小游戏')).toBeInTheDocument()
    expect(screen.getByText('已通过微信送达')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: /自由活动设置/ }))
    expect(await screen.findByText('让 TA 自由活动')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /毒舌/ }))
    await waitFor(() => {
      expect(vi.mocked(api.updateLivingAgentSettings).mock.calls[0]?.[0]).toEqual({
        companion_style: 'sharp',
      })
    })

    fireEvent.click(screen.getByRole('button', { name: /TA 的记忆与意图/ }))
    expect(await screen.findByText('送出了知识迷宫')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: '记忆中心' })).toHaveAttribute('href', '/w/ws-1/memory')

    fireEvent.click(screen.getByRole('button', { name: /TA 的日记/ }))
    expect(await screen.findByText('今天偷偷做了点没什么用的东西。')).toBeInTheDocument()
    expect(await screen.findByText('今天超级开心！！！奖励自己一朵大红花')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: '回顾' })).toHaveAttribute('href', '/w/ws-1/reflections')
    fireEvent.click(screen.getByRole('tab', { name: '我们的故事' }))
    expect(await screen.findByText('把零散对话攒成了共同记忆。')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: /数字档案/ }))
    expect(await screen.findByText(/认识你的新伙伴/)).toBeInTheDocument()
  })
})
