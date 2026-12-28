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
  const f = { local, icons, historyReads: 0, sessionUser, setIcon: async () => {} };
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
      tabs: { onRemoved: listener, onActivated: listener, get: async id => ({ id }),
        query: async () => [], sendMessage: async () => {} },
      action: { setIcon: async value => { await f.setIcon(); icons.push(value.imageData[16]); } },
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

function hintFixture(options) {
  const f = fixture(options);
  f.messages = [];
  f.prepare = async () => {
    await f.local.set({ 'watch-history': { records: { recent: { animeId: 101, episode: 1, position: 93, duration: 1400,
      lastWatchedAt: Date.now(), voice: 'AniStar' } } } });
    const state = f.open(1, { topDocumentId: 'doc', pageUrl: 'https://anime.example/1' });
    f.context.chrome.tabs.sendMessage = async (id, message) => {
      f.messages.push(message);
      return { ok: true, documentUrl: state.pageUrl, documentToken: state.navigationToken, resumeRoute: 0 };
    };
    return state;
  };
  f.hint = state => f.context.maybeSendResumeHint(1, state, f.context.captureLocalWrite(), f.check(state).catch(() => {}));
  return f;
}

test('sign-out removes a finished hint built on a browser position and keeps that position', async () => {
  const f = hintFixture();
  const state = await f.prepare();
  await f.hint(state);
  const shown = f.messages.find(message => message.type === 'anireko-resume-hint');
  assert.equal(shown.accountBacked, true);
  assert.equal(shown.userId, 18);
  f.context.noteSessionIdentity({ ok: true, status: 200, payload: { success: false } });
  await f.settle();
  const dismissed = f.messages.filter(message => message.type === 'anireko-dismiss-resume-hint');
  assert.equal(dismissed.length, 1);
  assert.equal(dismissed[0].userId, 18);
  assert.equal(state.resumeAtOpen.position, 93);
});

test('a title changed while the account answers cancels the hint of the previous title', async () => {
  let release;
  const f = hintFixture({ history: () => new Promise(resolve => { release = () => resolve({ previously_completed: true }); }) });
  const state = await f.prepare();
  const pending = f.hint(state);
  await f.settle();
  state.match = { status: 'ok', animeId: 102, exact: true };
  release();
  await pending;
  assert.equal(f.messages.some(message => message.type === 'anireko-resume-hint'), false);
});

test('the finished mark is not saved with the tab and needs a verified session', async () => {
  const f = fixture();
  const state = f.open(1);
  await f.check(state);
  await f.settle();
  assert.equal(f.context.titleCompleted(state), true);
  assert.equal(f.context.titleCompleted(structuredClone(state)), false, 'a restored tab state carries no mark');
  vm.runInContext('sessionInfoCache = null', f.context);
  assert.equal(f.context.titleCompleted(state), false);
});

test('turning sync off removes the check from the icon', async () => {
  const f = fixture();
  await f.check(f.open(1));
  await f.settle();
  assert.equal(f.icons.at(-1), 'recognized:completed');
  const reply = await f.context.handlePopupRequest({ type: 'popup-update-preferences', operation: 'disable-sync',
    expectedRevision: vm.runInContext('localWriteRevision', f.context) });
  assert.equal(reply.ok, true);
  await f.settle();
  assert.equal(f.icons.at(-1), 'recognized:idle');
});

test('a slow answer does not replace a newer snapshot saved meanwhile', async () => {
  let release;
  const f = fixture({ history: () => new Promise(resolve => { release = () => resolve({ previously_completed: false }); }) });
  const state = f.open(1);
  const pending = f.check(state);
  await f.settle();
  await f.context.savePopupHistory(f.context.captureLocalWrite(), 18, 101, snapshot(18, 101, { previously_completed: true }));
  release();
  await pending;
  await f.settle();
  assert.equal(f.local.data['popup-history:18:101'].snapshot.previously_completed, true);
  assert.equal(f.icons.at(-1), 'recognized:completed');
});

test('navigation in another tab does not lose the answer for this page', async () => {
  let release;
  const f = fixture({ history: () => new Promise(resolve => { release = () => resolve({ previously_completed: true }); }) });
  const pending = f.check(f.open(1));
  await f.settle();
  f.context.invalidateWatchController();
  release();
  await pending;
  await f.settle();
  assert.equal(f.icons.at(-1), 'recognized:completed');
});

test('a state change during a slow setIcon is drawn last', async () => {
  const f = fixture();
  const state = f.open(1);
  await f.settle();
  let release;
  f.setIcon = () => new Promise(resolve => { release = resolve; });
  const first = f.context.updateActionIcon(1, { ...state, player: { playing: true } });
  await f.settle();
  const second = f.context.updateActionIcon(1, state);
  f.setIcon = async () => {};
  release();
  await Promise.all([first, second]);
  assert.deepEqual(f.icons, ['recognized:idle', 'recognized:playing', 'recognized:idle']);
});

