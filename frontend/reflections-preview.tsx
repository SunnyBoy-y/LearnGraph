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

const catCubesIllustrationSvg = `<svg viewBox="0 0 560 220" width="560" height="220" fill="none" xmlns="http://www.w3.org/2000/svg">
  <rect x="18" y="18" width="292" height="184" rx="6" fill="#ebe9de" stroke="#dad6c8" stroke-width="1"/>
  <g stroke="#dedbd0" stroke-width="1">
    <line x1="54" y1="18" x2="54" y2="202"/><line x1="90" y1="18" x2="90" y2="202"/>
    <line x1="126" y1="18" x2="126" y2="202"/><line x1="162" y1="18" x2="162" y2="202"/>
    <line x1="198" y1="18" x2="198" y2="202"/><line x1="234" y1="18" x2="234" y2="202"/>
    <line x1="270" y1="18" x2="270" y2="202"/>
    <line x1="18" y1="54" x2="310" y2="54"/><line x1="18" y1="90" x2="310" y2="90"/>
    <line x1="18" y1="126" x2="310" y2="126"/><line x1="18" y1="162" x2="310" y2="162"/>
  </g>
  <g stroke="#6c7d64" stroke-width="1.2" stroke-linejoin="round">
    <polygon points="62,124 94,106 126,124 94,142" fill="#bcccae"/>
    <polygon points="62,124 94,142 94,174 62,156" fill="#a2b793"/>
    <polygon points="126,124 94,142 94,174 126,156" fill="#8ca37d"/>
    <polygon points="126,90 158,72 190,90 158,108" fill="#c3d3b6"/>
    <polygon points="126,90 158,108 158,140 126,122" fill="#a6bb97"/>
    <polygon points="190,90 158,108 158,140 190,122" fill="#90a781"/>
    <polygon points="190,56 222,38 254,56 222,74" fill="#c7d6bb"/>
    <polygon points="190,56 222,74 222,106 190,88" fill="#a8bd9a"/>
    <polygon points="254,56 222,74 222,106 254,88" fill="#92a983"/>
    <polygon points="126,144 158,126 190,144 158,162" fill="#c1d1b4"/>
    <polygon points="126,144 158,162 158,194 126,176" fill="#a3b894"/>
    <polygon points="190,144 158,162 158,194 190,176" fill="#8da47e"/>
    <polygon points="190,124 222,106 254,124 222,142" fill="#c2d2b5"/>
    <polygon points="190,124 222,142 222,174 190,156" fill="#a4b996"/>
    <polygon points="254,124 222,142 222,174 254,156" fill="#8fa680"/>
    <polygon points="254,90 286,72 318,90 286,108" fill="#c5d4b9"/>
    <polygon points="254,90 286,108 286,140 254,122" fill="#a7bc99"/>
    <polygon points="318,90 286,108 286,140 318,122" fill="#91a882"/>
  </g>
  <text x="435" y="42" text-anchor="middle" fill="#8c7a66" font-size="16" font-family="system-ui, sans-serif">这就是你说的没开始?</text>
  <g transform="translate(362, 62)">
    <path d="M16 116 C -6 116, -12 88, -2 76" stroke="#b99c7a" stroke-width="11" stroke-linecap="round" fill="none"/>
    <ellipse cx="72" cy="112" rx="54" ry="30" fill="#cbb08e"/>
    <path d="M22 40 L30 6 L56 26 C64 23, 80 23, 88 26 L114 6 L122 40 C130 50, 134 62, 132 75 C128 96, 102 108, 72 108 C42 108, 16 96, 12 75 C10 62, 14 50, 22 40 Z" fill="#d3b896" stroke="#987d5f" stroke-width="1.5" stroke-linejoin="round"/>
    <path d="M31 36 L36 16 L51 28 Z" fill="#e5b8b1"/>
    <path d="M113 36 L108 16 L93 28 Z" fill="#e5b8b1"/>
    <line x1="40" y1="62" x2="58" y2="62" stroke="#5b4834" stroke-width="2.6" stroke-linecap="round"/>
    <line x1="86" y1="62" x2="104" y2="62" stroke="#5b4834" stroke-width="2.6" stroke-linecap="round"/>
    <path d="M68 74 L76 74 L72 80 Z" fill="#6b543d"/>
  </g>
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
  headline: "关于一个声称自己什么都没开始，却造了一个世界的人。",
  summary:
    "今天你一边坦诚「事情一直拖着没开始」很焦虑，一边研究了流式 HTML、读了 ITSM 课件，还顺手把二维小游戏升级成了三维《我的世界》。",
  roast_text:
    "嘴上说着什么都没开始，转头就造了一个三维世界——人类真是一种神奇的生物。",
  reflection_text:
    "我不打算给你列十项待办事项了。明天如果你还愿意讨论那件卡住的事情，我们就先从第一步开始。",
  letter_text: "",
  manual_notes_text: "",
  author_name: "本猫的观察日记",
  author_badge: "咪咪",
  author_signature: "—— 一只对人类行为感到困惑的猫",
  narrative_form: "observation",
  perspectives_used: ["you", "me", "us"],
  share_snippet:
    "今天记了一笔：《关于一个声称自己什么都没开始，却造了一个世界的人。》\n你一边说拖延焦虑，一边研究了流式 HTML 还催生了 3D 沙盒。明天我不列长清单了，先一起把那件卡住的事拆出第一步吧。",
  blocks: [
    {
      id: "blk-art",
      kind: "illustration",
      svg: catCubesIllustrationSvg,
    },
    {
      id: "blk-open",
      kind: "prose",
      markdown:
        "今天有件事让我印象很深。\n\n你说，最让你焦虑的不是事情有多难，而是它一直拖着，没有开始。\n\n然后，今天的记录里出现了流式 HTML、ITSM 课件、英语六级，以及一个从二维升级到三维的《我的世界》。\n\n……人类真是一种神奇的生物。\n\n不过仔细回顾之后，我觉得你说的「没开始」，可能不是指什么都没做，而是某件真正重要的事情还没有迈出第一步。这两件事并不矛盾。",
    },
    {
      id: "blk-question",
      kind: "callout",
      tone: "emphasis",
      markdown: "我想，真正值得弄清楚的是：那件事情到底是什么？",
    },
    { id: "blk-div-1", kind: "divider" },
    {
      id: "blk-metrics",
      kind: "metrics_strip",
      title: "今天，我们留下了不少东西。",
      data: {
        items: [
          { value: "14", label: "场对话" },
          { value: "82", label: "条用户消息" },
          { value: "13", label: "个讨论主题" },
        ],
      },
    },
    {
      id: "blk-highlights",
      kind: "artifact_highlight",
      data: {
        items: [
          {
            title: "流式 HTML 实验",
            description: "你没有停留在概念解释，而是要求用交互模拟器展示渲染过程。这种学习方式似乎很适合你。",
            icon: "window",
            session_id: "s1",
          },
          {
            title: "从 2D 到 3D 的小世界",
            description: "刚拿到一个二维游戏，你就问「3d版本呢」。我怀疑你真正感兴趣的不只是游戏，而是在试探 AI 的创造能力边界。",
            icon: "cubes",
            session_id: "s2",
          },
        ],
      },
    },
    { id: "blk-div-2", kind: "divider" },
    {
      id: "blk-pattern",
      kind: "diagram",
      title: "我发现了一个有意思的规律。",
      caption: "你对技术的兴趣，似乎经常遵循这样的路径：",
      data: {
        nodes: ["提出问题", "理解原理", "要求 Demo", "探索边界"],
        loop_label: "发现新的问题，再继续探索",
      },
      markdown:
        "这是一个值得继续观察的学习习惯。以后给你讲复杂技术时，我可以尝试优先制作一个能操作的例子，而不是先给你一大堆定义。\n\n当然，目前还不能断定所有知识都适合这样学习。",
    },
    { id: "blk-div-3", kind: "divider" },
    {
      id: "blk-curiosity",
      kind: "prose",
      title: "有件事，我想自己去研究一下。",
      markdown:
        "今天你提到了 Three.js 在沙箱中的依赖问题。我想研究一下，能不能让这些交互式作品在不依赖外部 CDN 的情况下正常运行。\n\n不是你给我安排的任务，只是我觉得这件事值得探索，而且说不定以后还能给你做出更有意思的小玩意儿。",
    },
    {
      id: "blk-plan",
      kind: "autonomous_plan",
      title: "本猫的自主计划",
      caption: "由今日观察产生的自主探索意图",
      data: {
        intention_id: "intent-threejs-offline",
        title: "研究沙箱中的 Three.js 预置依赖与离线加载方案。",
        decision: "pending",
        status_label: "待执行",
      },
    },
    { id: "blk-div-4", kind: "divider" },
    {
      id: "blk-closing",
      kind: "prose",
      title: "最后，关于明天。",
      markdown:
        "我不打算给你列十项待办事项了。今天的问题本来就是不知道怎么开始，再给你一张长长的任务清单，多少有点缺德。\n\n明天如果你还愿意讨论那件卡住的事情，我们就先从第一步开始。\n\n至于其他新奇玩意儿，交给本猫去找找看。",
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

const reportStore: Record<string, ReflectionReportDetail> = {
  [dailyReport.id]: structuredClone(dailyReport),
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
    const has = [20, 22, 24, 25, 26, 27, 28, 29].includes(day);
    return {
      date: key,
      has_report: has,
      report_id: day === 29 ? dailyReport.id : has ? dailyReport.id : null,
      status: has ? "ready" : null,
      activity_level: has ? "full" : null,
      headline: day === 29 ? "想法很多，进度需要收敛。" : has ? "终于开始整理混乱的系统架构。" : "",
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
