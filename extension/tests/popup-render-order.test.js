const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');
const { webcrypto } = require('node:crypto');
require('../lib/activity.js');
require('../lib/list-marks.js');
require('../lib/page-report.js');
const activity = globalThis.AniRekoActivity;

const popupPath = process.env.ANIREKO_POPUP_SOURCE || path.join(__dirname, '..', 'popup.js');
const source = fs.readFileSync(popupPath, 'utf8');
const tick = () => new Promise(resolve => setImmediate(resolve));
function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}
function popup({ account, projection, syncReply, confirm = () => false, staleDocument = false, tasteUser = 18, tasteAnime = 1, tasteStatus = 'ok', tastePercent = 87, cooldownAt = 0,
  recognitionTitle = 'Current anime', catalogTitle = 'Current anime', year = null, manual = false,
  cachedBulk = null, bulkReply = { ok: true, payload: { progress_all: {} } },
  consentState = { version: 1, acceptedAt: 1 }, startScreen = { version: 1 }, detectorReply = null,
  preferenceReply = null, privacyRead = null, playing = false, resumeAtOpen = null,
  runtimeRevision = () => 'initial', popupSession = null, pageUrl = 'https://example.test/anime',
  statePatch = {}, sentReports = [], reportReply = null, searchReply = null, timers = [],
  reloadTab = () => {}, closePopup = () => {} } = {}) {
  const elements = new Map();
  function element(id) {
    const node = { textContent: '', hidden: ['resume', 'resume-label', 'watch-cycle-card', 'taste-match'].includes(id),
      disabled: id === 'auto-mark', checked: false, dataset: {}, style: {}, children: [], events: {},
      classList: { add() {}, remove() {}, toggle() {} }, attributes: {}, setAttribute(key, value) { this.attributes[key] = value; },
      append(...children) { this.children.push(...children); },
      replaceChildren(...children) { this.children = children; },
      addEventListener(type, listener) { this.events[type] = listener; },
      querySelector() { return element(); }, querySelectorAll() { return []; } };
    return node;
  }
  const get = id => {
    if (!elements.has(id)) elements.set(id, element(id));
    return elements.get(id);
  };
  const state = { navigationToken: staleDocument ? 'old' : 'current', pageUrl,
    recognition: { title: recognitionTitle, episode: 3 },
    match: { status: 'ok', exact: true, manual, animeId: 1, title: catalogTitle, year, slug: 'current-anime' },
    taste: { status: tasteStatus, userKey: 'user:' + tasteUser, animeId: tasteAnime, percent: tastePercent, labelKey: 'likely' },
    resumeAtOpen,
    player: { player: 'html5', playbackStarted: true, playing, currentTime: 100,
      duration: 1000, episode: 3, progress: .1 }, ...statePatch };
  const calls = [];
  let popupReloads = 0;
  let videoReloads = 0;
  const sessionListeners = [];
  const stored = { 'privacy-consent': consentState, 'start-screen': startScreen, 'auto-mark': true,
    'sync-account': { id: 18 }, 'resume-bulk': cachedBulk, 'resume-sync-at': cooldownAt, 'watch-history': { records: {
      'current anime::3': { animeId: 1, episode: 3, position: 60, lastWatchedAt: 1 },
    }, days: {} } };
  const sessionValues = popupSession ?? new Map();
  const context = vm.createContext({
    URLSearchParams, navigator: { language: 'en' }, location: { search: '?tabId=1', reload() { popupReloads++; } },
    crypto: popupSession ? webcrypto : undefined, TextEncoder,
    sessionStorage: {
      getItem: key => sessionValues.get(key) ?? null,
      setItem: (key, value) => sessionValues.set(key, value),
      removeItem: key => sessionValues.delete(key),
    },
    window: { close: closePopup }, confirm,
    setTimeout: (callback, delay) => { timers.push({ callback, delay }); if (delay === 100) queueMicrotask(callback); return timers.length; },
    clearTimeout() {}, AniRekoPageReport: globalThis.AniRekoPageReport,
    AniRekoActivity: { ...activity, calendar: () => [], accountDays: () => ({}) },
    AniRekoListMarks: globalThis.AniRekoListMarks,
    document: { documentElement: {}, querySelectorAll: () => [], getElementById: get, createElement: element },
    chrome: {
      i18n: { getMessage: (key, value) => key + (value === undefined ? '' : ':' + value), getUILanguage: () => 'en' },
      tabs: { get: async () => ({ id: 1, url: state.pageUrl }), reload: async id => { videoReloads++; await reloadTab(id); },
        sendMessage: async () => detectorReply ? detectorReply() : ({ ok: true, documentUrl: state.pageUrl, documentToken: 'current' }) },
      storage: { local: { get: async keys => {
        const snapshot = structuredClone(stored);
        return keys === 'privacy-consent' && privacyRead ? privacyRead(snapshot) : snapshot;
      } },
        session: { get: async () => ({ 'tab:1': state, 'page-reports-sent': sentReports }) },
        onChanged: { addListener(listener) { sessionListeners.push(listener); } } },
      runtime: { sendMessage: async message => {
        calls.push(message);
        if (message.type === 'popup-runtime-info') {
          const revision = runtimeRevision();
          return revision ? { ok: true, payload: { siteBase: 'https://anireko.com', localWriteRevision: revision } }
            : { ok: false, status: 503 };
        }
        if (message.type === 'popup-report-page' && reportReply) return reportReply(message);
        if (message.type === 'popup-search-anime' && searchReply) return searchReply(message);
        if (message.type === 'popup-session-info') return typeof account === 'function' ? account() : account;
        if (message.type === 'popup-watch-history') return typeof projection === 'function' ? projection() : projection;
        if (message.type === 'popup-sync-current') return typeof syncReply === 'function' ? syncReply(message) : syncReply;
        if (message.type === 'popup-progress-all') return typeof bulkReply === 'function' ? bulkReply() : bulkReply;
        if (message.type === 'popup-update-preferences' && message.operation === 'mark-resume-sync') {
          return { ok: true, payload: { localWriteRevision: 'initial' } };
        }
        if (message.type === 'popup-update-preferences' && preferenceReply) return preferenceReply(message);
        throw new Error('unexpected request ' + message.type);
      } },
    },
  });
  const done = vm.runInContext(source, context);
  return { get, calls, done, popupReloads: () => popupReloads, videoReloads: () => videoReloads, publishLocal(changes) {
    for (const [key, change] of Object.entries(changes)) {
      if (change.newValue === undefined) delete stored[key]; else stored[key] = structuredClone(change.newValue);
    }
    for (const listener of sessionListeners) listener(changes, 'local');
  }, publishSession(changes) {
    for (const listener of sessionListeners) listener(changes, 'session');
  }, publishState(fields) {
    this.publishSession({ 'tab:1': { newValue: { ...state, ...fields } } });
  }, publishPlayer(fields) {
    for (const listener of sessionListeners) listener({ 'tab:1': { newValue: { ...state, player: { ...state.player, ...fields } } } }, 'session');
  }, publishProgress(progress) {
    this.publishPlayer({ progress });
  } };
}

