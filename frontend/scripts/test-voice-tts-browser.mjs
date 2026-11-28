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
    await page.addInitScript(() => {
      let timer;
      let speaking = false;
      window.previewCount = 0;
      Object.defineProperty(window, 'SpeechSynthesisUtterance', { value: class { constructor(text) { this.text = text; } } });
      Object.defineProperty(window, 'speechSynthesis', { value: {
        getVoices: () => [{ voiceURI: 'local-cn', lang: 'zh-CN', name: '中文 QA', localService: true }],
        addEventListener() {}, removeEventListener() {}, get speaking() { return speaking; },
        speak(utterance) {
          window.previewCount++;
          speaking = true;
          queueMicrotask(() => utterance.onstart?.());
          timer = setTimeout(() => { speaking = false; utterance.onend?.(); }, 150);
        },
        cancel() { speaking = false; clearTimeout(timer); },
      } });
    });
    let value = { engine: 'volcengine', systemVoice: '', kokoroVoice: 'zf_001', rate: 1 }, revision = 0;
    await page.route('**/api/v1/**', route => route.fulfill({ json: {} }));
    await page.route('**/api/v1/voice/tts-preferences', async route => {
      assert.equal(route.request().headers()['x-workspace-id'], 'voice-tts-browser-qa');
      if (route.request().method() === 'PUT') { value = route.request().postDataJSON(); revision++; }
      await route.fulfill({ json: { value, revision } });
    });
    page.on('pageerror', (error) => console.error(error));
    await page.goto('http://127.0.0.1:5199/voice-tts-qa.html', { waitUntil: 'domcontentloaded', timeout: 60_000 });
    const engine = page.getByRole('combobox', { name: '语音引擎' });
    await engine.waitFor();
    assert.equal(await engine.inputValue(), 'volcengine');
    await engine.selectOption('browser-native');
    await page.getByRole('combobox', { name: '音色' }).selectOption('local-cn');
    await page.getByRole('button', { name: '试听' }).click();
    await page.getByText('试听完成。').waitFor();
    assert.equal(await page.evaluate(() => window.previewCount), 1);
    assert.equal(revision, 0);
    await page.getByRole('button', { name: '保存语音设置' }).click();
    await page.getByText('已保存，下次连接生效。').waitFor();
    await page.reload({ waitUntil: 'domcontentloaded' });
    await engine.waitFor();
    assert.equal(await engine.inputValue(), 'browser-native');
    assert.equal(await page.getByRole('combobox', { name: '音色' }).inputValue(), 'local-cn');
    await engine.selectOption('browser-kokoro');
    await page.getByRole('button', { name: '下载并预热' }).waitFor();
    await page.getByRole('combobox', { name: '音色' }).selectOption('zm_009');
    await page.getByText('当前引擎能力').waitFor();
    await page.getByText('PCM 音频访问').waitFor();
    await page.getByText('实时音量压低').waitFor();
    await page.getByText('无需 TTS API Key').waitFor();
    if (width === 1440 && process.argv.includes('--model')) {
      page.on('console', message => { if (message.type() === 'error' || message.type() === 'warning') console.error(message.text()); });
      page.on('requestfailed', request => {
        console.error(new URL(request.url()).pathname, request.failure()?.errorText);
      });
      await page.getByRole('button', { name: '下载并预热' }).click();
      await page.getByText(/正在准备|模型已预热|Kokoro 合成失败|无法运行 Kokoro/).first().waitFor({ timeout: 10_000 });
      await page.getByText(/模型已预热|Kokoro 合成失败|无法运行 Kokoro/).waitFor({ timeout: 195_000 }).catch(async error => {
        console.error('Kokoro status:', await page.getByRole('status').allTextContents());
        throw error;
      });
      const status = await page.getByRole('status').last().innerText();
      assert.match(status, /模型已预热/);
      await page.getByRole('button', { name: '试听' }).click();
      await page.getByText('试听完成。').waitFor({ timeout: 50_000 });
      console.log('Kokoro model downloaded, warmed and played in Chromium');
    }
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);
    await engine.selectOption('volcengine');
    await page.getByRole('button', { name: '保存语音设置' }).click();
    await page.getByText('已保存，下次连接生效。').waitFor();
    assert.equal(value.engine, 'volcengine');
    assert.equal(revision, 2);
    await page.close();
    console.log(`Voice engine selection, preview and persistence passed at ${width}px`);
  }
} finally { await browser.close(); }
