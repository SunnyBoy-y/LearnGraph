// With Vite running on port 5187: npx --package=playwright -c "node scripts/qa-graph-inline.cjs"
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const packageBin = process.env.PATH.split(path.delimiter).find(dir => fs.existsSync(path.resolve(dir, '../playwright/package.json')));
if (!packageBin) throw new Error('Run with npx --package=playwright -c "node scripts/qa-graph-inline.cjs"');
const { chromium } = require(path.resolve(packageBin, '../playwright'));
const base = process.env.GRAPH_QA_URL || 'http://127.0.0.1:5187';
const title = '知识图谱控件示例（可拖拽、缩放）';

async function checkInline(graph, parent = '.answer-flow', minHeight = 160) {
  const sizes = await graph.evaluate((graph, parent) => {
    const rail = graph.closest(parent).getBoundingClientRect();
    const canvas = graph.querySelector('.stream-ui__graph-scroll > svg').getBoundingClientRect();
    const heading = graph.querySelector('h3');
    return {
      rail: rail.width, canvas: canvas.width, height: canvas.height, offset: canvas.left - rail.left,
      titleLines: heading.offsetHeight / parseFloat(getComputedStyle(heading).lineHeight),
      overflow: document.documentElement.scrollWidth - innerWidth,
    };
  }, parent);
  assert.ok(Math.abs(sizes.canvas - sizes.rail) <= 1 && sizes.height >= minHeight && Math.abs(sizes.offset) <= 1, JSON.stringify(sizes));
  assert.ok(sizes.titleLines >= 1 && sizes.titleLines <= 2 && sizes.overflow <= 1, JSON.stringify(sizes));
}

(async () => {
  const browser = await chromium.launch({ channel: process.env.GRAPH_QA_CHANNEL || 'msedge', headless: true });
  try {
    for (const [width, height, touch] of [[1440, 900, false], [390, 844, true]]) {
      const page = await browser.newPage({ viewport: { width, height }, isMobile: touch, hasTouch: touch, reducedMotion: 'reduce' });
      const errors = [];
      page.on('pageerror', error => errors.push(error.message));
      await page.goto(`${base}/scripts/fixtures/graph-inline.html`);
      const graph = page.getByRole('region', { name: title, exact: true });
      const canvas = graph.locator('.stream-ui__graph');
      const nodes = canvas.locator('[data-graph-node]');
      await nodes.last().waitFor();
      assert.equal(await nodes.count(), 4);
      await checkInline(graph);

      const node = canvas.getByRole('button', { name: '图谱生成审阅卡', exact: true });
      if (touch) {
        await node.tap();
      } else {
        await node.click();
        const { x, y, width: w, height: h } = await node.boundingBox();
        const before = await node.getAttribute('transform');
        await page.mouse.move(x + w / 2, y + h / 2);
        await page.mouse.down();
        await page.mouse.move(x + w / 2 + 20, y + h / 2 + 10, { steps: 4 });
        await page.mouse.up();
        assert.notEqual(await node.getAttribute('transform'), before);
      }
      assert.equal(await node.getAttribute('aria-pressed'), 'true');
      if (touch) {
        await graph.getByRole('button', { name: `更多操作：${title}` }).tap();
        await page.getByRole('menuitem', { name: '全屏', exact: true }).tap();
      } else {
        await graph.hover();
        await graph.getByRole('button', { name: `放大预览 ${title}` }).click();
      }
      await graph.locator('.stream-ui__graph[data-expanded]').waitFor();
      const expanded = await canvas.boundingBox();
      assert.ok(expanded.width >= width - 2 && expanded.height >= height * 0.75, JSON.stringify(expanded));
      const zoom = canvas.getByLabel('图谱缩放');
      await zoom.press('ArrowRight');
      assert.ok(Number(await zoom.inputValue()) > 1);
      await graph.getByRole('button', { name: `退出 ${title} 放大预览` }).click();
      await graph.getByRole('heading', { name: title, exact: true }).waitFor();
      await checkInline(graph);
      assert.equal(await node.getAttribute('aria-pressed'), 'true');
      await page.goto(`${base}/scripts/fixtures/graph-inline.html?document`);
      await graph.locator('[data-graph-node]').last().waitFor();
      await checkInline(graph, '.rich-doc__node');

      const token = 'graph-inline-qa';
      const sharedGraph = {
        protocol: 'suip/0.1', component: 'graph', block_id: 'shared-graph', revision: 1, state: 'completed',
        props: { title, graph_layout: 'mindmap' }, nodes: [{ id: 'example', label: '图谱节点' }],
      };
      const embeddedTitle = '共享文档中的知识图谱';
      const sharedDocument = {
        protocol: 'suip/0.1', component: 'document', block_id: 'shared-document', revision: 1, state: 'completed',
        props: { title: '图谱文档' }, blocks: [{ id: 'embedded-graph', type: 'graph', visual: {
          props: { ...sharedGraph.props, title: embeddedTitle }, nodes: sharedGraph.nodes,
        } }],
      };
      await page.route(`**/api/v1/share/${token}`, route => route.fulfill({ json: {
        id: token, title: '对话分享回归测试', message_count: 1,
        messages: [{ id: 'answer', role: 'assistant', content: '以下是图谱示例。', parts: [sharedGraph, sharedDocument].map(data => ({ id: data.block_id, type: 'ui', data })) }],
      } }));
      await page.goto(`${base}/share/${token}`);
      const embeddedGraph = page.getByRole('region', { name: embeddedTitle, exact: true });
      await graph.locator('[data-graph-node]').waitFor();
      await embeddedGraph.locator('[data-graph-node]').waitFor();
      await checkInline(graph, '.share-message--assistant', 60);
      await checkInline(embeddedGraph, '.share-message--assistant', 60);
      assert.deepEqual(errors, []);
      console.log(`PASS ${width}x${height}: inline and document graphs, drag or tap, zoom, expand and return, read-only share`);
      await page.close();
    }
  } finally {
    await browser.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
