const path = require('node:path');
const fs = require('node:fs');
const { spawn } = require('node:child_process');

function loadPlaywright() {
  const candidates = [
    process.env.PLAYWRIGHT_MODULE_PATH,
    path.join(process.env.LOCALAPPDATA || '', 'npm-cache', '_npx', '41b79885fbdb2a18', 'node_modules', 'playwright'),
    path.join(process.env.LOCALAPPDATA || '', 'npm-cache', '_npx', '423231821c231c73', 'node_modules', 'playwright'),
  ].filter(Boolean);
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, 'package.json'))) {
      return require(dir);
    }
  }
  return require('playwright');
}
const { chromium } = loadPlaywright();

const outputDir = __dirname;
const workspaceId = 'qa-living';
const port = 5218;
const origin = process.env.LIVING_AGENT_QA_ORIGIN || `http://127.0.0.1:${port}`;
const baseUrl = `${origin}/w/${workspaceId}/companion`;
const screenshotDir = process.env.LIVING_AGENT_QA_OUTPUT || outputDir;
const birthdayHtml = fs.readFileSync(path.join(outputDir, 'birthday-surprise-preview.html'), 'utf-8');
const svgs = JSON.parse(fs.readFileSync(path.join(outputDir, 'svgs.json'), 'utf-8'));

const mockState = {
  id: 'state-1',
  workspace_id: workspaceId,
  user_id: 'user-1',
  identity_name: '咪咪',
  user_callname: '主人',
  relationship_mode: 'family',
  persona_archetype: 'mischievous',
  companion_style: 'humorous',
  days_alive: 128,
  onboarding_completed: true,
  bio_text: '一只喜欢画画、做奇怪小游戏、研究复杂东西的小猫。有点好奇，有点倔，偶尔嘴巴不太饶人，不过正在学着吐槽之前先看看情况。',
  behavior_policies: [
    { policy: '先核对约束再改动：界面优化时优先保留原有结构，明确修改边界后再动手。', source_kind: 'criticism' },
  ],
  profile_counts: { diaries: 96, drawings: 38, gifts: 12, explorations: 57, shared_memories: 41 },
  enabled: true,
  autonomy_exploration_enabled: true,
  autonomy_gifts_enabled: true,
  autonomy_reflection_enabled: true,
  proactive_frequency: 'natural',
  allowed_channels: ['wechat', 'feishu'],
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
    humor: 0.72,
    social_initiative: 0.42,
    tendency_label: '自主探索新事物',
    tendency_monologue: '本猫发现了一个有意思的东西，先去研究一下，研究明白了再回来。',
    last_trigger: 'new_interest',
  },
  current_interests: [
    { topic: '有趣的交互式网页', origin: 'self', stage: 'exploring', note: '最近做了几个小实验，发现自己很喜欢这种表达方式。', weight: 0.85 },
    { topic: '知识可视化', origin: 'self', stage: 'exploring', note: '想试试把复杂知识变成更加好玩的东西。', weight: 0.74 },
    { topic: '奇怪的开源项目', origin: 'self', stage: 'occasional', note: '偶尔会发现一些没有什么用，但是很有意思的项目。', weight: 0.56 },
    { topic: '像素艺术与小游戏', origin: 'self', stage: 'occasional', note: '上次做的小游戏还有一些想法没有实现。', weight: 0.48 },
  ],
  special_dates: { birthday: '11-29', first_met_date: '2026-08-20', milestones: [] },
  today_stats: {
    activities_today: 4,
    explorations_today: 2,
    discoveries_today: 2,
    gifts_total: 2,
    tokens_used_today: 12200,
    daily_token_budget: 40000,
    runs_today: 3,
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
};