test('actual popup puts catalog year in metadata and retains only meaningful catalog copy below action', async () => {
  for (const [options, expected, year] of [
    [{}, '', ''],
    [{ year: 2024, manual: true }, 'manualMatchMark', '2024'],
    [{ catalogTitle: 'Current anime 2', year: 2024 }, 'catalogPrefix Current anime 2', '2024'],
    [{ catalogTitle: 'current anime' }, 'catalogPrefix current anime', ''],
    [{ year: 0 }, '', ''],
    [{ year: '2024' }, '', ''],
  ]) {
    const ui = popup({ account: authorized(18), projection: history(true), ...options });
    await ui.done; await tick();
    assert.equal(ui.get('anireko-match').textContent, expected);
    assert.equal(ui.get('anime-year').textContent, year);
    assert.equal(ui.get('anime-year').hidden, !year);
    assert.equal(ui.get('anime-year-separator').hidden, !year);
  }
});
const authorized = id => ({ ok: true, payload: {
  success: true, user: { id, name: 'TestUser' }, localWriteRevision: 'fresh' } });
const history = adopted => ({ ok: true, payload: {
  snapshot: { history_adopted: adopted, requested_anime_id: 1, readiness: 'ready',
    origins: [], foreground: { cycle_id: null } }, actions: [] } });

test('disconnected popup reloads the tab only on click without prompting and closes on success', async () => {
  const reload = deferred();
  const events = [];
  const ui = popup({
    detectorReply: () => ({ ok: false }),
    confirm: () => assert.fail('reload must not ask for confirmation'),
    reloadTab: id => { events.push(['reload', id]); return reload.promise; },
    closePopup: () => events.push(['close']),
  });
  await ui.done;
  assert.equal(ui.get('page-recovery').hidden, false);
  assert.deepEqual(events, []);

  const click = ui.get('reload-page').events.click();
  try {
    assert.deepEqual(events, [['reload', 1]]);
  } finally {
    reload.resolve();
    await click;
  }
  assert.deepEqual(events, [['reload', 1], ['close']]);
});

test('disconnected popup ignores a second click during reload and can retry after failure', async () => {
  const firstReload = deferred();
  let attempts = 0;
  let closed = false;
  const ui = popup({
    detectorReply: () => ({ ok: false }),
    reloadTab: async () => {
      if (++attempts === 1) {
        await firstReload.promise;
        throw new Error('test reload failure');
      }
    },
    closePopup: () => { closed = true; },
  });
  await ui.done;
  assert.equal(ui.videoReloads(), 0);

  const button = ui.get('reload-page');
  const click = button.events.click();
  const doubleClick = button.events.click();
  try {
    assert.equal(ui.videoReloads(), 1);
    assert.equal(button.disabled, true);
    assert.equal(closed, false);
  } finally {
    firstReload.resolve();
    await Promise.all([click, doubleClick]);
  }

  assert.equal(ui.videoReloads(), 1);
  assert.equal(button.disabled, false);
  assert.equal(ui.get('page-recovery-detail').textContent, 'reloadPageFailed');
  assert.equal(closed, false);

  await button.events.click();
  assert.equal(ui.videoReloads(), 2);
  assert.equal(closed, true);
});

