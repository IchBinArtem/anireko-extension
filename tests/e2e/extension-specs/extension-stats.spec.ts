import { test, expect, chromium, type BrowserContext } from '@playwright/test';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';

const sourceExtensionPath = path.resolve(__dirname, '../../../extension');
const fixturePort = Number(process.env.ANIREKO_EXTENSION_FIXTURE_PORT || 4178);
const apiBase = `http://127.0.0.1:${fixturePort}`;
const site = `http://www.anime.example.org:${fixturePort}`;

// A real browser against a stand-in for the collector: what leaves the extension, and when.
test('statistics start after the button, name only the failed site and stop with the switch', async () => {
  test.setTimeout(120_000);
  const requests: { method?: string; url?: string; headers: http.IncomingHttpHeaders; body: any }[] = [];
  const collector = http.createServer((request, response) => {
    let text = '';
    request.on('data', chunk => { text += chunk; });
    request.on('end', () => {
      requests.push({ method: request.method, url: request.url, headers: request.headers, body: text ? JSON.parse(text) : null });
      const history = request.url === '/ext/1/history';
      response.writeHead(history ? 202 : 200, { 'Content-Type': 'application/json' });
      response.end(history ? '' : '{"history":true,"sample_bps":0}');
    });
  });
  await new Promise<void>(done => collector.listen(0, '127.0.0.1', done));
  const statsBase = `http://127.0.0.1:${(collector.address() as AddressInfo).port}`;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'anireko-extension-stats-'));
  const extensionPath = path.join(root, 'extension');
  fs.cpSync(sourceExtensionPath, extensionPath, { recursive: true });
  fs.writeFileSync(path.join(extensionPath, 'lib', 'runtime-config.js'),
    `globalThis.AniRekoRuntimeConfig = Object.freeze({ apiBase: '${apiBase}', statsBase: '${statsBase}', testMode: true });\n`, 'utf8');
  let context: BrowserContext | null = null;
  try {
    context = await chromium.launchPersistentContext(path.join(root, 'profile'), {
      channel: 'chromium', headless: true, locale: 'ru-RU',
      args: ['--lang=ru', `--host-resolver-rules=MAP *.example.org 127.0.0.2`,
        `--disable-extensions-except=${extensionPath}`, `--load-extension=${extensionPath}`],
    });
    const worker = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker');
    const extensionId = new URL(worker.url()).host;
    const DEBUG: string[] = [];
    context.on('console', message => DEBUG.push(message.text()));
    await worker.evaluate(() => chrome.runtime.onMessage.addListener((m: any, s: any) => { ((globalThis as any).seenTypes ||= []).push(`${m.type}@${s.frameId}`); }));
    const setup = await context.newPage();
    await setup.goto(`chrome-extension://${extensionId}/popup.html`);
    await expect(setup.locator('#privacy-accept')).toBeVisible();
    expect(requests).toHaveLength(0);
    await Promise.all([setup.waitForEvent('close'), setup.locator('#privacy-accept').click()]);

    const page = await context.newPage();
    await page.goto(`${site}/broken-anime.html?ep=5&token=secret-value`);
    await expect.poll(() => requests.map(request => request.body?.event).sort()).toEqual(['day_new', 'launch']);
    expect(requests.every(request => request.body.stats === true)).toBe(true);
    const states = () => worker.evaluate(async () => Object.entries(await chrome.storage.session.get(null))
      .filter(([key]) => key.startsWith('tab:')).map(([, value]: [string, any]) => value));
    await expect.poll(async () => (await states()).some(state => state.match?.status === 'ok')).toBe(true);
    await expect.poll(() => worker.evaluate(async () =>
      (await chrome.storage.local.get('usage-stats'))['usage-stats']?.policy?.history ?? null)).toBe(true);

    // The detector may reach the player frame a moment after the page itself.
    await expect(async () => {
      await page.frameLocator('#opaque-player').locator('#start-player').click();
      expect((await states()).map(state => ({ press: state.usagePress > 0, seen: state.playerInteractionAt > 0,
        match: state.match?.status, reject: state.lastRejectReason, frames: Object.keys(state.documents || {}).length })))
        .toContainEqual(expect.objectContaining({ press: true }));
    }).toPass({ timeout: 6_000, intervals: [500] }).catch(async (error) => {
      throw new Error(JSON.stringify({ DEBUG, memory: await worker.evaluate(() => ({ types: (globalThis as any).seenTypes,
        states: Object.values((0, eval)('stateByTab')).map((s: any) => ({ ...s, probe: undefined })), queues: Object.keys((0, eval)('tabQueues')) })) }).slice(0, 6000));
    });
    await expect.poll(() => requests.filter(request => request.url === '/ext/1/history').length, { timeout: 30_000 }).toBe(1);
    const upload = requests.find(request => request.url === '/ext/1/history')!;
    expect(upload.body).toMatchObject({ v: 1, project: 'anireko_extension', seq: 1 });
    expect(upload.body.events.at(-1)).toMatchObject({ n: 'player', result: 'missing', ms: 15000, frames: 1, host: 'anime.example.org' });
    // The host permission covers the collector: no preflight, no cookies, the origin of the extension.
    expect(requests.map(request => request.method)).toEqual(requests.map(() => 'POST'));
    for (const request of requests) {
      expect(request.headers.origin).toBe(`chrome-extension://${extensionId}`);
      expect(request.headers.cookie).toBeUndefined();
      expect(request.headers.referer).toBeUndefined();
      expect(JSON.stringify(request.body)).not.toMatch(/secret|broken-anime|Расхититель|localhost/u);
    }

    const popup = await context.newPage();
    await popup.goto(`chrome-extension://${extensionId}/popup.html`);
    const toggle = popup.locator('#settings-toggle');
    if (await toggle.getAttribute('aria-expanded') === 'false') await toggle.click();
    await popup.locator('#diagnostics-setting').uncheck({ force: true });
    await expect.poll(() => worker.evaluate(async () => {
      const { 'usage-stats': stats } = await chrome.storage.local.get('usage-stats');
      const { 'usage-history': run } = await chrome.storage.session.get('usage-history');
      return [stats.on, stats.record, run.history];
    })).toEqual([false, null, null]);
  } finally {
    await context?.close();
    await new Promise(done => collector.close(done));
    fs.rmSync(root, { recursive: true, force: true });
  }
});