test('the owner of a finished hint is saved before the hint is shown', async () => {
  const f = hintFixture();
  const state = await f.prepare();
  await f.hint(state);
  assert.ok(f.messages.some(message => message.type === 'anireko-resume-hint'));
  const stored = await f.context.chrome.storage.session.get('tab:1');
  assert.equal(stored['tab:1'].resumeAtOpen.finishedUserId, 18);
});

test('sync off clears the icon of a tab that a restarted worker has not touched', async () => {
  const f = fixture();
  await f.context.chrome.storage.session.set({ 'tab:7': { tabId: 7, navigationToken: 'old', recognition: { title: 'Title' },
    match: { status: 'ok', animeId: 101, exact: true } } });
  const drawn = [];
  f.context.chrome.action.setIcon = async value => { drawn.push([value.tabId, value.imageData[16]]); };
  await f.context.handlePopupRequest({ type: 'popup-update-preferences', operation: 'disable-sync',
    expectedRevision: vm.runInContext('localWriteRevision', f.context) });
  await f.settle();
  assert.deepEqual(drawn, [[7, 'recognized:idle']]);
});

test('the first session check of a restarted worker does not draw an idle icon first', async () => {
  const f = fixture();
  const state = f.open(1);
  await f.settle();
  f.icons.length = 0;
  vm.runInContext('actionIconRenderKeyByTab.clear()', f.context);
  await f.check(state);
  await f.settle();
  assert.deepEqual(f.icons, ['recognized:completed']);
});

test('a snapshot saved during the last storage read is not overwritten', async () => {
  const f = fixture({ history: () => ({ previously_completed: false }) });
  const state = f.open(1);
  const get = f.local.get;
  let reads = 0;
  f.local.get = async keys => {
    const value = await get(keys);
    if (keys === 'popup-history:18:101' && ++reads === 2) {
      await f.context.savePopupHistory(f.context.captureLocalWrite(), 18, 101, snapshot(18, 101, { previously_completed: true }));
    }
    return value;
  };
  await f.check(state);
  await f.settle();
  assert.equal(f.local.data['popup-history:18:101'].snapshot.previously_completed, true);
  assert.equal(f.icons.at(-1), 'recognized:completed');
});

test('an answer after the hint deadline does not turn the hint green without a saved owner', async () => {
  let release;
  const f = hintFixture({ history: () => new Promise(resolve => { release = () => resolve({ previously_completed: true }); }) });
  const state = await f.prepare();
  const send = f.context.chrome.tabs.sendMessage;
  f.context.chrome.tabs.sendMessage = async (id, message) => {
    if (message.type === 'anireko-detector-status') { release(); await f.settle(); }
    return send(id, message);
  };
  await f.hint(state);
  const shown = f.messages.find(message => message.type === 'anireko-resume-hint');
  assert.equal(f.context.titleCompleted(state), true, 'the answer arrived during the detector round trip');
  assert.equal(shown.finished, null);
  assert.equal(shown.userId, null);
  assert.equal(shown.position, 93);
});

test('a restarted worker clears untouched icons only when another account signed in', async () => {
  for (const [previousUser, expected] of [[18, []], [19, [[7, 'recognized:idle']]]]) {
    const f = fixture();
    const drawn = [];
    const session = f.context.chrome.storage.session;
    await session.set({
      // Expired: the worker has to ask who is signed in.
      'popup-session-info-v1': { fetchedAt: Date.now() - 11 * 60_000, user: { id: previousUser, name: 'User' } },
      'tab:7': { tabId: 7, navigationToken: 'old', recognition: { title: 'Title' },
        match: { status: 'ok', animeId: 101, exact: true } },
    });
    f.context.chrome.action.setIcon = async value => { drawn.push([value.tabId, value.imageData[16]]); };
    await f.context.currentSessionInfo();
    await f.settle();
    assert.deepEqual(drawn, expected);
    assert.equal(session.data['popup-session-info-v1'].user.id, 18);
  }
});

test('an old cached snapshot does not replace the icon of a snapshot saved during the read', async () => {
  for (const startedBeforeRead of [false, true]) {
    const f = fixture();
    const save = () => f.context.savePopupHistory(f.context.captureLocalWrite(), 18, 101,
      snapshot(18, 101, { previously_completed: true }));
    await f.local.set({ 'popup-history:18:101': { fetchedAt: Date.now() - 1000,
      snapshot: snapshot(18, 101, { previously_completed: false }) } });
    const state = f.open(1);
    const { get, set } = f.local;
    f.local.set = async items => { await f.settle(); return set(items); };
    let reads = 0;
    f.local.get = async keys => {
      const value = await get(keys);
      if (keys === 'popup-history:18:101' && ++reads === 1 && !startedBeforeRead) await save();
      return value;
    };
    const saving = startedBeforeRead ? save() : null;
    await f.check(state);
    await saving;
    await f.settle();
    assert.equal(f.historyReads, 0);
    assert.equal(f.icons.at(-1), 'recognized:completed');
  }
});