test('player refresh restores settings once after the current account and route are confirmed', async () => {
  const popupSession = new Map();
  const account = authorized(18);
  const initial = popup({ account, projection: history(true), popupSession });
  await initial.done;
  initial.get('settings-toggle').events.click();
  initial.publishPlayer({ playing: true });
  assert.equal(initial.popupReloads(), 1);
  const [entry] = popupSession;
  assert.ok(entry, 'the refresh uses the account revision returned after startup');
  assert.doesNotMatch(entry[1], /example\.test/);

  const requested = deferred();
  const session = deferred();
  const refreshed = popup({ account: () => { requested.resolve(); return session.promise; },
    projection: history(true), popupSession, playing: true });
  await requested.promise;
  assert.equal(popupSession.size, 0, 'consume the marker before account I/O completes');
  assert.equal(refreshed.get('settings-toggle').attributes['aria-expanded'], 'false');
  session.resolve(account);
  await refreshed.done;
  assert.equal(refreshed.get('settings-toggle').attributes['aria-expanded'], 'true');

  for (const options of [
    { popupSession },
    { popupSession: new Map([[entry[0], JSON.stringify({ ...JSON.parse(entry[1]), at: 0 })]]) },
    { popupSession: new Map([entry]), staleDocument: true },
    { popupSession: new Map([entry]), pageUrl: 'https://example.test/other-anime' },
    { popupSession: new Map([entry]), account: { ok: true, payload: {
      ...account.payload, user: { id: 19 }, localWriteRevision: 'changed-account',
    } } },
  ]) {
    const reopened = popup({ account, projection: history(true), ...options });
    await reopened.done;
    assert.equal(reopened.get('settings-toggle').attributes['aria-expanded'], 'false');
  }
});

test('changing detailed statistics keeps the settings open', async () => {
  const popupSession = new Map();
  const options = { account: authorized(18), projection: history(true), popupSession };
  const ui = popup({ ...options, preferenceReply: async () => ({ ok: true, payload: { localWriteRevision: 'fresh' } }) });
  await ui.done;
  ui.get('settings-toggle').events.click();
  await ui.get('diagnostics-setting').events.change();
  assert.equal(ui.popupReloads(), 1);
  const reloaded = popup(options);
  await reloaded.done;
  assert.equal(reloaded.get('settings-toggle').attributes['aria-expanded'], 'true');
});

test('the player report appears in an open popup 15 seconds after the press', async () => {
  const pageUrl = 'https://example.test/anime';
  const timers = [];
  const statePatch = { player: { player: 'iframe-shell' }, players: {}, playerInteractionPageUrl: pageUrl, playerInteractionAt: Date.now() - 5000 };
  const ui = popup({ account: { ok: false, status: 401 }, statePatch, timers });
  await ui.done;
  assert.equal(ui.get('player-report').hidden, true);
  const wait = timers.find(timer => timer.delay > 1000);
  assert.ok(wait.delay > 9000 && wait.delay <= 10000);
  statePatch.playerInteractionAt = 0;
  const later = popup({ account: { ok: false, status: 401 }, statePatch: { ...statePatch, playerInteractionAt: Date.now() - 15000 } });
  await later.done;
  assert.equal(later.get('player-report').hidden, false);
});

test('a press that comes to an open popup starts the wait for the player report', async () => {
  const timers = [];
  const ui = popup({ account: { ok: false, status: 401 }, timers, statePatch: { player: { player: 'iframe-shell' }, players: {} } });
  await ui.done;
  assert.equal(timers.some(timer => timer.delay > 1000), false);
  const press = { playerInteractionPageUrl: 'https://example.test/anime', playerInteractionAt: Date.now() };
  ui.publishState(press);
  assert.equal(ui.popupReloads(), 0);
  assert.equal(ui.get('player-report').hidden, true);
  const wait = timers.find(timer => timer.delay > 1000);
  assert.ok(wait.delay > 14000 && wait.delay <= 15000);
  ui.publishState({ ...press, playerInteractionAt: Date.now() - 15000 });
  assert.equal(ui.get('player-report').hidden, false);
});

test('a reopened popup learns that the earlier sending has finished', async () => {
  const ui = popup({ account: { ok: false, status: 401 }, statePatch: { player: null, players: {} } });
  await ui.done;
  const button = ui.get('report-player-miss');
  ui.publishSession({ 'page-reports-sent': { newValue: ['player_missing:https://example.test/other'] } });
  assert.equal(button.disabled, false);
  ui.publishSession({ 'page-reports-sent': { newValue: ['player_missing:https://example.test/anime'] } });
  assert.equal(button.disabled, true);
  assert.equal(button.textContent, 'reportAlreadySent');
});

test('a press that fails after the page was confirmed as sent stays sent', async () => {
  const reply = deferred();
  const ui = popup({ account: { ok: false, status: 401 }, statePatch: { player: null, players: {} }, reportReply: () => reply.promise });
  await ui.done;
  const button = ui.get('report-player-miss');
  const press = button.events.click();
  ui.publishSession({ 'page-reports-sent': { newValue: ['player_missing:https://example.test/anime'] } });
  assert.equal(button.textContent, 'sending');
  reply.resolve({ ok: false, status: 500 });
  await press;
  assert.equal(button.disabled, true);
  assert.equal(button.textContent, 'reportAlreadySent');
});

test('the popup that sent a report keeps its thanks', async () => {
  const ui = popup({ account: { ok: false, status: 401 }, statePatch: { player: null, players: {} },
    reportReply: async () => ({ ok: true, payload: { duplicate: false } }) });
  await ui.done;
  await ui.get('report-player-miss').events.click();
  ui.publishSession({ 'page-reports-sent': { newValue: ['player_missing:https://example.test/anime'] } });
  assert.equal(ui.get('report-player-miss').textContent, 'reportSent');
});

