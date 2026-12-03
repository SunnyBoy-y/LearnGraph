import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import "./src/index.css";
import { apiClient } from "@/api/client";
import { ReflectionsPage } from "@/features/reflections/reflections-page";
import type {
  ReflectionCalendarResponse,
  ReflectionPreference,
  ReflectionReportDetail,
  ReflectionTimelineResponse,
} from "@/types/reflections";

const worldCubesIllustrationSvg = `<svg viewBox="0 0 680 240" width="680" height="240" fill="none" xmlns="http://www.w3.org/2000/svg">
  <g stroke="#e5e0d4" stroke-width="1">
    <line x1="36" y1="24" x2="644" y2="24"/><line x1="36" y1="68" x2="644" y2="68"/>
    <line x1="36" y1="112" x2="644" y2="112"/><line x1="36" y1="156" x2="644" y2="156"/>
    <line x1="36" y1="200" x2="644" y2="200"/>
    <line x1="96" y1="14" x2="96" y2="220"/><line x1="216" y1="14" x2="216" y2="220"/>
    <line x1="336" y1="14" x2="336" y2="220"/><line x1="456" y1="14" x2="456" y2="220"/>
    <line x1="576" y1="14" x2="576" y2="220"/>
  </g>
  <ellipse cx="340" cy="204" rx="146" ry="18" fill="#e6e1d3"/>
  <g stroke="#6c5b47" stroke-width="1.4" stroke-linejoin="round">
    <polygon points="236,130 306,90 376,130 306,170" fill="#a4bc93"/>
    <polygon points="236,130 306,170 306,210 236,170" fill="#b49a7d"/>
    <polygon points="376,130 306,170 306,210 376,170" fill="#9a8064"/>
    <polygon points="306,90 376,50 446,90 376,130" fill="#9db78b"/>
    <polygon points="306,90 376,130 376,170 306,130" fill="#af9577"/>
    <polygon points="446,90 376,130 376,170 446,130" fill="#8e755b"/>
    <polygon points="288,60 348,26 408,60 348,94" fill="#b4ca9f"/>
    <polygon points="288,60 348,94 348,132 288,98" fill="#ba9f82"/>
    <polygon points="408,60 348,94 348,132 408,98" fill="#9b8267"/>
  </g>
  <path d="M168 64 Q216 48 264 78" stroke="#7a8a73" stroke-width="1.5" stroke-dasharray="5 5"/>
  <path d="M514 72 Q478 106 428 118" stroke="#7a8a73" stroke-width="1.5" stroke-dasharray="5 5"/>
  <path d="M162 174 Q202 176 232 158" stroke="#7a8a73" stroke-width="1.5" stroke-dasharray="5 5"/>
  <text x="64" y="68" fill="#5d594f" font-size="14" font-family="system-ui, sans-serif">流式 HTML</text>
  <text x="58" y="178" fill="#5d594f" font-size="14" font-family="system-ui, sans-serif">从想法到原型</text>
  <text x="506" y="62" fill="#5d594f" font-size="14" font-family="system-ui, sans-serif">Three.js</text>
</svg>`;

const quietHorizonIllustrationSvg = `<svg viewBox="0 0 680 190" width="680" height="190" fill="none" xmlns="http://www.w3.org/2000/svg">
  <circle cx="485" cy="64" r="38" fill="#E3C792"/>
  <path d="M0 165 Q175 88 355 152 Q510 92 680 144 L680 190 L0 190 Z" fill="#DDE4D6"/>
  <path d="M0 174 Q165 138 310 176 Q495 128 680 168 L680 190 L0 190 Z" fill="#AABBA1"/>
  <line x1="138" y1="92" x2="138" y2="146" stroke="#7E8D76" stroke-width="3" stroke-linecap="round"/>
  <line x1="138" y1="112" x2="122" y2="96" stroke="#7E8D76" stroke-width="2.5" stroke-linecap="round"/>
  <line x1="138" y1="110" x2="156" y2="90" stroke="#7E8D76" stroke-width="2.5" stroke-linecap="round"/>
  <line x1="566" y1="104" x2="566" y2="146" stroke="#7E8D76" stroke-width="2.5" stroke-linecap="round"/>
  <line x1="566" y1="120" x2="552" y2="108" stroke="#7E8D76" stroke-width="2.2" stroke-linecap="round"/>
</svg>`;

