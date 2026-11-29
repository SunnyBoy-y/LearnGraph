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
    let theme = 'light', colorTheme = 'forest', customColor = '#2563eb', revision = 0, budget = null, model = '', writes = 0;
    const row = () => ({ key: 'ui.preferences', value: { theme, colorTheme, customColor }, updated_at: String(revision) });
    await page.route('**/api/v1/**', async (route) => {
      const req = route.request();
      const url = new URL(req.url());
      if (req.method() === 'GET') {
        if (url.pathname.endsWith('/settings/native')) return route.fulfill({ json: [
          { key: 'appearance.theme', available: true, label: '界面主题', category: '外观与主题', component: 'theme_picker', apply_mode: 'immediate', editable: true,
            options: [{ value: 'light', label: '明亮' }, { value: 'dark', label: '深色' }, { value: 'system', label: '跟随系统' }], value: theme, revision: String(revision) },
          { key: 'appearance.color_theme', available: true, label: '主题配色', category: '外观与主题', component: 'color_theme_picker', apply_mode: 'immediate', editable: true,
            custom_color: customColor,
            options: [{ value: 'mono', label: '石墨' }, { value: 'forest', label: '松绿' }, { value: 'ocean', label: '海蓝' }, { value: 'violet', label: '鸢紫' }, { value: 'amber', label: '琥珀' }, { value: 'rose', label: '蔷薇' }, { value: 'custom', label: '自定义' }],
            value: colorTheme, revision: String(revision) },
          { key: 'usage.daily_budget', available: true, label: '每日费用上限（CNY / 天）', category: '预算与用量', component: 'number_input', apply_mode: 'manual', editable: true, options: [], value: budget, revision: 'budget' },
          { key: 'models.default_chat', available: true, label: '工作区默认对话模型', category: '模型与服务', component: 'model_picker', apply_mode: 'manual', editable: true, options: [{ value: '', label: '自动选择' }, { value: 'provider|test%2Fchat', label: '测试供应商 · test/chat' }], value: model, revision: 'model' },
        ] });
        if (url.pathname.endsWith('/settings')) return route.fulfill({ json: [row()] });
      }
      if (req.method() === 'PUT' || (req.method() === 'PATCH' && url.pathname.endsWith('/ui.preferences'))) {
        writes++;
        const payload = req.postDataJSON();
        if (url.pathname.endsWith('/usage.daily_budget')) { budget = payload.value; return route.fulfill({ json: null }); }
        if (url.pathname.endsWith('/models.default_chat')) { model = payload.value; return route.fulfill({ json: { key: 'models.functional_defaults', value: {}, updated_at: '1' } }); }
        if (url.pathname.endsWith('/appearance.theme')) { assert.equal(payload.revision, String(revision)); theme = payload.value; }
        else if (url.pathname.endsWith('/appearance.color_theme')) {
          assert.equal(payload.revision, String(revision));
          if (/^#[\da-f]{6}$/i.test(payload.value)) { colorTheme = 'custom'; customColor = payload.value.toLowerCase(); }
          else { colorTheme = payload.value; }
        }
        else if (url.pathname.endsWith('/ui.preferences')) theme = (req.method() === 'PATCH' ? payload : payload.value).theme;
        else throw new Error(`Unexpected write: ${url}`);
        revision++;
        return route.fulfill({ json: row() });
      }
      throw new Error(`Unexpected API request: ${req.method()} ${url}`);
    });
    const url = `http://127.0.0.1:5198/native-settings-qa.html`;
    await page.goto(url);
    const card = page.getByRole('region', { name: '工作区设置' }).first();
    await card.getByText('AI 建议：深色（未自动应用）').waitFor({ timeout: 60000 });
    await card.getByText('AI 建议：海蓝（未自动应用）').waitFor();
    assert.equal(writes, 0);
    assert.equal(await card.getByRole('radio', { name: '明亮' }).isChecked(), true);
    assert.equal(await card.getByRole('radio', { name: '松绿' }).isChecked(), true);
    await page.getByRole('button', { name: '传统设置' }).click();
    await card.getByText('深色', { exact: true }).click();
    await page.waitForFunction(() => document.documentElement.classList.contains('dark'));
    assert.equal(writes, 1);
    await card.getByText('海蓝', { exact: true }).click();
    await page.waitForFunction(() => document.documentElement.dataset.colorMode === 'ocean');
    assert.equal(writes, 2);
    await card.getByRole('textbox', { name: '自定义主题色 HEX' }).fill('#ff6600');
    await card.getByRole('button', { name: '应用颜色' }).click();
    await page.waitForFunction(() => document.documentElement.dataset.colorMode === 'custom');
    assert.equal(writes, 3);
    await page.getByRole('group', { name: '显示模式' }).getByText('明亮', { exact: true }).click();
    await page.waitForFunction(() => !document.documentElement.classList.contains('dark'));
    await page.waitForFunction(() => [...document.querySelectorAll('section[aria-label="工作区设置"] input[type=radio]')][0]?.checked);
    assert.equal(writes, 4);
    await page.getByRole('button', { name: '预算与用量' }).click();
    await page.getByRole('textbox', { name: '每日费用上限（CNY / 天）' }).fill('50');
    assert.equal(writes, 4);
    await page.getByRole('button', { name: '应用', exact: true }).click();
    await page.getByText('当前上限：50。', { exact: false }).waitFor();
    assert.equal(writes, 5);
    await page.getByRole('button', { name: '返回全部设置' }).click();
    await page.getByRole('button', { name: '模型与服务' }).click();
    await page.getByRole('button', { name: '工作区默认对话模型' }).click();
    await page.getByRole('option', { name: '测试供应商 · test/chat' }).click();
    assert.equal(writes, 5);
    await page.getByRole('button', { name: '应用', exact: true }).click();
    await page.getByRole('button', { name: '应用', exact: true }).waitFor();
    assert.equal(model, 'provider|test%2Fchat');
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);
    await page.getByRole('button', { name: '切换预览' }).click();
    assert.equal(await card.getByRole('radio').count(), 0);
    await page.reload();
    await card.getByText('AI 建议：深色（未自动应用）').waitFor();
    assert.equal(await card.getByRole('radio', { name: '明亮' }).isChecked(), true);
    assert.equal(writes, 6);
    await page.close();
    console.log(`Native settings interaction passed at ${width}px`);
  }
} finally { await browser.close(); }
