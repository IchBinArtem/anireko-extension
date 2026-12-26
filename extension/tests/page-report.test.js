'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');
const root = path.join(__dirname, '..');

require('../lib/page-report.js');
const { cleanUrl, browserLabel, build } = globalThis.AniRekoPageReport;

test('page address loses the fragment, login and secret values only', () => {
  for (const [input, expected] of [
    ['https://site.example/anime/frieren?ep=5&q=a%20b#player', 'https://site.example/anime/frieren?ep=5&q=a%20b'],
    ['https://user:pass@site.example/a', 'https://site.example/a'],
    ['https://site.example:8443/', 'https://site.example:8443/'],
    ['https://site.example/a?access_token=1&PHPSESSION=2&apikey=3&d_sign=4&password=5&e-mail=6&auth=7',
      'https://site.example/a?access_token=removed&PHPSESSION=removed&apikey=removed&d_sign=removed&password=removed&e-mail=removed&auth=removed'],
    ['https://site.example/a?%74oken=1&u=me%40mail.example&j=eyJhbGci.eyJzdWIi.x', 'https://site.example/a?%74oken=removed&u=removed&j=removed'],
    ['https://site.example/a?api_key[]=1&api_key%5B0%5D=2&user[token]=3&u[sid]=4&monkeys=5',
      'https://site.example/a?api_key[]=removed&api_key%5B0%5D=removed&user[token]=removed&u[sid]=removed&monkeys=5'],
    ['https://site.example/a?back=https%3A%2F%2Fb.example%2F%3Ftoken%3D1&twice=%252Fb%253Fapi_key%253D1&next=%2Fb%3Fep%3D5',
      'https://site.example/a?back=removed&twice=removed&next=%2Fb%3Fep%3D5'],
    ['https://site.example/a?author=1&design=2&keyword=3&token=', 'https://site.example/a?author=1&design=2&keyword=3&token='],
    ['https://site.example/a?x=%FF%3Ftoken%3D1&y=%E0%26u%3Da%40b.example', 'https://site.example/a?x=removed&y=removed'],
    ['https://site.example/a?ep=5;token=abc;s=2&t=1;2', 'https://site.example/a?ep=5;token=removed;s=2&t=1;2'],
    ['https://site.example/a?ep=5;token==abc;s=2', 'https://site.example/a?ep=5;token=removed;s=2'],
    ['https://site.example/a;password=x&y/b;v=1;sid=2&3?ep=5', 'https://site.example/a;password=removed/b;v=1;sid=removed?ep=5'],
    ['https://site.example/a?token=abc;ZGVm==&ep=5', 'https://site.example/a?token=removed&ep=5'],
    ['https://site.example/a;v=1;password=&x;ep=5', 'https://site.example/a;v=1;password=removed;ep=5'],
    ['https://site.example/a?ep=5&x=1;token=;abc', 'https://site.example/a?ep=5&x=removed'],
    ['https://site.example/a?ep=5&next=%2Fb%3Btoken%3D%26x&r=a%3D%3Ftoken%3D1', 'https://site.example/a?ep=5&next=removed&r=removed'],
    ['https://site.example/a?ep=5&next=http%3A%2F%2Fme%3Apw%40localhost%2F&n=%2F%2Fme%3Apw%40%5B%3A%3A1%5D%2F', 'https://site.example/a?ep=5&next=removed&n=removed'],
    ['https://site.example/a?ticket=ST-1&tickets=2', 'https://site.example/a?ticket=removed&tickets=2'],
    ['https://site.example/a?code=4%2F0Ab&state=x&next=%2Fb%3Fcode%3D1&encode=2', 'https://site.example/a?code=removed&state=x&next=removed&encode=2'],
    ['https://site.example/a?token=abc;def&ep=5', 'https://site.example/a?token=removed&ep=5'],
    ['https://site.example/a;jsessionid=1/b;v=2?ep=5', 'https://site.example/a;jsessionid=removed/b;v=2?ep=5'],
    ['https://site.example/a?bad=%E0%A4&x=1', 'https://site.example/a?bad=%E0%A4&x=1'],
    [`https://site.example/a?x=${'y'.repeat(3000)}`, 'https://site.example/a'],
  ]) assert.equal(cleanUrl(input), expected);
  for (const input of ['javascript:alert(1)', 'file:///c:/a.b', 'chrome://extensions', 'https://localhost/a', '', null, undefined,
    `https://site.example/${'y'.repeat(3000)}`]) assert.equal(cleanUrl(input), null);
});

