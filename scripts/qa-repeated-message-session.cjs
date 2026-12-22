// Run: npx --package=playwright -c "node scripts/qa-repeated-message-session.cjs"
// All API responses and credentials belong to an isolated browser fixture.
const path = require('node:path');
const fs = require('node:fs');
const assert = require('node:assert/strict');
const bin = process.env.PATH.split(path.delimiter).find(dir => fs.existsSync(path.resolve(dir, '../playwright/package.json')));
if (!bin) throw new Error('Run with npx --package=playwright');
const { chromium } = require(path.resolve(bin, '../playwright'));
const base = process.env.CHAT_QA_URL || 'http://127.0.0.1:18000';
const ws = 'qa-repeated-message';
const question = '请解释进程和线程的区别';
const timestamp = '2026-12-22T01:00:00Z';

async function check(browser, title) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, reducedMotion: 'reduce', serviceWorkers: 'block' });
  const errors = [];
  const sessions = [];
  const histories = new Map();
  const creations = new Map();
  const submissions = [];
  let release;
  const accepted = title ? Promise.resolve() : new Promise(resolve => { release = resolve; });
  const session = (id, name) => ({ id, workspace_id: ws, title: name, status: 'active', session_kind: 'main', memory_enabled: true, model_snapshot: {}, context_capsule: {}, parent_session_id: null, project_id: null, graph_id: null, goal_id: null, has_children: false, created_at: timestamp, updated_at: timestamp });
  const message = (id, sid, role, content, parent = null) => ({ id, workspace_id: ws, session_id: sid, parent_message_id: parent, role, content, version: 1, status: 'completed', provider_trace: {}, created_at: timestamp, parts: [{ id: `${id}-text`, type: 'text', status: 'completed', content }] });
  if (!title) {
    sessions.push(session('previous', '已有会话'));
    histories.set('previous', [message('old-user', 'previous', 'user', question), message('old-answer', 'previous', 'assistant', '上一轮的回答', 'old-user')]);
  }
  await context.addInitScript(({ ws }) => {
    localStorage.setItem('learngraph.access_token', 'isolated-qa-token');
    localStorage.setItem('learngraph.workspace_id', ws);
    localStorage.setItem('learngraph.username', 'qa');
    localStorage.setItem('learngraph.must_change_password', 'false');
  }, { ws });
  await context.route('**/*', async route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== new URL(base).origin) return route.abort();
    if (!url.pathname.startsWith('/api/')) return route.continue();
    const endpoint = url.pathname.replace('/api/v1', '');
    const [, resource, sid, action, mid] = endpoint.split('/');
    let data = [];
    if (request.method() === 'POST' && endpoint === '/sessions') {
      const key = request.headers()['idempotency-key'];
      assert(key, 'Draft creation must have an idempotency key');
      if (!creations.has(key)) {
        const created = session(`created-${creations.size + 1}`, title);
        creations.set(key, created);
        sessions.push(created);
      }
      data = creations.get(key);
    } else if (request.method() === 'POST' && resource === 'sessions' && action === 'messages' && mid === 'stream') {
      const turn = submissions.push(sid);
      assert.equal(request.postDataJSON().content, question);
      await accepted;
      const user = message(`user-${turn}`, sid, 'user', question);
      const answer = message(`answer-${turn}`, sid, 'assistant', `本轮回答${turn}`, user.id);
      histories.set(sid, [...(histories.get(sid) || []), user, answer]);
      const events = [
        { type: 'message.accepted', message_id: answer.id, payload: { user_message_id: user.id } },
        { type: 'part.delta', part: { ...answer.parts[0], status: 'streaming', content_delta: answer.content } },
        { type: 'message.completed', message_id: answer.id },
      ];
      const nl = String.fromCharCode(10);
      return route.fulfill({ status: 200, contentType: 'text/event-stream', body: events.map((event, index) => `id: ${sid}-${turn}-${index}${nl}event: ${event.type}${nl}data: ${JSON.stringify(event)}${nl}${nl}`).join('') });
    } else if (request.method() === 'POST' && action === 'auto-title') data = sessions.find(item => item.id === sid);
    else if (!['GET', 'HEAD'].includes(request.method())) throw new Error(`Unexpected write: ${endpoint}`);
    else if (endpoint === '/auth/me') data = { id: 'qa-user', username: 'qa', display_name: 'QA', is_system_admin: false, must_change_password: false };
    else if (endpoint === '/workspaces') data = [{ id: ws, name: 'QA workspace', effective_permissions: [] }];
    else if (endpoint === '/providers') data = [{ id: 'provider', provider_type: 'openai_compatible_chat', display_name: '测试模型', enabled: true, remote_capability: true, capabilities: { default_model: 'model' } }];
    else if (endpoint === '/providers/provider/models') data = { models: [{ id: 'model', roles: ['llm'], enabled: true, remote: true, streaming: true }] };
    else if (endpoint === '/settings') data = [{ key: 'chat.default_response_mode', value: { response_mode: 'fast' } }, { key: 'chat.suggested_prompts', value: { enabled: false } }];
    else if (endpoint === '/sessions') data = sessions;
    else if (endpoint === '/sessions/page') data = { items: sessions, has_more: false, next_cursor: null, has_previous: false, previous_cursor: null };
    else if (endpoint === '/sessions/summary') data = { total: sessions.length, active: sessions.length, archived: 0, memory_enabled: sessions.length };
    else if (resource === 'sessions' && action === 'messages' && mid) data = (histories.get(sid) || []).find(item => item.id === mid);
    else if (resource === 'sessions' && action === 'messages') {
      const items = histories.get(sid) || [];
      data = { items, total_count: items.length, has_more_before: false };
    } else if (resource === 'sessions' && !action) data = sessions.find(item => item.id === sid);
    else if (endpoint.startsWith('/acp/sessions/')) data = null;
    else if (endpoint.endsWith('/context-usage') || endpoint.endsWith('/goals/active')) data = null;
    else if (endpoint === '/deployment/profile') data = { mode: 'self_hosted' };
    return route.fulfill({ json: data });
  });
  const page = await context.newPage();
  page.on('pageerror', error => errors.push(error.message));
  page.setDefaultTimeout(20000);
  async function send() {
    await page.getByText('极速', { exact: true }).first().waitFor();
    const composer = page.locator('textarea[name="message"]');
    await composer.fill(question);
    await composer.press('Enter');
  }
  try {
    await page.goto(`${base}/w/${ws}/chat/${title ? 'new' : 'previous'}`);
    if (!title) {
      await page.getByText('上一轮的回答', { exact: true }).waitFor();
      await send();
      await page.waitForFunction(() => document.querySelectorAll('[data-message-id].is-user').length === 2);
      await page.getByText('上一轮的回答', { exact: true }).waitFor();
      assert(page.url().endsWith('/chat/previous'));
      release();
      await page.getByText('本轮回答1', { exact: true }).waitFor();
      assert.equal(await page.locator('[data-message-id].is-user').count(), 2);
      await page.getByText('上一轮的回答', { exact: true }).waitFor();
    } else {
      await send();
      await page.waitForURL('**/chat/created-1');
      await page.getByText('本轮回答1', { exact: true }).waitFor();
      await page.goto(`${base}/w/${ws}/chat/new`);
      await send();
      await page.waitForURL('**/chat/created-2');
      await page.getByText('本轮回答2', { exact: true }).waitFor();
      assert.deepEqual(submissions, ['created-1', 'created-2']);
      assert.equal(creations.size, 2);
      assert.equal(await page.getByText('本轮回答1', { exact: true }).count(), 0);
    }
    assert.deepEqual(errors, []);
    console.log(`PASS: ${title || 'repeated turn with delayed acceptance'}; URL, request session, message ownership and zero JS errors`);
  } finally { release?.(); await context.close(); }
}

(async () => {
  const browser = await chromium.launch({ channel: 'msedge', headless: true });
  try { for (const title of [null, '新会话', 'New chat', '目标调研']) await check(browser, title); }
  finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
