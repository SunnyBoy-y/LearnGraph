import { tx as translateUi, useI18n as useUiLocale } from '@/lib/i18n'
import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useParams } from 'react-router-dom'
import {
  GitBranch,
  Pause,
  Play,
  RotateCcw,
  ShieldCheck,
  Sparkles,
  Sliders,
  Zap,
} from 'lucide-react'
import { toast } from 'sonner'
import { Checkbox } from '@/components/ui/checkbox'
import { Input } from '@/components/ui/input'
import { workspaceQueryKey } from '@/lib/query-keys'
import {
  getRsiGrowthOverview,
  previewRsiPolicyResolution,
  rollbackRsiChangeSet,
  rollbackRsiPolicy,
  setRsiPolicyLifecycle,
  triggerRsiDreaming,
} from '@/api/rsi'
import type {
  BehaviorPolicyItem,
  ExecutorType,
  GrowthOverviewData,
  PolicyLifecycle,
  PolicyResolvePreviewResult,
} from '@/types/rsi'
import './rsi-growth.css'

const EXECUTOR_LABELS: Record<ExecutorType | 'all', string> = {
  all: '全部执行器',
  prompt: 'Prompt',
  action: 'Action',
  tool: 'Tool',
  context: 'Context',
  schedule: 'Schedule',
}

const LIFECYCLE_LABELS: Record<PolicyLifecycle | 'all', string> = {
  all: '全部状态',
  active: '生效中',
  shadow: '影子观察',
  review: '待复审',
  retired: '已退役',
  candidate: '候选',
}

export interface RsiGrowthPanelProps {
  initialOverview?: GrowthOverviewData
  previewMode?: boolean
}

