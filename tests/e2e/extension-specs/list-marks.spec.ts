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
const endpoint = '/api/extension/list-marks.php?expected_user_id=18';

const instrumentation = `
  (() => {
    const original = document.createTreeWalker.bind(document);
    let full = 0, nodes = 0, textWalks = 0, geometryReads = 0, groups = 0, messages = 0, overlay, expiresAt = 0;
    const timer = window.setTimeout.bind(window);
    const now = Date.now.bind(Date);
    let idle, expiry, offset = 0, release;
    Date.now = () => now() + offset;
    window.setTimeout = (callback, delay, ...args) => {
      const id = timer(callback, delay, ...args);
      if (delay === 60000) idle = () => { clearTimeout(id); callback(...args); };
      if (delay > 60000 && delay <= 1800000) expiry = () => { clearTimeout(id); callback(...args); };
      return id;
    };
    document.addEventListener('test-list-marks-idle', () => idle?.());
    document.addEventListener('test-list-marks-expire', () => {
      offset = Math.max(0, expiresAt - now() + 1);
      expiry?.();
    });
    document.addEventListener('test-list-marks-clock-past-deadline', () => {
      offset = Math.max(0, expiresAt - now() + 1);
    });
    document.addEventListener('test-list-marks-release', () => release?.());
    document.addEventListener('test-list-marks-minute', () => { offset += 60001; });
    document.createTreeWalker = (root, ...args) => {
      const walker = original(root, ...args);
      if (args[0] === (NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT)) {
        if (args[1]) textWalks++;
        else geometryReads++;
      }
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
    const attach = Element.prototype.attachShadow;
    const shadows = new WeakMap();
    Element.prototype.attachShadow = function (...args) {
      const shadow = attach.apply(this, args);
      shadows.set(this, shadow);
      if (this.tagName === 'DIV') overlay = shadow;
      return shadow;
    };
    document.addEventListener('test-list-marks-read', () => {
      const marks = overlay?.host.isConnected ? [...overlay.children].map(node => {
        const { x, y, width, height } = node.getBoundingClientRect();
        const hit = document.elementFromPoint(x + width / 2, y + height / 2);
        return { card: hit?.closest('.card')?.id, x, y, width, height,
          onControl: Boolean(hit?.closest('button,img')),
          label: shadows.get(node).firstElementChild.getAttribute('aria-label') };
      }) : [];
      document.documentElement.dataset.testMarksState = JSON.stringify({
        marks, full, textWalks, geometryReads, groups, messages, expiresAt,
        hidden: Boolean(overlay?.host.isConnected && getComputedStyle(overlay.host).visibility === 'hidden'),
        private: !overlay || (overlay.host.shadowRoot === null && overlay.host.textContent === '')
      });
    });
    const send = chrome.runtime.sendMessage.bind(chrome.runtime);
    chrome.runtime.sendMessage = async (...args) => {
      if (args[0]?.type === 'list-marks' && args[0].keys.length) {
        messages++;
        groups += args[0].keys.length;
      }
      let reply = await send(...args);
      if (args[0]?.keys?.length) {
        const state = document.body.dataset;
        if (Number(state.testStaleReplies) > 0) {
          const clock = Date.now();
          state.testStaleReplies = String(Number(state.testStaleReplies) - 1);
          reply = { ...reply, snapshot: clock - 1800001, expiresAt: clock - 1 };
        }
        if (state.testBackoff) reply = { available: false, retryAt: Number(state.testBackoff) };
      }
      if (reply?.expiresAt) expiresAt = reply.expiresAt;
      if (args[0]?.keys?.length && document.body.hasAttribute('data-test-hold-reply')) {
        document.body.dataset.testReplyHeld = 'yes';
        await new Promise(resolve => { release = resolve; });
        document.body.dataset.testReplyHeld = 'released';
      }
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
    expectLabel(i: number | string, label: string | null): Promise<void> };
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
      const expectLabel = async (i: number | string, label: string | null) => {
        await expect.poll(async () => (await marksState(page)).marks.find(mark => mark.card === `card-${i}`)?.label ?? null).toBe(label);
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

type Mark = { card: string; x: number; y: number; width: number; height: number; label: string; onControl: boolean };
async function marksState(page: Page): Promise<{
  marks: Mark[]; full: number; textWalks: number; geometryReads: number; groups: number; messages: number;
  private: boolean; hidden: boolean; expiresAt: number;
}> {
  return page.evaluate(() => {
    document.dispatchEvent(new Event('test-list-marks-read'));
    return JSON.parse(document.documentElement.dataset.testMarksState || '{"marks":[]}');
  });
}
const markCount = (page: Page) => expect.poll(async () => (await marksState(page)).marks.length);

async function matchingPixels(page: Page, png: Buffer, slots: { x: number; y: number; rgb: number[] }[]) {
  return page.evaluate(async ({ base64, slots }) => {
    const bytes = Uint8Array.from(atob(base64), character => character.charCodeAt(0));
    const image = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
    const canvas = document.createElement('canvas');
    canvas.width = image.width;
    canvas.height = image.height;
    const context = canvas.getContext('2d')!;
    context.drawImage(image, 0, 0);
    image.close();
    return slots.map(({ x, y, rgb }) => {
      const { data } = context.getImageData(Math.ceil(x), Math.ceil(y), 28, 16);
      let count = 0;
      for (let offset = 0; offset < data.length; offset += 4) {
        if (rgb.every((channel, i) => channel === data[offset + i])) count++;
      }
      return count;
    });
  }, { base64: png.toString('base64'), slots });
}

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
  await markCount(page).toBe(3);
  expect(await page.locator('[data-anireko-list-mark]').count()).toBe(0);
  expect(await measureTitle()).toEqual(originalTitle);
  expect(await ellipsis.evaluate(node => node.scrollWidth > node.clientWidth)).toBe(true);
  const state = await marksState(page);
  expect(state.private).toBe(true);
  for (const mark of state.marks) expect(mark).toMatchObject({ width: 28, height: 16, onControl: false });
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
});

test('placement avoids thumbnails and controls and revalidates clipped and RTL cards', async ({ app }) => {
  const { page, worker, list, expectLabel } = app;
  await page.goto(`${list}?representative=1`);
  await expect(page.locator('body')).toHaveAttribute('data-test-marks-probe', 'disabled');
  const bounds = async (selector: string) => {
    const box = await page.locator(selector).boundingBox();
    if (!box) throw new Error(`Missing bounds for ${selector}`);
    return box;
  };
  const titleRect = await bounds('#card-0 h2');
  const thumbnail = await bounds('.thumb');
  await enableMarks(worker);
  await expectLabel(0, 'Completed');
  await expectLabel(1, 'Episode 12');
  await expectLabel(5, 'Completed');
  const desktop = await marksState(page);
  expect(desktop.marks.map(mark => mark.card).sort()).toEqual(['card-0', 'card-1', 'card-5']);
  expect(desktop.marks.every(mark => !mark.onControl)).toBe(true);
  const rtlTitle = await bounds('#card-5 h2');
  const rtlMark = desktop.marks.find(mark => mark.card === 'card-5')!;
  expect(rtlMark.x + rtlMark.width).toBeLessThanOrEqual(rtlTitle.x);
  expect(desktop.marks.find(mark => mark.card === 'card-0')!.x).toBeGreaterThan(thumbnail.x + thumbnail.width);
  expect(await bounds('#card-0 h2')).toEqual(titleRect);

  await page.setViewportSize({ width: 390, height: 760 });
  await expectLabel(0, 'Completed');
  await expectLabel(1, null);
  await expectLabel(5, null);
  await markCount(page).toBe(1);
  await page.setViewportSize({ width: 1280, height: 760 });
  await expectLabel(1, 'Episode 12');
  await expectLabel(5, 'Completed');
  await markCount(page).toBe(3);
  await page.locator('#card-0').evaluate(card => card.classList.add('blocked'));
  await expectLabel(0, null);
  await markCount(page).toBe(2);
  await page.locator('#card-0').evaluate(card => card.classList.remove('blocked'));
  await expectLabel(0, 'Completed');
  expect((await marksState(page)).groups).toBe(desktop.groups);
});

test('placement survives large cards and same-size movement and suppresses transforms and posters', async ({ app }) => {
  const { page, worker, list, expectLabel } = app;
  await page.goto(list);
  await expect(page.locator('body')).toHaveAttribute('data-test-marks-probe', 'disabled');
  await page.locator('#card-0').evaluate(card => {
    card.setAttribute('style', 'background-image: linear-gradient(white, #eee)');
    const details = document.createElement('div');
    for (let i = 0; i < 80; i++) details.append(document.createElement('span'));
    card.append(details);
  });
  await enableMarks(worker);
  await expectLabel(0, 'Completed');
  const title = page.locator('#card-0 h2');
  const before = await title.boundingBox();
  const findMark = async () => (await marksState(page)).marks.find(mark => mark.card === 'card-0');
  const initial = await findMark();
  const offset = initial!.y - before!.y;
  await page.locator('#cards').evaluate(list => {
    const spacer = document.createElement('div');
    spacer.style.height = '46px';
    list.before(spacer);
  });
  await expect.poll(async () => {
    const mark = await findMark();
    const box = await title.boundingBox();
    return mark && box ? Math.round(mark.y - box.y - offset) : null;
  }).toBe(0);
  const shifted = await title.boundingBox();
  expect(shifted).toMatchObject({ y: before!.y + 46, width: before!.width, height: before!.height });
  await page.evaluate(() => { document.documentElement.style.transform = 'translate(40px, 24px) scale(.95)'; });
  await markCount(page).toBe(0);
  await page.evaluate(() => { document.documentElement.style.transform = ''; });
  await expectLabel(0, 'Completed');

  const card = page.locator('#card-0');
  await card.evaluate(node => {
    const heading = node.querySelector('h2')!;
    const range = document.createRange();
    range.selectNodeContents(heading);
    const leftEdge = node.getBoundingClientRect().left;
    node.setAttribute('style', 'position:relative;background-image:linear-gradient(white,#eee)');
    const end = range.getBoundingClientRect().right - leftEdge;
    for (const style of ['left:1px;width:38px', `left:${end}px;right:1px`]) {
      const control = document.createElement('button');
      control.style.cssText = `position:absolute;top:6px;height:22px;${style}`;
      node.append(control);
    }
  });
  await expectLabel(0, null);
  await card.evaluate(node => {
    node.querySelectorAll('button').forEach(control => control.remove());
  });
  await expectLabel(0, 'Completed');
  await card.evaluate(node => {
    const poster = '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40"><rect width="40" height="40" fill="blue"/></svg>';
    (node as HTMLElement).style.backgroundImage = `url("data:image/svg+xml,${encodeURIComponent(poster)}")`;
  });
  await expectLabel(0, null);
  await card.evaluate(node => { (node as HTMLElement).style.backgroundImage = 'linear-gradient(white,#eee)'; });
  await expectLabel(0, 'Completed');
});

test('own portrait fallback keeps the title and linked poster intact', async ({ app }, testInfo) => {
  const { page, worker, list, expectLabel } = app;
  await page.goto(`${list}?posters`);
  const title = page.locator('#card-0 h2');
  const titleBox = await title.boundingBox();
  const off = await page.screenshot();
  await enableMarks(worker);
  const ownSlot = async (index: number, label: string) => {
    const box = await page.locator(`#card-${index} img`).boundingBox();
    expect(box).toBeTruthy();
    await expect.poll(async () => (await marksState(page)).marks.find(mark => mark.card === `card-${index}`))
      .toMatchObject({ x: box!.x + 6, y: box!.y + 6, width: 28, height: 16, label, onControl: true });
    return box!;
  };
  const posterBox = await ownSlot(0, 'Completed');
  const watching = await ownSlot(1, 'Episode 12');
  const slots = [{ x: posterBox.x + 6, y: posterBox.y + 6, rgb: [21, 128, 61] },
    { x: watching.x + 6, y: watching.y + 6, rgb: [79, 70, 229] }];
  expect(await matchingPixels(page, off, slots)).toEqual([0, 0]);
  for (const count of await matchingPixels(page, await page.screenshot(), slots)) expect(count).toBeGreaterThan(40);
  expect(await title.boundingBox()).toEqual(titleBox);
  expect((await marksState(page)).private).toBe(true);
  await page.locator('#card-0 a').evaluate(link => link.addEventListener('click', event => {
    event.preventDefault();
    document.body.dataset.testPosterClicked = 'yes';
  }));
  await page.mouse.click(posterBox.x + 20, posterBox.y + 14);
  await expect(page.locator('body')).toHaveAttribute('data-test-poster-clicked', 'yes');
  const groups = (await marksState(page)).groups;
  const card = page.locator('#card-0');
  await card.evaluate(node => node.setAttribute('dir', 'rtl'));
  await ownSlot(0, 'Completed');
  for (const variant of ['covered', 'sibling', 'uncertain', 'clipped', 'side']) {
    await card.evaluate((node, variant) => node.classList.add(variant), variant);
    await expectLabel(0, null);
    await card.evaluate((node, variant) => node.classList.remove(variant), variant);
    await ownSlot(0, 'Completed');
  }
  await card.evaluate(node => {
    const image = node.querySelector('img')!.cloneNode() as HTMLImageElement;
    image.className = 'second-poster';
    image.style.width = image.style.height = '24px';
    node.append(image);
  });
  await expectLabel(0, null);
  await card.locator('.second-poster').evaluate(image => image.remove());
  await ownSlot(0, 'Completed');
  await card.locator('img').evaluate(image => image.removeAttribute('src'));
  await expectLabel(0, null);
  await card.locator('img').evaluate(image => {
    image.src = (document.querySelector('#card-1 img') as HTMLImageElement).src;
  });
  await ownSlot(0, 'Completed');
  expect((await marksState(page)).groups).toBe(groups);

  await card.evaluate(node => {
    node.removeAttribute('dir');
    node.classList.add('title-space');
  });
  const placement = () => card.evaluate(node => {
    document.dispatchEvent(new Event('test-list-marks-read'));
    const state = JSON.parse(document.documentElement.dataset.testMarksState!) as { marks: Mark[]; hidden: boolean };
    const heading = node.querySelector('h2')!;
    const poster = node.querySelector('img')!.getBoundingClientRect();
    const headingRect = heading.getBoundingClientRect();
    const range = document.createRange();
    range.selectNodeContents(heading);
    const text = range.getBoundingClientRect();
    const viewport = { width: document.documentElement.clientWidth, height: innerHeight };
    const mark = state.marks.find(mark => mark.card === node.id) ?? null;
    const hit = mark && document.elementFromPoint(mark.x + mark.width / 2, mark.y + mark.height / 2);
    return {
      font: getComputedStyle(heading).font,
      viewport, poster: poster.toJSON(), heading: headingRect.toJSON(), text: text.toJSON(),
      gutter: text.left - headingRect.left,
      headingInViewport: headingRect.left >= 0 && headingRect.top >= 0
        && headingRect.right <= viewport.width && headingRect.bottom <= viewport.height,
      mark, hidden: state.hidden,
      hitTitle: hit === heading,
      belowPoster: mark !== null && mark.y >= poster.bottom,
      besideText: mark !== null && mark.x >= headingRect.left && mark.x + mark.width <= text.left
        && mark.y < text.bottom && mark.y + mark.height > text.top,
    };
  });
  const layout = await placement();
  expect(layout.headingInViewport, JSON.stringify(layout)).toBe(true);
  expect(layout.gutter, JSON.stringify(layout)).toBeGreaterThanOrEqual(34);
  try {
    await expect.poll(placement).toMatchObject({
      mark: { width: 28, height: 16, label: 'Completed', onControl: false },
      hidden: false, hitTitle: true, belowPoster: true, besideText: true,
    });
  } catch (error) {
    await testInfo.attach('poster-to-title-geometry', { body: JSON.stringify(await placement(), null, 2), contentType: 'application/json' });
    throw error;
  }
  await card.evaluate(node => node.classList.remove('title-space'));
  await ownSlot(0, 'Completed');
  expect((await marksState(page)).groups).toBe(groups);
  await worker.evaluate(() => chrome.storage.local.remove('sync-account'));
  await markCount(page).toBe(0);
});

