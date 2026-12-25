const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');

const extensionDir = path.join(__dirname, '..');

function storageArea(data = {}) {
  return {
    data,
    async get(keys) {
      if (keys == null) return structuredClone(data);
      return structuredClone(Object.fromEntries([keys].flat().filter(key => key in data).map(key => [key, data[key]])));
    },
    async set(items) { Object.assign(data, structuredClone(items)); },
    async remove(keys) { for (const key of [keys].flat()) delete data[key]; },
    async setAccessLevel() {},
  };
}

function snapshot(userId, animeId, extra) {
  return { user_id: userId, requested_anime_id: animeId, effective_anime_id: animeId, history_adopted: false,
    readiness: 'ready', foreground: { anime_id: animeId, generation: 0, cycle_id: null }, ...extra };
}

function fixture({ history = () => ({ previously_completed: true }), autoMark = true, sessionUser = 18 } = {}) {
  const local = storageArea({
    'privacy-consent': { version: 1, acceptedAt: Date.now() },
    'auto-mark': autoMark,
    'sync-account': { id: 18, name: 'User' },
  });
  const icons = [];
  const f = { local, icons, historyReads: 0, sessionUser };
  const listener = { addListener() {} };
  const context = vm.createContext({
    console, URL, URLSearchParams, TextEncoder, AbortSignal, setTimeout, clearTimeout,
    crypto: require('node:crypto').webcrypto,
    fetch: async (url) => {
      const { pathname, searchParams } = new URL(url);
      if (pathname === '/api/auth/session-info.php') {
        return { ok: true, status: 200, json: async () => ({ success: true, user: { id: f.sessionUser, name: 'User' } }) };
      }
      assert.equal(pathname, '/api/extension/history.php');
      f.historyReads += 1;
      const result = await history();
      if (result === null) return { ok: false, status: 503, json: async () => ({}) };
      return { ok: true, status: 200, json: async () => snapshot(Number(searchParams.get('expected_user_id')),
        Number(searchParams.get('anime_id')), result) };
    },
    chrome: {
      runtime: { id: 'x', getManifest: () => ({ version: '0' }), onMessage: listener },
      storage: { local, session: storageArea(), setAccessLevel: async () => {} },
      tabs: { onRemoved: listener, onActivated: listener, get: async id => ({ id }), sendMessage: async () => {} },
      action: { setIcon: async value => { icons.push(value.imageData[16]); } },
      i18n: { getMessage: () => '' },
    },
  });
  context.globalThis = context;
  context.importScripts = (...urls) => urls.forEach(url =>
    vm.runInContext(fs.readFileSync(path.join(extensionDir, url), 'utf8'), context));
  vm.runInContext(fs.readFileSync(path.join(extensionDir, 'service-worker.js'), 'utf8'), context);
  context.statusIcon = (size, state) => context.actionIconRenderKey(state);
  f.context = context;
  f.open = (tabId, state) => {
    // The page icon is already drawn before the account check starts.
    context.fixtureState = { navigationToken: `page-${tabId}`, recognition: { title: 'Title' },
      match: { status: 'ok', animeId: 101, exact: true }, ...state };
    const opened = vm.runInContext(`stateByTab['${tabId}'] = fixtureState`, context);
    void context.updateActionIcon(tabId, opened);
    return opened;
  };
  f.check = state => context.checkTitleCompletion(state, context.captureLocalWrite());
  f.settle = () => new Promise(resolve => setTimeout(resolve, 20));
  return f;
}

test('a title finished in the account puts the check on the icon with one read per page', async () => {
  const f = fixture();
  const state = f.open(1);
  await f.check(state);
  await f.check(state);
  await f.settle();
  assert.deepEqual(f.icons, ['recognized:idle', 'recognized:completed']);
  assert.equal(f.historyReads, 1);

  // Another page with the same title uses the saved snapshot.
  await f.check(f.open(2));
  await f.settle();
  assert.equal(f.context.actionIconRenderKey(vm.runInContext("stateByTab['2']", f.context)), 'recognized:completed');
  assert.equal(f.historyReads, 1);
});

