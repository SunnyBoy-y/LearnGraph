import { describe, expect, it, vi, beforeEach } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes } from "react-router-dom";

import { ReflectionsPage } from "./reflections-page";

const { mockDetail, confirmMock, applyStrategyMock, shareMock, getReflectionMock } = vi.hoisted(() => ({
  confirmMock: vi.fn(),
  applyStrategyMock: vi.fn(),
  shareMock: vi.fn(),
  getReflectionMock: vi.fn(),
  mockDetail: {
  id: "rep-1",
  period_type: "daily" as const,
  period_key: "2026-11-29",
  period_start: "2026-11-28T16:00:00Z",
  period_end: "2026-11-29T16:00:00Z",
  style: "humorous_friend" as const,
  status: "ready" as const,
  activity_level: "full" as const,
  headline: "又是试图把整个互联网装进 LearnGraph 的一天。",
  summary: "今天的你一边嫌界面太复杂，一边思考怎么加入更多功能。",
  roast_text: "你的需求管理方式很有特色：每解决一个问题，就顺手发现三个新问题。",
  reflection_text: "明天不妨先验证一个完整的功能闭环，而不是继续扩展功能边界。",
  letter_text: "",
  manual_notes_text: "",
  stats: {
    discussed_topics: 12,
    design_decisions: 5,
    pending_validations: 3,
    session_count: 4,
    message_count: 28,
    episode_count: 3,
    knowledge_nodes_touched: 2,
  },
  focus_areas: [
    { label: "LearnGraph 界面优化", percentage: 45, count: 9, color_token: "slate", session_ids: ["s1"] },
    { label: "Agent 架构设计", percentage: 30, count: 6, color_token: "sage", session_ids: ["s2"] },
    { label: "DataGraph", percentage: 15, count: 3, color_token: "plum", session_ids: ["s3"] },
    { label: "其他探索", percentage: 10, count: 2, color_token: "ochre", session_ids: ["s4"] },
  ],
  takeaways: [
    {
      title: "明确了学习图谱的核心展示方式",
      detail: "减少无意义的视图切换，回归高效率的树形结构。",
      evidence_refs: [{ session_id: "s1", session_title: "界面优化", excerpt: "树形结构" }],
    },
  ],
  daily_quote: {
    text: "删除功能有时候比开发功能更有价值。",
    speaker: "user" as const,
    context: "来自会话「界面优化」",
    evidence_ref: { session_id: "s1", session_title: "界面优化", excerpt: "删除功能" },
  },
  memorable_moment: {
    title: "最投入的一场讨论：LearnGraph 界面优化",
    description: "共往返 14 条消息。",
    evidence_ref: { session_id: "s1", session_title: "界面优化", excerpt: "树形结构" },
  },
  knowledge_footprint: [
    { node_id: "n1", graph_id: "g1", title: "上下文预算管理", status: "verified", mastery_score: 0.8 },
  ],
  weekly_loops: [],
  on_this_day: [],
  goal_drift: [],
  evidence_refs: [
    { session_id: "s1", session_title: "LearnGraph 界面优化讨论", excerpt: "回归树形结构" },
  ],
  source_session_ids: ["s1", "s2"],
  candidates: [
    {
      id: "cand-1",
      report_id: "rep-1",
      title: "偏好单一、高效率的学习图谱视图",
      content: "减少无意义的视图切换，保持清晰树形结构。",
      record_kind: "preference_memory",
      confidence: 0.85,
      evidence_refs: [{ session_id: "s1", session_title: "LearnGraph 界面优化讨论", excerpt: "树形结构" }],
      conflict_summary: null,
      status: "pending" as const,
      confirmed_memory_id: null,
      reviewed_at: null,
    },
  ],
  suggested_followups: ["你为什么会对我做出这个评价？"],
  generation_source: "ai",
  revision: 1,
  generated_at: "2026-11-29T14:00:00Z",
  },
}));