const dailyReport: ReflectionReportDetail = {
  id: "rep-daily-2026-11-29",
  period_type: "daily",
  period_key: "2026-11-29",
  period_start: "2026-11-28T16:00:00Z",
  period_end: "2026-11-29T16:00:00Z",
  style: "humorous_friend",
  status: "ready",
  activity_level: "full",
  headline: "本来只想学点东西，结果造了一个世界。",
  summary:
    "今天你一边坦诚「事情一直拖着没开始」很焦虑，一边研究了流式 HTML、读了 ITSM 课件，还顺手把二维小游戏升级成了三维《我的世界》。",
  roast_text:
    "今天的你有点像一个拿着锤子逛科技馆的人：看到什么都想拆开看看，再试着自己造一个。",
  reflection_text:
    "这种把抽象技术变成亲手可操作模拟器的学习方式值得保留。",
  letter_text: "",
  manual_notes_text: "",
  author_name: "个人回顾",
  author_badge: "",
  author_signature: "来自今天的学习与探索记录",
  narrative_form: "magazine",
  perspectives_used: ["you", "me", "us"],
  share_snippet:
    "今天记了一笔：《本来只想学点东西，结果造了一个世界。》\n从流式 HTML 到 ITSM，最后还搭了一个 3D 沙盒——这种把抽象概念做成模拟器亲手验证的方式太酷了。",
  journal_document: {
    schema_version: 1,
    title: "本来只想学点东西，结果造了一个世界。",
    issue_label: "个人回顾 / 029",
    theme: "paper",
    layout: "editorial_split",
    reading_note: "来自今天的学习与探索记录",
    content_blocks: [
      {
        id: "blk-hero-split",
        kind: "two_column",
        data: {
          ratio: "wide_left",
          left: [
            {
              id: "blk-open",
              kind: "prose",
              markdown:
                "今天的探索路线多少有点离谱。\n\n从研究 HTML 的流式渲染开始，转头去学 ITSM，又研究了一下拖延问题，最后甚至开始尝试制作一个第一人称的《我的世界》。\n\n不过，我注意到了一个有意思的地方。",
            },
          ],
          right: [
            {
              id: "blk-art",
              kind: "illustration",
              svg: worldCubesIllustrationSvg,
            },
          ],
        },
      },
      {
        id: "blk-insight",
        kind: "prose",
        title: "你更喜欢亲手验证，而不是被动接受。",
        markdown:
          "你似乎特别喜欢把抽象的技术问题变成一个能够亲手操作的东西。比起阅读一段关于渲染原理的解释，你更愿意直接做一个模拟器看看。\n\n这种学习方式值得保留。",
      },
      { id: "blk-div-1", kind: "divider" },
      {
        id: "blk-metrics",
        kind: "metrics_strip",
        data: {
          items: [
            { value: "14", label: "场对话" },
            { value: "82", label: "条消息" },
          ],
          keywords: ["好奇心", "动手", "探索"],
        },
      },
      {
        id: "blk-roast",
        kind: "callout",
        tone: "humorous",
        markdown:
          "今天的你有点像一个拿着锤子逛科技馆的人：看到什么都想拆开看看，再试着自己造一个。",
      },
      {
        id: "blk-quote",
        kind: "quote",
        markdown: "「删除功能有时候比开发功能更有价值。」",
        caption: "来自会话「LearnGraph 界面优化讨论」",
        data: { speaker: "user", session_id: "s1" },
      },
    ],
  },
  blocks: [
    {
      id: "blk-open",
      kind: "prose",
      markdown: "今天的探索路线多少有点离谱。",
    },
  ],
  autonomous_intentions: [
    {
      id: "intent-threejs-offline",
      title: "研究沙箱中的 Three.js 预置依赖与离线加载方案",
      motivation_note: "让交互式 3D 作品在不依赖外部 CDN 时也能稳定运行，后续能顺手做更有意思的小玩意儿。",
      kind: "explore_topic",
      topic_key: "threejs_offline_sandbox",
      decision: "pending",
      permission_tier: "low_risk_private",
      estimated_tokens: 3500,
      evidence_refs: ["reflection:rep-daily-2026-11-29", "session:s2"],
      is_new: true,
      status_label: "待执行",
    },
  ],
  strategy_proposals: [
    {
      changeset_id: "cs-interactive-demo",
      policy_key: "prefer_interactive_demo",
      title: "讲解抽象技术时优先提供可交互 Demo",
      summary: "在流式 HTML 等概念学习中，用户倾向先通过可操作模拟器直观看懂原理，再补充理论定义。",
      executor_type: "prompt",
      instruction_md: "讲解抽象前端或系统概念时，优先给出可操作的最小交互示例，再补齐定义与边界条件。",
      confidence: 0.84,
      status: "validated",
      evidence_refs: ["reflection:rep-daily-2026-11-29", "session:s1"],
    },
  ],
  continuity_refs: [
    {
      ref_type: "unfinished_intention",
      ref_id: "intent-threejs-offline",
      date_label: "2026-11-29",
      title: "研究沙箱中的 Three.js 预置依赖与离线加载方案",
      status: "pending",
      note: "已进入 Living Agent 自主探索队列，尚未执行。",
    },
  ],
  stats: {
    discussed_topics: 13,
    design_decisions: 2,
    pending_validations: 4,
    session_count: 14,
    message_count: 82,
    episode_count: 5,
    knowledge_nodes_touched: 4,
  },
  focus_areas: [
    { label: "流式 HTML 与前端交互", percentage: 34, count: 28, color_token: "slate", session_ids: ["s1"] },
    { label: "2D/3D 沙盒小游戏", percentage: 26, count: 21, color_token: "sage", session_ids: ["s2"] },
    { label: "ITSM 课件与六级备考", percentage: 24, count: 20, color_token: "plum", session_ids: ["s3"] },
    { label: "启动焦虑与最小第一步", percentage: 16, count: 13, color_token: "ochre", session_ids: ["s4"] },
  ],
  takeaways: [
    {
      title: "明确了学习图谱的核心展示方式",
      detail: "减少无意义的视图切换，回归高效率的树形结构。",
      evidence_refs: [{ session_id: "s1", session_title: "LearnGraph 界面优化讨论", excerpt: "树形结构" }],
    },
    {
      title: "形成了大文件处理的架构思路",
      detail: "按需读取、上下文预算管理、工具结果卸载。",
      evidence_refs: [{ session_id: "s2", session_title: "Agent 上下文预算设计", excerpt: "工具结果卸载" }],
    },
  ],
  daily_quote: {
    text: "删除功能有时候比开发功能更有价值。",
    speaker: "user",
    context: "来自会话「LearnGraph 界面优化讨论」",
    evidence_ref: { session_id: "s1", session_title: "LearnGraph 界面优化讨论", excerpt: "删除功能" },
  },
  memorable_moment: {
    title: "最投入的一场讨论：Agent 上下文预算设计",
    description: "共往返 16 条消息，把大文件读取与工具结果卸载拆解成了可执行契约。",
    evidence_ref: { session_id: "s2", session_title: "Agent 上下文预算设计", excerpt: "上下文预算" },
  },
  knowledge_footprint: [
    { node_id: "n1", graph_id: "g1", title: "树形图谱交互密度", status: "verified", mastery_score: 0.85 },
    { node_id: "n2", graph_id: "g1", title: "上下文预算管理", status: "verified", mastery_score: 0.8 },
    { node_id: "n3", graph_id: "g2", title: "事件溯源记忆反思层", status: "studying", mastery_score: 0.65 },
  ],
  weekly_loops: [],
  on_this_day: [],
  goal_drift: [],
  evidence_refs: [
    { session_id: "s1", session_title: "LearnGraph 界面优化讨论", excerpt: "回归高效率树形结构" },
    { session_id: "s2", session_title: "Agent 上下文预算设计", excerpt: "按需读取与工具结果卸载" },
    { session_id: "s3", session_title: "Reflection Engine 架构讨论", excerpt: "候选记忆需人工确认" },
  ],
  source_session_ids: ["s1", "s2", "s3"],
  candidates: [
    {
      id: "cand-1",
      report_id: "rep-daily-2026-11-29",
      title: "偏好通过可交互 Demo 理解抽象技术概念",
      content: "在学习流式 HTML 等概念时，倾向直接运行交互式模拟器直观观察渲染节奏。",
      record_kind: "preference_memory",
      memory_category: "long_term_preference",
      confidence: 0.88,
      evidence_refs: [{ session_id: "s1", session_title: "什么是流式html", excerpt: "交互模拟器" }],
      conflict_summary: null,
      status: "pending",
      confirmed_memory_id: null,
      reviewed_at: null,
    },
    {
      id: "cand-2",
      report_id: "rep-daily-2026-11-29",
      title: "当前面临任务启动阻力，适合用最小第一步破冰",
      content: "在面对拖延焦虑时，优先拆出一个 2 分钟可执行的小动作比列长清单更有效。",
      record_kind: "procedural_memory",
      memory_category: "short_term_state",
      confidence: 0.84,
      evidence_refs: [{ session_id: "s4", session_title: "面对焦虑事情的处理方法", excerpt: "把今天能动手的第一步拆出来" }],
      conflict_summary: null,
      status: "pending",
      confirmed_memory_id: null,
      reviewed_at: null,
    },
    {
      id: "cand-3",
      report_id: "rep-daily-2026-11-29",
      title: "正在学习 IT 服务管理（ITSM）课件",
      content: "上传并开始学习《IT 服务管理（ITSM）概述与痛点认知》相关内容。",
      record_kind: "semantic_memory",
      memory_category: "factual_memory",
      confidence: 0.82,
      evidence_refs: [{ session_id: "s3", session_title: "我要学习这个", excerpt: "ITSM 概述" }],
      conflict_summary: null,
      status: "pending",
      confirmed_memory_id: null,
      reviewed_at: null,
    },
  ],
  suggested_followups: [
    "你为什么会对我做出这个评价？",
    "根据今天的不足，为明天制定计划。",
    "我为什么最近总是遇到相同的问题？",
    "对比上周，我有哪些进步？",
  ],
  generation_source: "ai",
  revision: 1,
  generated_at: "2026-11-29T14:00:00Z",
};