test('browser label skips the filler brand', () => {
  assert.equal(browserLabel([{ brand: 'Not_A Brand', version: '99' }, { brand: 'Chromium', version: '143' },
    { brand: 'Google Chrome', version: '143' }]), 'Google Chrome 143');
  assert.equal(browserLabel([{ brand: 'Not)A;Brand', version: '8' }, { brand: 'Chromium', version: '143' }]), 'Chromium 143');
  assert.equal(browserLabel(undefined, 'Mozilla/5.0 Chrome/143.0.0.0 Safari/537.36'), 'Chrome/143.0.0.0');
  assert.equal(browserLabel(undefined, undefined), '');
});

const page = 'https://site.example/frieren?ep=5&token=abc#top';
const probe = { videos: 0, shadowHosts: 1, customTags: ['my-player'], readyState: 'complete', selectSamples: ['private choice'],
  iframes: [{ src: 'https://player.example/serial/1?token=1' }, { src: 'about:blank' }, { src: 'https://player.example/serial/1?token=2' }] };

test('a report is built only for the state it describes', () => {
  const found = { pageUrl: page, probe, recognition: { title: 'Фрирен', episode: 5 }, match: { status: 'ok', animeId: 42 }, players: {} };
  const report = build({ kind: 'player_missing', state: found, pageTitle: ' Фрирен\n5 серия ', extVersion: '0.3.33', browser: 'Chrome 143' });
  assert.deepEqual(report, { report_kind: 'player_missing', page_url: 'https://site.example/frieren?ep=5&token=removed',
    page_title: 'Фрирен 5 серия', title: 'Фрирен', episode: 5, anime_id: 42, ext_version: '0.3.33', browser: 'Chrome 143',
    frame_urls: ['https://player.example/serial/1?token=removed'],
    probe: { videos: 0, shadowHosts: 1, episodeAttrElements: 0, episodeParsed: null, readyState: 'complete', customTags: ['my-player'] } });
  assert.equal(build({ kind: 'anime_missing', state: found }), null);
  assert.equal(build({ kind: 'anime_missing', state: { ...found, match: { status: 'ambiguous' } } }), null);
  assert.equal(build({ kind: 'anime_missing', state: { ...found, match: { status: 'none' } } }).title, 'Фрирен');
  assert.equal(build({ kind: 'player_missing', state: { ...found, players: { 0: { duration: 1400 } } } }), null);
  assert.equal(build({ kind: 'player_missing', state: { pageUrl: page, probe } }), null);
  assert.equal(build({ kind: 'anime_missing', state: { pageUrl: page } }), null);
  assert.equal(build({ kind: 'other', state: { pageUrl: page, probe } }), null);
});

function loadWorker({ consent = { version: 1, acceptedAt: 1 }, status = 204, tabUrl = page, statsBase = null, hold } = {}) {
  const calls = [];
  const area = data => ({ data,
    async get(keys) { return keys === null ? { ...data } : Object.fromEntries((Array.isArray(keys) ? keys : [keys]).filter(k => k in data).map(k => [k, data[k]])); },
    async set(items) { Object.assign(data, items); }, async remove(keys) { for (const key of [keys].flat()) delete data[key]; }, async clear() { for (const key of Object.keys(data)) delete data[key]; }, async setAccessLevel() {} });
  const event = { addListener() {} };
  const storage = { local: area(consent ? { 'privacy-consent': consent } : {}), session: area({}), onChanged: event };
  const context = vm.createContext({ console, URL, URLSearchParams, TextEncoder, AbortSignal, AbortController, setTimeout() {}, clearTimeout() {},
    structuredClone, crypto: globalThis.crypto, navigator: { userAgentData: { brands: [{ brand: 'Google Chrome', version: '143' }] } },
    fetch: async (url, init) => { calls.push({ url, init, body: init.body && JSON.parse(init.body) });
      await hold;
      return { ok: status < 300, status, headers: { get: () => null }, json: async () => ({}) }; },
    chrome: { storage, runtime: { id: 'x', getManifest: () => ({ version: '0.3.33' }), getURL: p => p, onMessage: event, onInstalled: event, onStartup: event },
      tabs: { get: async id => ({ id, url: tabUrl, title: 'Название страницы' }), query: async () => [], sendMessage: async () => {},
        onRemoved: event, onUpdated: event, onActivated: event, onReplaced: event },
      windows: { onFocusChanged: event }, webNavigation: undefined,
      action: { setIcon: async () => {}, setTitle: async () => {}, setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {} },
      i18n: { getMessage: key => key, getUILanguage: () => 'ru' } } });
  context.globalThis = context;
  context.self = context;
  context.importScripts = (...files) => {
    files.forEach(file => vm.runInContext(fs.readFileSync(path.join(root, file), 'utf8'), context));
    context.AniRekoRuntimeConfig = { ...context.AniRekoRuntimeConfig, statsBase };
  };
  vm.runInContext(`${fs.readFileSync(path.join(root, 'service-worker.js'), 'utf8')}\n;globalThis.testTabs = stateByTab; globalThis.testRevision = () => localWriteRevision;`, context);
  context.testTabs['7'] = { pageUrl: page, probe, players: {} };
  return { context, calls, storage };
}