test('a name the catalog does not know can be reported after a manual search', async () => {
  const account = { ok: false, status: 401 };
  const candidate = { animeId: 7, title: 'Another anime' };
  for (const [status, reply, shown] of [
    ['none', { ok: true, payload: { candidates: [] } }, true],
    ['none', { ok: true, payload: { candidates: [candidate] } }, true],
    ['none', { ok: false, status: 500 }, false],
    ['ambiguous', { ok: true, payload: { candidates: [] } }, false],
  ]) {
    const ui = popup({ account, searchReply: async () => reply,
      statePatch: { probe: { videos: 0 }, player: null, players: {}, match: { status } } });
    await ui.done;
    assert.equal(ui.get('not-found-report').hidden, true, 'the search comes first');
    assert.equal(ui.get('player-report').hidden, status === 'none', status);
    ui.get('match-search-query').value = 'Typed name';
    await ui.get('match-search').events.submit({ preventDefault() {} });
    assert.equal(ui.get('not-found-report').hidden, !shown, status);
  }
});

test('an address that cannot be reported has no report button', async () => {
  const ui = popup({ account: { ok: false, status: 401 }, statePatch: { player: null, players: {} }, pageUrl: 'http://localhost/anime' });
  await ui.done;
  assert.equal(ui.get('player-report').hidden, true);
});

test('a report button tells the true outcome and remembers a sent page', async () => {
  const statePatch = { player: null, players: {} };
  const account = { ok: false, status: 401 };
  for (const [status, text] of [[429, 'reportTooManyDetail'], [409, 'reportPageChangedDetail'], [500, 'reportFailedDetail']]) {
    const ui = popup({ account, statePatch, reportReply: async () => ({ ok: false, status }) });
    await ui.done;
    await ui.get('report-player-miss').events.click();
    assert.equal(ui.get('report-player-miss-detail').textContent, text);
    assert.equal(ui.get('report-player-miss').disabled, false);
  }
  const again = popup({ account, statePatch, sentReports: ['player_missing:https://example.test/anime'] });
  await again.done;
  assert.equal(again.get('report-player-miss').disabled, true);
  assert.equal(again.get('report-player-miss').textContent, 'reportAlreadySent');
  assert.notEqual(again.get('report-anime-miss').textContent, 'reportAlreadySent');
});

test('diagnostics remains optional and available after onboarding even for a guest', async () => {
  const html = fs.readFileSync(path.join(__dirname, '../popup.html'), 'utf8');
  assert.ok(html.indexOf('id="automark"') < html.indexOf('id="diagnostics-option"'));
  assert.ok(html.indexOf('id="diagnostics-option"') < html.indexOf('class="privacy-controls"'));
  const ui = popup({ account: { ok: false, status: 401 }, preferenceReply: async () => ({ ok: true,
    payload: { localWriteRevision: 'after-setting' } }) });
  await ui.done; await tick();
  assert.equal(ui.get('privacy-disclosure').hidden, true);
  assert.equal(ui.get('diagnostics-option').hidden, false);
  assert.equal(ui.get('diagnostics-setting').checked, false);
  assert.equal(ui.get('diagnostics-setting').disabled, false);
  assert.equal(ui.get('auto-mark').disabled, true);
  ui.get('diagnostics-setting').checked = true;
  await ui.get('diagnostics-setting').events.change();
  const requests = ui.calls.filter(call => call.type === 'popup-update-preferences');
  assert.equal(requests.length, 1);
  assert.equal(requests[0].operation, 'set-diagnostics');
  assert.equal(requests[0].diagnostics, true);
  assert.equal(ui.popupReloads(), 1);
  assert.equal(ui.videoReloads(), 0, 'changing diagnostics must not interrupt the watched page');
});

test('diagnostics RPC failure shows actual saved choice without automatic retry or false OFF', async () => {
  for (const committed of [false, true]) {
    let ui;
    ui = popup({ account: { ok: false, status: 401 }, preferenceReply: async () => {
      if (committed) ui.publishLocal({ 'privacy-consent': { newValue: { version: 1, acceptedAt: 1, diagnostics: true } } });
      throw new Error('port_closed');
    } });
    await ui.done; await tick();
    ui.get('diagnostics-setting').checked = true;
    await ui.get('diagnostics-setting').events.change();
    assert.equal(ui.get('diagnostics-setting').checked, committed);
    assert.equal(ui.get('diagnostics-setting-error').hidden, false);
    assert.equal(ui.popupReloads(), 0);
    assert.equal(ui.calls.filter(call => call.type === 'popup-update-preferences').length, 1);
  }
});

test('late initial diagnostics read cannot overwrite a newer preference event', async () => {
  const held = deferred();
  let snapshot;
  const ui = popup({ account: { ok: false, status: 401 }, privacyRead: value => { snapshot = value; return held.promise; } });
  await ui.done; await tick();
  ui.publishLocal({ 'privacy-consent': { newValue: { version: 1, acceptedAt: 1, diagnostics: true } } });
  held.resolve(snapshot);
  await tick();
  assert.equal(ui.get('diagnostics-setting').checked, true);
  assert.equal(ui.get('diagnostics-option').hidden, false);
});

test('diagnostics cannot become preselected or available under declined/unsupported consent', async () => {
  for (const consent of [{ version: 1, declinedAt: 1, diagnostics: true }, { version: 0, acceptedAt: 1, diagnostics: true }]) {
    const ui = popup({ consentState: consent });
    await ui.done; await tick();
    assert.equal(ui.get('diagnostics-option').hidden, true);
    assert.equal(ui.get('privacy-disclosure').hidden, false);
  }
});