const weeklyReport: ReflectionReportDetail = {
  ...dailyReport,
  id: "rep-weekly-2026-W48",
  period_type: "weekly",
  period_key: "2026-W48",
  headline: "本周关键词：一边删冗余，一边长出新架构。",
  summary: "连续三天围绕界面优化与信息密度展开收敛，已经能看出你在交互效率与功能一致性上的稳定偏好。",
  roast_text: "这周你在 3 个不同会话里都绕回了侧边栏信息密度——讨论深度满分，下周该给它一个硬性验收节点了。",
  journal_document: {
    schema_version: 1,
    title: "本周关键词：一边删冗余，一边长出新架构。",
    issue_label: "周度特辑 / 2026-W48",
    theme: "sketch",
    layout: "timeline_focus",
    reading_note: "本周回顾 · 跨日轨迹整理",
    content_blocks: [
      {
        id: "w-open",
        kind: "prose",
        markdown: "连续三天围绕界面优化与信息密度展开收敛，已经能看出你在交互效率与功能一致性上的稳定偏好。",
      },
      {
        id: "w-timeline",
        kind: "timeline",
        title: "本周演进脉络",
        data: {
          items: [
            { time: "周二", title: "侧边栏入口收敛", detail: "把低频页面归并到二级入口，减少视觉干扰。", session_id: "s1" },
            { time: "周四", title: "上下文预算契约", detail: "明确大文件按需读取与工具结果卸载策略。", session_id: "s2" },
            { time: "周日", title: "生成式回顾画布", detail: "从固定栏目报表转向每天不一样的个人日记。", session_id: "s3" },
          ],
        },
      },
      {
        id: "w-chart",
        kind: "chart",
        title: "本周精力流向",
        data: {
          items: [
            { label: "前端交互与体验", value: 42, unit: "%", tone: "sage" },
            { label: "Agent 架构与记忆", value: 33, unit: "%", tone: "slate" },
            { label: "日常学习与实验", value: 25, unit: "%", tone: "ochre" },
          ],
        },
      },
    ],
  },
  weekly_loops: [
    {
      topic: "侧边栏入口收敛",
      occurrences: 3,
      summary: "本周在 3 个会话里反复权衡入口层级与导航简洁度。",
      suggested_breakthrough: "锁定二级入口方案并用真实使用 7 天验证，不再反复改结构。",
      evidence_refs: [{ session_id: "s1", session_title: "LearnGraph 界面优化讨论", excerpt: "导航收敛" }],
    },
  ],
  candidates: [],
};