test('only repeated catalogue ranking rows place marks, inside the title cell', async ({ app }) => {
  const { page, worker, list, expectLabel } = app;
  await enableMarks(worker);
  await page.goto(`${list}?ranking`);
  await expectLabel(0, 'Completed');
  await expectLabel(1, 'Episode 12');
  await expectLabel(2, 'Episode 9999');
  await markCount(page).toBe(3);
  const state = await marksState(page);
  for (const mark of state.marks) {
    const cell = (await page.locator(`#${mark.card} td.title`).boundingBox())!;
    expect(mark).toMatchObject({ onControl: false, width: 28, height: 16 });
    expect(mark.x).toBeGreaterThanOrEqual(cell.x);
    expect(mark.x + mark.width).toBeLessThanOrEqual(cell.x + cell.width);
    expect(mark.y).toBeGreaterThanOrEqual(cell.y);
    expect(mark.y + mark.height).toBeLessThanOrEqual(cell.y + cell.height);
  }
  expect((await marksState(page)).groups).toBe(3);
  const first = state.marks.find(mark => mark.card === 'card-0')!;
  const row = page.locator('#card-0');
  await row.evaluate((node, mark) => {
    const score = node.querySelector('.score')!.getBoundingClientRect();
    node.style.setProperty('--badge-x', `${mark.x - score.x}px`);
    node.style.setProperty('--badge-y', `${mark.y - score.y}px`);
    node.classList.add('with-score-decoration');
  }, first);
  await expectLabel(0, null);
  await expectLabel(1, 'Episode 12');
  await row.evaluate(node => node.classList.remove('with-score-decoration'));
  await expectLabel(0, 'Completed');

  await row.evaluate(node => {
    const temporary = node.cloneNode(true) as HTMLElement;
    temporary.id = 'card-detached';
    node.parentElement!.append(temporary);
    temporary.querySelector('h3 a')!.classList.add('changed-before-detach');
    temporary.remove();
  });
  await row.evaluate(node => {
    const next = node.cloneNode(true) as HTMLElement;
    next.id = 'card-9';
    next.querySelector('h3 a')!.textContent = 'Watching Title';
    node.after(next);
  });
  await expectLabel(9, 'Episode 12');
  await markCount(page).toBe(4);
});

