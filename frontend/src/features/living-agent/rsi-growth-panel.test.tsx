import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { describe, expect, it } from 'vitest'
import { RsiGrowthPanel } from './rsi-growth-panel'
import type { GrowthOverviewData } from '@/types/rsi'

const MOCK_OVERVIEW: GrowthOverviewData = {
  days_together: 68,
  active_policy_count: 2,
  shadow_policy_count: 1,
  review_policy_count: 0,
  evolved_skill_count: 1,
  autonomous_schedule_count: 1,
  applied_evolution_count: 2,
  observed_signal_count: 42,
  policies: [
    {
      id: 'pol-1',
      policy_key: 'prompt.urgent_delivery',
      title: '紧急任务精简直达交付',
      summary: '当用户表达紧迫性时优先给出可直接使用的结论。',
      executor_type: 'prompt',
      policy_scope: 'exception_override',
      enforcement: 'preferred',
      specificity: 40,
      condition: { urgency: 'urgent' },
      exception: { explicit_detail_requested: true },
      action_spec: { verbosity: 'concise' },
      instruction_md: '优先直接交付结果。',
      lifecycle_status: 'active',
      version: 2,
      confidence: 0.88,
      support_count: 18,
      counter_count: 2,
      hypothesis: '紧急情境下直接给结论更高效。',
      positive_signals: [],
      negative_signals: [],
      evidence_refs: [],
      shadow_prediction_count: 0,
      source: 'dreaming_agent',
      updated_at: '2026-11-29T06:00:00Z',
    },
    {
      id: 'pol-2',
      policy_key: 'action.evening_study_quiet',
      title: '晚间深度学习时段减少无关打扰',
      summary: '19:00-23:00 专注学习时静默准备资料。',
      executor_type: 'action',
      policy_scope: 'contextual_rule',
      enforcement: 'preferred',
      specificity: 35,
      condition: { hour_range: [19, 23], is_studying: true },
      exception: {},
      action_spec: { suppress_proactive: true },
      instruction_md: '',
      lifecycle_status: 'shadow',
      version: 1,
      confidence: 0.78,
      support_count: 4,
      counter_count: 0,
      hypothesis: '减少打扰优于反复催促。',
      positive_signals: [],
      negative_signals: [],
      evidence_refs: [],
      shadow_prediction_count: 3,
      source: 'dreaming_agent',
      updated_at: '2026-11-29T05:00:00Z',
    },
  ],
  recent_changesets: [
    {
      id: 'cs-1',
      title: '优化晚间学习辅助与静默资料准备',
      summary: '联动新增专注保护策略与 18:45 静默准备日程。',
      rationale: '基于 5 次晚间活跃学习信号。',
      status: 'applied',
      source: 'dreaming_agent',
      evidence_refs: ['sig-1'],
      validation_report: { ok: true },
      tokens_used: 900,
      applied_at: '2026-11-29T05:30:00Z',
      created_at: '2026-11-29T05:30:00Z',
      patches: [
        {
          id: 'p-1',
          change_set_id: 'cs-1',
          order_index: 0,
          target_type: 'behavior_policy',
          target_id: 'action.evening_study_quiet',
          base_version: 0,
          operation: 'create',
          changes: {},
          reason: '保护晚间专注学习',
          confidence: 0.8,
          status: 'applied',
          created_at: '2026-11-29T05:30:00Z',
        },
      ],
    },
  ],
  recent_signals: [],
}

describe('RsiGrowthPanel', () => {
  it('renders growth metrics, filters policies by executor, and runs simulator', () => {
    const queryClient = new QueryClient()
    render(
      <MemoryRouter>
        <QueryClientProvider client={queryClient}>
          <RsiGrowthPanel initialOverview={MOCK_OVERVIEW} previewMode />
        </QueryClientProvider>
      </MemoryRouter>,
    )

    expect(screen.getByText('成长与行为自进化')).toBeTruthy()
    expect(screen.getByText('紧急任务精简直达交付')).toBeTruthy()
    expect(screen.getByText('晚间深度学习时段减少无关打扰')).toBeTruthy()

    // Filter to Action executor only
    fireEvent.click(screen.getByRole('button', { name: 'Action' }))
    expect(screen.queryByText('紧急任务精简直达交付')).toBeNull()
    expect(screen.getByText('晚间深度学习时段减少无关打扰')).toBeTruthy()

    // Run PolicyResolver simulator
    fireEvent.click(screen.getByRole('button', { name: '模拟匹配' }))
    expect(screen.getByText(/命中生效策略/)).toBeTruthy()
  })
})