const monthlyReport: ReflectionReportDetail = {
  ...dailyReport,
  id: "rep-monthly-2026-11",
  period_type: "monthly",
  period_key: "2026-11",
  headline: "11 月轨迹：从功能堆叠走向系统克制。",
  summary: "拉长到一个月尺度，LearnGraph 的记忆、图谱与反思模块正在从各自独立走向闭环协同。",
  roast_text: "这个月你一边嫌系统复杂，一边又亲手搭出了最完整的 Reflection Engine——但至少这次你是复用底座而不是重造轮子。",
  letter_text:
    "写给 2026-11 的你：\n\n这个月你在 LearnGraph 里留下了大量扎实的技术决策。相比月初到处探索可能性，月末的你已经越来越清楚什么该留、什么该删。下个月选定一两个最想交付的闭环，稳稳做透就好。",
  journal_document: {
    schema_version: 1,
    title: "11 月轨迹：从功能堆叠走向系统克制。",
    issue_label: "月度专刊 / 2026-11",
    theme: "warm_letter",
    layout: "letter",
    reading_note: "写给 2026 年 11 月走过的路",
    content_blocks: [
      {
        id: "m-letter",
        kind: "prose",
        tone: "warm",
        markdown:
          "写给 2026-11 的你：\n\n这个月你在 LearnGraph 里留下了大量扎实的技术决策。相比月初到处探索可能性，月末的你已经越来越清楚什么该留、什么该删。\n\n下个月选定一两个最想交付的闭环，稳稳做透就好。",
      },
    ],
  },
  goal_drift: [
    {
      goal_id: "g1",
      goal_title: "LearnGraph 核心体验与架构收敛",
      alignment: "aligned",
      note: "本月 75% 的会话与图谱更新都紧密围绕该目标推进。",
    },
    {
      goal_id: "g2",
      goal_title: "DataGraph 独立实验",
      alignment: "drifting",
      note: "本月占比 15%，建议确认下月是否继续保持低权重。",
    },
  ],
  candidates: [],
};

