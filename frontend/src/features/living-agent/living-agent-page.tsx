import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  BookOpen,
  BookText,
  Brain,
  Cat,
  Check,
  Coffee,
  Compass,
  ExternalLink,
  Gift,
  Heart,
  IdCard,
  Loader2,
  MessageCircle,
  Pause,
  Play,
  Presentation,
  Send,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  ThumbsUp,
  Trash2,
  VolumeX,
  X,
} from 'lucide-react'
import { Link, useParams } from 'react-router-dom'
import { toast } from 'sonner'

import {
  approveLivingIntention,
  cancelLivingIntention,
  clearLivingAgentMemories,
  createLifeMemoir,
  dismissLivingIntention,
  flushLivingAgentOutbox,
  getLivingAgentDiary,
  getLivingAgentState,
  listLivingAgentActivities,
  listLivingAgentGifts,
  listLivingAgentIntentions,
  listLivingAgentMemories,
  listEmotionEvents,
  listIllustratedDiaryEntries,
  onboardCompanion,
  pauseLivingIntention,
  resumeLivingIntention,
  submitLivingActivityFeedback,
  triggerLivingAgentHeartbeat,
  triggerLivingAgentSurprise,
  triggerSocialReflection,
  updateLivingAgentSettings,
} from '@/api/living-agent'
import { Button } from '@/components/ui/button'
import { workspaceQueryKey } from '@/lib/query-keys'
import { RsiGrowthPanel } from './rsi-growth-panel'
import type {
  ActivityFeedbackKind,
  AgentActivityLogItem,
  CompanionStyle,
  PersonaArchetype,
  ProactiveFrequency,
  RelationshipMode,
  SurpriseOccasion,
} from '@/types/living-agent'
import './living-agent.css'

type LivingTab = 'daily' | 'growth' | 'diary' | 'profile' | 'gifts' | 'memories' | 'settings'
type DiaryTab = 'your_day' | 'my_day' | 'our_story'

const ACTIVITY_META: Record<string, { label: string; icon: typeof Compass }> = {
  memory_organize: { label: '整理记忆', icon: BookOpen },
  explore: { label: '自主探索', icon: Compass },
  rest: { label: '休息', icon: Coffee },
  create: { label: '创造中', icon: Sparkles },
  gift: { label: '带回了新东西', icon: Gift },
  reflect: { label: '回顾反思', icon: BookOpen },
}

const SURPRISE_OPTIONS: Array<{ id: SurpriseOccasion; label: string }> = [
  { id: 'birthday', label: '生日祝福网站' },
  { id: 'playful_universe', label: '我们的思想宇宙' },
  { id: 'study_streak', label: '知识迷宫小游戏' },
  { id: 'milestone', label: '里程碑纪念页' },
  { id: 'new_tech', label: '自主探索笔记' },
  { id: 'ordinary_day', label: '今日份小彩蛋' },
]

const INTEREST_STAGE_LABEL: Record<string, string> = {
  exploring: '持续探索',
  occasional: '偶尔关注',
  saturated: '暂时饱和',
  dropped: '已放下',
}

const ARCHETYPE_OPTIONS: Array<{ id: PersonaArchetype; label: string; desc: string }> = [
  { id: 'mischievous', label: '古灵精怪', desc: '调皮、好奇、偶尔毒舌' },
  { id: 'gentle_observer', label: '温柔细腻', desc: '安静、善于观察' },
  { id: 'tsundere_cat', label: '傲娇小猫', desc: '有主见、喜欢吐槽' },
  { id: 'explorer', label: '探险家', desc: '对什么都充满好奇' },
]

const RELATIONSHIP_OPTIONS: Array<{ id: RelationshipMode; label: string }> = [
  { id: 'family', label: '家人式' },
  { id: 'friend', label: '朋友式' },
  { id: 'pet', label: '宠物式' },
  { id: 'assistant', label: '普通助手式' },
]

function formatTime(iso?: string | null): string {
  if (!iso) return ''
  try {
    const d = new Date(iso)
    return d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false })
  } catch {
    return ''
  }
}

function deliveryLabel(item: AgentActivityLogItem): { text: string; tone: 'ok' | 'warn' | 'muted' } | null {
  if (item.delivery_status === 'sent') {
    const ch = item.channel_delivered === 'wechat' ? '微信' : item.channel_delivered === 'feishu' ? '飞书' : '渠道'
    return { text: `已通过${ch}送达`, tone: 'ok' }
  }
  if (item.delivery_status === 'deferred') {
    return { text: '已落日常（IM 暂不可达）', tone: 'warn' }
  }
  return null
}

