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
const base = process.env.LOCATION_QA_URL ?? 'http://127.0.0.1:5198';
try {
  for (const width of [1440, 390]) {
    const context = await browser.newContext({ viewport: {width, height: 860}, hasTouch: width < 500 });
    const page = await context.newPage();
    const errors = [];
    const payloads = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.addInitScript(() => {
      window.geoCalls = 0;
      window.geoAllowed = false;
      Object.defineProperty(navigator, 'permissions', {value: {query: async () => Object.assign(new EventTarget(), {state: 'prompt'})}});
      Object.defineProperty(navigator, 'geolocation', {value: {getCurrentPosition: (success, failure, options) => {
        window.geoCalls++;
        window.geoOptions = options;
        if (window.geoAllowed) success({coords: {latitude: 30.2741234, longitude: 120.1551234, accuracy: 12}, timestamp: Date.now()});
        else failure({code: 1});
      }}});
    });
    let revision = 0;
    let preferences = {allow_ip: true, allow_device: true, manual: null};
    await page.route('**/api/v1/user-preferences/location/*', async route => {
      if (route.request().method() === 'PATCH') {
        preferences = {...preferences, ...route.request().postDataJSON()};
        revision++;
      }
      return route.fulfill({json: {value: preferences, revision}});
    });
    await page.route('**/api/v1/location/cities*', async route => {
      const url = new URL(route.request().url());
      const q = (url.searchParams.get('q') ?? '').trim();
      const items = q.includes('杭州')
        ? [{city: '杭州', country_code: 'CN', country: '中国', admin1: '浙江省'}]
        : q.includes('北京')
          ? [{city: '北京', country_code: 'CN', country: '中国', admin1: '北京市'}]
          : [];
      return route.fulfill({json: {items}});
    });
    await page.route('**/api/v1/sessions/demo/location/weather', async route => {
      const body = route.request().postDataJSON();
      payloads.push(body);
      const device = preferences.allow_device ? body.device : undefined;
      const manual = body.manual ?? (body.prefer_device && device ? null : preferences.manual);
      if (!manual && !device && !preferences.allow_ip) return route.fulfill({status: 422, json: {error: {code: 'location_required', message: '请选择城市'}}});
      const location = manual?.city ?? (device ? '设备附近' : '杭州');
      return route.fulfill({json: { kind: 'weather', location, location_source: manual ? 'manual' : device?.source ?? 'ip', provider: 'Open-Meteo', current: {temperature_2m: 18, weather_code: 2}, daily: {time: ['2026-11-28'], temperature_2m_min: [12], temperature_2m_max: [21], precipitation_probability_max: [20]}, daily_units: {precipitation_probability_max: '%'} }});
    });
    await page.goto(`${base}/scripts/fixtures/location-qa.html`);
    const request = page.getByRole('region', {name: '当前位置'});
    const weather = page.getByRole('region', {name: '天气预报'});
    await weather.getByText('位置来源：IP 估算').waitFor();
    assert.equal(await page.evaluate(() => window.geoCalls), 0);
    assert.equal(payloads.length, 0);
    await request.getByRole('button', {name: '使用设备定位'}).click();
    await request.getByText(/已使用备用位置查询/).waitFor();
    assert.equal(payloads[0].device, undefined);
    await page.evaluate(() => { window.geoAllowed = true; });
    await request.getByRole('button', {name: '使用设备定位'}).click();
    await request.getByText('位置来源：浏览器大致定位').waitFor();
    assert.equal(payloads[1].device.latitude, 30.27);
    assert.equal(payloads[1].device.longitude, 120.16);
    assert.equal(payloads[1].device.accuracy_meters, 1000);
    assert.equal(await page.evaluate(() => window.geoOptions.enableHighAccuracy), false);
    await weather.getByRole('button', {name: '修改位置'}).click();
    await weather.getByRole('button', {name: '手动选择城市'}).click();
    await weather.getByLabel('城市', {exact: true}).fill('北京');
    await weather.getByLabel('国家代码（可选）').fill('cn');
    await weather.getByRole('button', {name: '查询天气并设为默认'}).click();
    await weather.getByText('位置来源：手动选择城市').waitFor();
    await weather.getByText('北京', {exact: true}).waitFor();
    assert.deepEqual(payloads[2].manual, {city: '北京', country_code: 'CN'});
    assert.equal(payloads[2].device, undefined);
    await page.getByRole('button', {name: '打开设置'}).click();
    await page.getByText('当前默认城市：北京 · CN').waitFor();
    await page.getByRole('switch', {name: '设备定位'}).click();
    await page.getByText('已更新设备定位设置。').waitFor();
    assert.equal(await page.getByRole('switch', {name: '设备定位'}).getAttribute('aria-checked'), 'false');
    await page.getByRole('switch', {name: '大致位置'}).click();
    await page.getByText('已更新大致位置设置。').waitFor();
    await page.getByRole('combobox', {name: '默认位置'}).click();
    await page.getByRole('option', {name: '自动识别'}).click();
    await page.getByText('已切换为自动识别。').waitFor();
    await page.reload();
    await request.getByRole('button', {name: '手动选择城市'}).waitFor();
    await page.getByRole('button', {name: '打开设置'}).click();
    assert.equal(await page.getByRole('combobox', {name: '默认位置'}).textContent(), '自动识别');
    assert.equal(await page.getByRole('switch', {name: '设备定位'}).getAttribute('aria-checked'), 'false');
    assert.equal(await page.getByRole('switch', {name: '大致位置'}).getAttribute('aria-checked'), 'false');
    assert.equal(await page.evaluate(() => window.geoCalls), 0);
    await page.getByRole('button', {name: '返回对话'}).click();
    assert.equal(await request.getByRole('button', {name: '使用设备定位'}).count(), 0);
    assert.equal(await request.getByRole('button', {name: '按大致位置查询'}).count(), 0);
    await page.getByRole('button', {name: '切换只读'}).click();
    await weather.getByText('位置来源：IP 估算').waitFor();
    assert.equal(await weather.getByRole('button').count(), 0);
    assert.equal(await request.getByRole('button').count(), 0);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);
    assert.deepEqual(errors, []);
    await context.close();
    console.log(`Location browser checks passed at ${width}px`);
  }
  if (process.env.LOCATION_APP_QA_URL) {
    const origin = process.env.LOCATION_APP_QA_URL;
    if (new URL(origin).hostname !== '127.0.0.1') throw new Error('Use an isolated local LearnGraph instance.');
    const registered = await fetch(`${origin}/api/v1/auth/register`, {
      method: 'POST', headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({ username: `locationqa_${crypto.randomUUID().slice(0, 8)}`, display_name: 'Location QA', password: 'LocationQa@2026!' }),
    });
    assert.equal(registered.status, 201, await registered.clone().text());
    const auth = await registered.json();
    const userId = auth.user?.id ?? auth.user_id;
    const workspaces = await fetch(`${origin}/api/v1/workspaces`, {headers: {Authorization: `Bearer ${auth.access_token}`}});
    const [{id: workspace}] = await workspaces.json();
    const sessionResponse = await fetch(`${origin}/api/v1/sessions`, {
      method: 'POST', headers: { Authorization: `Bearer ${auth.access_token}`, 'X-Workspace-ID': workspace, 'Content-Type': 'application/json' },
      body: JSON.stringify({title: 'Location QA'}),
    });
    assert.equal(sessionResponse.status, 201, await sessionResponse.clone().text());
    const {id: session} = await sessionResponse.json();
    for (const width of [1440, 390]) {
      const context = await browser.newContext({viewport: {width, height: 860}, hasTouch: width < 500});
      const page = await context.newPage();
      await page.addInitScript(({token, userId, workspace}) => {
        sessionStorage.setItem('learngraph.access_token', token);
        sessionStorage.setItem('learngraph.user_id', userId);
        sessionStorage.setItem('learngraph.workspace_id', workspace);
      }, {token: auth.access_token, userId, workspace});
      await page.goto(`${origin}/w/${workspace}/settings/general`);
      const settings = page.getByRole('region', {name: '位置服务'});
      await settings.getByRole('combobox', {name: '默认位置'}).waitFor();
      await settings.getByRole('combobox', {name: '默认位置'}).click();
      await page.getByRole('option', {name: '指定城市'}).click();
      const city = width === 1440 ? '北京' : '杭州';
      await settings.getByRole('combobox', {name: '搜索城市'}).fill(city);
      const patch = page.waitForResponse(response => response.url().includes('/user-preferences/location/') && response.request().method() === 'PATCH');
      await settings.getByRole('option', {name: new RegExp(city)}).first().click();
      assert.equal((await patch).status(), 200);
      await settings.getByText(`当前默认城市：${city} · CN`).waitFor();
      await page.reload();
      await settings.getByText(`当前默认城市：${city} · CN`).waitFor();
      if (process.env.LOCATION_LIVE_WEATHER === '1') {
        await page.goto(`${origin}/scripts/fixtures/location-qa.html?session=${encodeURIComponent(session)}`);
        const request = page.getByRole('region', {name: '当前位置'});
        const weatherResponse = page.waitForResponse(response => response.url().endsWith(`/sessions/${session}/location/weather`));
        await request.getByRole('button', {name: `查询${city}天气`}).click();
        const response = await weatherResponse;
        assert.equal(response.status(), 200, await response.text());
        const weather = await response.json();
        await request.getByText('位置来源：手动选择城市').waitFor();
        const widgets = [
          {widget: 'location.request', state_mode: 'live', version: 1, resource: {session_id: session, purpose: 'weather'}},
          {widget: 'card.service', state_mode: 'snapshot', version: 1, resource: {session_id: session}, snapshot: weather},
        ];
        const created_at = new Date().toISOString();
        const parent = {id: crypto.randomUUID(), role: 'user', content: '今天的天气如何？', parts: [], parent_message_id: null};
        const answer = {id: crypto.randomUUID(), role: 'assistant', content: '以下是天气预报。', parent_message_id: parent.id, parts: [
          {id: crypto.randomUUID(), type: 'text', status: 'completed', sequence: 0, content: '以下是天气预报。', data: {kind: 'final_answer'}},
          ...widgets.map((data, index) => ({id: crypto.randomUUID(), type: 'widget', status: 'completed', sequence: index + 1, data})),
        ]};
        const items = [parent, answer].map((row, i) => ({...row, ordinal: i, workspace_id: workspace, session_id: session, version: 1, provider_trace: {}, status: 'completed', created_at}));
        await page.route(url => url.pathname === `/api/v1/sessions/${session}/messages`, route => route.fulfill({json: {items, has_more_before: false, oldest_id: parent.id, newest_id: answer.id, total_count: items.length}}));
        await page.goto(`${origin}/w/${workspace}/chat/${session}`);
        const chatWeather = page.getByRole('region', {name: '天气预报'});
        await chatWeather.getByText('位置来源：手动选择城市').waitFor();
        await chatWeather.getByRole('button', {name: '修改位置'}).click();
        await chatWeather.getByRole('button', {name: `查询${city}天气`}).waitFor();
        await page.route('**/api/v1/share/location-qa', route => route.fulfill({json: {id: session, title: 'Location QA', scope: 'full', message_count: items.length, created_at, messages: items}}));
        await page.goto(`${origin}/share/location-qa`);
        await page.getByText('以下是天气预报。', {exact: true}).first().waitFor();
        assert.equal(await page.getByRole('button', {name: /修改位置|使用设备定位|手动选择城市/}).count(), 0);
        console.log(`Real settings and forecast verified on chat and share routes at ${width}px`);
      }
      await context.close();
      console.log(`Location settings persisted through the real API at ${width}px`);
    }
  }
} finally { await browser.close(); }