const busyLoopDayReport: ReflectionReportDetail = {
  ...dailyReport,
  id: "rep-daily-2026-11-28",
  period_key: "2026-11-28",
  headline: "今天很忙。但我们到底在忙什么？",
  summary: "今天的对话涉及了很多事情，但有几个问题似乎一直在原地打转。",
  roast_text: "每次修改都带来了新的想法，但缺少一个明确的验收标准。",
  reflection_text: "选一个已经修改过多次的功能，完整地从用户视角走一遍，看看问题是否真的解决了。",
  narrative_form: "sharp_review",
  journal_document: {
    schema_version: 1,
    title: "今天很忙。但我们到底在忙什么？",
    issue_label: "个人回顾 / 028",
    theme: "editorial",
    layout: "single_column",
    reading_note: "AI 的观察与建议，不代表已经确认的行为规律。",
    content_blocks: [
      {
        id: "loop-1",
        kind: "prose",
        markdown: "今天的对话涉及了很多事情，但有几个问题似乎一直在原地打转。",
      },
      {
        id: "loop-2",
        kind: "diagram",
        data: {
          style: "cycle",
          center_title: "反复优化",
          center_subtitle: "尚未验证最终效果",
          nodes: ["发现问题", "提出方案", "继续修改", "再次发现问题"],
        },
      },
      {
        id: "loop-3",
        kind: "prose",
        markdown:
          "我翻看了最近几天的记录，发现我们可能正在进入一个循环：每次修改都带来了新的想法，但缺少一个明确的验收标准。\n\n这不是说优化没有价值，而是我们或许应该先定义什么叫「已经足够好」。",
      },
      {
        id: "loop-4",
        kind: "callout",
        title: "明天不妨只做一件事。",
        tone: "emphasis",
        markdown: "选一个已经修改过多次的功能，完整地从用户视角走一遍，看看问题是否真的解决了。",
      },
    ],
  },
  blocks: [],
  candidates: [],
  strategy_proposals: [],
  autonomous_intentions: [],
};