test('people who turned AniReko on earlier see the new first screen once and keep their choice', async () => {
  const consentState = { version: 1, acceptedAt: 1, diagnostics: false };
  const saved = async () => ({ ok: true, payload: { localWriteRevision: 'next' } });
  const ui = popup({ consentState, startScreen: null, account: authorized(18), projection: history(true), preferenceReply: saved });
  await ui.done; await tick();
  assert.equal(ui.get('privacy-disclosure').hidden, false);
  const operations = () => ui.calls.filter(call => call.type === 'popup-update-preferences').map(call => call.operation);
  assert.deepEqual(operations(), ['start-screen-shown'], 'showing the screen changes no choice');
  ui.publishPlayer({ playing: true });
  assert.equal(ui.popupReloads(), 0, 'a playing video does not close the screen');
  await ui.get('privacy-accept').events.click();
  assert.deepEqual(operations(), ['start-screen-shown', 'accept-consent']);
  assert.equal(ui.calls.at(-1).diagnostics, true);
  assert.equal(ui.popupReloads(), 1);
  assert.equal(ui.videoReloads(), 0, 'the watched page is not reloaded');

  const later = popup({ consentState, account: authorized(18), projection: history(true) });
  await later.done; await tick();
  assert.equal(later.get('privacy-disclosure').hidden, true);
});

test('a new person turns on recognition and statistics with one button', async () => {
  const ui = popup({ consentState: null, startScreen: null,
    preferenceReply: async () => ({ ok: true, payload: { localWriteRevision: 'next' } }) });
  await ui.done; await tick();
  assert.equal(ui.get('privacy-disclosure').hidden, false);
  await ui.get('privacy-accept').events.click();
  const [request, ...rest] = ui.calls.filter(call => call.type === 'popup-update-preferences');
  assert.equal(rest.length, 0);
  assert.equal(request.operation, 'accept-consent');
  assert.equal(request.diagnostics, true);
  assert.equal(ui.videoReloads(), 1);
});

test('pending account read cannot reactivate cached account data after preference revocation', async () => {
  for (const change of [
    { 'auto-mark': { newValue: false } },
    { 'privacy-consent': { newValue: { version: 1, declinedAt: 1 } } },
    { 'sync-account': { newValue: { id: 99 } } },
  ]) {
    const gate = deferred();
    const ui = popup({ account: gate.promise, projection: history(false),
      cachedBulk: { userId: 18, byAnime: { 1: { position_sec: 700 } }, fetchedAt: Date.now() },
      bulkReply: { ok: false, status: 503 } });
    await tick();
    ui.publishLocal(change);
    gate.resolve(authorized(18));
    await ui.done; await tick();
    assert.equal(ui.get('watch-cycle-card').hidden, true);
    assert.equal(ui.get('resume').textContent.includes('11:40'), false, 'rejected remote endpoint stays hidden; local fallback is allowed');
    assert.ok(!ui.calls.some(call => call.type === 'popup-progress-all'), 'no newly authorized bulk read after opt-out');
  }
});

test('preference revocation hides rendered account cards and fences held cycle response', async () => {
  const gate = deferred();
  const ui = popup({ account: authorized(18), projection: gate.promise });
  await tick();
  ui.publishLocal({ 'auto-mark': { newValue: false } });
  gate.resolve(currentCycleHistory());
  await ui.done; await tick();
  assert.equal(ui.get('watch-cycle-card').hidden, true);
  assert.equal(ui.get('resume').textContent.includes('22:51'), false, 'late cycle endpoint is not rendered as local fallback');
  assert.equal(ui.get('resume-sync').disabled, true);
  assert.equal(ui.get('watch-current').textContent, '', 'late account response is not published');
});

test('turning sync off during playback restores the browser resume point and leaves the toggle available', async () => {
  let revision = 'initial';
  let closedBarrier = false;
  const ui = popup({ account: authorized(18), projection: currentCycleHistory(), playing: true,
    resumeAtOpen: { navigationToken: 'current', animeId: 1, position: 1371, episode: 1, userId: 18 },
    runtimeRevision: () => {
      if (!closedBarrier) return revision;
      closedBarrier = false;
      return null;
    },
    preferenceReply: message => ({
      ok: message.expectedRevision === revision,
      payload: { localWriteRevision: revision },
    }) });
  await ui.done;
  await tick();
  revision = 'after-external-disable';
  closedBarrier = true;
  ui.publishLocal({ 'auto-mark': { oldValue: true, newValue: false } });
  await tick();
  assert.equal(ui.get('auto-mark').disabled, false);
  assert.equal(ui.get('auto-mark').checked, false);
  assert.equal(ui.get('sync-status-text').textContent, 'syncStatusOff');
  assert.equal(ui.get('resume').textContent, 'episodeLabel:3 · 1:00');
  await ui.get('sync-status-action').events.click();
  assert.equal(ui.popupReloads(), 1);
});

test('preference change clears an already displayed account cycle and endpoint', async () => {
  const ui = popup({ account: authorized(18), projection: currentCycleHistory() });
  await ui.done; await tick();
  assert.equal(ui.get('resume').hidden, false);
  assert.ok(ui.get('resume').textContent.includes('22:51'));
  ui.publishLocal({ 'sync-account': { newValue: { id: 99 } } });
  assert.equal(ui.get('watch-cycle-card').hidden, true);
  assert.equal(ui.get('resume').hidden, true);
  assert.equal(ui.get('resume').textContent, '');
  assert.equal(ui.get('resume-sync').disabled, true);
});

test('declined consent at popup startup dominates every cached account reader', async () => {
  const ui = popup({ consentState: { version: 1, declinedAt: 1 }, account: authorized(18),
    projection: history(false), cachedBulk: { userId: 18, fetchedAt: Date.now(), byAnime: { 1: { position_sec: 700 } } } });
  await ui.done; await tick();
  assert.ok(!ui.calls.some(call => ['popup-session-info', 'popup-progress-all', 'popup-watch-history'].includes(call.type)));
  assert.equal(ui.get('resume').hidden, true);
  assert.equal(ui.get('watch-cycle-card').hidden, true);
});