const mockActivities = [
  {
    id: 'comic-1', activity_type: 'create', title: '图谱画成了小漫画',
    summary: '你最近修改了图谱「概念之间」3 次。', artifact_id: 'art-comic',
    artifact_filename: 'mimi-learning-comic.svg', artifact_origin: 'contextual_comic',
    detail: { svg_preview: '<svg viewBox="0 0 320 140"><rect width="320" height="140" fill="#e6f3ed"/><path d="M34 76 Q50 8 82 76 T131 77 M184 70 L225 39 L274 85" stroke="#276755" stroke-width="4" fill="none"/><text x="28" y="121" fill="#243f36">先把线头找出来</text></svg>', source: { kind: 'graph_revision', id: 'graph-demo' } },
    channel_delivered: 'none', delivery_status: 'not_sent', tokens_used: 320, affect_snapshot: {},
    created_at: '2026-11-29T07:55:00Z',
  },
  {
    id: 'act-1',
    activity_type: 'gift',
    title: '生日快乐小网站',
    summary: '用我们聊过的有趣片段和一只陪你吹蜡烛的小猫，偷偷做了一个互动生日页面。',
    detail: { occasion: 'birthday' },
    channel_delivered: 'wechat',
    delivery_status: 'sent',
    artifact_id: 'art-1',
    artifact_filename: 'birthday-surprise.html',
    artifact_share_url: '/api/v1/artifact-share/tok-birthday',
    artifact_origin: 'autonomous_gift',
    gift_occasion: 'birthday',
    tokens_used: 5200,
    affect_snapshot: {},
    created_at: '2026-11-29T07:42:00Z',
  },
  {
    id: 'act-2',
    activity_type: 'explore',
    title: '图谱分层布局算法 · 自主探索笔记',
    summary: '围绕你反复关注的图谱布局问题，整理了分层布局与边路由对比笔记。没改你代码，放心。',
    detail: { topic: '图谱分层布局算法' },
    channel_delivered: 'feishu',
    delivery_status: 'sent',
    artifact_id: 'art-2',
    artifact_filename: 'exploration-note.html',
    artifact_share_url: '/api/v1/artifact-share/tok-birthday',
    artifact_origin: 'autonomous_exploration',
    tokens_used: 4800,
    affect_snapshot: {},
    created_at: '2026-11-29T06:15:00Z',
  },
  {
    id: 'act-3',
    activity_type: 'memory_organize',
    title: '整理记忆与共同回顾',
    summary: '回顾了昨天讨论过的产品需求，发现其中有三个相互关联的优化点。',
    detail: {},
    channel_delivered: 'none',
    delivery_status: 'not_sent',
    artifact_origin: 'none',
    tokens_used: 2200,
    affect_snapshot: {},
    created_at: '2026-11-29T00:30:00Z',
  },
];

const mockMemories = [
  {
    id: 'mem-1',
    memory_scope: 'autobiographical',
    privacy_level: 'personal',
    category: 'gift_given',
    title: '送出了礼物：生日快乐小网站',
    content: '用共同记忆和陪你吹蜡烛的小猫做了一个私有互动网页。',
    salience: 0.9,
    occurred_at: '2026-11-29T07:42:00Z',
  },
  {
    id: 'mem-2',
    memory_scope: 'shared_experience',
    privacy_level: 'work_safe',
    category: 'exploration',
    title: '一起梳理了图谱布局方案',
    content: '整理了分层布局与边路由策略，并沉淀成独立探索笔记。',
    salience: 0.82,
    occurred_at: '2026-11-29T06:15:00Z',
  },
];

const mockIntentions = [
  {
    id: 'int-1',
    kind: 'code_optimization',
    title: '直接重构图谱布局渲染器',
    motivation: '发现潜在性能热点，但涉及代码仓库修改。',
    topic_key: 'code:graph-layout',
    value_score: 0.85,
    novelty_score: 0.72,
    relevance_score: 0.9,
    estimated_tokens: 8000,
    permission_tier: 'requires_approval',
    decision: 'awaiting_approval',
    decision_reason: '涉及高风险外部/代码变更，等待用户明确授权',
    source_event_type: 'heartbeat',
    created_at: '2026-11-29T06:00:00Z',
  },
];

async function waitForServer(url, timeoutMs = 15000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error('Vite preview did not start in time');
}