export function RsiGrowthPanel({ initialOverview, previewMode = false }: RsiGrowthPanelProps) {
  useUiLocale();
  const queryClient = useQueryClient()
  const { workspaceId = '' } = useParams()
  const overviewKey = workspaceQueryKey(workspaceId, 'rsi-growth-overview')
  const [executorFilter, setExecutorFilter] = useState<ExecutorType | 'all'>('all')
  const [lifecycleFilter, setLifecycleFilter] = useState<PolicyLifecycle | 'all'>('all')
  const [simInput, setSimInput] = useState('快点给我这篇论文的核心结论')
  const [simStudying, setSimStudying] = useState(false)
  const [simResult, setSimResult] = useState<PolicyResolvePreviewResult | null>(null)
  const [localOverview, setLocalOverview] = useState<GrowthOverviewData | null>(initialOverview ?? null)

  const overviewQuery = useQuery({
    queryKey: overviewKey,
    queryFn: getRsiGrowthOverview,
    enabled: !previewMode && Boolean(workspaceId),
    initialData: initialOverview,
  })

  const data = previewMode ? localOverview : overviewQuery.data

  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: overviewKey })
  }

  const dreamMutation = useMutation({
    mutationFn: () => triggerRsiDreaming({ force: true }),
    onSuccess: (res) => {
      invalidate()
      toast.success(
        res.changesets_applied > 0
          ? `Dreaming 完成：沉淀了 ${res.changesets_applied} 项关联进化`
          : `Dreaming 完成：分析了 ${res.signals_analyzed} 条信号，暂无新增变更`,
      )
    },
    onError: () => toast.error('触发 Dreaming 反思失败'),
  })

  const lifecycleMutation = useMutation({
    mutationFn: ({ id, status }: { id: string; status: PolicyLifecycle }) =>
      setRsiPolicyLifecycle(id, status),
    onSuccess: () => {
      invalidate()
      toast.success('已更新策略生命周期状态')
    },
  })

  const rollbackPolicyMutation = useMutation({
    mutationFn: (id: string) => rollbackRsiPolicy(id),
    onSuccess: () => {
      invalidate()
      toast.success('已回滚该策略到上一版本')
    },
  })

  const rollbackChangeSetMutation = useMutation({
    mutationFn: (id: string) => rollbackRsiChangeSet(id),
    onSuccess: () => {
      invalidate()
      toast.success('已整体回滚该次跨资产进化')
    },
  })

  const simMutation = useMutation({
    mutationFn: () =>
      previewRsiPolicyResolution({
        user_message: simInput,
        is_studying: simStudying,
      }),
    onSuccess: (res) => setSimResult(res),
  })

  const handleLifecycleChange = (policy: BehaviorPolicyItem, status: PolicyLifecycle) => {
    if (previewMode && localOverview) {
      const updated = localOverview.policies.map((p) =>
        p.id === policy.id ? { ...p, lifecycle_status: status } : p,
      )
      setLocalOverview({
        ...localOverview,
        policies: updated,
        active_policy_count: updated.filter((p) => p.lifecycle_status === 'active').length,
        shadow_policy_count: updated.filter((p) => p.lifecycle_status === 'shadow').length,
      })
      return
    }
    lifecycleMutation.mutate({ id: policy.id, status })
  }

  const handleSimRun = () => {
    if (previewMode && data) {
      const lower = simInput.toLowerCase()
      const urgent = /快点|急|马上|少说废话|精简/.test(lower)
      const paper = /论文|paper|实验|架构/.test(lower)
      const detail = /图文并茂|详细分析/.test(lower)
      const matches = data.policies
        .filter((p) => p.lifecycle_status === 'active')
        .filter((p) => {
          if (p.policy_key === 'prompt.urgent_delivery') return urgent && !detail
          if (p.policy_key === 'prompt.paper_visual_depth') return paper && (!urgent || detail)
          if (p.policy_key === 'action.evening_study_quiet') return simStudying
          return false
        })
        .map((p) => ({
          policy_id: p.id,
          policy_key: p.policy_key,
          title: p.title,
          executor_type: p.executor_type,
          lifecycle_status: p.lifecycle_status,
          score: 88,
          specificity: p.specificity,
          enforcement: p.enforcement,
          reason: `scope=${p.policy_scope}, specificity=${p.specificity}`,
          action_spec: p.action_spec,
          instruction_md: p.instruction_md,
        }))
      setSimResult({
        detected_context: { urgency: urgent ? 'urgent' : 'normal', task_type: paper ? 'paper_research' : 'general', is_studying: simStudying },
        active_matches: matches,
        shadow_matches: [],
        suppressed_conflicts: urgent && paper && !detail
          ? [{ policy_key: 'prompt.paper_visual_depth', title: '论文研读图文并茂深度分析', reason: 'superseded_by:prompt.urgent_delivery' }]
          : [],
        prompt_block: matches.map((m) => `- ${m.title}: ${m.instruction_md}`).join('\n'),
      })
      return
    }
    simMutation.mutate()
  }

  if (!data) {
    return <div className="rsi-empty">正在加载小猫的成长档案...</div>
  }

  const filteredPolicies = data.policies.filter((p) => {
    if (executorFilter !== 'all' && p.executor_type !== executorFilter) return false
    if (lifecycleFilter !== 'all' && p.lifecycle_status !== lifecycleFilter) return false
    return true
  })

  return (
    <div className="rsi-growth-root">
      <div className="rsi-growth-header">
        <div className="rsi-growth-title-group">
          <h2 className="rsi-growth-title">成长与行为自进化</h2>
          <p className="rsi-growth-subtitle">
            已相处 {data.days_together} 天 · 累计观察 {data.observed_signal_count} 条行为信号 · 权限与安全边界由内核锁定
          </p>
        </div>
        <button
          type="button"
          className="rsi-dream-btn"
          disabled={dreamMutation.isPending}
          onClick={() => (previewMode ? toast.info('预览模式：已模拟触发 Dreaming 周期') : dreamMutation.mutate())}
        >
          <Sparkles className="size-4" />
          {dreamMutation.isPending ? '反思进化中...' : '立即 Dreaming 反思'}
        </button>
      </div>

      <section className="rsi-metrics-grid" aria-label="成长统计">
        <div className="rsi-metric-card">
          <span className="rsi-metric-label">生效中策略</span>
          <span className="rsi-metric-value">{data.active_policy_count}</span>
          <span className="rsi-metric-meta">影子观察 {data.shadow_policy_count} · 待复审 {data.review_policy_count}</span>
        </div>
        <div className="rsi-metric-card">
          <span className="rsi-metric-label">自创技能</span>
          <span className="rsi-metric-value">{data.evolved_skill_count}</span>
          <span className="rsi-metric-meta">经安全校验沉淀</span>
        </div>
        <div className="rsi-metric-card">
          <span className="rsi-metric-label">自主日程</span>
          <span className="rsi-metric-value">{data.autonomous_schedule_count}</span>
          <span className="rsi-metric-meta">预算内运行</span>
        </div>
        <div className="rsi-metric-card">
          <span className="rsi-metric-label">跨资产进化</span>
          <span className="rsi-metric-value">{data.applied_evolution_count}</span>
          <span className="rsi-metric-meta">支持整组回滚</span>
        </div>
      </section>

      <section className="rsi-band">
        <div className="rsi-band-head">
          <h3 className="rsi-band-title">
            <Zap className="size-4" />
            Policy Resolver 情境演练
          </h3>
        </div>
        <div className="rsi-sim-bar">
          <Input
            className="rsi-sim-input"
            value={simInput}
            onChange={(e) => setSimInput(e.target.value)}
            placeholder="输入一句测试消息，如：快点给我结论 / 图文并茂详细分析这篇论文"
            aria-label="测试情境输入"
          />
          <label className="inline-flex cursor-pointer items-center gap-1.5 text-xs">
            <Checkbox
              checked={simStudying}
              onCheckedChange={(checked) => setSimStudying(checked === true)}
            />
            晚间学习中
          </label>
          <button type="button" className="rsi-action-btn" onClick={handleSimRun}>
            <Play className="size-3.5" />
            模拟匹配
          </button>
        </div>
        {simResult && (
          <div className="rsi-sim-result">
            <div>
              命中生效策略 ({simResult.active_matches.length})：
              {simResult.active_matches.length > 0
                ? simResult.active_matches.map((m) => `${m.title} [${m.executor_type}]`).join('、')
                : '无命中（回落默认策略）'}
            </div>
            {simResult.suppressed_conflicts.length > 0 && (
              <div>
                冲突消解抑制：{simResult.suppressed_conflicts.map((c) => `${c.title} (${c.reason})`).join('；')}
              </div>
            )}
          </div>
        )}
      </section>

      <section className="rsi-band">
        <div className="rsi-band-head">
          <h3 className="rsi-band-title">
            <Sliders className="size-4" />
            行为策略库 ({filteredPolicies.length})
          </h3>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
            <div className="rsi-segmented" role="tablist" aria-label="按执行器筛选">
              {(['all', 'prompt', 'action', 'tool', 'context', 'schedule'] as const).map((key) => (
                <button
                  key={key}
                  type="button"
                  className={`rsi-seg-btn ${executorFilter === key ? 'rsi-seg-btn--active' : ''}`}
                  onClick={() => setExecutorFilter(key)}
                >
                  {EXECUTOR_LABELS[key]}
                </button>
              ))}
            </div>
            <div className="rsi-segmented" role="tablist" aria-label="按状态筛选">
              {(['all', 'active', 'shadow', 'review', 'retired'] as const).map((key) => (
                <button
                  key={key}
                  type="button"
                  className={`rsi-seg-btn ${lifecycleFilter === key ? 'rsi-seg-btn--active' : ''}`}
                  onClick={() => setLifecycleFilter(key)}
                >
                  {LIFECYCLE_LABELS[key]}
                </button>
              ))}
            </div>
          </div>
        </div>

        {filteredPolicies.length === 0 ? (
          <div className="rsi-empty">当前筛选条件下还没有行为策略。</div>
        ) : (
          <div className="rsi-policy-grid">
            {filteredPolicies.map((policy) => (
              <article key={policy.id} className="rsi-policy-card">
                <div className="rsi-policy-top">
                  <div>
                    <div className="rsi-policy-name">{policy.title}</div>
                    <div className="rsi-policy-key">
                      {policy.policy_key} · v{policy.version}
                    </div>
                  </div>
                  <span className={`rsi-pill rsi-pill--${policy.lifecycle_status}`}>
                    {LIFECYCLE_LABELS[policy.lifecycle_status]}
                  </span>
                </div>

                <div className="rsi-pill-row">
                  <span className="rsi-pill">{EXECUTOR_LABELS[policy.executor_type]}</span>
                  <span className="rsi-pill">具体度 {policy.specificity}</span>
                  <span className="rsi-pill">置信度 {Math.round(policy.confidence * 100)}%</span>
                </div>

                <p className="rsi-policy-desc">{policy.summary || policy.instruction_md}</p>

                <div className="rsi-policy-stats">
                  <span>支持证据 {policy.support_count}</span>
                  <span>反例 {policy.counter_count}</span>
                  {policy.lifecycle_status === 'shadow' && (
                    <span>影子预测 {policy.shadow_prediction_count}</span>
                  )}
                </div>

                <div className="rsi-policy-actions">
                  {policy.lifecycle_status !== 'active' ? (
                    <button
                      type="button"
                      className="rsi-action-btn"
                      onClick={() => handleLifecycleChange(policy, 'active')}
                    >
                      <Play className="size-3.5" />
                      {translateUi("启用", "Enable")}
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="rsi-action-btn"
                      onClick={() => handleLifecycleChange(policy, 'retired')}
                    >
                      <Pause className="size-3.5" />
                      {translateUi("停用", "Disable")}
                    </button>
                  )}
                  <button
                    type="button"
                    className="rsi-action-btn"
                    onClick={() =>
                      previewMode
                        ? toast.info(`预览模式：回滚策略 ${policy.policy_key}`)
                        : rollbackPolicyMutation.mutate(policy.id)
                    }
                  >
                    <RotateCcw className="size-3.5" />
                    回滚版本
                  </button>
                </div>
              </article>
            ))}
          </div>
        )}
      </section>

      <section className="rsi-band">
        <div className="rsi-band-head">
          <h3 className="rsi-band-title">
            <GitBranch className="size-4" />
            跨资产进化记录 ({data.recent_changesets.length})
          </h3>
        </div>
        {data.recent_changesets.length === 0 ? (
          <div className="rsi-empty">尚未产生进化变更集。随着互动积累，Dreaming 会自动归纳并记录在这里。</div>
        ) : (
          <div className="rsi-changeset-list">
            {data.recent_changesets.map((cs) => (
              <article key={cs.id} className="rsi-changeset-card">
                <div className="rsi-changeset-head">
                  <div>
                    <div className="rsi-policy-name">{cs.title}</div>
                    <div className="rsi-policy-key">
                      {cs.status} · {cs.patches.length} 项关联补丁 · {cs.tokens_used} tokens
                    </div>
                  </div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                    <span className={`rsi-pill ${cs.status === 'applied' ? 'rsi-pill--active' : 'rsi-pill--retired'}`}>
                      <ShieldCheck className="size-3" />
                      {cs.status === 'applied' ? '已应用' : cs.status === 'rolled_back' ? '已回滚' : cs.status}
                    </span>
                    {cs.status === 'applied' && (
                      <button
                        type="button"
                        className="rsi-action-btn"
                        onClick={() =>
                          previewMode
                            ? toast.info(`预览模式：回滚变更集 ${cs.title}`)
                            : rollbackChangeSetMutation.mutate(cs.id)
                        }
                      >
                        <RotateCcw className="size-3.5" />
                        整组回滚
                      </button>
                    )}
                  </div>
                </div>
                <p className="rsi-policy-desc">{cs.summary}</p>
                <div className="rsi-patch-list">
                  {cs.patches.map((patch) => (
                    <div key={patch.id} className="rsi-patch-row">
                      <span className="rsi-pill">{patch.operation.toUpperCase()}</span>
                      <span className="rsi-pill">{patch.target_type}</span>
                      <span>{patch.target_id}</span>
                      <span style={{ color: '#6b7280' }}>{patch.reason}</span>
                    </div>
                  ))}
                </div>
              </article>
            ))}
          </div>
        )}
      </section>
    </div>
  )
}