test('the package names the production site and the statistics collector', () => {
  const context = vm.createContext({});
  vm.runInContext(fs.readFileSync(path.join(root, 'lib/runtime-config.js'), 'utf8'), context);
  assert.deepEqual({ ...context.AniRekoRuntimeConfig },
    { apiBase: 'https://anireko.com', statsBase: 'https://metrics.ponomarevapps.com', testMode: false });
});

test('a click sends the exact page once and without cookies', async () => {
  const { context, calls } = loadWorker();
  const first = await context.sendPageReport(7, 'anime_missing');
  assert.equal(first.payload.duplicate, false);
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /\/api\/extension\/page-report\.php$/);
  assert.equal(calls[0].init.credentials, 'omit');
  assert.equal(calls[0].body.page_url, 'https://site.example/frieren?ep=5&token=removed');
  assert.equal(calls[0].body.page_title, 'Название страницы');
  assert.equal(calls[0].init.body.includes('private choice'), false);
  const second = await context.sendPageReport(7, 'anime_missing');
  assert.equal(second.payload.duplicate, true);
  assert.equal(calls.length, 1);
  // Another page of the same site is a new report.
  context.testTabs['7'] = { pageUrl: 'https://site.example/other', probe, players: {} };
  context.chrome.tabs.get = async () => ({ url: 'https://site.example/other', title: '' });
  await context.sendPageReport(7, 'anime_missing');
  assert.equal(calls.length, 2);
});

test('two quick clicks send one report', async () => {
  const { context, calls } = loadWorker();
  const results = await Promise.all([context.sendPageReport(7, 'anime_missing'), context.sendPageReport(7, 'anime_missing')]);
  assert.equal(calls.length, 1);
  assert.deepEqual(results.map(result => result.status), [204, 204]);
});

test('a press during a sending gets its outcome, and a failure can be repeated', async () => {
  let release;
  const { context, calls } = loadWorker({ status: 429, hold: new Promise(done => { release = done; }) });
  const both = [context.sendPageReport(7, 'anime_missing'), context.sendPageReport(7, 'anime_missing')];
  while (!calls.length) await new Promise(setImmediate);
  release();
  assert.deepEqual((await Promise.all(both)).map(result => [result.ok, result.status]), [[false, 429], [false, 429]]);
  await context.sendPageReport(7, 'anime_missing');
  assert.equal(calls.length, 2);
});

test('nothing is sent without consent, for a changed page or a wrong kind', async () => {
  for (const [options, kind, status] of [
    [{ consent: null }, 'anime_missing', 403],
    [{ consent: { version: 1, declinedAt: 1 } }, 'anime_missing', 403],
    [{ tabUrl: 'https://site.example/other' }, 'anime_missing', 409],
    [{}, 'player_missing', 409],
    [{}, 'recognition_miss', 400],
  ]) {
    const { context, calls } = loadWorker(options);
    const result = await context.sendPageReport(7, kind);
    assert.deepEqual([result.ok, result.status, calls.length], [false, status, 0]);
  }
});

