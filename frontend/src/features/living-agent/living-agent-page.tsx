import { getLocale as uiLocale } from '@/lib/i18n'
import { tx as translateUi, useI18n as useUiLocale } from '@/lib/i18n'
import { useEffect, useMemo, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  Activity,
  ArrowRight,
  BookOpen,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Compass,
  ExternalLink,
  Gift,
  Heart,
  Loader2,
  MessageCircle,
  Pause,
  Play,
  Plus,
  Presentation,
  Send,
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
  createAgentIdentity,
  createLifeMemoir,
  dismissLivingIntention,
  flushLivingAgentOutbox,
  getLivingAgentDiary,
  getLivingAgentState,
  interactWithCompanion,
  listAgentIdentities,
  listEmotionEvents,
  listIllustratedDiaryEntries,
  listLivingAgentActivities,
  listLivingAgentEvents,
  listLivingAgentGifts,
  listLivingAgentIntentions,
  listLivingAgentMemories,
  onboardCompanion,
  pauseLivingIntention,
  resumeLivingIntention,
  submitLivingActivityFeedback,
  triggerLivingAgentHeartbeat,
  triggerLivingAgentSurprise,
  triggerSocialReflection,
  updateLivingAgentSettings,
} from '@/api/living-agent'
import { SandboxedHtmlFrame } from '@/components/resources/sandboxed-html-frame'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Switch } from '@/components/ui/switch'
import { workspaceQueryKey } from '@/lib/query-keys'
import { RsiGrowthPanel } from './rsi-growth-panel'
import { buildLifeChapters, CharacterPortraitSvg } from './character-illustrations'
import type {
  ActivityFeedbackKind,
  AgentActivityLogItem,
  CompanionStyle,
  LivingAgentSettingsPatch,
  PersonaArchetype,
  ProactiveFrequency,
  RelationshipMode,
  SurpriseOccasion,
} from '@/types/living-agent'
import './living-agent.css'

type LifeTab = 'life' | 'diary' | 'growth' | 'collection' | 'about'
type DiaryPerspectiveTab = 'my_day' | 'your_day' | 'our_story'