const quietDayReport: ReflectionReportDetail = {
  ...dailyReport,
  id: "rep-daily-2026-11-27",
  period_key: "2026-11-27",
  activity_level: "light",
  headline: "今天，没有什么大事发生。",
  summary: "只聊了几次天，读了一些东西，也没有产生新的计划。",
  roast_text: "",
  reflection_text: "那就记到这里吧。不是每一天都需要有突破，也不是每一页日记都必须写满。",
  narrative_form: "short_note",
  stats: {
    discussed_topics: 2,
    design_decisions: 0,
    pending_validations: 0,
    session_count: 2,
    message_count: 9,
    episode_count: 1,
    knowledge_nodes_touched: 0,
  },
  journal_document: {
    schema_version: 1,
    title: "今天，没有什么大事发生。",
    issue_label: "个人回顾 / 027",
    theme: "minimal",
    layout: "quiet_note",
    reading_note: "普通的一天，也值得留存。",
    content_blocks: [
      {
        id: "quiet-art",
        kind: "illustration",
        svg: quietHorizonIllustrationSvg,
        tone: "minimal",
      },
      {
        id: "quiet-body",
        kind: "prose",
        markdown:
          "只聊了几次天，读了一些东西，也没有产生新的计划。\n\n那就记到这里吧。不是每一天都需要有突破，也不是每一页日记都必须写满。",
      },
    ],
  },
  blocks: [],
  candidates: [],
  strategy_proposals: [],
  autonomous_intentions: [],
};

const reportStore: Record<string, ReflectionReportDetail> = {
  [dailyReport.id]: structuredClone(dailyReport),
  [busyLoopDayReport.id]: structuredClone(busyLoopDayReport),
  [quietDayReport.id]: structuredClone(quietDayReport),
  [weeklyReport.id]: structuredClone(weeklyReport),
  [monthlyReport.id]: structuredClone(monthlyReport),
};

let prefState: ReflectionPreference = {
  auto_enabled: false,
  generation_time: "22:00",
  timezone_name: "Asia/Shanghai",
  default_style: "humorous_friend",
  memory_feedback_enabled: true,
  excluded_session_ids: [],
  style_presets: [
    { id: "gentle", label: "温柔陪伴", description: "温和鼓励、细腻共情，重点肯定你的推进与思考。", preview: "今天你在几个重要方向上都认真往前迈了一步，慢一点也没关系。" },
    { id: "humorous_friend", label: "幽默损友", badge: "推荐默认", description: "像熟识已久的聪明朋友，轻度调侃做事习惯，有趣但不冒犯。", preview: "今天的想法很丰富，待办事项的繁殖速度甚至超过了代码提交速度。" },
    { id: "sharp", label: "犀利毒舌", description: "直戳决策盲区与拖延循环，对事不对人，一针见血。", preview: "今天又开了三条新支线，真正闭环的却屈指可数——先拿下一件能验收的事。" },
    { id: "professional", label: "专业复盘", description: "结构化复盘视角，聚焦目标推进、决策质量与下一步行动。", preview: "今日核心议题聚焦度良好，建议将架构设计与落地验证拆轨追踪。" },
  ],
};