test('ranking marks use a clear line below the title and yield to row controls', async ({ app }) => {
  const { page, worker, list, expectLabel, fixture } = app;
  await page.goto(`${list}?ranking&under-title`);
  await expect(page.locator('body')).toHaveAttribute('data-test-marks-probe', 'disabled');
  const selectors = ['h3 a', 'a[href="#watch"]', 'a[href="#store"]', '.score button', '.status button'];
  const slots = await page.evaluate(() => {
    document.body.classList.add('dark');
    return [0, 1, 2].map(id => {
      const row = document.getElementById(`card-${id}`)!;
      const title = row.querySelector('h3 a')!;
      const detail = row.querySelector('.detail')!;
      const origin = detail.getBoundingClientRect();
      const range = document.createRange();
      range.selectNodeContents(title.firstChild!);
      const lines = [...range.getClientRects()];
      const first = lines[0];
      const titleBox = title.getBoundingClientRect();
      const left = document.createElement('button');
      left.className = 'lane-block';
      left.style.left = `${first.left - 34 - origin.left}px`;
      left.style.top = `${(first.top + first.bottom - 16) / 2 - origin.top}px`;
      detail.append(left);
      const film = detail.querySelector<HTMLElement>('.icon-watch')!;
      film.style.left = `${first.right + 6 - origin.left}px`;
      film.style.top = left.style.top;
      const x = id === 1 ? titleBox.right - 28 : titleBox.left;
      const y = Math.max(...lines.map(line => line.bottom)) + 4;
      return { id, x, y, lines: lines.length };
    });
  });
  expect(slots[1].lines).toBeGreaterThan(1);
  const row = page.locator('#card-0');
  const hitAndGeometry = () => row.evaluate((node, { x, y, selectors }) => ({
    hit: document.elementFromPoint(x + 14, y + 8)?.outerHTML,
    boxes: selectors.map(selector => node.querySelector(selector)!.getBoundingClientRect().toJSON()),
    scrollWidth: document.documentElement.scrollWidth,
  }), { ...slots[0], selectors });
  const baseline = await hitAndGeometry();
  expect(baseline.scrollWidth).toBe(1280);

  await enableMarks(worker);
  const labels = ['Completed', 'Episode 12', 'Episode 1099'];
  for (const { id, x, y } of slots) {
    await expectLabel(id, labels[id]);
    const mark = (await marksState(page)).marks.find(item => item.card === `card-${id}`)!;
    expect(mark).toMatchObject({ width: 28, height: 16, onControl: false });
    expect(Math.abs(mark.x - x)).toBeLessThan(1);
    expect(Math.abs(mark.y - y)).toBeLessThan(1);
  }
  expect(await hitAndGeometry()).toEqual(baseline);
  const requestCount = fixture.requests.length;
  const groups = (await marksState(page)).groups;
  const rgb = [[21, 128, 61], [79, 70, 229], [79, 70, 229]];
  const pixels = slots.map((slot, index) => ({ ...slot, rgb: rgb[index] }));
  expect((await matchingPixels(page, await page.screenshot(), pixels)).every(count => count > 100)).toBe(true);

  // This changes only :hover CSS and leaves the card and title boxes the same.
  await row.locator('h3 a').hover();
  await expect(row.locator('.hoverinfo')).toBeVisible();
  await expectLabel(0, null);
  await page.mouse.move(0, 0);
  await expectLabel(0, 'Completed');

  await row.evaluate(node => node.classList.add('no-gap'));
  await expectLabel(0, null);
  await row.evaluate(node => node.classList.remove('no-gap'));
  await expectLabel(0, 'Completed');
  await row.evaluate((node, { x, y }) => {
    const score = node.querySelector('.score')!.getBoundingClientRect();
    node.style.setProperty('--badge-x', `${x - score.x}px`);
    node.style.setProperty('--badge-y', `${y - score.y}px`);
    node.classList.add('with-score-decoration');
  }, slots[0]);
  await expectLabel(0, null);
  await row.evaluate(node => node.classList.remove('with-score-decoration'));
  await expectLabel(0, 'Completed');

  await row.evaluate((node, { x, y }) => {
    const score = node.querySelector('.score')!;
    const star = score.querySelector('.icon-score-star')!;
    const origin = score.getBoundingClientRect();
    const font = Number.parseFloat(getComputedStyle(star, '::before').fontSize);
    // The glyph allowance misses by 3px. Its 2px blur safety extent still reaches the badge.
    node.style.setProperty('--star-x', `${x + 28 + 2 * font + 3 - origin.left}px`);
    node.style.setProperty('--star-y', `${y - origin.top}px`);
    node.classList.add('crossing-shadow');
  }, slots[0]);
  await expectLabel(0, null);
  await row.evaluate(node => node.classList.remove('crossing-shadow'));
  await expectLabel(0, 'Completed');

  await row.evaluate(node => node.classList.add('unsupported-shadow'));
  await expectLabel(0, null);
  await row.evaluate(node => node.classList.remove('unsupported-shadow'));
  await expectLabel(0, 'Completed');

  await row.evaluate((node, parts) => parts.forEach((selector, index) => {
    node.querySelector(selector)!.addEventListener('click', event => {
      event.preventDefault();
      document.body.dataset.lastRankingClick = String(index);
    });
  }), selectors);
  for (const [index, selector] of selectors.entries()) {
    await row.locator(selector).click();
    await expect(page.locator('body')).toHaveAttribute('data-last-ranking-click', String(index));
  }
  await page.mouse.move(0, 0);
  await expectLabel(0, 'Completed');
  expect(await hitAndGeometry()).toEqual(baseline);
  expect((await marksState(page)).groups).toBe(groups);
  expect(fixture.requests).toHaveLength(requestCount);
  await enableMarks(worker, { enabled: false });
  await markCount(page).toBe(0);
  expect(await matchingPixels(page, await page.screenshot(), pixels)).toEqual([0, 0, 0]);
});

