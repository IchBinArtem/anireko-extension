import { test as baseTest, expect, chromium, type BrowserContext, type Page, type Worker } from '@playwright/test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const sourceExtensionPath = process.env.ANIREKO_EXTENSION_TEST_SOURCE
  ? path.resolve(process.env.ANIREKO_EXTENSION_TEST_SOURCE)
  : path.resolve(__dirname, '../../../extension');
const fixturePort = Number(process.env.ANIREKO_EXTENSION_FIXTURE_PORT || 4187);
const apiBase = `http://127.0.0.1:${fixturePort}`;
const siteBase = `http://127.0.0.2:${fixturePort}`;
const playerBase = `http://localhost:${fixturePort}`;

let context: BrowserContext;
let worker: Worker;
let extensionId: string;
let userDataDir: string;
let testRootDir: string;
let extensionPath: string;

async function cleanupExtensionFixture(
  close: () => Promise<void>,
  roots: [string | undefined, string][],
  remove: (root: string) => void = (root) => fs.rmSync(root, { recursive: true, force: true })
): Promise<unknown[]> {
  const errors: unknown[] = [];
  try { await close(); } catch (error) { errors.push(error); }
  for (const [root, prefix] of roots) {
    if (!root) continue;
    try {
      const resolved = path.resolve(root);
      if (path.dirname(resolved) !== path.resolve(os.tmpdir()) || !path.basename(resolved).startsWith(prefix)
        || (fs.existsSync(resolved) && fs.lstatSync(resolved).isSymbolicLink())) {
        throw new Error('unsafe_extension_fixture_cleanup_target');
      }
      remove(resolved);
    } catch (error) { errors.push(error); }
  }
  return errors;
}

const test = baseTest.extend<{}, { extensionLifecycle: void }>({
  // Browser startup, consent and teardown have a separate budget from test assertions.
  extensionLifecycle: [async ({}, use) => {
    let setupError: unknown;
    try {
      await setupExtension();
      await use();
    } catch (error) {
      setupError = error;
      throw error;
    } finally {
      const errors = await cleanupExtensionFixture(() => context?.close() ?? Promise.resolve(),
        [[userDataDir, 'anireko-extension-e2e-'], [testRootDir, 'anireko-extension-build-']]);
      if (errors.length && setupError !== undefined) console.error('secondary extension fixture cleanup failures', errors);
      else if (errors.length) throw new AggregateError(errors, 'extension fixture cleanup failed');
    }
  }, { scope: 'worker', auto: true, timeout: 90_000 }],
});

test('extension fixture cleanup attempts all owned roots and preserves foreign state', async () => {
  const first = fs.mkdtempSync(path.join(os.tmpdir(), 'anireko-extension-e2e-'));
  const second = fs.mkdtempSync(path.join(os.tmpdir(), 'anireko-extension-build-'));
  const foreign = fs.mkdtempSync(path.join(os.tmpdir(), 'anireko-foreign-fixture-'));
  fs.writeFileSync(path.join(foreign, 'sentinel'), 'preserve');
  try {
    const attempted: string[] = [];
    const errors = await cleanupExtensionFixture(async () => { throw new Error('close failure'); },
      [[first, 'anireko-extension-e2e-'], [second, 'anireko-extension-build-'], [foreign, 'anireko-extension-e2e-']],
      (root) => { attempted.push(root); if (root === first) throw new Error('first delete failure'); fs.rmSync(root, { recursive: true }); });
    expect(errors).toHaveLength(3);
    expect(attempted).toEqual([first, second]);
    expect(fs.existsSync(first)).toBe(true);
    expect(fs.existsSync(second)).toBe(false);
    expect(fs.readFileSync(path.join(foreign, 'sentinel'), 'utf8')).toBe('preserve');
    // Partial setup: no browser/profile yet, but an exact build directory exists.
    const partial = await cleanupExtensionFixture(async () => {}, [[undefined, 'anireko-extension-e2e-'], [first, 'anireko-extension-e2e-']]);
    expect(partial).toEqual([]);
    expect(fs.existsSync(first)).toBe(false);
  } finally {
    for (const root of [first, second, foreign]) fs.rmSync(root, { recursive: true, force: true });
  }
});

async function setSyntheticPlayback(
  frame: ReturnType<Page['frameLocator']>,
  selector: string,
  // `exact` corrects even a few frames of drift, at the cost of a seek event after the pause.
  state: { currentTime: number; paused: boolean; exact?: boolean }
) {
  await frame.locator(selector).evaluate((video, next) => {
    return new Promise<void>((resolve, reject) => {
      const media = video as HTMLVideoElement;
      const run = async () => {
        try {
          media.muted = true;
          if (!next.paused) await media.play();
          else media.pause();
          if (Math.abs(media.currentTime - next.currentTime) > (next.exact ? 0 : 0.05)) {
            await new Promise<void>((seeked) => {
              media.addEventListener('seeked', () => seeked(), { once: true });
              media.currentTime = next.currentTime;
            });
          }
          media.dispatchEvent(new Event('timeupdate'));
          resolve();
        } catch (error) {
          reject(error);
        }
      };
      if (media.readyState >= HTMLMediaElement.HAVE_METADATA) void run();
      else media.addEventListener('loadedmetadata', () => void run(), { once: true });
    });
  }, state);
}

async function extensionTabId(urlPattern: string): Promise<number> {
  return worker.evaluate(async (pattern) => {
    const [tab] = await chrome.tabs.query({ url: pattern });
    if (tab?.id == null) throw new Error(`Extension test tab not found: ${pattern}`);
    return tab.id;
  }, urlPattern);
}

const POPUP_LAYOUT_KEY = 'anireko-popup-layout';

async function openPopup(tabId: number, origin = siteBase, fixedTime?: Date): Promise<Page> {
  const popup = await context.newPage();
  if (fixedTime) {
    // Playwright Clock applies to the whole context, including later tests.
    await popup.addInitScript((timestamp) => {
      Date = new Proxy(Date, {
        construct(target, args, newTarget) {
          return Reflect.construct(target, args.length ? args : [timestamp], newTarget);
        },
        apply(target) {
          return new target(timestamp).toString();
        },
        get(target, key, receiver) {
          return key === 'now' ? () => timestamp : Reflect.get(target, key, receiver);
        },
      });
    }, fixedTime.getTime());
  }
  await popup.goto(`chrome-extension://${extensionId}/popup.html?tabId=${tabId}&testOrigin=${encodeURIComponent(origin)}`);
  return popup;
}

async function openSettings(popup: Page) {
  const toggle = popup.locator('#settings-toggle');
  if (await toggle.getAttribute('aria-expanded') === 'false') await toggle.click();
}

// Chrome sizes an action popup to its page: the window starts tiny and grows
// to the document's preferred size (at most 800x600). A test must never hand
// the popup a ready-made width, or a collapsing layout goes unnoticed.
const POPUP_WIDTH = 390;
async function fitPopup(popup: Page, height = 600) {
  await popup.setViewportSize({ width: 25, height: 25 });
  const width = await popup.evaluate(() => Math.ceil(document.documentElement.scrollWidth));
  await popup.setViewportSize({ width, height });
  return width;
}

async function storedTabState(tabId: number) {
  return worker.evaluate(async (key) => (await chrome.storage.session.get(key))[key], `tab:${tabId}`);
}

declare const stateByTab: Record<string, { player?: { episode: number; currentTime: number; reason: string } }>;
declare const sessionInfoCache: { payload?: { user?: unknown } } | null;
declare const sessionInfoInFlight: Promise<unknown> | null;
declare const sessionInfoExpiresAt: number;
declare const SESSION_INFO_TTL_MS: number;

// A playing video moves on before its state is read, so allow about 1.5 s of the
// 310 s fixture. A paused or frozen video must match exactly.
async function waitForPlayerProgress(tabId: number, expectedProgress: number, { playing = false } = {}) {
  await expect.poll(async () => {
    const state = await storedTabState(tabId);
    return state?.player?.progress ?? null;
  }).toBeCloseTo(expectedProgress, playing ? 2 : 4);
}

async function waitForDetectorReady(tabId: number) {
  await expect.poll(async () => {
    const state = await storedTabState(tabId);
    return Object.keys(state?.players || {}).length;
  }, { timeout: 20_000 }).toBeGreaterThan(0);
}

async function setupExtension() {
  expect(fs.existsSync(path.join(sourceExtensionPath, 'manifest.json'))).toBe(true);
  testRootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'anireko-extension-build-'));
  extensionPath = path.join(testRootDir, 'extension');
  fs.cpSync(sourceExtensionPath, extensionPath, { recursive: true });
  const testManifestPath = path.join(extensionPath, 'manifest.json');
  const testManifest = JSON.parse(fs.readFileSync(testManifestPath, 'utf8'));
  testManifest.host_permissions = [...new Set([
    ...testManifest.host_permissions,
    `${apiBase}/*`, `${siteBase}/*`, `${playerBase}/*`, '<all_urls>',
  ])];
  fs.writeFileSync(testManifestPath, `${JSON.stringify(testManifest, null, 2)}\n`, 'utf8');
  fs.writeFileSync(path.join(extensionPath, 'lib', 'runtime-config.js'), `
(function initRuntimeConfig(global) {
  global.AniRekoRuntimeConfig = Object.freeze({
    apiBase: '${apiBase}',
    testMode: true,
  });
})(typeof globalThis !== 'undefined' ? globalThis : self);
`, 'utf8');
  userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'anireko-extension-e2e-'));
  context = await chromium.launchPersistentContext(userDataDir, {
    channel: 'chromium',
    headless: true,
    locale: 'ru-RU',
    args: [
      '--lang=ru',
      '--enable-unsafe-extension-debugging',
      `--disable-extensions-except=${extensionPath}`,
      `--load-extension=${extensionPath}`,
    ],
  });
  worker = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker');
  extensionId = new URL(worker.url()).host;
  const setupPopup = await context.newPage();
  await setupPopup.goto(`chrome-extension://${extensionId}/popup.html`);
  await expect(setupPopup.locator('.brand-mark')).toHaveAttribute('src', 'brand-mark.svg');
  await expect(setupPopup.locator('.brand-mark')).toBeVisible();
  await expect.poll(() => setupPopup.locator('.brand-mark').evaluate((image: HTMLImageElement) => ({
    complete: image.complete,
    width: image.naturalWidth,
    height: image.naturalHeight,
  }))).toEqual({ complete: true, width: 64, height: 64 });
  await expect(setupPopup.locator('#privacy-disclosure')).toBeVisible();
  // The consent question is the only content until it is answered.
  await expect(setupPopup.locator('#anime-check')).toBeHidden();
  await expect(setupPopup.locator('#stats-card')).toBeHidden();
  await expect(setupPopup.locator('#settings-toggle')).toBeHidden();
  await setupPopup.screenshot({ path: path.join(__dirname, '..', 'test-results', 'screens', 'consent-only-ru.png') });
  // Keep the calendar open for the activity assertions. The legacy settings
  // preference also exercises startup from a profile that previously saved it.
  await setupPopup.evaluate(key => localStorage.setItem(key,
    JSON.stringify({ activity: true, settings: true, syncPromptAnswered: true })), POPUP_LAYOUT_KEY);
  await setupPopup.locator('#privacy-accept').click();
  await expect.poll(() => worker.evaluate(async () => {
    const stored = await chrome.storage.local.get('privacy-consent');
    return Number(stored['privacy-consent']?.acceptedAt || 0);
  })).toBeGreaterThan(0);
  // One button turns on statistics too. The tests below start with them off.
  await worker.evaluate(async () => {
    const { 'privacy-consent': consent } = await chrome.storage.local.get('privacy-consent');
    if (consent.diagnostics !== true) throw new Error('statistics were not turned on');
    await chrome.storage.local.set({ 'privacy-consent': { ...consent, diagnostics: false } });
  });
  await setupPopup.close();
  const setupPage = await context.newPage();
  await setupPage.goto(`${siteBase}/anime.html`);
  const setupTabId = await extensionTabId(`${siteBase}/anime.html`);
  await expect.poll(async () => (await storedTabState(setupTabId))?.match?.status ?? null).toBe('ok');
  await setupPage.close();
}

test.beforeEach(async () => {
  await worker.evaluate(async () => {
    const hooks = (globalThis as any).AniRekoTestHooks;
    // Drain writes from the preceding test before resetting the fake server.
    await hooks.resetLocalStorage();
    hooks.resetVolatileCaches();
    await fetch((globalThis as any).AniRekoRuntimeConfig.apiBase + '/__test/reset');
  });
});

async function popupReadGate(kind: 'session' | 'history' | 'taste', query = '') {
  const gate = await worker.evaluate(async ({ kind, query }) => {
    const response = await fetch((globalThis as any).AniRekoRuntimeConfig.apiBase
      + '/__test/popup-read-gate?kind=' + kind + query);
    return response.json();
  }, { kind, query });
  if (kind === 'session' && /(?:hold=1|status=503)/u.test(query)) {
    await worker.evaluate(() => (globalThis as any).AniRekoTestHooks.expirePopupSession());
  }
  if (kind === 'history' && query.includes('hold=1')) {
    await worker.evaluate(async () => {
      const entries = await chrome.storage.local.get(null);
      for (const [key, value] of Object.entries(entries)) {
        if (key.startsWith('popup-history:')) await chrome.storage.local.set({ [key]: { ...value, fetchedAt: 0 } });
      }
    });
  }
  return gate;
}

async function localPopupPage(accountName = 'TestUser', cycleScenario = '', primePlayback = true, animePath = '/anime.html') {
  await worker.evaluate(async ({ name, scenario }) => {
    const base = (globalThis as any).AniRekoRuntimeConfig.apiBase;
    await fetch(base + '/__test/session?on=1&user=18&name=' + encodeURIComponent(name));
    await fetch(base + '/__test/cycle-history' + scenario);
  }, { name: accountName, scenario: cycleScenario });
  const page = await context.newPage();
  const url = siteBase + animePath;
  await page.goto(url);
  const tabId = await extensionTabId(url);
  await waitForDetectorReady(tabId);
  await expect.poll(async () => (await storedTabState(tabId))?.match?.status).toBe('ok');
  if (primePlayback) {
    await setSyntheticPlayback(page.frameLocator('#main-player'), '#main-video', { currentTime: 1, paused: false });
    await expect.poll(async () => (await storedTabState(tabId))?.player?.playing).toBe(true);
    await setSyntheticPlayback(page.frameLocator('#main-player'), '#main-video', { currentTime: 1, paused: true });
    await expect.poll(async () => (await storedTabState(tabId))?.player).toMatchObject({
      playbackStarted: true, playing: false,
    });
    // Drain this pause before enabling sync so it cannot populate the history cache.
    await worker.evaluate(id => (globalThis as any).AniRekoTestHooks.waitForTabWork(id), tabId);
  }
  await worker.evaluate(async () => {
    await chrome.storage.local.set({ 'auto-mark': true, 'sync-account': { id: 18, name: 'TestUser' } });
    const now = new Date();
    const key = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
    await (globalThis as any).AniRekoTestHooks.seedLocalHistory({ records: {}, days: {
      [key]: { watchedSeconds: 600, episodeKeys: ['local::2'] },
    } });
  });
  return { page, tabId };
}

test('a paused anime does not poll session or taste over ten idle minutes', async () => {
  const { page, tabId } = await localPopupPage();
  try {
    await expect.poll(async () => (await storedTabState(tabId))?.taste?.status).toBeTruthy();
    const before = [(await popupReadGate('session')).reads, (await popupReadGate('taste')).reads];
    await worker.evaluate(() => {
      const savedNow = Date.now;
      const state = { offset: 0, restore() { Date.now = savedNow; } };
      (globalThis as any).idleTasteTest = state;
      Date.now = () => savedNow() + state.offset;
    });
    const snapshot = await storedTabState(tabId);
    await worker.evaluate(async ({ id, state }) => {
      const { updateTabState, captureLocalWrite } = globalThis as any;
      for (let minute = 1; minute <= 10; minute++) {
        (globalThis as any).idleTasteTest.offset = minute * 60_001;
        await updateTabState({ type: 'frame-visibility', frames: state.frames || [] },
          { tab: { id }, documentId: state.topDocumentId, frameId: 0 },
          { topFrame: true, documentId: state.topDocumentId,
            documentToken: state.navigationToken, documentUrl: state.pageUrl }, captureLocalWrite());
      }
    }, { id: tabId, state: snapshot });
    expect([(await popupReadGate('session')).reads, (await popupReadGate('taste')).reads]).toEqual(before);
  } finally {
    await worker.evaluate(() => (globalThis as any).idleTasteTest?.restore());
    await page.close();
  }
});

for (const source of ['browser', 'account'] as const) {
  test(`resume missing: ${source} point on AnimeVost without an episode or player`, async () => {
    const title = 'Волшебник ледяного клинка правит миром 2';
    await fetch(apiBase + '/__test/session?on=1&user=18&name=TestUser');
    await fetch(apiBase + '/__test/cycle-history?adopt=1');
    const response = await fetch(apiBase + '/api/extension/history.php?expected_user_id=18&anime_id=4242');
    expect(response.ok).toBe(true);
    const snapshot = await response.json();
    if (source === 'account') {
      const origin = { history_id: snapshot.primary_history_id, anime_id: 4242, state: snapshot.start_state };
      snapshot.origins = [origin];
      snapshot.page = { ...snapshot.page, has_more: true, origins_total: 2,
        next: { after_origin: { history_id: origin.history_id, anime_id: origin.anime_id } } };
    }
    await worker.evaluate(async ({ snapshot, title, source }) => {
      await chrome.storage.local.set({
        'auto-mark': true, 'sync-account': { id: 18, name: 'TestUser' },
        'popup-history:18:4242': { fetchedAt: Date.now(), snapshot },
        'resume-bulk': { userId: 18, fetchedAt: Date.now(), byAnime: source === 'account' ? {
          '4242': { episode: 9, position_sec: 217, duration_sec: 1440, voice: 'AnimeVost', watched_at: '2026-12-04T12:00:00Z' },
        } : {} },
      });
      await (globalThis as any).AniRekoTestHooks.seedLocalHistory({ days: {}, records: source === 'browser' ? {
        [title + '::9']: { animeId: 4242, episode: 9, position: 217, duration: 1440,
          voice: 'AnimeVost', watchedSeconds: 120, lastWatchedAt: Date.parse('2026-12-04T12:00:00Z') },
      } : {} });
    }, { snapshot, title, source });
    const page = await context.newPage();
    let popup: Page | undefined;
    try {
      await page.goto(siteBase + '/resume-missing-anime.html', { waitUntil: 'domcontentloaded' });
      const tabId = await extensionTabId(siteBase + '/resume-missing-anime.html');
      await expect.poll(async () => (await storedTabState(tabId))?.match?.status).toBe('ok');
      await expect(page.locator('[data-anireko-resume-hint]')).toBeAttached();
      await expect.poll(async () => (await storedTabState(tabId))?.resumeAtOpen).toMatchObject({
        animeId: 4242, episode: 9, position: 217, voice: 'AnimeVost', at: Date.parse('2026-12-04T12:00:00Z'),
      });
      await expect.poll(async () => (await storedTabState(tabId))?.taste?.status).toBeTruthy();
      const requestCounts = async () => Promise.all([
        ...(['history', 'session', 'taste'] as const).map(async kind => (await popupReadGate(kind)).reads),
        fetch(apiBase + '/__test/progress-read-count').then(response => response.json()),
      ]);
      const before = await requestCounts();
      popup = await openPopup(tabId, siteBase, new Date('2026-12-11T12:00:00Z'));
      await expect(popup.locator('#episode')).toHaveText('Серия не определена');
      await expect(popup.getByText('Плеер пока не найден', { exact: true })).toBeVisible();
      const resume = popup.locator('#resume');
      await expect(resume).toHaveText(/Серия 9 · 3:37.*AnimeVost.*04\.12\.2026/);
      if (source === 'browser') await expect(resume).toContainText('Из этого браузера');
      else await expect(resume).not.toContainText('Из этого браузера');
      await expect(popup.locator('#resume-row')).toBeVisible();
      expect(await requestCounts()).toEqual(before);
      await popup.setViewportSize({ width: 390, height: 800 });
      await popup.screenshot({ path: path.resolve(__dirname, `../test-results/viewing-matrix/resume-missing-${source}.png`) });
    } finally { await popup?.close(); await page.close(); }
  });
}

test('opening a popup again reuses the saved history and session', async () => {
  const { page, tabId } = await localPopupPage('TestUser', '?resume=active');
  let popup: Page | undefined;
  try {
    popup = await openPopup(tabId);
    await expect(popup.locator('#resume')).toContainText('22:51 Dream Cast');
    const historyReads = (await popupReadGate('history')).reads;
    const sessionReads = (await popupReadGate('session')).reads;
    expect(historyReads).toBe(1);
    await popup.close();
    popup = await openPopup(tabId);
    await expect(popup.locator('#resume')).toContainText('22:51 Dream Cast');
    expect((await popupReadGate('history')).reads).toBe(historyReads);
    expect((await popupReadGate('session')).reads).toBe(sessionReads);
    await openSettings(popup);
    await popup.locator('#resume-sync').click();
    await expect.poll(async () => (await popupReadGate('history')).reads).toBe(historyReads + 1);
    await expect(popup.locator('#resume')).toContainText('22:51 Dream Cast');
    await runCycleFixture(popup, tabId, 'pause');
    await expect.poll(async () => (await popupReadGate('history')).reads).toBe(historyReads + 2);
    await popup.close();
    popup = await openPopup(tabId);
    await expect(popup.locator('#watch-current')).toContainText('Просмотр на паузе');
    expect((await popupReadGate('history')).reads).toBe(historyReads + 2);
  } finally { await popup?.close(); await page.close(); }
});

test('popup renders local resume and calendar when account and history are unavailable', async () => {
  const { page, tabId } = await localPopupPage();
  let popup: Page | undefined;
  try {
    await worker.evaluate(async () => {
      await (globalThis as any).AniRekoTestHooks.seedLocalHistory({
        days: {}, records: { 'расхититель гробниц::7': {
          animeId: 4242, episode: 7, position: 780, duration: 1440, watchedSeconds: 700,
          lastWatchedAt: Date.now() - 60000,
        } },
      });
    });
    await popupReadGate('session', '&status=503');
    await popupReadGate('history', '&status=503');
    popup = await openPopup(tabId);
    await expect(popup.locator('#anime-check')).toHaveClass(/success/);
    await expect(popup.locator('#resume')).toContainText('Серия 7 · 13:00');
    await expect(popup.locator('#week-chart .activity-cell')).toHaveCount(84);
  } finally { await popup?.close(); await page.close(); }
});



test('insecure HTTP accepts the current resume route and discards a delayed SPA hint', async () => {
  const origin = 'http://anime-route.test';
  const page = await context.newPage();
  await page.route(origin + '/**', route => route.fulfill({
    contentType: 'text/html',
    body: '<!doctype html><title>Local anime</title><main><h1>Local anime</h1></main>',
  }));
  try {
    await page.goto(origin + '/first');
    expect(await page.evaluate(() => ({ secure: isSecureContext, subtle: Boolean(crypto.subtle) })))
      .toEqual({ secure: false, subtle: false });
    const tabId = await extensionTabId(origin + '/first');
    const status = () => worker.evaluate(id =>
      chrome.tabs.sendMessage(id, { type: 'anireko-detector-status' }, { frameId: 0 }), tabId);
    const toast = page.locator('[data-anireko-resume-hint]');
    const show = (route: { documentToken: string; resumeRoute: number }) => worker.evaluate(({ id, route }) =>
      chrome.tabs.sendMessage(id, {
        type: 'anireko-resume-hint', documentToken: route.documentToken, resumeRoute: route.resumeRoute,
        position: 240, accountBacked: false,
      }, { frameId: 0 }), { id: tabId, route });

    await expect.poll(async () => (await status().catch(() => null))?.ok).toBe(true);
    const first = await status();
    expect(Number.isSafeInteger(first.resumeRoute)).toBe(true);
    // Playwright normally emulates focus even for a background target.
    const session = await context.newCDPSession(page);
    await session.send('Emulation.setFocusEmulationEnabled', { enabled: false });
    const other = await context.newPage();
    try {
      await other.bringToFront();
      await expect.poll(() => page.evaluate(() => document.hasFocus())).toBe(false);
      await show(first);
      await expect(toast).toHaveCount(0);
      await page.bringToFront();
      await expect(toast).toBeVisible();
      await other.bringToFront();
      await expect(toast).toHaveCount(0);
      await page.bringToFront();
      await expect(toast).toBeVisible();
    } finally { await other.close(); await session.detach(); }
    await page.evaluate(() => history.pushState({}, '', '/second'));
    const second = await status();
    expect(second.documentToken).toBe(first.documentToken);
    expect(second.resumeRoute).not.toBe(first.resumeRoute);
    await expect(toast).toHaveCount(0);
    await show(first);
    await expect(toast).toHaveCount(0);
    await show(second);
    await expect(toast).toHaveCount(1);
  } finally { await page.close(); }
});

test('disabling sync keeps both popups signed in and allows local writes and re-enabling', async () => {
  const { page, tabId } = await localPopupPage('TestUser', '', false);
  let first: Page | undefined, second: Page | undefined;
  try {
    first = await openPopup(tabId);
    second = await openPopup(tabId);
    const setting = (popup: Page) => popup.locator('#auto-mark');
    for (const popup of [first, second]) {
      await expect(popup.locator('#account-chip-name')).toHaveText('TestUser');
      await popup.locator('#settings-toggle').click();
      await expect(setting(popup)).toBeChecked();
    }

    await setting(first).uncheck();
    for (const popup of [first, second]) {
      await expect(setting(popup)).not.toBeChecked();
      await expect(setting(popup)).toBeEnabled();
      await expect(popup.locator('#account-chip-name')).toHaveText('TestUser');
      await expect(popup.locator('#header-login')).toBeHidden();
    }

    const hints = first.locator('#resume-hint-setting');
    await hints.uncheck();
    await expect.poll(() => worker.evaluate(async () =>
      (await chrome.storage.local.get('resume-hint'))['resume-hint'])).toBe(false);
    await hints.check();
    await expect.poll(() => worker.evaluate(async () =>
      (await chrome.storage.local.get('resume-hint'))['resume-hint'])).toBe(true);
    // Enabling reloads the popup, so check() could read the switch halfway through.
    await Promise.all([second.waitForEvent('domcontentloaded'), setting(second).click()]);
    await expect.poll(() => worker.evaluate(async () => {
      const current = await chrome.storage.local.get(['auto-mark', 'sync-account']);
      return { enabled: current['auto-mark'], userId: current['sync-account']?.id };
    })).toEqual({ enabled: true, userId: 18 });
    await expect(setting(second)).toBeChecked({ timeout: 15_000 });
  } finally { await first?.close(); await second?.close(); await page.close(); }
});

test('history 401 retires a restored account and keeps the browser resume in the popup', async () => {
  const { page, tabId } = await localPopupPage('TestUser', '', false);
  let popup: Page | undefined;
  try {
    await worker.evaluate(async () => {
      const hooks = (globalThis as any).AniRekoTestHooks;
      hooks.resetVolatileCaches();
      await chrome.storage.session.set({ 'popup-session-info-v1': {
        user: { id: 18, name: 'TestUser' }, fetchedAt: Date.now(),
      } });
      await chrome.storage.local.set({ 'resume-bulk': { userId: 18, fetchedAt: Date.now(), byAnime: {
        4242: { episode: 9, position_sec: 1500, duration_sec: 1800, voice: 'Account A voice',
          watched_at: new Date().toISOString() },
      } } });
      await hooks.seedLocalHistory({ days: {}, records: { 'расхититель гробниц::7': {
        animeId: 4242, episode: 7, position: 780, duration: 1440, watchedSeconds: 700,
        lastWatchedAt: Date.now() - 60000,
      } } });
    });
    await fetch(apiBase + '/__test/session?on=0');
    const before = await popupReadGate('history', '&status=401');
    popup = await openPopup(tabId);
    await expect.poll(async () => (await popupReadGate('history')).reads).toBeGreaterThan(before.reads);
    await expect.poll(() => worker.evaluate(async () =>
      Boolean((await chrome.storage.session.get('popup-session-info-v1'))['popup-session-info-v1']))).toBe(false);
    await expect(popup.locator('#resume')).toContainText('Серия 7 · 13:00');
    await expect(popup.locator('#resume')).not.toContainText('Account A voice');
    await expect(popup.locator('#resume-sync')).toBeDisabled();
    await expect(popup.locator('#header-login')).toBeVisible();

    await popup.locator('#settings-toggle').click();
    const hints = popup.locator('#resume-hint-setting');
    await hints.uncheck();
    await expect.poll(() => worker.evaluate(async () =>
      (await chrome.storage.local.get('resume-hint'))['resume-hint'])).toBe(false);
    await hints.check();
    await expect.poll(() => worker.evaluate(async () =>
      (await chrome.storage.local.get('resume-hint'))['resume-hint'])).toBe(true);

    const sessions = (await popupReadGate('session')).reads;
    await fetch(apiBase + '/__test/session?on=1&user=953&name=Replacement');
    await popup.close();
    // The worker keeps a signed-out answer for five seconds before asking the site again.
    await expect.poll(() => worker.evaluate(() => !sessionInfoInFlight && (Boolean(sessionInfoCache?.payload?.user)
      || Date.now() >= sessionInfoExpiresAt - SESSION_INFO_TTL_MS + 5_000)),
    { timeout: 15_000, intervals: [100, 250] }).toBe(true);
    popup = await openPopup(tabId);
    await expect(popup.locator('#account-label')).toContainText('Replacement');
    await expect(popup.locator('#header-login')).toBeHidden();
    await expect(popup.locator('#resume-sync')).toBeDisabled();
    expect((await popupReadGate('session')).reads).toBeGreaterThan(sessions);
  } finally { await popup?.close(); await page.close(); }
});


for (const scenario of ['manual', 'active', 'expired', '503', 'disconnect'] as const) {
  test(`popup replaces a stale episode with completed site history (${scenario})`, async ({}, testInfo) => {
    const offline = scenario === '503' || scenario === 'disconnect';
    // The local-only label requires a browser observation without matching cached account progress.
    const { page, tabId } = await localPopupPage('TestUser', offline ? '?empty=1' : '?empty=1&legacyResume=1', false);
    let popup: Page | undefined;
    try {
      await worker.evaluate(async () => {
        await chrome.storage.local.set({ 'legacy-progress-sync-v1': { animeIds: [4242] } });
        await (globalThis as any).AniRekoTestHooks.seedLocalHistory({ days: {}, records: {
          'local::7': { animeId: 4242, episode: 7, position: 1423, duration: 1500,
            voice: 'AnimeVost', watchedSeconds: 700, lastWatchedAt: Date.parse('2026-11-08T12:00:00Z') },
        } });
      });
      popup = await openPopup(tabId);
      await expect(popup.locator('#resume')).toContainText('Серия 7 · 23:43');
      await expect.poll(async () => (await popupReadGate('history')).reads).toBe(1);
      await popup.close();
      const serverResume = scenario === 'active' ? 'active&updatedAt=2026-11-29T12:00:00Z' : 'completed';
      await fetch(apiBase + '/__test/cycle-history?adopt=1&episode=10&resume=' + serverResume);
      if (scenario === 'expired') {
        await worker.evaluate(async () => {
          const key = 'popup-history:18:4242';
          const saved = (await chrome.storage.local.get(key))[key];
          await chrome.storage.local.set({ [key]: { ...saved, fetchedAt: Date.now() - 25 * 60 * 60_000 } });
        });
      }
      popup = await openPopup(tabId);
      await popup.setViewportSize({ width: 390, height: 800 });
      if (scenario !== 'expired') {
        await expect(popup.locator('#resume')).toContainText('Серия 7 · 23:43');
        expect((await popupReadGate('history')).reads).toBe(1);
        if (offline) await popupReadGate('history', scenario === '503' ? '&status=503' : '&status=0');
        await openSettings(popup);
        await popup.locator('#resume-sync').click();
        await expect(popup.locator('#resume-sync')).toBeDisabled();
      }
      // Disabling the button only starts the refresh. The local resume may
      // already be rendered before the history request reaches the server.
      await expect.poll(async () => (await popupReadGate('history')).reads).toBe(2);
      if (offline) {
        await expect(popup.locator('#resume')).toContainText('Серия 7 · 23:43');
        await expect(popup.locator('#resume')).toContainText('Из этого браузера');
      } else {
        await expect(popup.locator('#resume')).toContainText(scenario === 'active' ? 'Серия 10 · 22:51' : 'Серия 10 · 25:00');
      }
      expect((await popupReadGate('history')).reads).toBe(2);
      expect((await (await fetch(apiBase + '/__test/cycle-history')).json()).posts).toHaveLength(0);
      await popup.locator('#anime-fields').screenshot({
        path: testInfo.outputPath('viewing-matrix', `stale-resume-${scenario}.png`),
      });
      if (scenario === 'manual') {
        await popup.close();
        popup = await openPopup(tabId);
        await openSettings(popup);
        await expect(popup.locator('#resume-sync')).toBeDisabled();
        await expect(popup.locator('#resume')).toContainText('Серия 10 · 25:00');
        expect((await popupReadGate('history')).reads).toBe(2);
      }
    } finally { await popup?.close(); await page.close(); }
  });
}

for (const scenario of ['same-episode', 'waiting', 'not-started'] as const) {
  test(`popup viewing rows at 390 px (${scenario})`, async () => {
    const savedAt = new Date(2026, 9, 5, 12).getTime();
    if (scenario !== 'waiting') {
      await worker.evaluate(async at => {
        await (globalThis as any).AniRekoTestHooks.seedLocalHistory({ days: {}, records: {
          'расхититель гробниц::2': { title: 'Расхититель гробниц', animeId: 4242, episode: 2,
            position: 120, duration: 310, voice: 'Dream Cast', watchedSeconds: 100, lastWatchedAt: at },
        } });
      }, savedAt);
    }
    const page = await context.newPage();
    let popup: Page | null = null;
    try {
      await page.goto(`${siteBase}/anime.html`);
      const tabId = await extensionTabId(`${siteBase}/anime.html`);
      await waitForDetectorReady(tabId);
      await expect.poll(async () => (await storedTabState(tabId))?.match?.status).toBe('ok');
      await expect.poll(async () => Boolean((await storedTabState(tabId))?.player)).toBe(true);
      // The waiting card displays the player count. Both iframe detectors
      // must report before taking a pixel-exact screenshot.
      if (scenario !== 'same-episode') {
        await expect.poll(async () => Object.keys((await storedTabState(tabId))?.players || {}).length).toBe(2);
      }
      if (scenario === 'same-episode') {
        const frame = page.frameLocator('#main-player');
        await setSyntheticPlayback(frame, '#main-video', { currentTime: 121, paused: false });
        await setSyntheticPlayback(frame, '#main-video', { currentTime: 121, paused: true });
        await expect.poll(async () => (await storedTabState(tabId))?.player).toMatchObject({
          playbackStarted: true, playing: false, episode: 2,
        });
      }
      popup = await openPopup(tabId, siteBase, new Date(2026, 10, 27, 12));
      expect(await fitPopup(popup, 850)).toBe(390);
      await expect(popup.locator('#title')).toHaveText('Расхититель гробниц');
      if (scenario === 'same-episode') {
        await expect(popup.locator('#playback-row')).toBeVisible();
        await expect(popup.locator('#playback-position')).toHaveText('Серия 2 · 2:01 / 5:10');
        await expect(popup.locator('#resume-row')).toBeHidden();
        await expect(popup.locator('#player-check')).toBeHidden();
      } else {
        await expect(popup.locator('#playback-row')).toBeHidden();
        await expect(popup.locator('#player-check')).toBeVisible();
        if (scenario === 'waiting') {
          await expect(popup.locator('#player-check-title')).toContainText('ждём видео');
          await expect(popup.locator('#resume-row')).toBeHidden();
        } else {
          await expect(popup.locator('#resume')).toContainText('Серия 2 · 2:00 Dream Cast');
        }
      }
      if (process.platform === 'win32') {
        await expect(popup).toHaveScreenshot(`viewing-${scenario}-390.png`, { fullPage: true, maxDiffPixels: 0 });
      }
    } finally {
      await popup?.close();
      await page.close();
    }
  });
}

test('a finished title marks the toolbar icon and the page hint before the popup is opened', async ({}, testInfo) => {
  const { page, tabId } = await localPopupPage('TestUser', '?resume=active', false);
  try {
    const animeId = (await storedTabState(tabId))!.match!.animeId;
    await worker.evaluate(async (id) => {
      await (globalThis as any).AniRekoTestHooks.seedLocalHistory({ days: {}, records: { recent: {
        animeId: id, episode: 1, position: 93, duration: 1400, lastWatchedAt: Date.now(), voice: 'AniStar',
      } } });
      const scope = globalThis as any;
      scope.sentHints = [];
      scope.originalSendMessage = chrome.tabs.sendMessage;
      chrome.tabs.sendMessage = ((...args: any[]) => {
        if (args[1]?.type === 'anireko-resume-hint') scope.sentHints.push(args[1]);
        return scope.originalSendMessage.apply(chrome.tabs, args);
      }) as typeof chrome.tabs.sendMessage;
    }, animeId);
    await page.reload();
    await page.bringToFront();
    await expect.poll(() => worker.evaluate((id) => {
      const scope = globalThis as any;
      return scope.actionIconRenderKey(scope.AniRekoTestHooks.stateForTab(id) || {});
    }, tabId)).toBe('recognized:completed');
    await expect(page.locator('[data-anireko-resume-hint]')).toBeVisible();
    expect(await worker.evaluate(() => (globalThis as any).sentHints.at(-1).finished)).toEqual({ rewatch: 2 });
    await page.screenshot({ path: testInfo.outputPath('page-hint.png') });
  } finally {
    await worker.evaluate(() => { chrome.tabs.sendMessage = (globalThis as any).originalSendMessage; });
    await page.close();
  }
});

for (const status of ['active', 'rewatch', 'paused', 'noDate'] as const) {
  test(`popup current-cycle resume restores saved position and voice (${status})`, async ({}, testInfo) => {
    const accountName = status === 'active' ? 'Александра ОченьДлиннаяФамилияБезПробелов' : 'TestUser';
    const scenarios = { noDate: 'paused&noDate=1', active: 'active&firstWatch=1', rewatch: 'active', paused: 'paused' };
    const { page, tabId } = await localPopupPage(accountName, '?resume=' + scenarios[status]);
    let popup: Page | null = null;
    try {
      // Establish the sensor's paused state before opening the popup.
      await setSyntheticPlayback(page.frameLocator('#main-player'), '#main-video', { currentTime: 1, paused: true });
      await expect.poll(async () => (await storedTabState(tabId))?.player?.playing).toBe(false);
      const compareScreenshot = (status === 'active' || status === 'rewatch') && process.platform === 'win32';
      if (compareScreenshot) {
        await worker.evaluate(async () => {
          await (globalThis as any).AniRekoTestHooks.seedLocalHistory({
            records: {},
            days: { '2026-11-27': { watchedSeconds: 600, episodeKeys: ['local::2'] } },
          });
        });
      }
      popup = await openPopup(tabId, siteBase, compareScreenshot ? new Date(2026, 10, 27, 12) : undefined);
      await expect(popup.locator('#resume-label')).toHaveText('Где остановился');
      await expect(popup.locator('#playback-position')).toHaveText('Серия 2 · 0:01 / 5:10');
      await expect(popup.locator('#playback-icon')).toHaveText('❚❚');
      await expect(popup.locator('#status')).toHaveText('пауза');
      await expect(popup.locator('#player-check')).toBeHidden();
      await expect(popup.locator('#resume')).toBeVisible();
      await expect(popup.locator('#resume')).toContainText('Серия 1 · 22:51 Dream Cast');
      if (status === 'noDate') await expect(popup.locator('#resume')).toHaveText('Серия 1 · 22:51 Dream Cast');
      else await expect(popup.locator('#resume')).toContainText('Обновлено:');
      await expect(popup.locator('#watch-completion')).toHaveText('Тайтл досмотрен ранее');
      if (status === 'rewatch') await expect(popup.locator('#watch-current')).toHaveText('Смотрю 2-й раз');
      await expect(popup.locator('#watch-actions')).toBeEmpty();
      await expect(popup.locator('#watch-current')).not.toContainText(/Серия\s+\d+/);
      await expect(popup.locator('#account-label .profile-link')).toHaveText(accountName);
      for (const width of [POPUP_WIDTH]) {
        await fitPopup(popup, 850);
        const positions = await popup.evaluate(() => {
          const sections = ['#anime-check', '#anime-fields', '#watch-cycle-card',
            '#stats-card'].map((selector) => {
            const rect = document.querySelector(selector)!.getBoundingClientRect();
            return { selector, top: rect.top, bottom: rect.bottom, left: rect.left, right: rect.right };
          });
          const change = document.getElementById('match-change')!;
          return { sections, viewport: document.documentElement.clientWidth,
            scrollWidth: document.documentElement.scrollWidth,
            changeHeight: change.getBoundingClientRect().height,
            changeBackground: getComputedStyle(change).backgroundColor };
        });
        expect(positions.scrollWidth).toBeLessThanOrEqual(positions.viewport);
        await expect(popup.locator('#settings-toggle')).toHaveAttribute('aria-expanded', 'false');
        expect(positions.sections[0].right - positions.sections[0].left).toBe(width - 32);
        for (const [index, section] of positions.sections.entries()) {
          expect(section.bottom - section.top, section.selector).toBeGreaterThan(0);
          expect(section.left, section.selector).toBeGreaterThanOrEqual(0);
          expect(section.right, section.selector).toBeLessThanOrEqual(positions.viewport);
          if (index > 0) {
            expect(section.top, section.selector).toBeGreaterThanOrEqual(positions.sections[index - 1].bottom);
          }
        }
        expect(positions.changeHeight).toBeGreaterThanOrEqual(24);
        expect(positions.changeBackground).toBe('rgba(0, 0, 0, 0)');
        if (compareScreenshot) {
          // Chromium uses platform fonts. These baselines were generated on Windows.
          const scenario = status === 'rewatch' ? 'second-watch' : 'resume';
          await expect(popup).toHaveScreenshot(`current-cycle-${scenario}-${width}.png`, {
            fullPage: true,
            maxDiffPixels: 0,
          });
        }
      }
      await expect(popup.locator('#match-change')).toHaveText('Не то аниме?');
      const commands = () => worker.evaluate(async () => (await (await fetch(
        (globalThis as any).AniRekoRuntimeConfig.apiBase + '/__test/cycle-history')).json()).posts);
      expect(await commands()).toEqual([], 'read-only resume opening cannot start, adopt or migrate');
      if (status === 'active') {
        await expect(popup.locator('#watch-current')).toBeEmpty();
        await expect(popup.locator('#watch-actions')).toBeEmpty();
        await runCycleFixture(popup, tabId, 'pause');
        await expect(popup.locator('#watch-current')).toContainText('Просмотр на паузе');
        await expect(popup.locator('#resume')).toContainText('Серия 1 · 22:51 Dream Cast');
        expect((await commands()).map((item: any) => item.command)).toEqual(['pause']);
      }
      await popup.close();
      popup = await openPopup(tabId);
      await expect(popup.locator('#resume')).toContainText('Серия 1 · 22:51 Dream Cast');
    } finally {
      await popup?.close();
      await page.close();
    }
  });
}

test('popup manual Sync refreshes the authoritative cycle resume in the same popup', async () => {
  const { page, tabId } = await localPopupPage('TestUser', '?resume=active');
  let popup: Page | null = null;
  try {
    popup = await openPopup(tabId);
    await expect(popup.locator('#resume')).toContainText('22:51 Dream Cast');
    await expect(popup.locator('#resume-sync')).toBeEnabled();
    const player = page.frameLocator('#main-player');
    // Keep the player running without drifting from the exact position sent by Sync.
    await player.locator('#main-video').evaluate(video => { (video as HTMLVideoElement).playbackRate = 0; });
    await setSyntheticPlayback(player, '#main-video', { currentTime: 120, paused: false });
    await waitForPlayerProgress(tabId, 120 / 310);
    // Keep playback running until explicit Sync so Pause cannot flush first.
    await openSettings(popup);
    await popup.locator('#resume-sync').click();
    await expect(popup.locator('#resume-sync')).toHaveText('✓ обновлено');
    const commands = await worker.evaluate(async () => (await (await fetch(
      (globalThis as any).AniRekoRuntimeConfig.apiBase + '/__test/cycle-history')).json()).posts);
    expect(commands.filter((item: any) => item.command === 'progress')).toHaveLength(1);
    expect(commands.find((item: any) => item.command === 'progress')).toMatchObject({ episode: 2, position_sec: 120, voice: 'AniTime Voice' });
    await player.locator('#main-video').evaluate(video => (video as HTMLVideoElement).pause());
    await expect(popup.locator('#playback-position')).toHaveText(/Серия 2 · 2:0\d \/ 5:10/u);
    await expect(popup.locator('#playback-voice')).toContainText('AniTime Voice');
    await expect(popup.locator('#resume-row')).toBeHidden();
  } finally {
    await popup?.close();
    await page.close();
  }
});

for (const kind of ['session', 'history'] as const) {
  for (const warm of [false, true]) {
    test(`popup local fields precede held ${kind} response (${warm ? 'warm' : 'cold'})`, async ({}, testInfo) => {
      const { page, tabId } = await localPopupPage();
      let popup: Page | null = null;
      try {
        if (warm) {
          const first = await openPopup(tabId);
          await expect(first.locator('#watch-completion')).toContainText('Тайтл досмотрен ранее');
          await first.close();
        }
        const postsBefore = await worker.evaluate(async () => (await (await fetch(
          (globalThis as any).AniRekoRuntimeConfig.apiBase + '/__test/cycle-history')).json()).posts);
        if (kind === 'session') {
          // A cold popup has no rendered account, but must start from the
          // fixture's identity rather than an unfinished guest catalog check.
          await expect.poll(() => worker.evaluate(async () =>
            (await (globalThis as any).currentSessionInfo(true)).payload?.user?.id)).toBe(18);
        } else await popupReadGate(kind, '&hold=1');
        popup = await context.newPage();
        await popup.addInitScript((holdSession) => {
          if (holdSession) {
            const runtime = chrome.runtime;
            const send = runtime.sendMessage.bind(runtime);
            const release = new Promise<void>(resolve => { (window as any).__releaseSession = resolve; });
            runtime.sendMessage = (async (...args: any[]) => {
              const response = await (send as any)(...args);
              if (args[0]?.type === 'popup-session-info') {
                (window as any).__sessionHeld = response?.ok === true;
                await release;
              }
              return response;
            }) as typeof runtime.sendMessage;
          }
          const observer = new MutationObserver(() => {
            const title = document.getElementById('anime-check-detail')?.textContent;
            const progress = document.getElementById('progress')?.getAttribute('aria-valuenow');
            if (title && progress && (window as any).__localFirstMs == null) {
              (window as any).__localFirstMs = performance.now();
              observer.disconnect();
            }
          });
          observer.observe(document, { subtree: true, childList: true, characterData: true,
            attributeFilter: ['aria-valuenow'] });
        }, kind === 'session');
        await popup.goto(`chrome-extension://${extensionId}/popup.html?tabId=${tabId}`);
        if (kind === 'session') await popup.waitForFunction(() => (window as any).__sessionHeld === true);
        else await expect.poll(async () => (await popupReadGate(kind)).pending).toBeGreaterThan(0);
        await expect(popup.locator('#anime-check-detail')).toContainText('Расхититель гробниц', { timeout: 1500 });
        await expect(popup.locator('#progress')).toHaveAttribute('aria-valuenow', /\d+\.\d/, { timeout: 1500 });
        await expect(popup.locator('#episode')).toContainText('2');
        await expect(popup.locator('#playback-row')).toHaveAttribute('title', /html5/);
        await expect(popup.locator('#status')).not.toHaveText('—');
        await expect(popup.locator('#week-chart .activity-cell')).toHaveCount(84);
        await expect(popup.locator('#today-time')).toHaveText('10 мин');
        await expect(popup.locator('#resume')).toBeHidden();
        if (kind === 'session') {
          await expect(popup.locator('#resume-sync')).toBeDisabled();
          await expect(popup.locator('#auto-mark')).toBeDisabled();
          await expect(popup.locator('#taste-match')).toBeHidden();
          await expect(popup.locator('#watch-cycle-card')).toBeHidden();
        } else if (warm) {
          await expect(popup.locator('#resume-sync')).toBeEnabled();
        }
        if (kind === 'history') {
          const held = await popupReadGate(kind);
          expect(held.held).toBe(true);
          expect(held.pending).toBeGreaterThan(0);
        }
        const localFirstMs = await popup.evaluate(() => (window as any).__localFirstMs);
        expect(Number.isFinite(localFirstMs)).toBe(true);
        await testInfo.attach('local-before-network', { body: JSON.stringify({ kind, warm, localFirstMs }),
          contentType: 'application/json' });
        console.log('popup local-before-network ' + JSON.stringify({ kind, warm, localFirstMs }));
        if (kind === 'session') await popup.evaluate(() => (window as any).__releaseSession());
        else await popupReadGate(kind, '&hold=0');
        await expect(popup.locator('#watch-completion')).toContainText('Тайтл досмотрен ранее');
        await expect(popup.locator('#resume-sync')).toBeEnabled();
        await expect(popup.locator('#resume')).toBeHidden();
        const postsAfter = await worker.evaluate(async () => (await (await fetch(
          (globalThis as any).AniRekoRuntimeConfig.apiBase + '/__test/cycle-history')).json()).posts);
        expect(postsAfter).toEqual(postsBefore, 'popup opening only reads, including warm cache');
      } finally {
        await popupReadGate(kind, '&hold=0&status=200');
        await popup?.close();
        await page.close();
      }
    });
  }
}

test('popup loads watch history while the same player reports progress', async () => {
  const { page, tabId } = await localPopupPage();
  let popup: Page | null = null;
  try {
    await popupReadGate('history', '&hold=1');
    popup = await openPopup(tabId);
    await expect.poll(async () => (await popupReadGate('history')).pending).toBeGreaterThan(0);
    await setSyntheticPlayback(page.frameLocator('#main-player'), '#main-video', { currentTime: 2, paused: true });
    await expect.poll(async () => (await storedTabState(tabId))?.player?.currentTime).toBe(2);
    await popupReadGate('history', '&hold=0');
    await expect(popup.locator('#watch-completion')).toContainText('Тайтл досмотрен ранее');
  } finally {
    await popupReadGate('history', '&hold=0&status=200');
    await popup?.close();
    await page.close();
  }
});

test('popup keeps local UI on failed session and rejects old taste after an account switch during the read', async () => {
  const { page, tabId } = await localPopupPage();
  let popup: Page | null = null;
  try {
    await popupReadGate('session', '&hold=1');
    popup = await openPopup(tabId);
    await expect.poll(async () => (await popupReadGate('session')).pending).toBeGreaterThan(0);
    await expect(popup.locator('#progress')).toHaveAttribute('aria-valuenow', /\d+\.\d/, { timeout: 1500 });
    await worker.evaluate(async () => {
      await fetch((globalThis as any).AniRekoRuntimeConfig.apiBase + '/__test/session?on=1&user=953');
    });
    await popupReadGate('session', '&hold=0');
    await expect(popup.locator('#account-label')).toContainText('Demo YooKassa');
    await openSettings(popup);
    await expect(popup.locator('#account-warning')).toBeVisible();
    await expect(popup.locator('#resume-sync')).toBeDisabled();
    await expect(popup.locator('#taste-match')).toBeHidden();
    await popup.close();
    await popupReadGate('session', '&hold=1&status=503');
    popup = await openPopup(tabId);
    await expect.poll(async () => (await popupReadGate('session')).pending).toBeGreaterThan(0);
    await expect(popup.locator('#progress')).toHaveAttribute('aria-valuenow', /\d+\.\d/, { timeout: 1500 });
    await popupReadGate('session', '&hold=0');
    await openSettings(popup);
    const accountLabel = await popup.evaluate(() => chrome.i18n.getMessage('authorizationViaSite'));
    await expect(popup.locator('#account-label')).toHaveText(accountLabel);
    await expect(popup.locator('#account-login')).toBeHidden();
    await expect(popup.locator('#header-login')).toBeHidden();
    await expect(popup.locator('#sync-status')).toBeHidden();
    await expect(popup.locator('#auto-mark')).toBeDisabled();
    await expect(popup.locator('#resume-sync')).toBeDisabled();
    await expect(popup.locator('#taste-match')).toBeHidden();
  } finally {
    await popupReadGate('session', '&hold=0&status=200');
    await popup?.close();
    await page.close();
  }
});

// Test setup only: the user-facing Start control is intentionally absent.
// Exercise the existing immutable capability transport to create recovery fixtures.
async function runCycleFixture(popup: Page, tabId: number, command = 'start') {
  // The removed button used to provide this readiness wait implicitly.
  await expect(popup.locator('#watch-completion')).toContainText('Тайтл досмотрен ранее');
  const outcome = await popup.evaluate(async ({ tabId, command }) => {
    const runtime = await chrome.runtime.sendMessage({ type: 'popup-runtime-info' });
    const expectedRevision = runtime.payload.localWriteRevision;
    const history = await chrome.runtime.sendMessage({ type: 'popup-watch-history', tabId, expectedRevision });
    const capability = history.payload?.actions?.find((action: any) => action.command === command);
    if (!capability) throw new Error('synthetic_cycle_capability_missing');
    const reply = await chrome.runtime.sendMessage({ type: 'popup-watch-command', capabilityId: capability.capabilityId, expectedRevision });
    return { ok: reply?.ok === true, status: reply?.status, error: reply?.payload?.error || reply?.error,
      pending: reply?.payload?.pending === true };
  }, { tabId, command });
  if (!outcome.ok && !outcome.pending) throw new Error('synthetic_cycle_not_admitted: ' + JSON.stringify(outcome));
  await popup.reload();
}

test('paused playback preserves previous completion and keeps routine cycle controls out of the popup', async ({}, testInfo) => {
  await worker.evaluate(async () => {
    await chrome.storage.local.set({ 'auto-mark': true, 'sync-account': { id: 18, name: 'TestUser' } });
    const base = (globalThis as any).AniRekoRuntimeConfig.apiBase;
    await fetch(base + '/__test/session?on=1&user=18');
    await fetch(base + '/__test/cycle-history');
  });
  const page = await context.newPage();
  let popup: Page | null = null;
  try {
    await page.goto(`${siteBase}/anime.html`);
    const tabId = await extensionTabId(`${siteBase}/*`);
    await expect.poll(async () => (await storedTabState(tabId))?.match?.status).toBe('ok');
    popup = await openPopup(tabId);
    await fitPopup(popup, 600);
    await expect(popup.locator('#watch-cycle-card')).toBeVisible();
    await expect(popup.locator('#watch-completion')).toHaveText('Тайтл досмотрен ранее');
    await expect(popup.locator('#watch-current')).toBeEmpty();
    await expect(popup.getByRole('button', { name: 'Начать новый просмотр', exact: true })).toHaveCount(0);
    await expect(popup.getByRole('button', { name: 'Подключить историю просмотров', exact: true })).toHaveCount(0);
    const commands = () => worker.evaluate(async () => {
      const response = await fetch((globalThis as any).AniRekoRuntimeConfig.apiBase + '/__test/cycle-history');
      return (await response.json()).posts;
    });
    expect(await commands()).toEqual([]);
    await runCycleFixture(popup, tabId);
    await expect(popup.locator('#watch-current')).toHaveText(/Смотрю \d+-й раз/);
    await expect(popup.locator('#watch-actions')).toBeEmpty();
    const completionBox = await popup.locator('#watch-completion').boundingBox();
    const activityBox = await popup.locator('#stats-card').boundingBox();
    expect(completionBox).not.toBeNull(); expect(activityBox).not.toBeNull();
    expect(completionBox!.y + completionBox!.height).toBeLessThanOrEqual(600);
    expect(completionBox!.y).toBeLessThan(activityBox!.y);
    await expect(popup.locator('#watch-current')).not.toContainText('Цикл');
    await expect(popup.locator('#watch-completion')).toHaveText('Тайтл досмотрен ранее');
    expect((await commands()).map((command: any) => command.command)).toEqual(['start']);
    const screenshotPath = testInfo.outputPath('watch-cycle-popup.png');
    await popup.screenshot({ path: screenshotPath, fullPage: true });
    await testInfo.attach('watch-cycle-popup', { path: screenshotPath, contentType: 'image/png' });
    await runCycleFixture(popup, tabId, 'pause');
    await expect(popup.locator('#watch-current')).toContainText('Просмотр на паузе');
    await expect(popup.locator('#watch-actions')).toBeEmpty();
    await expect(popup.locator('#watch-completion')).toHaveText('Тайтл досмотрен ранее');
    await expect(popup.locator('#watch-current')).toContainText('Просмотр на паузе');
    expect((await commands()).map((command: any) => command.command)).toEqual(['start', 'pause']);
    await expect(popup.locator('#resume')).toBeHidden();
  } finally {
    await popup?.close();
    await page.close();
  }
});

test('natural playback starts a repeat without popup and later confirms already watched', async ({}, testInfo) => {
  await worker.evaluate(async () => {
    await chrome.storage.local.set({ 'auto-mark': true, 'sync-account': { id: 18, name: 'TestUser' } });
    const base = (globalThis as any).AniRekoRuntimeConfig.apiBase;
    await fetch(base + '/__test/session?on=1&user=18');
    await fetch(base + '/__test/cycle-history');
  });
  const page = await context.newPage(); let popup: Page | null = null;
  const commands = () => worker.evaluate(async () => (await (await fetch(
    (globalThis as any).AniRekoRuntimeConfig.apiBase + '/__test/cycle-history')).json()).posts);
  try {
    await page.goto(`${siteBase}/anime.html`);
    const tabId = await extensionTabId(`${siteBase}/*`);
    await expect.poll(async () => (await storedTabState(tabId))?.match?.status).toBe('ok');
    await waitForDetectorReady(tabId);
    expect(await commands()).toEqual([], 'opening a paused page is not a new watch');
    const frame = page.frameLocator('#main-player');
    await frame.locator('#episode-select').selectOption({ label: '1 серия' });
    await setSyntheticPlayback(frame, '#main-video', { currentTime: 0, paused: true });
    await expect.poll(async () => {
      const player = (await storedTabState(tabId))?.player;
      return [player?.episode, player?.paused];
    }).toEqual([1, true]);
    await setSyntheticPlayback(frame, '#main-video', { currentTime: 0, paused: false });
    await expect.poll(async () => (await commands()).filter((request: any) => request.command === 'start').length,
      { timeout: 18000 }).toBe(1);
    expect((await commands())[0].command).toBe('start', 'no retrobound progress before Start');
    popup = await openPopup(tabId);
    await fitPopup(popup, 600);
    await expect(popup.locator('#watch-completion')).toHaveText('Тайтл досмотрен ранее');
    await expect(popup.locator('#watch-current')).toHaveText(/Смотрю \d+-й раз/);
    const completionBox = await popup.locator('#watch-completion').boundingBox();
    const activityBox = await popup.locator('#stats-card').boundingBox();
    expect(completionBox).not.toBeNull(); expect(activityBox).not.toBeNull();
    expect(completionBox!.y + completionBox!.height).toBeLessThanOrEqual(600);
    expect(completionBox!.y).toBeLessThan(activityBox!.y);
    await expect(popup.getByRole('button', { name: 'Начать новый просмотр', exact: true })).toBeHidden();
    const screenshotPath = testInfo.outputPath('automatic-repeat-popup.png');
    await popup.screenshot({ path: screenshotPath, fullPage: true });
    await testInfo.attach('automatic-repeat-popup', { path: screenshotPath, contentType: 'image/png' });
    expect((await commands()).filter((request: any) => request.command === 'start')).toHaveLength(1);
  } finally { await popup?.close(); await page.close(); }
});

for (const topology of [
  { title: 'an idle movie detector recovers when child reports beat top-frame consent',
    page: '/movie-anime.html', leaf: '/movie-player.html', wrapper: '', reports: 0, predecessor: '' },
  { title: 'an idle nested detector recovers both lost neutral wrapper reports',
    page: '/nested-anime.html', leaf: '/nested-video.html', wrapper: '/iframeCVH.html', reports: 2, predecessor: '' },
  { title: 'an idle nested detector recovers a lost player-like wrapper report',
    page: '/player-wrapper-anime.html', leaf: '/nested-video.html', wrapper: '/player-wrapper.html', reports: 1, predecessor: '' },
  { title: 'an idle nested detector recovers after a same-origin URL change before top observation',
    page: '/nested-anime.html', leaf: '/nested-video.html', wrapper: '/iframeCVH.html', reports: 2, predecessor: '/movie-anime.html' },
] as const) {
  test(topology.title, async () => {
    const page = await context.newPage();
    try {
      if (topology.predecessor) {
        const previousUrl = siteBase + topology.predecessor;
        await page.goto(previousUrl);
        await waitForDetectorReady(await extensionTabId(previousUrl));
      }
      await worker.evaluate(fixture => {
        const runtime = globalThis as any;
        const authorize = runtime.authorizedDocument;
        const queue = runtime.queueSensorMessage;
        const capture = runtime.captureRecognitionReceipt;
        const hold: any = { topWaiting: false, idleChildQueued: false, wrapperReports: 0, receipts: [] };
        const gate = new Promise<void>(resolve => {
          hold.release = () => {
            hold.released = true;
            for (const args of hold.receipts.splice(0)) capture(...args);
            resolve();
          };
        });
        runtime.captureRecognitionReceipt = (...args: any[]) => {
          const messageContext = args[2];
          if (fixture.predecessor && !hold.released && messageContext.topFrame && messageContext.documentUrl.endsWith(fixture.page)) {
            hold.receipts.push(args);
            return true;
          }
          return capture(...args);
        };
        runtime.movieStartupHold = hold;
        runtime.authorizedDocument = async (messageContext: any) => {
          const accepted = await authorize(messageContext);
          if (accepted && messageContext.topFrame && messageContext.documentUrl.endsWith(fixture.page)) {
            hold.topWaiting = true;
            await gate;
          }
          return accepted;
        };
        runtime.queueSensorMessage = (...args: any[]) => {
          const [message] = args;
          const queued = queue(...args);
          if (message.type === 'player-progress' && message.frameUrl.endsWith(fixture.leaf)
            && message.paused === true && !message.playbackStarted) hold.idleChildQueued = true;
          if (fixture.wrapper && message.type === 'frame-visibility' && new URL(message.pageUrl).pathname === fixture.wrapper
            && message.frames.length) hold.wrapperReports += 1;
          return queued;
        };
        hold.restore = () => {
          hold.release();
          runtime.authorizedDocument = authorize;
          runtime.queueSensorMessage = queue;
          runtime.captureRecognitionReceipt = capture;
          delete runtime.movieStartupHold;
        };
      }, topology);
      const url = siteBase + topology.page;
      await page.goto(url);
      const tabId = await extensionTabId(url);
      await expect.poll(() => worker.evaluate(() => {
        const hold = (globalThis as any).movieStartupHold;
        return [hold.topWaiting, hold.idleChildQueued];
      })).toEqual([true, true]);
      if (topology.wrapper) {
        await expect.poll(() => worker.evaluate(() => (globalThis as any).movieStartupHold.wrapperReports))
          .toBeGreaterThanOrEqual(topology.reports);
      }
      await worker.evaluate(async id => {
        const runtime = globalThis as any;
        await runtime.AniRekoTestHooks.waitForTabWork(id);
        runtime.movieStartupHold.release();
      }, tabId);
      await expect.poll(async () => (await storedTabState(tabId))?.pageUrl).toBe(url);
      await waitForDetectorReady(tabId);
      if (topology.wrapper) {
        await expect.poll(async () => Object.values((await storedTabState(tabId))?.players || {}).some((player: any) =>
          player.frameUrl.endsWith(topology.leaf) && player.frameVisible === true), { timeout: 20_000 }).toBe(true);
      }
      const video = topology.wrapper
        ? page.frameLocator('#outer-player').frameLocator('#nested-video-frame').locator('#nested-video')
        : page.frameLocator('#movie-player').locator('#movie-video');
      expect(await video.evaluate(element => ({
        paused: (element as HTMLVideoElement).paused, time: (element as HTMLVideoElement).currentTime,
      }))).toEqual({ paused: true, time: 0 });
    } finally {
      await worker.evaluate(() => (globalThis as any).movieStartupHold?.restore()).catch(() => {});
      await page.close();
    }
  });
}

test('native movie Complete80 then close/reopen starts one repeat without popup and preserves completion', async ({}, testInfo) => {
  test.setTimeout(45000);
  await worker.evaluate(async () => {
    await chrome.storage.local.set({ 'auto-mark': true, 'sync-account': { id: 18, name: 'TestUser' } });
    const base = (globalThis as any).AniRekoRuntimeConfig.apiBase;
    await fetch(base + '/__test/session?on=1&user=18');
    await fetch(base + '/__test/cycle-history?movie=1');
  });
  const commands = () => worker.evaluate(async () => (await (await fetch(
    (globalThis as any).AniRekoRuntimeConfig.apiBase + '/__test/cycle-history')).json()).posts);
  let page = await context.newPage(); let popup: Page | null = null;
  let observer: Page | null = null;
  let workerStopped = false;
  const stateKeys = ['watch-terminal-barriers-v1', 'watch-command-pending-v1'];
  const localState = () => observer
    ? observer.evaluate(keys => chrome.storage.local.get(keys), stateKeys)
    : worker.evaluate(keys => chrome.storage.local.get(keys), stateKeys);
  const commandsFromFixture = async () => (await (await fetch(apiBase + '/__test/cycle-history')).json()).posts;
  try {
    await page.goto(`${siteBase}/movie-anime.html`);
    let tabId = await extensionTabId(`${siteBase}/movie-anime.html`);
    await waitForDetectorReady(tabId);
    await expect.poll(async () => (await storedTabState(tabId))?.match?.animeId).toBe(4242);
    await setSyntheticPlayback(page.frameLocator('#movie-player'), '#movie-video', { currentTime: 0, paused: false });
    await expect.poll(async () => (await commands()).filter((r: any) => r.command === 'start').length,
      { timeout: 18000 }).toBe(1);
    await setSyntheticPlayback(page.frameLocator('#movie-player'), '#movie-video', { currentTime: 255, paused: false });
    await expect.poll(async () => (await commands()).filter((r: any) => r.command === 'complete').length,
      { timeout: 12000 }).toBe(1);
    expect(await page.frameLocator('#movie-player').locator('#movie-video').evaluate(v => (v as HTMLVideoElement).ended)).toBe(false);
    await expect.poll(() => worker.evaluate(async () => {
      const values = await chrome.storage.local.get(['watch-terminal-barriers-v1', 'watch-command-pending-v1']);
      return Boolean(values['watch-terminal-barriers-v1']?.byScope?.['18:4242']?.finalProgress)
        && values['watch-command-pending-v1'] === undefined;
    })).toBe(true);
    const session = await context.newCDPSession(page);
    try {
      const scriptURL = `chrome-extension://${extensionId}/service-worker.js`;
      let versionId: string | undefined;
      let stopped = false;
      session.on('ServiceWorker.workerVersionUpdated', ({ versions }) => {
        const own = versions.find(version => version.scriptURL === scriptURL);
        if (own) {
          versionId = own.versionId;
          stopped = own.runningStatus === 'stopped';
        }
      });
      await session.send('ServiceWorker.enable');
      await expect.poll(() => versionId).toBeTruthy();
      await session.send('ServiceWorker.stopWorker', { versionId: versionId! });
      await expect.poll(() => stopped).toBe(true);
      workerStopped = true;
      await session.send('ServiceWorker.startWorker', { scopeURL: `chrome-extension://${extensionId}/` });
    } finally {
      await session.detach();
    }
    fs.writeFileSync(path.join(extensionPath, 'fixture-observer.html'), '<!doctype html><title>Read-only observer</title>');
    observer = await context.newPage();
    await observer.goto(`chrome-extension://${extensionId}/fixture-observer.html`);
    const tabState = (id: number) => observer!.evaluate(async key =>
      (await chrome.storage.session.get(key))[key], `tab:${id}`);
    const video = page.frameLocator('#movie-player').locator('#movie-video');
    const duration = await video.evaluate(async (element) => {
      const media = element as HTMLVideoElement;
      media.currentTime = media.duration - 1;
      await new Promise<void>((resolve) => media.addEventListener('ended', () => resolve(), { once: true }));
      return Math.round(media.duration);
    });
    await expect.poll(async () => (await commandsFromFixture()).some((request: any) => request.position_sec === duration),
      { timeout: 5000 }).toBe(true);
    await expect.poll(async () => (await localState())['watch-command-pending-v1'],
      { timeout: 5000 }).toBeUndefined();
    await page.close(); page = await context.newPage();
    await page.goto(`${siteBase}/movie-anime.html`);
    tabId = await observer.evaluate(async url => (await chrome.tabs.query({ url }))[0].id!, `${siteBase}/movie-anime.html`);
    await expect.poll(async () => Object.keys((await tabState(tabId))?.players || {}).length).toBeGreaterThan(0);
    await expect.poll(async () => (await tabState(tabId))?.match?.animeId).toBe(4242);
    expect((await commandsFromFixture()).filter((r: any) => r.command === 'start')).toHaveLength(1);
    await setSyntheticPlayback(page.frameLocator('#movie-player'), '#movie-video', { currentTime: 0, paused: false });
    await expect.poll(async () => (await commandsFromFixture()).filter((r: any) => r.command === 'start').length,
      { timeout: 18000 }).toBe(2);
    popup = await openPopup(tabId);
    await expect(popup.locator('#watch-completion')).toHaveText('Тайтл досмотрен ранее');
    await expect(popup.locator('#watch-current')).toHaveText(/Смотрю \d+-й раз/);
    expect((await commandsFromFixture()).filter((r: any) => r.command === 'complete')).toHaveLength(1);
  } catch (error) {
    const status = await localState().catch(() => null);
    await testInfo.attach('movie-sync-state', {
      body: JSON.stringify({ status, commands: await commandsFromFixture() }, null, 2),
      contentType: 'application/json',
    });
    throw error;
  } finally {
    await observer?.close(); await popup?.close(); await page.close();
    if (workerStopped) {
      const loader = await context.browser()!.newBrowserCDPSession();
      try {
        const restored = context.waitForEvent('serviceworker');
        const loaded = await loader.send('Extensions.loadUnpacked', { path: extensionPath });
        expect(loaded.id).toBe(extensionId);
        worker = await restored;
      } finally { await loader.detach(); }
    }
  }
});

test('a lost ACK across account transfer settles only after an explicit popup retry', async () => {
  await worker.evaluate(async () => {
    await chrome.storage.local.set({ 'auto-mark': true, 'sync-account': { id: 18, name: 'TestUser' } });
    const base = (globalThis as any).AniRekoRuntimeConfig.apiBase;
    await fetch(base + '/__test/session?on=1&user=18');
    await fetch(base + '/__test/cycle-history?lostAck=1');
  });
  const page = await context.newPage(); let popup: Page | null = null;
  const pending = () => worker.evaluate(async () =>
    (await chrome.storage.local.get('watch-command-pending-v1'))['watch-command-pending-v1']);
  const recovery = () => worker.evaluate(async () =>
    (await chrome.storage.local.get('watch-recovery-v1'))['watch-recovery-v1']);
  const receipts = () => worker.evaluate(async () => {
    const response = await fetch((globalThis as any).AniRekoRuntimeConfig.apiBase + '/__test/cycle-history');
    return response.json();
  });
  const setRecoveryTime = (timestamp: number | null) => worker.evaluate((timestamp) => {
    const clock = globalThis as typeof globalThis & { originalRecoveryDateNow?: typeof Date.now };
    if (timestamp === null) {
      if (clock.originalRecoveryDateNow) Date.now = clock.originalRecoveryDateNow;
      delete clock.originalRecoveryDateNow;
    } else {
      clock.originalRecoveryDateNow ??= Date.now;
      Date.now = () => timestamp;
    }
  }, timestamp);
  const expectSilentRecovery = async (popup: Page) => {
    await expect(popup.locator('#watch-current')).toHaveText(/Смотрю \d+-й раз/);
    await expect(popup.locator('#watch-feedback')).toBeEmpty();
    await expect(popup.locator('#watch-actions')).toBeEmpty();
  };
  try {
    await page.goto(`${siteBase}/anime.html`);
    const tabId = await extensionTabId(`${siteBase}/*`);
    await expect.poll(async () => (await storedTabState(tabId))?.match?.status).toBe('ok');
    popup = await openPopup(tabId);
    await runCycleFixture(popup, tabId);
    await expectSilentRecovery(popup);
    const original = await pending();
    expect(original.version).toBe(1);
    expect(original.acknowledged).toBe(false);
    expect((await receipts()).posts).toHaveLength(1);
    await popup.close(); popup = null;
    await worker.evaluate(async () => {
      await chrome.storage.local.set({ 'sync-account': { id: 19, name: 'MergedOwner' } });
      await fetch((globalThis as any).AniRekoRuntimeConfig.apiBase + '/__test/session?on=1&user=19');
      (globalThis as any).AniRekoTestHooks.expirePopupSession();
    });
    // Move past the worker's initial scan cooldown. Opening the popup schedules the saved intent.
    await setRecoveryTime((await worker.evaluate(() => Date.now())) + 60_001);
    popup = await openPopup(tabId);
    await expectSilentRecovery(popup);
    await expect.poll(async () => (await recovery())?.commandId).toBe(original.request.command_id);
    expect(await pending()).toEqual(original);
    expect((await receipts()).settlementPosts).toEqual([]);

    await popup.close(); popup = null;
    await setRecoveryTime((await recovery()).nextAt);
    expect((await receipts()).settlementPosts).toEqual([]);
    popup = await openPopup(tabId);
    await expect(popup.locator('#watch-save-warning')).toHaveCount(0);
    await openSettings(popup);
    expect((await receipts()).settlementPosts).toEqual([]);
    await popup.locator('#resume-sync').click();
    await expect.poll(async () => (await receipts()).settlementPosts.length).toBe(1);
    await expect(popup.locator('#resume-sync')).toBeDisabled();
    expect(await pending()).toEqual(original);

    await popup.close(); popup = await openPopup(tabId);
    await expectSilentRecovery(popup);
    expect((await receipts()).settlementPosts).toHaveLength(1);
    expect((await receipts()).posts).toHaveLength(1);

    await popup.close(); popup = null;
    const deadline = await worker.evaluate(async () =>
      (await chrome.storage.local.get('popup-sync-at:19:4242'))['popup-sync-at:19:4242'] + 60_000);
    popup = await openPopup(tabId, siteBase, new Date(deadline + 1));
    await openSettings(popup);
    await popup.locator('#resume-sync').click();
    await expect.poll(pending).toBeUndefined();
    await expect(popup.locator('#watch-current')).toHaveText(/Смотрю \d+-й раз/);
    await expect(popup.locator('#watch-completion')).toContainText('Тайтл досмотрен ранее');
    await expect(popup.locator('#watch-feedback')).toBeEmpty();
    await expect(popup.locator('#watch-actions')).toBeEmpty();
    const observed = await receipts();
    expect(observed.posts).toHaveLength(1);
    expect(observed.settlementPosts).toHaveLength(2);
    for (const attempt of observed.settlementPosts) {
      expect(attempt.currentUser).toBe(19);
      expect(attempt.payload).toEqual({ ...observed.posts[0], operation: 'settle' });
      expect(attempt.payload.expected_user_id).toBe(18);
    }
  } finally {
    await setRecoveryTime(null);
    await popup?.close();
    await page.close();
  }
});

test('Cancel survives actual MV3 worker stop while the same video keeps playing', async ({}, testInfo) => {
  // Includes two fresh detector intervals after a real worker stop and another
  // real play; this new lifecycle scenario has a bounded 45s budget, no retries.
  test.setTimeout(45000);
  await worker.evaluate(async () => {
    await chrome.storage.local.set({ 'auto-mark': true, 'sync-account': { id: 18, name: 'TestUser' } });
    const base = (globalThis as any).AniRekoRuntimeConfig.apiBase;
    await fetch(base + '/__test/session?on=1&user=18');
    await fetch(base + '/__test/cycle-history');
  });
  const page = await context.newPage(); let popup: Page | null = null; let observer: Page | null = null;
  const commands = () => (observer || popup || worker).evaluate(async base =>
    (await (await fetch(base + '/__test/cycle-history')).json()).posts, apiBase);
  const session = await context.newCDPSession(page);
  try {
    await page.goto(`${siteBase}/anime.html`);
    await page.frameLocator('#main-player').locator('#episode-select').selectOption({ label: '1 серия' });
    const tabId = await extensionTabId(page.url());
    await expect.poll(async () => (await storedTabState(tabId))?.match?.status).toBe('ok');
    popup = await openPopup(tabId);
    await runCycleFixture(popup, tabId);
    await expect(popup.locator('#watch-current')).toHaveText(/Смотрю \d+-й раз/);
    await popup.close(); popup = null;
    await setSyntheticPlayback(page.frameLocator('#main-player'), '#main-video', { currentTime: 0, paused: false });
    await expect.poll(async () => (await storedTabState(tabId))?.player?.playing).toBe(true);
    popup = await openPopup(tabId);
    await expect(popup.locator('#watch-actions')).toBeEmpty();
    await runCycleFixture(popup, tabId, 'cancel');
    await expect(popup.locator('#watch-current')).toBeEmpty();
    await expect(popup.getByRole('button', { name: 'Начать новый просмотр', exact: true })).toHaveCount(0);
    await expect(popup.locator('#watch-completion')).toContainText('Тайтл досмотрен ранее');
    expect((await commands()).filter((request: any) => request.command === 'cancel')).toHaveLength(1);
    await expect.poll(() => worker.evaluate(async () =>
      (await chrome.storage.local.get('watch-command-pending-v1'))['watch-command-pending-v1'])).toBeUndefined();
    const original = await storedTabState(tabId);
    const originalRevision = await popup.evaluate(async () =>
      (await chrome.runtime.sendMessage({ type: 'popup-runtime-info' })).payload.localWriteRevision);
    // Keep an extension document available while Chromium restarts the
    // worker. The observer never subscribes to popup reloads.
    fs.writeFileSync(path.join(extensionPath, 'fixture-observer.html'), '<!doctype html><html><body>Read-only test observer</body></html>');
    observer = popup;
    popup = null;
    await observer.goto(`chrome-extension://${extensionId}/fixture-observer.html`);
    let versionId: string | undefined;
    let stopped = false;
    session.on('ServiceWorker.workerVersionUpdated', ({ versions }) => {
      const own = versions.find(version => version.scriptURL === `chrome-extension://${extensionId}/service-worker.js`);
      if (own) { versionId = own.versionId; if (own.runningStatus === 'stopped') stopped = true; }
    });
    await session.send('ServiceWorker.enable');
    await expect.poll(() => versionId).toBeTruthy();
    stopped = false;
    await session.send('ServiceWorker.stopWorker', { versionId: versionId! });
    await expect.poll(() => stopped).toBe(true);
    // Explicitly wake the stopped registration; this tests a real worker restart,
    // not extension reload or automatic wake-up behavior.
    await session.send('ServiceWorker.startWorker', { scopeURL: `chrome-extension://${extensionId}/` });
    // The old Playwright Worker handle does not follow a new execution context.
    // The production router accepts this request only from popup.html.
    await observer.goto(`chrome-extension://${extensionId}/popup.html?tabId=${tabId}&testOrigin=${encodeURIComponent(siteBase)}`);
    await expect.poll(() => observer!.evaluate(async previous => {
      try {
        const reply = await chrome.runtime.sendMessage({ type: 'popup-runtime-info' });
        const revision = reply?.payload?.localWriteRevision;
        return reply?.ok === true && typeof revision === 'string' && revision !== previous;
      } catch {
        // CDP starts the worker before its messaging listener is ready.
        return false;
      }
    }, originalRevision)).toBe(true);
    await observer.goto(`chrome-extension://${extensionId}/fixture-observer.html`);
    const freshState = () => observer!.evaluate(async key =>
      (await chrome.storage.session.get(key))[key], `tab:${tabId}`);
    const firstFresh = await freshState();
    await expect.poll(async () => (await freshState())?.player?.observedAt,
      { timeout: 18000 }).toBeGreaterThan(firstFresh.player.observedAt + 5500);
    const current = await freshState();
    expect(current.topDocumentId).toBe(original.topDocumentId);
    expect(current.navigationToken).toBe(original.navigationToken);
    expect(current.player.playerInstanceId).toBe(original.player.playerInstanceId);
    expect(current.player.currentTime).toBeGreaterThan(original.player.currentTime);
    expect((await commands()).filter((request: any) => request.command === 'start')).toHaveLength(1);
    await page.frameLocator('#main-player').locator('#main-video').evaluate(video => (video as HTMLVideoElement).pause());
    await expect.poll(async () => (await freshState())?.player?.paused).toBe(true);
    await page.frameLocator('#main-player').locator('#main-video').evaluate(async video => (video as HTMLVideoElement).play());
    await expect.poll(async () => (await commands()).filter((request: any) => request.command === 'start').length,
      { timeout: 18000 }).toBe(2);
  } catch (error) {
    if (popup && !popup.isClosed()) {
      const artifact = testInfo.outputPath('cancel-restart-popup.png');
      await popup.screenshot({ path: artifact, fullPage: true });
      await testInfo.attach('cancel-restart-popup', { path: artifact, contentType: 'image/png' });
    }
    throw error;
  } finally {
    await session.detach(); await observer?.close(); await popup?.close(); await page.close();
    // Only after the assertions: restore the shared fixture's Playwright worker
    // handle using its already-supported loader, without uninstall/data clearing.
    const loader = await context.browser()!.newBrowserCDPSession();
    try {
      const restored = context.waitForEvent('serviceworker');
      const loaded = await loader.send('Extensions.loadUnpacked', { path: extensionPath });
      expect(loaded.id).toBe(extensionId);
      worker = await restored;
    } finally { await loader.detach(); }
  }
});

test('cycle repair requires separate explicit choices for complete related groups', async ({}, testInfo) => {
  await worker.evaluate(async () => {
    await chrome.storage.local.set({ 'auto-mark': true, 'sync-account': { id: 18, name: 'TestUser' } });
    const base = (globalThis as any).AniRekoRuntimeConfig.apiBase;
    await fetch(base + '/__test/session?on=1&user=18');
    await fetch(base + '/__test/cycle-history?repair=1');
  });
  const page = await context.newPage(); let popup: Page | null = null;
  try {
    await page.goto(`${siteBase}/anime.html`);
    const tabId = await extensionTabId(`${siteBase}/*`);
    await expect.poll(async () => (await storedTabState(tabId))?.match?.status).toBe('ok');
    popup = await openPopup(tabId);
    const groups = popup.locator('.watch-choice-group');
    await expect(groups).toHaveCount(2);
    await expect(groups.nth(1).locator('legend')).toHaveText('Связанный тайтл');
    const apply = popup.getByRole('button', { name: 'Выбрать историю просмотра', exact: true });
    await expect(apply).toBeDisabled();
    expect(await popup.locator('.watch-choice-group input:checked').count()).toBe(0);
    await groups.nth(0).getByRole('radio').nth(1).check();
    await expect(apply).toBeDisabled();
    await groups.nth(1).getByRole('radio').nth(0).check();
    await expect(apply).toBeEnabled();
    await expect(popup.locator('#watch-completion')).toContainText('Тайтл досмотрен ранее');
    const screenshotPath = testInfo.outputPath('watch-choice-popup.png');
    await popup.screenshot({ path: screenshotPath, fullPage: true });
    await testInfo.attach('watch-choice-popup', { path: screenshotPath, contentType: 'image/png' });
    await apply.click();
    await expect(groups).toHaveCount(0);
    await expect(popup.locator('#watch-completion')).toContainText('Тайтл досмотрен ранее');
    const posts = await worker.evaluate(async () => {
      const response = await fetch((globalThis as any).AniRekoRuntimeConfig.apiBase + '/__test/cycle-history');
      return (await response.json()).posts;
    });
    expect(posts).toHaveLength(1);
    expect(posts[0].operation).toBe('select');
    expect(posts[0].choices.map((choice: any) => choice.cycle_id)).toEqual([
      '33333333-3333-4333-8333-000000000002', '33333333-3333-4333-8333-000000000003']);
  } finally { await popup?.close(); await page.close(); }
});

test('renders browser-local activity as a calm calendar with honest missing days', async ({}, testInfo) => {
  const page = await context.newPage();
  await page.goto(`${siteBase}/anime.html`);
  const tabId = await extensionTabId(`${siteBase}/*`);
  await expect.poll(async () => (await storedTabState(tabId))?.match?.status).toBe('ok');
  await worker.evaluate(async () => {
    const now = new Date();
    const key = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
    const boundaryDays = Object.fromEntries([899, 1799, 3599].map((seconds, index) => {
      const day = new Date(now);
      day.setDate(day.getDate() - index - 1);
      const date = `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, '0')}-${String(day.getDate()).padStart(2, '0')}`;
      return [date, { watchedSeconds: seconds, episodeKeys: [] }];
    }));
    await (globalThis as any).AniRekoTestHooks.seedLocalHistory({ records: {
      'first::1': { title: 'Mutable decoy', voice: 'Wrong voice', position: 9999, lastWatchedAt: Date.now() },
    }, days: {
      [key]: { watchedSeconds: 3600, episodeKeys: ['first::1', 'second::2'], detailsPartial: true,
        details: [
          { animeId: 101, titleKey: null, title: 'Первое аниме', episode: 1, voice: 'Озвучка А', watchedSeconds: 300, position: 120, duration: 1200, observedAt: Date.now() },
          { animeId: 101, titleKey: null, title: 'Первое аниме', episode: 3, voice: 'Озвучка В', watchedSeconds: 60, position: 80, duration: 1200, observedAt: Date.now() },
          { animeId: null, titleKey: 'second', title: 'Второе аниме', episode: 2, voice: 'Озвучка Б', watchedSeconds: 59, position: 20, duration: 900, observedAt: Date.now() },
        ] },
      ...boundaryDays,
      '2025-01-01': { watchedSeconds: 100000, episodeKeys: [] },
    } });
    (globalThis as any).AniRekoTestHooks.resetVolatileCaches();
  });
  const popup = await openPopup(tabId);
  await fitPopup(popup, 900);
  expect(await popup.evaluate(async () => Object.keys((await chrome.storage.local.get('watch-history'))['watch-history'].days))).toHaveLength(5);
  await expect(popup.locator('#week-chart .activity-cell')).toHaveCount(84);
  const grid = await popup.locator('#week-chart').boundingBox();
  const firstCell = await popup.locator('#week-chart .activity-cell').first().boundingBox();
  const lastCell = await popup.locator('#week-chart .activity-cell').last().boundingBox();
  expect(grid).not.toBeNull(); expect(firstCell).not.toBeNull(); expect(lastCell).not.toBeNull();
  expect(Math.abs(firstCell!.width - firstCell!.height)).toBeLessThan(1);
  expect(Math.abs(lastCell!.x + lastCell!.width - (grid!.x + grid!.width))).toBeLessThan(1);
  expect(firstCell!.width).toBeGreaterThan(12);
  await expect(popup.locator('#week-chart .level-unknown')).toHaveCount(80);
  await expect(popup.locator('.activity-cell.level-1')).toHaveAttribute('aria-label', /14 мин/);
  await expect(popup.locator('.activity-cell.level-2')).toHaveAttribute('aria-label', /29 мин/);
  await expect(popup.locator('.activity-cell.level-3')).toHaveAttribute('aria-label', /59 мин/);
  await expect(popup.locator('.activity-heading')).toContainText('этот браузер');
  await expect(popup.locator('.activity-cell.today')).toHaveClass(/level-4/);
  await popup.locator('.activity-cell.today').click();
  await expect(popup.locator('#activity-detail')).toContainText('60 мин');
  await expect(popup.locator('.activity-cell.today')).toHaveAttribute('aria-pressed', 'true');
  await expect(popup.locator('#activity-entries')).toContainText('Подробности за этот день неполные');
  await expect(popup.locator('.activity-entry').nth(0).locator('strong')).toHaveText('Первое аниме');
  await expect(popup.locator('.activity-entry').nth(0).locator('strong')).toHaveCount(1);
  await expect(popup.locator('.activity-entry').nth(0).locator('.activity-observation')).toHaveCount(2);
  await expect(popup.locator('.activity-entry').nth(0).locator('p').first()).toContainText('Серия 1 · Озвучка А');
  await expect(popup.locator('.activity-entry').nth(0).locator('.activity-observation').nth(1)).toContainText('Серия 3 · Озвучка В');
  await expect(popup.locator('.activity-entry')).toHaveCount(1);
  await expect(popup.locator('#activity-entries')).not.toContainText('Второе аниме');
  await expect(popup.locator('#activity-entries')).toContainText('Последняя позиция: 2:00 из 20:00');
  await expect(popup.locator('#activity-entries')).not.toContainText('Mutable decoy');
  await expect(popup.locator('#activity-entries')).not.toContainText('Wrong voice');
  for (const width of [POPUP_WIDTH]) {
    await fitPopup(popup, 900);
    const detailScreenshot = testInfo.outputPath(`activity-day-detail-grouped-ru-${width}.png`);
    await popup.screenshot({ path: detailScreenshot, fullPage: true });
    await testInfo.attach(`activity-day-detail-grouped-ru-${width}`, { path: detailScreenshot, contentType: 'image/png' });
  }
  await popup.locator('.activity-cell.today').press('ArrowUp');
  await expect(popup.locator('#activity-entries')).toContainText('Подробности за этот день недоступны');
  await expect(popup.locator('.activity-cell[tabindex="0"]')).toHaveAttribute('aria-pressed', 'true');
  await popup.locator('.activity-cell[tabindex="0"]').press('ArrowDown');
  await expect(popup.locator('#activity-entries')).toContainText('Первое аниме');
  await expect(popup.locator('#today-episodes')).toHaveAttribute('title', /открытая без просмотра серия не считается/);
  await expect(popup.locator('.activity-cell.today')).toHaveCSS('background-color', 'rgb(52, 211, 153)');
  await expect(popup.locator('.activity-cell[tabindex="0"]')).toHaveCount(1);
  await popup.locator('.activity-cell.today').press('ArrowLeft');
  await expect(popup.locator('#activity-detail')).toContainText('Нет записи');
  await popup.locator('.activity-cell.level-unknown').first().focus();
  await expect(popup.locator('#activity-detail')).toContainText('Нет записи');
  await popup.screenshot({ path: test.info().outputPath('activity-heatmap.png'), fullPage: true });
  await popup.close();
  await page.close();
});

for (const kind of ['session', 'history'] as const) {
  test(`account UI rejects held ${kind} after preference revocation`, async () => {
    const originalConsent = await worker.evaluate(async () => (await chrome.storage.local.get('privacy-consent'))['privacy-consent']);
    const { page, tabId } = await localPopupPage();
    let popup: Page | null = null;
    try {
      await worker.evaluate(async () => {
        await chrome.storage.local.set({ 'resume-bulk': { userId: 18, fetchedAt: Date.now(), byAnime: {
          4343: { title: 'Remote-only record', episode: 7, position_sec: 1260, duration_sec: 1440,
            voice: 'Remote-only voice', watched_at: new Date().toISOString() },
        } } });
      });
      popup = await context.newPage();
      await popup.addInitScript((heldType) => {
        const runtime = (chrome as any).runtime;
        const send = runtime.sendMessage.bind(runtime);
        const release = new Promise<void>(resolve => { (window as any).__releaseAccountRead = resolve; });
        chrome.storage.onChanged.addListener((changes, area) => {
          if (area === 'local' && (changes['auto-mark'] || changes['privacy-consent'])) (window as any).__preferenceSeen = true;
        });
        runtime.sendMessage = async (...args: any[]) => {
          const pending = send(...args);
          if (args[0]?.type !== heldType) return pending;
          const response = await pending;
          (window as any).__heldAccountRead = response?.ok === true;
          await release;
          (window as any).__settledAccountRead = true;
          return response;
        };
      }, kind === 'session' ? 'popup-session-info' : 'popup-watch-history');
      await popup.goto(`chrome-extension://${extensionId}/popup.html?tabId=${tabId}`);
      await popup.waitForFunction(() => (window as any).__heldAccountRead === true);
      await worker.evaluate(async (kind) => {
        await chrome.storage.local.set(kind === 'session'
          ? { 'privacy-consent': { version: 1, declinedAt: Date.now() } }
          : { 'auto-mark': false });
      }, kind);
      await popup.waitForFunction(() => (window as any).__preferenceSeen === true);
      await popup.evaluate(() => (window as any).__releaseAccountRead());
      await popup.waitForFunction(() => (window as any).__settledAccountRead === true);
      await expect(popup.locator('#watch-cycle-card')).toBeHidden();
      await expect(popup.locator('#resume-sync')).toBeDisabled();
      await expect(popup.locator('.activity-account-entry')).toHaveCount(0);
      await expect(popup.locator('#resume')).not.toContainText('Remote-only voice');
      await expect(popup.locator('#today-time')).toHaveText('10 мин');
    } finally {
      await popup?.close(); await page.close();
      await worker.evaluate(async (consent) => {
        if (consent === undefined) await chrome.storage.local.remove('privacy-consent');
        else await chrome.storage.local.set({ 'privacy-consent': consent });
      }, originalConsent);
    }
  });
}

test('account calendar reuses one bounded bulk read and hides records after opt-out', async ({}, testInfo) => {
  await worker.evaluate(async () => {
    const base = (globalThis as any).AniRekoRuntimeConfig.apiBase;
    await fetch(base + '/__test/session?on=1&user=18');
    const seed = await fetch(base + '/api/extension/progress.php', { method: 'POST',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({
        expected_user_id: 18, anime_id: 4343, episode: 7, position_sec: 1260, duration_sec: 1440, voice: 'Account Voice',
      }) });
    if (!seed.ok) throw new Error('synthetic_progress_seed_failed');
  });
  const page = await context.newPage();
  let popup: Page | null = null;
  try {
    await page.goto(`${siteBase}/anime.html`);
    const tabId = await extensionTabId(`${siteBase}/*`);
    await waitForDetectorReady(tabId);
    await expect.poll(async () => (await storedTabState(tabId))?.match?.animeId).toBe(4242);
    popup = await openPopup(tabId);
    await expect(popup.locator('#today-time')).toHaveText('Нет записи');
    await expect(popup.locator('.activity-account-entry')).toHaveCount(0);
    await popup.close(); popup = null;
    await worker.evaluate(async () => {
      await chrome.storage.local.set({ 'auto-mark': true, 'sync-account': { id: 18, name: 'TestUser' } });
    });
    const reads = () => worker.evaluate(async () => {
      const response = await fetch((globalThis as any).AniRekoRuntimeConfig.apiBase + '/__test/progress-read-count');
      return (await response.json()).reads;
    });
    popup = await openPopup(tabId);
    await expect(popup.locator('#activity-heading')).toContainText('браузер + аккаунт');
    await expect(popup.locator('#week-chart .has-account-records')).toHaveCount(1);
    await expect(popup.locator('.activity-account-entry')).toHaveCount(1);
    await expect(popup.locator('.activity-account-entry')).toContainText('Аниме из аккаунта');
    await expect(popup.locator('.activity-account-entry')).toContainText('Серия 7');
    await expect(popup.locator('.activity-account-entry')).toContainText('Account Voice');
    await expect(popup.locator('.activity-account-entry')).toContainText('Сохранённая позиция: 21:00 из 24:00');
    await expect(popup.locator('#resume')).toBeHidden();
    await expect(popup.locator('#today-time')).toHaveText('Нет записи');
    expect(await reads()).toBe(1);
    await popup.close(); popup = await openPopup(tabId);
    await expect(popup.locator('.activity-account-entry')).toHaveCount(1);
    expect(await reads()).toBe(1, 'reopening reuses the same account snapshot, not another GET');
    const stored = await worker.evaluate(async () => (await chrome.storage.local.get('resume-bulk'))['resume-bulk']);
    expect(stored.userId).toBe(18);
    expect(Object.keys(stored.byAnime)).toEqual(['4343']);
    await fitPopup(popup, 850);
    await popup.screenshot({ path: testInfo.outputPath('account-calendar-ru.png'), fullPage: true });
    await worker.evaluate(async () => {
      const cache = (await chrome.storage.local.get('resume-bulk'))['resume-bulk'];
      const now = new Date(cache.byAnime['4343'].watched_at);
      // The server stores save times at whole-second precision.
      now.setMilliseconds(0);
      cache.byAnime['4343'].watched_at = now.toISOString();
      await chrome.storage.local.set({ 'resume-bulk': cache });
      const day = [now.getFullYear(), now.getMonth() + 1, now.getDate()]
        .map((part) => String(part).padStart(2, '0')).join('-');
      await (globalThis as any).AniRekoTestHooks.seedLocalHistory({ records: {}, days: {
        [day]: { watchedSeconds: 120, episodeKeys: ['local::7'], details: [
          { animeId: 4343, title: 'Аниме из аккаунта', episode: 7, voice: 'Account Voice',
            watchedSeconds: 120, position: 1259.6, duration: 1440, observedAt: now.getTime() - 150 },
        ] },
      } });
    });
    await popup.close(); popup = await openPopup(tabId);
    await expect(popup.locator('#activity-heading')).toContainText('браузер + аккаунт');
    await expect(popup.locator('.activity-entry').filter({ hasText: 'Аниме из аккаунта' })).toHaveCount(1);
    await expect(popup.locator('.activity-account-entry')).toHaveCount(0);
    await worker.evaluate(async () => {
      const history = (await chrome.storage.local.get('watch-history'))['watch-history'];
      const [day] = Object.values(history.days) as { details: { position: number }[] }[];
      day.details[0].position = 120;
      await (globalThis as any).AniRekoTestHooks.seedLocalHistory(history);
    });
    await popup.close(); popup = await openPopup(tabId);
    await expect(popup.locator('#activity-entries')).toContainText('Последняя позиция: 2:00 из 24:00');
    await expect(popup.locator('.activity-account-entry')).toContainText('Сохранённая позиция: 21:00 из 24:00');
    await worker.evaluate(async () => {
      const history = (await chrome.storage.local.get('watch-history'))['watch-history'];
      const [day] = Object.values(history.days) as { details: { position: number; observedAt: number }[] }[];
      const detail = day.details[0];
      detail.position = 1260;
      const observedAt = new Date(detail.observedAt);
      observedAt.setHours(observedAt.getHours() < 12 ? 22 : 2, 0, 0, 0);
      detail.observedAt = observedAt.getTime();
      await (globalThis as any).AniRekoTestHooks.seedLocalHistory(history);
    });
    await popup.close(); popup = await openPopup(tabId);
    await expect(popup.locator('.activity-entry').filter({ hasText: 'Аниме из аккаунта' })).toHaveCount(2);
    await worker.evaluate(async () => { await chrome.storage.local.set({ 'auto-mark': false }); });
    await expect(popup.locator('.activity-account-entry')).toHaveCount(0);
    await expect(popup.locator('#week-chart .has-account-records')).toHaveCount(0);
    expect(await reads()).toBe(1);
  } finally { await popup?.close(); await page.close(); }
});

test('keeps open settings during a player refresh and saves diagnostics once', async () => {
  const { page, tabId } = await localPopupPage('TestUser', '', false);
  const popup = await context.newPage();
  const diagnostics = popup.locator('#diagnostics-setting');
  const persistedDiagnostics = () => worker.evaluate(async () =>
    (await chrome.storage.local.get('privacy-consent'))['privacy-consent']?.diagnostics);
  let restoreDiagnostics = false;
  try {
    await popup.addInitScript(() => {
      const send = chrome.runtime.sendMessage.bind(chrome.runtime);
      chrome.runtime.sendMessage = ((message: any, ...args: any[]) => {
        if (message?.type === 'popup-update-preferences' && message.operation === 'set-diagnostics') {
          const count = Number(sessionStorage.getItem('diagnostics-write-count') || 0);
          sessionStorage.setItem('diagnostics-write-count', String(count + 1));
        }
        return (send as (...args: any[]) => any)(message, ...args);
      }) as typeof chrome.runtime.sendMessage;
    });
    await popup.goto(`chrome-extension://${extensionId}/popup.html?tabId=${tabId}&testOrigin=${encodeURIComponent(siteBase)}`);
    const toggle = popup.locator('#settings-toggle');
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await openSettings(popup);
    await expect(diagnostics).toBeVisible();
    await expect(diagnostics).toBeEnabled();
    await expect(diagnostics).not.toBeChecked();
    expect((await storedTabState(tabId))?.player?.playbackStarted ?? false).toBe(false);

    const player = page.frameLocator('#main-player');
    await Promise.all([
      popup.waitForEvent('domcontentloaded'),
      player.locator('#main-video').evaluate(video => (video as HTMLVideoElement).play()),
    ]);
    await expect.poll(async () => (await storedTabState(tabId))?.player?.playing).toBe(true);
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
    await expect(diagnostics).toBeVisible();
    await expect(diagnostics).toBeEnabled();
    restoreDiagnostics = true;
    await Promise.all([popup.waitForEvent('domcontentloaded'), diagnostics.click()]);
    await expect.poll(persistedDiagnostics).toBe(true);
    await expect(diagnostics).toBeChecked();
    expect(await popup.evaluate(() => sessionStorage.getItem('diagnostics-write-count'))).toBe('1');
    // The panel stays open, so the changed switch remains in view.
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  } finally {
    try {
      // Consent survives the worker's per-test reset. Undo this test's write through the UI.
      if (restoreDiagnostics && await persistedDiagnostics() === true) {
        await openSettings(popup);
        await expect(diagnostics).toBeChecked();
        await Promise.all([popup.waitForEvent('domcontentloaded'), diagnostics.click()]);
        await expect.poll(persistedDiagnostics).toBe(false);
      }
    } finally {
      await popup.close();
      await page.close();
    }
  }
});

for (const signedIn of [false, true]) {
test(`diagnostics choice stays available below sync after onboarding (${signedIn ? 'account' : 'guest'})`, async ({}, testInfo) => {
  const originalConsent = await worker.evaluate(async () => (await chrome.storage.local.get('privacy-consent'))['privacy-consent']);
  await worker.evaluate(async (signedIn) => {
    if (signedIn) await fetch((globalThis as any).AniRekoRuntimeConfig.apiBase + '/__test/session?on=1&user=18');
    await chrome.storage.local.set({ 'auto-mark': signedIn, 'sync-account': { id: 18, name: 'Synthetic' },
      'preference-sentinel': { keep: true } });
  }, signedIn);
  const page = await context.newPage();
  let popup: Page | null = null;
  try {
    await page.goto(`${siteBase}/anime.html`);
    const tabId = await extensionTabId(`${siteBase}/*`);
    await waitForDetectorReady(tabId);
    const documentTimeOrigin = await page.evaluate(() => performance.timeOrigin);
    popup = await openPopup(tabId);
    await expect(popup.locator('#privacy-disclosure')).toBeHidden();
    await openSettings(popup);
    await expect(popup.locator('#diagnostics-option')).toBeVisible();
    await expect(popup.locator('#diagnostics-setting')).not.toBeChecked();
    await expect(popup.locator('#diagnostics-setting')).toBeEnabled();
    if (signedIn) await expect(popup.locator('#auto-mark')).toBeChecked();
    else await expect(popup.locator('#auto-mark')).toBeDisabled();
    const boxes = await popup.evaluate(() => ({
      sync: document.getElementById('automark')!.getBoundingClientRect().bottom,
      diagnostics: document.getElementById('diagnostics-option')!.getBoundingClientRect().top,
    }));
    expect(boxes.sync).toBeLessThanOrEqual(boxes.diagnostics);
    await Promise.all([popup.waitForEvent('domcontentloaded'), popup.locator('#diagnostics-setting').check()]);
    await expect(popup.locator('#diagnostics-setting')).toBeChecked();
    await expect.poll(async () => (await worker.evaluate(async () =>
      (await chrome.storage.local.get('privacy-consent'))['privacy-consent'])).diagnostics).toBe(true);
    await popup.close(); popup = await openPopup(tabId);
    await expect(popup.locator('#diagnostics-setting')).toBeChecked();
    await fitPopup(popup, 900);
    await popup.screenshot({ path: testInfo.outputPath('persistent-diagnostics-ru.png'), fullPage: true });
    // A tab-state update can reload the popup while opening settings. The
    // unchecked markup of that new document does not mean the write happened.
    const persistedDiagnostics = () => worker.evaluate(async () =>
      (await chrome.storage.local.get('privacy-consent'))['privacy-consent']?.diagnostics);
    await expect(async () => {
      if (await persistedDiagnostics() === true) {
        await openSettings(popup);
        const toggle = popup.locator('#diagnostics-setting');
        await expect(toggle).toBeEnabled({ timeout: 1000 });
        await Promise.all([
          popup.waitForEvent('domcontentloaded', { timeout: 3000 }),
          toggle.uncheck({ timeout: 1000 }),
        ]);
      }
      expect(await persistedDiagnostics()).toBe(false);
    }).toPass({ timeout: 10_000 });
    await popup.close(); popup = await openPopup(tabId);
    await expect(popup.locator('#diagnostics-setting')).not.toBeChecked();
    const saved = await worker.evaluate(async () => chrome.storage.local.get([
      'privacy-consent', 'auto-mark', 'sync-account', 'preference-sentinel',
    ]));
    expect(saved['privacy-consent'].acceptedAt).toBe(originalConsent.acceptedAt);
    expect(saved['auto-mark']).toBe(signedIn);
    expect(saved['sync-account'].id).toBe(18);
    expect(saved['preference-sentinel']).toEqual({ keep: true });
    expect(await page.evaluate(() => performance.timeOrigin)).toBe(documentTimeOrigin);
    expect(await worker.evaluate(async () => (await (await fetch(
      (globalThis as any).AniRekoRuntimeConfig.apiBase + '/__test/diagnostics')).json()))).toEqual([]);
  } finally {
    await popup?.close(); await page.close();
    await worker.evaluate(async (consent) => { await chrome.storage.local.set({ 'privacy-consent': consent }); }, originalConsent);
  }
});
}

test('renders the English manifest and popup for an English Chrome UI', async ({}, testInfo) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'anireko-extension-en-'));
  const englishExtensionPath = path.join(root, 'extension');
  const englishProfilePath = path.join(root, 'profile');
  fs.cpSync(sourceExtensionPath, englishExtensionPath, { recursive: true });
  let englishContext: BrowserContext | null = null;
  try {
    englishContext = await chromium.launchPersistentContext(englishProfilePath, {
      channel: 'chromium',
      headless: true,
      locale: 'en-US',
      args: [
        '--lang=en-US',
        `--disable-extensions-except=${englishExtensionPath}`,
        `--load-extension=${englishExtensionPath}`,
      ],
    });
    const englishWorker = englishContext.serviceWorkers()[0]
      || await englishContext.waitForEvent('serviceworker');
    const englishExtensionId = new URL(englishWorker.url()).host;
    const englishPopup = await englishContext.newPage();
    await englishPopup.goto(`chrome-extension://${englishExtensionId}/popup.html`);

    await expect(englishPopup.locator('html')).toHaveAttribute('lang', 'en');
    await expect(englishPopup.locator('.brand h1')).toHaveText('AniReko');
    await expect(englishPopup.locator('#privacy-accept')).toHaveText('Turn on AniReko');
    await expect(englishPopup.locator('#anime-check-title')).toHaveText('Enable AniReko');
    await expect(englishPopup.locator('#page-recovery')).toBeHidden();
    await expect(englishPopup.locator('#privacy-policy')).toHaveAttribute(
      'href', 'https://anireko.com/en/privacy#browser-extension',
    );
    await expect.poll(() => englishWorker.evaluate(() => chrome.runtime.getManifest().name))
      .toBe('AniReko — Anime Tracker');
    // Presentation-only fixture: the real popup renderer and English i18n with
    // deterministic local state; no matcher or live service claim is made.
    const preview = await englishContext.newPage();
    await preview.addInitScript(() => {
      const title = 'A very long anime title which should remain fully readable and leave enough room for the primary action';
      const pageUrl = 'https://layout.example.test/watch';
      const state = { navigationToken: 'fixture-token', pageUrl, recognition: { title, episode: 1 },
        match: { status: 'ok', exact: true, animeId: 1, slug: 'fixture', title, year: 2024 },
        player: { player: 'HTML5', playing: false, playbackStarted: true, episode: 1,
          currentTime: 20, duration: 1200, progress: 20 / 1200 } };
      chrome.tabs.get = async () => ({ id: 1, url: pageUrl } as chrome.tabs.Tab);
      chrome.tabs.sendMessage = async () => ({ ok: true, documentUrl: pageUrl, documentToken: 'fixture-token' });
      chrome.storage.local.get = async () => ({ 'privacy-consent': { version: 1, acceptedAt: 1 }, 'start-screen': { version: 1 }, 'watch-history': { records: {}, days: {} } });
      chrome.storage.session.get = async () => ({ 'tab:1': state });
      chrome.runtime.sendMessage = async (message: any) => message.type === 'popup-runtime-info'
        ? { ok: true, payload: { siteBase: 'https://anireko.com', localWriteRevision: 'fixture' } }
        : { ok: false };
    });
    await preview.goto(`chrome-extension://${englishExtensionId}/popup.html?tabId=1`);
    await expect(preview.locator('#title')).toContainText('A very long anime title');
    const englishGeometry = [];
    for (const width of [POPUP_WIDTH]) {
      await fitPopup(preview, 850);
      const geometry = await preview.evaluate(() => {
        const box = (selector: string) => {
          const rect = document.querySelector(selector)!.getBoundingClientRect();
          return { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
        };
        return { header: box('.brand'), anime: box('#anime-check'), title: box('#title'),
          player: box('#player-check'), button: box('#anime-primary-action'),
          viewport: document.documentElement.clientWidth, scroll: document.documentElement.scrollWidth };
      });
      await testInfo.attach(`compact-geometry-en-${width}`, { body: JSON.stringify(geometry), contentType: 'application/json' });
      const screenshot = testInfo.outputPath(`compact-long-title-en-${width}.png`);
      await preview.screenshot({ path: screenshot, fullPage: true });
      await testInfo.attach(`compact-long-title-en-${width}`, { path: screenshot, contentType: 'image/png' });
      englishGeometry.push(geometry);
    }
    await expect(englishPopup.locator('.brand h1')).toHaveText('AniReko');
    await expect(englishPopup.locator('#account-chip')).toBeHidden();
    for (const geometry of englishGeometry) {
      expect(geometry.header.height).toBeLessThanOrEqual(32);
      expect(geometry.button.height).toBeGreaterThanOrEqual(38);
      expect(geometry.title.x - geometry.anime.x).toBeLessThan(16);
      expect(geometry.player.height).toBeLessThanOrEqual(81);
      expect(geometry.scroll).toBeLessThanOrEqual(geometry.viewport);
    }
    await preview.locator('#anime-primary-action').focus();
    await expect(preview.locator('#anime-primary-action')).toBeFocused();
  } finally {
    await englishContext?.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('toolbar popup opens at its natural width', async () => {
  const inspector = await context.newPage();
  try {
    await inspector.goto(`chrome-extension://${extensionId}/popup.html`);
    await worker.evaluate(() => chrome.action.openPopup());
    await expect.poll(() => inspector.evaluate(() => {
      const [popup] = chrome.extension.getViews({ type: 'popup' });
      if (!popup?.document.body) return null;
      const body = popup.document.body.getBoundingClientRect().width;
      // The real popup window must fit the page: nothing cut off on the right.
      return popup.innerWidth >= popup.document.documentElement.scrollWidth ? body : `clipped ${popup.innerWidth}`;
    })).toBe(POPUP_WIDTH);
  } finally {
    await inspector.evaluate(() => chrome.extension.getViews({ type: 'popup' }).forEach(popup => popup.close()));
    await inspector.close();
  }
});

test('compact popup keeps a long recognized title and action usable at 360 and 390', async ({}, testInfo) => {
  const { page, tabId } = await localPopupPage('TestUser', '', true, '/compact-anime.html');
  let popup: Page | null = null;
  const longTitle = 'Очень длинное название аниме, которое должно полностью помещаться без обрезки и освобождать место для основной кнопки';
  try {
    popup = await openPopup(tabId);
    await expect(popup.locator('#title')).toHaveText(longTitle);
    await fitPopup(popup, 850);
    await expect.poll(() => popup!.locator('body').evaluate(node => node.getBoundingClientRect().width)).toBe(390);
    await fitPopup(popup, 850);
    await expect.poll(() => popup!.evaluate(() => {
      const brand = document.querySelector('.brand')!.getBoundingClientRect();
      const card = document.querySelector('#anime-check')!.getBoundingClientRect();
      const root = document.documentElement;
      return { brandAboveCard: brand.bottom <= card.top, horizontalOverflow: root.scrollWidth - root.clientWidth };
    })).toEqual({ brandAboveCard: true, horizontalOverflow: 0 });
    const geometries = [];
    for (const width of [POPUP_WIDTH]) {
      await fitPopup(popup, 850);
      const geometry = await popup.evaluate(() => {
        const rect = (selector: string) => {
          const bounds = document.querySelector(selector)!.getBoundingClientRect();
          return { x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height };
        };
        return { header: rect('.brand'), anime: rect('#anime-check'), title: rect('#title'),
          player: rect('#player-check'), button: rect('#anime-primary-action'),
          viewport: document.documentElement.clientWidth, scroll: document.documentElement.scrollWidth };
      });
      await testInfo.attach(`compact-geometry-${width}`, { body: JSON.stringify(geometry), contentType: 'application/json' });
      const screenshot = testInfo.outputPath(`compact-long-title-ru-${width}.png`);
      await popup.screenshot({ path: screenshot, fullPage: true });
      await testInfo.attach(`compact-long-title-ru-${width}`, { path: screenshot, contentType: 'image/png' });
      geometries.push(geometry);
    }
    for (const geometry of geometries) {
      expect(geometry.header.height).toBeLessThanOrEqual(32);
      expect(geometry.button.height).toBeGreaterThanOrEqual(38);
      expect(geometry.title.x - geometry.anime.x).toBeLessThan(16);
      expect(geometry.button.width).toBeGreaterThan(geometry.anime.width - 30);
      expect(geometry.player.height).toBeLessThanOrEqual(81);
      expect(geometry.scroll).toBeLessThanOrEqual(geometry.viewport);
    }
    await popup.locator('#anime-primary-action').focus();
    await expect(popup.locator('#anime-primary-action')).toBeFocused();
    await expect(popup.locator('#match-change')).toBeVisible();
  } finally { await popup?.close(); await page.close(); }
});

test('recognizes anime before playback and confirms player after playback starts', async ({}, testInfo) => {
  const page = await context.newPage();
  await page.goto(`${siteBase}/anime.html`);
  const tabId = await extensionTabId(`${siteBase}/*`);
  // The popup renders once at load; wait for recognition (incl. the search
  // API mapping) to be persisted before opening it.
  await expect.poll(async () => (await storedTabState(tabId))?.match?.status ?? null).toBe('ok');
  await expect.poll(async () => Boolean((await storedTabState(tabId))?.player)).toBe(true);

  const popup = await openPopup(tabId);
  await expect(popup.locator('#anime-check')).toHaveClass(/success/);
  await expect(popup.locator('#anime-check')).toHaveClass(/anime-card/);
  await expect(popup.locator('#anime-check .recognized-only')).toBeVisible();
  await expect(popup.locator('#anime-check-detail')).toHaveText('Расхититель гробниц');
  await expect(popup.locator('#player-check')).not.toHaveClass(/success/);
  for (const width of [POPUP_WIDTH]) {
    await fitPopup(popup, 850);
    const geometry = await popup.evaluate(() => {
      const brand = document.querySelector('.brand')!.getBoundingClientRect();
      const card = document.querySelector('#anime-check')!.getBoundingClientRect();
      const title = document.querySelector('#title')!.getBoundingClientRect();
      const status = document.createRange();
      status.selectNodeContents(document.querySelector('#anime-check-title')!);
      return { brandAboveCard: brand.bottom <= card.top, aboveTitle: brand.bottom <= title.top,
        overlapsStatus: [...status.getClientRects()].some(rect => rect.left < brand.right && rect.right > brand.left
          && rect.top < brand.bottom && rect.bottom > brand.top) };
    });
    expect(geometry).toEqual({ brandAboveCard: true, aboveTitle: true, overlapsStatus: false });
  }
  await expect(popup.locator('#hint')).toBeHidden();
  await expect(popup.locator('#account-label')).toHaveText('Авторизация — через сайт AniReko');
  await openSettings(popup);
  await expect(popup.locator('#account-login')).toBeVisible();
  await expect(popup.locator('#account-login')).toHaveAttribute('href', `${apiBase}/ru/extension#anireko-login`);
  await expect(popup.locator('#header-login')).toHaveAttribute('href', `${apiBase}/ru/extension#anireko-login`);
  await fitPopup(popup, 850);
  const overflow = await popup.evaluate(() => {
    const root = document.documentElement;
    const width = root.clientWidth;
    const offenders = [...document.querySelectorAll('body *')].map(element => {
      const rect = element.getBoundingClientRect();
      return { tag: element.tagName, id: element.id, left: rect.left, right: rect.right, scrollWidth: element.scrollWidth, clientWidth: element.clientWidth };
    }).filter(element => element.left < 0 || element.right > width + 0.5).slice(0, 20);
    return { width, scrollWidth: root.scrollWidth, innerWidth, offenders };
  });
  if (overflow.scrollWidth > overflow.width) console.log('popup-overflow:', JSON.stringify(overflow));
  expect(overflow.scrollWidth <= overflow.width).toBe(true);
  // Re-measured like Chrome: the popup keeps its width, nothing spills sideways.
  await fitPopup(popup, 850);
  expect(await popup.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  await popup.evaluate(() => { const sheet = document.styleSheets[0]; sheet.insertRule('#account, #account button { font-family: Arial, sans-serif !important; }', sheet.cssRules.length); });
  try {
    expect(await popup.locator('#account').evaluate(e => getComputedStyle(e).fontFamily)).toContain('Arial');
    expect(await popup.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
    await popup.screenshot({ path: testInfo.outputPath('account-narrow-ru.png'), fullPage: true });
  } finally {
    await popup.evaluate(() => { const sheet = document.styleSheets[0]; sheet.deleteRule(sheet.cssRules.length - 1); });
  }
  await fitPopup(popup, 850);
  const waitingScreenshot = testInfo.outputPath('compact-player-waiting-ru.png');
  await popup.screenshot({ path: waitingScreenshot, fullPage: true });
  await testInfo.attach('compact-player-waiting-ru', { path: waitingScreenshot, contentType: 'image/png' });

  await setSyntheticPlayback(page.frameLocator('#main-player'), '#main-video', {
    currentTime: 60,
    paused: true,
  });
  // Assert exact seek while the real media clock is stationary, then start it.
  await waitForPlayerProgress(tabId, 60 / 310);
  await setSyntheticPlayback(page.frameLocator('#main-player'), '#main-video', {
    currentTime: 60,
    paused: false,
  });
  await expect.poll(async () => {
    const history = await worker.evaluate(async () => (await chrome.storage.local.get('watch-history'))['watch-history']);
    const record = Object.values(history?.records || {})[0] as { watchedSeconds?: number } | undefined;
    return record?.watchedSeconds || 0;
  }, { timeout: 25_000 }).toBeGreaterThan(3);
  // The popup owns semantic-transition reloads through storage.onChanged.
  // A second test-driven reload races the extension navigation and can abort it.
  await expect(popup.locator('#playback-row')).toBeVisible();
  await expect(popup.locator('#episode')).toHaveText('Серия 2');
  await expect(popup.locator('#status')).toHaveText('смотрю');
  await expect(popup.locator('#progress')).toHaveAttribute('aria-valuenow', /\d+\.\d/);
  let popupReloads = 0;
  popup.on('framenavigated', (frame) => {
    if (frame === popup.mainFrame()) popupReloads += 1;
  });
  await worker.evaluate(async (key) => {
    const stored = await chrome.storage.session.get(key);
    const next = structuredClone(stored[key]);
    next.player.currentTime = next.player.duration * 0.42;
    next.player.progress = 0.42;
    await chrome.storage.session.set({ [key]: next });
  }, `tab:${tabId}`);
  await expect(popup.locator('#progress')).toHaveAttribute('aria-valuenow', '42.0');
  await popup.waitForTimeout(250);
  expect(popupReloads).toBe(0);
  await expect(popup.locator('#title')).toHaveText('Расхититель гробниц');
  await expect(popup.locator('.anime-meta #anime-year')).toHaveText('2024');
  await expect(popup.locator('#anireko-match')).toBeHidden();
  const yearBox = await popup.locator('#anime-year').boundingBox();
  const actionBox = await popup.locator('#anime-primary-action').boundingBox();
  expect(yearBox!.y + yearBox!.height).toBeLessThanOrEqual(actionBox!.y);
  await expect(popup.locator('#anime-primary-action')).toHaveText('Открыть в AniReko →');
  await expect(popup.locator('#anime-primary-action'))
    .toHaveAttribute('href', `${apiBase}/ru/anime/tomb-raider-4242`);
  await expect(popup.locator('#voice')).toHaveText('AniTime Voice');
  await expect(popup.locator('.local-pill')).toHaveText('локально');
  await expect(popup.locator('#account-label')).toHaveText('Авторизация — через сайт AniReko');
  await openSettings(popup);
  await expect(popup.locator('#account-login')).toBeVisible();
  await expect(popup.locator('#auto-mark')).toBeDisabled();
  // Fail closed: до явной привязки аккаунта синхронизация выключена.
  await expect(popup.locator('#auto-mark')).not.toBeChecked();
  // Guests have no personalized recommendation.
  await expect(popup.locator('#taste-match')).toBeHidden();
  const history = await worker.evaluate(async () => (await chrome.storage.local.get('watch-history'))['watch-history']);
  const record = Object.values(history.records)[0] as {
    voice?: string;
    mediaSeconds?: number;
    skips?: Array<{ from: number; to: number; opening: boolean }>;
    playbackRate?: number;
  };
  expect(record.voice).toBe('AniTime Voice');
  // KAN-702 behavioral profiling is deliberately absent until it has a real
  // product consumer and its own consent.
  expect(record.skips).toBeUndefined();
  expect(record.mediaSeconds).toBeUndefined();
  expect(record.playbackRate).toBeUndefined();
  await popup.close();
  await page.close();
});

test('associates the relayed Kodik episode with the visible nested video', async () => {
  const page = await context.newPage();
  let popup: Page | undefined;
  try {
    const url = `${siteBase}/kodik-anime.html`;
    await page.goto(url);
    const tabId = await extensionTabId(url);
    await waitForDetectorReady(tabId);
    const video = page.frameLocator('#outer-player').frameLocator('#nested-video-frame');
    await setSyntheticPlayback(video, '#nested-video', { currentTime: 155, paused: false });
    await expect.poll(async () => (await storedTabState(tabId))?.player?.episode).toBe(7);
    popup = await openPopup(tabId);
    await expect(popup.locator('#playback-row')).toBeVisible();
    await expect(popup.locator('#progress-time')).toHaveText(/2:\d{2}\s*\/\s*5:10/u);
    await expect(popup.locator('#episode')).toHaveText('Серия 7');
  } finally { await popup?.close(); await page.close(); }
});

test('Kodik same-src reload does not expose an unlabeled resume after the next relay', async () => {
  const page = await context.newPage();
  let popup: Page | undefined;
  try {
    const url = siteBase + '/kodik-anime.html';
    await page.goto(url);
    const tabId = await extensionTabId(url);
    await expect.poll(async () => (await storedTabState(tabId))?.match?.animeId).toBe(4242);
    const outer = page.locator('#outer-player');
    const nested = page.frameLocator('#outer-player').frameLocator('#nested-video-frame');
    await setSyntheticPlayback(nested, '#nested-video', { currentTime: 155, paused: false });
    await expect.poll(async () => (await storedTabState(tabId))?.player)
      .toMatchObject({ episode: 7, playing: true });
    await expect.poll(async () => (await storedTabState(tabId))?.player?.currentTime ?? 0).toBeGreaterThanOrEqual(155);
    await setSyntheticPlayback(nested, '#nested-video', { currentTime: 160, paused: true });
    await expect.poll(() => worker.evaluate(async () => {
      const history = (await chrome.storage.local.get('watch-history'))['watch-history'];
      return Object.values(history?.records || {}).some((row: any) =>
        row.episode === 7 && row.lastLaunch?.position >= 160);
    })).toBe(true);
    const newWrapper = page.waitForEvent('framenavigated', frame => frame.url().endsWith('/kodik-wrapper.html'));
    await outer.evaluate(element => { (element as HTMLIFrameElement).contentWindow!.location.reload(); });
    await newWrapper;
    await expect.poll(async () => (await storedTabState(tabId))?.player?.episode ?? null).toBeNull();
    await nested.locator('#nested-video').evaluate((_, origin) => {
      parent.postMessage({ key: 'kodik_player_current_episode', value: { episode: 8 } }, origin);
    }, siteBase);
    await expect.poll(async () => (await storedTabState(tabId))?.player?.episode).toBe(8);
    popup = await openPopup(tabId);
    await expect(popup.locator('#episode')).toHaveText('Серия 8');
    const previousPosition = popup.locator('#last-launch-position:visible, #resume:visible');
    await expect.poll(async () => (await previousPosition.allTextContents()).some(text => text.includes('Серия 7 · 2:40'))).toBe(true);
    await expect(popup.locator('#playback-row')).toBeHidden();
    expect(await popup.locator('#resume:visible').allTextContents()).not.toContainEqual(expect.stringMatching(/^2:35/u));
    const history = await worker.evaluate(async () => {
      const stored = (await chrome.storage.local.get('watch-history'))['watch-history'];
      return Object.values(stored?.records || {}).filter((row: any) => row.animeId === 4242)
        .map((row: any) => ({
          episode: row.episode, position: row.position, lastLaunchPosition: Math.round(row.lastLaunch?.position ?? -1),
        }));
    });
    expect(history).toContainEqual(expect.objectContaining({ episode: 7, lastLaunchPosition: 160 }));
    expect(history.some(row => row.episode === null || (row.episode === 8 && row.position > 0))).toBe(false);
  } finally { await popup?.close(); await page.close(); }
});

test('a neutral wrapper retains visible Kodik playback past the frame report TTL', async () => {
  test.setTimeout(60_000);
  const page = await context.newPage();
  let popup: Page | undefined;
  try {
    const url = siteBase + '/kodik-anime.html';
    await page.goto(url);
    const tabId = await extensionTabId(url);
    const nested = page.frameLocator('#outer-player').frameLocator('#nested-video-frame');
    await setSyntheticPlayback(nested, '#nested-video', { currentTime: 155, paused: false });
    await expect.poll(async () => (await storedTabState(tabId))?.player)
      .toMatchObject({ episode: 7, frameVisible: true, playing: true });
    const wrapperReport = async () => Object.values((await storedTabState(tabId))?.frameReports || {})
      .find((report: any) => report.documentUrl.endsWith('/kodik-wrapper.html')) as { observedAt: number } | undefined;
    const initialReport = (await wrapperReport())!.observedAt;
    await expect.poll(() => Date.now() - initialReport, { timeout: 25_000 }).toBeGreaterThan(21_000);
    await setSyntheticPlayback(nested, '#nested-video', { currentTime: 185, paused: true });
    await expect.poll(async () => (await storedTabState(tabId))?.player)
      .toMatchObject({ episode: 7, frameVisible: true, currentTime: 185 });
    expect((await wrapperReport())!.observedAt).toBeGreaterThan(initialReport + 5_000);
    popup = await openPopup(tabId);
    await expect(popup.locator('#episode')).toHaveText('Серия 7');
    await expect(popup.locator('#progress-time')).toContainText('3:05');
  } finally { await popup?.close(); await page.close(); }
});

async function reloadKodikWrapper(page: Page, mode: 'held' | 'early' | 'direct') {
  const wrapper = page.frameLocator('#outer-player');
  await wrapper.locator('body').evaluate((_, next) => sessionStorage.setItem('kodik-wrapper-fixture', next), mode);
  const navigated = page.waitForEvent('framenavigated', frame => frame.url().endsWith('/kodik-wrapper.html'));
  await page.locator('#outer-player').evaluate(element => { (element as HTMLIFrameElement).contentWindow!.location.reload(); });
  await navigated;
  await wrapper.locator(mode === 'direct' ? '#player_kodik' : '#replacement').waitFor({ state: 'attached' });
}

for (const relayBeforeVisibility of [true, false]) {
  test(`Kodik same-src reload never reuses the old timer when relay arrives ${relayBeforeVisibility ? 'before' : 'after'} the replacement visibility`, async () => {
    const page = await context.newPage();
    let popup: Page | undefined;
    try {
      const url = siteBase + '/kodik-anime.html';
      await page.goto(url);
      const tabId = await extensionTabId(url);
      const wrapper = page.frameLocator('#outer-player');
      const nested = wrapper.frameLocator('#nested-video-frame');
      const player = async () => (await storedTabState(tabId))?.player;
      await setSyntheticPlayback(nested, '#nested-video', { currentTime: 155, paused: false });
      await expect.poll(player).toMatchObject({ episode: 7, frameVisible: true, playing: true });
      await setSyntheticPlayback(nested, '#nested-video', { currentTime: 160, paused: true });
      await expect.poll(player).toMatchObject({ episode: 7, currentTime: 160 });
      const predecessorId = (await player()).documentId;
      await reloadKodikWrapper(page, relayBeforeVisibility ? 'early' : 'held');
      const mountVideo = async () => {
        await wrapper.locator('#replacement').evaluate((mount, base) => {
          const child = document.createElement('iframe');
          child.id = 'nested-video-frame';
          child.width = '800';
          child.height = '450';
          child.src = base + '/kodik-video.html';
          mount.append(child);
        }, apiBase);
        await nested.locator('#nested-video').waitFor();
        await expect.poll(async () => Object.values((await storedTabState(tabId))?.players || {})
          .some((candidate: any) => candidate.documentId !== predecessorId
            && candidate.frameUrl.endsWith('/kodik-video.html') && candidate.frameVisible === true)).toBe(true);
      };
      if (!relayBeforeVisibility) {
        await mountVideo();
        await wrapper.locator('#replacement').evaluate((_, origin) => {
          parent.postMessage({ key: 'kodik_player_current_episode', value: { episode: 8 } }, origin);
        }, siteBase);
      }
      await expect.poll(async () => {
        const current = await player();
        return [current?.episode, current?.currentTime > 0, current?.playing === true];
      }).toEqual([8, false, false]);
      popup = await openPopup(tabId);
      await expect(popup.locator('#episode')).toHaveText('Серия 8');
      await expect(popup.locator('#playback-row')).toBeHidden();
      await popup.close();
      popup = undefined;
      if (relayBeforeVisibility) await mountVideo();
      await setSyntheticPlayback(nested, '#nested-video', { currentTime: 31, paused: false });
      await setSyntheticPlayback(nested, '#nested-video', { currentTime: 31, paused: true });
      await expect.poll(async () => {
        const current = await player();
        return [current?.episode, Math.round(current?.currentTime ?? -1)];
      }).toEqual([8, 31]);
      const history = await worker.evaluate(async () => {
        const saved = (await chrome.storage.local.get('watch-history'))['watch-history'];
        return Object.values(saved?.records || {}).filter((row: any) => row.animeId === 4242)
          .map((row: any) => [row.episode, Math.round(row.position)]);
      });
      expect(history).toHaveLength(2);
      expect(history).toEqual(expect.arrayContaining([[7, 160], [8, 31]]));
    } finally { await popup?.close(); await page.close(); }
  });
}

test('a neutral wrapper receives dedicated Kodik relays without forwarding them', async () => {
  const page = await context.newPage();
  let popup: Page | undefined;
  try {
    const url = siteBase + '/kodik-anime.html';
    await page.goto(url);
    const tabId = await extensionTabId(url);
    await reloadKodikWrapper(page, 'direct');
    const nested = page.frameLocator('#outer-player').frameLocator('#nested-video-frame');
    await setSyntheticPlayback(nested, '#nested-video', { currentTime: 155, paused: false });
    await expect.poll(async () => (await storedTabState(tabId))?.player)
      .toMatchObject({ episode: 7, frameVisible: true, playing: true });
    popup = await openPopup(tabId);
    await expect(popup.locator('#episode')).toHaveText('Серия 7');
    await expect(popup.locator('#progress-time')).toContainText('2:35');
  } finally { await popup?.close(); await page.close(); }
});

test('Kodik preserves episode-less playback for an identified movie', async () => {
  await fetch(apiBase + '/__test/cycle-history?movie=1');
  const page = await context.newPage();
  let popup: Page | undefined;
  try {
    const url = siteBase + '/kodik-anime.html';
    await page.goto(url);
    const tabId = await extensionTabId(url);
    await expect.poll(async () => (await storedTabState(tabId))?.match?.type).toBe('MOVIE');
    const nested = page.frameLocator('#outer-player').frameLocator('#nested-video-frame');
    await nested.locator('#nested-video').evaluate(() => {
      // This movie never emits the series relay.
      document.addEventListener('playing', event => event.stopPropagation(), { capture: true });
    });
    await setSyntheticPlayback(nested, '#nested-video', { currentTime: 155, paused: false });
    await expect.poll(async () => (await storedTabState(tabId))?.player)
      .toMatchObject({ episode: null, playing: true, frameVisible: true });
    popup = await openPopup(tabId);
    await expect(popup.locator('#playback-row')).toBeVisible();
    await expect(popup.locator('#progress-time')).toHaveText(/2:\d{2}\s*\/\s*5:10/u);
  } finally { await popup?.close(); await page.close(); }
});

test('a Kodik relay holds repeated old-generation samples until the same video really reloads', async () => {
  const page = await context.newPage();
  let popup: Page | undefined;
  try {
    const url = siteBase + '/kodik-anime.html';
    await page.goto(url);
    const tabId = await extensionTabId(url);
    const nested = page.frameLocator('#outer-player').frameLocator('#nested-video-frame');
    const video = nested.locator('#nested-video');
    const player = async () => (await storedTabState(tabId))?.player;
    await setSyntheticPlayback(nested, '#nested-video', { currentTime: 155, paused: false });
    await expect.poll(player).toMatchObject({ episode: 7, frameVisible: true, playing: true });
    await setSyntheticPlayback(nested, '#nested-video', { currentTime: 160, paused: true });
    await expect.poll(async () => Math.round((await player())?.currentTime ?? -1)).toBe(160);
    const original = await player();
    const relayNext = () => video.evaluate((_, origin) => {
      parent.postMessage({ key: 'kodik_player_current_episode', value: { episode: 8 } }, origin);
    }, siteBase);
    await relayNext();
    await expect.poll(async () => (await player())?.episode).toBe(8);
    await video.evaluate(media => {
      const element = media as HTMLVideoElement;
      element.playbackRate = 1.25;
      element.dispatchEvent(new Event('pause'));
      element.dispatchEvent(new Event('pause'));
    });
    const readHistory = () => worker.evaluate(async () => {
      const saved = (await chrome.storage.local.get('watch-history'))['watch-history'];
      return Object.values(saved?.records || {}).filter((row: any) => row.animeId === 4242)
        .map((row: any) => [row.episode, Math.round(row.position)]);
    });
    await worker.evaluate(id => (globalThis as any).AniRekoTestHooks.waitForTabWork(id), tabId);
    expect((await player())?.currentTime ?? null).toBeNull();
    expect(await readHistory()).toEqual([[7, 160]]);
    popup = await openPopup(tabId);
    await expect(popup.locator('#episode')).toHaveText('Серия 8');
    await expect(popup.locator('#playback-row')).toBeHidden();
    await popup.close();
    popup = undefined;

    await video.evaluate(async element => {
      const media = element as HTMLVideoElement;
      const loaded = new Promise<void>(resolve => media.addEventListener('loadedmetadata', () => resolve(), { once: true }));
      media.dataset.kodikManualRelay = 'true';
      media.load();
      await loaded;
    });

    await setSyntheticPlayback(nested, '#nested-video', { currentTime: 31, paused: false });
    await setSyntheticPlayback(nested, '#nested-video', { currentTime: 31, paused: true });
    await expect.poll(async () => {
      const current = await player();
      return [current?.episode, Math.round(current?.currentTime ?? -1)];
    }).toEqual([8, 31]);
    expect(await player()).toMatchObject({ documentId: original.documentId, playerInstanceId: original.playerInstanceId });
    expect((await player())?.mediaGeneration).toBeGreaterThan(original.mediaGeneration);
    const history = await readHistory();
    expect(history).toHaveLength(2);
    expect(history).toEqual(expect.arrayContaining([[7, 160], [8, 31]]));
    popup = await openPopup(tabId);
    await expect(popup.locator('#episode')).toHaveText('Серия 8');
    await expect(popup.locator('#progress-time')).toContainText('0:31');
  } finally { await popup?.close(); await page.close(); }
});

for (const firstPosition of [0, 21]) {
  test(`Kodik holds fresh media at ${firstPosition}s before its new episode relay`, async () => {
    const page = await context.newPage();
    let popup: Page | undefined;
    try {
      const url = siteBase + '/kodik-anime.html';
      await page.goto(url);
      const tabId = await extensionTabId(url);
      const nested = page.frameLocator('#outer-player').frameLocator('#nested-video-frame');
      const video = nested.locator('#nested-video');
      const player = async () => (await storedTabState(tabId))?.player;
      const play = async (position: number) => {
        await setSyntheticPlayback(nested, '#nested-video', { currentTime: position, paused: false });
        await setSyntheticPlayback(nested, '#nested-video', { currentTime: position, paused: true });
      };
      const history = () => worker.evaluate(async () => {
        const stored = (await chrome.storage.local.get('watch-history'))['watch-history'];
        return Object.values(stored?.records || {}).filter((row: any) => row.animeId === 4242)
          .map((row: any) => [row.episode, Math.round(row.position)]);
      });
      await play(160);
      await expect.poll(history).toContainEqual([7, 160]);
      const old = await player();
      const before = await history();
      await video.evaluate(async element => {
        const media = element as HTMLVideoElement;
        media.dataset.kodikManualRelay = 'true';
        const loaded = new Promise<void>(resolve => media.addEventListener('loadedmetadata', () => resolve(), { once: true }));
        media.load();
        await loaded;
      });
      await play(firstPosition);
      await worker.evaluate(id => (globalThis as any).AniRekoTestHooks.waitForTabWork(id), tabId);
      expect(await history()).toEqual(before);
      popup = await openPopup(tabId);
      await expect(popup.locator('#playback-row')).toBeHidden();
      await popup.close();
      popup = undefined;
      // Force another top visibility observation. It still carries the old episode.
      await page.evaluate(() => window.dispatchEvent(new Event('resize')));
      if (firstPosition > 0) await play(25);
      await worker.evaluate(id => (globalThis as any).AniRekoTestHooks.waitForTabWork(id), tabId);
      expect(await history()).toEqual(before);

      await video.evaluate((_, origin) => {
        parent.postMessage({ key: 'kodik_player_current_episode', value: { episode: 8 } }, origin);
      }, siteBase);
      await expect.poll(async () => (await player())?.episode).toBe(8);
      await play(38);
      await expect.poll(async () => {
        const current = await player();
        return [current?.episode, Math.round(current?.currentTime ?? -1)];
      }).toEqual([8, 38]);
      expect((await player())?.mediaGeneration).toBeGreaterThan(old.mediaGeneration);
      const after = await history();
      expect(after).toHaveLength(2);
      expect(after).toEqual(expect.arrayContaining([[7, 160], [8, 38]]));
      popup = await openPopup(tabId);
      await expect(popup.locator('#episode')).toHaveText('Серия 8');
      await expect(popup.locator('#progress-time')).toContainText('0:38');
    } finally { await popup?.close(); await page.close(); }
  });

}

for (const transition of ['media-first', 'relay-first', 'relay-return', 'zero-then-return',
  'anonymous-media-first', 'anonymous-same-source'] as const) {
  test(`Kodik preserves logical playback across ${transition}`, async () => {
    const page = await context.newPage();
    let popup: Page | undefined;
    try {
      const url = siteBase + '/kodik-anime.html';
      await page.goto(url);
      const tabId = await extensionTabId(url);
      const nested = page.frameLocator('#outer-player').frameLocator('#nested-video-frame');
      const selector = 'video[data-logical-fixture]';
      const anonymous = transition.startsWith('anonymous-');
      const mediaFirst = transition === 'media-first' || transition === 'anonymous-media-first';
      await nested.locator('#nested-video').evaluate((element, useAnonymous) => {
        element.setAttribute('data-logical-fixture', '');
        if (useAnonymous) element.removeAttribute('id');
      }, anonymous);
      const video = nested.locator(selector);
      const player = async () => (await storedTabState(tabId))?.player;
      const history = () => worker.evaluate(async () => {
        const saved = (await chrome.storage.local.get('watch-history'))['watch-history'];
        return Object.values(saved?.records || {}).filter((row: any) => row.animeId === 4242)
          .map((row: any) => [row.episode, Math.round(row.position)]);
      });
      const play = async (position: number) => {
        await setSyntheticPlayback(nested, selector, { currentTime: position, paused: false });
        await setSyntheticPlayback(nested, selector, { currentTime: position, paused: true });
      };
      const relay = (episode: number) => video.evaluate((_, data) => {
        parent.postMessage({ key: 'kodik_player_current_episode', value: { episode: data.episode } }, data.origin);
      }, { episode, origin: siteBase });
      const waitForWorker = () => worker.evaluate(id => (globalThis as any).AniRekoTestHooks.waitForTabWork(id), tabId);

      if (transition === 'media-first') {
        // A live peer in the same container must keep its own slot.
        await video.evaluate(async element => {
          const peer = element.cloneNode() as HTMLVideoElement;
          peer.id = 'kodik-sibling-video';
          peer.removeAttribute('data-logical-fixture');
          const loaded = new Promise<void>(resolve => peer.addEventListener('loadedmetadata', () => resolve(), { once: true }));
          element.before(peer);
          await loaded;
        });
      }
      await play(160);
      await expect.poll(history).toEqual([[7, 160]]);
      const original = await player();
      await video.evaluate(element => { (element as HTMLVideoElement).dataset.kodikManualRelay = 'true'; });
      if (!mediaFirst) {
        await relay(8);
        await expect.poll(async () => (await player())?.episode).toBe(8);
        await play(170);
        await waitForWorker();
        expect(await history()).toEqual([[7, 160]]);
      }

      if (transition === 'zero-then-return') {
        const reload = () => video.evaluate(async element => {
          const media = element as HTMLVideoElement;
          const loaded = new Promise<void>(resolve => media.addEventListener('loadedmetadata', () => resolve(), { once: true }));
          media.load();
          await loaded;
        });
        await reload();
        await expect.poll(async () => (await player())?.kodikBinding?.episode).toBe(8);
        expect(await history()).toEqual([[7, 160]]);
        await relay(7);
        await expect.poll(async () => (await player())?.episode).toBe(7);
        await reload();
        await play(15);
        await expect.poll(history).toEqual([[7, 15]]);
        await play(65);
        await expect.poll(history).toEqual([[7, 65]]);
      } else if (transition === 'relay-return') {
        await relay(7);
        await expect.poll(async () => (await player())?.episode).toBe(7);
        await play(173);
        await expect.poll(history).toEqual([[7, 173]]);
        expect(await player()).toMatchObject({
          episode: 7, playerInstanceId: original.playerInstanceId, mediaGeneration: original.mediaGeneration,
        });
      } else {
        await video.evaluate(async (element, unchangedSource) => {
          const replacement = element.cloneNode() as HTMLVideoElement;
          if (!unchangedSource) replacement.src = '/episode.mp4?asset=next-kodik-media';
          const loaded = new Promise<void>(resolve => replacement.addEventListener('loadedmetadata', () => resolve(), { once: true }));
          element.replaceWith(replacement);
          await loaded;
        }, transition === 'anonymous-same-source');
        if (transition === 'anonymous-same-source') {
          await play(170);
          await waitForWorker();
          expect(await history()).toEqual([[7, 160]]);
          popup = await openPopup(tabId);
          await expect(popup.locator('#playback-row')).toBeHidden();
          await popup.close();
          popup = undefined;
          await video.evaluate(async element => {
            const media = element as HTMLVideoElement;
            const loaded = new Promise<void>(resolve => media.addEventListener('loadedmetadata', () => resolve(), { once: true }));
            media.src = '/episode.mp4?asset=next-kodik-media';
            await loaded;
          });
        }
        if (mediaFirst) {
          await play(21);
          if (anonymous) {
            await page.evaluate(() => document.dispatchEvent(new CustomEvent('episodechange', { detail: { episode: 7 } })));
          }
          await waitForWorker();
          expect(await history()).toEqual([[7, 160]]);
          popup = await openPopup(tabId);
          await expect(popup.locator('#playback-row')).toBeHidden();
          await popup.close();
          popup = undefined;
          await relay(8);
          await expect.poll(async () => (await player())?.episode).toBe(8);
        }
        await play(38);
        await expect.poll(history).toEqual(expect.arrayContaining([[7, 160], [8, 38]]));
        expect(await history()).toHaveLength(2);
        expect(await player()).toMatchObject({ episode: 8, documentId: original.documentId });
        expect((await player())?.playerInstanceId).not.toBe(original.playerInstanceId);
        if (transition === 'media-first') {
          const peers = Object.values((await storedTabState(tabId))?.players || {}).filter((entry: any) =>
            entry.documentId === original.documentId);
          expect(peers).toHaveLength(2);
          expect(peers.some((entry: any) => entry.playerInstanceId === original.playerInstanceId)).toBe(false);
        }
      }
      popup = await openPopup(tabId);
      const returned = transition === 'relay-return' || transition === 'zero-then-return';
      await expect(popup.locator('#episode')).toHaveText(returned ? 'Серия 7' : 'Серия 8');
      await expect(popup.locator('#progress-time')).toContainText(
        transition === 'zero-then-return' ? '1:05' : returned ? '2:53' : '0:38');
    } finally { await popup?.close(); await page.close(); }
  });
}

for (const mode of ['child reload', 'first visibility after two reloads', 'a hidden early relay',
  'hidden child reload', 'recreated iframe', 'new video id', 'new video wrapper', 'swap before remove'] as const) {
  test(`Kodik requires fresh relay evidence after ${mode}`, async () => {
    const page = await context.newPage();
    let popup: Page | undefined;
    try {
      const url = siteBase + '/kodik-anime.html';
      await page.goto(url);
      const tabId = await extensionTabId(url);
      const wrapper = page.frameLocator('#outer-player');
      const nested = wrapper.frameLocator('#nested-video-frame');
      const selector = 'video[data-kodik-active-fixture]';
      const activateVideo = () => nested.locator('#nested-video').evaluate(element => {
        element.setAttribute('data-kodik-active-fixture', '');
      });
      await activateVideo();
      const video = nested.locator(selector);
      const state = () => storedTabState(tabId);
      const history = () => worker.evaluate(async () => {
        const saved = (await chrome.storage.local.get('watch-history'))['watch-history'];
        return Object.values(saved?.records || {}).filter((row: any) => row.animeId === 4242)
          .map((row: any) => [row.episode, Math.round(row.position)]);
      });
      const pauseAt = async (position: number) => {
        await setSyntheticPlayback(nested, selector, { currentTime: position, paused: false });
        await setSyntheticPlayback(nested, selector, { currentTime: position, paused: true });
      };
      const settle = () => worker.evaluate(id => (globalThis as any).AniRekoTestHooks.waitForTabWork(id), tabId);
      const outer = page.locator('#outer-player');
      const early = mode === 'a hidden early relay';
      const overlappingSwap = mode === 'swap before remove';
      const pendingPosition = mode === 'child reload' ? 21 : 25;
      const startsHidden = early || mode === 'first visibility after two reloads';
      const childReplacement = mode === 'child reload' || mode === 'hidden child reload' || mode === 'recreated iframe';
      const newSlot = mode === 'new video id' || mode === 'new video wrapper' || mode === 'swap before remove';
      const relayNext = () => video.evaluate((_, origin) => {
        parent.postMessage({ key: 'kodik_player_current_episode', value: { episode: 8 } }, origin);
      }, siteBase);
      if (startsHidden) {
        await outer.evaluate(element => { (element as HTMLIFrameElement).hidden = true; });
        await page.evaluate(() => window.dispatchEvent(new Event('resize')));
      }
      await pauseAt(160);
      await expect.poll(async () => (await state())?.frames?.[0]?.episode).toBe(7);
      const originalDocument = await video.evaluate(element => element.ownerDocument.defaultView!.performance.timeOrigin);
      const before = startsHidden ? [] : [[7, 160]];
      await expect.poll(history).toEqual(before);

      if (mode === 'hidden child reload') {
        await outer.evaluate(element => { (element as HTMLIFrameElement).hidden = true; });
        await page.evaluate(() => window.dispatchEvent(new Event('resize')));
        await expect.poll(async () => (await state())?.frames?.[0]?.visible).toBe(false);
      }
      if (childReplacement) {
        await wrapper.locator('#nested-video-frame').evaluate((element, recreate) => {
          const iframe = element as HTMLIFrameElement;
          if (recreate) iframe.replaceWith(iframe.cloneNode());
          else iframe.src = iframe.src;
        }, mode === 'recreated iframe');
        await expect.poll(() => nested.locator('#nested-video').evaluate(element =>
          element.ownerDocument.defaultView!.performance.timeOrigin).catch(() => originalDocument)).not.toBe(originalDocument);
        await activateVideo();
      } else if (newSlot) {
        await video.evaluate(async (element, kind) => {
          const original = element as HTMLVideoElement;
          const replacement = original.cloneNode() as HTMLVideoElement;
          original.removeAttribute('data-kodik-active-fixture');
          original.setAttribute('data-kodik-predecessor-fixture', '');
          if (kind === 'new video id') replacement.id = 'nested-video-replacement';
          replacement.src = '/episode.mp4?asset=kodik-new-slot';
          replacement.dataset.kodikManualRelay = 'true';
          const loaded = new Promise<void>(resolve => replacement.addEventListener('loadedmetadata', () => resolve(), { once: true }));
          if (kind === 'new video wrapper') {
            const parent = document.createElement('section');
            parent.append(replacement);
            original.replaceWith(parent);
          } else if (kind === 'swap before remove') original.after(replacement);
          else original.replaceWith(replacement);
          await loaded;
        }, mode);
      }
      await video.evaluate(element => { (element as HTMLVideoElement).dataset.kodikManualRelay = 'true'; });
      if (early) {
        await relayNext();
        await expect.poll(async () => (await state())?.frames?.[0]?.episode).toBe(8);
      }
      if (startsHidden) {
        for (const position of early ? [38] : [21, 25]) {
          await video.evaluate(async element => {
            const media = element as HTMLVideoElement;
            const loaded = new Promise<void>(resolve => media.addEventListener('loadedmetadata', () => resolve(), { once: true }));
            media.load();
            await loaded;
          });
          await pauseAt(position);
          await settle();
        }
        expect(await history()).toEqual(before);
        await outer.evaluate(element => { (element as HTMLIFrameElement).hidden = false; });
      } else {
        await pauseAt(pendingPosition);
        await settle();
        expect(await history()).toEqual(before);
        if (overlappingSwap) {
          await relayNext();
          await expect.poll(async () => (await state())?.frames?.[0]?.episode).toBe(8);
          await pauseAt(30);
          await settle();
          expect(await history()).toEqual(before);
          await nested.locator('[data-kodik-predecessor-fixture]').evaluate(element => element.remove());
        }
        if (mode === 'hidden child reload') {
          await outer.evaluate(element => { (element as HTMLIFrameElement).hidden = false; });
        }
      }
      await page.evaluate(() => window.dispatchEvent(new Event('resize')));
      await expect.poll(async () => (await state())?.frames?.[0]).toMatchObject({ visible: true, episode: early || overlappingSwap ? 8 : 7 });
      if (!early && !overlappingSwap) {
        await pauseAt(pendingPosition);
        await settle();
        expect(await history()).toEqual(before);
        popup = await openPopup(tabId);
        await expect(popup.locator('#playback-row')).toBeHidden();
        await popup.close();
        popup = undefined;
        await relayNext();
        await expect.poll(async () => (await state())?.frames?.[0]?.episode).toBe(8);
      }
      await pauseAt(38);
      await expect.poll(history).toEqual(expect.arrayContaining([...before, [8, 38]]));
      expect(await history()).toHaveLength(before.length + 1);
      popup = await openPopup(tabId);
      await expect(popup.locator('#episode')).toHaveText('Серия 8');
      await expect(popup.locator('#progress-time')).toContainText('0:38');
    } finally { await popup?.close(); await page.close(); }
  });
}

test('a live Kodik sibling cannot claim a relay for the existing owner', async () => {
  const page = await context.newPage();
  let popup: Page | undefined;
  try {
    const url = siteBase + '/kodik-anime.html';
    await page.goto(url);
    const tabId = await extensionTabId(url);
    const nested = page.frameLocator('#outer-player').frameLocator('#nested-video-frame');
    const original = nested.locator('#nested-video');
    const state = () => storedTabState(tabId);
    const history = () => worker.evaluate(async () => {
      const saved = (await chrome.storage.local.get('watch-history'))['watch-history'];
      return Object.values(saved?.records || {}).filter((row: any) => row.animeId === 4242)
        .map((row: any) => [row.episode, Math.round(row.position)]);
    });
    const pauseAt = async (selector: string, position: number) => {
      await setSyntheticPlayback(nested, selector, { currentTime: position, paused: false });
      await setSyntheticPlayback(nested, selector, { currentTime: position, paused: true });
    };
    const settle = () => worker.evaluate(id => (globalThis as any).AniRekoTestHooks.waitForTabWork(id), tabId);
    const relayEight = () => original.evaluate((_, origin) => {
      parent.postMessage({ key: 'kodik_player_current_episode', value: { episode: 8 } }, origin);
    }, siteBase);
    await pauseAt('#nested-video', 160);
    await expect.poll(history).toEqual([[7, 160]]);
    await original.evaluate(async element => {
      const owner = element as HTMLVideoElement;
      owner.dataset.kodikManualRelay = 'true';
      const sibling = owner.cloneNode() as HTMLVideoElement;
      sibling.id = 'kodik-live-sibling';
      sibling.src = '/episode.mp4?asset=kodik-live-sibling';
      const loaded = new Promise<void>(resolve => sibling.addEventListener('loadedmetadata', () => resolve(), { once: true }));
      owner.after(sibling);
      await loaded;
    });
    await pauseAt('#kodik-live-sibling', 91);
    await settle();
    expect(await history()).toEqual([[7, 160]]);

    // Reorder one real old visibility report behind the new relay.
    await worker.evaluate(() => {
      const runtime = globalThis as any;
      const queue = runtime.queueSensorMessage;
      const hold: any = {
        release: () => { if (hold.pending) queue(...hold.pending); hold.pending = null; },
        restore: () => { runtime.queueSensorMessage = queue; delete runtime.kodikOwnerRelayHold; },
      };
      runtime.kodikOwnerRelayHold = hold;
      runtime.queueSensorMessage = (...args: any[]) => {
        const [message] = args;
        if (!hold.captured && message.type === 'frame-visibility'
          && message.frames.some((frame: any) => frame.kodik && frame.episode === 7)) {
          hold.captured = true;
          hold.pending = args;
          return;
        }
        return queue(...args);
      };
    });
    await page.evaluate(() => window.dispatchEvent(new Event('resize')));
    await expect.poll(() => worker.evaluate(() => (globalThis as any).kodikOwnerRelayHold.captured)).toBe(true);
    await relayEight();
    await expect.poll(async () => (await state())?.frames?.[0]?.episode).toBe(8);
    await pauseAt('#kodik-live-sibling', 97);
    await settle();
    const afterFirstSibling = await history();
    await worker.evaluate(() => (globalThis as any).kodikOwnerRelayHold.release());
    await pauseAt('#nested-video', 170);
    await pauseAt('#kodik-live-sibling', 101);
    await settle();
    expect(afterFirstSibling).toEqual([[7, 160]]);
    expect(await history()).toEqual([[7, 160]]);
    expect((await state())?.frames?.[0]?.episode).toBe(8);
    popup = await openPopup(tabId);
    await expect(popup.locator('#playback-row')).toBeHidden();
    await popup.close();
    popup = undefined;

    await original.evaluate(async element => {
      const owner = element as HTMLVideoElement;
      const loaded = new Promise<void>(resolve => owner.addEventListener('loadedmetadata', () => resolve(), { once: true }));
      owner.src = '/episode.mp4?asset=kodik-owner-episode-eight';
      await loaded;
    });
    await pauseAt('#nested-video', 38);
    await expect.poll(history).toEqual([[7, 160], [8, 38]]);
    await relayEight();
    await pauseAt('#kodik-live-sibling', 107);
    await settle();
    expect(await history()).toEqual([[7, 160], [8, 38]]);
    popup = await openPopup(tabId);
    await expect(popup.locator('#episode')).toHaveText('Серия 8');
    await expect(popup.locator('#progress-time')).toContainText('0:38');
  } finally {
    await worker.evaluate(() => (globalThis as any).kodikOwnerRelayHold?.restore()).catch(() => {});
    await popup?.close();
    await page.close();
  }
});

for (const { overlap, reorder, siblingChange } of [
  { overlap: false, reorder: false, siblingChange: '' },
  { overlap: true, reorder: false, siblingChange: '' },
  { overlap: true, reorder: true, siblingChange: '' },
  { overlap: false, reorder: false, siblingChange: 'reload' },
  { overlap: false, reorder: false, siblingChange: 'source change' },
]) {
  test(`Kodik preserves ownership after removing A with an unchanged sibling${reorder ? ' and a late close' : overlap ? ' and an overlapping replacement' : siblingChange ? ' after its ' + siblingChange : ''}`, async () => {
    const page = await context.newPage();
    let popup: Page | undefined;
    try {
      const url = siteBase + '/kodik-anime.html';
      await page.goto(url);
      const tabId = await extensionTabId(url);
      const nested = page.frameLocator('#outer-player').frameLocator('#nested-video-frame');
      const original = nested.locator('[data-owner-fixture]');
      const history = () => worker.evaluate(async () => {
        const saved = (await chrome.storage.local.get('watch-history'))['watch-history'];
        return Object.values(saved?.records || {}).filter((row: any) => row.animeId === 4242)
          .map((row: any) => [row.episode, Math.round(row.position)]);
      });
      const pauseAt = async (selector: string, position: number) => {
        await setSyntheticPlayback(nested, selector, { currentTime: position, paused: false });
        await setSyntheticPlayback(nested, selector, { currentTime: position, paused: true });
      };
      const settle = () => worker.evaluate(id => (globalThis as any).AniRekoTestHooks.waitForTabWork(id), tabId);
      await nested.locator('#nested-video').evaluate(element => element.setAttribute('data-owner-fixture', ''));
      await pauseAt('[data-owner-fixture]', 160);
      await expect.poll(history).toEqual([[7, 160]]);
      await original.evaluate(async element => {
        const owner = element as HTMLVideoElement;
        owner.dataset.kodikManualRelay = 'true';
        const sibling = document.createElement('video');
        sibling.id = 'unchanged-sibling';
        sibling.muted = true;
        sibling.style.cssText = owner.style.cssText;
        sibling.src = '/episode.mp4?asset=unchanged-sibling';
        const loaded = new Promise<void>(resolve => sibling.addEventListener('loadedmetadata', () => resolve(), { once: true }));
        owner.after(sibling);
        await loaded;
      });
      await pauseAt('#unchanged-sibling', 91);
      await settle();
      expect(await history()).toEqual([[7, 160]]);
      if (overlap) {
        await original.evaluate(async element => {
          const owner = element as HTMLVideoElement;
          const replacement = owner.cloneNode() as HTMLVideoElement;
          replacement.removeAttribute('data-owner-fixture');
          replacement.setAttribute('data-replacement-fixture', '');
          replacement.src = '/episode.mp4?asset=overlap-replacement';
          const loaded = new Promise<void>(resolve => replacement.addEventListener('loadedmetadata', () => resolve(), { once: true }));
          owner.after(replacement);
          await loaded;
        });
        await pauseAt('[data-replacement-fixture]', 25);
      }
      if (reorder) {
        await worker.evaluate(() => {
          const runtime = globalThis as any;
          const queue = runtime.queueSensorMessage;
          const hold: any = {
            release: () => { if (hold.pending) queue(...hold.pending); hold.pending = null; },
            restore: () => { runtime.queueSensorMessage = queue; delete runtime.kodikCloseHold; },
          };
          runtime.kodikCloseHold = hold;
          runtime.queueSensorMessage = (...args: any[]) => {
            if (!hold.captured && args[0].reason === 'player-close') {
              hold.captured = true;
              hold.pending = args;
              return;
            }
            if (args[0].reason === 'pause' && args[0].locallyVisible === false
              && args[0].playerInstanceId === hold.pending?.[0].playerInstanceId) {
              hold.detachedPauseAt = args[0].observedAt;
            }
            return queue(...args);
          };
        });
        await original.evaluate(element => {
          (globalThis as any).detachedOwnerFixture = element;
          element.remove();
        });
        await expect.poll(() => worker.evaluate(() => (globalThis as any).kodikCloseHold.captured)).toBe(true);
        await nested.locator('#unchanged-sibling').evaluate(() => {
          (globalThis as any).detachedOwnerFixture.dispatchEvent(new Event('pause'));
        });
        await expect.poll(() => worker.evaluate(() => {
          const hold = (globalThis as any).kodikCloseHold;
          return hold.detachedPauseAt > hold.pending[0].observedAt;
        })).toBe(true);
        await settle();
      }
      await nested.locator('#unchanged-sibling').evaluate((_, origin) => {
        parent.postMessage({ key: 'kodik_player_current_episode', value: { episode: 8 } }, origin);
      }, siteBase);
      await expect.poll(async () => (await storedTabState(tabId))?.frames?.[0]?.episode).toBe(8);
      if (reorder) await worker.evaluate(() => (globalThis as any).kodikCloseHold.release());
      else await original.evaluate(element => element.remove());
      await expect.poll(async () => Object.values((await storedTabState(tabId))?.kodikRelayOwners || {})
        .some((owner: any) => Number.isFinite(owner.releasedAt))).toBe(true);
      if (siblingChange) {
        await nested.locator('#unchanged-sibling').evaluate(async (element, change) => {
          const media = element as HTMLVideoElement;
          const loaded = new Promise<void>(resolve => media.addEventListener('loadedmetadata', () => resolve(), { once: true }));
          if (change === 'reload') media.load();
          else media.src = '/episode.mp4?asset=unrelated-sibling-fresh-source';
          await loaded;
        }, siblingChange);
      }
      await pauseAt('#unchanged-sibling', 102);
      await settle();
      expect(await history()).toEqual([[7, 160]]);
      if (!overlap) {
        await nested.locator('#unchanged-sibling').evaluate(async element => {
          const replacement = element.cloneNode() as HTMLVideoElement;
          replacement.removeAttribute('id');
          replacement.setAttribute('data-replacement-fixture', '');
          replacement.dataset.kodikManualRelay = 'true';
          replacement.src = '/episode.mp4?asset=actual-later-replacement';
          const loaded = new Promise<void>(resolve => replacement.addEventListener('loadedmetadata', () => resolve(), { once: true }));
          element.after(replacement);
          await loaded;
        });
      }
      await pauseAt('[data-replacement-fixture]', 38);
      await expect.poll(history).toEqual([[7, 160], [8, 38]]);
      await pauseAt('#unchanged-sibling', 106);
      await settle();
      expect(await history()).toEqual([[7, 160], [8, 38]]);
      popup = await openPopup(tabId);
      await expect(popup.locator('#episode')).toHaveText('Серия 8');
      await expect(popup.locator('#progress-time')).toContainText('0:38');
    } finally {
      if (reorder) await worker.evaluate(() => (globalThis as any).kodikCloseHold?.restore()).catch(() => {});
      await popup?.close();
      await page.close();
    }
  });
}

for (const kind of ['unnamed', 'overlapping named', 'intermediate unnamed',
  'intermediate fork removing leaf with early relay', 'intermediate fork removing preview with early relay',
  'intermediate fork removing leaf with late relay', 'intermediate fork removing preview with late relay'] as const) {
  const overlap = kind === 'overlapping named';
  const intermediate = kind.startsWith('intermediate');
  const fork = kind.includes('fork');
  const removeLeaf = kind.includes('removing leaf');
  const earlyRelay = kind.includes('early relay');
  test(`Kodik admits a distinct iframe slot after ${kind} replacement`, async () => {
    const page = await context.newPage();
    let popup: Page | undefined;
    try {
      const url = siteBase + '/kodik-anime.html';
      await page.goto(url);
      const tabId = await extensionTabId(url);
      const wrapper = page.frameLocator('#outer-player');
      const branch = wrapper.frameLocator('iframe[data-current-frame-fixture]');
      const nested = intermediate ? branch.frameLocator('#leaf') : branch;
      const video = nested.locator('#nested-video');
      const state = () => storedTabState(tabId);
      const history = () => worker.evaluate(async () => {
        const saved = (await chrome.storage.local.get('watch-history'))['watch-history'];
        return Object.values(saved?.records || {}).filter((row: any) => row.animeId === 4242)
          .map((row: any) => [row.episode, Math.round(row.position)]);
      });
      const pauseAt = async (position: number, target = nested) => {
        await setSyntheticPlayback(target, '#nested-video', { currentTime: position, paused: false });
        await setSyntheticPlayback(target, '#nested-video', { currentTime: position, paused: true });
      };
      await wrapper.locator('#nested-video-frame').evaluate((element, useName) => {
        element.setAttribute('data-current-frame-fixture', '');
        if (!useName) element.removeAttribute('id');
      }, overlap);
      const relay = (episode: number) => intermediate
        ? wrapper.locator('body').evaluate((_, value) => {
          parent.postMessage({ key: 'kodik_player_current_episode', value: { episode: value } }, location.origin);
        }, episode)
        : video.evaluate((_, { origin, episode: value }) => {
          parent.postMessage({ key: 'kodik_player_current_episode', value: { episode: value } }, origin);
        }, { origin: siteBase, episode });
      if (intermediate) {
        await wrapper.locator('iframe[data-current-frame-fixture]').evaluate(element => {
          (element as HTMLIFrameElement).src = '/kodik-branch.html';
        });
        await video.evaluate(element => { (element as HTMLVideoElement).dataset.kodikManualRelay = 'true'; });
        await relay(7);
        await expect.poll(async () => (await state())?.frames?.[0]?.episode).toBe(7);
      }
      await pauseAt(160);
      await expect.poll(history).toEqual([[7, 160]]);
      const initial = await state();
      const actor = initial.player;
      const wrapperReport = (snap: any) => Object.values(snap?.frameReports || {})
        .find((report: any) => report.documentUrl.endsWith('/kodik-wrapper.html')) as any;
      const oldSlot = wrapperReport(initial).frames[0].frameSlotId;
      await worker.evaluate(oldDocumentId => {
        const runtime = globalThis as any;
        const originalSend = chrome.tabs.sendMessage;
        const queue = runtime.queueSensorMessage;
        const hold: any = { generationSeen: false, overlapSeen: false, previewSeen: false };
        const gate = new Promise<void>(resolve => { hold.release = resolve; });
        runtime.iframeReplacementHold = hold;
        chrome.tabs.sendMessage = (async (id: number, message: any, target: any) => {
          if (message.type === 'anireko-detector-status' && target?.documentId === oldDocumentId) await gate;
          return originalSend.call(chrome.tabs, id, message, target);
        }) as typeof chrome.tabs.sendMessage;
        runtime.queueSensorMessage = (...args: any[]) => {
          const [message, sender] = args;
          if (message.type === 'player-progress' && message.frameUrl.endsWith('/kodik-video.html')
            && sender.documentId !== oldDocumentId && message.readyState >= 1) hold.generationSeen = true;
          if (message.type === 'player-progress' && message.frameUrl.endsWith('/kodik-preview.html')
            && message.readyState >= 1) hold.previewSeen = true;
          if (message.type === 'frame-visibility' && message.pageUrl.endsWith('/kodik-wrapper.html')
            && message.frames.filter((frame: any) => frame.src.endsWith('/kodik-video.html')).length === 2) {
            hold.overlapSeen = true;
          }
          return queue(...args);
        };
        hold.restore = () => {
          hold.release();
          chrome.tabs.sendMessage = originalSend;
          runtime.queueSensorMessage = queue;
          delete runtime.iframeReplacementHold;
        };
      }, actor.documentId);
      await wrapper.locator('iframe[data-current-frame-fixture]').evaluate((element, overlaps) => {
        const replacement = element.cloneNode();
        element.removeAttribute('data-current-frame-fixture');
        element.setAttribute('data-old-frame-fixture', '');
        if (overlaps) element.after(replacement);
        else element.replaceWith(replacement);
      }, overlap);
      await video.evaluate(element => { (element as HTMLVideoElement).dataset.kodikManualRelay = 'true'; });
      await expect.poll(() => worker.evaluate(() => (globalThis as any).iframeReplacementHold.generationSeen)).toBe(true);
      if (fork && earlyRelay) await relay(8);
      const preview = branch.frameLocator('#preview');
      if (fork) {
        await branch.locator('body').evaluate(body => {
          const iframe = document.createElement('iframe');
          iframe.id = 'preview';
          iframe.src = (body.querySelector('#leaf') as HTMLIFrameElement).src.replace('kodik-video.html', 'kodik-preview.html');
          iframe.width = '780';
          iframe.height = '240';
          body.prepend(iframe);
          (body.querySelector('#leaf') as HTMLIFrameElement).height = '170';
        });
        await preview.locator('#nested-video').evaluate(element => { (element as HTMLVideoElement).dataset.kodikManualRelay = 'true'; });
        await expect.poll(() => worker.evaluate(() => (globalThis as any).iframeReplacementHold.previewSeen)).toBe(true);
      }
      if (overlap) {
        await expect.poll(() => worker.evaluate(() => (globalThis as any).iframeReplacementHold.overlapSeen)).toBe(true);
        await wrapper.locator('iframe[data-old-frame-fixture]').evaluate(element => element.remove());
      }
      await worker.evaluate(() => (globalThis as any).iframeReplacementHold.release());
      await expect.poll(async () => {
        const frames = wrapperReport(await state())?.frames;
        return frames?.length === 1 && Number.isInteger(frames[0].frameSlotId) && frames[0].frameSlotId !== oldSlot;
      }).toBe(true);
      await pauseAt(25);
      await expect.poll(async () => {
        const snapshot = await state();
        const owner = Object.values(snapshot?.kodikRelayOwners || {})[0] as any;
        const replacement = Object.values(snapshot?.players || {}).find((player: any) =>
          player.documentId !== actor.documentId && player.frameUrl.endsWith('/kodik-video.html')) as any;
        return Boolean(replacement && replacement.frameId !== actor.frameId && replacement.mediaStartedAt < owner?.releasedAt);
      }).toBe(true);
      expect(await history()).toEqual([[7, 160]]);
      if (fork) {
        const branchFrames = async () => {
          const report = Object.values((await state())?.frameReports || {})
            .find((entry: any) => entry.documentUrl.endsWith('/kodik-branch.html')) as any;
          return report?.frames?.length;
        };
        await expect.poll(branchFrames).toBe(2);
        if (!earlyRelay) await relay(8);
        await expect.poll(async () => (await state())?.frames?.[0]?.episode).toBe(8);
        await branch.locator(removeLeaf ? '#leaf' : '#preview').evaluate(element => element.remove());
        await expect.poll(branchFrames).toBe(1);
        const survivor = removeLeaf ? preview : nested;
        await pauseAt(102, survivor);
        await expect.poll(async () => {
          const players = Object.values((await state())?.players || {}) as any[];
          return players.some(player => player.frameUrl.endsWith(removeLeaf ? '/kodik-preview.html' : '/kodik-video.html')
            && player.reason === 'pause' && (player.kodikAwaitingEpisode || player.currentTime >= 102));
        }).toBe(true);
        expect(await history()).toEqual([[7, 160]]);
        popup = await openPopup(tabId);
        await expect(popup.locator('#playback-row')).toBeHidden();
        return;
      }
      await relay(8);
      await expect.poll(async () => (await state())?.frames?.[0]?.episode).toBe(8);
      await pauseAt(38);
      await expect.poll(history).toEqual([[7, 160], [8, 38]]);
      popup = await openPopup(tabId);
      await expect(popup.locator('#episode')).toHaveText('Серия 8');
      await expect(popup.locator('#progress-time')).toContainText('0:38');
    } finally {
      await worker.evaluate(() => (globalThis as any).iframeReplacementHold?.restore()).catch(() => {});
      await popup?.close();
      await page.close();
    }
  });
}

test('Kodik saves the previous position before a relayed episode switch', async () => {
  await fetch(apiBase + '/__test/session?on=1&user=18');
  await worker.evaluate(async () => {
    await chrome.storage.local.set({ 'auto-mark': true, 'sync-account': { id: 18, name: 'TestUser' } });
  });
  await fetch(apiBase + '/__test/cycle-history?resume=active&firstWatch=1&episode=7');
  const page = await context.newPage();
  try {
    const url = `${siteBase}/kodik-anime.html`;
    await page.goto(url);
    const tabId = await extensionTabId(url);
    await waitForDetectorReady(tabId);
    await expect.poll(async () => (await storedTabState(tabId))?.match?.animeId).toBe(4242);
    const popup = await openPopup(tabId);
    try {
      await expect.poll(() => worker.evaluate(async () =>
        (await chrome.storage.local.get('popup-history:18:4242'))['popup-history:18:4242']?.snapshot?.readiness)).toBe('ready');
    }
    finally { await popup.close(); }
    const video = page.frameLocator('#outer-player').frameLocator('#nested-video-frame');
    await setSyntheticPlayback(video, '#nested-video', { currentTime: 70, paused: false });
    await expect.poll(async () => (await storedTabState(tabId))?.player?.episode).toBe(7);
    await setSyntheticPlayback(video, '#nested-video', { currentTime: 145, paused: false });
    await expect.poll(async () => (await storedTabState(tabId))?.player?.currentTime).toBeGreaterThanOrEqual(145);
    await setSyntheticPlayback(video, '#nested-video', { currentTime: 210, paused: false });
    await expect.poll(() => worker.evaluate(async id =>
      (await chrome.storage.session.get(`tab-close-progress:${id}`))[`tab-close-progress:${id}`]?.request, tabId))
      .toMatchObject({ episode: 7, position_sec: expect.any(Number) });
    await expect.poll(() => worker.evaluate(async id =>
      (await chrome.storage.session.get(`tab-close-progress:${id}`))[`tab-close-progress:${id}`]?.request?.position_sec, tabId))
      .toBeGreaterThanOrEqual(210);
    await video.locator('#nested-video').evaluate((_, origin) => {
      parent.postMessage({ key: 'kodik_player_current_episode', value: { episode: 8 } }, origin);
    }, `http://127.0.0.2:${fixturePort}`);
    await expect.poll(async () => (await storedTabState(tabId))?.player?.episode).toBe(8);
    const remote = await (await fetch(apiBase + '/__test/cycle-history')).json();
    expect(remote.current.episode).toBe(7);
    expect(remote.current.position_sec).toBeGreaterThanOrEqual(210);
    expect(remote.current.position_sec).toBeLessThan(248);
  } finally { await page.close(); }
});

for (const replacementPath of ["/nested-video.html?replacement=1#player", "/nested-replacement.html"]) {
test(`a non-Kodik nested replacement retires its disconnected player at ${replacementPath}`, async () => {
  const page = await context.newPage();
  let popup: Page | undefined;
  try {
    const url = siteBase + '/nested-anime.html';
    await page.goto(url);
    const tabId = await extensionTabId(url);
    const wrapper = page.frameLocator('#outer-player');
    const nested = wrapper.frameLocator('#nested-video-frame');
    const state = () => storedTabState(tabId);
    await setSyntheticPlayback(nested, '#nested-video', { currentTime: 155, paused: false });
    await expect.poll(async () => (await state())?.player).toMatchObject({ playing: true, frameVisible: true, episode: 2 });
    const old = (await state()).player.documentId;
    await wrapper.locator('#nested-video-frame').evaluate((element, src) => {
      const replacement = element.cloneNode() as HTMLIFrameElement;
      replacement.src = src;
      element.replaceWith(replacement);
    }, apiBase + replacementPath);
    await setSyntheticPlayback(nested, '#nested-video', { currentTime: 31, paused: false });
    await setSyntheticPlayback(nested, '#nested-video', { currentTime: 31, paused: true });
    await expect.poll(async () => {
      const current = await state();
      return {
        oldPlayer: Object.values(current?.players || {}).some((player: any) => player.documentId === old),
        oldReport: Boolean(current?.frameReports?.[old]),
        episode: current?.player?.episode,
        time: Math.round(current?.player?.currentTime ?? -1),
      };
    }).toEqual({ oldPlayer: false, oldReport: false, episode: 2, time: 31 });
    popup = await openPopup(tabId);
    await expect(popup.locator('#episode')).toHaveText('Серия 2');
    await expect(popup.locator('#progress-time')).toContainText('0:31');
  } finally { await popup?.close(); await page.close(); }
});

}

test('connects playback through a visible two-level cross-origin iframe chain', async () => {
  const page = await context.newPage();
  await page.goto(`${siteBase}/nested-anime.html`);
  const tabId = await extensionTabId(`${siteBase}/*`);
  await expect.poll(async () => (await storedTabState(tabId))?.match?.status ?? null).toBe('ok');

  const nestedPlayer = page.frameLocator('#outer-player').frameLocator('#nested-video-frame');
  await setSyntheticPlayback(nestedPlayer, '#nested-video', {
    currentTime: 155,
    paused: false,
  });
  await waitForPlayerProgress(tabId, 0.5, { playing: true });

  await expect.poll(async () => {
    const state = await storedTabState(tabId);
    return {
      frameVisible: state?.player?.frameVisible ?? null,
      playbackStarted: state?.player?.playbackStarted ?? false,
      episode: state?.player?.episode ?? null,
    };
  }).toEqual({ frameVisible: true, playbackStarted: true, episode: 2 });

  // The popup reads a live snapshot, so hold the verified 50% position while it opens.
  await setSyntheticPlayback(nestedPlayer, '#nested-video', { currentTime: 155, paused: true, exact: true });
  await waitForPlayerProgress(tabId, 0.5);
  const popup = await openPopup(tabId);
  await expect(popup.locator('#playback-row')).toBeVisible();
  await expect(popup.locator('#progress')).toHaveAttribute('aria-valuenow', '50.0');
  await expect(popup.locator('#episode')).toHaveText('Серия 2');

  await page.frameLocator('#outer-player').locator('#nested-video-frame').evaluate((frame) => {
    (frame as HTMLIFrameElement).style.display = 'none';
  });
  await expect.poll(async () => {
    const state = await storedTabState(tabId);
    const nested = Object.values(state?.players || {}).find((player: any) => (
      player.frameUrl === `${apiBase}/nested-video.html`
    )) as { frameVisible?: boolean } | undefined;
    return nested?.frameVisible ?? null;
  }, { timeout: 10_000 }).not.toBe(true);
  // Observe the product-owned semantic reload; do not start a competing navigation.
  await expect(popup.locator('#player-check')).not.toHaveClass(/success/);
  await page.close();
  await popup.close();
});

test('activates a neutral wrapper when its nested player appears after the settled probes', async () => {
  const page = await context.newPage();
  await page.goto(`${siteBase}/lazy-nested-anime.html`);
  const tabId = await extensionTabId(`${siteBase}/*`);
  await expect.poll(async () => (await storedTabState(tabId))?.match?.status ?? null).toBe('ok');

  const nestedPlayer = page.frameLocator('#outer-player').frameLocator('#nested-video-frame');
  await expect(nestedPlayer.locator('#nested-video')).toBeVisible({ timeout: 15_000 });
  await setSyntheticPlayback(nestedPlayer, '#nested-video', {
    currentTime: 155,
    paused: false,
  });
  await waitForPlayerProgress(tabId, 0.5, { playing: true });
  await expect.poll(async () => (await storedTabState(tabId))?.player?.frameVisible ?? null)
    .toBe(true);
  await page.close();
});

test('falls back to player URL episode and labeled combobox voice', async () => {
  await worker.evaluate(async () => {
    await chrome.storage.local.set({
      'auto-mark': true,
      'sync-account': { id: 18, name: 'TestUser' },
    });
    await fetch((globalThis as any).AniRekoRuntimeConfig.apiBase + '/__test/session?on=1&user=18');
    await fetch((globalThis as any).AniRekoRuntimeConfig.apiBase + '/__test/cycle-history?resume=active&firstWatch=1');
  });
  const page = await context.newPage();
  await page.goto(`${siteBase}/url-metadata-anime.html`);
  const tabId = await extensionTabId(`${siteBase}/url-metadata-anime.html`);
  await expect.poll(async () => (await storedTabState(tabId))?.match?.status ?? null).toBe('ok');
  await waitForDetectorReady(tabId);

  await setSyntheticPlayback(page.frameLocator('#main-player'), '#url-video', {
    currentTime: 60,
    paused: false,
  });
  await waitForPlayerProgress(tabId, 60 / 310, { playing: true });
  await expect.poll(async () => {
    const state = await storedTabState(tabId);
    return {
      episode: state?.player?.episode ?? null,
      voice: state?.voice || state?.recognition?.voice || null,
    };
  }).toEqual({ episode: 8, voice: 'AniDUB' });

  await page.frameLocator('#main-player').locator('#url-video')
    .evaluate((video) => (video as HTMLVideoElement).pause());
  const readProgress = () => worker.evaluate(async () =>
    (await (await fetch((globalThis as any).AniRekoRuntimeConfig.apiBase + '/__test/cycle-history')).json()).posts);
  await expect.poll(async () => (await readProgress()).at(-1)?.episode ?? null).toBe(8);
  const urlDerivedProgress = (await readProgress()).at(-1);
  expect(urlDerivedProgress.voice).toBe('AniDUB');
  expect(JSON.stringify(urlDerivedProgress)).not.toContain('127.0.0.1');
  expect(JSON.stringify(urlDerivedProgress)).not.toContain('http');

  const popup = await openPopup(tabId);
  await expect(popup.locator('#episode')).toHaveText('Серия 8');
  await expect(popup.locator('#voice')).toHaveText('AniDUB');
  await popup.close();

  // A player navigation must recompute the fallback, while a later live
  // player message remains authoritative over the URL value.
  await page.locator('#main-player').evaluate((frame, src) => {
    frame.setAttribute('src', src);
  }, `${playerBase}/url-player.html?episode=9&translations=false`);
  await page.frameLocator('#main-player').locator('#url-video').waitFor();
  await setSyntheticPlayback(page.frameLocator('#main-player'), '#url-video', {
    currentTime: 70,
    paused: false,
  });
  await expect.poll(async () => (await storedTabState(tabId))?.player?.episode ?? null).toBe(9);
  await page.frameLocator('#main-player').locator('body').evaluate(() => {
    window.parent.postMessage({ eventType: 'selectEpisode', data: '5' }, '*');
  });
  await expect.poll(async () => (await storedTabState(tabId))?.player?.episode ?? null).toBe(5);
  await setSyntheticPlayback(page.frameLocator('#main-player'), '#url-video', {
    currentTime: 80,
    paused: false,
  });
  await expect.poll(async () => (await storedTabState(tabId))?.player?.currentTime ?? null)
    .toBeCloseTo(80, 1);
  expect((await storedTabState(tabId))?.player?.episode).toBe(5);
  // Same-document player SPA navigation invalidates the earlier authoritative
  // signal and recomputes the episode from the new document URL.
  await page.frameLocator('#main-player').locator('body').evaluate(() => {
    history.pushState({}, '', '/url-player.html?episode=10&translations=false');
  });
  await setSyntheticPlayback(page.frameLocator('#main-player'), '#url-video', {
    currentTime: 90,
    paused: false,
  });
  await expect.poll(async () => (await storedTabState(tabId))?.player?.episode ?? null).toBe(10);
  await page.close();
});

test('shows only an anime-not-found state and manually reports a recognition miss', async () => {
  const page = await context.newPage();
  await page.goto(`${siteBase}/generic-video.html`);
  const tabId = await extensionTabId(`${siteBase}/generic-video.html`);
  await expect.poll(async () => {
    const state = await storedTabState(tabId);
    return {
      title: state?.recognition?.title ?? null,
      videos: state?.probe?.videos ?? 0,
    };
  }, { timeout: 10_000 }).toEqual({ title: null, videos: 4 });

  // A previous tab may finish an already-dispatched session-info request just
  // after beforeEach reset. Clear counters at this test's observation boundary
  // so only requests caused by this generic-page popup are measured.
  await worker.evaluate(async () => {
    await fetch((globalThis as any).AniRekoRuntimeConfig.apiBase + '/__test/reset');
  });
  const popup = await openPopup(tabId);
  await expect(popup.locator('#anime-check-title')).toHaveText('Аниме не найдено');
  await expect(popup.locator('#anime-check')).toHaveClass(/anime-card/);
  await expect(popup.locator('#anime-check .recognized-only')).toBeHidden();
  await expect(popup.locator('#not-found-report')).toBeVisible();
  for (const selector of [
    '#player-check', '#stats-card', '#anime-fields', '#hint', '#account', '#automark',
  ]) {
    await expect(popup.locator(selector)).toBeHidden();
  }

  const before = await worker.evaluate(async () =>
    (await (await fetch((globalThis as any).AniRekoRuntimeConfig.apiBase + '/__test/request-counts')).json()));
  expect(before).toMatchObject({ search: 0, sessionInfo: 0, diagnostics: 0 });

  await popup.locator('#report-anime-miss').click();
  await expect(popup.locator('#report-anime-miss')).toHaveText('Отправлено, спасибо');
  const diagnostics = await worker.evaluate(async () =>
    (await (await fetch((globalThis as any).AniRekoRuntimeConfig.apiBase + '/__test/diagnostics')).json()));
  expect(diagnostics).toHaveLength(1);
  expect(diagnostics[0]).toMatchObject({
    report_kind: 'anime_missing',
    page_url: `${siteBase}/generic-video.html`,
    title: '',
    anime_id: null,
    probe: { videos: 4 },
  });
  expect(diagnostics[0]).not.toHaveProperty('host');

  const after = await worker.evaluate(async () =>
    (await (await fetch((globalThis as any).AniRekoRuntimeConfig.apiBase + '/__test/request-counts')).json()));
  expect(after).toMatchObject({ search: 0, sessionInfo: 0, diagnostics: 1 });
  await popup.close();
  await page.close();
});

test('one click reports a recognized page without a player and keeps secrets out', async ({}, testInfo) => {
  const page = await context.newPage();
  const address = `${siteBase}/broken-anime.html?ep=5&token=secret-value`;
  await page.goto(`${address}#comments`);
  const tabId = await extensionTabId(address);
  await expect.poll(async () => {
    const state = await storedTabState(tabId);
    return Boolean(state?.recognition?.title && state?.probe);
  }).toBe(true);
  // Only the shell of the player goes away, so no player is left to find.
  await page.locator('#opaque-player').evaluate(frame => frame.remove());
  const popup = await openPopup(tabId);
  const button = popup.locator('#report-player-miss');
  await expect(button).toBeVisible();
  await expect(button).toHaveText('Сообщить: плеер не найден');
  await expect(popup.locator('#not-found-report')).toBeHidden();
  await fitPopup(popup, 850);
  expect(await popup.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  const screenshot = testInfo.outputPath('report-player-miss-ru.png');
  await popup.screenshot({ path: screenshot, fullPage: true });
  await testInfo.attach('report-player-miss-ru', { path: screenshot, contentType: 'image/png' });
  await worker.evaluate(async () => {
    await fetch((globalThis as any).AniRekoRuntimeConfig.apiBase + '/__test/reset');
  });
  await button.click();
  await expect(button).toHaveText('Отправлено, спасибо');
  const reports = await worker.evaluate(async () =>
    (await (await fetch((globalThis as any).AniRekoRuntimeConfig.apiBase + '/__test/diagnostics')).json()));
  expect(reports).toHaveLength(1);
  expect(reports[0]).toMatchObject({ report_kind: 'player_missing',
    page_url: `${siteBase}/broken-anime.html?ep=5&token=removed` });
  expect(reports[0].title).toContain('Расхититель гробниц');
  expect(JSON.stringify(reports[0])).not.toContain('secret-value');
  await popup.close();
  await page.close();
});

test('detects a disconnected old document despite saved recognition and recovers only after confirmation', async ({}, testInfo) => {
  const page = await context.newPage();
  await page.goto(`${siteBase}/anime.html`);
  const tabId = await extensionTabId(`${siteBase}/anime.html`);
  await expect.poll(async () => (await storedTabState(tabId))?.match?.status).toBe('ok');
  const savedTitle = (await storedTabState(tabId)).recognition.title;
  // Use the production shutdown path: its old document remains mounted and
  // session recognition remains saved, but the detector no longer responds.
  await worker.evaluate(async (id) => {
    await chrome.tabs.sendMessage(id, { type: 'anireko-disable-detector' }, { frameId: 0 });
    await fetch((globalThis as any).AniRekoRuntimeConfig.apiBase + '/__test/reset');
  }, tabId);
  let navigations = 0;
  page.on('framenavigated', (frame) => { if (frame === page.mainFrame()) navigations += 1; });
  const popup = await openPopup(tabId);
  await expect(popup.locator('#anime-check-title')).toHaveText('Нет подключения к странице');
  await fitPopup(popup, 850);
  expect(await popup.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  const disconnectedScreenshot = testInfo.outputPath('compact-disconnected-ru.png');
  await popup.screenshot({ path: disconnectedScreenshot, fullPage: true });
  await testInfo.attach('compact-disconnected-ru', { path: disconnectedScreenshot, contentType: 'image/png' });
  await expect(popup.locator('#not-found-report')).toBeHidden();
  await expect(popup.locator('#report-anime-miss')).toBeDisabled();
  await expect(popup.locator('#automark')).toBeHidden();
  expect((await storedTabState(tabId)).recognition.title).toBe(savedTitle);
  expect(navigations).toBe(0);

  const cancelDialog = new Promise<void>((resolve) => popup.once('dialog', async (dialog) => {
    expect(dialog.message()).toContain('прервёт воспроизведение');
    await dialog.dismiss();
    resolve();
  }));
  await popup.locator('#reload-page').click();
  await cancelDialog;
  expect(navigations).toBe(0);
  const counts = await worker.evaluate(async () =>
    (await (await fetch((globalThis as any).AniRekoRuntimeConfig.apiBase + '/__test/request-counts')).json()));
  expect(counts.diagnostics).toBe(0);

  const navigation = page.waitForEvent('framenavigated', (frame) => frame === page.mainFrame());
  popup.once('dialog', (dialog) => void dialog.accept());
  await popup.locator('#reload-page').click();
  await navigation;
  await expect.poll(() => worker.evaluate(async (id) => {
    const reply = await chrome.tabs.sendMessage(id, { type: 'anireko-detector-status' }, { frameId: 0 });
    return reply?.ok;
  }, tabId)).toBe(true);
  await expect.poll(async () => (await storedTabState(tabId))?.match?.status).toBe('ok');
  const recoveredPopup = await openPopup(tabId);
  await expect(recoveredPopup.locator('#anime-check-title')).toHaveText('Аниме найдено');
  await expect(recoveredPopup.locator('#page-recovery')).toBeHidden();
  await recoveredPopup.close();
  if (!popup.isClosed()) await popup.close();
  await page.close();
});

test('does not render old-document recognition when a new detector is connected at the same URL', async () => {
  const page = await context.newPage();
  await page.goto(`${siteBase}/anime.html`);
  const tabId = await extensionTabId(`${siteBase}/anime.html`);
  await expect.poll(async () => (await storedTabState(tabId))?.match?.status).toBe('ok');
  await waitForDetectorReady(tabId);
  const oldState = await storedTabState(tabId);
  await worker.evaluate(async () => {
    await fetch((globalThis as any).AniRekoRuntimeConfig.apiBase + '/__test/session?on=1&user=18');
    await fetch((globalThis as any).AniRekoRuntimeConfig.apiBase + '/__test/taste-hold?on=1');
    await (globalThis as any).currentSessionInfo(true);
  });
  try {
    // The verified account change invalidates taste. The next old-document
    // sensor message blocks on the held taste response.
    await page.frameLocator('#main-player').locator('#episode-select').selectOption({ label: '12 серия' });
    await expect.poll(() => worker.evaluate(async () =>
      (await (await fetch((globalThis as any).AniRekoRuntimeConfig.apiBase + '/__test/taste-hold')).json()).pending)).toBeGreaterThan(0);
    await page.reload();
    await expect.poll(() => worker.evaluate(async (id) =>
      (await chrome.tabs.sendMessage(id, { type: 'anireko-detector-status' }, { frameId: 0 })).documentToken,
    tabId)).not.toBe(oldState.navigationToken);
    expect((await storedTabState(tabId)).navigationToken).toBe(oldState.navigationToken);
    const popup = await openPopup(tabId);
    await expect(popup.locator('#anime-check-title')).toHaveText('Ищем страницу аниме');
    await expect(popup.locator('#anime-check .recognized-only')).toBeHidden();
    await expect(popup.locator('#not-found-report')).toBeHidden();
    await expect(popup.locator('#automark')).toBeHidden();
    await worker.evaluate(async () => {
      await fetch((globalThis as any).AniRekoRuntimeConfig.apiBase + '/__test/taste-hold?on=0');
    });
    await expect(popup.locator('#anime-check-title')).toHaveText('Аниме найдено');
    await popup.close();
  } finally {
    await worker.evaluate(async () => {
      await fetch((globalThis as any).AniRekoRuntimeConfig.apiBase + '/__test/taste-hold?on=0');
    });
    await page.close();
  }
});

test('detects actual extension reload in an already-open tab and restores on page reload', async () => {
  const page = await context.newPage();
  await page.goto(`${siteBase}/anime.html`);
  const tabId = await extensionTabId(`${siteBase}/anime.html`);
  await expect.poll(async () => (await storedTabState(tabId))?.match?.status).toBe('ok');
  const session = await context.browser()!.newBrowserCDPSession();
  const restarted = context.waitForEvent('serviceworker');
  // Loading the same unpacked path reloads it through the browser's extension
  // loader, without uninstalling or clearing the test profile's local data.
  const loaded = await session.send('Extensions.loadUnpacked', { path: extensionPath });
  expect(loaded.id).toBe(extensionId);
  const openingPopup = openPopup(tabId);
  worker = await restarted;
  const popup = await openingPopup;
  await expect(popup.locator('#anime-check-title')).toHaveText('Нет подключения к странице');
  await expect(popup.locator('#not-found-report')).toBeHidden();
  await popup.close();
  await page.reload();
  await expect.poll(async () => (await storedTabState(tabId))?.match?.status).toBe('ok');
  const recovered = await openPopup(tabId);
  await expect(recovered.locator('#anime-check-title')).toHaveText('Аниме найдено');
  await recovered.close();
  await page.close();
});

test('does not mistake a restricted browser page for an anime recognition miss', async () => {
  const page = await context.newPage();
  // Without the tabs permission Chrome redacts restricted-page URLs. Capture
  // the exact ID while the tab is still an authorized HTTP document.
  await page.goto(`${siteBase}/generic-video.html`);
  const tabId = await extensionTabId(`${siteBase}/generic-video.html`);
  await page.goto('about:blank');
  const popup = await openPopup(tabId);
  await expect(popup.locator('#anime-check-title')).toHaveText('Эта страница недоступна расширению');
  await expect(popup.locator('#not-found-report')).toBeHidden();
  await expect(popup.locator('#page-recovery')).toBeHidden();
  await popup.close();
  await page.close();
});

test('requires a choice for duplicate exact matches, stores it locally, and syncs immediately', async ({}, testInfo) => {
  await worker.evaluate(async () => {
    await fetch((globalThis as any).AniRekoRuntimeConfig.apiBase + '/__test/session?on=1&user=18');
    await fetch((globalThis as any).AniRekoRuntimeConfig.apiBase + '/__test/cycle-history?empty=1');
    await chrome.storage.local.set({
      'auto-mark': true,
      'sync-account': { id: 18, name: 'TestUser' },
    });
  });
  const page = await context.newPage();
  await page.goto(`${siteBase}/ambiguous-anime.html`);
  const tabId = await extensionTabId(`${siteBase}/ambiguous-anime.html`);
  await expect.poll(async () => (await storedTabState(tabId))?.match?.status ?? null)
    .toBe('ambiguous');
  await waitForDetectorReady(tabId);
  await setSyntheticPlayback(page.frameLocator('#main-player'), '#main-video', {
    currentTime: 300,
    paused: true,
  });
  await expect.poll(async () => (await storedTabState(tabId))?.player?.watched ?? false)
    .toBe(true);

  const popup = await openPopup(tabId);
  await expect(popup.locator('#anime-check-title')).toHaveText('Нужно подтвердить аниме');
  await expect(popup.locator('#anireko-match')).toHaveText('Совпадение в каталоге ещё не подтверждено');
  await expect(popup.locator('.match-candidate')).toHaveCount(2);
  await fitPopup(popup, 850);
  expect(await popup.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  const ambiguousScreenshot = testInfo.outputPath('compact-ambiguous-ru.png');
  await popup.screenshot({ path: ambiguousScreenshot, fullPage: true });
  await testInfo.attach('compact-ambiguous-ru', { path: ambiguousScreenshot, contentType: 'image/png' });
  const chosenCandidate = popup.locator('.match-candidate').filter({ hasText: '2022 · ONA' });
  await expect(chosenCandidate).toHaveCount(1);
  await expect.poll(() => worker.evaluate(
    (id) => chrome.action.getBadgeText({ tabId: id }),
    tabId,
  )).toBe('!');
  await chosenCandidate.click();

  await expect(popup.locator('#anime-check-title')).toHaveText('Аниме найдено');
  await expect(popup.locator('#anireko-match')).toContainText('выбрано вручную');
  await expect.poll(async () => (await storedTabState(tabId))?.match ?? null)
    .toMatchObject({ status: 'ok', animeId: 19119, manual: true, exact: false });
  await expect.poll(() => worker.evaluate(
    (id) => chrome.action.getBadgeText({ tabId: id }),
    tabId,
  )).not.toBe('!');
  await expect.poll(async () => {
    const posts = await worker.evaluate(async () =>
      (await (await fetch((globalThis as any).AniRekoRuntimeConfig.apiBase + '/__test/cycle-history')).json()).posts);
    return posts.find((entry: any) => entry.command === 'start' && entry.position_sec === 300);
  }).toMatchObject({ anime_id: 19119, expected_user_id: 18 });

  await page.reload();
  await expect.poll(async () => (await storedTabState(tabId))?.match)
    .toMatchObject({ status: 'ok', animeId: 19119, manual: true });

  await expect(popup.locator('#match-change')).toBeVisible();
  await expect(popup.locator('#match-resolution')).toBeHidden();
  await popup.locator('#match-change').click();
  await expect(popup.locator('#match-resolution')).toBeVisible();
  await expect(popup.locator('#match-resolution-title')).toHaveText('Исправить совпадение');
  await expect(popup.locator('#match-reset')).toBeVisible();
  await popup.locator('#match-reset').click();
  await expect.poll(async () => (await storedTabState(tabId))?.match?.status ?? null)
    .toBe('ambiguous');
  await expect(popup.locator('#anime-check-title')).toHaveText('Нужно подтвердить аниме');
  await popup.close();
  await page.close();
});

test('accepts an intraword hyphen variant as exact and still lets the user correct it', async () => {
  const page = await context.newPage();
  await page.goto(`${siteBase}/hyphen-title-anime.html`);
  const tabId = await extensionTabId(`${siteBase}/hyphen-title-anime.html`);

  await expect.poll(async () => (await storedTabState(tabId))?.match ?? null)
    .toMatchObject({ status: 'ok', animeId: 37259, exact: true, manual: false });
  const popup = await openPopup(tabId);
  await expect(popup.locator('#anime-check-title')).toHaveText('Аниме найдено');
  await expect(popup.locator('#anireko-match')).toContainText('Моё антибожественное оружие');
  await expect(popup.locator('#match-change')).toBeVisible();
  await expect(popup.locator('#match-resolution')).toBeHidden();

  await popup.locator('#match-change').click();
  await expect(popup.locator('#match-resolution')).toBeVisible();
  await expect(popup.locator('#match-resolution-title')).toHaveText('Исправить совпадение');
  await expect(popup.locator('#match-resolution-detail')).toContainText('только в этом браузере');
  await expect(popup.locator('#match-reset')).toBeHidden();
  await popup.locator('#match-search-query').fill('Одинаковое имя');
  await popup.locator('#match-search').evaluate((form: HTMLFormElement) => form.requestSubmit());
  await expect(popup.locator('.match-candidate')).toHaveCount(2);
  await popup.locator('.match-candidate').filter({ hasText: '2022 · ONA' }).click();
  await expect.poll(async () => (await storedTabState(tabId))?.match ?? null)
    .toMatchObject({ status: 'ok', animeId: 19119, exact: false, manual: true });
  await expect(popup.locator('#anireko-match')).toContainText('выбрано вручную');
  await popup.close();
  await page.close();
});

test('treats Russian number words as exact and excludes the 100000 lookalike', async () => {
  const page = await context.newPage();
  await page.goto(`${siteBase}/numeric-title-anime.html`);
  const tabId = await extensionTabId(`${siteBase}/numeric-title-anime.html`);

  await expect.poll(async () => (await storedTabState(tabId))?.match ?? null)
    .toMatchObject({ status: 'ok', animeId: 19119, exact: true, manual: false });
  const popup = await openPopup(tabId);
  await expect(popup.locator('#anime-check-title')).toHaveText('Аниме найдено');
  await expect(popup.locator('#anireko-match')).toContainText('Три тысячи лет практики ци');
  await expect(popup.locator('.match-candidate')).toHaveCount(0);
  await popup.close();
  await page.close();
});

test('resolves a numbered season through the catalog alias without asking for a choice', async () => {
  const page = await context.newPage();
  await page.goto(`${siteBase}/bookworm-season-4.html`);
  const tabId = await extensionTabId(`${siteBase}/bookworm-season-4.html`);

  await expect.poll(async () => (await storedTabState(tabId))?.match ?? null)
    .toMatchObject({
      status: 'ok',
      animeId: 13124,
      exact: true,
      manual: false,
      seasonAlias: true,
    });
  const popup = await openPopup(tabId);
  await expect(popup.locator('#anime-check-title')).toHaveText('Аниме найдено');
  await expect(popup.locator('#anireko-match')).toContainText('Власть книжного червя: Приёмная дочь лорда');
  await expect(popup.locator('.match-candidate')).toHaveCount(0);

  // Correction search returns the whole franchise: the current pick is left
  // out (it is named above), and only three are shown until asked for more.
  await popup.locator('#match-change').click();
  await popup.locator('#match-search-query').fill('Власть книжного червя');
  await popup.locator('#match-search').evaluate((form: HTMLFormElement) => form.requestSubmit());
  await expect(popup.locator('.match-candidate')).toHaveCount(5);
  await expect(popup.locator('.match-candidate', { hasText: 'Приёмная дочь лорда' })).toHaveCount(0);
  await expect(popup.locator('.match-candidate:visible')).toHaveCount(3);
  await expect(popup.locator('.match-more')).toHaveText('Показать ещё 2');
  await popup.locator('#match-resolution').screenshot({ path: path.join(__dirname, '..', 'test-results', 'screens', 'match-correction-ru.png') });
  await popup.locator('.match-more').click();
  await expect(popup.locator('.match-candidate:visible')).toHaveCount(5);
  await expect(popup.locator('.match-more')).toHaveCount(0);
  await popup.close();
  await page.close();
});

test('prefers a later episode H1 over duplicated site-brand headings', async () => {
  const page = await context.newPage();
  await page.goto(`${siteBase}/site-brand-before-episode.html`);
  const tabId = await extensionTabId(`${siteBase}/site-brand-before-episode.html`);

  await expect.poll(async () => {
    const state = await storedTabState(tabId);
    return {
      title: state?.recognition?.title ?? null,
      animeId: state?.match?.animeId ?? null,
    };
  }).toEqual({ title: 'Saimin Jutsu 2', animeId: 23001 });
  await page.close();
});

test('current-title aliases hydrate on the same URL, exclude recommendations, and revoke ambiguous scope', async () => {
  const page = await context.newPage();
  await page.goto(`${siteBase}/title-alternatives.html`);
  const tabId = await extensionTabId(`${siteBase}/title-alternatives.html`);
  await expect.poll(async () => (await storedTabState(tabId))?.match?.status).toBe('none');
  // Even a same-title .titles block inside recommendations cannot authorize aliases.
  await page.locator('aside').evaluate(block => {
    block.innerHTML = '<div class="titles"><h1>Водное поло на грани фола</h1>'
      + '<ul class="alt-names-list"><li>Hantsu x Trash</li></ul></div>';
  });
  await expect.poll(async () => (await storedTabState(tabId))?.recognition?.alternativeTitles).toEqual([]);
  await page.locator('.content-page .titles .alt-names-list').evaluate((list) => {
    list.innerHTML = '<li>Hantsu x Torasshu</li><li>Hantsu x Trash</li><li>…</li>'
      + '<li><a href="/other">Linked recommendation</a></li><li>ハンツー×トラッシュ</li>';
  });
  await expect.poll(async () => (await storedTabState(tabId))?.match?.animeId).toBe(11758);
  expect((await storedTabState(tabId)).recognition.alternativeTitles)
    .toEqual(['Hantsu x Torasshu', 'Hantsu x Trash', 'ハンツー×トラッシュ']);
  // Several unchanged DOM rescans must not issue another search.
  const before = await page.request.get(`${apiBase}/__test/request-counts`).then(r => r.json());
  for (let index = 0; index < 3; index++) await page.evaluate(() => document.body.append(document.createElement('span')));
  expect(await page.request.get(`${apiBase}/__test/request-counts`).then(r => r.json())).toMatchObject({ searchQueries: before.searchQueries });
  expect(before.searchQueries).toEqual(['Водное поло на грани фола', 'Водное поло на грани фола',
    'Hantsu x Torasshu', 'Hantsu x Trash', 'ハンツー×トラッシュ']);
  await page.locator('.content-page .titles').evaluate(block => block.after(block.cloneNode(true)));
  await expect.poll(async () => (await storedTabState(tabId))?.recognition?.alternativeTitles).toEqual([]);
  await expect.poll(async () => (await storedTabState(tabId))?.match?.status).toBe('none');
  await page.close();
});

test('same-title recommendation block cannot supply aliases for the actual primary H1', async () => {
  const page = await context.newPage();
  await page.goto(`${siteBase}/title-alternatives-decoy.html`);
  const tabId = await extensionTabId(`${siteBase}/title-alternatives-decoy.html`);
  await expect.poll(async () => (await storedTabState(tabId))?.match?.status).toBe('none');
  expect((await storedTabState(tabId)).recognition.alternativeTitles).toEqual([]);
  const counts = await page.request.get(`${apiBase}/__test/request-counts`).then(r => r.json());
  expect(counts.searchQueries).toEqual(['Водное поло на грани фола']);
  await page.close();
});

test('does not promote a recommendation episode H1 over the primary title', async () => {
  const page = await context.newPage();
  await page.goto(`${siteBase}/primary-title-with-decoy-episode.html`);
  const tabId = await extensionTabId(`${siteBase}/primary-title-with-decoy-episode.html`);

  await expect.poll(async () => {
    const state = await storedTabState(tabId);
    return {
      title: state?.recognition?.title ?? null,
      matchStatus: state?.match?.status ?? null,
      animeId: state?.match?.animeId ?? null,
    };
  }).toEqual({
    title: 'Saimin Jutsu The Animation',
    matchStatus: 'none',
    animeId: null,
  });
  await page.close();
});

test('does not recognize or bind an anime from a secondary episode H1 alone', async () => {
  const page = await context.newPage();
  await page.goto(`${siteBase}/secondary-episode-only.html`);
  const tabId = await extensionTabId(`${siteBase}/secondary-episode-only.html`);

  await expect.poll(async () => {
    const state = await storedTabState(tabId);
    return {
      title: state?.recognition?.title ?? null,
      animeId: state?.match?.animeId ?? null,
    };
  }).toEqual({ title: null, animeId: null });
  await page.close();
});

test('lets the user search AniReko when the recognized title has no catalog result', async () => {
  const page = await context.newPage();
  await page.goto(`${siteBase}/missing-catalog-anime.html`);
  const tabId = await extensionTabId(`${siteBase}/missing-catalog-anime.html`);
  await expect.poll(async () => (await storedTabState(tabId))?.match?.status ?? null).toBe('none');

  const popup = await openPopup(tabId);
  await expect(popup.locator('#anireko-match')).toContainText(
    'По названию «Совсем неизвестное» ничего не найдено',
  );
  await expect(popup.locator('#match-resolution-title')).toHaveText('Найдите аниме вручную');
  await popup.locator('#match-search-query').fill('Три тысячи лет практики ци');
  await popup.locator('#match-search').getByRole('button', { name: 'Найти' }).click();
  await expect(popup.locator('.match-candidate')).toContainText('Три тысячи лет практики ци');
  await popup.locator('.match-candidate').click();

  await expect.poll(async () => (await storedTabState(tabId))?.match ?? null)
    .toMatchObject({ status: 'ok', animeId: 19119, manual: true });
  await expect(popup.locator('#anireko-match')).toContainText('выбрано вручную');
  await popup.close();
  await page.close();
});

test('re-recognizes the page after SPA navigation without reload', async () => {
  const page = await context.newPage();
  await page.goto(`${siteBase}/anime.html`);
  const tabId = await extensionTabId(`${siteBase}/*`);
  await expect.poll(async () => (await storedTabState(tabId))?.recognition?.title ?? null)
    .toBe('Расхититель гробниц');

  await page.evaluate(() => {
    history.pushState({}, '', '/spa-next-title');
    document.title = 'Восхождение героя щита — аниме';
    document.querySelector('h1')!.textContent = 'Восхождение героя щита аниме';
  });
  await page.mouse.click(10, 10);

  await expect.poll(async () => {
    const state = await storedTabState(tabId);
    return { title: state?.recognition?.title ?? null, match: state?.match?.status ?? null };
  }).toEqual({ title: 'Восхождение героя щита', match: 'none' });
  await page.close();
});

test('embedded player resumes the new episode on the same source without changing the prior episode position', async () => {
  const page = await context.newPage();
  try {
    const url = `${siteBase}/shadow-anime.html`;
    await page.goto(url);
    const tabId = await extensionTabId(url);
    const frame = page.frameLocator('iframe');
    await frame.locator('#shadow-video').evaluate(video => {
      const selection = document.createElement('button');
      selection.className = 'chip chip--episode';
      selection.setAttribute('aria-expanded', 'false');
      selection.textContent = 'Серия 3';
      video.before(selection);
      video.dispatchEvent(new Event('seeked'));
    });
    await setSyntheticPlayback(frame, '#shadow-video', { currentTime: 8, paused: false });
    await setSyntheticPlayback(frame, '#shadow-video', { currentTime: 8, paused: true });
    await expect.poll(async () => (await storedTabState(tabId))?.player).toMatchObject({
      episode: 3, playing: false,
    });
    await worker.evaluate(id => (globalThis as any).AniRekoTestHooks.waitForTabWork(id), tabId);
    const storedEpisode = (episode: number) => worker.evaluate(async (episode) => {
      const history = (await chrome.storage.local.get('watch-history'))['watch-history'];
      const record = Object.values(history?.records || {}).find((row: any) => row.episode === episode) as any;
      return record;
    }, episode);
    const position = async (episode: number) => (await storedEpisode(episode))?.position;
    await expect.poll(() => position(3)).toBeCloseTo(8, 0);
    await worker.evaluate(id => (globalThis as any).AniRekoTestHooks.waitForTabWork(id), tabId);
    const originalPosition = await position(3);
    const source = await frame.locator('#shadow-video').evaluate(video => (video as HTMLVideoElement).currentSrc);
    expect(source).toBeTruthy();
    await frame.locator('#shadow-video').evaluate(async video => {
      const media = video as HTMLVideoElement;
      const finished = new Promise<void>(resolve => media.addEventListener('seeked', () => resolve(), { once: true }));
      media.currentTime = 120;
      document.querySelector('button.chip--episode')!.textContent = 'Серия 5';
      await finished;
      document.querySelector('button.chip--episode')!.remove();
      window.dispatchEvent(new Event('pagehide'));
    });
    await worker.evaluate(id => (globalThis as any).AniRekoTestHooks.waitForTabWork(id), tabId);
    expect(await position(5)).toBeUndefined();
    expect(await position(3)).toBe(originalPosition);
    // A reset starts the next episode on the same source.
    await frame.locator('#shadow-video').evaluate(video => {
      video.insertAdjacentHTML('beforebegin', '<button class="chip chip--episode" aria-expanded="false">Серия 5</button>');
    });
    await setSyntheticPlayback(frame, '#shadow-video', { currentTime: 0, paused: true });
    await expect.poll(async () => (await storedTabState(tabId))?.player?.episode).toBe(5);
    expect(await frame.locator('#shadow-video').evaluate(video => (video as HTMLVideoElement).currentSrc)).toBe(source);
    expect(await position(3)).toBe(originalPosition);

    // A paused seek across the completion threshold must not mark the new
    // episode watched before actual playback resumes.
    // The browser can deliver the destination timeupdate before seeked.
    const destinationTickBeforeSeeked = await frame.locator('#shadow-video').evaluate(video => {
      const media = video as HTMLVideoElement;
      return new Promise<boolean>((resolve, reject) => {
        let destinationTick = false;
        const onTimeUpdate = () => {
          if (!media.paused && !media.seeking && media.currentTime >= 280) destinationTick = true;
        };
        media.addEventListener('timeupdate', onTimeUpdate);
        media.addEventListener('seeked', () => {
          media.removeEventListener('timeupdate', onTimeUpdate);
          media.pause();
          resolve(destinationTick);
        }, { once: true });
        void media.play().catch(reject);
        media.currentTime = 280;
      });
    });
    expect(destinationTickBeforeSeeked).toBe(true);
    await expect.poll(async () => {
      const player = (await storedTabState(tabId))?.player;
      return player?.reason === 'pause' ? Math.round(player.currentTime) : null;
    }).toBe(280);
    await expect.poll(() => position(5)).toBeCloseTo(280, 1);
    expect((await storedTabState(tabId))?.player?.watched).toBe(false);
    expect((await storedEpisode(5))?.completed).toBe(false);
    expect(await position(3)).toBe(originalPosition);
  } finally {
    await page.close();
  }
});

test('an episode button that appears during playback keeps saving progress without a seek', async () => {
  const page = await context.newPage();
  try {
    const url = `${siteBase}/shadow-anime.html`;
    await page.goto(url);
    const tabId = await extensionTabId(url);
    const frame = page.frameLocator('iframe');
    const video = frame.locator('#shadow-video');
    // Ticks reach the live state first, the stored copy follows later.
    const player = () => worker.evaluate(id => stateByTab[String(id)]?.player, tabId);
    await setSyntheticPlayback(frame, '#shadow-video', { currentTime: 20, paused: false });
    await expect.poll(async () => (await player())?.currentTime ?? 0).toBeGreaterThan(19);
    // Until the player has its own number, the page around it supplies one.
    expect((await player())?.episode).toBe(3);
    await video.evaluate(media => {
      media.insertAdjacentHTML('beforebegin', '<button class="chip chip--episode" aria-expanded="false">Серия 5</button>');
    });
    await expect.poll(async () => (await player())?.episode ?? null, { timeout: 15_000 }).toBe(5);
    await video.evaluate(media => (media as HTMLVideoElement).pause());
    const position = await video.evaluate(media => (media as HTMLVideoElement).currentTime);
    expect(position).toBeGreaterThan(24);
    await expect.poll(() => worker.evaluate(async id => {
      await (globalThis as any).AniRekoTestHooks.waitForTabWork(id);
      const stored = (await chrome.storage.local.get('watch-history'))['watch-history'];
      const row = Object.values(stored?.records || {}).find((entry: any) => entry.episode === 5) as any;
      return row?.position ?? null;
    }, tabId)).toBeCloseTo(position, 0);
  } finally {
    await page.close();
  }
});

for (const chip of ['removed', 'reverted', 'superseded', 'late']) {
  for (const exit of ['pause', 'pagehide']) {
    test(`episode chip ${chip} before seeked preserves the checkpoint on ${exit}`, async () => {
      const page = await context.newPage();
      try {
        const url = `${siteBase}/shadow-anime.html`;
        await page.goto(url);
        const tabId = await extensionTabId(url);
        const frame = page.frameLocator('iframe');
        const video = frame.locator('#shadow-video');
        await video.evaluate(media => {
          media.insertAdjacentHTML('beforebegin', '<button class="chip chip--episode" aria-expanded="false">Серия 3</button>');
        });
        await setSyntheticPlayback(frame, '#shadow-video', { currentTime: 8, paused: false });
        await setSyntheticPlayback(frame, '#shadow-video', { currentTime: 8, paused: true });
        const history = () => worker.evaluate(async id => {
          await (globalThis as any).AniRekoTestHooks.waitForTabWork(id);
          const stored = (await chrome.storage.local.get('watch-history'))['watch-history'];
          return Object.values(stored?.records || {}).map((row: any) => [row.episode, Math.round(row.position)]);
        }, tabId);
        await expect.poll(history).toEqual([[3, 8]]);
        await video.evaluate(async (element, scenario) => {
          const media = element as HTMLVideoElement;
          const button = document.querySelector('button.chip--episode')!;
          const finished = new Promise<void>(resolve => media.addEventListener('seeked', () => resolve(), { once: true }));
          media.addEventListener('seeking', () => {
            if (scenario.chip === 'late') button.textContent = 'Серия 5';
            else if (scenario.chip === 'removed') button.remove();
            else button.textContent = scenario.chip === 'superseded' ? 'Серия 7' : 'Серия 3';
          }, { once: true });
          media.currentTime = 120;
          if (scenario.chip !== 'late') button.textContent = 'Серия 5';
          await finished;
          if (scenario.chip === 'superseded' || scenario.chip === 'late') button.remove();
          if (scenario.exit === 'pause') media.dispatchEvent(new Event('pause'));
          else window.dispatchEvent(new Event('pagehide'));
        }, { chip, exit });
        await page.close();
        await expect.poll(async () => await storedTabState(tabId) ?? null).toBeNull();
        expect(await history()).toEqual([[3, 8]]);
      } finally {
        await page.close();
      }
    });
  }
}

for (const playing of [false, true]) {
test(`a zero-distance seek while ${playing ? 'playing' : 'paused'} cannot establish a new episode and a reverted chip recovers`, async () => {
  const page = await context.newPage();
  try {
    const url = `${siteBase}/shadow-anime.html`;
    await page.goto(url);
    const tabId = await extensionTabId(url);
    const frame = page.frameLocator('iframe');
    const video = frame.locator('#shadow-video');
    await video.evaluate(media => {
      media.insertAdjacentHTML('beforebegin', '<button class="chip chip--episode" aria-expanded="false">Серия 3</button>');
    });
    await setSyntheticPlayback(frame, '#shadow-video', { currentTime: 8, paused: false });
    await setSyntheticPlayback(frame, '#shadow-video', { currentTime: 8, paused: true });
    const positions = () => worker.evaluate(async id => {
      await (globalThis as any).AniRekoTestHooks.waitForTabWork(id);
      const history = (await chrome.storage.local.get('watch-history'))['watch-history'];
      return Object.fromEntries(Object.values(history?.records || {}).map((row: any) => [row.episode, row.position]));
    }, tabId);
    await expect.poll(async () => (await positions())[3]).toBeCloseTo(8, 0);
    await video.evaluate(async (element, running) => {
      const media = element as HTMLVideoElement;
      if (running) {
        await media.play();
        const start = media.currentTime;
        media.dispatchEvent(new Event('timeupdate'));
        while (media.currentTime < start + 0.12) await new Promise(requestAnimationFrame);
      }
      const finished = new Promise<void>(resolve => media.addEventListener('seeked', () => resolve(), { once: true }));
      document.querySelector('button.chip--episode')!.textContent = 'Серия 5';
      media.currentTime = media.currentTime;
      await finished;
      await media.play();
    }, playing);
    await expect.poll(() => video.evaluate(element => (element as HTMLVideoElement).currentTime)).toBeGreaterThan(9);
    await video.evaluate(element => (element as HTMLVideoElement).pause());
    expect((await positions())[5]).toBeUndefined();
    await setSyntheticPlayback(frame, '#shadow-video', { currentTime: 120, paused: true });
    await video.evaluate(element => {
      document.querySelector('button.chip--episode')!.textContent = 'Серия 3';
      window.dispatchEvent(new Event('pagehide'));
    });
    expect((await positions())[3]).toBeCloseTo(8, 0);
    await setSyntheticPlayback(frame, '#shadow-video', { currentTime: 50, paused: false });
    await expect.poll(() => worker.evaluate(id => stateByTab[String(id)]?.player?.currentTime, tabId)).toBeGreaterThan(50);
    await video.evaluate(element => (element as HTMLVideoElement).pause());
    await expect.poll(async () => (await positions())[3]).toBeGreaterThan(50);
    expect((await positions())[5]).toBeUndefined();
  } finally {
    await page.close();
  }
});

}

test('same-task episode selection before a seek waits for playback before saving', async () => {
  const page = await context.newPage();
  try {
    const url = `${siteBase}/shadow-anime.html`;
    await page.goto(url);
    const tabId = await extensionTabId(url);
    const frame = page.frameLocator('iframe');
    const video = frame.locator('#shadow-video');
    await video.evaluate(media => {
      const selection = document.createElement('button');
      selection.className = 'chip chip--episode';
      selection.setAttribute('aria-expanded', 'false');
      selection.textContent = 'Серия 3';
      media.before(selection);
    });
    await setSyntheticPlayback(frame, '#shadow-video', { currentTime: 8, paused: false });
    await setSyntheticPlayback(frame, '#shadow-video', { currentTime: 8, paused: true });
    await expect.poll(async () => (await storedTabState(tabId))?.player?.episode).toBe(3);
    const positions = () => worker.evaluate(async () => {
      const history = (await chrome.storage.local.get('watch-history'))['watch-history'];
      const records = Object.values(history?.records || {}) as { episode: number; position: number }[];
      return [3, 5, 7, 9].map(episode => records.find(record => record.episode === episode)?.position);
    });
    await expect.poll(async () => (await positions())[0]).toBeCloseTo(8, 0);
    await worker.evaluate(id => (globalThis as any).AniRekoTestHooks.waitForTabWork(id), tabId);
    const original = (await positions())[0];

    await video.evaluate(element => {
      const media = element as HTMLVideoElement;
      return new Promise<void>(resolve => {
        media.addEventListener('seeked', () => resolve(), { once: true });
        document.querySelector('button.chip--episode')!.textContent = 'Серия 5';
        media.currentTime = 120;
      });
    });

    await worker.evaluate(id => (globalThis as any).AniRekoTestHooks.waitForTabWork(id), tabId);
    expect((await positions())[1]).toBeUndefined();
    await video.evaluate(element => (element as HTMLVideoElement).play());
    const livePlayer = () => worker.evaluate(id => stateByTab[String(id)]?.player, tabId);
    await expect.poll(async () => (await livePlayer())?.episode).toBe(5);
    await video.evaluate(element => (element as HTMLVideoElement).pause());
    await expect.poll(async () => (await positions())[1]).toBeGreaterThan(120);
    expect((await positions())[0]).toBe(original);

    const savedFive = (await positions())[1];
    // Neither an already playing video nor a repeated seek emits another play.
    await video.evaluate(async element => {
      const media = element as HTMLVideoElement;
      await media.play();
      const seek = (position: number) => new Promise<void>(resolve => {
        media.addEventListener('seeked', () => resolve(), { once: true });
        media.currentTime = position;
      });
      document.querySelector('button.chip--episode')!.textContent = 'Серия 7';
      await seek(140);
      await seek(150);
      media.pause();
    });
    await worker.evaluate(id => (globalThis as any).AniRekoTestHooks.waitForTabWork(id), tabId);
    const beforeAdvance = await positions();
    expect(beforeAdvance[0]).toBe(original);
    // Calling play before the switch can advance episode 5 by a fraction of a second.
    expect(beforeAdvance[1]).toBeCloseTo(savedFive!, 0);
    expect(beforeAdvance[2]).toBeUndefined();
    await video.evaluate(element => (element as HTMLVideoElement).play());
    await expect.poll(async () => {
      const player = await livePlayer();
      return player?.episode === 7 && player.currentTime > 150 && player.reason !== 'seeked';
    }).toBe(true);
    await video.evaluate(element => (element as HTMLVideoElement).pause());
    await worker.evaluate(id => (globalThis as any).AniRekoTestHooks.waitForTabWork(id), tabId);
    await expect.poll(async () => (await positions())[2]).toBeGreaterThan(150);
    expect((await positions())[0]).toBe(original);

    // Let both jumps finish while playing, without a further seek or play event.
    await video.evaluate(async element => {
      const media = element as HTMLVideoElement;
      await media.play();
      document.querySelector('button.chip--episode')!.textContent = 'Серия 9';
      for (const position of [160, 170]) {
        const done = new Promise<void>(resolve => media.addEventListener('seeked', () => resolve(), { once: true }));
        media.currentTime = position;
        await done;
      }
    });
    await expect.poll(async () => {
      const player = await livePlayer();
      return player?.episode === 9 && player.currentTime > 170 && player.reason === 'timeupdate';
    }).toBe(true);
    await video.evaluate(element => (element as HTMLVideoElement).pause());
    await expect.poll(async () => (await positions())[3]).toBeGreaterThan(170);
  } finally {
    await page.close();
  }
});


test('detects a shadow-DOM web-component player and joins the host episode attribute', async () => {
  const page = await context.newPage();
  await page.goto(`${siteBase}/shadow-anime.html`);
  const tabId = await extensionTabId(`${siteBase}/shadow-anime.html`);

  await expect.poll(async () => {
    const state = await storedTabState(tabId);
    return {
      title: state?.recognition?.title ?? null,
      players: Object.keys(state?.players || {}).length,
    };
  }).toEqual({ title: 'Расхититель гробниц', players: 1 });

  // Playwright locators pierce open shadow roots — drive the video inside
  // the shadow-hosted iframe.
  await setSyntheticPlayback(page.frameLocator('iframe'), '#shadow-video', {
    currentTime: 60,
    paused: false,
  });
  // Episode is only an attribute on the <fake-player> host in the top page;
  // the frame itself reports episode=null and must be backfilled.
  await waitForPlayerProgress(tabId, 60 / 310, { playing: true });
  await expect.poll(async () => (await storedTabState(tabId))?.player?.episode ?? null).toBe(3);

  // A top-page script cannot forge player state with postMessage.
  await page.evaluate(() => {
    window.postMessage({ eventType: 'selectEpisode', data: '77' }, '*');
  });
  await page.waitForTimeout(100);
  expect((await storedTabState(tabId))?.player?.episode).toBe(3);

  // Manual selection in VideoHub is an iframe -> parent protocol message;
  // unlike auto-switch, it does not emit episodeChange on the host element.
  await page.frameLocator('iframe').locator('body').evaluate(() => {
    window.parent.postMessage({ eventType: 'selectEpisode', data: '5' }, '*');
  });
  await expect.poll(async () => (await storedTabState(tabId))?.player?.episode ?? null).toBe(5);

  // The frame starts reporting a stale DOM label as episode 1. Neither that
  // mutation nor a later progress tick may overwrite the authoritative 5.
  await page.frameLocator('iframe').locator('body').evaluate((body) => {
    body.insertAdjacentHTML('afterbegin', '<div class="episode"><span class="selected">1 серия</span></div>');
  });
  await setSyntheticPlayback(page.frameLocator('iframe'), '#shadow-video', {
    currentTime: 70,
    paused: false,
  });
  await expect.poll(async () => (await storedTabState(tabId))?.player?.currentTime ?? null).toBeCloseTo(70, 1);
  expect((await storedTabState(tabId))?.player?.episode).toBe(5);
  await expect(page.locator('fake-player')).toHaveAttribute('episode', '3');
  await page.close();
});

test('auto-report requires a confirmed anime and a real player interaction', async () => {
  // Diagnostics are a separate opt-in. Shrink the grace period so the test
  // can first prove default-off, then enable it explicitly.
  await worker.evaluate(async () => {
    const stored = await chrome.storage.local.get('privacy-consent');
    await chrome.storage.local.set({
      'diag-grace-ms': 1500,
      'privacy-consent': { ...stored['privacy-consent'], diagnostics: false },
    });
  });
  const page = await context.newPage();
  await page.goto(`${siteBase}/broken-anime.html`);
  const tabId = await extensionTabId(`${siteBase}/broken-anime.html`);

  // Wait for the settled DOM probe (sent ~4s after load) so the report is useful.
  await expect.poll(async () => {
    const state = await storedTabState(tabId);
    return {
      title: state?.recognition?.title ?? null,
      probeIframes: state?.probe?.iframes?.length ?? 0,
    };
  }, { timeout: 10_000 }).toEqual({ title: 'Расхититель гробниц', probeIframes: 1 });

  // Auto-report (KAN-2715): exactly one anonymous POST, hostname only.
  const readDiagnostics = () => worker.evaluate(async () =>
    (await (await fetch((globalThis as any).AniRekoRuntimeConfig.apiBase + '/__test/diagnostics')).json()));
  await page.waitForTimeout(2_000);
  expect(await readDiagnostics()).toHaveLength(0);
  await worker.evaluate(async () => {
    const stored = await chrome.storage.local.get('privacy-consent');
    await chrome.storage.local.set({
      'privacy-consent': { ...stored['privacy-consent'], diagnostics: true },
    });
  });
  await page.reload();
  await expect.poll(async () => {
    const state = await storedTabState(tabId);
    return state?.match?.status ?? null;
  }, { timeout: 10_000 }).toBe('ok');
  await page.waitForTimeout(2_000);
  expect(await readDiagnostics()).toHaveLength(0);

  // A generic CSS class containing "play" (display-flex) is not playback
  // intent and must not re-open the noisy pre-play diagnostic path.
  await page.locator('#unrelated-action').click();
  await page.waitForTimeout(2_000);
  expect(await readDiagnostics()).toHaveLength(0);

  await page.frameLocator('#opaque-player').locator('#start-player').click();
  await expect.poll(readDiagnostics, { timeout: 10_000 }).toHaveLength(1);
  const [diagnostic] = await readDiagnostics();
  expect(diagnostic.host).toBe('127.0.0.2');
  expect(diagnostic).not.toHaveProperty('anime_id');
  expect(diagnostic).not.toHaveProperty('title');
  expect(diagnostic.probe.iframeHosts).toEqual(['localhost']);
  expect(JSON.stringify(diagnostic)).not.toContain('broken-anime.html');
  await page.close();

  // Repeat visit to the same host must NOT produce a second report (7d dedup).
  const secondPage = await context.newPage();
  await secondPage.goto(`${siteBase}/broken-anime.html`);
  await secondPage.frameLocator('#opaque-player').locator('#start-player').click();
  await secondPage.waitForTimeout(3_000);
  expect(await readDiagnostics()).toHaveLength(1);
  await secondPage.close();
});

test('does not report a click-to-load player that becomes readable after interaction', async () => {
  await worker.evaluate(async () => {
    const stored = await chrome.storage.local.get('privacy-consent');
    await chrome.storage.local.set({
      'diag-grace-ms': 1500,
      'privacy-consent': { ...stored['privacy-consent'], diagnostics: true },
    });
  });
  const page = await context.newPage();
  await page.goto(`${siteBase}/click-to-play-anime.html`);
  const tabId = await extensionTabId(`${siteBase}/click-to-play-anime.html`);
  const readDiagnostics = () => worker.evaluate(async () =>
    (await (await fetch((globalThis as any).AniRekoRuntimeConfig.apiBase + '/__test/diagnostics')).json()));

  await expect.poll(async () => (await storedTabState(tabId))?.match?.status ?? null, {
    timeout: 10_000,
  }).toBe('ok');
  await page.waitForTimeout(2_000);
  expect(await readDiagnostics()).toHaveLength(0);
  await page.frameLocator('#click-player').locator('#start-player').click();
  await expect.poll(async () => (await storedTabState(tabId))?.player?.duration ?? 0, {
    timeout: 10_000,
  }).toBeGreaterThan(0);
  await page.waitForTimeout(2_000);
  expect(await readDiagnostics()).toHaveLength(0);
  await page.close();
});

test('does not report an interacted player when catalog recognition is unconfirmed', async () => {
  await worker.evaluate(async () => {
    const stored = await chrome.storage.local.get('privacy-consent');
    await chrome.storage.local.set({
      'diag-grace-ms': 1500,
      'privacy-consent': { ...stored['privacy-consent'], diagnostics: true },
    });
  });
  const page = await context.newPage();
  await page.goto(`${siteBase}/missing-catalog-broken-anime.html`);
  const tabId = await extensionTabId(`${siteBase}/missing-catalog-broken-anime.html`);
  await expect.poll(async () => (await storedTabState(tabId))?.match?.status ?? null, {
    timeout: 10_000,
  }).toBe('none');

  await page.frameLocator('#opaque-player').locator('#start-player').click();
  await page.waitForTimeout(3_000);
  const diagnostics = await worker.evaluate(async () =>
    (await (await fetch((globalThis as any).AniRekoRuntimeConfig.apiBase + '/__test/diagnostics')).json()));
  expect(diagnostics).toHaveLength(0);
  await page.close();
});

test('video with a recognized title but no catalog match does not enter local watch statistics', async () => {
  const page = await context.newPage();
  const url = `${siteBase}/missing-catalog-anime.html`;
  try {
    await page.goto(url);
    const tabId = await extensionTabId(url);
    await expect.poll(async () => {
      const state = await storedTabState(tabId);
      return { title: state?.recognition?.title, match: state?.match?.status };
    }).toEqual({ title: 'Совсем неизвестное', match: 'none' });

    await setSyntheticPlayback(page.frameLocator('#main-player'), '#main-video', { currentTime: 60, paused: false });
    await expect.poll(async () => (await storedTabState(tabId))?.player?.currentTime ?? 0).toBeGreaterThan(59);

    const history = await worker.evaluate(async () => (await chrome.storage.local.get('watch-history'))['watch-history']);
    expect(history?.records ?? {}).toEqual({});
    expect(history?.days ?? {}).toEqual({});
  } finally {
    await page.close();
  }
});

test('tracks a full-length movie without any episode markup', async () => {
  const page = await context.newPage();
  await page.goto(`${siteBase}/movie-anime.html`);
  const tabId = await extensionTabId(`${siteBase}/movie-anime.html`);
  await waitForDetectorReady(tabId);
  await expect.poll(async () => (await storedTabState(tabId))?.match?.animeId).toBe(4242);

  await setSyntheticPlayback(page.frameLocator('#movie-player'), '#movie-video', {
    currentTime: 60,
    paused: false,
  });
  await waitForPlayerProgress(tabId, 60 / 310, { playing: true });
  // A jump alone is not watching: let it actually play, then pause (flushes).
  const movie = page.frameLocator('#movie-player').locator('#movie-video');
  await expect.poll(() => movie.evaluate((video: HTMLVideoElement) => video.currentTime),
    { timeout: 10_000 }).toBeGreaterThan(62);
  await movie.evaluate((video: HTMLVideoElement) => video.pause());

  const popup = await openPopup(tabId);
  await expect(popup.locator('#playback-row')).toBeVisible();
  await expect(popup.locator('#playback-position')).toHaveText(/^\d+:\d{2} \/ 5:10$/);
  await popup.close();

  // Episode-less record lands under the ::full key (duration 310s >= 300s guard).
  await expect.poll(async () => {
    const history = await worker.evaluate(async () =>
      (await chrome.storage.local.get('watch-history'))['watch-history']);
    const records = Object.entries(history?.records || {});
    return records.some(([key, record]: [string, any]) => key.endsWith('::full') && record.animeId === 4242)
      && Object.values(history?.days || {}).some((day: any) => day.details?.some((item: any) => item.animeId === 4242 && item.episode === null));
  }, { timeout: 10_000 }).toBe(true);
  await page.close();
});

test('shows episode and voice from an unstarted proprietary iframe shell', async () => {
  await worker.evaluate(async () => {
    await chrome.storage.local.set({
      'auto-mark': true,
      'sync-account': { id: 18, name: 'TestUser' },
    });
    await fetch((globalThis as any).AniRekoRuntimeConfig.apiBase + '/__test/session?on=1&user=18');
  });
  const page = await context.newPage();
  await page.goto(`${siteBase}/shell-anime.html`);
  const tabId = await extensionTabId(`${siteBase}/shell-anime.html`);
  await expect.poll(async () => {
    const state = await storedTabState(tabId);
    return {
      kind: state?.player?.player ?? null,
      episode: state?.player?.episode ?? null,
      voice: state?.voice ?? null,
    };
  }).toEqual({ kind: 'iframe-shell', episode: 6, voice: 'AniTime Voice' });
  const popup = await openPopup(tabId);
  await expect(popup.locator('#player-check')).toHaveClass(/waiting/u);
  await expect(popup.locator('#episode')).toHaveText('Серия 6');
  await expect(popup.locator('#voice')).toHaveText('AniTime Voice');
  await expect(popup.locator('#player-check')).toHaveAttribute('title', 'iframe-shell · 1 плеер');
  const syncButton = popup.locator('#resume-sync');
  await expect(syncButton).toBeEnabled();
  await openSettings(popup);
  await expect.poll(async () => (await popupReadGate('history')).reads).toBe(1);
  await syncButton.click();
  await expect.poll(async () => (await popupReadGate('history')).reads).toBe(2);
  await expect(syncButton).toBeDisabled();
  await popup.close();
  await page.close();
});

test('manual sync imports saved position when reload leaves the player unstarted', async () => {
  await worker.evaluate(async () => {
    await chrome.storage.local.set({
      'auto-mark': true,
      'sync-account': { id: 18, name: 'TestUser' },
    });
    await fetch((globalThis as any).AniRekoRuntimeConfig.apiBase + '/__test/session?on=1&user=18');
    await fetch((globalThis as any).AniRekoRuntimeConfig.apiBase + '/__test/cycle-history?empty=1');
  });
  const page = await context.newPage();
  await page.goto(`${siteBase}/shell-terminal-anime.html`);
  const tabId = await extensionTabId(`${siteBase}/shell-terminal-anime.html`);
  await expect.poll(async () => {
    const state = await storedTabState(tabId);
    return {
      title: state?.recognition?.title ?? null,
      kind: state?.player?.player ?? null,
      episode: state?.player?.episode ?? null,
      started: state?.player?.playbackStarted ?? null,
    };
  }).toMatchObject({ kind: 'iframe-shell', episode: 12, started: false });
  await worker.evaluate(async (id) => {
    const state = (await chrome.storage.session.get(`tab:${id}`))[`tab:${id}`];
    const title = String(state.recognition.title);
    const titleKey = title.toLocaleLowerCase().replace(/\s+/gu, ' ').trim();
    await chrome.storage.local.set({
      'watch-history': {
        records: {
          [`${titleKey}::12`]: {
            title,
            episode: 12,
            position: 310,
            duration: 310,
            progress: 1,
            completed: true,
            voice: 'AniTime Voice',
            lastWatchedAt: Date.now() - 60_000,
          },
        },
        days: {},
      },
    });
    (globalThis as any).AniRekoTestHooks.resetVolatileCaches();
  }, tabId);
  const popup = await openPopup(tabId);
  const syncButton = popup.locator('#resume-sync');
  await expect(syncButton).toBeEnabled();
  popup.once('dialog', async (dialog) => {
    expect(dialog.message()).toContain('Расхититель гробниц');
    await dialog.accept();
  });
  await openSettings(popup);
  await syncButton.click();
  await expect(syncButton).toHaveText('✓ обновлено');
  const progress = await worker.evaluate(async () =>
    (await (await fetch((globalThis as any).AniRekoRuntimeConfig.apiBase + '/__test/cycle-history')).json()).posts);
  expect(progress.map((entry: any) => entry.command)).toEqual(['start']);
  expect(progress.at(-1)).toMatchObject({
    command: 'start',
    finish: true,
    anime_id: 4242,
    episode: 12,
    position_sec: 310,
    duration_sec: 310,
    expected_user_id: 18,
  });
  const status = await worker.evaluate(async () =>
    (await (await fetch((globalThis as any).AniRekoRuntimeConfig.apiBase + '/__test/status-posts')).json()));
  expect(status).toEqual([]);
  const migratedAnimeId = await worker.evaluate(async () => {
    const history = (await chrome.storage.local.get('watch-history'))['watch-history'];
    return (Object.values(history.records) as any[])[0]?.animeId ?? null;
  });
  expect(migratedAnimeId).toBe(4242);

  await popup.close();
  await page.close();
});

test('manual sync shows a failure when saved progress exists but the write is rejected', async () => {
  await worker.evaluate(async () => {
    await chrome.storage.local.set({
      'auto-mark': true,
      'sync-account': { id: 18, name: 'TestUser' },
    });
    await fetch((globalThis as any).AniRekoRuntimeConfig.apiBase + '/__test/session?on=1&user=18');
    await fetch((globalThis as any).AniRekoRuntimeConfig.apiBase + '/__test/cycle-history?empty=1&fail=1');
  });
  const page = await context.newPage();
  await page.goto(`${siteBase}/shell-terminal-anime.html`);
  const tabId = await extensionTabId(`${siteBase}/shell-terminal-anime.html`);
  await expect.poll(async () => {
    const state = await storedTabState(tabId);
    return { episode: state?.player?.episode ?? null, started: state?.player?.playbackStarted ?? null };
  }).toEqual({ episode: 12, started: false });
  await worker.evaluate(async (id) => {
    const state = (await chrome.storage.session.get(`tab:${id}`))[`tab:${id}`];
    const title = String(state.recognition.title);
    const titleKey = title.toLocaleLowerCase().replace(/\s+/gu, ' ').trim();
    await chrome.storage.local.set({
      'watch-history': {
        records: {
          [`${titleKey}::12`]: {
            title,
            episode: 12,
            position: 310,
            duration: 310,
            progress: 1,
            completed: true,
            lastWatchedAt: Date.now(),
          },
        },
        days: {},
      },
    });
    (globalThis as any).AniRekoTestHooks.resetVolatileCaches();
  }, tabId);

  const popup = await openPopup(tabId);
  const syncButton = popup.locator('#resume-sync');
  await expect(syncButton).toBeEnabled();
  popup.once('dialog', async (dialog) => dialog.accept());
  await openSettings(popup);
  await syncButton.click();
  await expect(syncButton).toHaveText('Не удалось синхронизировать');
  const progress = await worker.evaluate(async () =>
    (await (await fetch((globalThis as any).AniRekoRuntimeConfig.apiBase + '/__test/cycle-history')).json()).posts);
  expect(progress).toEqual([]);

  await popup.close();
  await page.close();
});

test('starts history from late playback on episode 2 without an earlier cycle or record', async () => {
  await worker.evaluate(async () => {
    await chrome.storage.local.set({
      'auto-mark': true,
      'sync-account': { id: 18, name: 'TestUser' },
    });
    await fetch((globalThis as any).AniRekoRuntimeConfig.apiBase + '/__test/session?on=1');
    await fetch((globalThis as any).AniRekoRuntimeConfig.apiBase + '/__test/cycle-history?empty=1');
  });
  const page = await context.newPage();
  await page.goto(`${siteBase}/anime.html`);
  const tabId = await extensionTabId(`${siteBase}/*`);
  await waitForDetectorReady(tabId);
  const readPosts = () => worker.evaluate(async () =>
    (await (await fetch((globalThis as any).AniRekoRuntimeConfig.apiBase + '/__test/cycle-history')).json()).posts);

  // Simulate installing after playback already reached the watched threshold.
  await page.frameLocator('#main-player').locator('#episode-select')
    .selectOption({ label: '2 серия' });
  await setSyntheticPlayback(page.frameLocator('#main-player'), '#main-video', {
    currentTime: 260,
    paused: false,
  });
  await expect.poll(async () => (await storedTabState(tabId))?.player?.watched).toBe(true);
  await expect.poll(async () => (await readPosts()).find((request: any) =>
    request.command === 'start' && request.episode === 2 && request.position_sec >= 260),
    { timeout: 15_000 }).toMatchObject({ anime_id: 4242, expected_user_id: 18 });

  // Logged-in session → match% resolved for the badge/popup row.
  await expect.poll(async () => (await storedTabState(tabId))?.taste ?? null)
    .toMatchObject({ status: 'ok', percent: 87, labelKey: 'very_likely' });
  const popup = await openPopup(tabId);
  await expect(popup.locator('#taste-match strong')).toHaveText('87%');
  await expect(popup.locator('#taste-match .taste-verdict')).toHaveText('Высокая совместимость');
  // The row opens the anime page with the compatibility breakdown (contract deep link).
  await expect(popup.locator('#taste-match')).toHaveAttribute('href', `${apiBase}/ru/anime/tomb-raider-4242#match-why`);
  await expect(popup.locator('#taste-match .taste-why')).toHaveText('Почему?');
  await popup.close();
  await page.close();
});

test('refreshes stale metadata and completes the active cycle once on episode 12 of 12', async () => {
  await worker.evaluate(async () => {
    const resolvedAt = Date.now();
    await chrome.storage.local.set({
      'auto-mark': true,
      'sync-account': { id: 18, name: 'TestUser' },
      'search-cache-version': 8,
      'search-cache': {
        'расхититель гробниц': {
          match: {
            status: 'ok',
            query: 'Расхититель гробниц',
            animeId: 4242,
            title: 'Расхититель гробниц',
            slug: 'tomb-raider',
            year: 2024,
            type: 'TV',
            totalEpisodes: null,
            releaseStatus: null,
            completionMetadataReady: false,
            exact: true,
            resolvedAt,
          },
          expiresAt: resolvedAt + 7 * 24 * 3600 * 1000,
        },
      },
    });
    await fetch((globalThis as any).AniRekoRuntimeConfig.apiBase + '/__test/session?on=1&user=18');
    await fetch((globalThis as any).AniRekoRuntimeConfig.apiBase + '/__test/cycle-history?resume=active&firstWatch=1');
  });
  const page = await context.newPage();
  await page.goto(`${siteBase}/anime.html`);
  const tabId = await extensionTabId(`${siteBase}/*`);
  await page.frameLocator('#main-player').locator('#episode-select')
    .selectOption({ label: '12 серия' });
  await expect.poll(async () => (await storedTabState(tabId))?.player?.episode ?? null)
    .toBe(12);
  const countsBeforePlayback = await worker.evaluate(async () =>
    (await (await fetch((globalThis as any).AniRekoRuntimeConfig.apiBase + '/__test/request-counts')).json()));
  expect(countsBeforePlayback.search, 'seeded partial cache should serve recognition without a search').toBe(0);
  await setSyntheticPlayback(page.frameLocator('#main-player'), '#main-video', {
    currentTime: 260,
    paused: false,
  });

  const readPosts = () => worker.evaluate(async () =>
    (await (await fetch((globalThis as any).AniRekoRuntimeConfig.apiBase + '/__test/cycle-history')).json()).posts);
  const completions = async () => (await readPosts()).filter((request: any) => request.command === 'complete');
  await expect.poll(completions, { timeout: 15_000 }).toEqual([
    expect.objectContaining({ anime_id: 4242, episode: 12, expected_user_id: 18 }),
  ]);
  const countsAfterTransition = await worker.evaluate(async () =>
    (await (await fetch((globalThis as any).AniRekoRuntimeConfig.apiBase + '/__test/request-counts')).json()));
  expect(countsAfterTransition.search, JSON.stringify(countsAfterTransition.searchQueries)).toBe(1);

  // Continued playback does not complete the same cycle again.
  await page.waitForTimeout(6_000);
  const countsAfterMoreTicks = await worker.evaluate(async () =>
    (await (await fetch((globalThis as any).AniRekoRuntimeConfig.apiBase + '/__test/request-counts')).json()));
  expect(countsAfterMoreTicks.search).toBe(countsAfterTransition.search);
  expect(await completions()).toHaveLength(1);
  expect(countsAfterMoreTicks.statusPosts).toBe(0);
  await page.close();
});

test('scopes taste cache to the live AniReko account', async () => {
  await worker.evaluate(async () => {
    await fetch((globalThis as any).AniRekoRuntimeConfig.apiBase + '/__test/session?on=1&user=18');
  });
  const page = await context.newPage();
  await page.goto(`${siteBase}/anime.html`);
  const tabId = await extensionTabId(`${siteBase}/anime.html`);
  await expect.poll(async () => (await storedTabState(tabId))?.taste?.percent ?? null).toBe(87);

  await worker.evaluate(async () => {
    await fetch((globalThis as any).AniRekoRuntimeConfig.apiBase + '/__test/session?on=1&user=953');
    (globalThis as any).AniRekoTestHooks.expirePopupSession();
  });
  const accountPopup = await openPopup(tabId);
  await expect(accountPopup.locator('#account-label')).toContainText('Demo YooKassa');
  await accountPopup.close();
  await setSyntheticPlayback(page.frameLocator('#main-player'), '#main-video', {
    currentTime: 40,
    paused: false,
  });
  await expect.poll(async () => (await storedTabState(tabId))?.taste ?? null)
    .toMatchObject({ userKey: 'user:953', percent: 12, labelKey: 'unlikely' });
  const popup = await openPopup(tabId);
  await expect(popup.locator('#taste-match')).toContainText('12%');
  await popup.close();
  await page.close();
});

test('syncs resume progress on pause (episode, position, voice — no URL)', async () => {
  await worker.evaluate(async () => {
    await chrome.storage.local.set({
      'auto-mark': true,
      'sync-account': { id: 18, name: 'TestUser' },
    });
    await fetch((globalThis as any).AniRekoRuntimeConfig.apiBase + '/__test/session?on=1&user=18');
    await fetch((globalThis as any).AniRekoRuntimeConfig.apiBase + '/__test/cycle-history?resume=active&firstWatch=1');
  });
  const page = await context.newPage();
  await page.goto(`${siteBase}/anime.html`);
  const tabId = await extensionTabId(`${siteBase}/anime.html`);
  await expect.poll(async () => (await storedTabState(tabId))?.match?.status ?? null).toBe('ok');
  await waitForDetectorReady(tabId);

  const readProgress = () => worker.evaluate(async () =>
    (await (await fetch((globalThis as any).AniRekoRuntimeConfig.apiBase + '/__test/cycle-history')).json()).posts);
  await setSyntheticPlayback(page.frameLocator('#main-player'), '#main-video', {
    currentTime: 100,
    paused: false,
  });
  await waitForPlayerProgress(tabId, 100 / 310, { playing: true });
  expect(await readProgress()).toHaveLength(0);
  await page.frameLocator('#main-player').locator('#main-video')
    .evaluate((video) => (video as HTMLVideoElement).pause());


  await expect.poll(async () => {
    const progress = await readProgress();
    return progress[progress.length - 1]?.position_sec ?? null;
  }, { timeout: 10_000 }).toBeGreaterThanOrEqual(100);
  const posts = await readProgress();
  const last = posts[posts.length - 1];
  expect(last.anime_id).toBe(4242);
  expect(last.episode).toBe(2);
  expect(last.position_sec).toBeGreaterThanOrEqual(100);
  expect(last.duration_sec).toBe(310);
  expect(last.voice).toBe('AniTime Voice');
  expect(last.expected_user_id).toBe(18);
  // Юр-инвариант: ни URL, ни хоста источника в payload.
  expect(JSON.stringify(last)).not.toContain('127.0.0.1');
  expect(JSON.stringify(last)).not.toContain('http');

  // Текущая позиция и совпадающая серверная точка занимают одну строку.
  const popup = await openPopup(tabId);
  await expect(popup.locator('#playback-position')).toHaveText(/Серия 2 · \d+:\d{2} \/ 5:10/);
  await expect(popup.locator('#resume')).toContainText(/Серия 2 · \d+:\d{2}\s+AniTime Voice · Обновлено: сегодня/);
  await expect(popup.locator('#resume-row')).toBeHidden();

  // Кнопка ручного синка: работает и уходит в кулдаун (защита от закликивания).
  const syncButton = popup.locator('#resume-sync');
  await expect(syncButton).toBeEnabled();
  const postsBeforeManualSync = (await readProgress()).length;
  await setSyntheticPlayback(page.frameLocator('#main-player'), '#main-video', {
    currentTime: 120,
    paused: true,
  });
  await waitForPlayerProgress(tabId, 120 / 310);
  expect(await readProgress()).toHaveLength(postsBeforeManualSync);
  await openSettings(popup);
  await syncButton.click();
  await expect(syncButton).toHaveText('✓ обновлено');
  await expect(syncButton).toBeDisabled();
  await expect.poll(async () => (await readProgress()).length).toBeGreaterThan(postsBeforeManualSync);
  expect((await readProgress()).at(-1)?.position_sec).toBe(120);
  // Кулдаун переживает переоткрытие попапа (timestamp в storage).
  const popup2 = await openPopup(tabId);
  await expect(popup2.locator('#resume-sync')).toBeDisabled();
  await popup2.close();
  await popup.close();
  await page.close();
});

test('viewing matrix deduplicates entries and keeps their order', async ({}, testInfo) => {
  test.setTimeout(120_000);
  const { page, tabId } = await localPopupPage();
  const popup = await context.newPage();
  await popup.setViewportSize({ width: 390, height: 700 });
  try {
    const snapshot = await storedTabState(tabId);
    await popup.addInitScript(({ tabId, snapshot }) => {
      const params = new URLSearchParams(location.search);
      const hasLive = params.get('live') === 'yes';
      const resume = params.get('resume');
      const launch = params.get('launch');
      const quiet = params.get('quiet');
      const animeId = snapshot.match.animeId;
      const now = Date.now();
      const player = hasLive ? { ...snapshot.player, episode: 4, voice: 'AniLibria',
        currentTime: 4, duration: 1500, playbackRate: 1.8, playbackStarted: true, playing: quiet === 'queue-blocked' } : null;
      const state = { ...snapshot, player, displayPlayer: player, voice: 'AniLibria' };
      const record = {
        animeId,
        resumePoint: resume === 'none' ? null : { animeId, episode: resume === 'same' ? 4 : 2,
          voice: 'AniLibria', position: resume === 'same' ? 44 : 1333, lastWatchedAt: now - 86_400_000 },
        lastLaunch: launch === 'none' ? null : { episode: launch === 'same' ? 4 : 3,
          voice: 'AniLibria', position: launch === 'same' ? 4 : 19, lastWatchedAt: now },
      };
      const sessionGet = chrome.storage.session.get.bind(chrome.storage.session);
      chrome.storage.session.get = (async (keys: string | string[]) => {
        const values = await sessionGet(keys);
        if ([keys].flat().includes(`tab:${tabId}`)) values[`tab:${tabId}`] = state;
        return values;
      }) as typeof chrome.storage.session.get;
      const listen = chrome.storage.onChanged.addListener.bind(chrome.storage.onChanged);
      chrome.storage.onChanged.addListener = listener => listen((changes, area) => {
        if (area === 'session') delete changes[`tab:${tabId}`];
        listener(changes, area);
      });
      const localGet = chrome.storage.local.get.bind(chrome.storage.local);
      chrome.storage.local.get = (async (keys: string[]) => {
        const values = await localGet(keys);
        if (keys?.includes('watch-history')) {
          values['watch-history'] = { records: { matrix: record }, days: {} };
        }
        return values;
      }) as typeof chrome.storage.local.get;
      const send = chrome.runtime.sendMessage.bind(chrome.runtime);
      chrome.runtime.sendMessage = ((message: { type: string }) => {
        if (message.type === 'popup-watch-save-status') {
          return Promise.resolve({ unsaved: quiet === '403',
            ...(quiet === 'queue-blocked' && { blockingAnimeId: 9001 }) });
        }
        if (message.type === 'popup-session-info' && quiet === 'logged-out') {
          return Promise.resolve({ ok: false, status: 401 });
        }
        if (message.type === 'popup-session-info' && quiet === 'account-mismatch') {
          return Promise.resolve({ ok: true, payload: { success: true, user: { id: 19, name: 'OtherUser' } } });
        }
        if (message.type === 'popup-watch-history') {
          return Promise.resolve(quiet === 'pending' ? {
            ok: true, payload: { pending: true, snapshot: { history_adopted: false, readiness: 'ready' }, actions: [] },
          } : { ok: false, status: 503 });
        }
        return send(message);
      }) as typeof chrome.runtime.sendMessage;
    }, { tabId, snapshot });
    const folder = path.join(path.dirname(testInfo.outputDir), 'viewing-matrix');
    fs.mkdirSync(folder, { recursive: true });
    for (const live of ['no', 'yes']) for (const resume of ['none', 'same', 'other']) {
      for (const launch of ['none', 'same', 'other']) {
        const name = `live-${live}_resume-${resume}_launch-${launch}`;
        const params = new URLSearchParams({ tabId: String(tabId), live, resume, launch });
        await popup.goto(`chrome-extension://${extensionId}/popup.html?${params}`);
        await expect(popup.locator('#account-chip')).toBeVisible();
        const expected = [
          live === 'yes' && 'playback-row',
          resume !== 'none' && (live === 'no' || resume === 'other') && 'resume-row',
          launch !== 'none' && !(launch === 'same' && (live === 'yes' || resume === 'same')) && 'last-launch-row',
        ].filter(Boolean);
        const rows = popup.locator('#anime-fields > .viewing-row:not([hidden])');
        await expect.poll(() => rows.evaluateAll(items => items.map(item => item.id)), { message: name })
          .toEqual(expected);
        expect(await popup.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
        await popup.locator(expected.length ? '#anime-fields' : '#player-check')
          .screenshot({ path: path.join(folder, name + '.png') });
      }
    }
    for (const quiet of ['queue-blocked', 'pending', '403', 'logged-out', 'account-mismatch']) {
      const params = new URLSearchParams({ tabId: String(tabId), quiet, live: 'yes', resume: 'none', launch: 'none' });
      await popup.goto(`chrome-extension://${extensionId}/popup.html?${params}`);
      await expect(popup.locator('#playback-row')).toBeVisible();
      await expect(popup.locator('#watch-save-warning')).toHaveCount(0);
      if (quiet === 'logged-out') {
        await expect(popup.locator('#sync-status-text')).toHaveText('Войдите на сайте под своим аккаунтом');
        await expect(popup.locator('#header-login')).toBeVisible();
      } else if (quiet === 'account-mismatch') {
        await expect(popup.locator('#sync-status-text')).toHaveText('Аккаунт на сайте сменился');
        await expect(popup.locator('#sync-status-action')).toBeVisible();
      } else {
        await expect(popup.locator('#account-chip')).toBeVisible();
        const chip = popup.locator('#account-chip');
        if (quiet === '403') {
          await expect(chip).toHaveClass(/sync-unsaved/);
          await expect(chip).toHaveAttribute('title', 'Некоторые просмотры ещё не сохранены на сайте');
        } else await expect(chip).not.toHaveClass(/sync-unsaved/);
        await expect(popup.locator('#watch-cycle-card')).toBeHidden();
      }
      expect(await popup.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
      await popup.screenshot({ path: path.join(folder, `quiet-sync-${quiet}.png`), fullPage: true });
    }
  } finally { await popup.close(); await page.close(); }
});

test('a short earlier episode stays local and leaves the server resume on episode 7', async ({}, testInfo) => {
  await worker.evaluate(async () => {
    await chrome.storage.local.set({ 'auto-mark': true, 'sync-account': { id: 18, name: 'TestUser' },
      'watch-history': { days: {}, records: { 'расхититель гробниц::7': {
        animeId: 4242, episode: 7, position: 1371, duration: 1500, voice: 'Dream Cast',
        watchedSeconds: 700, lastWatchedAt: Date.now() - 60000,
      } } } });
    const base = (globalThis as any).AniRekoRuntimeConfig.apiBase;
    await fetch(base + '/__test/session?on=1&user=18');
    await fetch(base + '/__test/cycle-history?resume=active&firstWatch=1&episode=7');
  });
  let page = await context.newPage();
  let popup: Page | undefined;
  const url = `${siteBase}/earlier-episode.html`;
  try {
    await page.goto(url);
    const tabId = await extensionTabId(url);
    await waitForDetectorReady(tabId);
    const player = page.frameLocator('#main-player');
    await player.locator('#episode-select').selectOption({ label: '1 серия' });
    await setSyntheticPlayback(player, '#main-video', { currentTime: 19, paused: false });
    await waitForPlayerProgress(tabId, 19 / 310, { playing: true });
    await setSyntheticPlayback(player, '#main-video', { currentTime: 19, paused: true });
    await expect.poll(async () => (await storedTabState(tabId))?.player?.playing).toBe(false);
    popup = await openPopup(tabId);
    await popup.setViewportSize({ width: 390, height: 700 });
    await expect(popup.locator('#resume')).toContainText('Серия 7 · 22:51');
    await expect(popup.locator('#playback-position')).toContainText('Серия 1 · 0:19');
    await expect(popup.locator('#last-launch-row')).toBeHidden();
    expect(await popup.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    await popup.screenshot({ path: testInfo.outputPath('resume-popup-390.png') });
    await popup.close();
    await page.close();
    await expect.poll(async () => await storedTabState(tabId)).toBeUndefined();
    const remote = await (await fetch(apiBase + '/__test/cycle-history')).json();
    expect(remote.current).toMatchObject({ episode: 7, position_sec: 1371 });
    expect(remote.posts).toHaveLength(0);
    page = await context.newPage();
    await page.setViewportSize({ width: 390, height: 700 });
    await page.goto(url);
    const reopenedId = await extensionTabId(url);
    await expect(page.locator('[data-anireko-resume-hint]')).toBeVisible();
    await expect.poll(async () => (await storedTabState(reopenedId))?.resumeAtOpen).toMatchObject({
      episode: 7, position: 1371, lastLaunch: { episode: 1, position: expect.closeTo(19, 0) },
    });
    await page.screenshot({ path: testInfo.outputPath('resume-hint-390.png') });
  } finally { await popup?.close(); await page.close(); }
});

for (const refreshBeforeWatched of [false, true]) {
  test(`uploads watched crossing and cross-origin tab close (refresh: ${refreshBeforeWatched})`, async () => {
    await worker.evaluate(async () => {
      await chrome.storage.local.set({ 'auto-mark': true, 'sync-account': { id: 18, name: 'TestUser' } });
      const base = (globalThis as any).AniRekoRuntimeConfig.apiBase;
      await fetch(base + '/__test/session?on=1&user=18');
      await fetch(base + '/__test/cycle-history?resume=active&firstWatch=1');
    });
    const page = await context.newPage();
    try {
      const url = `${siteBase}/anime.html`;
      await page.goto(url);
      const tabId = await extensionTabId(url);
      await waitForDetectorReady(tabId);
      const iframe = page.locator('#main-player');
      expect(new URL((await iframe.getAttribute('src'))!, url).origin).not.toBe(new URL(url).origin);
      const historyFixture = async () => (await (await fetch(apiBase + '/__test/cycle-history')).json());
      const currentOnServer = async () => (await historyFixture()).current;
      expect(await currentOnServer()).toMatchObject({ episode: 1, position_sec: 1371, kind: 'watching' });
      const playAt = async (position: number) => {
        await setSyntheticPlayback(page.frameLocator('#main-player'), '#main-video', { currentTime: position, paused: false });
        await waitForPlayerProgress(tabId, position / 310, { playing: true });
      };
      await playAt(200);
      expect((await storedTabState(tabId))?.player).toMatchObject({ playing: true, watched: false });
      expect((await historyFixture()).posts).toHaveLength(0);
      // A worker restart or history refresh can leave no prepared capability
      // when the first watched observation arrives.
      if (refreshBeforeWatched) await worker.evaluate(() => (globalThis as any).invalidateWatchController());
      await playAt(260);
      await expect.poll(async () => (await storedTabState(tabId))?.player?.watched).toBe(true);
      await expect.poll(currentOnServer, { timeout: 10_000 }).toMatchObject({
        episode: 2, position_sec: refreshBeforeWatched ? expect.any(Number) : 260,
      });
      const watched = await currentOnServer();
      expect(watched.position_sec).toBeGreaterThanOrEqual(260);
      expect((await historyFixture()).posts).toHaveLength(1);
      await playAt(280);
      expect((await storedTabState(tabId))?.player).toMatchObject({ playing: true, watched: true });
      await expect.poll(() => worker.evaluate(async (id) => {
        const key = 'tab-close-progress:' + id;
        return (await chrome.storage.session.get(key))[key]?.request.position_sec;
      }, tabId)).toBe(280);
      expect(await currentOnServer()).toEqual(watched);
      await page.close();
      await expect.poll(currentOnServer).toMatchObject({ episode: 2, position_sec: 280, cycle_id: watched.cycle_id });
      expect((await historyFixture()).posts).toHaveLength(2);
      expect((await popupReadGate('session')).reads).toBeLessThanOrEqual(1);
    } finally { await page.close(); }
  });
}

test('playback reuses a fresh account and history and does not retry POST 403', async () => {
  const { page, tabId } = await localPopupPage();
  let reopened: Page | undefined;
  let popup: Page | undefined;
  try {
    const url = `${siteBase}/anime.html`;
    await fetch(apiBase + '/__test/cycle-history?resume=active&firstWatch=1&reject=1');
    const before = { session: (await popupReadGate('session')).reads, history: (await popupReadGate('history')).reads };
    const frame = page.frameLocator('#main-player');
    await setSyntheticPlayback(frame, '#main-video', { currentTime: 80, paused: false });
    await waitForPlayerProgress(tabId, 80 / 310, { playing: true });
    await expect.poll(async () => (await popupReadGate('history')).reads).toBe(before.history + 1);
    expect((await popupReadGate('session')).reads - before.session).toBeLessThanOrEqual(1);
    await frame.locator('#main-video').evaluate(video => (video as HTMLVideoElement).pause());
    const posts = async () => (await (await fetch(apiBase + '/__test/cycle-history')).json()).rejectedPosts;
    await expect.poll(posts).toBe(1);
    const counts = { session: (await popupReadGate('session')).reads, history: (await popupReadGate('history')).reads };
    await expect.poll(() => worker.evaluate(async () =>
      (await chrome.storage.local.get('watch-recovery-v1'))['watch-recovery-v1']?.rejected)).toBe(403);
    await setSyntheticPlayback(frame, '#main-video', { currentTime: 160, paused: false });
    await waitForPlayerProgress(tabId, 160 / 310, { playing: true });
    await frame.locator('#main-video').evaluate(video => (video as HTMLVideoElement).pause());
    await worker.evaluate(() => (globalThis as any).AniRekoTestHooks.recoverPendingWatchNow());
    await page.close();
    reopened = await context.newPage();
    await reopened.goto(url);
    const repeatId = await extensionTabId(url);
    await waitForDetectorReady(repeatId);
    popup = await openPopup(repeatId);
    await expect(popup.locator('#playback-row')).toBeHidden();
    await expect(popup.locator('#watch-save-warning')).toHaveCount(0);
    await popup.close();
    await setSyntheticPlayback(reopened.frameLocator('#main-player'), '#main-video', { currentTime: 80, paused: false });
    await waitForPlayerProgress(repeatId, 80 / 310, { playing: true });
    await reopened.frameLocator('#main-player').locator('#main-video').evaluate(video => (video as HTMLVideoElement).pause());
    await expect.poll(async () => (await storedTabState(repeatId))?.player?.playing).toBe(false);
    await worker.evaluate(id => (globalThis as any).AniRekoTestHooks.waitForTabWork(id), repeatId);
    expect(await posts()).toBe(1);
    expect((await popupReadGate('session')).reads).toBe(counts.session);
    expect((await popupReadGate('history')).reads).toBe(counts.history);
    popup = await openPopup(repeatId);
    await expect(popup.locator('#account-chip')).not.toHaveClass(/sync-unsaved/);
    expect(await posts()).toBe(1);
    expect((await popupReadGate('session')).reads).toBe(counts.session);
    expect((await popupReadGate('history')).reads).toBe(counts.history);
    await openSettings(popup);
    await popup.locator('#resume-sync').click();
    await expect.poll(posts).toBe(2);
    await expect(popup.locator('#account-chip')).toHaveClass(/sync-unsaved/);
    await expect(popup.locator('#watch-save-warning')).toHaveCount(0);
    const until = await worker.evaluate(async () =>
      (await chrome.storage.local.get('popup-sync-at:18:4242'))['popup-sync-at:18:4242'] + 60_000);
    await popup.close();
    await fetch(apiBase + '/__test/cycle-history?reject=0');
    popup = await openPopup(repeatId, siteBase, new Date(until - 5_000));
    await openSettings(popup);
    await expect(popup.locator('#resume-sync')).toBeDisabled();
    await popup.close();
    popup = await openPopup(repeatId, siteBase, new Date(until + 1));
    await openSettings(popup);
    await popup.locator('#resume-sync').click();
    await expect.poll(async () => (await (await fetch(apiBase + '/__test/cycle-history')).json()).posts.length).toBe(1);
    await expect.poll(() => worker.evaluate(async () =>
      (await chrome.storage.local.get('watch-command-pending-v1'))['watch-command-pending-v1'])).toBeUndefined();
    await expect(popup.locator('#account-chip')).not.toHaveClass(/sync-unsaved/);
  } finally { await popup?.close(); await reopened?.close(); await page.close(); }
});

test('a rejected position retries once when another episode starts on a new document', async () => {
  const { page, tabId } = await localPopupPage();
  let next: Page | undefined;
  const rejectedPosts = async () => (await (await fetch(apiBase + '/__test/cycle-history')).json()).rejectedPosts;
  try {
    await fetch(apiBase + '/__test/cycle-history?resume=active&firstWatch=1&reject=1');
    const video = page.frameLocator('#main-player');
    await setSyntheticPlayback(video, '#main-video', { currentTime: 80, paused: false });
    await waitForPlayerProgress(tabId, 80 / 310, { playing: true });
    await video.locator('#main-video').evaluate(element => (element as HTMLVideoElement).pause());
    await expect.poll(rejectedPosts).toBe(1);
    await expect.poll(() => worker.evaluate(async () =>
      (await chrome.storage.local.get('watch-recovery-v1'))['watch-recovery-v1']?.rejected)).toBe(403);
    await page.close();
    next = await context.newPage();
    const url = `${siteBase}/earlier-episode.html`;
    await next.goto(url);
    const nextId = await extensionTabId(url);
    await waitForDetectorReady(nextId);
    const nextVideo = next.frameLocator('#main-player');
    await nextVideo.locator('#episode-select').selectOption({ label: '1 серия' });
    await setSyntheticPlayback(nextVideo, '#main-video', { currentTime: 80, paused: false });
    await expect.poll(rejectedPosts).toBe(2);
    await expect.poll(() => worker.evaluate(async () =>
      (await chrome.storage.local.get('watch-recovery-v1'))['watch-recovery-v1']?.attemptedEpisode)).toBe(1);
    await nextVideo.locator('#main-video').evaluate(element => (element as HTMLVideoElement).pause());
    await worker.evaluate(id => (globalThis as any).AniRekoTestHooks.waitForTabWork(id), nextId);
    expect(await rejectedPosts()).toBe(2);
  } finally { await next?.close(); await page.close(); }
});

test('writes ordered positions to one cycle and saves the attested live position on tab close', async () => {
  // This scenario includes page readiness, two pause saves and a real tab close.
  test.setTimeout(90_000);
  await worker.evaluate(async () => {
    await chrome.storage.local.set({ 'auto-mark': true, 'sync-account': { id: 18, name: 'TestUser' } });
    const base = (globalThis as any).AniRekoRuntimeConfig.apiBase;
    await fetch(base + '/__test/session?on=1&user=18');
    await fetch(base + '/__test/cycle-history?resume=active&firstWatch=1');
  });
  const page = await context.newPage();
  try {
    await page.goto(`${siteBase}/anime.html`);
    const tabId = await extensionTabId(`${siteBase}/anime.html`);
    await waitForDetectorReady(tabId);
    const readProgress = async () =>
      (await (await fetch(apiBase + '/__test/cycle-history')).json()).posts.filter((request: any) =>
        request.command === 'progress');
    const player = page.frameLocator('#main-player');
    let historyAfterPause = null;
    let sessionAfterPause = null;
    for (const position of [100, 200]) {
      await setSyntheticPlayback(player, '#main-video', { currentTime: position, paused: false });
      await waitForPlayerProgress(tabId, position / 310, { playing: true });
      // The first play observation loads the existing cycle used by the pause save.
      if (historyAfterPause === null) {
        await worker.evaluate(id => (globalThis as any).AniRekoTestHooks.waitForTabWork(id), tabId);
      }
      if (historyAfterPause !== null) expect((await popupReadGate('history')).reads).toBe(historyAfterPause);
      if (sessionAfterPause !== null) expect((await popupReadGate('session')).reads).toBe(sessionAfterPause);
      await player.locator('#main-video').evaluate(video => (video as HTMLVideoElement).pause());
      await expect.poll(async () => (await readProgress()).at(-1)?.position_sec).toBeGreaterThanOrEqual(position);
      await expect.poll(() => worker.evaluate(async () =>
        (await chrome.storage.local.get('watch-command-pending-v1'))['watch-command-pending-v1'])).toBeUndefined();
      const historyNow = (await popupReadGate('history')).reads;
      if (historyAfterPause !== null) expect(historyNow).toBe(historyAfterPause + 1);
      historyAfterPause = historyNow;
      sessionAfterPause = (await popupReadGate('session')).reads;
    }
    const saved = await readProgress();
    expect(saved).toHaveLength(2);
    expect((await popupReadGate('session')).reads).toBeLessThanOrEqual(1);
    expect(new Set(saved.map((request: any) => request.cycle_id)).size).toBe(1);
    expect(saved.map((request: any) => request.expected_version)).toEqual(
      [...new Set(saved.map((request: any) => request.expected_version))].sort((a: any, b: any) => a - b));
    await expect.poll(() => worker.evaluate(async () =>
      (await chrome.storage.local.get('watch-command-pending-v1'))['watch-command-pending-v1'])).toBeUndefined();

    const coldTabId = 987654;
    await worker.evaluate(async ({ realTabId, id }) => {
      const hooks = (globalThis as any).AniRekoTestHooks;
      const previous = (await chrome.storage.session.get(`tab:${realTabId}`))[`tab:${realTabId}`];
      if (!previous?.player) throw new Error('fixture_playback_missing');
      const stale = { ...previous, tabId: id, player: { ...previous.player, currentTime: 240 } };
      await chrome.storage.session.set({ [`tab:${id}`]: stale });
      hooks.dropTabState(id);
      await hooks.finalizeRemovedTab(id);
    }, { realTabId: tabId, id: coldTabId });
    expect(await readProgress()).toEqual(saved);
    expect(await storedTabState(coldTabId)).toBeUndefined();
    await setSyntheticPlayback(player, '#main-video', { currentTime: 240, paused: true });
    await waitForPlayerProgress(tabId, 240 / 310);
    await expect.poll(() => worker.evaluate(async (id) => {
      const key = 'tab-close-progress:' + id;
      return (await chrome.storage.session.get(key))[key]?.request.position_sec;
    }, tabId)).toBe(240);
    await page.close();
    await expect.poll(async () => (await readProgress()).at(-1)?.position_sec).toBe(240);
    await expect.poll(() => worker.evaluate(async () =>
      (await chrome.storage.local.get('watch-command-pending-v1'))['watch-command-pending-v1'])).toBeUndefined();
    expect((await readProgress())).toHaveLength(3);
    expect((await popupReadGate('history')).reads).toBe(historyAfterPause! + 1);
    expect((await popupReadGate('session')).reads).toBeLessThanOrEqual(1);
    expect((await readProgress()).at(-1)?.cycle_id).toBe(saved[0].cycle_id);
  } finally { await page.close(); }
});
test('pauses sync when the site cookie switches to another account until explicit rebind', async () => {
  await worker.evaluate(async () => {
    await chrome.storage.local.set({
      'auto-mark': true,
      'sync-account': { id: 18, name: 'TestUser' },
    });
    await fetch((globalThis as any).AniRekoRuntimeConfig.apiBase + '/__test/session?on=1&user=18');
    await fetch((globalThis as any).AniRekoRuntimeConfig.apiBase + '/__test/session?on=1&user=953');
  });
  const page = await context.newPage();
  await page.goto(`${siteBase}/anime.html`);
  const tabId = await extensionTabId(`${siteBase}/anime.html`);
  const popup = await openPopup(tabId);

  await expect(popup.locator('#account-label')).toContainText('Demo YooKassa');
  await expect(popup.locator('#account-warning')).toContainText('Синхронизация приостановлена');
  await expect(popup.locator('#auto-mark')).not.toBeChecked();
  await expect(popup.locator('#resume-sync')).toBeDisabled();

  const before = await worker.evaluate(async () =>
    (await (await fetch((globalThis as any).AniRekoRuntimeConfig.apiBase + '/__test/progress')).json()).length);
  await worker.evaluate(async () => {
    await (globalThis as any).AniRekoTestHooks.syncProgress({
      match: { status: 'ok', exact: true, animeId: 4242 },
      player: { playbackStarted: true, currentTime: 123, duration: 310, episode: 4 },
      recognition: { voice: 'AniTime Voice' },
    }, true);
  });
  await page.waitForTimeout(300);
  const afterBlocked = await worker.evaluate(async () =>
    (await (await fetch((globalThis as any).AniRekoRuntimeConfig.apiBase + '/__test/progress')).json()).length);
  expect(afterBlocked).toBe(before);

  popup.once('dialog', (dialog) => dialog.accept());
  await openSettings(popup);
  await Promise.all([popup.waitForEvent('domcontentloaded'), popup.locator('#auto-mark').click()]);
  await expect.poll(async () => worker.evaluate(async () =>
    (await chrome.storage.local.get('sync-account'))['sync-account']?.id)).toBe(953);
  await popup.close();
  await worker.evaluate(async () => {
    await chrome.storage.local.set({
      'auto-mark': true,
      'sync-account': { id: 18, name: 'TestUser' },
    });
    await fetch((globalThis as any).AniRekoRuntimeConfig.apiBase + '/__test/session?on=1&user=18');
  });
  await page.close();
});

test('keeps the visible episodic player active when a hidden short video is also playing', async () => {
  const page = await context.newPage();
  await page.goto(`${siteBase}/anime.html`);
  const tabId = await extensionTabId(`${siteBase}/*`);
  await waitForDetectorReady(tabId);

  await setSyntheticPlayback(page.frameLocator('#hidden-player'), '#hidden-video', {
    currentTime: 20,
    paused: false,
  });
  await setSyntheticPlayback(page.frameLocator('#main-player'), '#main-video', {
    currentTime: 155,
    paused: false,
  });
  await waitForPlayerProgress(tabId, 0.5, { playing: true });
  await page.frameLocator('#hidden-player').locator('body').evaluate(() => {
    window.parent.postMessage({ eventType: 'selectEpisode', data: '77' }, '*');
  });
  await page.waitForTimeout(150);

  const popup = await openPopup(tabId);
  await expect(popup.locator('#playback-row')).toHaveAttribute('title', /html5 · 2 плеера$/);
  await expect(popup.locator('#episode')).toHaveText('Серия 2');
  await expect(popup.locator('#progress')).toHaveAttribute('aria-valuenow', '50.0');
  await expect(popup.locator('#status')).toHaveText('смотрю');
  await expect(popup.locator('#voice')).toHaveText('AniTime Voice');
  expect((await storedTabState(tabId))?.player?.episode).toBe(2);
  await popup.close();
  await page.close();
});

test('popup keeps paused display-only episode and progress across session updates', async () => {
  const page = await context.newPage();
  await page.goto(`${siteBase}/anime.html`);
  const tabId = await extensionTabId(`${siteBase}/*`);
  await waitForDetectorReady(tabId);
  await setSyntheticPlayback(page.frameLocator('#main-player'), '#main-video', {
    currentTime: 155,
    paused: false,
  });
  await waitForPlayerProgress(tabId, 0.5, { playing: true });
  const state = await storedTabState(tabId);
  // Keep the synthetic popup projection independent of the live tab's reports.
  const popupTabId = 2_000_000_000;
  const key = `tab:${popupTabId}`;
  const snapshot = {
    ...state,
    player: null,
    voice: 'Unconfirmed Voice',
    displayPlayer: { ...state.player, currentTime: 155, progress: 0.5, playing: false, paused: true, voice: null },
  };
  await worker.evaluate(async ({ key, snapshot }) => {
    await chrome.storage.session.set({ [key]: snapshot });
  }, { key, snapshot });

  const popup = await context.newPage();
  await popup.addInitScript(({ id, url, token }) => {
    const getTab = chrome.tabs.get.bind(chrome.tabs);
    const sendMessage = chrome.tabs.sendMessage.bind(chrome.tabs);
    chrome.tabs.get = ((requestedId: number) => requestedId === id
      ? Promise.resolve({ id, url })
      : getTab(requestedId)) as typeof chrome.tabs.get;
    chrome.tabs.sendMessage = ((requestedId: number, message: { type?: string }, options?: chrome.tabs.MessageSendOptions) =>
      requestedId === id && message.type === 'anireko-detector-status'
        ? Promise.resolve({ ok: true, documentUrl: url, documentToken: token })
        : sendMessage(requestedId, message, options)) as typeof chrome.tabs.sendMessage;
  }, { id: popupTabId, url: state.pageUrl, token: state.navigationToken });
  await popup.goto(`chrome-extension://${extensionId}/popup.html?tabId=${popupTabId}`);
  await expect(popup.locator('#episode')).toHaveText('Серия 2');
  await expect(popup.locator('#status')).toHaveText('пауза');
  await expect(popup.locator('#voice')).toHaveText('—');
  await expect(popup.locator('#progress')).toHaveAttribute('aria-valuenow', '50.0');
  let reloads = 0;
  popup.on('framenavigated', (frame) => {
    if (frame === popup.mainFrame()) reloads += 1;
  });
  snapshot.displayPlayer.progress = 0.6;
  snapshot.displayPlayer.episode = 3;
  await worker.evaluate(async ({ key, snapshot }) => {
    await chrome.storage.session.set({ [key]: snapshot });
  }, { key, snapshot });
  await expect(popup.locator('#progress')).toHaveAttribute('aria-valuenow', '60.0');
  await expect(popup.locator('#episode')).toHaveText('Серия 3');
  expect(reloads).toBe(0);
  await popup.close();
  await page.close();
  await worker.evaluate(async (key) => chrome.storage.session.remove(key), key);
});

test('native Chrome host access detects an unseen site and its cross-origin player', async () => {
  const unseenOrigin = `http://127.0.0.3:${fixturePort}`;
  const page = await context.newPage();
  await page.goto(`${unseenOrigin}/anime.html`);
  const tabId = await extensionTabId(`${unseenOrigin}/*`);
  await expect.poll(async () => (await storedTabState(tabId))?.match?.status ?? null).toBe('ok');
  await waitForDetectorReady(tabId);
  await page.close();
});

test('calendar remembers its state and settings start collapsed on every opening', async ({}, testInfo) => {
  const page = await context.newPage();
  await page.goto(`${siteBase}/anime.html`);
  const tabId = await extensionTabId(`${siteBase}/*`);
  await expect.poll(async () => (await storedTabState(tabId))?.match?.status ?? null).toBe('ok');
  let popup = await openPopup(tabId);
  const saved = await popup.evaluate(key => localStorage.getItem(key), POPUP_LAYOUT_KEY);
  try {
    await popup.evaluate(key => localStorage.removeItem(key), POPUP_LAYOUT_KEY);
    await popup.reload();
    await expect(popup.locator('#title')).toHaveText('Расхититель гробниц');
    await expect(popup.locator('#today-time')).toBeVisible();
    await expect(popup.locator('#week-chart')).toBeHidden();
    await expect(popup.locator('#activity-toggle')).toHaveAttribute('aria-expanded', 'false');
    await expect(popup.locator('#account')).toBeHidden();
    await expect(popup.locator('#sync-status')).toBeVisible();
    await expect(popup.locator('#auto-mark')).toBeHidden();
    await expect(popup.locator('.privacy-controls')).toBeHidden();
    await expect(popup.locator('#settings-toggle')).toHaveAttribute('aria-expanded', 'false');
    await fitPopup(popup, 700);
    await popup.screenshot({ path: testInfo.outputPath('collapsed-default-ru.png'), fullPage: true });

    await popup.locator('#activity-toggle').click();
    await expect(popup.locator('#week-chart .activity-cell')).toHaveCount(84);
    await expect(popup.locator('#week-chart')).toBeVisible();
    await popup.locator('#settings-toggle').click();
    await expect(popup.locator('#settings-toggle')).toHaveAttribute('aria-expanded', 'true');
    await expect(popup.locator('#auto-mark')).toBeVisible();
    await expect(popup.locator('#delete-local-data')).toBeVisible();

    await popup.close();
    popup = await openPopup(tabId);
    await expect(popup.locator('#week-chart')).toBeVisible();
    await expect(popup.locator('#auto-mark')).toBeHidden();
    await expect(popup.locator('#settings-toggle')).toHaveAttribute('aria-expanded', 'false');
    expect(await popup.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  } finally {
    await popup.evaluate(({ key, value }) => value === null ? localStorage.removeItem(key) : localStorage.setItem(key, value),
      { key: POPUP_LAYOUT_KEY, value: saved });
    await popup.close();
    await page.close();
  }
});

test('asks once to enable sync after sign-in and the status line enables it directly', async ({}, testInfo) => {
  const unbind = () => worker.evaluate(async () => {
    await chrome.storage.local.set({ 'auto-mark': false });
    await chrome.storage.local.remove('sync-account');
    await fetch((globalThis as any).AniRekoRuntimeConfig.apiBase + '/__test/session?on=1&user=18');
  });
  const boundUser = () => worker.evaluate(async () => {
    const stored = await chrome.storage.local.get(['auto-mark', 'sync-account']);
    return stored['auto-mark'] === true ? stored['sync-account']?.id ?? null : null;
  });
  await unbind();
  const page = await context.newPage();
  await page.goto(`${siteBase}/anime.html`);
  const tabId = await extensionTabId(`${siteBase}/*`);
  await expect.poll(async () => (await storedTabState(tabId))?.match?.status ?? null).toBe('ok');
  let popup = await openPopup(tabId);
  const saved = await popup.evaluate(key => localStorage.getItem(key), POPUP_LAYOUT_KEY);
  const setLayout = (value: object) => popup.evaluate(({ key, value }) => localStorage.setItem(key, JSON.stringify(value)),
    { key: POPUP_LAYOUT_KEY, value });
  try {
    // First popup after sign-in: only the question.
    await setLayout({});
    await popup.reload();
    await expect(popup.locator('#sync-prompt')).toBeVisible();
    await expect(popup.locator('#sync-prompt-title')).toHaveText('Синхронизировать прогресс с аккаунтом?');
    await expect(popup.locator('#anime-check')).toBeHidden();
    await expect(popup.locator('#settings-panel')).toBeHidden();
    await fitPopup(popup, 640);
    await popup.screenshot({ path: testInfo.outputPath('sync-prompt-ru.png'), fullPage: true });

    // The popup reloads on every page-state change. While the account check is
    // still pending the question stays on screen (button inactive) instead of
    // flashing the normal view.
    await popupReadGate('session', '&hold=1');
    try {
      await popup.reload();
      await expect.poll(async () => (await popupReadGate('session')).pending).toBeGreaterThan(0);
      await expect(popup.locator('#sync-prompt')).toBeVisible();
      await expect(popup.locator('#anime-check')).toBeHidden();
      await expect(popup.locator('#sync-prompt-enable')).toBeDisabled();
    } finally {
      await popupReadGate('session', '&hold=0');
    }
    await expect(popup.locator('#sync-prompt-enable')).toBeEnabled();
    await expect(popup.locator('#sync-prompt')).toBeVisible();

    // «Не сейчас» is remembered; the status line then turns sync on in one click.
    await popup.locator('#sync-prompt-later').click();
    await expect(popup.locator('#sync-prompt')).toBeHidden();
    await expect(popup.locator('#anime-check')).toBeVisible();
    await popup.reload();
    await expect(popup.locator('#anime-check')).toBeVisible();
    await expect(popup.locator('#sync-prompt')).toBeHidden();
    await expect(popup.locator('#sync-status')).toContainText('выключена');
    await popup.screenshot({ path: testInfo.outputPath('sync-status-off-ru.png'), fullPage: true });
    expect(await boundUser()).toBeNull();
    const sessionReadsBeforeEnable = (await popupReadGate('session')).reads;
    await popup.locator('#sync-status-action').click();
    await expect.poll(boundUser).toBe(18);
    await expect(popup.locator('#sync-status')).toContainText('включена');
    expect((await popupReadGate('session')).reads).toBe(sessionReadsBeforeEnable + 1);

    // Answering «Включить синхронизацию» binds right away as well.
    await unbind();
    await setLayout({});
    await popup.reload();
    await popup.locator('#sync-prompt-enable').click();
    await expect.poll(boundUser).toBe(18);
    await expect(popup.locator('#sync-prompt')).toBeHidden();
    await expect(popup.locator('#anime-check')).toBeVisible();
  } finally {
    await worker.evaluate(async () => {
      await chrome.storage.local.set({ 'auto-mark': true, 'sync-account': { id: 18, name: 'TestUser' } });
    });
    await popup.evaluate(({ key, value }) => value === null ? localStorage.removeItem(key) : localStorage.setItem(key, value),
      { key: POPUP_LAYOUT_KEY, value: saved });
    await popup.close();
    await page.close();
  }
});

test('shows where you stopped on the anime page once, hides it on play, and can be turned off', async () => {
  const seed = () => worker.evaluate(async () => {
    await (globalThis as any).AniRekoTestHooks.seedLocalHistory({ days: {}, records: {
      'расхититель гробниц::2': { title: 'Расхититель гробниц', episode: 2, animeId: 4242, position: 1386,
        duration: 1440, voice: 'AniLibria', watchedSeconds: 600, lastWatchedAt: Date.now() - 1000 },
    } });
  });
  await seed();
  const page = await context.newPage();
  await page.goto(`${siteBase}/anime.html`);
  const hint = page.locator('[data-anireko-resume-hint]');
  await expect(hint).toHaveCount(1, { timeout: 10_000 });
  await page.waitForTimeout(400);
  await page.screenshot({ path: path.join(__dirname, '..', 'test-results', 'screens', 'resume-hint-ru.png'),
    clip: { x: 0, y: 0, width: 1280, height: 720 } });
  // The iframe starts while the hint is suspended. No synthetic top-level play.
  const session = await context.newCDPSession(page);
  await session.send('Emulation.setFocusEmulationEnabled', { enabled: false });
  const other = await context.newPage();
  await other.bringToFront();
  await expect(hint).toHaveCount(0);
  await setSyntheticPlayback(page.frameLocator('#main-player'), '#main-video', { currentTime: 5, paused: false });
  // While the video plays, the popup keeps where the user stopped when the page
  // opened (23:06), not the live position that the player card already shows.
  const playingTab = await extensionTabId(`${siteBase}/anime.html`);
  await expect.poll(async () => (await storedTabState(playingTab))?.player?.playing ?? null).toBe(true);
  await page.bringToFront();
  await expect.poll(() => page.evaluate(() => document.hasFocus())).toBe(true);
  await expect(hint).toHaveCount(0, { timeout: 1000 });
  await other.close();
  await session.detach();
  const playingPopup = await openPopup(playingTab);
  await expect(playingPopup.locator('#resume')).toBeVisible();
  await expect(playingPopup.locator('#resume')).toContainText('23:06');
  await expect(playingPopup.locator('#resume')).toContainText('AniLibria');
  await fitPopup(playingPopup);
  await playingPopup.screenshot({ path: path.join(__dirname, '..', 'test-results', 'screens', 'resume-while-playing.png') });
  await playingPopup.close();
  await page.close();

  // Turned off in settings: no hint on the next page load.
  const control = await context.newPage();
  await control.goto(`${siteBase}/anime.html`);
  // A click anywhere on the card dismisses it.
  const controlHint = control.locator('[data-anireko-resume-hint]');
  await expect(controlHint).toHaveCount(1, { timeout: 10_000 });
  await control.waitForTimeout(300);
  await controlHint.click();
  await expect(controlHint).toHaveCount(0);
  await seed();
  await control.reload();
  await expect(controlHint).toHaveCount(1, { timeout: 10_000 });
  const controlSession = await context.newCDPSession(control);
  await controlSession.send('Emulation.setFocusEmulationEnabled', { enabled: false });
  const tabId = await extensionTabId(`${siteBase}/anime.html`);
  const popup = await openPopup(tabId);
  await expect(controlHint).toHaveCount(0);
  await expect(popup.locator('#resume-hint-setting')).toBeChecked();
  await openSettings(popup);
  await popup.locator('#resume-hint-option').click();
  await expect.poll(() => worker.evaluate(async () => (await chrome.storage.local.get('resume-hint'))['resume-hint'])).toBe(false);
  await popup.close();
  await control.bringToFront();
  await expect.poll(() => control.evaluate(() => document.hasFocus())).toBe(true);
  await expect(controlHint).toHaveCount(0, { timeout: 1000 });
  await controlSession.detach();
  await control.close();
  try {
    await seed();
    const again = await context.newPage();
    await again.goto(`${siteBase}/anime.html`);
    const againTab = await extensionTabId(`${siteBase}/anime.html`);
    await expect.poll(async () => (await storedTabState(againTab))?.match?.status ?? null).toBe('ok');
    await again.waitForTimeout(800);
    await expect(again.locator('[data-anireko-resume-hint]')).toHaveCount(0);
    await again.close();
  } finally {
    await worker.evaluate(async () => { await chrome.storage.local.remove('resume-hint'); });
  }
});

test('popup keeps its own size like a real Chrome popup in every state and screen scale', async ({}, testInfo) => {
  const page = await context.newPage();
  await page.goto(`${siteBase}/anime.html`);
  const tabId = await extensionTabId(`${siteBase}/*`);
  await expect.poll(async () => (await storedTabState(tabId))?.match?.status ?? null).toBe('ok');
  const blank = await context.newPage();
  await blank.goto('about:blank');
  const blankTabId = await worker.evaluate(async () => (await chrome.tabs.query({ url: 'about:blank' }))[0]?.id ?? 0);
  const savedConsent = await worker.evaluate(async () => (await chrome.storage.local.get('privacy-consent'))['privacy-consent']);
  const check = async (name: string, popup: Page) => {
    const width = await fitPopup(popup, 25);
    // Chrome caps the popup at 600px tall and scrolls the rest.
    const height = Math.min(600, await popup.evaluate(() => Math.ceil(document.documentElement.scrollHeight)));
    await popup.setViewportSize({ width, height });
    const layout = await popup.evaluate(() => {
      const root = document.documentElement;
      const spill = [...document.querySelectorAll('body *')].filter(element => {
        const rect = element.getBoundingClientRect();
        return rect.width > 0 && (rect.left < -0.5 || rect.right > root.clientWidth + 0.5);
      }).map(element => element.id || element.className || element.tagName).slice(0, 5);
      return { overflow: root.scrollWidth - root.clientWidth, spill };
    });
    expect(width, `${name}: preferred width`).toBe(POPUP_WIDTH);
    expect(layout, `${name}: nothing spills sideways`).toEqual({ overflow: 0, spill: [] });
    // Windows display scaling: same CSS layout, sharper pixels. Kept for review.
    const cdp = await popup.context().newCDPSession(popup);
    for (const scale of [1, 1.25, 1.5, 2]) {
      await cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: scale, mobile: false });
      expect(await popup.evaluate(() => document.documentElement.scrollWidth), `${name} @${scale}`).toBe(width);
      const shot = testInfo.outputPath(`popup-size-${name}-${Math.round(scale * 100)}.png`);
      await popup.screenshot({ path: shot });
      await testInfo.attach(`popup-size-${name}-${Math.round(scale * 100)}`, { path: shot, contentType: 'image/png' });
    }
    await cdp.send('Emulation.clearDeviceMetricsOverride');
    await cdp.detach();
  };
  try {
    let popup = await openPopup(tabId);
    await expect(popup.locator('#anime-check')).toHaveClass(/success/);
    await popup.evaluate(key => localStorage.setItem(key, JSON.stringify({ syncPromptAnswered: true })), POPUP_LAYOUT_KEY);
    await popup.reload();
    await expect(popup.locator('#anime-check')).toHaveClass(/success/);
    await check('anime-collapsed', popup);
    await popup.evaluate(key => localStorage.setItem(key, JSON.stringify({ activity: true, settings: true, syncPromptAnswered: true })), POPUP_LAYOUT_KEY);
    await popup.reload();
    await expect(popup.locator('#settings-body')).toBeHidden();
    await openSettings(popup);
    await expect(popup.locator('#settings-body')).toBeVisible();
    await check('anime-panels-open', popup);
    await popup.close();

    popup = await openPopup(blankTabId);
    await expect(popup.locator('#anime-check-title')).not.toHaveText('');
    await check('no-anime-page', popup);
    await popup.close();

    // The first screen of a fresh install: only the consent question.
    await worker.evaluate(async () => { await chrome.storage.local.remove('privacy-consent'); });
    popup = await openPopup(tabId);
    await expect(popup.locator('#privacy-disclosure')).toBeVisible();
    await check('consent', popup);
    await popup.close();

    // Someone who turned AniReko on earlier sees it once; closing it changes nothing.
    await worker.evaluate(async (value) => {
      await chrome.storage.local.set({ 'privacy-consent': value });
      await chrome.storage.local.remove('start-screen');
    }, savedConsent);
    popup = await openPopup(tabId);
    await expect(popup.locator('#privacy-disclosure')).toBeVisible();
    await expect(popup.locator('#anime-check')).toBeHidden();
    await expect.poll(() => worker.evaluate(async () =>
      (await chrome.storage.local.get('start-screen'))['start-screen'])).toEqual({ version: 1 });
    await popup.close();
    popup = await openPopup(tabId);
    await expect(popup.locator('#anime-check')).toBeVisible();
    await expect(popup.locator('#privacy-disclosure')).toBeHidden();
    expect(await worker.evaluate(async () =>
      (await chrome.storage.local.get('privacy-consent'))['privacy-consent'])).toEqual(savedConsent);
    await popup.close();
  } finally {
    await worker.evaluate(async (value) => { await chrome.storage.local.set({ 'privacy-consent': value }); }, savedConsent);
    await popup_layout_restore();
    await blank.close();
    await page.close();
  }
  async function popup_layout_restore() {
    const restore = await openPopup(tabId);
    await restore.evaluate(key => localStorage.setItem(key, JSON.stringify({ activity: true, settings: true, syncPromptAnswered: true })), POPUP_LAYOUT_KEY);
    await restore.close();
  }
});

test('refusing on the new first screen stops AniReko on an open page at once', async () => {
  const consent = await worker.evaluate(async () => (await chrome.storage.local.get('privacy-consent'))['privacy-consent']);
  const page = await context.newPage();
  await page.goto(`${siteBase}/anime.html`);
  const tabId = await extensionTabId(`${siteBase}/anime.html`);
  await expect.poll(async () => (await storedTabState(tabId))?.match?.status ?? null).toBe('ok');
  try {
    await worker.evaluate(async () => { await chrome.storage.local.remove('start-screen'); });
    const popup = await openPopup(tabId);
    await expect(popup.locator('#privacy-decline')).toBeVisible();
    await Promise.all([popup.waitForEvent('close'), popup.locator('#privacy-decline').click()]);
    expect(await worker.evaluate(async () =>
      Number((await chrome.storage.local.get('privacy-consent'))['privacy-consent'].declinedAt) > 0)).toBe(true);
    expect(await storedTabState(tabId)).toBeFalsy();
    expect(await worker.evaluate(async id => (await chrome.tabs.sendMessage(id,
      { type: 'anireko-detector-status' }, { frameId: 0 }).catch(() => null))?.ok ?? false, tabId)).toBe(false);
  } finally {
    await worker.evaluate(async (value) => {
      await chrome.storage.local.set({ 'privacy-consent': value, 'start-screen': { version: 1 } });
    }, consent);
    await page.close();
  }
});

test('does not duplicate Chrome site-access controls in the popup', async () => {
  const page = await context.newPage();
  await page.goto(`${siteBase}/anime.html`);
  const tabId = await extensionTabId(`${siteBase}/*`);
  await expect.poll(async () => (await storedTabState(tabId))?.match?.status ?? null).toBe('ok');
  const popup = await openPopup(tabId);
  await expect(popup.locator('#site-access')).toHaveCount(0);
  await expect(popup.getByText('Доступом к сайтам управляет Chrome')).toHaveCount(0);
  await popup.close();
  await page.close();
});

test('deletes local history, caches, account binding, settings and tab state', async () => {
  await worker.evaluate(() => chrome.storage.local.set({
    'watch-history': { records: { sample: { title: 'Secret title' } }, days: {} },
    'resume-bulk': { userId: 18, byAnime: { 1: {} } },
    'auto-mark': true,
    'sync-account': { id: 18, name: 'TestUser' },
  }));
  const page = await context.newPage();
  await page.goto(`${siteBase}/anime.html`);
  const tabId = await extensionTabId(`${siteBase}/*`);
  await expect.poll(async () => (await storedTabState(tabId))?.match?.status ?? null).toBe('ok');
  const popup = await openPopup(tabId);
  popup.once('dialog', (dialog) => void dialog.accept());
  await expect(popup.locator('#delete-local-data')).toHaveAttribute('data-ready', 'true');
  await openSettings(popup);
  await popup.locator('#delete-local-data').click();
  await expect.poll(() => worker.evaluate(async () =>
    (await chrome.storage.local.get('privacy-consent'))['privacy-consent'])).toBeUndefined();
  await expect(popup.locator('#privacy-disclosure')).toBeVisible();
  const cleanup = await worker.evaluate(async () => {
    const local = await chrome.storage.local.get(null);
    const session = await chrome.storage.session.get(null);
    return {
      local,
      sessionKeys: Object.keys(session),
    };
  });
  for (const key of ['watch-history', 'resume-bulk', 'auto-mark', 'sync-account', 'privacy-consent']) {
    expect(cleanup.local[key]).toBeUndefined();
  }
  expect(cleanup.sessionKeys.filter((key) => key.startsWith('tab:'))).toHaveLength(0);
  await popup.close();
  await page.close();
});

test('manual sync imports old positions without a separate popup panel', async () => {
  await worker.evaluate(async () => {
    await chrome.storage.local.set({
      'privacy-consent': { version: 1, acceptedAt: Date.now() }, 'start-screen': { version: 1 },
      'auto-mark': true, 'sync-account': { id: 18, name: 'TestUser' },
      'watch-history': { days: {}, records: {
        saved: { animeId: 4242, title: 'Local episode', episode: 2, position: 180,
          duration: 310, lastWatchedAt: Date.now() - 60000, watchedSeconds: 100 },
        other: { animeId: 4343, title: 'Local movie', episode: null, position: 125,
          duration: 820, lastWatchedAt: Date.now() - 120000, watchedSeconds: 100 },
      } },
    });
    await fetch((globalThis as any).AniRekoRuntimeConfig.apiBase + '/__test/session?on=1&user=18');
  });
  const page = await context.newPage();
  await page.goto(`${siteBase}/anime.html`);
  const tabId = await extensionTabId(`${siteBase}/anime.html`);
  const popup = await openPopup(tabId);
  await worker.evaluate(async () => {
    const response = await fetch((globalThis as any).AniRekoRuntimeConfig.apiBase + '/api/extension/progress.php', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ anime_id: 4242, episode: 3, position_sec: 200,
        duration_sec: 310, expected_user_id: 18 }),
    });
    if (!response.ok) throw Error('Unable to create newer progress');
  });
  await expect(popup.locator('#progress-import')).toHaveCount(0);
  await openSettings(popup);
  await popup.locator('#resume-sync').click();
  await expect(popup.locator('#resume-sync')).toHaveText('✓ обновлено');
  const progress = await worker.evaluate(async () => {
    const response = await fetch((globalThis as any).AniRekoRuntimeConfig.apiBase
      + '/api/extension/progress.php?all=1&expected_user_id=18');
    return (await response.json()).progress_all;
  });
  expect(progress[4242]).toMatchObject({ episode: 3, position_sec: 200 });
  expect(progress[4343]).toMatchObject({ episode: null, position_sec: 125 });
  await popup.close();
  await page.close();
});
test('disabling account sync keeps anime and live progress visible on a new page', async () => {
  await worker.evaluate(async () => {
    await chrome.storage.local.set({
      'auto-mark': true, 'sync-account': { id: 18, name: 'TestUser' },
    });
    await fetch((globalThis as any).AniRekoRuntimeConfig.apiBase + '/__test/session?on=1&user=18');
  });
  const page = await context.newPage();
  await page.goto(`${siteBase}/anime.html`);
  const tabId = await extensionTabId(`${siteBase}/anime.html`);
  await waitForDetectorReady(tabId);
  await setSyntheticPlayback(page.frameLocator('#main-player'), '#main-video', { currentTime: 80, paused: false });
  await waitForPlayerProgress(tabId, 80 / 310, { playing: true });
  const popup = await openPopup(tabId);
  await expect(popup.locator('#sync-status')).toContainText('включена');
  await openSettings(popup);
  await popup.locator('#auto-mark').uncheck();
  await expect(popup.locator('#sync-status')).toContainText('выключена');
  await popup.close();
  await page.close();

  const next = await context.newPage();
  await next.goto(`${siteBase}/anime.html`);
  const nextId = await extensionTabId(`${siteBase}/anime.html`);
  await waitForDetectorReady(nextId);
  const nextPlayer = next.frameLocator('#main-player');
  // Keep the video playing while the popup opens without advancing fixture time.
  await nextPlayer.locator('#main-video').evaluate(video => { (video as HTMLVideoElement).playbackRate = 0; });
  await setSyntheticPlayback(nextPlayer, '#main-video', { currentTime: 160, paused: false });
  await waitForPlayerProgress(nextId, 160 / 310);
  const localPopup = await openPopup(nextId);
  await expect(localPopup.locator('#sync-status')).toContainText('выключена');
  await expect(localPopup.locator('#title')).toBeVisible();
  await expect(localPopup.locator('#title')).toHaveText('Расхититель гробниц');
  await expect(localPopup.locator('#episode')).toHaveText('Серия 2');
  await expect(localPopup.locator('#playback-row')).toBeVisible();
  await expect(localPopup.locator('#progress-time')).toHaveText('2:40 / 5:10');
  await localPopup.close();
  await next.close();
});

test('clean extension storage tracks locally after privacy consent without an account', async () => {
  const consent = await worker.evaluate(async () => {
    const stored = await chrome.storage.local.get('privacy-consent');
    await chrome.storage.local.clear();
    await chrome.storage.session.clear();
    (globalThis as any).AniRekoTestHooks.resetVolatileCaches();
    await fetch((globalThis as any).AniRekoRuntimeConfig.apiBase + '/__test/session?on=0');
    return stored['privacy-consent'];
  });
  const page = await context.newPage();
  let popup: Page | undefined;
  try {
    await page.goto(`${siteBase}/anime.html`);
    const tabId = await extensionTabId(`${siteBase}/anime.html`);
    popup = await openPopup(tabId);
    await expect(popup.locator('#privacy-disclosure')).toBeVisible();
    await expect(popup.locator('#anime-check')).toBeHidden();
    await Promise.all([popup.waitForEvent('close'), popup.locator('#privacy-accept').click()]);
    await waitForDetectorReady(tabId);
    await setSyntheticPlayback(page.frameLocator('#main-player'), '#main-video', { currentTime: 160, paused: false });
    await waitForPlayerProgress(tabId, 160 / 310, { playing: true });
    popup = await openPopup(tabId);
    await expect(popup.locator('#title')).toBeVisible();
    await expect(popup.locator('#title')).toHaveText('Расхититель гробниц');
    await expect(popup.locator('#episode')).toHaveText('Серия 2');
    await expect(popup.locator('#playback-row')).toBeVisible();
    await expect(popup.locator('#progress-time')).toHaveText('2:40 / 5:10');
  } finally {
    await popup?.close();
    await page.close();
    await worker.evaluate(value => chrome.storage.local.set({ 'privacy-consent': value }), consent);
  }
});

test('the voice survives hidden translation controls and clears when they are removed', async () => {
  const page = await context.newPage();
  try {
    await page.goto(`${siteBase}/anime.html`);
    const tabId = await extensionTabId(`${siteBase}/anime.html`);
    await waitForDetectorReady(tabId);
    const savedVoice = async () => (await storedTabState(tabId))?.voice;
    await expect.poll(savedVoice).toBe('AniTime Voice');
    const list = page.locator('.b-translators__list');
    const setStyle = (target: typeof list, name: string, value: string) => target.evaluate(
      (node, [key, next]) => (node as HTMLElement).style.setProperty(key, next), [name, value] as const);
    // Another faded panel and an unrelated search box say nothing about the audio.
    await list.evaluate(node => {
      const other = document.createElement('div');
      other.className = 'translation';
      other.style.opacity = '0';
      other.innerHTML = '<span class="selected">Dream Cast</span>';
      node.before(other);
      node.insertAdjacentHTML('beforebegin', '<div><input role="combobox" aria-label="Поиск"></div>');
    });
    await setStyle(list, 'opacity', '0');
    await page.waitForTimeout(500);
    expect(await savedVoice()).toBe('AniTime Voice');
    await setStyle(list, 'opacity', '1');
    // The shown choice wins over an inactive provider in the same block.
    await list.evaluate(node => node.insertAdjacentHTML('afterbegin',
      '<div id="inactive-provider" style="display:none"><span class="active">Dream Cast</span></div>'));
    await page.waitForTimeout(500);
    expect(await savedVoice()).toBe('AniTime Voice');
    // The same holds when the shown choice is a labeled React Select value.
    await setStyle(list.locator('.b-translator__item'), 'display', 'none');
    await list.evaluate(node => node.insertAdjacentHTML('beforeend',
      '<div id="labeled-voice" class="css-singleValue">Озвучка AniLibria</div>'));
    await expect.poll(savedVoice).toBe('AniLibria');
    await page.locator('#labeled-voice').evaluate(node => node.remove());
    await page.locator('#inactive-provider').evaluate(node => node.remove());
    await setStyle(list.locator('.b-translator__item'), 'display', 'block');
    await expect.poll(savedVoice).toBe('AniTime Voice');
    // A collapsed list hides the selected item, not the choice.
    await setStyle(list.locator('.active'), 'display', 'none');
    await page.waitForTimeout(500);
    expect(await savedVoice()).toBe('AniTime Voice');
    // The old provider panel left the layout and nothing replaced it.
    await setStyle(list, 'display', 'none');
    await expect.poll(savedVoice).toBeNull();
    await setStyle(list, 'display', 'block');
    await expect.poll(savedVoice).toBe('AniTime Voice');
    await list.evaluate(node => node.remove());
    await expect.poll(savedVoice).toBeNull();
  } finally {
    await page.close();
  }
});

for (const control of ['click', 'select', 'reload', 'provider'] as const) test('returning to the original voice via ' + control + ' updates where playback stopped', async () => {
  await worker.evaluate(async () => {
    await chrome.storage.local.set({
      'privacy-consent': { version: 1, acceptedAt: Date.now() }, 'start-screen': { version: 1 },
      'auto-mark': true, 'sync-account': { id: 18, name: 'TestUser' },
    });
    const base = (globalThis as any).AniRekoRuntimeConfig.apiBase;
    await fetch(base + '/__test/session?on=1&user=18');
    await fetch(base + '/__test/cycle-history?resume=active&firstWatch=1');
  });
  const page = await context.newPage();
  await page.goto(`${siteBase}/anime.html`);
  const tabId = await extensionTabId(`${siteBase}/anime.html`);
  await waitForDetectorReady(tabId);
  const player = page.frameLocator('#main-player');
  const voice = page.locator('.b-translator__item');
  if (control === 'select') await voice.evaluate(element => {
    const select = document.createElement('select');
    select.name = 'translation';
    select.append(new Option('AniTime Voice'), new Option('Alternate Voice'));
    element.replaceChildren(select);
    element.classList.remove('active');
  });
  if (control === 'provider') await voice.evaluate(element => {
    // Both providers keep an active translation, even when their panel is hidden.
    const list = element.parentElement!;
    const panel = document.createElement('div');
    list.before(panel);
    panel.append(list);
    element.textContent = 'Dream Cast';
    const other = panel.cloneNode(true) as HTMLElement;
    other.querySelector('li')!.textContent = 'FumoDub';
    panel.dataset.provider = 'videohub';
    other.dataset.provider = 'kodik';
    panel.after(other);
  });
  const translations = voice.locator('select');
  const latestSave = async () => {
    const fixture = await (await fetch(apiBase + '/__test/cycle-history')).json();
    return fixture.posts.filter((row: any) => row.command === 'progress').at(-1);
  };
  const original = control === 'provider' ? 'FumoDub' : 'AniTime Voice';
  const savedVoices = () => worker.evaluate(async () => {
    const history = (await chrome.storage.local.get('watch-history'))['watch-history'];
    return Object.values(history?.records ?? {}).filter((row: any) => row.episode === 2)
      .map((row: any) => [row.voice, row.lastLaunch?.voice, Math.round(row.position)]);
  });
  const alternate = control === 'provider' ? 'Dream Cast' : 'Alternate Voice';
  for (const [name, position] of [[original, 80], [alternate, 80], [original, 160]] as const) {
    if (control === 'reload' && name === 'Alternate Voice') {
      await page.reload();
      await waitForDetectorReady(tabId);
    }
    if (control === 'provider') {
      if (position === 160) {
        // The new provider is visible but has not selected a translation yet.
        await page.evaluate(() => {
          document.querySelector<HTMLElement>('[data-provider="videohub"]')!.hidden = true;
          const next = document.querySelector<HTMLElement>('[data-provider="kodik"]')!;
          next.hidden = false;
          next.innerHTML = '<div class="translation"><span>FumoDub</span></div>';
        });
        await expect.poll(async () => (await storedTabState(tabId))?.voice).toBeNull();
        await setSyntheticPlayback(player, '#main-video', { currentTime: 120, paused: false });
        await player.locator('#main-video').evaluate(video => (video as HTMLVideoElement).pause());
        await expect.poll(latestSave).toMatchObject({ episode: 2, position_sec: 120 });
        expect((await latestSave()).voice || null).toBeNull();
        await expect.poll(savedVoices).toEqual([[null, null, 120]]);
        const label = page.locator('[data-provider="kodik"] span');
        await label.evaluate(node => {
          node.parentElement!.removeAttribute('class');
          node.textContent = 'Озвучка: FumoDub';
          node.className = 'singleValue';
        });
        await expect.poll(async () => (await storedTabState(tabId))?.voice).toBe('FumoDub');
        await label.evaluate(node => node.removeAttribute('class'));
        await expect.poll(async () => (await storedTabState(tabId))?.voice).toBeNull();
        await label.evaluate(node => {
          node.parentElement!.className = 'translation';
          node.className = 'selected';
        });
      } else {
        await page.evaluate(label => {
          for (const panel of document.querySelectorAll<HTMLElement>('div[data-provider]')) {
            panel.hidden = panel.querySelector('li')!.textContent !== label;
          }
        }, name);
      }
      await expect.poll(async () => (await storedTabState(tabId))?.voice).toBe(name);
    } else if (control === 'select') {
      await translations.selectOption({ label: name });
    } else {
      await voice.evaluate((element, label) => { element.textContent = label; }, name);
      await voice.click();
    }
    // Keep real play/pause events and a stable media time while checking
    // that returning to a voice saves the exact fixture position.
    await player.locator('#main-video').evaluate(video => { (video as HTMLVideoElement).playbackRate = 0; });
    await setSyntheticPlayback(player, '#main-video', { currentTime: position, paused: false });
    await expect.poll(async () => {
      const current = await storedTabState(tabId);
      return { position: Math.round(current?.player?.currentTime), voice: current?.voice };
    }).toEqual({ position, voice: name });
    await player.locator('#main-video').evaluate(video => (video as HTMLVideoElement).pause());
    await expect.poll(latestSave).toMatchObject({ episode: 2, position_sec: position, voice: name });
    if (control === 'provider') {
      await expect.poll(savedVoices).toEqual([[name, name, position]]);
    }
  }
  const popup = await openPopup(tabId);
  await expect(popup.locator('#resume')).toContainText('Серия 2 · 2:40');
  await expect(popup.locator('#resume')).toContainText(original);
  await expect(popup.locator('#resume')).not.toContainText(alternate);
  await popup.close();
  if (control === 'click') {
    await page.reload();
    await expect(page.locator('[data-anireko-resume-hint]')).toBeVisible();
    await expect.poll(async () => (await storedTabState(tabId))?.resumeAtOpen)
      .toMatchObject({ episode: 2, position: 160, voice: 'AniTime Voice' });
  }
  await page.close();
  if (control !== 'click') return;

  // Model reinstall by dropping extension storage while retaining the account's
  // server state, then grant consent and rebind through the popup.
  await worker.evaluate(async () => {
    await (globalThis as any).AniRekoTestHooks.resetLocalStorage();
    await chrome.storage.local.remove('privacy-consent');
    await chrome.storage.session.clear();
    (globalThis as any).AniRekoTestHooks.resetVolatileCaches();
  });
  const restoredPage = await context.newPage();
  await restoredPage.goto(`${siteBase}/anime.html`);
  const restoredId = await extensionTabId(`${siteBase}/anime.html`);
  let restoredPopup = await openPopup(restoredId);
  try {
    await expect(restoredPopup.locator('#privacy-disclosure')).toBeVisible();
    await restoredPopup.evaluate(key => localStorage.removeItem(key), POPUP_LAYOUT_KEY);
    await Promise.all([restoredPopup.waitForEvent('close'), restoredPopup.locator('#privacy-accept').click()]);
    await waitForDetectorReady(restoredId);
    restoredPopup = await openPopup(restoredId);
    await restoredPopup.locator('#sync-prompt-enable').click();
    await expect(restoredPopup.locator('#resume')).toContainText('Серия 2 · 2:40');
    await expect(restoredPopup.locator('#resume')).toContainText('AniTime Voice');
  } finally {
    await restoredPopup.close();
    await restoredPage.close();
  }
});

test('iframe route waits for replacement media across back and forward', async ({}, testInfo) => {
  const page = await context.newPage();
  const observations: Record<string, any> = {};
  try {
    const url = siteBase + '/shadow-route-anime.html';
    await page.goto(url);
    const tabId = await extensionTabId(url);
    const frame = page.frameLocator('iframe');
    const video = frame.locator('#shadow-video');
    await video.evaluate(media => {
      media.insertAdjacentHTML('beforebegin',
        '<button class="chip chip--episode" aria-expanded="false">Серия 5</button>');
    });
    await setSyntheticPlayback(frame, '#shadow-video', { currentTime: 280, paused: false });
    await setSyntheticPlayback(frame, '#shadow-video', { currentTime: 280, paused: true });
    const row = () => storedTabState(tabId).then(state => state?.player);
    const historyRows = () => worker.evaluate(async () => {
      const current = (await chrome.storage.local.get('watch-history'))['watch-history'];
      return Object.values(current?.records || {}).map((entry: any) =>
        ({ episode: entry.episode, position: Math.round(entry.position) }));
    });
    await expect.poll(async () => (await row())?.episode).toBe(5);
    await expect.poll(historyRows).toContainEqual({ episode: 5, position: 280 });
    const snapshot = async (label: string, withPopup = false) => {
      const media = await video.evaluate(element => {
        const video = element as HTMLVideoElement;
        return { url: location.href, source: video.currentSrc, time: Math.round(video.currentTime),
          paused: video.paused, label: document.querySelector('.chip--episode')?.textContent };
      });
      const stored = await row();
      const workerState = { route: stored?.frameUrl, episode: stored?.episode,
        time: stored?.currentTime == null ? null : Math.round(stored.currentTime),
        rate: stored?.playbackRate, reason: stored?.reason };
      const entry: any = { media, state: workerState, history: await historyRows() };
      if (withPopup) {
        const popup = await openPopup(tabId);
        try {
          await expect(popup.locator('#title')).toContainText('Расхититель');
          entry.popup = {
            episode: await popup.locator('#episode').textContent(),
            progress: await popup.locator('#progress-time').isVisible()
              ? await popup.locator('#progress-time').textContent() : null,
            resume: await popup.locator('#resume').isVisible()
              ? await popup.locator('#resume').textContent() : null,
          };
        } finally { await popup.close(); }
      }
      observations[label] = entry;
      return entry;
    };
    const rate = async (value: number) => {
      await video.evaluate((element, value) => { (element as HTMLVideoElement).playbackRate = value; }, value);
      await expect.poll(async () => (await row())?.playbackRate).toBe(value);
    };
    const before = await snapshot('before');
    await video.evaluate(() => history.pushState({}, '', '?episode=10'));
    await rate(1.25);
    const forward = await snapshot('forward-old-chip', true);
    expect(forward.state).toMatchObject({ episode: 10, time: null });
    expect(forward.popup).toMatchObject({ episode: 'Серия 10', progress: null });
    await video.evaluate(() => history.back());
    await expect.poll(() => video.evaluate(() => location.search)).toBe('?episode=5');
    await rate(1.5);
    await snapshot('back-original-route');
    await video.evaluate(() => history.forward());
    await expect.poll(() => video.evaluate(() => location.search)).toBe('?episode=10');
    await rate(1.75);
    await snapshot('forward-again-old-chip', true);
    // The route and chip now both say 10, but the original video is still paused at 280.
    await video.evaluate(() => { document.querySelector('.chip--episode')!.textContent = 'Серия 10'; });
    await video.evaluate(element => new Promise<void>(resolve => {
      const media = element as HTMLVideoElement;
      media.addEventListener('ratechange', () => resolve(), { once: true });
      media.playbackRate = 2;
    }));
    await worker.evaluate(id => (globalThis as any).AniRekoTestHooks.waitForTabWork(id), tabId);
    await snapshot('forward-new-chip-same-source', true);
    await video.evaluate(() => {
      window.parent.postMessage({ eventType: 'selectEpisode', data: '5' }, '*');
      document.dispatchEvent(new CustomEvent('episodechange', { detail: { episode: 5 } }));
    });
    await rate(2.25);
    await snapshot('pending-after-stale-signals');
    // Flush page history while the original media is still mounted.
    await video.evaluate(() => window.dispatchEvent(new Event('pagehide')));
    await worker.evaluate(id => (globalThis as any).AniRekoTestHooks.waitForTabWork(id), tabId);
    const old = await snapshot('after-old-media-pagehide');
    expect(old.media.source).toBe(before.media.source);
    expect(old.media.time).toBe(280);

    await video.evaluate(async element => {
      const media = element as HTMLVideoElement;
      const next = new URL(media.currentSrc);
      next.searchParams.set('episode-media', '10');
      const loaded = new Promise<void>(resolve => media.addEventListener('loadedmetadata', () => resolve(), { once: true }));
      media.src = next.href;
      await loaded;
    });
    await setSyntheticPlayback(frame, '#shadow-video', { currentTime: 42, paused: false });
    await setSyntheticPlayback(frame, '#shadow-video', { currentTime: 42, paused: true });
    await expect.poll(historyRows).toContainEqual({ episode: 10, position: 42 });
    await snapshot('replacement-loaded', true);
    await video.evaluate(() => {
      window.parent.postMessage({ eventType: 'selectEpisode', data: '5' }, '*');
      document.dispatchEvent(new CustomEvent('episodechange', { detail: { episode: 5 } }));
    });
    await rate(2.5);
    await snapshot('replacement-after-stale-signals', true);
    expect(observations['back-original-route'].state).toMatchObject({ episode: 5, time: 280 });
    expect.soft(observations['forward-again-old-chip'].state).toMatchObject({ episode: 10, time: null });
    expect(observations['pending-after-stale-signals'].state).toMatchObject({ episode: 10, time: null });
    expect(observations['after-old-media-pagehide'].history.some((record: any) => record.episode === 10)).toBe(false);
    expect(observations['replacement-after-stale-signals'].state).toMatchObject({ episode: 10, time: 42 });
    expect(observations['replacement-after-stale-signals'].history).toContainEqual({ episode: 5, position: 280 });
  } finally {
    await testInfo.attach('route-observations', { body: JSON.stringify(observations, null, 2), contentType: 'application/json' });
    await page.close();
  }
});

async function openFrameRouteFixture(page: Page) {
  const url = siteBase + '/shadow-route-anime.html';
  await page.goto(url);
  const tabId = await extensionTabId(url);
  const frame = page.frameLocator('iframe');
  const video = frame.locator('#shadow-video');
  await video.evaluate(media => {
    media.insertAdjacentHTML('beforebegin',
      '<button class="chip chip--episode" aria-expanded="false">Серия 5</button>');
  });
  const playback = async (position: number) => {
    await setSyntheticPlayback(frame, '#shadow-video', { currentTime: position, paused: false });
    await setSyntheticPlayback(frame, '#shadow-video', { currentTime: position, paused: true });
  };
  const state = () => storedTabState(tabId).then(tab => {
    const player = tab?.player;
    return player && { ...player, currentTime: player.currentTime == null ? null : Math.round(player.currentTime) };
  });
  const history = () => worker.evaluate(async () => {
    const saved = (await chrome.storage.local.get('watch-history'))['watch-history'];
    return Object.values(saved?.records || {}).map((row: any) =>
      ({ episode: row.episode, position: Math.round(row.position) }));
  });
  await playback(80);
  await expect.poll(history).toContainEqual({ episode: 5, position: 80 });
  const publish = async (rate: number) => {
    await video.evaluate((element, value) => { (element as HTMLVideoElement).playbackRate = value; }, rate);
    await expect.poll(async () => (await state())?.playbackRate).toBe(rate);
  };
  return { frame, video, playback, state, history, publish, tabId };
}

test('a late ordinary iframe mount cannot replace the current progress', async () => {
  const page = await context.newPage();
  let popup: Page | undefined;
  try {
    const { video, playback, state, history, tabId } = await openFrameRouteFixture(page);
    await playback(27);
    await expect.poll(state).toMatchObject({ episode: 5, currentTime: 27 });
    const old = await state();

    await worker.evaluate(() => {
      const runtime = globalThis as any;
      const local = chrome.storage.local;
      const originalGet = local.get;
      const originalQueue = runtime.queueSensorMessage;
      const hold: any = { armed: true, entered: false };
      const gate = new Promise<void>(resolve => { hold.release = resolve; });
      hold.arrived = new Promise<void>(resolve => { hold.markArrival = resolve; });
      runtime.iframeConsentHold = hold;
      local.get = (async (key: string) => {
        if (key === 'privacy-consent' && hold.armed) {
          hold.entered = true;
          await gate;
        }
        return originalGet.call(local, key);
      }) as typeof local.get;
      runtime.queueSensorMessage = (message: any, ...args: any[]) => {
        const queued = originalQueue(message, ...args);
        if (message.reason === 'pause' && Math.round(message.currentTime) === 27) hold.markArrival();
        return queued;
      };
      hold.restore = () => {
        hold.release();
        local.get = originalGet;
        runtime.queueSensorMessage = originalQueue;
        delete runtime.iframeConsentHold;
      };
    });
    await video.evaluate(element => element.dispatchEvent(new Event('pause')));
    await expect.poll(() => worker.evaluate(() => (globalThis as any).iframeConsentHold.entered)).toBe(true);
    await worker.evaluate(() => { (globalThis as any).iframeConsentHold.armed = false; });
    await video.evaluate(async element => {
      const replacement = element.cloneNode() as HTMLVideoElement;
      replacement.src = '/episode.mp4?asset=late-iframe-mount';
      const loaded = new Promise<void>(resolve => replacement.addEventListener('loadedmetadata', () => resolve(), { once: true }));
      element.replaceWith(replacement);
      await loaded;
    });
    await playback(123);
    await expect.poll(state).toMatchObject({ episode: 5, currentTime: 123 });
    expect((await state())?.playerInstanceId).not.toBe(old.playerInstanceId);

    await worker.evaluate(async id => {
      const runtime = globalThis as any;
      const hold = runtime.iframeConsentHold;
      hold.release();
      await hold.arrived;
      await runtime.AniRekoTestHooks.waitForTabWork(id);
    }, tabId);
    expect(await state()).toMatchObject({ episode: 5, currentTime: 123 });
    expect(await history()).toEqual([{ episode: 5, position: 123 }]);
    popup = await openPopup(tabId);
    await expect(popup.locator('#episode')).toHaveText('Серия 5');
    await expect(popup.locator('#progress-time')).toContainText('2:03');
  } finally {
    await worker.evaluate(() => (globalThis as any).iframeConsentHold?.restore()).catch(() => {});
    await popup?.close();
    await page.close();
  }
});

test('returning to the previous iframe episode with a new source releases the route selection', async () => {
  const page = await context.newPage();
  try {
    const { video, playback, state, history, publish } = await openFrameRouteFixture(page);
    await video.evaluate(() => history.pushState({}, '', '?episode=10'));
    await publish(1.25);
    await expect.poll(state).toMatchObject({ episode: 10, currentTime: null });

    const loadEpisode = (episode: number, asset: string) => video.evaluate(async (element, input) => {
      const media = element as HTMLVideoElement;
      document.querySelector('.chip--episode')!.textContent = 'Серия ' + input.episode;
      const loaded = new Promise<void>(resolve => media.addEventListener('loadedmetadata', () => resolve(), { once: true }));
      media.src = '/episode.mp4?asset=' + input.asset;
      await loaded;
    }, { episode, asset });

    await loadEpisode(10, 'route10');
    await playback(42);
    await expect.poll(history).toContainEqual({ episode: 10, position: 42 });
    await loadEpisode(5, 'fresh-return-to-5');
    await playback(140);
    expect(await video.evaluate(() => location.search)).toBe('?episode=10');
    await expect.poll(state).toMatchObject({ episode: 5, currentTime: 140 });
    await expect.poll(history).toContainEqual({ episode: 5, position: 140 });
    expect(await history()).toContainEqual({ episode: 10, position: 42 });
  } finally { await page.close(); }
});

for (const latePrevious of [false, true]) {
  test(`iframe route source provenance ${latePrevious ? 'rejects a late previous route load' : 'admits a new source assigned with the new route'}`, async () => {
    const page = await context.newPage();
    let release!: () => void;
    let requested!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const started = new Promise<void>(resolve => { requested = resolve; });
    try {
      await page.route('**/episode.mp4?asset=previous-route', async route => {
        requested();
        await held;
        await route.continue().catch(() => {});
      });
      const { video, playback, state, history, publish } = await openFrameRouteFixture(page);
      await video.evaluate(() => history.pushState({}, '', '?episode=10'));
      await publish(1.25);
      await expect.poll(state).toMatchObject({ episode: 10, currentTime: null });
      await video.evaluate(element => { (element as HTMLVideoElement).src = '/episode.mp4?asset=previous-route'; });
      await started;
      await publish(1.5);
      if (latePrevious) {
        await video.evaluate(() => history.pushState({}, '', '?episode=11'));
        await publish(1.75);
        release();
        await expect.poll(() => video.evaluate(element => (element as HTMLVideoElement).readyState)).toBeGreaterThan(0);
        await playback(170);
        await publish(2);
        expect(await state()).toMatchObject({ episode: 11, currentTime: null });
        expect((await history()).some(row => row.episode === 11)).toBe(false);
      }
      await video.evaluate(async (element, navigate) => {
        if (navigate) history.pushState({}, '', '?episode=11');
        const media = element as HTMLVideoElement;
        const loaded = new Promise<void>(resolve => media.addEventListener('loadedmetadata', () => resolve(), { once: true }));
        media.src = '/episode.mp4?asset=current-route';
        await loaded;
      }, !latePrevious);
      await playback(66);
      await expect.poll(state).toMatchObject({ episode: 11, currentTime: 66 });
      await expect.poll(history).toContainEqual({ episode: 11, position: 66 });
      expect((await history()).some(row => row.episode === 10)).toBe(false);
    } finally { release(); await page.close(); }
  });
}

test('iframe route changes update registered shadow video without a playback event', async () => {
  const page = await context.newPage();
  try {
    const { video, playback, state } = await openFrameRouteFixture(page);
    await video.evaluate(media => {
      const host = document.createElement('div');
      media.before(host);
      host.attachShadow({ mode: 'open' }).append(media);
    });
    await playback(80);
    await expect.poll(state).toMatchObject({ episode: 5, currentTime: 80 });
    await video.evaluate(() => {
      history.pushState({}, '', '?episode=10');
      document.body.classList.add('route-observed');
    });
    await expect.poll(state).toMatchObject({ episode: 10, currentTime: null });
    await video.evaluate(() => {
      document.dispatchEvent(new CustomEvent('episodechange', { detail: { episode: 5 } }));
    });
    await expect.poll(state).toMatchObject({ episode: 10, currentTime: null });
  } finally { await page.close(); }
});

async function loadRouteFixtureSource(video: ReturnType<Page['locator']>, asset: string, episode?: number, sourceEpisode?: number) {
  await video.evaluate(async (element, input) => {
    const media = element as HTMLVideoElement;
    if (input.episode != null) document.querySelector('.chip--episode')!.textContent = 'Серия ' + input.episode;
    const metadata = new Promise<void>(resolve => media.addEventListener('loadedmetadata', () => resolve(), { once: true }));
    const query = new URLSearchParams({ asset: input.asset });
    if (input.sourceEpisode != null) query.set('episode', String(input.sourceEpisode));
    media.src = '/episode.mp4?' + query;
    await metadata;
  }, { asset, episode, sourceEpisode });
}

test('a generic episode relay from an unrelated hidden child leaves iframe playback intact', async () => {
  const page = await context.newPage();
  let popup: Page | undefined;
  try {
    const { frame, video, playback, state, history, tabId } = await openFrameRouteFixture(page);
    await video.evaluate(media => {
      const unrelated = document.createElement('iframe');
      unrelated.id = 'unrelated-player-frame';
      unrelated.hidden = true;
      unrelated.src = '/earlier-episode.html';
      media.before(unrelated);
    });
    const child = frame.frameLocator('#unrelated-player-frame');
    await child.locator('body').evaluate(() => {
      parent.postMessage({ eventType: 'episodeChange', data: '8' }, location.origin);
    });
    await video.evaluate(media => new Promise<void>(resolve => {
      (media as HTMLVideoElement).addEventListener('ratechange', () => resolve(), { once: true });
      (media as HTMLVideoElement).playbackRate = 1.25;
    }));
    await expect.poll(async () => (await state())?.playbackRate).toBe(1.25);
    await playback(67);
    await expect.poll(state).toMatchObject({ episode: 5, currentTime: 67 });
    expect(await history()).toEqual([{ episode: 5, position: 67 }]);
    popup = await openPopup(tabId);
    await expect(popup.locator('#episode')).toHaveText('Серия 5');
    await expect(popup.locator('#progress-time')).toContainText('1:07');
  } finally { await popup?.close(); await page.close(); }
});

test('same-episode iframe source replacement resumes at the new playback time', async () => {
  const page = await context.newPage();
  let popup: Page | undefined;
  try {
    const { video, playback, state, history, publish, tabId } = await openFrameRouteFixture(page);
    await video.evaluate(() => history.pushState({}, '', '?episode=10'));
    await publish(1.25);
    await loadRouteFixtureSource(video, 'original-quality', 10);
    await playback(42);
    await expect.poll(history).toContainEqual({ episode: 10, position: 42 });
    await loadRouteFixtureSource(video, 'other-quality');
    await expect.poll(state).toMatchObject({ episode: 10, currentTime: null });
    await playback(173);
    await worker.evaluate(id => (globalThis as any).AniRekoTestHooks.waitForTabWork(id), tabId);
    expect(await state()).toMatchObject({ episode: 10, currentTime: null });
    expect(await history()).toContainEqual({ episode: 10, position: 42 });
    await video.evaluate(() => {
      document.querySelector('.chip--episode')!.textContent = 'Серия 10';
    });
    await playback(173);
    await worker.evaluate(id => (globalThis as any).AniRekoTestHooks.waitForTabWork(id), tabId);
    expect(await history()).toContainEqual({ episode: 10, position: 42 });
    await loadRouteFixtureSource(video, 'qualified-quality', undefined, 10);
    await playback(173);
    await expect.poll(state).toMatchObject({ episode: 10, currentTime: 173 });
    const saved = await history();
    expect(saved).toHaveLength(2);
    expect(saved).toEqual(expect.arrayContaining([{ episode: 10, position: 173 }, { episode: 5, position: 80 }]));
    popup = await openPopup(tabId);
    await expect(popup.locator('#episode')).toHaveText('Серия 10');
    await expect(popup.locator('#progress-time')).toContainText('2:53');
  } finally { await popup?.close(); await page.close(); }
});

for (const chip of ['missing', 'hidden', 'unchanged'] as const) {
  test(`an explicit media episode survives a quality swap ${chip === 'unchanged' ? 'without a chip mutation' : 'with a ' + chip + ' chip'}`, async () => {
    const page = await context.newPage();
    let popup: Page | undefined;
    try {
      const { video, playback, state, history, publish, tabId } = await openFrameRouteFixture(page);
      await video.evaluate(() => history.pushState({}, '', '?episode=10'));
      await publish(1.25);
      await loadRouteFixtureSource(video, 'quality-source-original', 10, 10);
      await playback(42);
      await expect.poll(history).toContainEqual({ episode: 10, position: 42 });
      if (chip !== 'unchanged') {
        await video.evaluate((mode) => {
          const label = document.querySelector<HTMLElement>('.chip--episode')!;
          if (mode === 'missing') label.remove();
          else label.hidden = true;
        }, chip);
      }
      await loadRouteFixtureSource(video, 'quality-source-replacement', undefined, 10);
      await playback(173);
      await expect.poll(state).toMatchObject({ episode: 10, currentTime: 173 });
      const saved = await history();
      expect(saved).toHaveLength(2);
      expect(saved).toEqual(expect.arrayContaining([{ episode: 10, position: 173 }, { episode: 5, position: 80 }]));
      popup = await openPopup(tabId);
      await expect(popup.locator('#episode')).toHaveText('Серия 10');
      await expect(popup.locator('#progress-time')).toContainText('2:53');
    } finally { await popup?.close(); await page.close(); }
  });
}

test('a delayed episode chip confirms replacement media after its first positive pause', async () => {
  const page = await context.newPage();
  let popup: Page | undefined;
  try {
    const { video, playback, state, history, publish, tabId } = await openFrameRouteFixture(page);
    await video.evaluate(() => history.pushState({}, '', '?episode=10'));
    await publish(1.25);
    await loadRouteFixtureSource(video, 'late-chip-original', 10);
    await playback(42);
    await expect.poll(history).toContainEqual({ episode: 10, position: 42 });
    await loadRouteFixtureSource(video, 'late-chip-next-episode');
    await video.evaluate(() => {
      document.querySelector('.chip--episode')!.textContent = 'Серия 10';
    });
    await playback(25);
    await worker.evaluate(id => (globalThis as any).AniRekoTestHooks.waitForTabWork(id), tabId);
    expect(await history()).toContainEqual({ episode: 10, position: 42 });
    await playback(153);
    await worker.evaluate(id => (globalThis as any).AniRekoTestHooks.waitForTabWork(id), tabId);
    expect(await state()).toMatchObject({ episode: 10, currentTime: null });
    expect(await history()).toContainEqual({ episode: 10, position: 42 });
    popup = await openPopup(tabId);
    await expect(popup.locator('#playback-row')).toBeHidden();
    await popup.close();
    popup = undefined;
    await video.evaluate(() => {
      document.querySelector('.chip--episode')!.textContent = 'Серия 5';
    });
    await expect.poll(state).toMatchObject({ episode: 5, currentTime: 153 });
    const saved = await history();
    expect(saved).toHaveLength(2);
    expect(saved).toEqual(expect.arrayContaining([{ episode: 5, position: 153 }, { episode: 10, position: 42 }]));
    popup = await openPopup(tabId);
    await expect(popup.locator('#episode')).toHaveText('Серия 5');
    await expect(popup.locator('#progress-time')).toContainText('2:33');
  } finally { await popup?.close(); await page.close(); }
});

for (const order of ['metadata before chip', 'chip before metadata', 'attribute unhide']) {
  test(`a previous episode chip confirms replacement media with ${order} evidence`, async () => {
    const page = await context.newPage();
    let popup: Page | undefined;
    try {
      const { video, playback, state, history, publish, tabId } = await openFrameRouteFixture(page);
      await video.evaluate(() => history.pushState({}, '', '?episode=10'));
      await publish(1.25);
      await loadRouteFixtureSource(video, 'metadata-first-route10', 10);
      await playback(42);
      await expect.poll(history).toContainEqual({ episode: 10, position: 42 });
      const showEpisode = () => video.evaluate(() => {
        const chip = document.querySelector<HTMLElement>('.chip--episode')!;
        chip.textContent = 'Серия 5';
        chip.hidden = false;
      });
      if (order === 'chip before metadata') await showEpisode();
      if (order === 'attribute unhide') {
        await video.evaluate(() => {
          const chip = document.querySelector<HTMLElement>('.chip--episode')!;
          chip.hidden = true;
          chip.textContent = 'Серия 5';
        });
      }
      await loadRouteFixtureSource(video, 'metadata-first-return');
      await publish(1.5);
      if (order === 'attribute unhide') {
        await playback(140);
        await worker.evaluate(id => (globalThis as any).AniRekoTestHooks.waitForTabWork(id), tabId);
        expect(await history()).toEqual(expect.arrayContaining([{ episode: 5, position: 80 }, { episode: 10, position: 42 }]));
        await video.evaluate(() => { document.querySelector<HTMLElement>('.chip--episode')!.hidden = false; });
      } else if (order === 'metadata before chip') await showEpisode();
      await playback(140);
      await expect.poll(state).toMatchObject({ episode: 5, currentTime: 140 });
      await expect.poll(history).toContainEqual({ episode: 5, position: 140 });
      const saved = await history();
      expect(saved).toHaveLength(2);
      expect(saved).toEqual(expect.arrayContaining([{ episode: 5, position: 140 }, { episode: 10, position: 42 }]));
      popup = await openPopup(tabId);
      await expect(popup.locator('#episode')).toHaveText('Серия 5');
      await expect(popup.locator('#progress-time')).toContainText('2:20');
    } finally { await popup?.close(); await page.close(); }
  });
}

test('returning to a pending iframe route admits its own request after an intervening route', async () => {
  const page = await context.newPage();
  let release!: () => void;
  let observed!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const requested = new Promise<void>(resolve => { observed = resolve; });
  try {
    await page.route('**/episode.mp4?asset=returning-owner', async route => {
      observed();
      await held;
      await route.continue().catch(() => {});
    });
    const { video, playback, state, history, publish } = await openFrameRouteFixture(page);
    await video.evaluate(() => history.pushState({}, '', '?episode=10'));
    await publish(1.25);
    await video.evaluate(element => { (element as HTMLVideoElement).src = '/episode.mp4?asset=returning-owner'; });
    await requested;
    await publish(1.5);
    await video.evaluate(() => history.pushState({}, '', '?episode=11'));
    await publish(1.75);
    await expect.poll(state).toMatchObject({ episode: 11, currentTime: null });
    await video.evaluate(() => history.back());
    await expect.poll(() => video.evaluate(() => location.search)).toBe('?episode=10');
    await publish(2);
    await expect.poll(state).toMatchObject({ episode: 10, currentTime: null });
    release();
    await expect.poll(() => video.evaluate(element => (element as HTMLVideoElement).readyState)).toBeGreaterThan(0);
    await playback(66);
    await expect.poll(state).toMatchObject({ episode: 10, currentTime: 66 });
    await expect.poll(history).toContainEqual({ episode: 10, position: 66 });
    expect((await history()).some(row => row.episode === 11)).toBe(false);
  } finally { release(); await page.close(); }
});

test('remounting the same iframe player keeps route ownership despite its stale chip', async () => {
  const page = await context.newPage();
  try {
    const { video, playback, state, history, publish } = await openFrameRouteFixture(page);
    await video.evaluate(() => history.pushState({}, '', '?episode=10'));
    await publish(1.25);
    await loadRouteFixtureSource(video, 'remounted-route10');
    await playback(42);
    await expect.poll(history).toContainEqual({ episode: 10, position: 42 });
    await video.evaluate(async element => {
      const current = element as HTMLVideoElement;
      const next = document.createElement('video');
      next.id = current.id;
      next.style.cssText = current.style.cssText;
      next.muted = true;
      const metadata = new Promise<void>(resolve => next.addEventListener('loadedmetadata', () => resolve(), { once: true }));
      next.src = current.currentSrc;
      current.replaceWith(next);
      await metadata;
    });
    await video.evaluate(() => {
      parent.postMessage({ eventType: 'selectEpisode', data: '5' }, '*');
      document.dispatchEvent(new CustomEvent('episodechange', { detail: { episode: 5 } }));
    });
    await playback(72);
    await expect.poll(state).toMatchObject({ episode: 10, currentTime: 72 });
    await expect.poll(history).toContainEqual({ episode: 10, position: 72 });
    expect(await history()).toContainEqual({ episode: 5, position: 80 });

    // A different video slot must still use its own selection on this route.
    await video.evaluate(element => {
      const current = element as HTMLVideoElement;
      const next = document.createElement('video');
      next.id = 'other-video';
      next.style.cssText = current.style.cssText;
      next.muted = true;
      next.src = '/episode.mp4?asset=different-player';
      document.querySelector('.chip--episode')!.textContent = 'Серия 7';
      current.replaceWith(next);
    });
    const frame = page.frameLocator('iframe');
    await setSyntheticPlayback(frame, '#other-video', { currentTime: 92, paused: false });
    await setSyntheticPlayback(frame, '#other-video', { currentTime: 92, paused: true });
    await expect.poll(state).toMatchObject({ episode: 7, currentTime: 92 });
    await expect.poll(history).toContainEqual({ episode: 7, position: 92 });
    expect(await history()).toContainEqual({ episode: 10, position: 72 });
  } finally { await page.close(); }
});

for (const delayedSrc of [false, true]) {
  test(`an anonymous iframe remount preserves same-source route ownership with ${delayedSrc ? 'delayed src' : 'a source element'}`, async () => {
    const page = await context.newPage();
    let popup: Page | undefined;
    try {
      const { frame, video, state, history, tabId } = await openFrameRouteFixture(page);
      await video.evaluate(media => {
        media.removeAttribute('id');
        media.setAttribute('data-fixture-video', '');
      });
      const original = frame.locator('[data-fixture-video]');
      await original.evaluate(() => history.pushState({}, '', '?episode=10'));
      await original.evaluate(media => { (media as HTMLVideoElement).playbackRate = 1.25; });
      await expect.poll(state).toMatchObject({ episode: 10, currentTime: null });
      await loadRouteFixtureSource(original, 'anonymous-route10');
      await setSyntheticPlayback(frame, '[data-fixture-video]', { currentTime: 42, paused: false });
      await setSyntheticPlayback(frame, '[data-fixture-video]', { currentTime: 42, paused: true });
      await expect.poll(history).toContainEqual({ episode: 10, position: 42 });
      const src = await original.evaluate(media => (media as HTMLVideoElement).currentSrc);
      await original.evaluate((media, input) => {
        const replacement = document.createElement('video');
        replacement.setAttribute('data-fixture-video', '');
        replacement.muted = true;
        replacement.style.cssText = (media as HTMLVideoElement).style.cssText;
        if (!input.delayedSrc) {
          const source = document.createElement('source');
          source.src = input.src;
          replacement.append(source);
        }
        media.replaceWith(replacement);
      }, { src, delayedSrc });
      if (delayedSrc) {
        // Give the detector a chance to discover the source-less element.
        await original.evaluate(media => new Promise<void>(resolve => {
          requestAnimationFrame(() => { (media as HTMLVideoElement).playbackRate = 1.5; resolve(); });
        }));
        await original.evaluate((media, url) => { (media as HTMLVideoElement).src = url; }, src);
      }
      await setSyntheticPlayback(frame, '[data-fixture-video]', { currentTime: 72, paused: false });
      await setSyntheticPlayback(frame, '[data-fixture-video]', { currentTime: 72, paused: true });
      await expect.poll(state).toMatchObject({ episode: 10, currentTime: 72 });
      const saved = await history();
      expect(saved).toHaveLength(2);
      expect(saved).toEqual(expect.arrayContaining([{ episode: 5, position: 80 }, { episode: 10, position: 72 }]));
      popup = await openPopup(tabId);
      await expect(popup.locator('#episode')).toHaveText('Серия 10');
      await expect(popup.locator('#progress-time')).toContainText('1:12');
      if (delayedSrc) {
        await popup.close();
        popup = undefined;
        await original.evaluate(media => {
          const unrelated = document.createElement('video');
          unrelated.setAttribute('data-fixture-video', '');
          unrelated.muted = true;
          unrelated.style.cssText = (media as HTMLVideoElement).style.cssText;
          unrelated.src = '/episode.mp4?asset=unrelated-anonymous';
          document.querySelector('.chip--episode')!.textContent = 'Серия 7';
          media.replaceWith(unrelated);
        });
        await setSyntheticPlayback(frame, '[data-fixture-video]', { currentTime: 92, paused: false });
        await setSyntheticPlayback(frame, '[data-fixture-video]', { currentTime: 92, paused: true });
        await expect.poll(state).toMatchObject({ episode: 7, currentTime: 92 });
        const afterUnrelated = await history();
        expect(afterUnrelated).toHaveLength(3);
        expect(afterUnrelated).toEqual(expect.arrayContaining([
          { episode: 5, position: 80 }, { episode: 10, position: 72 }, { episode: 7, position: 92 },
        ]));
      }
    } finally { await popup?.close(); await page.close(); }
  });
}

test('iframe loadstart records an unloaded srcObject under its requesting route', async () => {
  const page = await context.newPage();
  try {
    const { video, playback, state, history } = await openFrameRouteFixture(page);
    await video.evaluate(element => {
      history.pushState({}, '', '?episode=10');
      const media = element as HTMLVideoElement;
      const stream = new MediaStream();
      media.srcObject = stream;
      // Model loadstart before metadata for an empty stream; the native
      // metadata event will come only once its first track delivers frames.
      media.dispatchEvent(new Event('loadstart'));
      history.pushState({}, '', '?episode=11');
      document.body.classList.add('observe-stream-route');
    });
    await expect.poll(state).toMatchObject({ episode: 11, currentTime: null });
    await video.evaluate(async element => {
      const media = element as HTMLVideoElement;
      const stream = media.srcObject as MediaStream;
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = 32;
      const ctx = canvas.getContext('2d')!;
      const metadata = new Promise<void>(resolve => media.addEventListener('loadedmetadata', () => resolve(), { once: true }));
      const output = canvas.captureStream(10);
      stream.addTrack(output.getVideoTracks()[0]);
      const timer = setInterval(() => { ctx.fillRect(0, 0, 32, 32); }, 40);
      try { await metadata; } finally { clearInterval(timer); }
    });
    await video.evaluate(element => element.dispatchEvent(new Event('pause')));
    await expect.poll(async () => (await state())?.reason).toBe('pause');
    await expect.poll(state).toMatchObject({ episode: 11, currentTime: null, frameRoutePending: true });
    expect((await history()).some(row => row.episode === 11)).toBe(false);
    await video.evaluate(element => { (element as HTMLVideoElement).srcObject = null; });
    await loadRouteFixtureSource(video, 'after-late-track');
    await playback(66);
    await expect.poll(history).toContainEqual({ episode: 11, position: 66 });
  } finally { await page.close(); }
});

test('a throttled iframe tick does not miss chip hydration before fresh media', async () => {
  const page = await context.newPage();
  try {
    const { video, playback, state, history, publish } = await openFrameRouteFixture(page);
    await video.evaluate(() => history.pushState({}, '', '?episode=10'));
    await publish(1.25);
    await loadRouteFixtureSource(video, 'before-hydration');
    await playback(42);
    await expect.poll(history).toContainEqual({ episode: 10, position: 42 });
    await publish(1.5);
    await video.evaluate(async element => {
      document.querySelector('.chip--episode')!.textContent = 'Серия 10';
      element.dispatchEvent(new Event('timeupdate'));
      await new Promise<void>(resolve => setTimeout(resolve, 0));
      document.querySelector('.chip--episode')!.textContent = 'Серия 5';
    });
    await loadRouteFixtureSource(video, 'after-hydration');
    await playback(140);
    await expect.poll(state).toMatchObject({ episode: 5, currentTime: 140 });
    await expect.poll(history).toContainEqual({ episode: 5, position: 140 });
    expect(await history()).toContainEqual({ episode: 10, position: 42 });
  } finally { await page.close(); }
});
