import { chromium, expect, test as baseTest, type BrowserContext, type Page, type Worker } from '@playwright/test';
import fs from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';

const { createListMarksFixture } = require('./fixture-server.cjs') as {
  createListMarksFixture(): {
    server: Server;
    user: number | null;
    missing: boolean;
    hold: boolean;
    pending: (() => void)[];
    requests: string[];
    sessionRequests: number;
    statistics: { pathname: string; payload: { event?: string; events?: unknown[] } }[];
  };
};
const mark = '[data-anireko-list-mark]';
const endpoint = '/api/extension/list-marks.php?expected_user_id=18';

const instrumentation = `
  (() => {
    const original = document.createTreeWalker.bind(document);
    let full = 0, nodes = 0;
    document.createTreeWalker = (root, ...args) => {
      const walker = original(root, ...args);
      if (root !== document.body) return walker;
      document.body.dataset.testFullWalks = String(++full);
      const next = walker.nextNode.bind(walker);
      walker.nextNode = () => {
        const node = next();
        if (node && ++nodes % 100 === 0) document.body.dataset.testWalkNodes = String(nodes);
        return node;
      };
      return walker;
    };
    const send = chrome.runtime.sendMessage.bind(chrome.runtime);
    chrome.runtime.sendMessage = async (...args) => {
      const reply = await send(...args);
      if (args[0]?.type === 'list-marks' && !args[0].keys.length) {
        document.body.dataset.testMarksProbe = reply?.enabled ? 'enabled' : 'disabled';
      } else if (args[0]?.type === 'list-marks') {
        document.body.dataset.testMarksReply = reply?.available ? 'available' : 'unavailable';
      }
      return reply;
    };
  })();
`;

const test = baseTest.extend<{
  app: { page: Page; worker: Worker; list: string; fixture: ReturnType<typeof createListMarksFixture>;
    expectLabel(i: number, label: string): Promise<void> };
}>({
  app: async ({}, use) => {
    const fixture = createListMarksFixture();
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'anireko-list-marks-e2e-'));
    let context: BrowserContext | undefined;
    try {
      await new Promise<void>((resolve, reject) => {
        fixture.server.once('error', reject).listen(0, '127.0.0.1', resolve);
      });
      const origin = `http://127.0.0.1:${(fixture.server.address() as AddressInfo).port}`;
      const source = process.env.ANIREKO_EXTENSION_TEST_SOURCE || path.resolve(__dirname, '../../../extension');
      const extension = path.join(root, 'extension');
      fs.cpSync(source, extension, { recursive: true });
      fs.writeFileSync(path.join(extension, 'lib/runtime-config.js'),
        `globalThis.AniRekoRuntimeConfig = { apiBase: '${origin}', statsBase: '${origin}', testMode: true };`);
      const script = path.join(extension, 'content/list-marks.js');
      fs.writeFileSync(script, instrumentation + fs.readFileSync(script, 'utf8'));
      context = await chromium.launchPersistentContext(path.join(root, 'profile'), {
        channel: 'chromium', headless: true, viewport: { width: 1280, height: 760 }, locale: 'en-US',
        args: ['--lang=en-US', `--disable-extensions-except=${extension}`, `--load-extension=${extension}`],
      });
      const worker = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker');
      const page = await context.newPage();
      const session = await context.newCDPSession(page);
      const expectLabel = async (i: number, label: string) => {
        await expect.poll(async () => {
          const { root } = await session.send('DOM.getDocument');
          const { nodeId } = await session.send('DOM.querySelector', { nodeId: root.nodeId, selector: `#card-${i} ${mark}` });
          if (!nodeId) return null;
          const { node } = await session.send('DOM.describeNode', { nodeId, depth: 2, pierce: true });
          const shadow = node.shadowRoots?.[0];
          const attributes = shadow?.shadowRootType === 'closed' ? shadow.children?.[0]?.attributes ?? [] : [];
          const at = attributes.indexOf('aria-label');
          return at < 0 ? null : attributes[at + 1];
        }).toBe(label);
      };
      await use({ page, worker, fixture, list: `${origin}/list-marks.html`, expectLabel });
    } finally {
      try { await context?.close(); } finally {
        await new Promise<void>(resolve => fixture.server.close(() => resolve()));
        fs.rmSync(root, { recursive: true, force: true });
      }
    }
  },
});

test.describe.configure({ mode: 'parallel' });

async function enableMarks(worker: Worker, { diagnostics = false, enabled = true } = {}) {
  await worker.evaluate(({ diagnostics, enabled }) => chrome.storage.local.set({
    'privacy-consent': { version: 1, acceptedAt: Date.now(), diagnostics },
    'start-screen': { version: 1, acceptedAt: Date.now() },
    'auto-mark': true, 'sync-account': { id: 18 }, 'list-marks': enabled,
  }), { diagnostics, enabled });
}