test('poster-only and title-only viewport edges recheck placement, motion and expiry', async ({ app }) => {
  const { page, worker, list, expectLabel } = app;
  await page.setViewportSize({ width: 390, height: 760 });
  await page.goto(`${list}?posters`);
  const poster = page.locator('#card-0 img');
  const box = (await poster.boundingBox())!;
  await page.locator('#cards').evaluate((grid, shift) => {
    grid.style.position = 'relative';
    grid.style.top = `${shift}px`;
  }, 710 - box.y);
  const posterTop = (await poster.boundingBox())!.y;
  expect((await page.locator('#card-0 h2').boundingBox())!.y).toBeGreaterThan(760);
  await enableMarks(worker);
  await expectLabel(0, 'Completed');
  await expect.poll(async () => (await marksState(page)).marks.find(mark => mark.card === 'card-0')?.y).toBe(posterTop + 6);
  await page.evaluate(top => window.scrollTo(0, top + 25), posterTop);
  await expectLabel(0, null);
  await page.evaluate(top => window.scrollTo(0, top - 10), posterTop);
  await expectLabel(0, 'Completed');

  await page.addStyleTag({ content: '@keyframes poster-move {to {transform:translateX(10px)}}' });
  await poster.evaluate(image => { image.style.animation = 'poster-move 1s linear infinite alternate'; });
  await expectLabel(0, null);
  await poster.evaluate(image => { image.style.animation = ''; });
  await expectLabel(0, 'Completed');
  await page.evaluate(() => document.dispatchEvent(new Event('test-list-marks-expire')));
  await markCount(page).toBe(0);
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
  await expectLabel('extra', null);
  await page.locator('#card-extra').scrollIntoViewIfNeeded();
  await expectLabel('extra', 'Completed');
  await page.locator('#card-extra').evaluate(node => node.remove());
  await expectLabel('extra', null);
  await page.locator('#card-0 h2').scrollIntoViewIfNeeded();
  await expectLabel(0, 'Episode 12');
  await page.locator('#card-0 h2').evaluate(title => { title.textContent = 'Four Digit Title'; });
  await expectLabel(0, 'Episode 9999');
  expect((await marksState(page)).marks.find(mark => mark.card === 'card-0')).toMatchObject({ width: 28, height: 16 });
  await page.evaluate(() => {
    history.pushState({}, '', '/list-marks.html?route=reused');
    document.querySelector('#card-0 h2')!.textContent = 'Homonym';
  });
  await expectLabel(1, 'Episode 12');
  await expectLabel(0, null);
});