test('preference revocation during detector startup is reconciled before cached account publication', async () => {
  for (const change of [
    { 'auto-mark': { newValue: false } },
    { 'privacy-consent': { newValue: { version: 1, declinedAt: 1 } } },
    { 'sync-account': { newValue: { id: 99 } } },
  ]) {
    const gate = deferred();
    const ui = popup({ detectorReply: () => gate.promise, account: authorized(18), projection: history(false),
      cachedBulk: { userId: 18, fetchedAt: Date.now(), byAnime: { 1: { episode: 7, position_sec: 700, voice: 'Remote-only' } } },
      bulkReply: { ok: false, status: 503 } });
    await tick();
    ui.publishLocal(change);
    gate.resolve({ ok: true, documentUrl: 'https://example.test/anime', documentToken: 'current' });
    await ui.done; await tick();
    assert.ok(!ui.calls.some(call => call.type === 'popup-progress-all'));
    assert.equal(ui.get('resume').textContent.includes('Remote-only'), false);
    assert.equal(ui.get('watch-cycle-card').hidden, true);
  }
});
function localVisible(ui) {
  assert.equal(ui.get('anime-check-detail').textContent, 'Current anime');
  assert.equal(ui.get('progress').attributes['aria-valuenow'], '10.0');
  assert.equal(ui.get('episode').textContent, 'episodeLabel:3');
  assert.equal(ui.get('playback-row').title, 'html5');
  assert.equal(ui.get('status').textContent, 'statusPaused');
  assert.equal(ui.get('stats-card').hidden, false);
  assert.equal(ui.get('today-time').textContent, 'activityUnknown');
}

test('actual popup renders local details before pending fresh account and keeps account actions disabled', async () => {
  const gate = deferred();
  const ui = popup({ account: gate.promise, projection: history(true) });
  try {
    await tick();
    assert.ok(ui.calls.some(call => call.type === 'popup-session-info'));
    localVisible(ui);
    assert.equal(ui.get('auto-mark').disabled, true);
    assert.equal(ui.get('resume-sync').disabled, true);
    assert.equal(ui.get('resume').hidden, false);
    assert.ok(ui.calls.every(call => !/command|retry|sync-current|update-preferences/.test(call.type)));
  } finally { gate.resolve(authorized(18)); await ui.done; await tick(); }
});

test('actual popup shows local resume while adopted history loads and then applies its projection', async () => {
  const gate = deferred();
  const ui = popup({ account: authorized(18), projection: gate.promise });
  try {
    await tick();
    assert.ok(ui.calls.some(call => call.type === 'popup-watch-history'));
    localVisible(ui);
    assert.equal(ui.get('resume').hidden, false);
    assert.ok(ui.calls.filter(call => call.type === 'popup-progress-all').every(call => call.purpose === 'activity'),
      'calendar reads must not become a legacy resume fallback');
  } finally { gate.resolve(history(true)); await ui.done; await tick(); }
  assert.equal(ui.get('resume').textContent, 'episodeLabel:3 · 1:00');
  assert.match(ui.get('resume').children.at(-1).textContent, /resumeLocalOnly/);
});

test('fresh changed account, guest and offline keep local details', async () => {
  for (const account of [authorized(953), { ok: false, status: 401, payload: { localWriteRevision: 'guest' } },
    () => Promise.reject(new Error('offline'))]) {
    const ui = popup({ account, projection: history(true) });
    await ui.done; await tick();
    localVisible(ui);
    assert.ok(!ui.calls.some(call => call.type === 'popup-watch-history'));
    assert.equal(ui.get('resume-sync').disabled, true);
  }
});

test('local-first rendering still rejects the stale native detector document before account reads', async () => {
  const ui = popup({ account: authorized(18), projection: history(true), staleDocument: true });
  await ui.done;
  assert.notEqual(ui.get('anime-check-detail').textContent, 'Current anime');
  assert.equal(ui.get('progress').attributes['aria-valuenow'], undefined);
  assert.ok(!ui.calls.some(call => call.type === 'popup-session-info'));
});

test('shows a recommendation only with a valid percentage for the current account and anime', async () => {
  const ui = popup({ account: authorized(18), projection: history(true), tastePercent: 0 });
  await ui.done;
  assert.equal(ui.get('taste-match').hidden, false);
  assert.equal(ui.get('taste-match').children[0].textContent, '0%');

  for (const taste of [
    { tasteStatus: 'no-data' }, { tasteStatus: 'guest' }, { tastePercent: null },
    { tasteUser: 953 }, { tasteAnime: 2 },
  ]) {
    const hidden = popup({ account: authorized(18), projection: history(true), ...taste });
    await hidden.done;
    assert.equal(hidden.get('taste-match').hidden, true);
    assert.deepEqual(hidden.get('taste-match').children, []);
  }
});

test('fresh matching account enables sync without cooldown', async () => {
  const ui = popup({ account: authorized(18), projection: history(true) });
  await ui.done; await tick();
  assert.equal(ui.get('resume-sync').disabled, false);
  assert.equal(ui.get('auto-mark').checked, true);
  assert.equal(ui.calls.find(call => call.type === 'popup-watch-history').expectedRevision, 'fresh');
  const cooldown = popup({ account: authorized(18), projection: history(true), cooldownAt: Date.now() });
  await cooldown.done; await tick();
  assert.equal(cooldown.get('resume-sync').disabled, true);
});

