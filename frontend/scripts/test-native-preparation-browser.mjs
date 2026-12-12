import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {readFile, mkdir} from 'node:fs/promises';
import {join} from 'node:path';

const require = createRequire(import.meta.url);
let chromium;
try { ({chromium} = require('playwright')); }
catch { ({chromium} = require(join(process.env.APPDATA, 'npm/node_modules/@playwright/cli/node_modules/playwright'))); }
const [file, label] = process.argv.slice(2);
assert.ok(file && ['before','after'].includes(label));
const preview = JSON.parse((await readFile(file,'utf8')).trim().split('\n')[0]);
const output = join(process.cwd(),'../artifacts/native-command-preparation');
await mkdir(output,{recursive:true});
const browser = await chromium.launch({channel:'msedge',headless:true});
let page;
try {
  page = await browser.newPage({viewport:{width:1280,height:800},locale:'zh-CN'});
  const errors = [], executions = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('request', request => {
    if (request.method() === 'POST' && request.url().includes('/sandbox-run')) executions.push(request.url());
  });
  await page.goto(preview.url,{waitUntil:'domcontentloaded'});
  await page.waitForFunction(() => Boolean(sessionStorage.getItem('learngraph.access_token')),null,{timeout:120000});
  await page.goto(new URL('/w/admin-workspace/settings/tools?tab=extensions&extensionTab=skills',preview.url).href);
  await page.getByRole('textbox',{name:'搜索已安装 Skills'}).fill('preview-native-skill');
  await page.getByText('preview-native-skill',{exact:true}).waitFor();
  await page.getByRole('button',{name:'运行包内脚本',exact:true}).click({timeout:30000});
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('heading',{name:'preview-native-skill：包内脚本'}).waitFor();
  await dialog.getByRole('option',{name:'scripts/example.py'}).waitFor({state:'attached'});
  assert.ok(await dialog.getByRole('button',{name:'运行原始脚本',exact:true}).isEnabled());
  assert.ok((await dialog.innerText()).includes('不是隔离沙箱'));
  assert.ok((await dialog.innerText()).includes('60 秒'));
  for (const [width,height] of [[1280,800],[390,844]]) {
    await page.setViewportSize({width,height});
    for (const dark of [false,true]) {
      await page.evaluate(value => document.documentElement.classList.toggle('dark',value),dark);
      await dialog.evaluate(async element => Promise.allSettled(element.getAnimations().map(animation => animation.finished)));
      const bounds = await dialog.boundingBox();
      assert.ok(bounds.x >= 0 && bounds.x + bounds.width <= width);
      assert.ok(bounds.y >= 0 && bounds.y + bounds.height <= height);
      assert.equal(await dialog.evaluate(element => element.scrollWidth > element.clientWidth),false);
      await page.screenshot({path:join(output,`${label}-${width}-${dark?'dark':'light'}.png`)});
    }
  }
  assert.deepEqual(errors,[]);
  assert.deepEqual(executions,[],'The UI check must never start or approve a command');
  console.log(JSON.stringify({label,packaged:true,errors,executions,viewports:[1280,390],themes:['light','dark']}));
} catch (error) {
  if (page) {
    console.error((await page.locator('body').innerText()).slice(-6000));
    await page.screenshot({path:join(output,`${label}-inspection.png`)});
  }
  throw error;
} finally { await browser.close(); }