test('account and switch clear marks and discard a delayed reply', async ({ app }) => {
  const { page, worker, list, fixture, expectLabel } = app;
  await enableMarks(worker);
  await page.goto(list);
  await expectLabel(0, 'Completed');
  fixture.hold = true;
  await worker.evaluate(() => chrome.storage.local.set({ 'list-marks': false }));
  await markCount(page).toBe(0);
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
  await markCount(page).toBe(1);
  await worker.evaluate(() => chrome.storage.local.remove('sync-account'));
  await markCount(page).toBe(0);
  await worker.evaluate(() => chrome.storage.local.set({ 'sync-account': { id: 953 } }));
  await expectLabel(6, 'Completed');
  fixture.user = null;
  await worker.evaluate(() => (globalThis as any).AniRekoTestHooks.expirePopupSession());
  await page.evaluate(() => document.dispatchEvent(new Event('test-list-marks-idle')));
  await markCount(page).toBe(0);
});

test('visible marks expire while revalidation is stalled and ignore the late cached reply', async ({ app }) => {
  const { page, worker, list, fixture, expectLabel } = app;
  await enableMarks(worker);
  await page.goto(list);
  await expectLabel(0, 'Completed');
  const deadline = (await marksState(page)).expiresAt;
  await page.evaluate(() => document.dispatchEvent(new Event('test-list-marks-idle')));
  await expect.poll(async () => (await marksState(page)).messages).toBe(2);
  expect((await marksState(page)).expiresAt).toBe(deadline);
  await page.locator('#card-1 h2').evaluate(node => { node.textContent = 'Four Digit Title'; });
  await expectLabel(1, 'Episode 9999');
  await page.locator('body').evaluate(node => node.setAttribute('data-test-hold-reply', 'yes'));
  await page.evaluate(() => document.dispatchEvent(new Event('test-list-marks-idle')));
  await expect(page.locator('body')).toHaveAttribute('data-test-reply-held', 'yes');
  await page.evaluate(() => document.dispatchEvent(new Event('test-list-marks-expire')));
  await markCount(page).toBe(0);
  await page.evaluate(() => {
    document.body.removeAttribute('data-test-hold-reply');
    document.dispatchEvent(new Event('test-list-marks-release'));
  });
  await expect(page.locator('body')).toHaveAttribute('data-test-reply-held', 'released');
  await markCount(page).toBe(0);
  await page.reload();
  await expectLabel(0, 'Completed');
  await page.evaluate(() => {
    document.dispatchEvent(new Event('test-list-marks-clock-past-deadline'));
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await markCount(page).toBe(0);
  expect(fixture.requests).toEqual([endpoint]);
});

test('a fully visible card loses its badge during translation and regains it on finish', async ({ app }) => {
  const { page, worker, list, expectLabel } = app;
  await enableMarks(worker);
  await page.addInitScript(() => document.addEventListener('DOMContentLoaded', () => {
    const style = document.createElement('style');
    style.textContent = '@keyframes slide-title { to { transform: translateX(66px); } }'
      + '.slide-from-start { animation: slide-title 1800ms linear; }'
      + '.slide-later { animation: slide-title 1800ms linear alternate infinite; }';
    document.head.append(style);
    document.querySelector('#card-1')?.classList.add('slide-from-start');
  }, { once: true }));
  await page.goto(list);
  await expectLabel(0, 'Completed');
  expect((await marksState(page)).marks.some(mark => mark.label === 'Episode 12')).toBe(false);
  await expectLabel(1, 'Episode 12');
  const card = page.locator('#card-0');
  const before = (await card.boundingBox())!;
  const badge = (await marksState(page)).marks.find(mark => mark.card === 'card-0')!;
  await card.evaluate(node => node.classList.add('slide-later'));
  await expect.poll(async () => (await card.boundingBox())!.x - before.x).toBeGreaterThan(36);
  expect((await card.boundingBox())!.width).toBeCloseTo(before.width, 1);
  expect((await marksState(page)).marks.some(mark => mark.y === badge.y && mark.x === badge.x)).toBe(false);
  await card.evaluate(node => node.classList.remove('slide-later'));
  await expectLabel(0, 'Completed');
});

test('resume replaces an idle probe and discards a reply already in flight', async ({ app }) => {
  const { page, worker, list, expectLabel } = app;
  await enableMarks(worker);
  await page.goto(list);
  await expectLabel(0, 'Completed');
  let before = (await marksState(page)).messages;
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await expect.poll(async () => (await marksState(page)).messages).toBe(before + 1);
  await expect.poll(async () => (await marksState(page)).hidden).toBe(false);
  before = (await marksState(page)).messages;
  await page.evaluate(() => {
    document.body.setAttribute('data-test-hold-reply', 'yes');
    document.dispatchEvent(new Event('test-list-marks-idle'));
  });
  await expect(page.locator('body')).toHaveAttribute('data-test-reply-held', 'yes');
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  expect((await marksState(page)).hidden).toBe(true);
  await page.evaluate(() => {
    document.body.removeAttribute('data-test-hold-reply');
    document.dispatchEvent(new Event('test-list-marks-release'));
  });
  await expect.poll(async () => (await marksState(page)).messages).toBe(before + 2);
  await expect.poll(async () => (await marksState(page)).hidden).toBe(false);
});

test('an expired successful reply gets one quick retry while worker backoff remains binding', async ({ app }) => {
  const { page, worker, list, expectLabel } = app;
  await enableMarks(worker);
  await page.goto(list);
  await expectLabel(0, 'Completed');
  const before = (await marksState(page)).messages;
  await page.evaluate(() => {
    document.body.dataset.testStaleReplies = '2';
    document.dispatchEvent(new Event('test-list-marks-idle'));
  });
  await expect.poll(async () => Number(await page.locator('body').getAttribute('data-test-stale-replies'))).toBe(0);
  await markCount(page).toBe(0);
  expect((await marksState(page)).messages).toBe(before + 2);
  await page.evaluate(() => {
    document.body.dataset.testBackoff = String(Date.now() + 70000);
    document.dispatchEvent(new Event('test-list-marks-minute'));
    document.dispatchEvent(new Event('test-list-marks-idle'));
  });
  await expect(page.locator('body')).toHaveAttribute('data-test-marks-reply', 'unavailable');
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await page.waitForTimeout(200);
  expect((await marksState(page)).messages).toBe(before + 3);
});

test('1000 cards bound mutations, idle revalidation and scroll', async ({ app }, info) => {
  const { page, worker, list, fixture, expectLabel } = app;
  await page.addInitScript(() => {
    const tasks: number[] = [];
    (globalThis as any).listMarksTasks = tasks;
    new PerformanceObserver(entries => tasks.push(...entries.getEntries().map(entry => entry.duration)))
      .observe({ type: 'longtask', buffered: true });
  });
  await enableMarks(worker);
  const start = performance.now();
  await page.goto(`${list}?large=1`);
  await expectLabel(0, 'Completed');
  const firstMarkMs = Math.round(performance.now() - start);
  await expect(page.locator('body')).toHaveAttribute('data-test-walk-nodes', '2000');
  const scanMs = Math.round(performance.now() - start);
  expect(await page.locator('.card').count()).toBe(1000);
  const initial = await marksState(page);
  await page.evaluate(async () => {
    const noise = document.createElement('div');
    document.querySelector('#card-0')!.append(noise);
    const parts = Array.from({ length: 20 }, () => {
      const span = document.createElement('span');
      const text = document.createTextNode(' ');
      span.append(text);
      noise.append(span);
      return text;
    });
    for (let frame = 0; frame < 60; frame++) {
      await new Promise(requestAnimationFrame);
      for (const node of parts) node.data = frame % 2 ? ' ' : '  ';
    }
  });
  await expect(page.locator('body')).toHaveAttribute('data-test-full-walks', '1');
  await expect(page.locator('body')).toHaveAttribute('data-test-walk-nodes', '2000');
  const noise = await marksState(page);
  expect(noise.groups).toBe(initial.groups);
  expect(noise.textWalks - initial.textWalks).toBeLessThan(120);
  const sessions = fixture.sessionRequests;
  await worker.evaluate(() => (globalThis as any).AniRekoTestHooks.expirePopupSession());
  await page.evaluate(() => document.dispatchEvent(new Event('test-list-marks-idle')));
  await expect.poll(async () => (await marksState(page)).groups).toBe(noise.groups + 1);
  await expect.poll(() => fixture.sessionRequests).toBe(sessions + 1);
  expect(fixture.requests).toEqual([endpoint]);
  const idle = await marksState(page);
  expect(idle.textWalks - noise.textWalks).toBeLessThan(5);
  const slowScroll = await page.evaluate(async () => {
    let missing = 0;
    for (let i = 0; i < 30; i++) {
      window.scrollTo(0, i * 3);
      await new Promise(requestAnimationFrame);
      document.dispatchEvent(new Event('test-list-marks-read'));
      const state = JSON.parse(document.documentElement.dataset.testMarksState!);
      if (state.hidden || !state.marks.some((mark: { card: string }) => mark.card === 'card-15')) missing++;
    }
    return missing;
  });
  expect(slowScroll).toBe(0);
  await page.locator('#card-650').scrollIntoViewIfNeeded();
  await expectLabel(650, 'Completed');
  await expectLabel(0, null);
  const scroll = await marksState(page);
  expect(scroll.full).toBe(1);
  expect(scroll.groups - idle.groups).toBeLessThan(100);
  const longTasks = await page.evaluate(() => (globalThis as any).listMarksTasks);
  console.log(JSON.stringify({ cards: 1000, firstMarkMs, scanMs, marked: initial.marks.length,
    noisyFrames: 60, noiseGroups: noise.groups - initial.groups, noiseTextWalks: noise.textWalks - initial.textWalks,
    noiseGeometry: noise.geometryReads - initial.geometryReads, idleGroups: idle.groups - noise.groups,
    idleTextWalks: idle.textWalks - noise.textWalks, scrollGroups: scroll.groups - idle.groups,
    scrollGeometry: scroll.geometryReads - idle.geometryReads, fullWalks: scroll.full, slowScrollMissing: slowScroll, longTasks }));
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
  await markCount(page).toBe(0);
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