test('progress arriving while account is pending is not overwritten by the older opening snapshot', async () => {
  const gate = deferred();
  const ui = popup({ account: gate.promise, projection: history(true) });
  await tick();
  ui.publishProgress(.25);
  gate.resolve(authorized(18));
  await ui.done; await tick();
  assert.equal(ui.get('progress').attributes['aria-valuenow'], '25.0');
});

test('unknown or malformed adopted history keeps browser resume on opening', async () => {
  for (const adopted of [undefined, 'false']) {
    const ui = popup({ account: authorized(18), projection: history(adopted) });
    await ui.done; await tick();
    assert.equal(ui.get('resume').textContent, 'episodeLabel:3 · 1:00');
    assert.match(ui.get('resume').children.at(-1).textContent, /resumeLocalOnly/);
    assert.ok(ui.calls.filter(call => call.type === 'popup-progress-all').every(call => call.purpose === 'activity'),
      'unknown cycle history still cannot request legacy resume');
  }
});

function currentCycleHistory() {
  const current = { cycle_id: '33333333-3333-4333-8333-333333333333', status: 'active',
    kind: 'watching', tracked_start_ordinal: 1, episode: 1, position_sec: 1371,
    duration_sec: 1500, voice: 'Dream Cast' };
  return { ok: true, payload: { pending: false, actions: [], snapshot: {
    user_id: 18, requested_anime_id: 1, effective_anime_id: 1, history_adopted: true,
    readiness: 'ready', origins: [{ history_id: '22222222-2222-4222-8222-222222222222',
      anime_id: 1, state: { anime_id: 1, version: 3, current } }],
    foreground: { anime_id: 1, generation: 4, cycle_id: current.cycle_id },
    page: { has_more: false, next: null, origins_total: 1 }, cycles: [],
  } } };
}

test('popup reports independent import and live outcomes without repeating Sync', async () => {
  for (const [syncReply, label] of [
    [{ ok: true, payload: { progressSynced: true, legacyImport: { imported: true, failed: true } } }, 'syncFailed'],
    [{ ok: false, status: 409, payload: { error: 'conflict', legacyImport: { imported: true, failed: false } } }, 'watchSaveConflict'],
    [{ ok: true, status: 200, payload: { writeFailed: true, writeStatus: 409, legacyImport: { imported: true, failed: false } } }, 'syncFailed'],
    [{ ok: true, payload: { progressSynced: false, legacyImport: { imported: true, failed: false } } }, 'syncUpdated'],
  ]) {
    const ui = popup({ account: authorized(18), projection: currentCycleHistory(), syncReply });
    await ui.done; await tick();
    await ui.get('resume-sync').events.click();
    assert.equal(ui.get('resume-sync').textContent, label);
    assert.equal(ui.calls.filter(call => call.type === 'popup-sync-current').length, 1);
  }
});

test('a failed import still allows confirmation of the independent current Sync', async () => {
  for (const accepted of [true, false]) {
    let confirmations = 0;
    const ui = popup({
      account: authorized(18), projection: currentCycleHistory(),
      confirm: () => { confirmations++; return accepted; },
      syncReply: message => message.confirmLegacyHistory
        ? { ok: true, payload: { progressSynced: true } }
        : { ok: true, payload: { confirmationRequired: true, legacyImport: { imported: true, failed: true } } },
    });
    await ui.done; await tick();
    await ui.get('resume-sync').events.click();
    assert.equal(confirmations, 1);
    assert.deepEqual(ui.calls.filter(call => call.type === 'popup-sync-current').map(call => call.confirmLegacyHistory),
      accepted ? [undefined, true] : [undefined]);
    assert.equal(ui.get('resume-sync').textContent, 'syncFailed');
  }
});

test('full popup restores current resume after every no-write Sync terminal path by a fresh read', async () => {
  for (const syncReply of [
    { ok: true, payload: { progressSynced: false, statusSynced: false, writeFailed: false } },
    { ok: true, payload: { confirmationRequired: true, animeTitle: 'Current anime' } },
    { ok: true, payload: { writeFailed: true } },
    { ok: false, payload: { error: 'offline' } },
    () => Promise.reject(new Error('transport failed')),
  ]) {
    const ui = popup({ account: authorized(18), projection: currentCycleHistory(), syncReply });
    await ui.done; await tick();
    assert.equal(ui.get('resume').hidden, false);
    await ui.get('resume-sync').events.click();
    assert.equal(ui.get('resume').hidden, false, 'unchanged current cycle remains available');
    assert.equal(ui.get('resume').textContent, 'episodeLabel:1 · 22:51');
    assert.equal(ui.get('resume').children.at(-1).textContent, 'Dream Cast');
    assert.equal(ui.calls.filter(call => call.type === 'popup-watch-history').length, 2);
    assert.equal(ui.calls.filter(call => call.type === 'popup-sync-current').length, 1);
    assert.ok(!ui.calls.some(call => /command|retry/.test(call.type)));
  }
});

test('no-write Sync does not restore a stale cycle when its fresh read becomes pending or foreign', async () => {
  for (const mode of ['pending', 'foreign', 'offline']) {
    let reads = 0;
    const ui = popup({ account: authorized(18), syncReply: { ok: true, payload: {} },
      projection: () => {
        if (++reads === 1) return currentCycleHistory();
        if (mode === 'offline') return Promise.reject(new Error('offline'));
        const fresh = currentCycleHistory();
        if (mode === 'pending') fresh.payload.pending = true;
        if (mode === 'foreign') fresh.payload.snapshot.user_id = 953;
        return fresh;
      } });
    await ui.done; await tick();
    assert.equal(ui.get('resume').hidden, false);
    await ui.get('resume-sync').events.click();
    assert.equal(reads, 2, mode);
    assert.equal(ui.get('resume').textContent, 'episodeLabel:3 · 1:00', mode);
    assert.match(ui.get('resume').children.at(-1).textContent, /resumeLocalOnly/, mode);
  }
});