test('a report stops when the person declines or the page reloads meanwhile', async () => {
  for (const interrupt of [
    context => context.handlePopupRequest({ type: 'popup-update-preferences', operation: 'decline-consent',
      expectedRevision: context.testRevision() }),
    context => context.captureRecognitionReceipt({ type: 'page-observed', url: page, observedAt: Date.now() },
      { tab: { id: 7 } }, { topFrame: true, documentId: 'new', documentToken: 'new-document-token' }),
  ]) {
    const { context, calls } = loadWorker();
    let release;
    const held = new Promise(done => { release = done; });
    context.chrome.tabs.get = async () => { await held; return { url: page, title: '' }; };
    const pending = context.sendPageReport(7, 'anime_missing').catch(() => ({ ok: false }));
    await new Promise(setImmediate);
    await interrupt(context);
    release();
    assert.equal((await pending).ok, false);
    assert.equal(calls.length, 0);
  }
});

test('declining stops the detector on open pages and forgets them', async () => {
  const { context, storage } = loadWorker();
  const stopped = [];
  context.chrome.tabs.sendMessage = async (id, message) => { stopped.push([id, message.type]); };
  storage.session.data['tab:9'] = { pageUrl: 'https://site.example/9' };
  context.chrome.tabs.query = async () => [{ id: 7 }, { id: 11 }];
  const reply = await context.handlePopupRequest({ type: 'popup-update-preferences', operation: 'decline-consent',
    expectedRevision: context.testRevision() });
  assert.equal(reply.ok, true);
  assert.deepEqual(stopped.map(([id, type]) => `${id} ${type}`).sort(),
    ['11 anireko-disable-detector', '7 anireko-disable-detector', '9 anireko-disable-detector']);
  assert.deepEqual(Object.keys(context.testTabs), []);
  assert.equal(storage.session.data['tab:9'], undefined);
  assert.ok(storage.local.data['privacy-consent'].declinedAt);
});

test('deleting all data stops the detector and clears the badge on every open page', async () => {
  const { context, storage } = loadWorker();
  const stopped = [];
  const badges = new Set();
  context.chrome.tabs.sendMessage = async (id, message) => { stopped.push(`${id} ${message.type}`); };
  context.chrome.action.setBadgeText = async ({ tabId, text }) => { if (!text) badges.add(tabId); };
  storage.session.data['tab:9'] = { pageUrl: 'https://site.example/9' };
  context.chrome.tabs.query = async () => [{ id: 7 }, { id: 11 }];
  assert.equal((await context.handlePopupRequest({ type: 'popup-delete-local-data' })).ok, true);
  await new Promise(setImmediate);
  assert.deepEqual(stopped.sort(),
    ['11 anireko-disable-detector', '7 anireko-disable-detector', '9 anireko-disable-detector']);
  assert.deepEqual([...badges].sort((a, b) => a - b), [7, 9, 11]);
  assert.deepEqual([Object.keys(storage.local.data), Object.keys(storage.session.data)], [[], []]);
});

test('a report stops when the tab moves on during the last read', async () => {
  const { context, calls, storage } = loadWorker();
  const get = storage.session.get;
  storage.session.get = async function read(keys) {
    const value = await get.call(this, keys);
    if (keys === 'page-reports-sent') {
      context.captureRecognitionReceipt({ type: 'page-observed', url: 'https://site.example/next', observedAt: Date.now() },
        { tab: { id: 7 } }, { topFrame: true, documentId: 'new', documentToken: 'new-document-token' });
    }
    return value;
  };
  const reply = await context.sendPageReport(7, 'anime_missing');
  assert.deepEqual([reply.status, calls.length], [409, 0]);
});

test('a report uses what is true at the last read', async () => {
  for (const change of [
    context => { context.chrome.tabs.get = async () => ({ url: 'https://site.example/next', title: '' }); },
    // The next episode of a player that keeps it after the hash.
    context => { context.chrome.tabs.get = async () => ({ url: `${page.split('#')[0]}#episode-2`, title: '' }); },
    context => { context.testTabs['7'].recognition = { title: 'Фрирен' }; },
  ]) {
    const { context, calls, storage } = loadWorker();
    const get = storage.session.get;
    storage.session.get = async function read(keys) {
      const value = await get.call(this, keys);
      if (keys === 'page-reports-sent') change(context);
      return value;
    };
    const reply = await context.sendPageReport(7, 'anime_missing');
    assert.deepEqual([reply.status, calls.length], [409, 0]);
  }
});