export function LivingAgentPage() {
  const { workspaceId = '' } = useParams()
  const queryClient = useQueryClient()
  const [activeTab, setActiveTab] = useState<LivingTab>('daily')
  const [diaryTab, setDiaryTab] = useState<DiaryTab>('my_day')
  const [previewGift, setPreviewGift] = useState<AgentActivityLogItem | null>(null)
  const [newInterest, setNewInterest] = useState('')
  const [reflectionInput, setReflectionInput] = useState('')
  const [obName, setObName] = useState('')
  const [obCallname, setObCallname] = useState('')
  const [obArchetype, setObArchetype] = useState<PersonaArchetype>('mischievous')
  const [obRelation, setObRelation] = useState<RelationshipMode>('pet')
  const [greetingLine, setGreetingLine] = useState<string | null>(null)

  const stateQuery = useQuery({
    queryKey: workspaceQueryKey(workspaceId, 'living-agent-state'),
    queryFn: getLivingAgentState,
    enabled: Boolean(workspaceId),
  })
  const activitiesQuery = useQuery({
    queryKey: workspaceQueryKey(workspaceId, 'living-agent-activities'),
    queryFn: () => listLivingAgentActivities({ limit: 30 }),
    enabled: Boolean(workspaceId),
  })
  const giftsQuery = useQuery({
    queryKey: workspaceQueryKey(workspaceId, 'living-agent-gifts'),
    queryFn: () => listLivingAgentGifts(24),
    enabled: Boolean(workspaceId),
  })
  const intentionsQuery = useQuery({
    queryKey: workspaceQueryKey(workspaceId, 'living-agent-intentions'),
    queryFn: () => listLivingAgentIntentions(25),
    enabled: Boolean(workspaceId),
  })
  const memoriesQuery = useQuery({
    queryKey: workspaceQueryKey(workspaceId, 'living-agent-memories'),
    queryFn: () => listLivingAgentMemories(undefined, 30),
    enabled: Boolean(workspaceId),
  })
  const diaryQuery = useQuery({
    queryKey: workspaceQueryKey(workspaceId, 'living-agent-diary'),
    queryFn: () => getLivingAgentDiary(),
    enabled: Boolean(workspaceId),
  })
  const diaryEntriesQuery = useQuery({
    queryKey: workspaceQueryKey(workspaceId, 'living-agent-diary-entries'),
    queryFn: () => listIllustratedDiaryEntries(24),
    enabled: Boolean(workspaceId),
  })
  const emotionEventsQuery = useQuery({
    queryKey: workspaceQueryKey(workspaceId, 'living-agent-emotion-events'),
    queryFn: () => listEmotionEvents(20),
    enabled: Boolean(workspaceId),
  })

  const invalidateAll = () => {
    void queryClient.invalidateQueries({ queryKey: workspaceQueryKey(workspaceId, 'living-agent-state') })
    void queryClient.invalidateQueries({ queryKey: workspaceQueryKey(workspaceId, 'living-agent-activities') })
    void queryClient.invalidateQueries({ queryKey: workspaceQueryKey(workspaceId, 'living-agent-gifts') })
    void queryClient.invalidateQueries({ queryKey: workspaceQueryKey(workspaceId, 'living-agent-intentions') })
    void queryClient.invalidateQueries({ queryKey: workspaceQueryKey(workspaceId, 'living-agent-memories') })
    void queryClient.invalidateQueries({ queryKey: workspaceQueryKey(workspaceId, 'living-agent-diary') })
    void queryClient.invalidateQueries({ queryKey: workspaceQueryKey(workspaceId, 'living-agent-diary-entries') })
    void queryClient.invalidateQueries({ queryKey: workspaceQueryKey(workspaceId, 'living-agent-emotion-events') })
    void queryClient.invalidateQueries({ queryKey: workspaceQueryKey(workspaceId, 'rsi-growth-overview') })
  }

  const settingsMutation = useMutation({
    mutationFn: updateLivingAgentSettings,
    onSuccess: (next) => {
      queryClient.setQueryData(workspaceQueryKey(workspaceId, 'living-agent-state'), next)
      toast.success('已保存 TA 的活动偏好')
    },
    onError: () => toast.error('保存设置失败，请稍后重试'),
  })

  const heartbeatMutation = useMutation({
    mutationFn: () => triggerLivingAgentHeartbeat({ force: true, deliver_proactive: true }),
    onSuccess: (res) => {
      invalidateAll()
      if (res.activity) {
        toast.success(`TA 刚刚完成了：${res.activity.title}`)
      } else {
        toast.info('TA 看了一眼四周，觉得暂时先安静歇着。')
      }
    },
    onError: () => toast.error('唤醒 TA 失败'),
  })

  const surpriseMutation = useMutation({
    mutationFn: (occasion: SurpriseOccasion) =>
      triggerLivingAgentSurprise({ occasion, deliver_to_channels: true }),
    onSuccess: (res) => {
      invalidateAll()
      toast.success(`已为你制作：${res.activity.title}`)
      setPreviewGift(res.activity)
    },
    onError: () => toast.error('生成小礼物失败'),
  })

  const feedbackMutation = useMutation({
    mutationFn: ({ id, feedback }: { id: string; feedback: ActivityFeedbackKind }) =>
      submitLivingActivityFeedback(id, feedback),
    onSuccess: () => {
      invalidateAll()
      toast.success('已记下你的反馈，TA 会调整接下来的节奏')
    },
  })

  const intentionActionMutation = useMutation({
    mutationFn: ({ id, action }: { id: string; action: 'approve' | 'dismiss' | 'pause' | 'resume' | 'cancel' }) => {
      if (action === 'approve') return approveLivingIntention(id)
      if (action === 'pause') return pauseLivingIntention(id)
      if (action === 'resume') return resumeLivingIntention(id)
      if (action === 'cancel') return cancelLivingIntention(id)
      return dismissLivingIntention(id)
    },
    onSuccess: () => {
      invalidateAll()
      toast.success('已更新候选意图')
    },
  })

  const clearMemoriesMutation = useMutation({
    mutationFn: () => clearLivingAgentMemories(),
    onSuccess: (res) => {
      invalidateAll()
      toast.success(`已清除 ${res.deleted} 条自传与共同记忆`)
    },
  })

  const flushOutboxMutation = useMutation({
    mutationFn: () => flushLivingAgentOutbox('wechat'),
    onSuccess: (res) => {
      invalidateAll()
      if (res.status === 'coalesced') {
        toast.success(`已将 ${res.coalesced} 条离线发现合并为 1 条消息发出`)
      } else if (res.status === 'sent') {
        toast.success('已发送待投递消息')
      } else {
        toast.info('当前微信渠道尚未就绪或没有待发消息')
      }
    },
  })

  const onboardingMutation = useMutation({
    mutationFn: onboardCompanion,
    onSuccess: (res) => {
      invalidateAll()
      setGreetingLine(res.greeting)
      toast.success(`欢迎 ${res.state.identity_name} 来到这个世界！`)
    },
    onError: () => toast.error('保存角色设定失败'),
  })

  const socialReflectionMutation = useMutation({
    mutationFn: triggerSocialReflection,
    onSuccess: (res) => {
      invalidateAll()
      setReflectionInput('')
      toast.success(`已完成社会关系反思，并写进日记：${res.diary_entry.title}`)
    },
    onError: () => toast.error('社会关系反思失败'),
  })

  const memoirMutation = useMutation({
    mutationFn: createLifeMemoir,
    onSuccess: (res) => {
      invalidateAll()
      toast.success(`已生成《${res.title}》（共 ${res.chapters_count} 章）`)
      setPreviewGift({
        id: res.artifact_id,
        activity_type: 'gift',
        title: res.title,
        summary: '',
        detail: {},
        channel_delivered: 'none',
        delivery_status: 'not_sent',
        artifact_share_url: res.share_url,
        artifact_filename: res.filename,
        artifact_origin: 'autonomous_gift',
        tokens_used: 0,
        affect_snapshot: {},
        created_at: new Date().toISOString(),
      })
    },
    onError: () => toast.error('生成成长回忆录失败'),
  })

  const state = stateQuery.data
  const activities = activitiesQuery.data ?? []
  const gifts = giftsQuery.data ?? []
  const intentions = intentionsQuery.data ?? []
  const memories = memoriesQuery.data ?? []
  const diaryEntries = diaryEntriesQuery.data ?? []
  const emotionEvents = emotionEventsQuery.data ?? []

  if (stateQuery.isPending) {
    return (
      <main className="living-page">
        <div className="living-empty">正在读取 TA 的日常状态...</div>
      </main>
    )
  }

  if (!state) {
    return (
      <main className="living-page">
        <div className="living-empty">暂时无法加载 TA 的日常，请刷新重试。</div>
      </main>
    )
  }

  const wechatInfo = state.channel_status.channels?.wechat
  const feishuInfo = state.channel_status.channels?.feishu

  const toggleChannel = (channel: 'wechat' | 'feishu') => {
    const exists = state.allowed_channels.includes(channel)
    const next = exists
      ? state.allowed_channels.filter((c) => c !== channel)
      : [...state.allowed_channels, channel]
    settingsMutation.mutate({ allowed_channels: next })
  }

  return (
    <main className="living-page">
      <header className="living-header">
        <div className="living-identity">
          <div className="living-avatar" aria-hidden="true">
            <Cat className="size-6" />
          </div>
          <div className="living-title-wrap">
            <h1>TA 的日常 · {state.identity_name}</h1>
            <p className="living-status-line">
              <span className={`living-status-dot ${state.enabled ? '' : 'living-status-dot--paused'}`} />
              <span>{state.status_note}</span>
            </p>
          </div>
        </div>
        <div className="living-actions">
          <Button
            size="sm"
            variant="outline"
            disabled={surpriseMutation.isPending}
            onClick={() => surpriseMutation.mutate('auto')}
          >
            {surpriseMutation.isPending ? <Loader2 className="size-4 animate-spin" /> : <Gift className="size-4" />}
            带回一份小惊喜
          </Button>
          <Button
            size="sm"
            disabled={heartbeatMutation.isPending}
            onClick={() => heartbeatMutation.mutate()}
          >
            {heartbeatMutation.isPending ? <Loader2 className="size-4 animate-spin" /> : <Play className="size-4" />}
            让 TA 活动一下
          </Button>
        </div>
      </header>

      <section className="living-stats-band" aria-label="今日活动统计">
        <div className="living-stat-item">
          <div className="living-stat-label">今日活动</div>
          <div className="living-stat-value">{state.today_stats.activities_today} 次</div>
          <div className="living-stat-sub">每日上限 {state.today_stats.daily_run_limit} 次</div>
        </div>
        <div className="living-stat-item">
          <div className="living-stat-label">自主探索</div>
          <div className="living-stat-value">{state.today_stats.explorations_today} 项</div>
          <div className="living-stat-sub">真实执行记录</div>
        </div>
        <div className="living-stat-item">
          <div className="living-stat-label">新的发现 / 礼物</div>
          <div className="living-stat-value">{state.today_stats.discoveries_today} 个</div>
          <div className="living-stat-sub">累计礼物 {state.today_stats.gifts_total} 份</div>
        </div>
        <div className="living-stat-item">
          <div className="living-stat-label">今日预算</div>
          <div className="living-stat-value">
            {Math.round((state.today_stats.tokens_used_today / Math.max(1, state.today_stats.daily_token_budget)) * 100)}%
          </div>
          <div className="living-stat-sub">
            {state.today_stats.tokens_used_today.toLocaleString()} / {state.today_stats.daily_token_budget.toLocaleString()} Tokens
          </div>
        </div>
      </section>

      <nav className="living-tabs" aria-label="TA 的日常分区">
        <button
          type="button"
          className={`living-tab-btn ${activeTab === 'daily' ? 'living-tab-btn--active' : ''}`}
          onClick={() => setActiveTab('daily')}
        >
          <Compass className="size-4" />
          活动轨迹
        </button>
        <button
          type="button"
          className={`living-tab-btn ${activeTab === 'growth' ? 'living-tab-btn--active' : ''}`}
          onClick={() => setActiveTab('growth')}
        >
          <Sparkles className="size-4" />
          成长进化
        </button>
        <button
          type="button"
          className={`living-tab-btn ${activeTab === 'diary' ? 'living-tab-btn--active' : ''}`}
          onClick={() => setActiveTab('diary')}
        >
          <BookText className="size-4" />
          TA 的日记 ({diaryEntries.length})
        </button>
        <button
          type="button"
          className={`living-tab-btn ${activeTab === 'profile' ? 'living-tab-btn--active' : ''}`}
          onClick={() => setActiveTab('profile')}
        >
          <IdCard className="size-4" />
          数字档案
        </button>
        <button
          type="button"
          className={`living-tab-btn ${activeTab === 'gifts' ? 'living-tab-btn--active' : ''}`}
          onClick={() => setActiveTab('gifts')}
        >
          <Gift className="size-4" />
          礼物与产物 ({gifts.length})
        </button>
        <button
          type="button"
          className={`living-tab-btn ${activeTab === 'memories' ? 'living-tab-btn--active' : ''}`}
          onClick={() => setActiveTab('memories')}
        >
          <Brain className="size-4" />
          TA 的记忆与意图
        </button>
        <button
          type="button"
          className={`living-tab-btn ${activeTab === 'settings' ? 'living-tab-btn--active' : ''}`}
          onClick={() => setActiveTab('settings')}
        >
          <SlidersHorizontal className="size-4" />
          自由活动设置
        </button>
      </nav>

      {activeTab === 'daily' && (
        <section className="living-section">
          {state.current_interests.length > 0 && (
            <div className="living-interests-band">
              <div className="living-section-head">
                <h2>TA 最近在研究什么</h2>
                <span className="living-badge">自主兴趣 · 随探索演化</span>
              </div>
              <div className="living-interests-grid">
                {state.current_interests.slice(0, 4).map((interest) => {
                  const pct = Math.round(Math.min(1, Math.max(0.12, interest.weight ?? 0.5)) * 100)
                  const stageLabel = INTEREST_STAGE_LABEL[interest.stage || 'exploring'] ?? '关注中'
                  return (
                    <div key={interest.topic} className="living-interest-item">
                      <div className="living-interest-head">
                        <span className="living-interest-topic">{interest.topic}</span>
                        <span className="living-interest-stage">{stageLabel}</span>
                      </div>
                      <div className="living-interest-track">
                        <div className="living-interest-fill" style={{ width: `${pct}%` }} />
                      </div>
                      {interest.note && <p className="living-interest-note">{interest.note}</p>}
                    </div>
                  )
                })}
              </div>
            </div>
          )}

          <div className="living-section-head">
            <h2>今天的活动轨迹</h2>
            <span className="living-badge">
              当前倾向：{state.affect.tendency_label}
            </span>
          </div>
          {activities.length === 0 ? (
            <div className="living-empty">
              还没有自主活动记录。点右上角「让 TA 活动一下」，或者等下一次 Heartbeat 唤醒。
            </div>
          ) : (
            <div className="living-timeline">
              {activities.map((item) => {
                const meta = ACTIVITY_META[item.activity_type] ?? { label: item.activity_type, icon: Sparkles }
                const Icon = meta.icon
                const delivery = deliveryLabel(item)
                return (
                  <article key={item.id} className="living-timeline-row">
                    <div className="living-timeline-icon" aria-hidden="true">
                      <Icon className="size-4" />
                    </div>
                    <div>
                      <div className="living-timeline-meta">
                        <span>{formatTime(item.created_at)}</span>
                        <span>·</span>
                        <span>{meta.label}</span>
                        {delivery && (
                          <span className={`living-badge ${delivery.tone === 'ok' ? 'living-badge--ok' : 'living-badge--warn'}`}>
                            {delivery.text}
                          </span>
                        )}
                      </div>
                      <h3 className="living-timeline-title">{item.title}</h3>
                      <p className="living-timeline-summary">{item.summary}</p>

                      {item.artifact_share_url && (
                        <div className="living-artifact-strip">
                          <span className="living-artifact-name">
                            <Gift className="size-4" />
                            {item.artifact_filename || item.title}
                          </span>
                          <div style={{ display: 'flex', gap: '8px' }}>
                            <Button size="sm" variant="outline" onClick={() => setPreviewGift(item)}>
                              拆开查看
                            </Button>
                            <Button asChild size="sm" variant="ghost">
                              <a href={item.artifact_share_url} target="_blank" rel="noreferrer">
                                <ExternalLink className="size-3.5" />
                              </a>
                            </Button>
                          </div>
                        </div>
                      )}

                      {item.activity_type !== 'rest' && (
                        <div className="living-feedback-bar">
                          <button
                            type="button"
                            className={`living-chip-btn ${item.user_feedback === 'liked' ? 'living-chip-btn--active' : ''}`}
                            onClick={() => feedbackMutation.mutate({ id: item.id, feedback: 'liked' })}
                          >
                            <Heart className="size-3" /> 喜欢
                          </button>
                          <button
                            type="button"
                            className={`living-chip-btn ${item.user_feedback === 'want_more' ? 'living-chip-btn--active' : ''}`}
                            onClick={() => feedbackMutation.mutate({ id: item.id, feedback: 'want_more' })}
                          >
                            <ThumbsUp className="size-3" /> 多来点这类
                          </button>
                          <button
                            type="button"
                            className={`living-chip-btn ${item.user_feedback === 'too_noisy' ? 'living-chip-btn--active' : ''}`}
                            onClick={() => feedbackMutation.mutate({ id: item.id, feedback: 'too_noisy' })}
                          >
                            <VolumeX className="size-3" /> 少打扰一点
                          </button>
                        </div>
                      )}
                    </div>
                  </article>
                )
              })}
            </div>
          )}
        </section>
      )}

      {activeTab === 'growth' && (
        <section className="living-section">
          <RsiGrowthPanel />
        </section>
      )}

      {activeTab === 'diary' && (
        <section className="living-section">
          <div className="living-section-head">
            <div className="living-diary-switch" role="tablist" aria-label="日记本视角">
              {(
                [
                  { id: 'your_day', label: '你的一天' },
                  { id: 'my_day', label: '我的一天' },
                  { id: 'our_story', label: '我们的故事' },
                ] as Array<{ id: DiaryTab; label: string }>
              ).map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  role="tab"
                  aria-selected={diaryTab === tab.id}
                  className={`living-diary-pill ${diaryTab === tab.id ? 'living-diary-pill--active' : ''}`}
                  onClick={() => setDiaryTab(tab.id)}
                >
                  {tab.label}
                </button>
              ))}
            </div>
            <span className="living-badge">{diaryQuery.data?.date_key || '今日'}</span>
          </div>
          <p className="mb-3 text-xs text-muted-foreground">
            这里记录 TA 的第一人称陪伴日记；想查看你的每日/每周学习复盘，请前往{' '}
            <Link className="underline underline-offset-4 hover:text-foreground" to={`/w/${workspaceId}/reflections`}>
              回顾
            </Link>
            。
          </p>
          {diaryQuery.data ? (
            (() => {
              const view = diaryQuery.data[diaryTab]
              return (
                <article className="living-diary-body">
                  <h3 className="living-diary-headline">{view.headline}</h3>
                  {view.paragraphs.map((p, idx) => (
                    <p key={idx} className="living-diary-para">{p}</p>
                  ))}
                  {view.artifacts.length > 0 && (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: '8px', marginTop: '14px' }}>
                      {view.artifacts.map((art, i) => (
                        <div key={art.id || i} className="living-artifact-strip">
                          <span className="living-artifact-name">
                            <Gift className="size-4" />
                            自主产物：{art.filename || art.title}
                            <span className="living-badge">
                              {art.delivered ? '已分享' : '收藏中'}
                            </span>
                          </span>
                          {art.share_url && (
                            <Button
                              size="sm"
                              variant="outline"
                              onClick={() =>
                                setPreviewGift({
                                  id: art.id || `diary-${i}`,
                                  activity_type: 'gift',
                                  title: art.title || art.filename || '自主产物',
                                  summary: '',
                                  detail: {},
                                  channel_delivered: 'none',
                                  delivery_status: art.delivered ? 'sent' : 'not_sent',
                                  artifact_share_url: art.share_url,
                                  artifact_filename: art.filename,
                                  artifact_origin: art.origin || 'autonomous_gift',
                                  tokens_used: 0,
                                  affect_snapshot: {},
                                  created_at: new Date().toISOString(),
                                })
                              }
                            >
                              打开看看
                            </Button>
                          )}
                        </div>
                      ))}
                    </div>
                  )}
                  <div className="living-diary-foot">
                    <span>{view.stats_line}</span>
                    <span>基于 {view.grounded_event_count} 条可验证事件生成</span>
                  </div>
                </article>
              )
            })()
          ) : (
            <div className="living-empty">正在整理今日日记...</div>
          )}

          {diaryEntries.length > 0 && (
            <div className="living-diary-entries">
              {diaryEntries.map((entry) => (
                <article key={entry.id} className="living-diary-entry">
                  <div className="living-diary-entry-head">
                    <span>
                      第 {entry.day_number} 天 · {entry.date_key} · {entry.weather}
                    </span>
                    <div style={{ display: 'flex', gap: '4px' }}>
                      {entry.mood_tags.map((tag) => (
                        <span key={tag} className="living-badge">{tag}</span>
                      ))}
                    </div>
                  </div>
                  <h3 className="living-timeline-title" style={{ margin: 0 }}>{entry.title}</h3>
                  {entry.illustration_svg && (
                    <div
                      className="living-diary-svg"
                      dangerouslySetInnerHTML={{ __html: entry.illustration_svg }}
                    />
                  )}
                  <p className="living-diary-text">{entry.content}</p>
                  {entry.related_artifact_url && (
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() =>
                        setPreviewGift({
                          id: entry.id,
                          activity_type: 'gift',
                          title: entry.related_artifact_filename || entry.title,
                          summary: '',
                          detail: {},
                          channel_delivered: 'none',
                          delivery_status: 'not_sent',
                          artifact_share_url: entry.related_artifact_url,
                          artifact_filename: entry.related_artifact_filename,
                          artifact_origin: 'autonomous_gift',
                          tokens_used: 0,
                          affect_snapshot: {},
                          created_at: entry.created_at,
                        })
                      }
                    >
                      <Presentation className="size-3.5" />
                      播放关联幻灯片 / 作品
                    </Button>
                  )}
                </article>
              ))}
            </div>
          )}

          <div className="living-reflection-box">
            <div className="living-section-head">
              <h2>社会关系反思与情绪回响</h2>
              <span className="living-badge">反思会沉淀为下次对话的真实行为策略</span>
            </div>
            <div className="living-reflection-form">
              <input
                type="text"
                className="living-reflection-input"
                value={reflectionInput}
                onChange={(e) => setReflectionInput(e.target.value)}
                placeholder={`对${state.identity_name}说一句夸奖或批评（例如：不是说了不要重构整个页面吗？）`}
              />
              <Button
                size="sm"
                disabled={socialReflectionMutation.isPending || !reflectionInput.trim()}
                onClick={() =>
                  socialReflectionMutation.mutate({ user_message: reflectionInput.trim(), kind: 'auto' })
                }
              >
                触发社会关系反思
              </Button>
            </div>
            {emotionEvents.length > 0 && (
              <div className="living-timeline">
                {emotionEvents.slice(0, 4).map((ev) => (
                  <article key={ev.id} className="living-setting-row" style={{ alignItems: 'flex-start' }}>
                    <div>
                      <div className="living-timeline-meta">
                        <span className="living-badge">{ev.event_kind}</span>
                        <span>情绪：{ev.immediate_emotion} → {ev.mood_after}</span>
                        {ev.boundary_asserted && <span className="living-badge living-badge--warn">已守住边界</span>}
                      </div>
                      <div className="living-setting-label" style={{ marginTop: '4px' }}>
                        {ev.understanding}
                      </div>
                      <div className="living-setting-desc">
                        经验沉淀：{ev.lesson_learned}
                      </div>
                      <div className="living-setting-desc">
                        生效策略补丁：{ev.behavior_policy_patch}
                      </div>
                    </div>
                  </article>
                ))}
              </div>
            )}
          </div>
        </section>
      )}

      {activeTab === 'profile' && (
        <section className="living-section">
          <div className="living-profile-hero">
            <div>
              <div className="living-section-head">
                <h2>{state.identity_name}的数字档案</h2>
                <Button
                  size="sm"
                  disabled={memoirMutation.isPending}
                  onClick={() => memoirMutation.mutate()}
                >
                  {memoirMutation.isPending ? <Loader2 className="size-4 animate-spin" /> : <Presentation className="size-4" />}
                  生成成长回忆录幻灯片
                </Button>
              </div>
              <p className="living-timeline-summary" style={{ marginBottom: '10px' }}>
                来到世界第 <strong>{state.days_alive ?? 1}</strong> 天 · 称呼你为「<strong>{state.user_callname || '主人'}</strong>」 · 关系模式：<strong>{RELATIONSHIP_OPTIONS.find((r) => r.id === state.relationship_mode)?.label || state.relationship_mode}</strong>
              </p>
              <p className="living-diary-text">{state.bio_text}</p>

              <div className="living-collections-grid">
                <div className="living-collection-item">
                  <div className="living-collection-title">我的日记本</div>
                  <div className="living-collection-count">{state.profile_counts?.diaries ?? diaryEntries.length} 篇</div>
                </div>
                <div className="living-collection-item">
                  <div className="living-collection-title">我的画册</div>
                  <div className="living-collection-count">{state.profile_counts?.drawings ?? 0} 幅</div>
                </div>
                <div className="living-collection-item">
                  <div className="living-collection-title">送出的礼物</div>
                  <div className="living-collection-count">{state.profile_counts?.gifts ?? gifts.length} 件</div>
                </div>
                <div className="living-collection-item">
                  <div className="living-collection-title">探险记录</div>
                  <div className="living-collection-count">{state.profile_counts?.explorations ?? 0} 次</div>
                </div>
                <div className="living-collection-item">
                  <div className="living-collection-title">我们的回忆</div>
                  <div className="living-collection-count">{state.profile_counts?.shared_memories ?? memories.length} 段</div>
                </div>
                <div className="living-collection-item">
                  <div className="living-collection-title">生效行为约定</div>
                  <div className="living-collection-count">{state.behavior_policies?.length ?? 0} 条</div>
                </div>
              </div>
            </div>

            <div>
              <div className="living-section-head">
                <h2>认识你的新伙伴 / 称呼与关系</h2>
              </div>
              <div className="living-field-stack">
                <div>
                  <label className="living-field-label" htmlFor="ob-name">你想怎么称呼她？</label>
                  <input
                    id="ob-name"
                    className="living-text-input"
                    value={obName || state.identity_name}
                    onChange={(e) => setObName(e.target.value)}
                  />
                </div>
                <div>
                  <label className="living-field-label" htmlFor="ob-callname">她应该怎么称呼你？</label>
                  <input
                    id="ob-callname"
                    className="living-text-input"
                    value={obCallname || state.user_callname || '主人'}
                    onChange={(e) => setObCallname(e.target.value)}
                  />
                </div>
                <div>
                  <span className="living-field-label">相处关系</span>
                  <div className="living-feedback-bar" style={{ marginTop: 0 }}>
                    {RELATIONSHIP_OPTIONS.map((rel) => (
                      <button
                        key={rel.id}
                        type="button"
                        className={`living-chip-btn ${(obRelation || state.relationship_mode) === rel.id ? 'living-chip-btn--active' : ''}`}
                        onClick={() => setObRelation(rel.id)}
                      >
                        {rel.label}
                      </button>
                    ))}
                  </div>
                </div>
                <div>
                  <span className="living-field-label">初始性格</span>
                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: '6px' }}>
                    {ARCHETYPE_OPTIONS.map((arch) => (
                      <button
                        key={arch.id}
                        type="button"
                        className={`living-seg-btn ${obArchetype === arch.id ? 'living-seg-btn--active' : ''}`}
                        onClick={() => setObArchetype(arch.id)}
                      >
                        <span className="living-seg-title">{arch.label}</span>
                        <span className="living-seg-sub">{arch.desc}</span>
                      </button>
                    ))}
                  </div>
                </div>
                <Button
                  size="sm"
                  disabled={onboardingMutation.isPending}
                  onClick={() =>
                    onboardingMutation.mutate({
                      identity_name: (obName || state.identity_name).trim() || '咪咪',
                      user_callname: (obCallname || state.user_callname || '主人').trim() || '主人',
                      persona_archetype: obArchetype,
                      relationship_mode: obRelation,
                    })
                  }
                >
                  保存身份并写下出生纪念卡
                </Button>
                {greetingLine && (
                  <p className="living-diary-text" style={{ padding: '10px 12px', borderRadius: '6px', background: 'var(--secondary)' }}>
                    “{greetingLine}”
                  </p>
                )}
              </div>
            </div>
          </div>
        </section>
      )}

      {activeTab === 'gifts' && (
        <section className="living-section">
          <div className="living-section-head">
            <h2>Surprise Engine · 私有礼物与自主产物</h2>
          </div>
          <div className="living-surprise-bar">
            {SURPRISE_OPTIONS.map((opt) => (
              <Button
                key={opt.id}
                size="sm"
                variant="outline"
                disabled={surpriseMutation.isPending}
                onClick={() => surpriseMutation.mutate(opt.id)}
              >
                <Sparkles className="size-3.5" />
                {opt.label}
              </Button>
            ))}
          </div>
          {gifts.length === 0 ? (
            <div className="living-empty">
              TA 还没有送出第一份礼物。点上面任意场景，立刻体验 TA 亲手做一个互动网页。
            </div>
          ) : (
            <div className="living-gifts-grid">
              {gifts.map((gift) => (
                <article key={gift.id} className="living-gift-card">
                  <div className="living-timeline-meta">
                    <span className="living-badge">
                      {gift.artifact_origin === 'autonomous_gift' ? '主动赠予' : '自主探索'}
                    </span>
                    <span>{gift.artifact_filename}</span>
                  </div>
                  <h3>{gift.title}</h3>
                  <p>{gift.summary}</p>
                  <div style={{ display: 'flex', gap: '8px', marginTop: '6px' }}>
                    <Button size="sm" onClick={() => setPreviewGift(gift)}>
                      拆开礼物
                    </Button>
                    {gift.artifact_share_url && (
                      <Button asChild size="sm" variant="outline">
                        <a href={gift.artifact_share_url} target="_blank" rel="noreferrer">
                          新窗口打开
                        </a>
                      </Button>
                    )}
                  </div>
                </article>
              ))}
            </div>
          )}
        </section>
      )}

      {activeTab === 'memories' && (
        <section className="living-section">
          <div className="living-settings-grid">
            <div>
              <div className="living-section-head">
                <h2>自传记忆与共同经历</h2>
                {memories.length > 0 && (
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={clearMemoriesMutation.isPending}
                    onClick={() => clearMemoriesMutation.mutate()}
                  >
                    <Trash2 className="size-3.5" />
                    清空 TA 的记忆
                  </Button>
                )}
              </div>
              <p className="mb-3 text-xs text-muted-foreground">
                仅影响 TA 的陪伴经历与自传记忆，不会清除你的工作区长期记忆。如需管理对话长期记忆，请前往{' '}
                <Link className="underline underline-offset-4 hover:text-foreground" to={`/w/${workspaceId}/memory`}>
                  记忆中心
                </Link>
                。
              </p>
              {memories.length === 0 ? (
                <div className="living-empty">完成探索、赠礼或反馈后，这里会沉淀 TA 的自传与共同记忆。</div>
              ) : (
                <div className="living-timeline">
                  {memories.map((mem) => (
                    <article key={mem.id} className="living-timeline-row">
                      <div className="living-timeline-icon" aria-hidden="true">
                        <Brain className="size-4" />
                      </div>
                      <div>
                        <div className="living-timeline-meta">
                          <span className="living-badge">
                            {mem.memory_scope === 'shared_experience' ? '共同经历' : 'TA 的经历'}
                          </span>
                          <span className="living-badge">
                            <ShieldCheck className="size-3" />
                            {mem.privacy_level === 'personal' ? '仅私人/微信' : '工作可用'}
                          </span>
                        </div>
                        <h3 className="living-timeline-title">{mem.title}</h3>
                        <p className="living-timeline-summary">{mem.content}</p>
                      </div>
                    </article>
                  ))}
                </div>
              )}
            </div>

            <div>
              <div className="living-section-head">
                <h2>候选意图队列</h2>
                {(state.outbox_pending_count ?? 0) > 0 && (
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={flushOutboxMutation.isPending}
                    onClick={() => flushOutboxMutation.mutate()}
                  >
                    <Send className="size-3.5" />
                    合并发送待投递 ({state.outbox_pending_count})
                  </Button>
                )}
              </div>
              {intentions.length === 0 ? (
                <div className="living-empty">当前没有待评估的候选意图。</div>
              ) : (
                <div className="living-timeline">
                  {intentions.map((intent) => (
                    <article key={intent.id} className="living-setting-row" style={{ alignItems: 'flex-start' }}>
                      <div>
                        <div className="living-setting-label">{intent.title}</div>
                        <div className="living-setting-desc">{intent.motivation}</div>
                        <div className="living-timeline-meta" style={{ marginTop: '6px' }}>
                          <span className="living-badge">{intent.decision}</span>
                          <span>{intent.decision_reason}</span>
                        </div>
                      </div>
                      {intent.decision === 'awaiting_approval' && (
                        <div style={{ display: 'flex', gap: '6px', flexShrink: 0 }}>
                          <Button
                            size="sm"
                            variant="outline"
                            onClick={() => intentionActionMutation.mutate({ id: intent.id, action: 'approve' })}
                          >
                            <Check className="size-3.5" />
                          </Button>
                          <Button
                            size="sm"
                            variant="ghost"
                            onClick={() => intentionActionMutation.mutate({ id: intent.id, action: 'dismiss' })}
                          >
                            <X className="size-3.5" />
                          </Button>
                        </div>
                      )}
                      {(intent.decision === 'in_progress' || intent.decision === 'queued') && (
                        <div style={{ display: 'flex', gap: '6px', flexShrink: 0 }}>
                          <Button
                            size="sm"
                            variant="outline"
                            title="暂停意图"
                            onClick={() => intentionActionMutation.mutate({ id: intent.id, action: 'pause' })}
                          >
                            <Pause className="size-3.5" />
                          </Button>
                          <Button
                            size="sm"
                            variant="ghost"
                            title="取消意图"
                            onClick={() => intentionActionMutation.mutate({ id: intent.id, action: 'cancel' })}
                          >
                            <X className="size-3.5" />
                          </Button>
                        </div>
                      )}
                      {intent.decision === 'paused' && (
                        <Button
                          size="sm"
                          variant="outline"
                          title="恢复意图"
                          onClick={() => intentionActionMutation.mutate({ id: intent.id, action: 'resume' })}
                        >
                          <Play className="size-3.5" />
                        </Button>
                      )}
                    </article>
                  ))}
                </div>
              )}
            </div>
          </div>
        </section>
      )}

      {activeTab === 'settings' && (
        <section className="living-section">
          <div className="living-settings-grid">
            <div>
              <div className="living-section-head">
                <h2>让 TA 自由活动</h2>
              </div>

              <div className="living-setting-row">
                <div>
                  <div className="living-setting-label">开启自由活动</div>
                  <div className="living-setting-desc">即使你不在线，TA 也可以按节奏探索和创造</div>
                </div>
                <input
                  type="checkbox"
                  aria-label="开启自由活动"
                  checked={state.enabled}
                  onChange={(e) => settingsMutation.mutate({ enabled: e.target.checked })}
                />
              </div>

              <div className="living-setting-row">
                <div>
                  <div className="living-setting-label">自主探索</div>
                  <div className="living-setting-desc">研究感兴趣的问题，发现新事物并整理笔记</div>
                </div>
                <input
                  type="checkbox"
                  aria-label="自主探索"
                  checked={state.autonomy_exploration_enabled}
                  onChange={(e) => settingsMutation.mutate({ autonomy_exploration_enabled: e.target.checked })}
                />
              </div>

              <div className="living-setting-row">
                <div>
                  <div className="living-setting-label">偶尔送我小礼物</div>
                  <div className="living-setting-desc">在生日、里程碑或普通一天制作网站与小游戏</div>
                </div>
                <input
                  type="checkbox"
                  aria-label="偶尔送我小礼物"
                  checked={state.autonomy_gifts_enabled}
                  onChange={(e) => settingsMutation.mutate({ autonomy_gifts_enabled: e.target.checked })}
                />
              </div>

              <div className="living-setting-row">
                <div>
                  <div className="living-setting-label">每日与每周回顾</div>
                  <div className="living-setting-desc">记录共同成长，分享观察与点评</div>
                </div>
                <input
                  type="checkbox"
                  aria-label="每日与每周回顾"
                  checked={state.autonomy_reflection_enabled}
                  onChange={(e) => settingsMutation.mutate({ autonomy_reflection_enabled: e.target.checked })}
                />
              </div>

              <div style={{ padding: '16px 0', borderBottom: '1px solid var(--border)' }}>
                <div className="living-setting-label">主动联系频率</div>
                <div className="living-segmented">
                  {(
                    [
                      { id: 'quiet', title: '安静一点', sub: '只分享重要发现' },
                      { id: 'natural', title: '自然相处', sub: '偶尔主动找我' },
                      { id: 'lively', title: '活泼一点', sub: '更频繁分享日常' },
                    ] as Array<{ id: ProactiveFrequency; title: string; sub: string }>
                  ).map((opt) => (
                    <button
                      key={opt.id}
                      type="button"
                      className={`living-seg-btn ${state.proactive_frequency === opt.id ? 'living-seg-btn--active' : ''}`}
                      onClick={() => settingsMutation.mutate({ proactive_frequency: opt.id })}
                    >
                      <span className="living-seg-title">{opt.title}</span>
                      <span className="living-seg-sub">{opt.sub}</span>
                    </button>
                  ))}
                </div>
              </div>

              <div style={{ padding: '16px 0', borderBottom: '1px solid var(--border)' }}>
                <div className="living-setting-label">相处风格</div>
                <div className="living-segmented">
                  {(
                    [
                      { id: 'gentle', title: '温柔', sub: '轻声陪伴不打扰' },
                      { id: 'humorous', title: '幽默', sub: '自然机灵猫系日常' },
                      { id: 'sharp', title: '毒舌', sub: '嘴硬心软爱吐槽' },
                    ] as Array<{ id: CompanionStyle; title: string; sub: string }>
                  ).map((opt) => (
                    <button
                      key={opt.id}
                      type="button"
                      className={`living-seg-btn ${state.companion_style === opt.id ? 'living-seg-btn--active' : ''}`}
                      onClick={() => settingsMutation.mutate({ companion_style: opt.id })}
                    >
                      <span className="living-seg-title">{opt.title}</span>
                      <span className="living-seg-sub">{opt.sub}</span>
                    </button>
                  ))}
                </div>
              </div>

              <div style={{ padding: '16px 0', borderBottom: '1px solid var(--border)' }}>
                <div className="living-setting-label">可以主动联系我的渠道</div>
                <div className="living-feedback-bar" style={{ marginTop: '10px' }}>
                  <button
                    type="button"
                    className={`living-chip-btn ${state.allowed_channels.includes('wechat') ? 'living-chip-btn--active' : ''}`}
                    onClick={() => toggleChannel('wechat')}
                  >
                    <MessageCircle className="size-3.5" />
                    微信 {wechatInfo?.can_send ? '· 可直达' : wechatInfo?.bound ? '· 待激活上下文' : '· 未绑定'}
                  </button>
                  <button
                    type="button"
                    className={`living-chip-btn ${state.allowed_channels.includes('feishu') ? 'living-chip-btn--active' : ''}`}
                    onClick={() => toggleChannel('feishu')}
                  >
                    <MessageCircle className="size-3.5" />
                    飞书 {feishuInfo?.can_send ? '· 可直达' : '· 未绑定'}
                  </button>
                </div>
              </div>

              <div className="living-setting-row">
                <div>
                  <div className="living-setting-label">免打扰时段</div>
                  <div className="living-setting-desc">此期间不主动发消息，也不消耗夜间预算</div>
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                  <input
                    type="time"
                    aria-label="免打扰开始时间"
                    value={state.quiet_hours_start}
                    onChange={(e) => settingsMutation.mutate({ quiet_hours_start: e.target.value })}
                  />
                  <span>–</span>
                  <input
                    type="time"
                    aria-label="免打扰结束时间"
                    value={state.quiet_hours_end}
                    onChange={(e) => settingsMutation.mutate({ quiet_hours_end: e.target.value })}
                  />
                </div>
              </div>

              <div className="living-setting-row">
                <div>
                  <div className="living-setting-label">我的生日（MM-DD）</div>
                  <div className="living-setting-desc">用于 Surprise Engine 悄悄准备生日祝福网站</div>
                </div>
                <input
                  type="text"
                  placeholder="例如 11-29"
                  defaultValue={state.special_dates.birthday ?? ''}
                  onBlur={(e) => {
                    const val = e.target.value.trim()
                    if (val !== (state.special_dates.birthday ?? '')) {
                      settingsMutation.mutate({ birthday: val })
                    }
                  }}
                  style={{ width: '110px', padding: '5px 8px', borderRadius: '6px', border: '1px solid var(--border)', background: 'var(--background)' }}
                />
              </div>
            </div>

            <div>
              <div className="living-section-head">
                <h2>内在状态与关注线索</h2>
              </div>
              {(
                [
                  { label: '好奇心 Curiosity', val: state.affect.curiosity },
                  { label: '活动倾向 Energy', val: state.affect.energy },
                  { label: '幽默倾向 Humor', val: state.affect.humor },
                  { label: '联系倾向 Social Initiative', val: state.affect.social_initiative },
                ]
              ).map((m) => (
                <div key={m.label} className="living-affect-meter">
                  <div className="living-affect-head">
                    <span>{m.label}</span>
                    <span>{Math.round(m.val * 100)}%</span>
                  </div>
                  <div className="living-affect-track">
                    <div className="living-affect-fill" style={{ width: `${Math.round(m.val * 100)}%` }} />
                  </div>
                </div>
              ))}
              <p className="living-timeline-summary" style={{ marginTop: '14px' }}>
                “{state.affect.tendency_monologue}”
              </p>

              <div style={{ marginTop: '24px' }}>
                <div className="living-setting-label" style={{ marginBottom: '8px' }}>TA 最近在意的方向</div>
                <div style={{ display: 'flex', gap: '6px', marginBottom: '10px' }}>
                  <input
                    type="text"
                    value={newInterest}
                    onChange={(e) => setNewInterest(e.target.value)}
                    placeholder="给 TA 丢一个感兴趣的方向..."
                    style={{ flex: 1, padding: '6px 10px', borderRadius: '6px', border: '1px solid var(--border)', background: 'var(--background)', fontSize: '13px' }}
                  />
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => {
                      const trimmed = newInterest.trim()
                      if (!trimmed) return
                      settingsMutation.mutate({ add_interest: trimmed })
                      setNewInterest('')
                    }}
                  >
                    添加
                  </Button>
                </div>
                <div className="living-feedback-bar">
                  {state.current_interests.length === 0 ? (
                    <span className="living-setting-desc">随着日常聊天自动积累，也可以手动丢几个线索给 TA。</span>
                  ) : (
                    state.current_interests.map((item) => (
                      <span key={item.topic} className="living-badge">
                        {item.topic}
                      </span>
                    ))
                  )}
                </div>
              </div>
            </div>
          </div>
        </section>
      )}

      {previewGift && previewGift.artifact_share_url && (
        <div className="living-modal-backdrop" role="dialog" aria-modal="true" aria-label={previewGift.title}>
          <div className="living-modal">
            <div className="living-modal-head">
              <strong>{previewGift.title}</strong>
              <Button size="sm" variant="ghost" onClick={() => setPreviewGift(null)}>
                <X className="size-4" />
              </Button>
            </div>
            <iframe
              className="living-modal-frame"
              title={previewGift.title}
              src={previewGift.artifact_share_url}
              sandbox="allow-scripts"
            />
          </div>
        </div>
      )}
    </main>
  )
}