test('unavailable cycle history can display authorized cached account progress', async () => {
  const ui = popup({ account: authorized(18), projection: { ok: false, status: 503, payload: {
    cachedResumeProgress: { episode: 9, position_sec: 217, voice: 'AnimeVost', watched_at: new Date(Date.now() + 60_000).toISOString() },
  } } });
  await ui.done; await tick();
  assert.equal(ui.get('resume').textContent, 'episodeLabel:9 · 3:37');
  assert.match(ui.get('resume').children.at(-1).textContent, /AnimeVost/);
  assert.doesNotMatch(ui.get('resume').children.at(-1).textContent, /resumeLocalOnly/);
  assert.ok(ui.calls.filter(call => call.type === 'popup-progress-all').every(call => call.purpose === 'activity'));
});

test('explicit history denial clears account resume already at open but keeps browser history', async () => {
  const ui = popup({ account: authorized(18), playing: true,
    resumeAtOpen: { navigationToken: 'current', animeId: 1, position: 150, episode: 2,
      userId: 18, voice: 'Account A voice' },
    projection: { ok: false, status: 401, payload: { error: 'history_auth_denied' } },
  });
  await ui.done;
  await tick();
  assert.equal(ui.get('resume').textContent.includes('Account A voice'), false);
  assert.match(ui.get('resume').textContent, /1:00/u);
  assert.equal(ui.get('account-chip').hidden, true);
  assert.equal(ui.get('account-chip-name').textContent, '');
  assert.equal(ui.get('taste-match').hidden, true);
  assert.equal(ui.get('taste-match').children.length, 0);
  assert.equal(ui.get('resume-sync').disabled, true);
});

test('startup discards a prepared account reply after an earlier session removal event', async () => {
  const started = deferred(), held = deferred();
  let requests = 0;
  const ui = popup({ account: () => {
    if (++requests > 1) return { ok: false, status: 401, payload: { localWriteRevision: 'guest' } };
    started.resolve();
    return held.promise;
  }, projection: history(true), playing: true,
  resumeAtOpen: { userId: 18, animeId: 1, navigationToken: 'current', position: 240 } });
  await started.promise;
  ui.publishSession({ 'popup-session-info-v1': { oldValue: { user: { id: 18 } } } });
  held.resolve(authorized(18));
  await ui.done;
  assert.equal(requests, 2);
  assert.equal(ui.get('account-chip-name').textContent, '');
  assert.equal(ui.get('taste-match').hidden, true);
  assert.equal(ui.get('resume-sync').disabled, true);
  assert.equal(ui.calls.some(call => call.type === 'popup-watch-history'), false);
});

test('stale history revision clears account UI and refreshes the local control revision', async () => {
  const ui = popup({ account: authorized(18), playing: true, runtimeRevision: () => 'current-local',
    projection: { ok: false, status: 409, payload: { error: 'write_binding_changed' } } });
  await ui.done;
  await tick();
  assert.equal(ui.get('account-chip-name').textContent, '');
  assert.equal(ui.get('taste-match').hidden, true);
  assert.equal(ui.get('resume-sync').disabled, true);
  assert.equal(ui.get('delete-local-data').disabled, false);
  const revisions = ui.calls.filter(call => call.type === 'popup-runtime-info');
  assert.equal(revisions.length, 2);
  assert.equal(revisions[1].expectedRevision, undefined);
});

test('a second startup session transition refreshes the unbound local revision', async () => {
  const reads = [deferred(), deferred()];
  const started = [deferred(), deferred()];
  let sessions = 0, runtime = 0;
  const ui = popup({ account: () => {
    const n = sessions++;
    started[n].resolve();
    return reads[n].promise;
  }, runtimeRevision: () => ++runtime === 1 ? 'before' : 'latest',
  preferenceReply: message => ({ ok: message.expectedRevision === 'latest', payload: { localWriteRevision: 'latest' } }) });
  for (let i = 0; i < 2; i++) {
    await started[i].promise;
    ui.publishSession({ 'popup-session-info-v1': { oldValue: { user: { id: 18 + i } } } });
    reads[i].resolve(authorized(18 + i));
  }
  await ui.done;
  assert.equal(ui.get('account-chip-name').textContent, '');
  assert.equal(ui.get('resume-sync').disabled, true);
  await ui.get('resume-hint-setting').events.change();
  const write = ui.calls.find(call => call.operation === 'set-resume-hint');
  assert.equal(write.expectedRevision, 'latest');
  assert.equal(ui.calls.filter(call => call.type === 'popup-runtime-info').at(-1).expectedRevision, undefined);
});

test('failed startup account read leaves revision-bound browser settings available', async () => {
  let runtime = 0;
  const ui = popup({ account: () => { throw new Error('port_closed'); },
    runtimeRevision: () => ++runtime === 1 ? 'before' : 'latest',
    preferenceReply: message => ({ ok: message.expectedRevision === 'latest', payload: { localWriteRevision: 'latest' } }) });
  await ui.done;
  assert.equal(ui.get('auto-mark').disabled, true);
  await ui.get('resume-hint-setting').events.change();
  assert.equal(ui.calls.find(call => call.operation === 'set-resume-hint').expectedRevision, 'latest');
});
