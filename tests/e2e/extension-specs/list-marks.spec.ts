import { chromium, expect, test, type BrowserContext } from '@playwright/test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const port = process.env.ANIREKO_EXTENSION_FIXTURE_PORT || '4187';
const api = `http://127.0.0.1:${port}`;
const site = `http://127.0.0.2:${port}`;
const mark = '[data-anireko-list-mark]';

test('marks render locally, survive incremental lists, and respect account, route and switch boundaries', async ({ request }, info) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'anireko-list-marks-e2e-'));
  let context: BrowserContext | undefined;
  try {
    await request.get(`${api}/__test/session?on=1`);
    await request.get(`${api}/__test/list-marks?delay=0&reset=1`);
    const source = process.env.ANIREKO_EXTENSION_TEST_SOURCE || path.resolve(__dirname, '../../../extension');
    const extension = path.join(root, 'extension');
    fs.cpSync(source, extension, { recursive: true });
    fs.writeFileSync(path.join(extension, 'lib/runtime-config.js'),
      `globalThis.AniRekoRuntimeConfig = { apiBase: '${api}', testMode: true };`);
    const script = path.join(extension, 'content/list-marks.js');
    // Count traversals in the content script's isolated world.
    fs.writeFileSync(script, `
      (() => {
        const original = document.createTreeWalker.bind(document);
        let full = 0, nodes = 0;
        document.createTreeWalker = (root, ...args) => {
          if (root === document.body) document.body.dataset.testFullWalks = String(++full);
          const walker = original(root, ...args);
          const next = walker.nextNode.bind(walker);
          walker.nextNode = () => {
            const node = next();
            if (node && ++nodes % 100 === 0) document.body.dataset.testWalkNodes = String(nodes);
            return node;
          };
          return walker;
        };
      })();
    ` + fs.readFileSync(script, 'utf8'));
    context = await chromium.launchPersistentContext(path.join(root, 'profile'), {
      channel: 'chromium', headless: true, viewport: { width: 1280, height: 760 },
      args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`],
    });
    const worker = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker');
    const page = await context.newPage();
    const session = await context.newCDPSession(page);
    const card = (i: number) => page.locator(`#card-${i} ${mark}`);
    const closedLabel = async (i: number) => {
      const { root } = await session.send('DOM.getDocument');
      const { nodeId } = await session.send('DOM.querySelector', { nodeId: root.nodeId, selector: `#card-${i} ${mark}` });
      if (!nodeId) return null;
      const { node } = await session.send('DOM.describeNode', { nodeId, depth: 2, pierce: true });
      const shadow = node.shadowRoots?.[0];
      const attributes = shadow?.shadowRootType === 'closed' ? shadow.children?.[0]?.attributes ?? [] : [];
      const at = attributes.indexOf('aria-label');
      return at < 0 ? null : attributes[at + 1];
    };
    const expectLabel = async (i: number, label: string) => expect.poll(() => closedLabel(i)).toBe(label);
    const counts = async () => (await request.get(`${api}/__test/list-marks`)).json();
    await page.goto(`${site}/list-marks.html`);
    await expect(page.locator('body')).not.toHaveAttribute('data-test-full-walks', '1');
    expect(await counts()).toEqual([]);

    await worker.evaluate(() => chrome.storage.local.set({
      'privacy-consent': { version: 1, acceptedAt: Date.now() }, 'auto-mark': true, 'sync-account': { id: 18 },
    }));
    await expectLabel(0, 'Completed');
    await expectLabel(1, 'Episode 12');
    await expectLabel(5, 'Completed');
    await expect(page.locator(mark)).toHaveCount(3);
    const publicMark = (i: number) => card(i).evaluate(element => ({
      attributes: Array.from(element.attributes, attribute => [attribute.name, attribute.value]),
      text: element.textContent, width: element.getBoundingClientRect().width,
      height: element.getBoundingClientRect().height, closed: element.shadowRoot === null,
    }));
    expect(await publicMark(1)).toEqual(await publicMark(0));
    expect(await publicMark(0)).toMatchObject({ text: '', width: 28, height: 16, closed: true });
    expect(await counts()).toEqual(['/api/extension/list-marks.php?expected_user_id=18']);
    await page.screenshot({ path: info.outputPath('list-marks-1280.png') });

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
    await page.locator('#card-0 h2').evaluate(title => { title.textContent = 'Watching Title'; });
    await expectLabel(0, 'Episode 12');
    await page.locator('#card-0 h2').evaluate(title => { title.textContent = 'Four Digit Title'; });
    await expectLabel(0, 'Episode 9999');
    expect(await publicMark(0)).toEqual(await publicMark(1));
    await page.evaluate(() => {
      history.pushState({}, '', '/list-marks.html?route=reused');
      document.querySelector('#card-0 h2')!.textContent = 'Homonym';
    });
    await expectLabel(1, 'Episode 12');
    await expect(card(0)).toHaveCount(0);

    await request.get(`${api}/__test/list-marks?delay=850`);
    await worker.evaluate(() => chrome.storage.local.set({ 'list-marks': false }));
    await expect(page.locator(mark)).toHaveCount(0);
    await worker.evaluate(() => chrome.storage.local.set({ 'list-marks': true }));
    await expect.poll(async () => (await counts()).length).toBe(2);
    await request.get(`${api}/__test/session?on=1&user=953`);
    await request.get(`${api}/__test/list-marks?delay=0`);
    await worker.evaluate(async () => {
      await (globalThis as any).AniRekoTestHooks.expirePopupSession();
      await chrome.storage.local.set({ 'sync-account': { id: 953 } });
    });
    await expectLabel(6, 'Completed');
    await expect(page.locator(mark)).toHaveCount(1);
    await request.get(`${api}/__test/session?on=0`);
    await worker.evaluate(() => (globalThis as any).AniRekoTestHooks.expirePopupSession());
    await page.evaluate(() => history.pushState({}, '', '/list-marks.html?route=signed-out'));
    await expect(page.locator(mark)).toHaveCount(0);

    await request.get(`${api}/__test/session?on=1`);
    await worker.evaluate(async () => {
      await (globalThis as any).AniRekoTestHooks.expirePopupSession();
      await chrome.storage.local.set({ 'sync-account': { id: 18 } });
    });
    const start = performance.now();
    await page.goto(`${site}/list-marks.html?large=1`);
    await expect(card(0)).toHaveCount(1);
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
  } finally {
    try { await context?.close(); } finally {
      fs.rmSync(root, { recursive: true, force: true });
      await request.get(`${api}/__test/list-marks?delay=0&reset=1`);
      await request.get(`${api}/__test/session?on=0`);
    }
  }
});