test('a click is only about the page the popup showed', async () => {
  const { context, calls } = loadWorker();
  const click = (pageUrl, title) => context.handlePopupRequest({ type: 'popup-report-page', tabId: 7, kind: 'anime_missing', pageUrl, title });
  assert.equal((await click('https://site.example/before')).status, 409);
  assert.equal((await click(undefined)).status, 409);
  assert.equal((await click(page, 'The title before')).status, 409);
  assert.equal(calls.length, 0);
  assert.equal((await click(page)).status, 204);
});

test('an answer that comes after deleting all data writes nothing back', async () => {
  let release;
  const { context, calls, storage } = loadWorker({ hold: new Promise(done => { release = done; }) });
  const pending = context.sendPageReport(7, 'anime_missing');
  while (!calls.length) await new Promise(setImmediate);
  await context.handlePopupRequest({ type: 'popup-delete-local-data' });
  release();
  await pending;
  assert.equal(storage.session.data['page-reports-sent'], undefined);
});

test('two reports that finish together are both remembered', async () => {
  const { context, calls, storage } = loadWorker();
  const other = 'https://site.example/other';
  context.testTabs['8'] = { pageUrl: other, probe, players: {} };
  context.chrome.tabs.get = async id => ({ id, url: id === 7 ? page : other, title: '' });
  await Promise.all([context.sendPageReport(7, 'anime_missing'), context.sendPageReport(8, 'anime_missing')]);
  assert.equal(calls.length, 2);
  assert.equal(storage.session.data['page-reports-sent'].length, 2);
});

test('statistics follow the answers on the first screen and in settings', async () => {
  const { context, calls, storage } = loadWorker({ consent: null, status: 200, statsBase: 'https://stats.example' });
  const update = (operation, fields) => context.handlePopupRequest({ type: 'popup-update-preferences', operation,
    expectedRevision: context.testRevision(), ...fields });
  const settle = async () => { for (let i = 0; i < 30; i += 1) await new Promise(setImmediate); };
  const sent = () => calls.filter(call => call.url.startsWith('https://stats.example')).map(call => `${call.body.event} ${call.body.stats}`);
  await vm.runInContext('usageStats.activity()', context);
  assert.equal((await update('decline-consent')).ok, true);
  assert.deepEqual(sent(), []);
  // The refusal came first, the installation is still a new one.
  assert.equal((await update('accept-consent', { diagnostics: true })).ok, true);
  assert.equal(storage.local.data['start-screen'].fresh, true);
  await vm.runInContext('usageStats.activity()', context);
  await settle();
  assert.deepEqual(sent().sort(), ['day_new true', 'launch true']);
  assert.equal((await update('set-diagnostics', { diagnostics: false })).ok, true);
  assert.equal(storage.local.data['usage-stats'].on, false);
  await context.handlePopupRequest({ type: 'popup-delete-local-data' });
  await settle();
  assert.deepEqual(storage.local.data, {});
  assert.equal(sent().length, 2);
});

test('an earlier user is counted at once as a returning one, and the detailed statistics wait for an answer', async () => {
  const { context, calls, storage } = loadWorker({ consent: { version: 1, acceptedAt: 1, diagnostics: true }, status: 200,
    statsBase: 'https://stats.example' });
  const update = (operation, fields) => context.handlePopupRequest({ type: 'popup-update-preferences', operation,
    expectedRevision: context.testRevision(), ...fields });
  await update('start-screen-shown');
  await vm.runInContext('usageStats.activity()', context);
  assert.deepEqual(calls.map(call => `${call.body.event} ${call.body.stats}`).sort(), ['day_returning false', 'launch false']);
  assert.equal(Boolean(storage.local.data['usage-stats'].on), false);
  assert.equal((await update('set-diagnostics', { diagnostics: true })).ok, true);
  await vm.runInContext('usageStats.activity()', context);
  for (let i = 0; i < 30; i += 1) await new Promise(setImmediate);
  assert.equal(calls.length, 2);
  assert.equal(storage.local.data['usage-stats'].on, true);
  assert.ok(storage.local.data['start-screen'].acceptedAt);
});