vi.mock("@/api", () => ({
  getReflectionPreferences: async () => ({
    auto_enabled: false,
    generation_time: "22:00",
    timezone_name: "Asia/Shanghai",
    default_style: "humorous_friend",
    memory_feedback_enabled: true,
    excluded_session_ids: [],
    style_presets: [
      { id: "gentle", label: "温柔陪伴", description: "温和鼓励", preview: "今天很稳。" },
      { id: "humorous_friend", label: "幽默损友", badge: "推荐默认", description: "幽默轻吐槽", preview: "待办繁殖速度很快。" },
      { id: "sharp", label: "犀利毒舌", description: "直戳盲区", preview: "先闭环再开坑。" },
      { id: "professional", label: "专业复盘", description: "结构化复盘", preview: "建议拆分验证。" },
    ],
  }),
  getReflectionCalendar: async () => ({
    year: 2026,
    month: 11,
    days: [
      {
        date: "2026-11-29",
        has_report: true,
        report_id: "rep-1",
        status: "ready",
        activity_level: "full",
        headline: mockDetail.headline,
        focus_tags: ["LearnGraph 界面优化"],
      },
    ],
    recent_reports: [],
  }),
  listReflections: async () => [
    {
      id: "rep-1",
      period_type: "daily",
      period_key: "2026-11-29",
      period_start: mockDetail.period_start,
      period_end: mockDetail.period_end,
      style: "humorous_friend",
      status: "ready",
      activity_level: "full",
      headline: mockDetail.headline,
      summary: mockDetail.summary,
      focus_tags: ["LearnGraph 界面优化", "Agent 架构设计"],
      pending_candidate_count: 1,
      revision: 1,
      generated_at: mockDetail.generated_at,
    },
  ],
  getReflection: (...args: unknown[]) => getReflectionMock(...args),
  getReflectionTimeline: async () => ({ items: [] }),
  listSessions: async () => [],
  generateReflection: async () => mockDetail,
  updateReflectionNotes: async () => mockDetail,
  confirmReflectionCandidates: (...args: unknown[]) => confirmMock(...args),
  dismissReflectionCandidate: async () => mockDetail,
  updateReflectionPreferences: async () => ({}),
  createReflectionFollowup: async () => ({
    session_id: "chat-followup-1",
    title: "每日回顾追问 · 2026-11-29",
    initial_prompt: "你为什么会对我做出这个评价？",
  }),
  shareReflection: (...args: unknown[]) => shareMock(...args),
  applyReflectionStrategy: (...args: unknown[]) => applyStrategyMock(...args),
  rollbackReflectionStrategy: async () => ({
    changeset_id: "cs-1",
    status: "rolled_back",
    report: mockDetail,
  }),
}));