const INTEREST_STAGE_LABEL: Record<string, string> = {
  get exploring() { return translateUi("正在关注", "Following closely") },
  get occasional() { return translateUi("偶尔留意", "Occasionally following") },
  get saturated() { return translateUi("暂时沉淀", "On hold") },
  get dropped() { return translateUi("已放下", "Let go") },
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

const SURPRISE_OPTIONS: Array<{ id: SurpriseOccasion; label: string }> = [
  { id: 'playful_universe', label: '思想宇宙' },
  { id: 'study_streak', label: '知识迷宫' },
  { id: 'milestone', label: '里程碑纪念' },
  { id: 'birthday', label: '生日祝福页' },
  { id: 'ordinary_day', label: '今日小彩蛋' },
]

function formatTime(iso?: string | null): string {
  if (!iso) return ''
  try {
    const d = new Date(iso)
    return d.toLocaleTimeString(uiLocale(), { hour: '2-digit', minute: '2-digit', hour12: false })
  } catch {
    return ''
  }
}

function formatTodayChinese(): string {
  try {
    const d = new Date()
    const weekdays = [translateUi("星期日", "Sunday"), translateUi("星期一", "Monday"), translateUi("星期二", "Tuesday"), translateUi("星期三", "Wednesday"), translateUi("星期四", "Thursday"), translateUi("星期五", "Friday"), translateUi("星期六", "Saturday")]
    return `${d.getMonth() + 1} 月 ${d.getDate()} 日 · ${weekdays[d.getDay()]}`
  } catch {
    return ''
  }
}

function deliveryLabel(item: AgentActivityLogItem): { text: string; tone: 'ok' | 'warn' } | null {
  if (item.delivery_status === 'sent') {
    const ch = item.channel_delivered === 'wechat' ? translateUi("微信", "WeChat") : item.channel_delivered === 'feishu' ? translateUi("飞书", "Feishu") : '渠道'
    return { text: `已通过${ch}分享`, tone: 'ok' }
  }
  if (item.delivery_status === 'deferred') {
    return { text: '已收藏在空间内', tone: 'warn' }
  }
  return null
}

function diarySheetTone(entryKind: string, weather: string): string {
  if (weather.includes('雨') || entryKind.includes('criticism') || entryKind.includes('reflect')) {
    return 'life-diary-sheet--rainy'
  }
  if (entryKind === 'birth' || entryKind === 'milestone' || entryKind === 'creative_diary') {
    return 'life-diary-sheet--warm'
  }
  return ''
}

type GiftPreviewPayload =
  | { kind: 'html'; content: string }
  | { kind: 'text'; content: string }
  | { kind: 'image'; blob: Blob }

function LivingGiftPreviewBody({
  url,
  title,
  filename,
}: {
  url: string
  title: string
  filename?: string | null
}) {
  useUiLocale();
  const { data, isLoading, isError, refetch } = useQuery<GiftPreviewPayload>({
    queryKey: ['living-agent-gift-preview', url],
    queryFn: async ({ signal }) => {
      const res = await fetch(url, { signal })
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`)
      }
      const contentType = (res.headers.get('content-type') || '').toLowerCase()
      if (contentType.startsWith('image/')) {
        return { kind: 'image', blob: await res.blob() }
      }
      const content = await res.text()
      const lowerName = (filename || '').toLowerCase()
      const isHtml =
        contentType.includes('text/html') ||
        lowerName.endsWith('.html') ||
        lowerName.endsWith('.htm') ||
        /^\s*<!doctype\s+html/i.test(content) ||
        /^\s*<html[\s>]/i.test(content)
      return isHtml ? { kind: 'html', content } : { kind: 'text', content }
    },
  })

  const [imageUrl, setImageUrl] = useState<string | null>(null)
  useEffect(() => {
    if (data?.kind !== 'image') {
      setImageUrl(null)
      return
    }
    const objectUrl = URL.createObjectURL(data.blob)
    setImageUrl(objectUrl)
    return () => URL.revokeObjectURL(objectUrl)
  }, [data])

  if (isLoading) {
    return (
      <div className="living-modal-status" role="status">
        <Loader2 className="size-5 animate-spin" />
        <span>正在加载作品…</span>
      </div>
    )
  }

  if (isError || !data) {
    return (
      <div className="living-modal-status" role="alert">
        <span>作品加载失败，请稍后重试。</span>
        <Button size="sm" variant="outline" onClick={() => void refetch()}>
          {translateUi("重试", "Retry")}
        </Button>
      </div>
    )
  }

  if (data.kind === 'image' && imageUrl) {
    return (
      <div className="living-modal-image-wrap">
        <img src={imageUrl} alt={title} className="living-modal-image" />
      </div>
    )
  }

  if (data.kind === 'text') {
    return <pre className="living-modal-text">{data.content}</pre>
  }

  return <SandboxedHtmlFrame html={data.kind === 'html' ? data.content : ''} title={title} className="living-modal-frame" />
}

function SvgArtwork({ markup, alt }: { markup: string; alt: string }) {
  const svg = markup.replace(/<svg\b([^>]*?)>/i, (tag, attrs: string) =>
    /\sxmlns\s*=/.test(attrs) ? tag : `<svg xmlns="http://www.w3.org/2000/svg"${attrs}>`,
  )
  return <img loading="lazy" src={'data:' + 'image/svg+xml;charset=utf-8,' + encodeURIComponent(svg)} alt={alt} />
}

export function LivingAgentPage() {
  useUiLocale();
  const { workspaceId = '' } = useParams()
  const queryClient = useQueryClient()

  const [selectedAgentId, setSelectedAgentId] = useState<string | undefined>(undefined)
  const [switcherOpen, setSwitcherOpen] = useState(false)
  const [showCreateRole, setShowCreateRole] = useState(false)
  const [newRoleName, setNewRoleName] = useState('')
  const [newRoleColor, setNewRoleColor] = useState('sage')

  const [activeTab, setActiveTab] = useState<LifeTab>('life')
  const [diaryPerspective, setDiaryPerspective] = useState<DiaryPerspectiveTab>('my_day')
  const [runtimeDrawerOpen, setRuntimeDrawerOpen] = useState(false)
  const [previewGift, setPreviewGift] = useState<AgentActivityLogItem | null>(null)
  const [activeChapterIdx, setActiveChapterIdx] = useState(0)
  const [storyModalOpen, setStoryModalOpen] = useState(false)
  const [showAllFootprints, setShowAllFootprints] = useState(false)

  const [newInterest, setNewInterest] = useState('')
  const [reflectionInput, setReflectionInput] = useState('')
  const [nestInput, setNestInput] = useState('')
  const [nestReply, setNestReply] = useState<string | null>(null)
  const [localMotion, setLocalMotion] = useState<string | null>(null)
  const [gaze, setGaze] = useState<{ x: number; y: number }>({ x: 0, y: 0 })
  const [obName, setObName] = useState('')
  const [obCallname, setObCallname] = useState('')
  const [obArchetype, setObArchetype] = useState<PersonaArchetype>('mischievous')
  const [obRelation, setObRelation] = useState<RelationshipMode>('pet')
  const [greetingLine, setGreetingLine] = useState<string | null>(null)
  const [showDevRsi, setShowDevRsi] = useState(false)

  const agentKey = selectedAgentId ?? 'default'

  const identitiesQuery = useQuery({
    queryKey: workspaceQueryKey(workspaceId, 'living-agent-identities'),
    queryFn: () => listAgentIdentities(),
    enabled: Boolean(workspaceId),
  })
  const stateQuery = useQuery({
    queryKey: workspaceQueryKey(workspaceId, 'living-agent-state', agentKey),
    queryFn: () => getLivingAgentState(selectedAgentId),
    enabled: Boolean(workspaceId),
  })
  const activitiesQuery = useQuery({
    queryKey: workspaceQueryKey(workspaceId, 'living-agent-activities', agentKey),
    queryFn: () => listLivingAgentActivities({ limit: 30, agent_identity_id: selectedAgentId }),
    enabled: Boolean(workspaceId),
  })
  const giftsQuery = useQuery({
    queryKey: workspaceQueryKey(workspaceId, 'living-agent-gifts', agentKey),
    queryFn: () => listLivingAgentGifts(24, selectedAgentId),
    enabled: Boolean(workspaceId),
  })
  const intentionsQuery = useQuery({
    queryKey: workspaceQueryKey(workspaceId, 'living-agent-intentions', agentKey),
    queryFn: () => listLivingAgentIntentions(25, selectedAgentId),
    enabled: Boolean(workspaceId),
  })
  const memoriesQuery = useQuery({
    queryKey: workspaceQueryKey(workspaceId, 'living-agent-memories', agentKey),
    queryFn: () => listLivingAgentMemories(undefined, 30, selectedAgentId),
    enabled: Boolean(workspaceId),
  })
  const diaryQuery = useQuery({
    queryKey: workspaceQueryKey(workspaceId, 'living-agent-diary', agentKey),
    queryFn: () => getLivingAgentDiary(undefined, selectedAgentId),
    enabled: Boolean(workspaceId),
  })
  const diaryEntriesQuery = useQuery({
    queryKey: workspaceQueryKey(workspaceId, 'living-agent-diary-entries', agentKey),
    queryFn: () => listIllustratedDiaryEntries(24, selectedAgentId),
    enabled: Boolean(workspaceId),
  })
  const emotionEventsQuery = useQuery({
    queryKey: workspaceQueryKey(workspaceId, 'living-agent-emotion-events', agentKey),
    queryFn: () => listEmotionEvents(20, selectedAgentId),
    enabled: Boolean(workspaceId),
  })
  const eventsQuery = useQuery({
    queryKey: workspaceQueryKey(workspaceId, 'living-agent-events', agentKey),
    queryFn: () => listLivingAgentEvents(30, selectedAgentId),
    enabled: Boolean(workspaceId) && runtimeDrawerOpen,
  })

  const invalidateAll = () => {
    void queryClient.invalidateQueries({ queryKey: workspaceQueryKey(workspaceId, 'living-agent-identities') })
    void queryClient.invalidateQueries({ queryKey: workspaceQueryKey(workspaceId, 'living-agent-state', agentKey) })
    void queryClient.invalidateQueries({ queryKey: workspaceQueryKey(workspaceId, 'living-agent-activities', agentKey) })
    void queryClient.invalidateQueries({ queryKey: workspaceQueryKey(workspaceId, 'living-agent-gifts', agentKey) })
    void queryClient.invalidateQueries({ queryKey: workspaceQueryKey(workspaceId, 'living-agent-intentions', agentKey) })
    void queryClient.invalidateQueries({ queryKey: workspaceQueryKey(workspaceId, 'living-agent-memories', agentKey) })
    void queryClient.invalidateQueries({ queryKey: workspaceQueryKey(workspaceId, 'living-agent-diary', agentKey) })
    void queryClient.invalidateQueries({ queryKey: workspaceQueryKey(workspaceId, 'living-agent-diary-entries', agentKey) })
    void queryClient.invalidateQueries({ queryKey: workspaceQueryKey(workspaceId, 'living-agent-emotion-events', agentKey) })
    void queryClient.invalidateQueries({ queryKey: workspaceQueryKey(workspaceId, 'living-agent-events', agentKey) })
    void queryClient.invalidateQueries({ queryKey: workspaceQueryKey(workspaceId, 'rsi-growth-overview') })
  }

  const createRoleMutation = useMutation({
    mutationFn: () =>
      createAgentIdentity({
        identity_name: newRoleName.trim(),
        avatar_color: newRoleColor,
      }),
    onSuccess: (created) => {
      setSelectedAgentId(created.id)
      setNewRoleName('')
      setShowCreateRole(false)
      setSwitcherOpen(false)
      invalidateAll()
      toast.success(`欢迎新角色「${created.identity_name}」来到这里`)
    },
    onError: () => toast.error('创建角色失败，请稍后重试'),
  })

  const settingsMutation = useMutation({
    mutationFn: (patch: LivingAgentSettingsPatch) => updateLivingAgentSettings(patch, selectedAgentId),
    onSuccess: (next) => {
      queryClient.setQueryData(workspaceQueryKey(workspaceId, 'living-agent-state', agentKey), next)
      toast.success('已更新角色偏好')
    },
    onError: () => toast.error('保存设置失败，请稍后重试'),
  })

  const heartbeatMutation = useMutation({
    mutationFn: () => triggerLivingAgentHeartbeat({ force: true, deliver_proactive: true }, selectedAgentId),
    onSuccess: (res) => {
      invalidateAll()
      if (res.activity) {
        toast.success(`${res.state.identity_name}：${res.activity.title}`)
      } else {
        toast.info('TA 看了一眼四周，选择继续安静休息。')
      }
    },
    onError: () => toast.error('触发自由活动机会失败'),
  })

  const surpriseMutation = useMutation({
    mutationFn: (occasion: SurpriseOccasion) =>
      triggerLivingAgentSurprise({ occasion, deliver_to_channels: true }, selectedAgentId),
    onSuccess: (res) => {
      invalidateAll()
      toast.success(`带回了新作品：${res.activity.title}`)
      setPreviewGift(res.activity)
    },
    onError: () => toast.error('生成作品失败'),
  })

  const feedbackMutation = useMutation({
    mutationFn: ({ id, feedback }: { id: string; feedback: ActivityFeedbackKind }) =>
      submitLivingActivityFeedback(id, feedback),
    onSuccess: () => {
      invalidateAll()
      toast.success('已记下你的反馈')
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
      toast.success('已更新意图状态')
    },
  })

  const clearMemoriesMutation = useMutation({
    mutationFn: () => clearLivingAgentMemories(undefined, selectedAgentId),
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
        toast.success(`已合并发送 ${res.coalesced} 条待投递消息`)
      } else if (res.status === 'sent') {
        toast.success('已发送待投递消息')
      } else {
        toast.info('当前渠道暂不可达或没有待发消息')
      }
    },
  })

  const onboardingMutation = useMutation({
    mutationFn: (payload: {
      identity_name: string
      user_callname: string
      persona_archetype: PersonaArchetype
      relationship_mode: RelationshipMode
    }) => onboardCompanion(payload, selectedAgentId),
    onSuccess: (res) => {
      invalidateAll()
      setGreetingLine(res.greeting)
      toast.success(`欢迎 ${res.state.identity_name} 来到这个世界`)
    },
    onError: () => toast.error('保存角色档案失败'),
  })

  const socialReflectionMutation = useMutation({
    mutationFn: (payload: { user_message: string; kind?: 'auto' | 'criticism' | 'praise' | 'boundary' }) =>
      triggerSocialReflection(payload, selectedAgentId),
    onSuccess: (res) => {
      invalidateAll()
      setReflectionInput('')
      toast.success(`已写进日记：${res.diary_entry.title}`)
    },
    onError: () => toast.error('反思记录失败'),
  })

  const memoirMutation = useMutation({
    mutationFn: () => createLifeMemoir(selectedAgentId),
    onSuccess: (res) => {
      invalidateAll()
      toast.success(`已整理《${res.title}》`)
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
    onError: () => toast.error('生成纪念册失败'),
  })

  const interactMutation = useMutation({
    mutationFn: (payload: { interaction_type: 'chat' | 'pet' | 'poke'; message?: string }) =>
      interactWithCompanion(payload, selectedAgentId),
    onSuccess: (res) => {
      setNestReply(res.reply)
      setLocalMotion(res.avatar_action || 'happy')
      setNestInput('')
      invalidateAll()
      window.setTimeout(() => setLocalMotion(null), 2600)
    },
    onError: () => {
      setLocalMotion(null)
      toast.error('互动响应失败，请稍后重试')
    },
  })

  const state = stateQuery.data
  const identities = identitiesQuery.data ?? []
  const activities = activitiesQuery.data ?? []
  const gifts = giftsQuery.data ?? []
  const intentions = intentionsQuery.data ?? []
  const memories = memoriesQuery.data ?? []
  const diaryEntries = diaryEntriesQuery.data ?? []
  const emotionEvents = emotionEventsQuery.data ?? []
  const ledgerEvents = eventsQuery.data ?? []

  const chapters = useMemo(() => {
    if (!state) return []
    return buildLifeChapters({ state, activities, gifts, diaryEntries, emotionEvents })
  }, [state, activities, gifts, diaryEntries, emotionEvents])

  const safeChapterIdx = chapters.length > 0 ? Math.min(activeChapterIdx, chapters.length - 1) : 0
  const currentChapter = chapters[safeChapterIdx]

  if (stateQuery.isPending) {
    return (
      <main className="living-page">
        <div className="living-inner">
          <div className="living-empty">正在翻开 TA 的一生...</div>
        </div>
      </main>
    )
  }

  if (!state) {
    return (
      <main className="living-page">
        <div className="living-inner">
          <div className="living-empty">暂时无法加载角色空间，请刷新重试。</div>
        </div>
      </main>
    )
  }

  const wechatInfo = state.channel_status.channels?.wechat
  const feishuInfo = state.channel_status.channels?.feishu
  const latestDiary = diaryEntries[0]
  const visibleFootprints = showAllFootprints ? activities : activities.slice(0, 6)
  const tokenPct = Math.round(
    (state.today_stats.tokens_used_today / Math.max(1, state.today_stats.daily_token_budget)) * 100,
  )
  const activeMotion =
    localMotion ||
    state.avatar_motion_state ||
    state.affect?.mood ||
    state.current_status ||
    'idle'

  const handleCoverPointerMove = (e: React.PointerEvent<HTMLElement>) => {
    const rect = e.currentTarget.getBoundingClientRect()
    const nx = ((e.clientX - rect.left) / Math.max(1, rect.width) - 0.5) * 5
    const ny = ((e.clientY - rect.top) / Math.max(1, rect.height) - 0.5) * 3.2
    setGaze({ x: nx, y: ny })
  }

  const handleNestSend = () => {
    const trimmed = nestInput.trim()
    if (!trimmed) return
    // Immediate zero-LLM body reaction while backend processes
    setLocalMotion('curious')
    interactMutation.mutate({ interaction_type: 'chat', message: trimmed })
  }

  const toggleChannel = (channel: 'wechat' | 'feishu') => {
    const exists = state.allowed_channels.includes(channel)
    const next = exists
      ? state.allowed_channels.filter((c) => c !== channel)
      : [...state.allowed_channels, channel]
    settingsMutation.mutate({ allowed_channels: next })
  }

  const stepChapter = (delta: number) => {
    if (chapters.length === 0) return
    setActiveChapterIdx((prev) => (prev + delta + chapters.length) % chapters.length)
  }

  return (
    <main className="living-page">
      <div className="living-inner">
        {/* Top Bar: TA 的一生 / 角色切换 / 运行详情 */}
        <header className="life-topbar">
          <div className="life-breadcrumb">
            <span className="life-breadcrumb-root">{translateUi("TA 的一生", "Companion")}</span>
            <span aria-hidden="true">/</span>
            <div className="life-switcher-wrap">
              <button
                type="button"
                className="life-switcher-btn"
                aria-expanded={switcherOpen}
                onClick={() => setSwitcherOpen((v) => !v)}
              >
                <span>{state.identity_name}</span>
                <ChevronDown className="size-3.5" />
              </button>
              {switcherOpen && (
                <div className="life-switcher-menu" role="menu">
                  {(identities.length > 0
                    ? identities
                    : [{ id: state.id, identity_name: state.identity_name, avatar_color: state.avatar_color || 'amber', is_default: true }]
                  ).map((role) => (
                    <button
                      key={role.id}
                      type="button"
                      role="menuitem"
                      className={`life-switcher-item ${role.id === state.id ? 'life-switcher-item--active' : ''}`}
                      onClick={() => {
                        setSelectedAgentId(role.id)
                        setSwitcherOpen(false)
                        setActiveChapterIdx(0)
                      }}
                    >
                      <CharacterPortraitSvg color={role.avatar_color} variant="avatar" className="size-6 shrink-0" />
                      <span style={{ flex: 1 }}>{role.identity_name}</span>
                      {role.id === state.id && <Check className="size-3.5" />}
                    </button>
                  ))}
                  <div style={{ borderTop: '1px solid var(--life-line)', margin: '6px 0' }} />
                  {showCreateRole ? (
                    <div style={{ padding: '4px 6px', display: 'flex', flexDirection: 'column', gap: '8px' }}>
                      <Input
                        type="text"
                        className="living-text-input"
                        placeholder="新角色名字..."
                        value={newRoleName}
                        onChange={(e) => setNewRoleName(e.target.value)}
                      />
                      <div style={{ display: 'flex', gap: '6px' }}>
                        {['amber', 'sage', 'slate', 'rose'].map((c) => (
                          <button
                            key={c}
                            type="button"
                            className={`living-chip-btn ${newRoleColor === c ? 'living-chip-btn--active' : ''}`}
                            onClick={() => setNewRoleColor(c)}
                          >
                            {c}
                          </button>
                        ))}
                      </div>
                      <div style={{ display: 'flex', gap: '6px' }}>
                        <Button
                          size="sm"
                          disabled={createRoleMutation.isPending || !newRoleName.trim()}
                          onClick={() => createRoleMutation.mutate()}
                        >
                          {translateUi("创建", "Create")}
                        </Button>
                        <Button size="sm" variant="ghost" onClick={() => setShowCreateRole(false)}>
                          {translateUi("取消", "Cancel")}
                        </Button>
                      </div>
                    </div>
                  ) : (
                    <button
                      type="button"
                      className="life-switcher-item"
                      onClick={() => setShowCreateRole(true)}
                    >
                      <Plus className="size-3.5" />
                      <span>新建数字角色</span>
                    </button>
                  )}
                </div>
              )}
            </div>
          </div>

          <div className="life-topbar-actions">
            <button
              type="button"
              className="life-ghost-btn"
              onClick={() => setRuntimeDrawerOpen(true)}
            >
              <Activity className="size-3.5" />
              运行详情
            </button>
          </div>
        </header>

        {/* Character Cover */}
        <section
          className="life-cover"
          aria-label="角色封面"
          onPointerMove={handleCoverPointerMove}
          onPointerLeave={() => setGaze({ x: 0, y: 0 })}
        >
          <div className="life-cover-copy">
            <div className="life-cover-eyebrow">
              {state.identity_name} 的小世界 · 第 {state.days_alive ?? 1} 天
            </div>
            <h1 className="life-cover-title">你好，我是{state.identity_name}。</h1>
            <p className="life-cover-bio">
              {state.bio_text || '一只喜欢研究奇怪网页、收藏有趣东西、偶尔写日记和画画的小猫。'}
            </p>
            <div className="life-cover-status">
              <span className={`life-status-dot ${state.enabled ? '' : 'life-status-dot--paused'}`} />
              <span>{state.status_note || '正在自己的小世界里休息'}</span>
            </div>
            <div className="life-cover-actions">
              <button type="button" className="life-btn-primary" onClick={() => setActiveTab('about')}>
                认识一下我
              </button>
              <button type="button" className="life-btn-soft" onClick={() => setActiveTab('growth')}>
                我们的故事
              </button>
              <button
                type="button"
                className="life-ghost-btn"
                disabled={interactMutation.isPending}
                onClick={() => {
                  setLocalMotion('happy')
                  interactMutation.mutate({ interaction_type: 'pet' })
                }}
              >
                <Heart className="size-3.5" />
                摸摸头
              </button>
            </div>
            <div className="life-nest-interact">
              <Input
                type="text"
                className="living-text-input"
                style={{ maxWidth: '280px' }}
                value={nestInput}
                onChange={(e) => {
                  setNestInput(e.target.value)
                  if (e.target.value.trim()) setLocalMotion('curious')
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') handleNestSend()
                }}
                placeholder={`跟${state.identity_name}说句话…`}
              />
              <Button
                size="sm"
                variant="outline"
                disabled={interactMutation.isPending || !nestInput.trim()}
                onClick={handleNestSend}
              >
                <Send className="size-3.5" />
                发送
              </Button>
            </div>
            {nestReply && <div className="life-nest-reply">{nestReply}</div>}
          </div>
          <div className="life-cover-art">
            <CharacterPortraitSvg
              color={state.avatar_color}
              mood={activeMotion}
              gazeX={gaze.x}
              gazeY={gaze.y}
              onInteract={() => {
                setLocalMotion('curious')
                interactMutation.mutate({ interaction_type: 'poke' })
              }}
              className="life-cover-svg"
            />
          </div>
        </section>

        {/* First-Meet Adoption Ritual when onboarding is not yet completed */}
        {state.onboarding_completed === false && (
          <section className="life-onboarding-card" aria-label="相遇与领养仪式">
            <div>
              <div className="life-featured-eyebrow">相遇纪念日 · 故事的起点</div>
              <h2 style={{ fontFamily: 'var(--life-serif)', fontSize: '20px', margin: '4px 0' }}>
                今天，我遇见了{state.identity_name}。
              </h2>
              <p className="life-date-label">
                它还不知道你是谁。给它取一个名字、约定怎么称呼你，这会成为它生命时间线的第一条真实事件。
              </p>
            </div>
            <div style={{ display: 'flex', gap: '10px', flexWrap: 'wrap' }}>
              <Input
                type="text"
                className="living-text-input"
                style={{ maxWidth: '180px' }}
                value={obName}
                onChange={(e) => setObName(e.target.value)}
                placeholder={`角色名字（默认 ${state.identity_name}）`}
              />
              <Input
                type="text"
                className="living-text-input"
                style={{ maxWidth: '180px' }}
                value={obCallname}
                onChange={(e) => setObCallname(e.target.value)}
                placeholder={`怎么称呼你（默认 ${state.user_callname || '主人'}）`}
              />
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
                完成相遇并记入时间线
              </Button>
            </div>
          </section>
        )}

        {/* 5 Converged Tabs */}
        <nav className="life-tabs" aria-label="角色空间分区">
          {(
            [
              { id: 'life', label: '生活' },
              { id: 'diary', label: '日记', count: diaryEntries.length },
              { id: 'growth', label: '成长' },
              { id: 'collection', label: '收藏与礼物', count: gifts.length },
              { id: 'about', label: '关于我' },
            ] as Array<{ id: LifeTab; label: string; count?: number }>
          ).map((tab) => (
            <button
              key={tab.id}
              type="button"
              className={`life-tab ${activeTab === tab.id ? 'life-tab--active' : ''}`}
              onClick={() => setActiveTab(tab.id)}
            >
              <span>{tab.label}</span>
              {typeof tab.count === 'number' && tab.count > 0 && (
                <span className="life-tab-count">{tab.count}</span>
              )}
            </button>
          ))}
        </nav>

        {/* TAB 1: 生活 */}
        {activeTab === 'life' && (
          <section className="living-section">
            <div className="life-section-head">
              <h2>{state.identity_name}的今天</h2>
              <span className="life-date-label">{formatTodayChinese()}</span>
            </div>

            <div className="life-home-grid">
              {/* Left: Latest Diary / Autonomous Creative Preview */}
              <article className="life-featured-diary">
                {latestDiary ? (
                  <>
                    <div>
                      <div className="life-featured-eyebrow">
                        {translateUi("第", "No. ")} {latestDiary.day_number} 天 · {latestDiary.weather}
                      </div>
                      <h3 className="life-featured-title">{latestDiary.title}</h3>
                      <p className="life-featured-body">
                        {latestDiary.content.length > 160
                          ? `${latestDiary.content.slice(0, 160)}...`
                          : latestDiary.content}
                      </p>
                    </div>
                    {latestDiary.illustration_svg && (
                      <div className="life-featured-svg"><SvgArtwork markup={latestDiary.illustration_svg} alt={latestDiary.title} /></div>
                    )}
                    <div>
                      <button type="button" className="life-link-action" onClick={() => setActiveTab('diary')}>
                        阅读完整日记 <ArrowRight className="size-3.5" />
                      </button>
                    </div>
                  </>
                ) : (
                  <>
                    <div>
                      <div className="life-featured-eyebrow">今天的碎碎念</div>
                      <h3 className="life-featured-title">
                        {diaryQuery.data?.my_day.headline || '安静待在自己的小世界里'}
                      </h3>
                      <p className="life-featured-body">
                        {diaryQuery.data?.my_day.paragraphs.join('\n') ||
                          '今天还没有写下新的日记，有灵感或者新发现的时候再慢慢记下来。'}
                      </p>
                    </div>
                    <div>
                      <button type="button" className="life-link-action" onClick={() => setActiveTab('diary')}>
                        翻开日记本 <ArrowRight className="size-3.5" />
                      </button>
                    </div>
                  </>
                )}
              </article>

              {/* Right: Semantic Interests (No Fake Progress Bars) */}
              <aside className="life-interests-panel">
                <h3>最近的小兴趣</h3>
                {state.current_interests.length === 0 ? (
                  <p className="life-interest-note">
                    还没有形成固定的长期兴趣，随着交流与探索会慢慢长出属于自己的关注方向。
                  </p>
                ) : (
                  <div className="life-interest-list">
                    {state.current_interests.slice(0, 4).map((interest, idx) => {
                      const iconTone =
                        idx % 3 === 1 ? 'life-interest-icon--terra' : idx % 3 === 2 ? 'life-interest-icon--slate' : ''
                      const stageLabel = INTEREST_STAGE_LABEL[interest.stage || 'exploring'] ?? translateUi("正在关注", "Following closely")
                      return (
                        <div key={interest.topic} className="life-interest-row">
                          <div className={`life-interest-icon ${iconTone}`} aria-hidden="true">
                            {idx % 2 === 0 ? <Compass className="size-4" /> : <Sparkles className="size-4" />}
                          </div>
                          <div style={{ minWidth: 0 }}>
                            <div className="life-interest-name">
                              <span>{interest.topic}</span>
                              <span className="life-interest-stage">{stageLabel}</span>
                            </div>
                            {interest.note && <p className="life-interest-note">{interest.note}</p>}
                          </div>
                        </div>
                      )
                    })}
                  </div>
                )}
                <button type="button" className="life-link-action" onClick={() => setActiveTab('about')}>
                  查看或补充关注方向 <ArrowRight className="size-3.5" />
                </button>
              </aside>
            </div>

            {/* Real Footprints */}
            <div className="life-section-head">
              <h2>今天留下的足迹</h2>
              {activities.length > 6 && (
                <button
                  type="button"
                  className="life-link-action"
                  onClick={() => setShowAllFootprints((v) => !v)}
                >
                  {showAllFootprints ? '收起部分足迹' : `查看全部活动 (${activities.length})`}
                </button>
              )}
            </div>

            {visibleFootprints.length === 0 ? (
              <div className="living-empty">
                还没有真实的生活足迹。角色会在合适的时机自主探索、创作或安静休息。
              </div>
            ) : (
              <div className="life-footprints">
                {visibleFootprints.map((item) => {
                  const delivery = deliveryLabel(item)
                  const dotTone =
                    item.activity_type === 'gift' || item.activity_type === 'create'
                      ? 'life-footprint-dot--gift'
                      : item.activity_type === 'reflect'
                        ? 'life-footprint-dot--reflect'
                        : ''
                  return (
                    <article key={item.id} className="life-footprint-row">
                      <div className="life-footprint-time">
                        <span className={`life-footprint-dot ${dotTone}`} aria-hidden="true" />
                        <span>{formatTime(item.created_at)}</span>
                      </div>
                      <div>
                        <div className="life-footprint-main">
                          <div style={{ minWidth: 0, flex: 1 }}>
                            <h3 className="life-footprint-title">{item.title}</h3>
                            <p className="life-footprint-summary">{item.summary}</p>
                          </div>
                          {item.artifact_share_url && (
                            <button
                              type="button"
                              className="life-btn-primary"
                              onClick={() => setPreviewGift(item)}
                            >
                              <Sparkles className="size-3.5" />
                              看看这个小作品
                            </button>
                          )}
                        </div>

                        <div className="living-feedback-bar">
                          {delivery && (
                            <span className={`living-badge ${delivery.tone === 'ok' ? 'living-badge--ok' : 'living-badge--warn'}`}>
                              {delivery.text}
                            </span>
                          )}
                          {item.activity_type !== 'rest' && (
                            <>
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
                            </>
                          )}
                        </div>
                      </div>
                    </article>
                  )
                })}
              </div>
            )}
          </section>
        )}

        {/* TAB 2: 日记 (Open-ended Expression Canvas) */}
        {activeTab === 'diary' && (
          <section className="living-section">
            <div className="life-section-head">
              <h2>{state.identity_name}的日记本</h2>
              <span className="life-date-label">
                学习复盘请前往{' '}
                <Link className="underline underline-offset-4" to={`/w/${workspaceId}/reflections`}>
                  回顾
                </Link>
              </span>
            </div>

            {diaryEntries.length > 0 ? (
              <div className="life-diary-grid">
                {diaryEntries.map((entry) => (
                  <article
                    key={entry.id}
                    className={`life-diary-sheet ${diarySheetTone(entry.entry_kind, entry.weather)}`}
                  >
                    <div className="life-diary-meta">
                      <span>
                        {translateUi("第", "No. ")} {entry.day_number} 天 · {entry.date_key} · {entry.weather}
                      </span>
                      <div style={{ display: 'flex', gap: '4px', flexWrap: 'wrap' }}>
                        {entry.mood_tags.map((tag) => (
                          <span key={tag} className="living-badge">
                            {tag}
                          </span>
                        ))}
                      </div>
                    </div>

                    {entry.illustration_svg && (
                      <div className="life-featured-svg"><SvgArtwork markup={entry.illustration_svg} alt={entry.title} /></div>
                    )}

                    <h3 className="life-diary-title">{entry.title}</h3>
                    <p className="life-featured-body">{entry.content}</p>
                    <div className="life-diary-sign">—— {state.identity_name}</div>

                    {entry.related_artifact_url && (
                      <div>
                        <button
                          type="button"
                          className="life-btn-primary"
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
                          打开关联作品
                        </button>
                      </div>
                    )}
                  </article>
                ))}
              </div>
            ) : (
              <div className="living-empty" style={{ marginBottom: '22px' }}>
                日记本还是空白的。当{state.identity_name}有想画的画、想写给你的信或想记录的反思时，会自动留在这里。
              </div>
            )}

            {/* Grounded 3-perspective daily note */}
            {diaryQuery.data && (
              <article className="life-diary-sheet" style={{ marginBottom: '24px' }}>
                <div className="life-section-head" style={{ marginBottom: 0 }}>
                  <div className="living-diary-switch" role="tablist" aria-label="今日视角">
                    {(
                      [
                        { id: 'my_day', label: '我的一天' },
                        { id: 'your_day', label: '你的一天' },
                        { id: 'our_story', label: '我们的故事' },
                      ] as Array<{ id: DiaryPerspectiveTab; label: string }>
                    ).map((tab) => (
                      <button
                        key={tab.id}
                        type="button"
                        role="tab"
                        aria-selected={diaryPerspective === tab.id}
                        className={`living-diary-pill ${diaryPerspective === tab.id ? 'living-diary-pill--active' : ''}`}
                        onClick={() => setDiaryPerspective(tab.id)}
                      >
                        {tab.label}
                      </button>
                    ))}
                  </div>
                  <span className="life-date-label">{diaryQuery.data.date_key}</span>
                </div>
                <h3 className="life-diary-title">{diaryQuery.data[diaryPerspective].headline}</h3>
                {diaryQuery.data[diaryPerspective].paragraphs.map((p, idx) => (
                  <p key={idx} className="life-featured-body">
                    {p}
                  </p>
                ))}
              </article>
            )}

            {/* Emotional Reflection Prompt */}
            <div style={{ borderTop: '1px solid var(--life-line)', paddingTop: '20px' }}>
              <div className="life-section-head">
                <h2>给{state.identity_name}留一句话</h2>
                <span className="life-date-label">夸奖或提醒会化作真实的情绪回响与行为约定</span>
              </div>
              <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
                <Input
                  type="text"
                  className="living-text-input"
                  style={{ flex: 1, minWidth: '220px' }}
                  value={reflectionInput}
                  onChange={(e) => setReflectionInput(e.target.value)}
                  placeholder={`对${state.identity_name}说一句夸奖或提醒...`}
                />
                <Button
                  size="sm"
                  disabled={socialReflectionMutation.isPending || !reflectionInput.trim()}
                  onClick={() =>
                    socialReflectionMutation.mutate({ user_message: reflectionInput.trim(), kind: 'auto' })
                  }
                >
                  写进日记并反思
                </Button>
              </div>
            </div>
          </section>
        )}

        {/* TAB 3: 成长 (Life Timeline + Memoir Slideshow + Shared Memories + RSI) */}
        {activeTab === 'growth' && (
          <section className="living-section">
            <div className="life-section-head">
              <div>
                <div className="life-featured-eyebrow">成长 / 生命纪念册</div>
                <h2 style={{ fontFamily: 'var(--life-serif)', fontSize: '22px', marginTop: '2px' }}>
                  {state.identity_name}的成长历程
                </h2>
              </div>
              <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
                <button
                  type="button"
                  className="life-btn-primary"
                  onClick={() => setStoryModalOpen(true)}
                >
                  <Play className="size-3.5" />
                  播放故事
                </button>
                <button
                  type="button"
                  className="life-btn-soft"
                  disabled={memoirMutation.isPending}
                  onClick={() => memoirMutation.mutate()}
                >
                  {memoirMutation.isPending ? <Loader2 className="size-3.5 animate-spin" /> : <Presentation className="size-3.5" />}
                  生成纪念册幻灯片
                </button>
              </div>
            </div>

            <div className="life-memoir-band">
              <div className="life-chapter-list">
                {chapters.map((ch, idx) => (
                  <button
                    key={ch.id}
                    type="button"
                    className={`life-chapter-btn ${idx === safeChapterIdx ? 'life-chapter-btn--active' : ''}`}
                    onClick={() => setActiveChapterIdx(idx)}
                  >
                    <span className={`life-chapter-dot life-chapter-dot--${ch.tone}`} />
                    <div style={{ minWidth: 0 }}>
                      <div className="life-chapter-eyebrow">
                        {ch.eyebrow} · {ch.dateLabel}
                      </div>
                      <div className="life-chapter-title">{ch.title}</div>
                      <div className="life-chapter-sub">{ch.subtitle}</div>
                    </div>
                  </button>
                ))}
              </div>

              {currentChapter && (
                <div className="life-slide-stage">
                  <div className="life-slide-art">
                    {currentChapter.svg ? (
                      <SvgArtwork markup={currentChapter.svg} alt={currentChapter.title} />
                    ) : (
                      <CharacterPortraitSvg
                        color={state.avatar_color}
                        mood={currentChapter.mood || 'curious'}
                        variant="chapter"
                      />
                    )}
                  </div>
                  <div className="life-slide-num">{currentChapter.chapterNum}</div>
                  <h3 className="life-slide-title">{currentChapter.eyebrow}</h3>
                  <p className="life-slide-desc">{currentChapter.subtitle}</p>
                  <div className="life-slide-dots">
                    {chapters.map((ch, idx) => (
                      <button
                        key={ch.id}
                        type="button"
                        aria-label={`切换到第 ${idx + 1} 章`}
                        className={`life-slide-dot ${idx === safeChapterIdx ? 'life-slide-dot--active' : ''}`}
                        onClick={() => setActiveChapterIdx(idx)}
                      />
                    ))}
                  </div>
                </div>
              )}
            </div>

            {/* Shared & Autobiographical Memories */}
            <div style={{ padding: '24px 0', borderBottom: '1px solid var(--life-line)' }}>
              <div className="life-section-head">
                <h2>共同记忆与自传片段</h2>
                <div style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
                  <Link className="life-date-label underline underline-offset-4" to={`/w/${workspaceId}/memory`}>
                    前往记忆中心
                  </Link>
                  {memories.length > 0 && (
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={clearMemoriesMutation.isPending}
                      onClick={() => clearMemoriesMutation.mutate()}
                    >
                      <Trash2 className="size-3.5" />
                      清空角色记忆
                    </Button>
                  )}
                </div>
              </div>
              {memories.length === 0 ? (
                <div className="living-empty">随着一起聊天、探索与创作，共同经历会自然沉淀在这里。</div>
              ) : (
                <div className="life-footprints">
                  {memories.slice(0, 8).map((mem) => (
                    <article key={mem.id} className="life-footprint-row">
                      <div className="life-footprint-time">
                        <span className="life-footprint-dot life-footprint-dot--reflect" />
                        <span>{mem.memory_scope === 'shared_experience' ? '共同' : '自传'}</span>
                      </div>
                      <div>
                        <h3 className="life-footprint-title">{mem.title}</h3>
                        <p className="life-footprint-summary">{mem.content}</p>
                      </div>
                    </article>
                  ))}
                </div>
              )}
            </div>

          </section>
        )}

        {/* TAB 4: 收藏与礼物 */}
        {activeTab === 'collection' && (
          <section className="living-section">
            <div className="life-section-head">
              <h2>收藏的作品与礼物</h2>
              <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
                {SURPRISE_OPTIONS.map((opt) => (
                  <button
                    key={opt.id}
                    type="button"
                    className="life-ghost-btn"
                    disabled={surpriseMutation.isPending}
                    onClick={() => surpriseMutation.mutate(opt.id)}
                  >
                    <Gift className="size-3.5" />
                    {opt.label}
                  </button>
                ))}
              </div>
            </div>

            {gifts.length === 0 ? (
              <div className="living-empty">
                还没有收藏的作品或礼物。{state.identity_name}在自主探索或灵感来临时会把作品存放在这里。
              </div>
            ) : (
              <div className="living-gifts-grid">
                {gifts.map((gift) => (
                  <article key={gift.id} className="living-gift-card">
                    <div className="life-diary-meta">
                      <span className="living-badge">
                        {gift.artifact_origin === 'contextual_comic' ? '学习小漫画' : gift.artifact_origin === 'autonomous_gift' ? '送给你的礼物' : '探索作品'}
                      </span>
                      <span>{gift.artifact_filename}</span>
                    </div>
                    <h3>{gift.title}</h3>
                    {typeof gift.detail?.svg_preview === 'string' && (
                      <div className="life-featured-svg">
                        <SvgArtwork markup={gift.detail.svg_preview} alt={gift.title} />
                      </div>
                    )}
                    <p>{gift.summary}</p>
                    {gift.artifact_origin === 'contextual_comic' && (() => {
                      const source = gift.detail.source as { kind?: string; id?: string } | undefined
                      if (typeof source?.id !== 'string' || !/^[\w-]+$/.test(source.id)) return null
                      const route = source.kind === 'graph_revision' ? 'graphs' : source.kind === 'practice_completed' ? 'practice/report' : null
                      return route && <Link className="life-link-action" to={`/w/${workspaceId}/${route}/${source.id}`}>查看学习记录</Link>
                    })()}
                    {gift.artifact_origin !== 'contextual_comic' && <div className="life-gift-preview-box">
                      <span>
                        {typeof gift.detail?.context_clue === 'string' && gift.detail.context_clue
                          ? gift.detail.context_clue
                          : gift.detail?.topic
                            ? `因果线索：围绕「${String(gift.detail.topic)}」创作`
                            : gift.artifact_origin === 'autonomous_gift'
                              ? '主动为你准备的小礼物'
                              : '自主探索真实产物'}
                      </span>
                      <span>{gift.detail?.verified ? '已验证' : '可预览'}</span>
                    </div>}
                    <div style={{ display: 'flex', gap: '8px', marginTop: '6px' }}>
                      {gift.artifact_share_url && (
                        <button type="button" className="life-btn-primary" onClick={() => setPreviewGift(gift)}>
                          拆开看看
                        </button>
                      )}
                      {gift.artifact_share_url && (
                        <a
                          className="life-ghost-btn"
                          href={gift.artifact_share_url}
                          target="_blank"
                          rel="noreferrer"
                        >
                          <ExternalLink className="size-3.5" />
                          新窗口
                        </a>
                      )}
                    </div>
                  </article>
                ))}
              </div>
            )}
          </section>
        )}

        {/* TAB 5: 关于我 (Digital Profile + Autonomy Settings) */}
        {activeTab === 'about' && (
          <section className="living-section">
            <div className="living-settings-grid">
              {/* Left: Identity, Callnames, Relationship & Interests */}
              <div>
                <div className="life-section-head">
                  <h2>数字档案与相处方式</h2>
                </div>
                <div className="living-field-stack">
                  <div>
                    <label className="living-field-label" htmlFor="ob-name">
                      角色名字
                    </label>
                    <Input
                      id="ob-name"
                      className="living-text-input"
                      value={obName || state.identity_name}
                      onChange={(e) => setObName(e.target.value)}
                    />
                  </div>
                  <div>
                    <label className="living-field-label" htmlFor="ob-callname">
                      TA 对你的称呼
                    </label>
                    <Input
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
                    <span className="living-field-label">性格底色</span>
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
                  <div>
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
                      保存角色档案并写下纪念卡
                    </Button>
                  </div>
                  {greetingLine && (
                    <p className="life-featured-body" style={{ padding: '10px 12px', borderRadius: '6px', background: 'var(--life-cover)' }}>
                      “{greetingLine}”
                    </p>
                  )}
                </div>

                <div style={{ marginTop: '24px', paddingTop: '18px', borderTop: '1px solid var(--life-line)' }}>
                  <div className="living-setting-label" style={{ marginBottom: '8px' }}>
                    给 TA 留一个长期兴趣方向
                  </div>
                  <div style={{ display: 'flex', gap: '8px', marginBottom: '10px' }}>
                    <Input
                      type="text"
                      className="living-text-input"
                      value={newInterest}
                      onChange={(e) => setNewInterest(e.target.value)}
                      placeholder="例如：交互式知识图谱、手绘插画..."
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
                      {translateUi("添加", "Add")}
                    </Button>
                  </div>
                  <div className="living-feedback-bar">
                    {state.current_interests.map((item) => (
                      <span key={item.topic} className="living-badge">
                        {item.topic}
                      </span>
                    ))}
                  </div>
                </div>
              </div>

              {/* Right: Autonomy & Channel Preferences */}
              <div>
                <div className="life-section-head">
                  <h2>自由活动与打扰边界</h2>
                </div>
                <div className="living-setting-row">
                  <div>
                    <div className="living-setting-label">开启自由活动</div>
                    <div className="living-setting-desc">即使你不在线，也可以按自己的节奏探索、创作或休息</div>
                  </div>
                  <Switch
                    aria-label="开启自由活动"
                    checked={state.enabled}
                    onCheckedChange={(enabled) => settingsMutation.mutate({ enabled })}
                  />
                </div>
                <div className="living-setting-row">
                  <div>
                    <div className="living-setting-label">自主探索</div>
                    <div className="living-setting-desc">顺着长期兴趣去发现新线索与整理灵感</div>
                  </div>
                  <Switch
                    aria-label="自主探索"
                    checked={state.autonomy_exploration_enabled}
                    onCheckedChange={(autonomy_exploration_enabled) => settingsMutation.mutate({ autonomy_exploration_enabled })}
                  />
                </div>
                <div className="living-setting-row">
                  <div>
                    <div className="living-setting-label">偶尔准备小礼物</div>
                    <div className="living-setting-desc">在特别的日子或灵感来临时做一件互动作品</div>
                  </div>
                  <Switch
                    aria-label="偶尔准备小礼物"
                    checked={state.autonomy_gifts_enabled}
                    onCheckedChange={(autonomy_gifts_enabled) => settingsMutation.mutate({ autonomy_gifts_enabled })}
                  />
                </div>
                <div className="living-setting-row">
                  <div>
                    <div className="living-setting-label">学习小漫画</div>
                    <div className="living-setting-desc">授权使用此后个人工作区里的图谱修改和练习完成记录。作品只放进作品架。</div>
                  </div>
                  <Switch
                    aria-label="学习小漫画"
                    checked={Boolean(state.contextual_creativity_enabled)}
                    disabled={settingsMutation.isPending || (!state.contextual_creativity_enabled && (!state.enabled || !state.autonomy_gifts_enabled))}
                    onCheckedChange={(contextual_creativity_enabled) => settingsMutation.mutate({ contextual_creativity_enabled })}
                  />
                </div>
                <div className="living-setting-row">
                  <div>
                    <div className="living-setting-label">日记与反思</div>
                    <div className="living-setting-desc">按心境自由写日记、画小画与沉淀行为约定</div>
                  </div>
                  <Switch
                    aria-label="日记与反思"
                    checked={state.autonomy_reflection_enabled}
                    onCheckedChange={(autonomy_reflection_enabled) => settingsMutation.mutate({ autonomy_reflection_enabled })}
                  />
                </div>

                <div style={{ padding: '14px 0', borderBottom: '1px solid var(--life-line)' }}>
                  <div className="living-setting-label">主动联系频率</div>
                  <div className="living-segmented">
                    {(
                      [
                        { id: 'quiet', title: '安静一点', sub: '只分享重要发现' },
                        { id: 'natural', title: '自然相处', sub: '偶尔主动找我' },
                        { id: 'lively', title: '活泼一点', sub: '更常分享日常' },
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

                <div style={{ padding: '14px 0', borderBottom: '1px solid var(--life-line)' }}>
                  <div className="living-setting-label">表达风格</div>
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

                <div style={{ padding: '14px 0', borderBottom: '1px solid var(--life-line)' }}>
                  <div className="living-setting-label">允许主动联系的渠道</div>
                  <div className="living-feedback-bar">
                    <button
                      type="button"
                      className={`living-chip-btn ${state.allowed_channels.includes('wechat') ? 'living-chip-btn--active' : ''}`}
                      onClick={() => toggleChannel('wechat')}
                    >
                      <MessageCircle className="size-3.5" />
                      {translateUi("微信", "WeChat")} {wechatInfo?.can_send ? '· 可直达' : wechatInfo?.bound ? '· 待激活' : '· 未绑定'}
                    </button>
                    <button
                      type="button"
                      className={`living-chip-btn ${state.allowed_channels.includes('feishu') ? 'living-chip-btn--active' : ''}`}
                      onClick={() => toggleChannel('feishu')}
                    >
                      <MessageCircle className="size-3.5" />
                      {translateUi("飞书", "Feishu")} {feishuInfo?.can_send ? '· 可直达' : '· 未绑定'}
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
                      className="h-8 px-2.5 text-xs"
                      aria-label="免打扰开始时间"
                      value={state.quiet_hours_start}
                      onChange={(e) => settingsMutation.mutate({ quiet_hours_start: e.target.value })}
                    />
                    <span>–</span>
                    <input
                      type="time"
                      className="h-8 px-2.5 text-xs"
                      aria-label="免打扰结束时间"
                      value={state.quiet_hours_end}
                      onChange={(e) => settingsMutation.mutate({ quiet_hours_end: e.target.value })}
                    />
                  </div>
                </div>

                <div className="living-setting-row">
                  <div>
                    <div className="living-setting-label">我的生日（MM-DD）</div>
                    <div className="living-setting-desc">用于在特别的日子悄悄准备祝福作品</div>
                  </div>
                  <Input
                    type="text"
                    placeholder="例如 11-29"
                    defaultValue={state.special_dates.birthday ?? ''}
                    onBlur={(e) => {
                      const val = e.target.value.trim()
                      if (val !== (state.special_dates.birthday ?? '')) {
                        settingsMutation.mutate({ birthday: val })
                      }
                    }}
                    className="living-text-input"
                    style={{ width: '112px' }}
                  />
                </div>
              </div>
            </div>
          </section>
        )}
      </div>

      {/* Runtime Details Slide-over Drawer (Engineering metrics, budgets, intentions & ledger) */}
      {runtimeDrawerOpen && (
        <div className="life-drawer-backdrop" role="dialog" aria-modal="true" aria-label="运行详情">
          <div className="life-drawer">
            <div className="life-drawer-head">
              <div>
                <strong>运行详情 · {state.identity_name}</strong>
                <div className="life-date-label">状态版本 v{state.state_version ?? 1} · {state.affect.tendency_label}</div>
              </div>
              <Button size="sm" variant="ghost" onClick={() => setRuntimeDrawerOpen(false)}>
                <X className="size-4" />
              </Button>
            </div>
            <div className="life-drawer-body">
              {/* Engineering Metrics */}
              <div className="life-metrics-grid">
                <div className="life-metric-cell">
                  <div className="life-metric-label">今日活动</div>
                  <div className="life-metric-val">
                    {state.today_stats.activities_today} / {state.today_stats.daily_run_limit} 次
                  </div>
                </div>
                <div className="life-metric-cell">
                  <div className="life-metric-label">今日预算</div>
                  <div className="life-metric-val">{tokenPct}%</div>
                  <div className="life-date-label">
                    {state.today_stats.tokens_used_today.toLocaleString()} / {state.today_stats.daily_token_budget.toLocaleString()}
                  </div>
                </div>
                <div className="life-metric-cell">
                  <div className="life-metric-label">有效交付</div>
                  <div className="life-metric-val">{state.today_stats.verified_deliveries_today ?? state.today_stats.discoveries_today} 件</div>
                  <div className="life-date-label">
                    单件均耗 {(state.today_stats.cost_per_delivery_tokens ?? 0).toLocaleString()} tok
                  </div>
                </div>
                <div className="life-metric-cell">
                  <div className="life-metric-label">累计作品 / 礼物</div>
                  <div className="life-metric-val">{state.today_stats.gifts_total} 份</div>
                </div>
              </div>
              {state.last_signal_reason && (
                <div className="life-date-label">
                  最近唤醒信号：{state.last_signal_reason}
                </div>
              )}

              {/* Manual opportunity triggers (kept out of primary homepage) */}
              <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
                <Button
                  size="sm"
                  disabled={heartbeatMutation.isPending}
                  onClick={() => heartbeatMutation.mutate()}
                >
                  {heartbeatMutation.isPending ? <Loader2 className="size-3.5 animate-spin" /> : <Play className="size-3.5" />}
                  提供一次活动机会
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={surpriseMutation.isPending}
                  onClick={() => surpriseMutation.mutate('auto')}
                >
                  <Gift className="size-3.5" />
                  创作一份小惊喜
                </Button>
                {(state.outbox_pending_count ?? 0) > 0 && (
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={flushOutboxMutation.isPending}
                    onClick={() => flushOutboxMutation.mutate()}
                  >
                    <Send className="size-3.5" />
                    发送待投递 ({state.outbox_pending_count})
                  </Button>
                )}
              </div>

              {/* Simulated Affect Meters */}
              <div>
                <div className="living-setting-label" style={{ marginBottom: '10px' }}>
                  可追溯模拟心境
                </div>
                {(
                  [
                    { label: '好奇心 Curiosity', val: state.affect.curiosity },
                    { label: '精力 Energy', val: state.affect.energy },
                    { label: '幽默 Humor', val: state.affect.humor },
                    { label: '主动联系倾向', val: state.affect.social_initiative },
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
              </div>

              {/* Active Intentions Queue */}
              <div>
                <div className="living-setting-label" style={{ marginBottom: '8px' }}>
                  意图队列 ({intentions.length})
                </div>
                {intentions.length === 0 ? (
                  <div className="life-date-label">当前没有待评估意图。</div>
                ) : (
                  intentions.slice(0, 8).map((intent) => (
                    <div key={intent.id} className="living-setting-row" style={{ alignItems: 'flex-start' }}>
                      <div style={{ minWidth: 0 }}>
                        <div className="living-setting-label">{intent.title}</div>
                        <div className="living-setting-desc">{intent.motivation}</div>
                        <div style={{ display: 'flex', gap: '6px', marginTop: '4px', flexWrap: 'wrap' }}>
                          <span className="living-badge">{intent.decision}</span>
                          {intent.decision_reason && <span className="life-date-label">{intent.decision_reason}</span>}
                        </div>
                      </div>
                      <div style={{ display: 'flex', gap: '4px', flexShrink: 0 }}>
                        {intent.decision === 'awaiting_approval' && (
                          <>
                            <Button size="sm" variant="outline" onClick={() => intentionActionMutation.mutate({ id: intent.id, action: 'approve' })}>
                              <Check className="size-3.5" />
                            </Button>
                            <Button size="sm" variant="ghost" onClick={() => intentionActionMutation.mutate({ id: intent.id, action: 'dismiss' })}>
                              <X className="size-3.5" />
                            </Button>
                          </>
                        )}
                        {(intent.decision === 'in_progress' || intent.decision === 'queued') && (
                          <>
                            <Button size="sm" variant="outline" title="暂停意图" onClick={() => intentionActionMutation.mutate({ id: intent.id, action: 'pause' })}>
                              <Pause className="size-3.5" />
                            </Button>
                            <Button size="sm" variant="ghost" title="取消意图" onClick={() => intentionActionMutation.mutate({ id: intent.id, action: 'cancel' })}>
                              <X className="size-3.5" />
                            </Button>
                          </>
                        )}
                        {intent.decision === 'paused' && (
                          <Button size="sm" variant="outline" title="恢复意图" onClick={() => intentionActionMutation.mutate({ id: intent.id, action: 'resume' })}>
                            <Play className="size-3.5" />
                          </Button>
                        )}
                      </div>
                    </div>
                  ))
                )}
              </div>

              {/* Event Ledger */}
              <div>
                <div className="living-setting-label" style={{ marginBottom: '8px' }}>
                  可审计事件账本 ({ledgerEvents.length})
                </div>
                {ledgerEvents.length === 0 ? (
                  <div className="life-date-label">暂无事件记录。</div>
                ) : (
                  ledgerEvents.slice(0, 12).map((ev) => (
                    <div key={ev.id} className="living-setting-row" style={{ alignItems: 'flex-start' }}>
                      <div style={{ minWidth: 0 }}>
                        <div style={{ display: 'flex', gap: '6px', alignItems: 'center' }}>
                          <span className="living-badge">{ev.event_type}</span>
                          <span className="life-date-label">{formatTime(ev.created_at)}</span>
                        </div>
                        <div className="living-setting-desc" style={{ marginTop: '4px' }}>
                          {ev.summary}
                        </div>
                      </div>
                    </div>
                  ))
                )}
              </div>

              {/* Developer RSI Policy Panel (moved out of main user tabs) */}
              <div style={{ paddingTop: '12px', borderTop: '1px solid var(--life-line)' }}>
                <button
                  type="button"
                  className="life-ghost-btn"
                  onClick={() => setShowDevRsi((v) => !v)}
                >
                  {showDevRsi ? '收起策略与进化详情（开发者）' : '展开策略与进化详情（开发者）'}
                </button>
                {showDevRsi && (
                  <div style={{ marginTop: '12px' }}>
                    <RsiGrowthPanel />
                  </div>
                )}
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Fullscreen Memoir Slideshow Modal */}
      {storyModalOpen && currentChapter && (
        <div className="living-modal-backdrop" role="dialog" aria-modal="true" aria-label="生命纪念册幻灯片">
          <div className="life-story-modal">
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <span className="life-slide-num">
                {currentChapter.chapterNum} · {currentChapter.dateLabel}
              </span>
              <Button size="sm" variant="ghost" onClick={() => setStoryModalOpen(false)}>
                <X className="size-4" />
              </Button>
            </div>
            <div className="life-slide-art" style={{ minHeight: '260px' }}>
              {currentChapter.svg ? (
                <SvgArtwork markup={currentChapter.svg} alt={currentChapter.title} />
              ) : (
                <CharacterPortraitSvg
                  color={state.avatar_color}
                  mood={currentChapter.mood || 'curious'}
                  variant="chapter"
                />
              )}
            </div>
            <div style={{ textAlign: 'center' }}>
              <h3 className="life-slide-title">{currentChapter.title}</h3>
              <p className="life-slide-desc" style={{ margin: '8px auto 0' }}>
                {currentChapter.subtitle}
              </p>
            </div>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <button type="button" className="life-btn-primary" onClick={() => stepChapter(-1)}>
                <ChevronLeft className="size-4" /> {translateUi("上一页", "Previous page")}
              </button>
              <div className="life-slide-dots">
                {chapters.map((ch, idx) => (
                  <button
                    key={ch.id}
                    type="button"
                    aria-label={`第 ${idx + 1} 页`}
                    className={`life-slide-dot ${idx === safeChapterIdx ? 'life-slide-dot--active' : ''}`}
                    onClick={() => setActiveChapterIdx(idx)}
                  />
                ))}
              </div>
              <button type="button" className="life-btn-primary" onClick={() => stepChapter(1)}>
                {translateUi("下一页", "Next page")} <ChevronRight className="size-4" />
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Sandboxed Gift / Artifact Preview Modal */}
      {previewGift && previewGift.artifact_share_url && (
        <div
          className="living-modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label={previewGift.title}
          onClick={() => setPreviewGift(null)}
        >
          <div className="living-modal" onClick={(e) => e.stopPropagation()}>
            <div className="living-modal-head">
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                <BookOpen className="size-4" />
                <strong>{previewGift.title}</strong>
              </div>
              <Button size="sm" variant="ghost" aria-label={translateUi("关闭预览", "Close preview")} onClick={() => setPreviewGift(null)}>
                <X className="size-4" />
              </Button>
            </div>
            <LivingGiftPreviewBody
              url={previewGift.artifact_share_url}
              title={previewGift.title}
              filename={previewGift.artifact_filename}
            />
          </div>
        </div>
      )}
    </main>
  )
}