test('a title that arrives together with the page keeps the opening time, so a press counts', async () => {
  const { context } = loadWorker();
  delete context.testTabs['7'];
  const at = Date.now() - 1000;
  const top = { topFrame: true, documentId: 'top', documentToken: 'top-document-token', documentUrl: page, topOrigin: 'https://site.example', origin: 'https://site.example' };
  const sender = { tab: { id: 7, url: page }, frameId: 0 };
  const opened = { type: 'page-observed', url: page, probe, observedAt: at };
  const titled = { type: 'recognition', url: page, title: 'Фрирен', alternativeTitles: [], observedAt: at + 5 };
  assert.equal(context.captureRecognitionReceipt(opened, sender, top), true);
  assert.equal(context.captureRecognitionReceipt(titled, sender, top), true);
  await context.updateTabState(opened, sender, top);
  await context.updateTabState(titled, sender, top);
  assert.ok(context.testTabs['7'].pageNavigationAt >= at);
  await context.updateTabState({ type: 'player-interaction', interactionKind: 'pointer', observedAt: at + 500 }, sender, top);
  assert.equal(context.testTabs['7'].playerInteractionAt, at + 500);
});

// Messages of the top document of tab 7, as the listener handles them.
function topPage(context) {
  const top = url => ({ topFrame: true, documentId: 'top', documentToken: 'top-document-token', documentUrl: url,
    topOrigin: 'https://site.example', origin: 'https://site.example' });
  const sender = url => ({ tab: { id: 7, url }, frameId: 0 });
  return {
    receive: message => context.captureRecognitionReceipt(message, sender(message.url), top(message.url)),
    update: (message, url = message.url) => context.updateTabState(message, sender(url), top(url)),
  };
}

test('a press from before leaving and coming back to a page does not count', async () => {
  const { context } = loadWorker();
  delete context.testTabs['7'];
  const { receive, update } = topPage(context);
  const at = Date.now() - 5000;
  const first = { type: 'page-observed', url: page, probe, observedAt: at };
  receive(first);
  await update(first);
  const away = { ...first, url: 'https://site.example/other', observedAt: at + 2000 };
  const back = { ...first, observedAt: at + 3000 };
  const { players } = context.testTabs['7'];
  players[3] = { position: 360, duration: 1400 };
  receive(away);
  receive(back);
  await update(away);
  await update(back);
  assert.equal(context.testTabs['7'].players[3].position, 360);
  await update({ type: 'player-interaction', interactionKind: 'pointer', observedAt: at + 1000 }, page);
  assert.equal(context.testTabs['7'].playerInteractionAt, undefined);
  await update({ type: 'player-interaction', interactionKind: 'pointer', observedAt: at + 4000 }, page);
  assert.equal(context.testTabs['7'].playerInteractionAt, at + 4000);
});

test('the end of the wait from an earlier visit does not settle a new attempt', async () => {
  const { context, storage } = loadWorker({ status: 200, statsBase: 'https://stats.example',
    consent: { version: 1, acceptedAt: 1, diagnostics: true } });
  storage.local.data['start-screen'] = { version: 1, acceptedAt: 1 };
  const { update } = topPage(context);
  const at = Date.now() - 5000;
  Object.assign(context.testTabs['7'], { navigationToken: 'top-document-token', topDocumentId: 'top', pageNavigationAt: at, usagePage: 'p' });
  vm.runInContext('globalThis.testUsage = usageStats', context);
  await context.testUsage.activity();
  await context.testUsage.page({ key: 'p', epoch: context.testUsage.epoch(), result: 'recognized', ms: 1 });
  assert.equal(await context.testUsage.press({ key: 'p', at: at + 10 }), true);
  const old = { ...probe, iframes: [{ src: 'https://player.example/old' }] };
  for (const [observedAt, missing] of [[at - 1, 0], [at, 0], [at + 15_010, 1]]) {
    await update({ type: 'player-deadline', url: page, probe: missing ? probe : old, observedAt });
    assert.equal(context.testTabs['7'].probe.iframes[0].src, probe.iframes[0].src);
    for (let i = 0; i < 30; i += 1) await new Promise(setImmediate);
    assert.equal(storage.local.data['usage-stats'].record.missing, missing);
  }
});