(async () => {
  const previewProc = process.env.LIVING_AGENT_QA_ORIGIN ? null : spawn(
    process.execPath,
    [
      path.resolve(outputDir, '../../frontend/node_modules/vite/bin/vite.js'),
      'preview',
      '--host',
      '127.0.0.1',
      '--port',
      String(port),
      '--strictPort',
    ],
    { cwd: path.resolve(outputDir, '../../frontend'), stdio: 'ignore' },
  );
  try {
    fs.mkdirSync(screenshotDir, { recursive: true });
    await waitForServer(`${origin}/`);
    const browser = await chromium.launch({ channel: 'msedge', headless: true });
    const errors = [];

    async function setupPage(viewport) {
      const page = await browser.newPage({ viewport, reducedMotion: 'reduce' });
      page.on('pageerror', (err) => errors.push(err.message));
      await page.addInitScript(({ workspaceId }) => {
        localStorage.setItem('learngraph.access_token', 'qa-living-token');
        localStorage.setItem('learngraph.workspace_id', workspaceId);
        localStorage.setItem('learngraph.username', 'qa-living');
        localStorage.setItem('learngraph.must_change_password', 'false');
        localStorage.setItem(
          'lg-appearance',
          JSON.stringify({ theme: 'light', colorTheme: 'mono', customColor: '#2563eb' }),
        );
      }, { workspaceId });

      await page.route('**/api/v1/**', (route) => {
        const url = new URL(route.request().url());
        const ep = url.pathname.replace('/api/v1', '');
        if (ep.startsWith('/artifact-share/')) {
          return route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: birthdayHtml });
        }
        let data = [];
        if (ep === '/auth/me') {
          data = {
            id: 'user-1',
            username: 'qa-living',
            display_name: 'Cat Lover',
            workspace_id: workspaceId,
            must_change_password: false,
            workspaces: [{ id: workspaceId, name: '个人空间', workspace_kind: 'personal', role: 'owner' }],
          };
        } else if (ep === '/living-agent/state') {
          data = mockState;
        } else if (ep === '/living-agent/activities') {
          data = mockActivities;
        } else if (ep === '/living-agent/gifts') {
          data = mockActivities.filter((a) => a.artifact_id);
        } else if (ep === '/living-agent/intentions') {
          data = mockIntentions;
        } else if (ep === '/living-agent/memories') {
          data = mockMemories;
        } else if (ep === '/living-agent/diary-entries') {
          data = [
            {
              id: 'de-1',
              day_number: 128,
              date_key: '2026-12-03',
              weather: '晴',
              mood_tags: ['得意', '开心'],
              entry_kind: 'happy',
              title: '今天超级开心！！！奖励自己一朵大红花',
              content: '我做的那个小游戏被主人夸了，说还挺有意思的。本来以为他会嫌弃我的界面太丑呢。\n\n奖励自己一朵大红花！下次我要试试做一个会下雪的网站。',
              illustration_kind: 'red_flower',
              illustration_svg: svgs.red_flower,
              created_at: '2026-12-03T10:00:00Z',
            },
            {
              id: 'de-2',
              day_number: 126,
              date_key: '2026-12-05',
              weather: '阴雨',
              mood_tags: ['失落', '反思'],
              entry_kind: 'rainy_reflection',
              title: '今天被主人凶了，但我认真想了想原因',
              content: '我回去翻了翻之前的对话，发现主人已经说过好几次不要重构整个页面了，但我还是提了一个大改方案。\n\n唔……下次先弄清楚到底要保留什么。不过被凶的时候还是允许自己在日记里难过一小会儿吧。',
              illustration_kind: 'rainy_cat',
              illustration_svg: svgs.rainy_cat,
              created_at: '2026-12-05T10:00:00Z',
            },
          ];
        } else if (ep === '/living-agent/emotion-events') {
          data = [
            {
              id: 'ev-1',
              event_kind: 'criticism',
              user_message_excerpt: '你怎么又把我的页面改成这样？我不是说了不要重构吗？',
              immediate_emotion: 'disappointed',
              mood_after: 'reflective_serious',
              understanding: '主人对修改范围过大表达了明确不满。',
              agreement_check: '回查之前约定：保留原有布局，只做局部优化。',
              lesson_learned: '界面优化时优先保留原有结构，明确修改边界后再提出方案。',
              behavior_policy_patch: '先核对约束再改动：界面优化时优先保留原有结构，不擅自整页重构。',
              boundary_asserted: false,
              reply_draft: '唔，这次确实是我没有遵守你的要求。我先把改动范围收回来。',
              created_at: '2026-12-05T10:00:00Z',
            },
          ];
        } else if (ep === '/living-agent/diary') {
          data = {
            date_key: '2026-11-29',
            your_day: {
              date_key: '2026-11-29',
              headline: '今天你重点推进了 2 条对话线索。',
              paragraphs: ['你在工作台里把 Living Agent 的 L3 动机引擎和事件溯源架构想透了。'],
              artifacts: [],
              stats_line: '活跃会话 2 个',
              grounded_event_count: 2,
            },
            my_day: {
              date_key: '2026-11-29',
              headline: '今天偷偷做了点没什么用的东西。',
              paragraphs: [
                '上午整理记忆的时候，我发现之前关于知识图谱的讨论其实可以做成一个可探索的小宇宙。',
                '花了一点计算预算做成了交互页面，没有马上发微信打扰你，先放进收藏里了。',
              ],
              artifacts: [
                {
                  id: 'art-1',
                  title: '我们的思想宇宙',
                  filename: 'our-thought-universe.html',
                  share_url: '/api/v1/artifact-share/tok-birthday',
                  origin: 'autonomous_gift',
                  delivered: false,
                },
              ],
              stats_line: '自主探索 2 次 · 完成作品 1 件 · 溯源事件 5 条',
              grounded_event_count: 5,
            },
            our_story: {
              date_key: '2026-11-29',
              headline: '把零散的对话和意外的小惊喜，慢慢攒成了共同记忆。',
              paragraphs: ['你总能先把问题想透再做减法，而我在后台替你留心那些好玩的新线索。'],
              artifacts: [],
              stats_line: '共同记忆 2 条',
              grounded_event_count: 2,
            },
          };
        } else if (ep === '/chat/sessions') {
          data = { items: [], total: 0 };
        } else if (ep === '/graphs') {
          data = [];
        } else if (ep === '/dashboard/summary') {
          data = { active_sessions: 0, memory_enabled: 1 };
        }
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(data) });
      });
      return page;
    }

    for (const [label, width, height] of [['desktop', 1440, 900], ['mobile', 390, 844]]) {
      const page = await setupPage({ width, height });
      await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
      await page.getByRole('button', { name: /收藏与礼物/ }).click();
      const card = page.locator('.living-gift-card').filter({ hasText: '图谱画成了小漫画' });
      const image = card.getByRole('img');
      await image.scrollIntoViewIfNeeded();
      await image.evaluate((el) => el.decode());
      if (!(await image.evaluate((el) => el.naturalWidth > 0))) throw new Error('Comic did not decode');
      const link = await card.getByRole('link', { name: '查看学习记录' }).getAttribute('href');
      if (link !== `/w/${workspaceId}/graphs/graph-demo`) throw new Error(`Wrong source: ${link}`);
      await page.screenshot({ path: path.join(screenshotDir, `${label}-comic.png`), fullPage: true });
      await page.getByRole('button', { name: '关于我' }).click();
      const consent = page.getByRole('switch', { name: '学习小漫画' });
      if (await consent.getAttribute('aria-checked') !== 'false') throw new Error('Consent should default off');
      await page.close();
    }

    await browser.close();
    console.log(JSON.stringify({ ok: errors.length === 0, errors }));
    if (errors.length > 0) process.exitCode = 1;
  } finally {
    previewProc?.kill();
  }
})();
