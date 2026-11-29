import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { existsSync } from 'node:fs';
import path from 'node:path';

const require = createRequire(import.meta.url);
let chromium;
try { ({ chromium } = require('playwright')); }
catch { ({ chromium } = createRequire(path.join(process.env.APPDATA, 'npm/node_modules/'))('@playwright/cli/node_modules/playwright')); }
const fallback = process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'ms-playwright/chromium-1243/chrome-win64/chrome.exe');
const browser = await chromium.launch({ executablePath: process.env.LEARNGRAPH_CHROMIUM || (existsSync(chromium.executablePath()) ? undefined : fallback) });
try {
  for (const width of [1440, 390]) {
    const page = await browser.newPage({ viewport: { width, height: 850 }, hasTouch: width < 500 });
    await page.routeWebSocket('ws://127.0.0.1:5198/**', () => {});
    const errors = [], writes = [];
    page.on('pageerror', error => errors.push(error.message));
    let memory = { workspace_enabled: true, workspace_recall_enabled: true, workspace_learning_enabled: true, session_enabled: true,
      session_id: 'qa-session', session_recall_enabled: true, session_learning_enabled: true };
    let model = '', plugin = { id: 'p', name: '复习插件', enabled: true, plugin_type: 'native' };
    let probe = { enabled: false, allowed_roots: [], same_host_available: true, candidate_roots: [{ path: '/fixture/skills', label: '测试目录', exists: true, readable: true }] };
    let email = { enabled: false, smtp_host: 'mail.example.com', smtp_port: 465, smtp_username: '', smtp_security: 'ssl', from_address: '', to_addresses: [], has_password: false };
    await page.route('**/api/v1/**', async (route) => {
      const request = route.request(), pathname = new URL(request.url()).pathname.replace('/api/v1', '');
      const method = request.method(), get = method === 'GET';
      const data = get ? undefined : request.postDataJSON();
      if (!get) writes.push([pathname, data]);
      const json = (value) => route.fulfill({ json: value });
      if (pathname === '/memory/policy') { if (!get) memory = { ...memory, ...data }; return json(memory); }
      if (pathname === '/settings/native') return json([{ key: 'models.default_vision', label: '视觉默认模型', category: '功能默认模型', component: 'model_picker', available: true, editable: true, apply_mode: 'manual', revision: model ? 'saved' : 'new', value: model,
        options: [{ value: '', label: '自动选择' }, { value: 'provider|vision-model', label: '测试视觉模型' }] }]);
      if (pathname === '/settings/native/models.default_vision') { model = data.value; return json({ key: 'models.functional_defaults', value: {}, updated_at: 'saved' }); }
      if (['/settings', '/providers', '/providers/catalog', '/skills', '/usage/manual-prices'].includes(pathname)) return json([]);
      if (pathname === '/providers/secret-store/status') return json({ available: true });
      if (pathname === '/providers/host-bridge/status') return json({ required: false });
      if (pathname === '/plugins') return json([plugin]);
      if (pathname === '/plugins/p/toggle') { plugin = { ...plugin, enabled: data.enabled }; return json(plugin); }
      if (pathname === '/skills/local-probe/policy') { if (!get) probe = { ...probe, ...data }; return json(probe); }
      if (pathname === '/usage/alert-email') { if (!get) email = { ...email, ...data }; return json(email); }
      errors.push(`Unexpected API: ${method} ${pathname}`);
      return route.fulfill({ status: 404, json: {} });
    });
    await page.goto('http://127.0.0.1:5198/native-settings-qa.html?management');
    const card = (name) => page.getByRole('region', { name });
    const memoryCard = card('记忆策略');
    await memoryCard.getByRole('button', { name: '高级记忆策略' }).click({ timeout: 60000 });
    await memoryCard.getByRole('switch', { name: '当前会话 学习记忆' }).click();
    assert.equal(writes.length, 0);
    await memoryCard.getByRole('button', { name: '保存设置' }).click();
    await memoryCard.getByText('已保存 · 当前会话已启用记忆').waitFor();
    assert.deepEqual(writes[0], ['/memory/policy', { session_learning_enabled: false, session_id: 'qa-session' }]);
    const modelCard = card('功能默认模型');
    await modelCard.getByRole('button', { name: '视觉默认模型' }).click();
    await page.getByRole('option', { name: '测试视觉模型' }).click();
    assert.equal(writes.length, 1);
    await modelCard.getByRole('button', { name: '应用', exact: true }).click();
    await modelCard.getByRole('button', { name: '应用', exact: true }).waitFor();
    assert.equal(model, 'provider|vision-model');

    const providerCard = card('供应商与模型配置');
    await providerCard.getByText('管理连接和模型').click();
    await providerCard.getByText('已配置连接').waitFor();
    const billing = card('计费与告警');
    await billing.getByText('手工模型价卡').click();
    await billing.getByRole('button', { name: '添加手动价格' }).click();
    let dialog = page.getByRole('dialog');
    await dialog.getByRole('heading', { name: /原币手动价格/ }).waitFor();
    await page.keyboard.press('Escape');
    await billing.getByRole('button', { name: '配置邮件告警' }).click();
    await dialog.getByLabel('启用邮件通知').check();
    await dialog.getByRole('button', { name: '保存邮件配置' }).click();
    await dialog.getByLabel('启用邮件通知').waitFor();
    assert.equal(email.enabled, true);
    await page.keyboard.press('Escape');

    const extensions = card('扩展配置');
    await extensions.getByText('插件启停', { exact: true }).click();
    await extensions.getByRole('button', { name: '停用' }).click();
    await page.getByRole('alertdialog').getByRole('button', { name: '取消' }).click();
    assert.equal(writes.length, 3);
    await extensions.getByRole('button', { name: '停用' }).click();
    await page.getByRole('alertdialog').getByRole('button', { name: '确认停用' }).click();
    await extensions.getByText('复习插件 · 已停用').waitFor();
    await extensions.getByText('Skill 配置', { exact: true }).click();
    await extensions.getByText('尚未安装 Skill。', { exact: false }).waitFor();
    const probeButton = extensions.getByRole('button', { name: '配置本地 Skill 扫描' });
    await probeButton.scrollIntoViewIfNeeded();
    await probeButton.press('Enter');
    await page.waitForFunction(() => !![...document.querySelectorAll('[role="dialog"]')].find(node => node.textContent.includes('本地 Skill 扫描')), undefined, { timeout: 5000 });
    try {
      await dialog.getByLabel('启用本机 Skill 只读扫描').check({ timeout: 12000 });
    } catch (error) {
      throw new Error(`Local scan dialog: ${await page.getByRole('dialog').allTextContents()}; page errors: ${errors.join('; ')}`, { cause: error });
    }
    assert.equal(await dialog.getByRole('button', { name: '保存扫描范围' }).isEnabled(), false);
    await dialog.getByLabel(/测试目录/).check();
    await dialog.getByRole('button', { name: '保存扫描范围' }).click();
    assert.equal(writes.length, 4);
    await page.getByRole('alertdialog').getByRole('button', { name: '确认保存' }).click();
    await dialog.getByRole('button', { name: '保存扫描范围' }).waitFor();
    assert.deepEqual(probe.allowed_roots, ['/fixture/skills']);
    await page.keyboard.press('Escape');
    assert.match(await extensions.getByRole('link', { name: '登记或授权可信组件' }).getAttribute('href'), /tab=extensions&extensionTab=components/);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);

    await page.getByRole('button', { name: '切换预览' }).click();
    for (const title of ['记忆策略', '功能默认模型', '供应商与模型配置', '计费与告警', '扩展配置']) {
      await card(title).getByText('请在原会话中操作。').waitFor();
      assert.equal(await card(title).locator('button, input, a, summary').count(), 0);
    }
    assert.deepEqual(errors, []);
    assert.equal(writes.length, 5);
    console.log(`Management settings cards passed at ${width}px`);
    await page.close();
  }
} finally { await browser.close(); }