test('player state wins over the finished-title check', async () => {
  const f = fixture();
  const state = f.open(1);
  await f.check(state);
  await f.settle();
  assert.equal(f.context.actionIconRenderKey({ ...state, player: { playing: true } }), 'recognized:playing');
  assert.equal(f.context.actionIconRenderKey({ ...state, player: { playbackStarted: true } }), 'recognized:paused');
});

test('no check for an unfinished title, a failed read, sync off or another signed-in account', async () => {
  for (const options of [
    { history: () => ({ previously_completed: false, totals: { completed: 0 } }) },
    // The current list status is newer than the old completion marker.
    { history: () => ({ watchlist_completed: false, previously_completed: true }) },
    { history: () => null },
    { autoMark: false },
    { sessionUser: 19 },
  ]) {
    const f = fixture(options);
    const state = f.open(1);
    await f.check(state).catch(() => {});
    await f.settle();
    assert.equal(f.context.actionIconRenderKey(state), 'recognized:idle');
  }
});

test('an ambiguous title or a changed match never shows the check', async () => {
  const f = fixture();
  const ambiguous = f.open(1, { match: { status: 'ambiguous', animeId: 101 } });
  await f.check(ambiguous);
  assert.equal(f.historyReads, 0);
  assert.equal(f.context.actionIconRenderKey(ambiguous), 'attention');

  const state = f.open(2);
  await f.check(state);
  await f.settle();
  state.match = { status: 'ok', animeId: 102, exact: true };
  assert.equal(f.context.actionIconRenderKey(state), 'recognized:idle');
});

test('sign-out removes the check from an open tab at once', async () => {
  const f = fixture();
  await f.check(f.open(1));
  await f.settle();
  f.context.noteSessionIdentity({ ok: true, status: 200, payload: { success: false } });
  await f.settle();
  assert.deepEqual(f.icons, ['recognized:idle', 'recognized:completed', 'recognized:idle']);
});

test('a read that finishes after navigation does not mark the next title', async () => {
  let release;
  const f = fixture({ history: () => new Promise(resolve => { release = () => resolve({ previously_completed: true }); }) });
  const state = f.open(1);
  const pending = f.check(state);
  await f.settle();
  const next = f.open(1, { navigationToken: 'next', match: { status: 'ok', animeId: 102, exact: true } });
  release();
  await pending;
  await f.settle();
  assert.equal(f.context.actionIconRenderKey(next), 'recognized:idle');
  assert.ok(!f.icons.includes('recognized:completed'));
});

test('the page hint tells that the title is finished and which viewing is on', async () => {
  const cycle = '33333333-3333-4333-8333-333333333333';
  const rewatching = completed => ({ previously_completed: true, totals: { completed }, history_adopted: true,
    foreground: { anime_id: 101, generation: 1, cycle_id: cycle },
    origins: [{ anime_id: 101, state: { current: { cycle_id: cycle, kind: 'rewatching' } } }] });
  for (const [history, expected] of [
    [() => ({ previously_completed: true }), { rewatch: null }],
    [() => rewatching(1), { rewatch: 2 }],
    [() => rewatching(0), { rewatch: true }],
    [() => ({ previously_completed: false }), null],
    [() => null, null],
  ]) {
    const f = fixture({ history });
    await f.local.set({ 'watch-history': { records: { recent: { animeId: 101, episode: 1, position: 93, duration: 1400,
      lastWatchedAt: Date.now(), voice: 'AniStar' } } } });
    const state = f.open(1, { topDocumentId: 'doc', pageUrl: 'https://anime.example/1' });
    const hints = [];
    f.context.chrome.tabs.sendMessage = async (id, message) => {
      if (message.type === 'anireko-resume-hint') hints.push(message);
      return { ok: true, documentUrl: state.pageUrl, documentToken: state.navigationToken, resumeRoute: 0 };
    };
    await f.context.maybeSendResumeHint(1, state, f.context.captureLocalWrite(), f.check(state).catch(() => {}));
    assert.equal(hints.length, 1, 'the saved position is shown in every case');
    assert.equal(hints[0].position, 93);
    assert.equal(JSON.stringify(hints[0].finished), JSON.stringify(expected));
  }
});