const cardMark = (page: Page, i: number) => page.locator(`#card-${i} ${mark}`);
const publicMark = (page: Page, i: number) => cardMark(page, i).evaluate(element => ({
  attributes: Array.from(element.attributes, attribute => [attribute.name, attribute.value]),
  text: element.textContent, width: element.getBoundingClientRect().width,
  height: element.getBoundingClientRect().height, closed: element.shadowRoot === null,
}));

test('render and layout preserve titles at 1280 and 390 pixels', async ({ app }, info) => {
  const { page, worker, fixture, list, expectLabel } = app;
  const ellipsis = page.locator('#card-5 h2');
  await page.goto(list);
  await expect(page.locator('body')).toHaveAttribute('data-test-marks-probe', 'disabled');
  await expect(page.locator('body')).not.toHaveAttribute('data-test-full-walks', '1');
  expect(fixture.requests).toEqual([]);
  const measureTitle = () => ellipsis.evaluate(node => {
    const range = document.createRange();
    range.selectNode(node.lastChild!);
    const { x, y, height } = range.getBoundingClientRect();
    return { x, y, height, titleHeight: node.getBoundingClientRect().height, text: node.textContent };
  });
  const originalTitle = await measureTitle();

  await enableMarks(worker);
  await expectLabel(0, 'Completed');
  await expectLabel(1, 'Episode 12');
  await expectLabel(5, 'Completed');
  await expect(page.locator(mark)).toHaveCount(3);
  expect(await page.locator(mark).evaluateAll(nodes => nodes.map(node =>
    node.parentElement?.matches('h2') && node.parentNode?.firstChild === node))).toEqual([true, true, true]);
  expect(await measureTitle()).toEqual(originalTitle);
  expect(await ellipsis.evaluate(node => node.scrollWidth > node.clientWidth)).toBe(true);
  expect(await publicMark(page, 1)).toEqual(await publicMark(page, 0));
  expect(await publicMark(page, 0)).toMatchObject({ text: '', width: 28, height: 16, closed: true });
  expect(fixture.requests).toEqual([endpoint]);
  await page.screenshot({ path: info.outputPath('list-marks-1280.png') });

  await page.setViewportSize({ width: 390, height: 760 });
  const narrow = await page.evaluate(() => ({
    viewport: window.innerWidth, document: document.documentElement.scrollWidth, body: document.body.scrollWidth,
  }));
  expect(narrow.viewport).toBe(390);
  expect(narrow.document).toBe(390);
  expect(narrow.body).toBeLessThanOrEqual(390);
  expect(await ellipsis.evaluate(node => node.getBoundingClientRect().height)).toBe(originalTitle.titleHeight);
  await page.screenshot({ path: info.outputPath('list-marks-390.png') });
  await page.goto(`${list}?tight=1`);
  await expectLabel(1, 'Episode 12');
  await expect(cardMark(page, 0)).toHaveCount(0);
});

test('list additions, removal and SPA reuse update only current cards', async ({ app }) => {
  const { page, worker, list, expectLabel } = app;
  await enableMarks(worker);
  await page.goto(list);
  await expectLabel(0, 'Completed');
  await page.locator('#card-0 h2').evaluate(title => {
    for (let i = 0; i < 4; i++) title.append(document.createElement('span'));
    const text = [...title.childNodes].find(node => node.nodeType === Node.TEXT_NODE)!;
    text.nodeValue = 'Watching Title';
  });
  await expectLabel(0, 'Episode 12');
  await page.locator('#cards').evaluate(list => {
    const card = document.createElement('article');
    card.className = 'card';
    card.id = 'card-extra';
    card.style.marginTop = '1500px';
    card.innerHTML = '<h2>Completed Title</h2>';
    list.append(card);
  });
  await expect(page.locator(`#card-extra ${mark}`)).toHaveCount(0);
  await page.locator('#card-extra').scrollIntoViewIfNeeded();
  await expect(page.locator(`#card-extra ${mark}`)).toHaveCount(1);
  await page.locator('#card-extra').evaluate(node => node.remove());
  await expect(page.locator(`#card-extra ${mark}`)).toHaveCount(0);
  await page.locator('#card-0 h2').scrollIntoViewIfNeeded();
  await expectLabel(0, 'Episode 12');
  await page.locator('#card-0 h2').evaluate(title => { title.textContent = 'Four Digit Title'; });
  await expectLabel(0, 'Episode 9999');
  expect(await publicMark(page, 0)).toEqual(await publicMark(page, 1));
  await page.evaluate(() => {
    history.pushState({}, '', '/list-marks.html?route=reused');
    document.querySelector('#card-0 h2')!.textContent = 'Homonym';
  });
  await expectLabel(1, 'Episode 12');
  await expect(cardMark(page, 0)).toHaveCount(0);
});