describe("ReflectionsPage", () => {
  beforeEach(() => {
    confirmMock.mockReset();
    applyStrategyMock.mockReset();
    shareMock.mockReset();
    getReflectionMock.mockReset();
    getReflectionMock.mockResolvedValue(mockDetail);
    confirmMock.mockResolvedValue({
      confirmed_ids: ["cand-1"],
      created_memory_ids: ["mem-1"],
      report: {
        ...mockDetail,
        candidates: [{ ...mockDetail.candidates[0], status: "confirmed", confirmed_memory_id: "mem-1" }],
      },
    });
  });

  it("renders daily reflection report, stats, focus bars, roast, and confirms candidate memory", async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter initialEntries={["/w/ws-1/reflections"]}>
          <Routes>
            <Route path="/w/:workspaceId/reflections" element={<ReflectionsPage />} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    );

    await screen.findByText("AI 吐槽时间");
    expect(screen.getByText("12")).toBeInTheDocument();
    expect(screen.getByText("45%")).toBeInTheDocument();
    expect(screen.getByText("偏好单一、高效率的学习图谱视图")).toBeInTheDocument();

    const selectAllCheckbox = screen.getByRole("checkbox", { name: "全选候选记忆" });
    expect(selectAllCheckbox).not.toBeChecked();
    fireEvent.click(selectAllCheckbox);
    const confirmBtn = screen.getByRole("button", { name: /确认 1 条记忆/ });
    fireEvent.click(confirmBtn);

    await waitFor(() => {
      expect(confirmMock).toHaveBeenCalledWith("rep-1", ["cand-1"]);
    });
  });

  it("renders free-form editorial diary with diagram, autonomous plan, collapsible aux drawer, and RSI strategy action", async () => {
    const editorialDetail = {
      ...mockDetail,
      id: "rep-editorial-1",
      headline: "关于一个声称自己什么都没开始，却造了一个世界的人。",
      author_name: "本猫的观察日记",
      author_signature: "—— 一只对人类行为感到困惑的猫",
      perspectives_used: ["you", "me", "us"],
      blocks: [
        { id: "b1", kind: "prose", markdown: "今天有件事让我印象很深。" },
        {
          id: "b2",
          kind: "diagram",
          title: "我发现了一个有意思的规律。",
          caption: "你对技术的兴趣，似乎经常遵循这样的路径：",
          data: {
            nodes: ["提出问题", "理解原理", "要求 Demo", "探索边界"],
            loop_label: "发现新的问题，再继续探索",
          },
        },
        {
          id: "b3",
          kind: "autonomous_plan",
          title: "本猫的自主计划",
          caption: "由今日观察产生的自主探索意图",
          data: {
            title: "研究沙箱中的 Three.js 预置依赖与离线加载方案。",
            decision: "pending",
            status_label: "待执行",
          },
        },
      ],
      strategy_proposals: [
        {
          changeset_id: "cs-1",
          policy_key: "prefer_interactive_demo",
          title: "讲解复杂技术时优先给可交互 Demo",
          summary: "用户在流式 HTML 讨论中通过交互模拟器更快理解渲染节奏。",
          executor_type: "prompt",
          instruction_md: "优先提供可交互示例",
          confidence: 0.82,
          status: "validated",
          evidence_refs: ["reflection:rep-editorial-1"],
        },
      ],
    };
    getReflectionMock.mockResolvedValue(editorialDetail);
    applyStrategyMock.mockResolvedValue({
      changeset_id: "cs-1",
      status: "applied",
      report: {
        ...editorialDetail,
        strategy_proposals: [{ ...editorialDetail.strategy_proposals[0], status: "applied" }],
      },
    });

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter initialEntries={["/w/ws-1/reflections"]}>
          <Routes>
            <Route path="/w/:workspaceId/reflections" element={<ReflectionsPage />} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    );

    await screen.findByText("本猫的观察日记");
    expect(screen.getByText("提出问题")).toBeInTheDocument();
    expect(screen.getByText("研究沙箱中的 Three.js 预置依赖与离线加载方案。")).toBeInTheDocument();
    expect(screen.getByText("待执行")).toBeInTheDocument();
    expect(screen.getByText("—— 一只对人类行为感到困惑的猫")).toBeInTheDocument();

    // Expand collapsible auxiliary drawer and apply RSI strategy
    fireEvent.click(screen.getByRole("button", { name: /查看原始记录/ }));
    const applyBtn = await screen.findByRole("button", { name: /启用策略/ });
    fireEvent.click(applyBtn);

    await waitFor(() => {
      expect(applyStrategyMock).toHaveBeenCalledWith("rep-editorial-1", "cs-1");
    });
  });

  it("renders generative journal_document with two_column, cycle diagram, quote, timeline, and chart", async () => {
    const generativeDetail = {
      ...mockDetail,
      id: "rep-gen-1",
      headline: "本来只想学点东西，结果造了一个世界。",
      journal_document: {
        schema_version: 1,
        title: "本来只想学点东西，结果造了一个世界。",
        issue_label: "个人回顾 / 029",
        theme: "paper" as const,
        layout: "editorial_split" as const,
        reading_note: "来自今天的学习与探索记录",
        content_blocks: [
          {
            id: "g1",
            kind: "two_column" as const,
            data: {
              ratio: "wide_left",
              left: [{ id: "g1-l", kind: "prose", markdown: "今天的探索路线多少有点离谱。" }],
              right: [
                {
                  id: "g1-r",
                  kind: "quote",
                  markdown: "「像一个拿着锤子逛科技馆的人。」",
                  caption: "今日观察",
                },
              ],
            },
          },
          {
            id: "g2",
            kind: "diagram" as const,
            data: {
              style: "cycle",
              center_title: "反复优化",
              center_subtitle: "尚未验证最终效果",
              nodes: ["发现问题", "提出方案", "继续修改", "再次发现问题"],
            },
          },
          {
            id: "g3",
            kind: "timeline" as const,
            data: {
              items: [
                { time: "上午", title: "研究流式 HTML", detail: "做了可切换对比模拟器" },
              ],
            },
          },
          {
            id: "g4",
            kind: "chart" as const,
            title: "时间分配",
            data: {
              items: [{ label: "前端探索", value: 60, unit: "%", tone: "sage" }],
            },
          },
        ],
      },
    };
    getReflectionMock.mockResolvedValue(generativeDetail);

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter initialEntries={["/w/ws-1/reflections"]}>
          <Routes>
            <Route path="/w/:workspaceId/reflections" element={<ReflectionsPage />} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    );

    await screen.findByText("本来只想学点东西，结果造了一个世界。");
    expect(screen.getByText("个人回顾 / 029")).toBeInTheDocument();
    expect(screen.getByText("今天的探索路线多少有点离谱。")).toBeInTheDocument();
    expect(screen.getByText("反复优化")).toBeInTheDocument();
    expect(screen.getByText("研究流式 HTML")).toBeInTheDocument();
    expect(screen.getByText("前端探索")).toBeInTheDocument();
    expect(screen.getByText("来自今天的学习与探索记录")).toBeInTheDocument();
  });
});