test('a page counts only while it is open, and nothing is noted without a collector', async () => {
  for (const [statsBase, leave, counted] of [['https://stats.example', null, 1],
    ['https://stats.example', ['https://site.example/other'], 0], ['https://stats.example', ['https://site.example/other', page], 0],
    [null, null, 0]]) {
    const { context, storage } = loadWorker({ status: 200, statsBase });
    storage.local.data['privacy-consent'] = { version: 1, acceptedAt: 1, diagnostics: true };
    storage.local.data['start-screen'] = { version: 1, acceptedAt: 1 };
    delete context.testTabs['7'];
    await vm.runInContext('usageStats.activity()', context);
    let answer;
    context.resolveAnimeMatch = () => new Promise(done => { answer = done; });
    const { receive, update } = topPage(context);
    const at = Date.now() - 1000;
    const titled = { type: 'recognition', url: page, title: 'Фрирен', alternativeTitles: [], observedAt: at };
    receive(titled);
    const pending = update(titled);
    while (!answer) await new Promise(setImmediate);
    leave?.forEach((url, i) => receive({ type: 'page-observed', url, probe, observedAt: at + 500 + i }));
    answer({ status: 'none' });
    await pending.catch(() => {});
    for (let i = 0; i < 30; i += 1) await new Promise(setImmediate);
    assert.equal(storage.local.data['usage-stats']?.record?.not_found || 0, counted);
    if (!statsBase) assert.deepEqual(Object.keys(context.testTabs['7']).filter(key => key.startsWith('usage')), []);
  }
});

test('a second visit starts its own statistics', async () => {
  const { context, storage } = loadWorker({ status: 200, statsBase: 'https://stats.example',
    consent: { version: 1, acceptedAt: 1, diagnostics: true } });
  storage.local.data['start-screen'] = { version: 1, acceptedAt: 1 };
  delete context.testTabs['7'];
  const settle = async () => { for (let i = 0; i < 30; i += 1) await new Promise(setImmediate); };
  const totals = () => storage.local.data['usage-stats'].record;
  await vm.runInContext('usageStats.activity()', context);
  context.resolveAnimeMatch = async title => ({ status: 'ok', animeId: 1, query: title, searchIdentity: title });
  const awaited = [];
  context.chrome.tabs.sendMessage = async (id, message) => { awaited.push(message.type); };
  const { receive, update } = topPage(context);
  const at = Date.now() - 60_000;
  const titled = observedAt => ({ type: 'recognition', url: page, title: 'Фрирен', alternativeTitles: [], observedAt });
  const early = titled(at);
  receive(early);
  receive({ type: 'page-observed', url: 'https://site.example/other', probe, observedAt: at + 1000 });
  receive({ type: 'page-observed', url: page, probe, observedAt: at + 2000 });
  // The title of the first visit gets its turn only after the return.
  await update(early);
  await settle();
  assert.equal(totals()?.recognized || 0, 0);
  const own = titled(at + 2001);
  receive(own);
  context.testTabs['7'] = { pageUrl: page, probe, navigationToken: 'top-document-token', topDocumentId: 'top', documents: {},
    pageNavigationAt: at + 2000, players: { 3: { position: 360, duration: 1200, observedAt: at + 500 } } };
  await update(own);
  await settle();
  assert.equal(totals().recognized, 1);
  // The player of the first visit does not answer for this one.
  await update({ type: 'player-interaction', interactionKind: 'pointer', observedAt: at + 3000 }, page);
  await settle();
  assert.deepEqual([totals().found_ms.join(), awaited.includes('anireko-await-player')], ['0,0,0,0', true]);
});

test('a hidden frame is reported only when there is no other', () => {
  const urls = iframes => build({ kind: 'anime_missing', state: { pageUrl: page, probe: { ...probe, iframes } } }).frame_urls;
  const ad = { src: 'https://ad.example/', visible: false };
  assert.deepEqual(urls([ad, { src: 'https://player.example/1', visible: true }]), ['https://player.example/1']);
  assert.deepEqual(urls([ad]), ['https://ad.example/']);
  assert.deepEqual(urls([ad, { src: 'about:blank', visible: true }]), ['https://ad.example/']);
});

test('a failed report can be sent again', async () => {
  const { context, calls } = loadWorker({ status: 500 });
  assert.equal((await context.sendPageReport(7, 'anime_missing')).ok, false);
  await context.sendPageReport(7, 'anime_missing');
  assert.equal(calls.length, 2);
});