const calendarResponse: ReflectionCalendarResponse = {
  year: 2026,
  month: 11,
  days: Array.from({ length: 30 }, (_, idx) => {
    const day = idx + 1;
    const key = `2026-11-${String(day).padStart(2, "0")}`;
    const has = [27, 28, 29].includes(day);
    const reportId =
      day === 29
        ? dailyReport.id
        : day === 28
          ? busyLoopDayReport.id
          : day === 27
            ? quietDayReport.id
            : null;
    const headline =
      day === 29
        ? dailyReport.headline
        : day === 28
          ? busyLoopDayReport.headline
          : day === 27
            ? quietDayReport.headline
            : "";
    return {
      date: key,
      has_report: has,
      report_id: reportId,
      status: has ? "ready" : null,
      activity_level: day === 27 ? "light" : has ? "full" : null,
      headline,
      focus_tags: has ? ["界面优化", "Agent 架构"] : [],
    };
  }),
  recent_reports: [],
};

const timelineResponse: ReflectionTimelineResponse = {
  items: [
    {
      id: dailyReport.id,
      period_type: "daily",
      period_key: "2026-11-29",
      date_label: "2026-11-29",
      headline: dailyReport.headline,
      summary: dailyReport.summary,
      highlights: ["明确了学习图谱的核心展示方式", "形成了大文件处理的架构思路"],
      knowledge_nodes: ["树形图谱交互密度", "上下文预算管理"],
      confirmed_memories_count: 3,
      status: "ready",
    },
    {
      id: weeklyReport.id,
      period_type: "weekly",
      period_key: "2026-W48",
      date_label: "2026-W48",
      headline: weeklyReport.headline,
      summary: weeklyReport.summary,
      highlights: ["识别出「侧边栏入口收敛」本周循环"],
      knowledge_nodes: ["事件溯源记忆反思层"],
      confirmed_memories_count: 2,
      status: "ready",
    },
  ],
};

// Patch apiClient methods for self-contained live preview
(apiClient as unknown as Record<string, unknown>).get = async (path: string, opts?: { query?: Record<string, unknown> }) => {
  if (path === "/reflections/preferences") return prefState;
  if (path === "/reflections/calendar") return calendarResponse;
  if (path === "/reflections/timeline") return timelineResponse;
  if (path === "/reflections") {
    const type = opts?.query?.period_type as string | undefined;
    const list = Object.values(reportStore)
      .filter((r) => !type || r.period_type === type)
      .map((r) => ({
        id: r.id,
        period_type: r.period_type,
        period_key: r.period_key,
        period_start: r.period_start,
        period_end: r.period_end,
        style: r.style,
        status: r.status,
        activity_level: r.activity_level,
        headline: r.headline,
        summary: r.summary,
        focus_tags: r.focus_areas.slice(0, 3).map((a) => a.label),
        pending_candidate_count: r.candidates.filter((c) => c.status === "pending").length,
        revision: r.revision,
        generated_at: r.generated_at,
      }));
    return list;
  }
  if (path.startsWith("/reflections/")) {
    const id = decodeURIComponent(path.replace("/reflections/", ""));
    return reportStore[id] ?? dailyReport;
  }
  if (path === "/sessions") {
    return [
      { id: "s1", title: "LearnGraph 界面优化讨论" },
      { id: "s2", title: "Agent 上下文预算设计" },
      { id: "s3", title: "Reflection Engine 架构讨论" },
    ];
  }
  return [];
};