test('account and switch clear marks and discard a delayed reply', async ({ app }) => {
  const { page, worker, list, fixture, expectLabel } = app;
  await enableMarks(worker);
  await page.goto(list);
  await expectLabel(0, 'Completed');
  fixture.hold = true;
  await worker.evaluate(() => chrome.storage.local.set({ 'list-marks': false }));
  await expect(page.locator(mark)).toHaveCount(0);
  await worker.evaluate(() => chrome.storage.local.set({ 'list-marks': true }));
  await expect.poll(() => fixture.pending.length).toBe(1);
  fixture.user = 953;
  fixture.hold = false;
  await worker.evaluate(async () => {
    await (globalThis as any).AniRekoTestHooks.expirePopupSession();
    await chrome.storage.local.set({ 'sync-account': { id: 953 } });
  });
  fixture.pending.shift()!();
  await expectLabel(6, 'Completed');
  await expect(page.locator(mark)).toHaveCount(1);
  fixture.user = null;
  await worker.evaluate(() => (globalThis as any).AniRekoTestHooks.expirePopupSession());
  await page.evaluate(() => history.pushState({}, '', '/list-marks.html?route=signed-out'));
  await expect(page.locator(mark)).toHaveCount(0);
});

test('1000 cards receive one full walk across 60 noisy frames', async ({ app }, info) => {
  const { page, worker, list } = app;
  await enableMarks(worker);
  const start = performance.now();
  await page.goto(`${list}?large=1`);
  await expect(cardMark(page, 0)).toHaveCount(1);
  const firstMarkMs = Math.round(performance.now() - start);
  await expect(page.locator('body')).toHaveAttribute('data-test-walk-nodes', '2000');
  const scanMs = Math.round(performance.now() - start);
  expect(await page.locator('.card').count()).toBe(1000);
  const markedNearViewport = await page.locator(mark).count();
  await page.evaluate(async () => {
    const noise = document.querySelector('#noise')!;
    for (let frame = 0; frame < 60; frame++) {
      await new Promise(requestAnimationFrame);
      noise.replaceChildren(document.createElement('span'));
    }
  });
  await expect(page.locator('body')).toHaveAttribute('data-test-full-walks', '1');
  await expect(page.locator('body')).toHaveAttribute('data-test-walk-nodes', '2000');
  console.log(JSON.stringify({ cards: 1000, firstMarkMs, scanMs, markedNearViewport, fullWalks: 1, noisyFrames: 60 }));
  await page.screenshot({ path: info.outputPath('list-marks-1000-cards.png') });
});

test('an unreleased marks endpoint leaves the page alone and produces no failure statistic', async ({ app }) => {
  const { page, worker, list, fixture } = app;
  fixture.missing = true;
  await enableMarks(worker, { diagnostics: true, enabled: false });
  await page.goto(list);
  await expect(page.locator('body')).toHaveAttribute('data-test-marks-probe', 'disabled');
  await expect.poll(() => worker.evaluate(async () =>
    (await chrome.storage.local.get('usage-stats'))['usage-stats']?.policy?.history)).toBe(true);
  expect(fixture.statistics.some(({ payload }) => payload.event === 'launch')).toBe(true);
  const original = await page.locator('main').innerHTML();
  await worker.evaluate(() => chrome.storage.local.set({ 'list-marks': true }));
  await expect(page.locator('body')).toHaveAttribute('data-test-marks-reply', 'unavailable');
  expect(fixture.requests).toEqual([endpoint]);
  expect(await page.locator('main').innerHTML()).toBe(original);
  await page.goto(`${list}?second=1`);
  await expect(page.locator('body')).toHaveAttribute('data-test-marks-reply', 'unavailable');
  await expect(page.locator(mark)).toHaveCount(0);
  expect(await page.locator('main').innerHTML()).toBe(original);
  expect(fixture.requests).toEqual([endpoint]);
  expect(fixture.statistics.flatMap(({ payload }) => payload.events || [])).not.toContainEqual(
    expect.objectContaining({ n: 'api_error', status: 404 }));
  const queued = await worker.evaluate(async () =>
    (await chrome.storage.session.get('usage-history'))['usage-history']?.history?.events || []);
  expect(queued).not.toContainEqual(expect.objectContaining({ n: 'api_error', status: 404 }));
});

test('an irrelevant page or a disabled switch never starts account or marks traffic', async ({ app }) => {
  const { page, worker, list, fixture } = app;
  await enableMarks(worker);
  await page.goto(new URL('/irrelevant.html', list).href);
  await expect(page.locator('body')).toHaveAttribute('data-test-full-walks', '1');
  expect(fixture.requests).toEqual([]);
  expect(fixture.sessionRequests).toBe(0);
  await worker.evaluate(() => chrome.storage.local.set({ 'list-marks': false }));
  await page.goto(list);
  await expect(page.locator('body')).toHaveAttribute('data-test-marks-probe', 'disabled');
  expect(await page.locator('body').getAttribute('data-test-full-walks')).toBeNull();
  expect(fixture.requests).toEqual([]);
  expect(fixture.sessionRequests).toBe(0);
});