(apiClient as unknown as Record<string, unknown>).put = async (path: string, body: Partial<ReflectionPreference>) => {
  if (path === "/reflections/preferences") {
    prefState = { ...prefState, ...body };
    return prefState;
  }
  return body;
};

(apiClient as unknown as Record<string, unknown>).post = async (path: string, body: Record<string, unknown>) => {
  if (path === "/reflections/generate") {
    const type = (body.period_type as string) || "daily";
    const found = Object.values(reportStore).find((r) => r.period_type === type) ?? dailyReport;
    return found;
  }
  if (path.endsWith("/candidates/confirm")) {
    const id = path.split("/")[2];
    const rep = reportStore[id] ?? dailyReport;
    const ids = (body.candidate_ids as string[]) || [];
    rep.candidates = rep.candidates.map((c) =>
      ids.includes(c.id) ? { ...c, status: "confirmed", confirmed_memory_id: `mem-${c.id}` } : c,
    );
    return { confirmed_ids: ids, created_memory_ids: ids.map((x) => `mem-${x}`), report: structuredClone(rep) };
  }
  if (path.includes("/dismiss")) {
    const parts = path.split("/");
    const rep = reportStore[parts[2]] ?? dailyReport;
    const candId = parts[4];
    rep.candidates = rep.candidates.map((c) => (c.id === candId ? { ...c, status: "dismissed" } : c));
    return structuredClone(rep);
  }
  if (path.endsWith("/share")) {
    const channel = (body.channel as "wechat" | "feishu") || "wechat";
    const text = String(body.custom_text || dailyReport.share_snippet || "");
    return {
      channel,
      status: "sent",
      delivered_text: text,
      detail: `已将日记片段发送到${channel === "wechat" ? "微信" : "飞书"}（预览模拟）。`,
    };
  }
  if (path.includes("/strategies/")) {
    const parts = path.split("/");
    const repId = parts[2];
    const csId = parts[4];
    const action = parts[5];
    const rep = reportStore[repId] ?? dailyReport;
    const nextStatus = action === "apply" ? "applied" : "rolled_back";
    rep.strategy_proposals = (rep.strategy_proposals || []).map((s) =>
      s.changeset_id === csId ? { ...s, status: nextStatus } : s,
    );
    return { changeset_id: csId, status: nextStatus, report: structuredClone(rep) };
  }
  return { session_id: "preview-chat", title: "回顾追问", initial_prompt: String(body.prompt || "") };
};

(apiClient as unknown as Record<string, unknown>).patch = async (path: string, body: { manual_notes?: string }) => {
  const id = path.split("/")[2];
  const rep = reportStore[id] ?? dailyReport;
  rep.manual_notes_text = body.manual_notes || "";
  return structuredClone(rep);
};

const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

function PreviewHost() {
  const [dark, setDark] = useState(false);
  useEffect(() => {
    document.documentElement.classList.toggle("dark", dark);
    document.documentElement.dataset.theme = dark ? "dark" : "light";
  }, [dark]);
  return (
    <div className={dark ? "dark min-h-screen bg-background text-foreground" : "min-h-screen bg-background text-foreground"}>
      <div className="flex items-center justify-between border-b px-6 py-2.5 text-xs text-muted-foreground">
        <span>LearnGraph · AI 回顾（Reflection Engine）真实组件预览（模拟数据）</span>
        <button
          type="button"
          className="rounded border px-2.5 py-1 text-xs text-foreground hover:bg-muted"
          onClick={() => setDark((d) => !d)}
        >
          切换{dark ? "浅色" : "深色"}主题
        </button>
      </div>
      <QueryClientProvider client={queryClient}>
        <MemoryRouter initialEntries={["/w/demo-ws/reflections"]}>
          <Routes>
            <Route path="/w/:workspaceId/reflections" element={<ReflectionsPage />} />
            <Route path="*" element={<ReflectionsPage />} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <PreviewHost />
  </StrictMode>,
);
