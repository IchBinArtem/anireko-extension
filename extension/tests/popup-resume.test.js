const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');
require('../lib/activity.js');

async function render({ match, records, unbound, animeFound = true, playing = false, livePlayer = { playing }, tabState = { navigationToken: 'nav-1' }, bulk = {}, syncAccountActive = false, currentUserId = 18, watchProjection = null, historyStatus = 200, transition = null, duringLoad = null }) {
  const source = fs.readFileSync(path.join(__dirname, '..', 'popup.js'), 'utf8');
  const start = source.indexOf('  async function renderResume(force, localOnly = false) {');
  const end = source.indexOf('  if (!syncAccountActive) renderResume(false);', start);
  assert.ok(start >= 0 && end > start, 'execute the actual production renderer');
  const elements = {
    'resume-row': { hidden: true },
    'resume-label': { hidden: true },
    'last-launch-row': { hidden: true },
    'last-launch-position': {},
    'last-launch-meta': {},
    resume: { hidden: true, textContent: '', append(...items) { this.textContent += items.map(item => item.textContent ?? item).join(''); } },
  };
  const context = vm.createContext({
    AniRekoActivity: globalThis.AniRekoActivity,
    animeFound,
    player: { playing },
    displayPlayer: () => livePlayer,
    displayVoice: () => livePlayer?.voice,
    latestDisplayState: tabState,
    state: tabState,
    match,
    syncAccountActive,
    currentUserId,
    anonymousOwner: 'guest',
    watchProjection,
    watchHistoryAuthDenied: false, watchHistoryOffline: historyStatus === 0 || historyStatus === 503,
    recognition: { title: 'Naruto' },
    stored: { 'watch-history': { records, unbound } },
    dateLocale: 'en-US',
    t: (key, value) => value === undefined ? key : `${key}:${value}`,
    loadResumeBulk: async () => {
      if (duringLoad) context.watchProjection = duringLoad;
      return { byAnime: bulk };
    },
    document: { getElementById: (id) => elements[id], createElement: () => ({ textContent: '' }) },
  });
  const renderingHelpers = source.slice(source.indexOf('  const clockTime ='), source.indexOf('  const renderPlaybackProgress ='));
  vm.runInContext(`${renderingHelpers}\n${source.slice(start, end)}\n globalThis.run = renderResume;
    globalThis.readPoint = () => displayedResume;`, context);
  await context.run(false);
  if (transition) {
    context.watchProjection = transition;
    await context.run(false);
    assert.equal(elements['resume-label'].hidden, false);
  }
  return { ...elements.resume, point: context.readPoint(), rowHidden: elements['resume-row'].hidden,
    lastLaunchHidden: elements['last-launch-row'].hidden, lastLaunchPosition: elements['last-launch-position'].textContent,
    lastLaunchMeta: elements['last-launch-meta'].textContent };
}

const history = (animeId, position = 600) => ({ animeId, position, episode: 3, lastWatchedAt: 1 });

test('popup rejected bulk cache cannot return through offline fallback and authorized recovery is clean', async () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'popup.js'), 'utf8');
  const start = source.indexOf('  async function loadResumeBulk(force) {');
  const end = source.indexOf('\n  async function renderResume(force, localOnly = false) {', start);
  for (const status of [401, 409]) for (const outcome of ['503', 'throw', 'success']) {
    const cache = { userId: 18, byAnime: { 1: { episode: 3, position_sec: 600 } }, fetchedAt: 1,
      authRejectedUserId: 18, authRejectedStatus: status };
    const context = vm.createContext({ syncAccountActive: true, currentUserId: 18,
      localWriteRevision: 'revision', accountActivityEpoch: 0, accountActivityCache: null,
      RESUME_BULK_TTL_MS: 30 * 60_000, stored: { 'watch-history': {} }, renderStats() {},
      chrome: { storage: { local: { get: async () => ({ 'resume-bulk': structuredClone(cache) }) } } },
      requestBackground: async () => {
        if (outcome === 'throw') throw new Error('offline');
        return outcome === 'success' ? { ok: true, payload: { progress_all: { 1: { position_sec: 900 } }, fetchedAt: 100 } }
          : { ok: false, status: 503 };
      } });
    vm.runInContext(`${source.slice(start, end)}\nglobalThis.run = loadResumeBulk;`, context);
    const result = await context.run(false);
    assert.equal(Object.keys(result.byAnime).length, outcome === 'success' ? 1 : 0, `${status}/${outcome}`);
    assert.equal(result.authRejectedUserId, undefined, 'returned data is an accepted snapshot or an empty fallback');
  }
});

test('a bulk port rejection after revocation cannot return a previously accepted account snapshot', async () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'popup.js'), 'utf8');
  const start = source.indexOf('  async function loadResumeBulk(force) {');
  const end = source.indexOf('\n  async function renderResume(force, localOnly = false) {', start);
  let reject;
  const held = new Promise((_, fail) => { reject = fail; });
  const context = vm.createContext({ syncAccountActive: true, currentUserId: 18,
    localWriteRevision: 'revision', accountActivityEpoch: 0, accountActivityCache: null,
    RESUME_BULK_TTL_MS: 30 * 60_000, stored: { 'watch-history': {} }, renderStats() {},
    chrome: { storage: { local: { get: async () => ({ 'resume-bulk': {
      userId: 18, fetchedAt: 1, byAnime: { 1: { episode: 7, position_sec: 700, voice: 'Remote-only' } },
    } }) } } }, requestBackground: () => held });
  vm.runInContext(`${source.slice(start, end)}\nglobalThis.run = loadResumeBulk;`, context);
  const pending = context.run(false);
  await new Promise(done => setImmediate(done));
  context.syncAccountActive = false;
  context.accountActivityEpoch++;
  reject(new Error('port_closed'));
  const result = await pending;
  assert.equal(Object.keys(result.byAnime).length, 0);
});

test('popup never bypasses worker authorization even when persisted bulk cache is fresh', async () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'popup.js'), 'utf8');
  const start = source.indexOf('  async function loadResumeBulk(force) {');
  const end = source.indexOf('\n  async function renderResume(force, localOnly = false) {', start);
  let calls = 0;
  const context = vm.createContext({ syncAccountActive: true, currentUserId: 18,
    localWriteRevision: 'revision', accountActivityEpoch: 0, accountActivityCache: null,
    stored: { 'watch-history': {} }, renderStats() {},
    chrome: { storage: { local: { get: () => { throw new Error('popup_must_not_authorize_cached_account_rows'); } } } },
    requestBackground: async () => { calls++; return { ok: false, status: 503 }; } });
  vm.runInContext(`${source.slice(start, end)}\nglobalThis.run = loadResumeBulk;`, context);
  const result = await context.run(false);
  assert.equal(calls, 1);
  assert.equal(Object.keys(result.byAnime).length, 0);
});

function cycleResumeProjection(status = 'paused') {
  const current = { cycle_id: '33333333-3333-4333-8333-333333333333', status,
    kind: 'rewatching', tracked_start_ordinal: 2, episode: 1, position_sec: 1371,
    duration_sec: 1500, voice: 'Dream Cast' };
  const origin = { history_id: '22222222-2222-4222-8222-222222222222', anime_id: 101,
    state: { anime_id: 101, version: 3, current } };
  return { pending: false, snapshot: { user_id: 18, requested_anime_id: 101, effective_anime_id: 101,
    history_adopted: true, readiness: 'ready', origins: [origin],
    foreground: { anime_id: 101, generation: 4, cycle_id: status === 'active' ? current.cycle_id : null },
    page: { has_more: false, next: null, origins_total: 1 }, cycles: [{
      history_id: origin.history_id, cycle: { ...current, anime_id: 101,
        started_at: '2026-10-04T12:00:00Z', updated_at: '2026-10-05T12:00:00Z', ended_at: null },
    }] } };
}

const renderCycleResume = (watchProjection, options = {}) => render({ match: { status: 'ok', animeId: 101 },
  records: { 'naruto::old': history(101, 600) }, bulk: { 101: { episode: 99, position_sec: 900, voice: 'Old cycle' } },
  syncAccountActive: true, watchProjection, ...options });

const workerSource = fs.readFileSync(path.join(__dirname, '..', 'service-worker.js'), 'utf8');
const sessionIdentitySource = workerSource.slice(workerSource.indexOf('function sessionIdentityKey('),
  workerSource.indexOf('function noteSessionIdentity('));
const toastSource = workerSource.slice(workerSource.indexOf('function watchProjectionPending('),
  workerSource.indexOf('function confirmedAnimeMatch('));

async function pageToast({ snapshot, pending, records, bulk, userId, animeId }) {
  const state = { navigationToken: 'navigation', topDocumentId: 'document', pageUrl: 'https://player.test/anime', match: { status: 'ok', animeId } };
  const cacheKey = `popup-history:${userId}:${animeId}`;
  const stored = {
    'watch-history': { records }, 'auto-mark': true, 'sync-account': { id: userId },
    'privacy-consent': { version: 1, acceptedAt: 1 }, 'resume-bulk': bulk,
    [cacheKey]: { snapshot }, parked: pending ? { [`${userId}:${snapshot?.effective_anime_id}`]: true } : {},
  };
  let hint;
  const context = vm.createContext({
    state,
    AniRekoActivity, AniRekoWatchCommandJournal: { key: 'journal' }, WATCH_PARKED_KEY: 'parked',
    RESUME_BULK_KEY: 'resume-bulk', SYNC_ACCOUNT_KEY: 'sync-account',
    PRIVACY_CONSENT_KEY: 'privacy-consent', PRIVACY_CONSENT_VERSION: 1,
    stateByTab: { 1: state }, confirmedAnimeMatch: match => match?.status === 'ok',
    popupHistoryKey: (id, anime) => `popup-history:${id}:${anime}`, watchLane: () => null,
    requireLocalWrite() {}, localWriteCurrent: () => true, setSession: async () => {},
    sessionInfoCache: { ok: true, payload: { success: true, user: { id: userId } } },
    sessionInfoExpiresAt: Date.now() + 60_000,
    chrome: { storage: { local: { get: async keys => typeof keys === 'string' ? { [keys]: stored[keys] } : stored } },
      tabs: { sendMessage: async (_id, message) => {
        if (message.type === 'anireko-detector-status') return { ok: true, documentUrl: state.pageUrl,
          documentToken: state.navigationToken, resumeRoute: 0 };
        hint = message;
      } } },
  });
  assert.ok(toastSource.includes('async function maybeSendResumeHint'));
  await vm.runInContext(`${sessionIdentitySource}\n${toastSource}\nmaybeSendResumeHint(1, state)`, context);
  return hint;
}

function closeMatrixCycle(snapshot, status) {
  snapshot.origins[0].state.current = null;
  Object.assign(snapshot.cycles[0].cycle, { status, ended_at: snapshot.cycles[0].cycle.updated_at });
}

const resumeSnapshotCases = [
  ['sole paused', null, () => {}, true],
  ['active foreground', null, s => { s.foreground.cycle_id = s.origins[0].state.current.cycle_id; s.origins[0].state.current.status = 'active'; s.cycles[0].cycle.status = 'active'; }, true],
  ['completed with no open cycle', null, s => closeMatrixCycle(s, 'completed'), true],
  ['completed with multiple closed origins', null, s => {
    closeMatrixCycle(s, 'completed');
    s.origins.push({ ...s.origins[0], history_id: '44444444-4444-4444-8444-444444444444' });
    s.page.origins_total = 2;
  }, true],
  ['closed without a completed point', 'no-completed-point', s => closeMatrixCycle(s, 'cancelled')],
  ['no origins or cycles', 'no-completed-point', s => { s.origins = []; s.cycles = []; s.page.origins_total = 0; }],
  ['not adopted', 'history-not-adopted', s => { s.history_adopted = false; }],
  ['reconciliation required', 'not-ready', s => { s.readiness = 'reconciliation_required'; }],
  ['foreground mismatch', 'foreground-mismatch', s => { s.foreground.cycle_id = '99999999-9999-4999-8999-999999999999'; }],
  ['foreground missing', 'invalid-foreground', s => { delete s.foreground.cycle_id; }],
  ['active without a foreground', 'ambiguous-open-cycle', s => { s.origins[0].state.current.status = 'active'; }],
  ['two paused cycles', 'ambiguous-open-cycle', s => {
    const distinct = structuredClone(s.origins[0]);
    distinct.history_id = '44444444-4444-4444-8444-444444444444';
    distinct.state.current.cycle_id = '55555555-5555-4555-8555-555555555555';
    s.origins.push(distinct);
    s.page.origins_total = 2;
  }],
  ['closed origin page has more', 'incomplete-origins', s => { closeMatrixCycle(s, 'completed'); s.page.has_more = true; }],
  ['completed history page has more', 'no-completed-point', s => { closeMatrixCycle(s, 'completed'); s.page.cycles_has_more = true; }],
  ['origins total mismatch', 'incomplete-origins', s => { s.page.origins_total = 2; }],
  ['pending command', 'pending', () => {}, false, true],
  ['foreign identity', 'identity-mismatch', s => { s.user_id = 99; }],
  ['invalid origins list', 'invalid-origins', s => { s.origins = null; }],
  ['malformed origin', 'invalid-origin', s => { s.origins[0].state.version = -1; }],
  ['malformed current', 'invalid-current', s => { s.origins[0].state.current.position_sec = '217'; }],
  ['conflicting duplicate origin', 'conflicting-origin', s => {
    s.selected_origin = structuredClone(s.origins[0]);
    ++s.selected_origin.state.version;
  }],
  ['zero cycle position', 'zero-position', s => { s.origins[0].state.current.position_sec = 0; }],
];

test('resume invariant across snapshots, offline replies and source availability', async t => {
  const userId = 18, animeId = 101;
  const match = { status: 'ok', animeId };
  const local = { ...history(animeId, 217), episode: 9, voice: 'AnimeVost', lastWatchedAt: Date.parse('2026-10-01') };
  const account = { episode: 8, position_sec: 301, duration_sec: 1440, voice: 'Account', watched_at: '2026-10-02T00:00:00Z' };
  const tuple = point => point == null ? null : [
    point.episode, point.position, point.voice, Number.isFinite(point.at) ? point.at : null,
  ];
  for (const [name, reason, change, hasSitePoint, pending = false] of resumeSnapshotCases) {
    await t.test(name, async () => {
      for (const status of [200, 0, 503]) {
        for (const hasLocal of [false, true]) for (const hasBulk of [false, true]) {
          const label = `status=${status} browser=${hasLocal} bulk=${hasBulk}`;
          const { snapshot } = cycleResumeProjection();
          change(snapshot);
          // A failed history read supplies no current site snapshot. Browser
          // history and already-admitted bulk progress are separate inputs.
          const admittedSnapshot = status === 200 ? snapshot : undefined;
          const records = hasLocal ? { 'local::9': local } : {};
          const bulk = hasBulk ? { [animeId]: account } : {};
          const projection = { snapshot: admittedSnapshot, pending, cachedResumeProgress: bulk[animeId] };
          const expected = status === 200 && hasSitePoint ? [1, 1371, 'Dream Cast', Date.parse('2026-10-05T12:00:00Z')]
            : hasBulk ? [8, 301, 'Account', Date.parse(account.watched_at)]
              : hasLocal ? [9, 217, 'AnimeVost', local.lastWatchedAt] : null;
          const resolved = AniRekoActivity.resolveResume({ projection, userId, animeId,
            records: Object.values(records), progress: bulk[animeId] });
          assert.equal(resolved.cycleReason, status === 200 ? reason : 'history-not-adopted', label);
          assert.deepEqual(tuple(resolved.point), expected, label);
          const [popup, toast] = await Promise.all([
            render({ match, records, bulk, syncAccountActive: true, watchProjection: projection, historyStatus: status }),
            pageToast({ snapshot: admittedSnapshot, pending, records, bulk: { userId, byAnime: bulk }, userId, animeId }),
          ]);
          assert.equal(popup.rowHidden, expected === null, label);
          assert.deepEqual(tuple(popup.point), expected, label);
          assert.deepEqual(tuple(toast), expected, label);
          if (expected) {
            const [episode, position, voice] = expected;
            const clock = `${Math.floor(position / 60)}:${String(position % 60).padStart(2, '0')}`;
            assert.ok(popup.textContent.startsWith(`episodeLabel:${episode} · ${clock} ${voice}`), label);
          } else {
            assert.equal(popup.textContent, '', label);
          }
        }
      }
    });
  }
});

test('resume uses the completed point captured from the PHP history GET contract', async () => {
  const { capture, snapshot } = require('./fixtures/history-get-completed.json');
  assert.equal(capture.status, 200);
  const { user_id: userId, requested_anime_id: animeId } = snapshot;
  const match = { status: 'ok', animeId };
  const expected = { episode: 1, position: 90, voice: null, at: Date.parse('2026-12-10T23:13:18Z') };
  const fallback = { ...history(animeId, 217), episode: 9, voice: 'AnimeVost', at: Date.parse('2026-12-04T12:00:00Z') };
  const records = { 'local::9': { ...fallback, lastWatchedAt: fallback.at } };
  for (const partial of [false, true]) {
    const view = structuredClone(snapshot);
    if (partial) view.page.has_more = true;
    const [popup, toast] = await Promise.all([
      render({ match, records, currentUserId: userId, syncAccountActive: true, watchProjection: { snapshot: view } }),
      pageToast({ snapshot: view, pending: false, records, userId, animeId }),
    ]);
    assert.equal(popup.rowHidden, false);
    const point = partial ? fallback : expected;
    for (const field of ['episode', 'position', 'voice', 'at']) {
      assert.equal(popup.point[field], point[field], field);
      assert.equal(toast[field], point[field], field);
    }
    if (partial) assert.match(popup.textContent, /resumeLocalOnly/);
  }
});

test('popup without recognized anime clears its resume row', async () => {
  const popup = await render({ animeFound: false, records: { 'local::9': history(101) } });
  assert.equal(popup.rowHidden, true);
  assert.equal(popup.point, null);
});

test('popup formats finite resume dates as today, yesterday, relative days or calendar dates', async () => {
  const now = new Date();
  for (const [days, label] of [[0, 'todayLower'], [1, 'yesterday'], [3, 'daysAgo:3'], [8, null]]) {
    const date = new Date(now.getFullYear(), now.getMonth(), now.getDate() - days, 12);
    const popup = await render({ match: { status: 'ok', animeId: 101 },
      records: { 'local::9': { ...history(101), lastWatchedAt: date.getTime() } } });
    assert.ok(popup.textContent.endsWith(label ?? date.toLocaleDateString('en-US')));
  }
});

test('current active and sole paused cycle restore episode, position and voice without borrowing legacy', async () => {
  for (const status of ['active', 'paused']) {
    const resume = await renderCycleResume(cycleResumeProjection(status));
    assert.equal(resume.hidden, false);
    assert.ok(resume.textContent.startsWith('episodeLabel:1 · 22:51 Dream Cast'));
    assert.ok(resume.textContent.includes('resumeCycleUpdated:'), 'date is explicitly cycle-update time');
    assert.equal(resume.textContent.includes('Old cycle'), false);
  }
});

test('resume uses the newer local or server observation for the confirmed title', async () => {
  const older = Date.parse('2026-10-04T12:00:00Z');
  const newer = Date.parse('2026-10-06T12:00:00Z');
  for (const cycleOwned of [false, true]) {
    const watchProjection = cycleOwned ? cycleResumeProjection('active')
      : { snapshot: { history_adopted: false } };
    for (const at of [older, newer]) {
      const resume = await renderCycleResume(watchProjection, {
        bulk: { 101: { episode: 1, position_sec: 1371, watched_at: '2026-10-05T12:00:00Z' } },
        records: {
          'local::2': { ...history(101), episode: 2, lastWatchedAt: at },
          'other::3': { ...history(202), lastWatchedAt: newer + 1 },
        },
      });
      assert.match(resume.textContent, at === newer ? /^episodeLabel:2 · 10:00/ : /^episodeLabel:1 · 22:51/);
    }
  }
});

test('completed server resume is scoped to the recognized anime and its history', async () => {
  const projection = cycleResumeProjection('paused');
  const { snapshot } = projection;
  snapshot.origins[0].state.current = null;
  const row = snapshot.cycles[0];
  row.cycle.status = 'completed';
  row.cycle.episode = 10;
  row.cycle.position_sec = 1500;
  row.cycle.ended_at = row.cycle.updated_at;
  snapshot.cycles.push({ ...row, history_id: '44444444-4444-4444-8444-444444444444',
    cycle: { ...row.cycle, episode: 11, updated_at: '2026-10-06T12:00:00Z', ended_at: '2026-10-06T12:00:00Z' } });
  const resume = await renderCycleResume(projection, {
    records: { 'local::7': { ...history(101), episode: 7, lastWatchedAt: Date.parse('2026-10-01') } },
  });
  assert.match(resume.textContent, /^episodeLabel:10 · 25:00/);
  const live = await renderCycleResume(projection, {
    playing: true,
    tabState: { navigationToken: 'nav-1', resumeAtOpen: { navigationToken: 'nav-1', animeId: 101,
      episode: 7, position: 1423, at: Date.parse('2026-10-01') } },
  });
  assert.match(live.textContent, /^episodeLabel:10 · 25:00/);
});

test('a short earlier episode is displayed as the last launch below the established resume point', async () => {
  const resume = await render({
    match: { status: 'ok', animeId: 101 },
    records: {
      'naruto::7': { animeId: 101, episode: 7, position: 780, watchedSeconds: 700, lastWatchedAt: Date.now() - 60000 },
      'naruto::1': { animeId: 101, episode: 1, position: 19, watchedSeconds: 19, resumePoint: null,
        lastLaunch: { episode: 1, position: 19, lastWatchedAt: Date.now() } },
    },
  });
  assert.match(resume.textContent, /^episodeLabel:7 · 13:00/);
  assert.equal(resume.lastLaunchHidden, false);
  assert.equal(resume.lastLaunchPosition, 'episodeLabel:1 · 0:19');
  assert.equal(resume.lastLaunchMeta, 'todayLower');
});

test('popup shows the saved point only when it differs from current playback', async () => {
  for (const [episode, currentTime, voice, hidden] of [
    [3, 539, 'Voice A', true], [3, 540, 'Voice B', true], [3, 660, 'Voice B', true],
    [3, 539, 'Voice B', false], [3, 661, 'Voice B', false], [2, 600, 'Voice A', false],
  ]) {
    const resume = await render({
      match: { status: 'ok', animeId: 101 }, records: { 'naruto::3': { ...history(101), voice: 'Voice A' } },
      livePlayer: { episode, currentTime, voice, duration: 900, playbackStarted: true },
    });
    assert.equal(resume.rowHidden, hidden, `episode ${episode} at ${currentTime}s`);
  }
});

test('popup hides a launch created by the current document and keeps a distinct voice from another document', async () => {
  const livePlayer = { episode: 3, voice: 'Voice A', currentTime: 4, duration: 900, playbackStarted: true };
  for (const [navigationToken, episode, voice, hidden] of [
    ['nav-1', 4, 'Voice A', true],
    ['other', 3, ' voice a ', true],
    ['other', 3, 'Voice B', false],
    ['other', 4, 'Voice A', false],
  ]) {
    const result = await render({
      match: { status: 'ok', animeId: 101 }, livePlayer,
      records: { 'naruto::3': { animeId: 101, resumePoint: null,
        lastLaunch: { navigationToken, episode, voice, position: 4, lastWatchedAt: Date.now() } } },
    });
    assert.equal(result.lastLaunchHidden, hidden, `${navigationToken} episode ${episode} ${voice}`);
  }
});

test('popup prefers the saved point when a later launch has the same episode and voice', async () => {
  const result = await render({
    match: { status: 'ok', animeId: 101 },
    records: { 'naruto::3': { ...history(101), voice: 'Voice A',
      lastLaunch: { episode: 3, voice: 'Voice A', position: 4, lastWatchedAt: Date.now() } } },
  });
  assert.equal(result.rowHidden, false);
  assert.equal(result.lastLaunchHidden, true);
});

test('cycle position survives an absent or mismatched historical timestamp row', async () => {
  for (const mode of ['absent', 'voice', 'status', 'identity', 'invalidDate']) {
    const projection = cycleResumeProjection();
    if (mode === 'absent') projection.snapshot.cycles = [];
    if (mode === 'voice') projection.snapshot.cycles[0].cycle.voice = 'Other voice';
    if (mode === 'status') projection.snapshot.cycles[0].cycle.status = 'active';
    if (mode === 'identity') projection.snapshot.cycles[0].history_id = '44444444-4444-4444-8444-444444444444';
    if (mode === 'invalidDate') projection.snapshot.cycles[0].cycle.updated_at = '2026-02-30T12:00:00Z';
    const resume = await renderCycleResume(projection);
    assert.equal(resume.hidden, false, mode);
    assert.equal(resume.textContent, 'episodeLabel:1 · 22:51 Dream Cast', mode);
  }
});

test('off-page active foreground can use its selected origin without requiring a historical page', async () => {
  const projection = cycleResumeProjection('active');
  projection.snapshot.selected_origin = projection.snapshot.origins[0];
  projection.snapshot.origins = [];
  projection.snapshot.page.has_more = true;
  projection.snapshot.cycles = [];
  const resume = await renderCycleResume(projection);
  assert.equal(resume.hidden, false);
  assert.equal(resume.textContent, 'episodeLabel:1 · 22:51 Dream Cast');
});

test('invalid cycle projections use the same-title browser point and playback still hides it', async () => {
  for (const mode of ['account', 'anime', 'related', 'pending', 'reconciliation', 'unknown', 'playing']) {
    const projection = cycleResumeProjection('active');
    if (mode === 'account') projection.snapshot.user_id = 953;
    if (mode === 'anime') projection.snapshot.requested_anime_id = 202;
    if (mode === 'related') {
      projection.snapshot.origins[0].anime_id = 202;
      projection.snapshot.origins[0].state.anime_id = 202;
    }
    if (mode === 'pending') projection.pending = true;
    if (mode === 'reconciliation') projection.snapshot.readiness = 'reconciliation_required';
    if (mode === 'unknown') delete projection.snapshot.history_adopted;
    const resume = await renderCycleResume(projection, { playing: mode === 'playing' });
    assert.equal(resume.hidden, mode === 'playing', mode);
    if (mode !== 'playing') assert.match(resume.textContent, /^episodeLabel:3 · 10:00.*resumeLocalOnly/, mode);
  }
});

test('ambiguous paused snapshots fall back without selecting one of the cycles', async () => {
  for (const mode of ['more', 'missingPage', 'total', 'missingTotal', 'next', 'multiple', 'conflictingDuplicate']) {
    const projection = cycleResumeProjection();
    if (mode === 'more') projection.snapshot.page.has_more = true;
    if (mode === 'missingPage') delete projection.snapshot.page;
    if (mode === 'total') projection.snapshot.page.origins_total = 2;
    if (mode === 'missingTotal') delete projection.snapshot.page.origins_total;
    if (mode === 'next') projection.snapshot.page.next = { after_origin: {} };
    if (mode === 'multiple') {
      projection.snapshot.origins.push({ ...projection.snapshot.origins[0],
        history_id: '44444444-4444-4444-8444-444444444444',
        state: { ...projection.snapshot.origins[0].state, current: {
          ...projection.snapshot.origins[0].state.current, cycle_id: '55555555-5555-4555-8555-555555555555' } } });
      projection.snapshot.page.origins_total = 2;
    }
    if (mode === 'conflictingDuplicate') projection.snapshot.selected_origin = {
      ...projection.snapshot.origins[0], state: { ...projection.snapshot.origins[0].state,
        current: { ...projection.snapshot.origins[0].state.current, position_sec: 80 } } };
    const resume = await renderCycleResume(projection);
    assert.equal(resume.hidden, mode === 'playing', mode);
    if (mode !== 'playing') assert.match(resume.textContent, /^episodeLabel:3 · 10:00.*resumeLocalOnly/, mode);
  }
  const duplicate = cycleResumeProjection();
  duplicate.snapshot.selected_origin = JSON.parse(JSON.stringify(duplicate.snapshot.origins[0]));
  assert.equal((await renderCycleResume(duplicate)).hidden, false, 'identical selected-origin duplication is not ambiguity');
});

test('a valid zero-position cycle falls back to the local resume point', async () => {
  const projection = cycleResumeProjection();
  projection.snapshot.origins[0].state.current.position_sec = 0;
  assert.match((await renderCycleResume(projection)).textContent, /^episodeLabel:3 · 10:00/);
});

test('cycle resume rejects malformed and terminal current projections', async () => {
  for (const [field, value] of [['position_sec', '1371'], ['position_sec', true],
    ['position_sec', NaN], ['position_sec', -1], ['position_sec', 259201], ['episode', false],
    ['status', 'completed'], ['status', 'cancelled'], ['cycle_id', 'not-a-cycle'], ['voice', {}]]) {
    const projection = cycleResumeProjection();
    projection.snapshot.origins[0].state.current[field] = value;
    const resume = await renderCycleResume(projection);
    assert.match(resume.textContent, /^episodeLabel:3 · 10:00.*resumeLocalOnly/, field + ':' + value);
  }
});

test('actual repair renderer requires a human choice in every group and preserves text-only labels', async () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'popup.js'), 'utf8').replace(/\r\n/g, '\n');
  const start = source.indexOf('  let watchCycleRenderVersion = 0;');
  const end = source.indexOf('\n  let syncMarkRenderVersion', start);
  assert.ok(start >= 0 && end > start);
  const nodes = [];
  const element = tag => {
    const node = { tag, hidden: true, textContent: '', children: [], events: {},
      replaceChildren(...children) { this.children = children; },
      append(child) { this.children.push(child); },
      addEventListener(type, callback) { this.events[type] = callback; },
      querySelectorAll(selector) { return nodes.filter(item => item.tag === selector); } };
    nodes.push(node); return node;
  };
  const elements = new Map(['watch-completion', 'watch-current', 'watch-actions', 'watch-feedback',
    'watch-cycle-card', 'resume-label', 'resume'].map(id => [id, element('div')]));
  const groups = [101, 202].map((id, index) => ({ effectiveAnimeId: id,
    catalog: { title: index ? 'Related title' : '<img src=x onerror=alert(1)>' },
    options: [1, 2].map(n => ({ cycleId: `cycle-${id}-${n}`, historyId: `history-${n}`,
      animeId: id + n, ordinal: n, episode: n + 3, kind: 'rewatching' })) }));
  const projection = { snapshot: { requested_anime_id: 101, previously_completed: true,
    readiness: 'reconciliation_required', origins: [], foreground: { cycle_id: null } },
    repairComplete: true, actions: [{ command: 'reconcile', capabilityId: 'opaque-choice', groups }] };
  const mutations = [];
  const context = vm.createContext({ matchConfirmed: true, syncAccountActive: true, tab: { id: 71 },
    accountActivityEpoch: 0, localWriteRevision: 'revision', playerFound: true,
    watchProjection: null, pauseSessionStateReload: false, renderResume: async () => {},
    watchCard: elements.get('watch-cycle-card'), watchActions: elements.get('watch-actions'),
    watchFeedback: elements.get('watch-feedback'),
    set: (id, value) => { elements.get(id).textContent = value; },
    t: (key, value) => value === undefined ? key : `${key}:${value}`,
    requestBackground: async (type, input) => {
      if (type === 'popup-watch-history') return { ok: true, payload: projection };
      mutations.push({ type, input }); return { ok: true };
    }, document: { createElement: element, getElementById: id => elements.get(id) } });
  context.clearResume = () => {};
  vm.runInContext(`${source.slice(start, end)}\n globalThis.run = renderWatchCycle;`, context);
  await context.run();
  const radios = nodes.filter(node => node.tag === 'input');
  const apply = nodes.find(node => node.tag === 'button');
  assert.equal(radios.length, 4);
  assert.ok(radios.every(node => node.checked === false), 'no default winner');
  assert.equal(apply.disabled, true);
  apply.events.click();
  assert.equal(mutations.length, 0, 'even a synthetic disabled click cannot submit');
  assert.equal(nodes.find(node => node.tag === 'legend').textContent, '<img src=x onerror=alert(1)>');
  radios[1].checked = true; radios[1].events.change();
  assert.equal(apply.disabled, true, 'related group also requires selection');
  radios[2].checked = true; radios[2].events.change();
  assert.equal(apply.disabled, false);
  apply.events.click();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(mutations.length, 1);
  assert.equal(mutations[0].type, 'popup-watch-command');
  assert.deepEqual(JSON.parse(JSON.stringify(mutations[0].input)),
    { capabilityId: 'opaque-choice', choiceCycleIds: ['cycle-101-2', 'cycle-202-1'] });
  assert.ok(elements.get('watch-completion').textContent.includes('watchPreviouslyCompleted'));
  projection.actions = []; projection.repairComplete = false;
  await context.run();
  assert.equal(elements.get('watch-actions').children.length, 0);
  assert.equal(elements.get('watch-feedback').textContent, 'watchChoicesIncomplete');
});

test('failed explicit action remains visible after a fresh nonpending projection', async () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'popup.js'), 'utf8').replace(/\r\n/g, '\n');
  const start = source.indexOf('  let watchCycleRenderVersion = 0;');
  const end = source.indexOf('\n  let syncMarkRenderVersion', start);
  const element = tag => ({ tagName: String(tag).toUpperCase(), children: [], events: {}, textContent: '',
    append(child) { this.children.push(child); }, replaceChildren(...children) { this.children = children; },
    addEventListener(type, callback) { this.events[type] = callback; },
    querySelectorAll(selector) { return this.children.filter(child => child.tagName === selector.toUpperCase()); } });
  const elements = new Map(['watch-completion', 'watch-current', 'watch-actions', 'watch-feedback',
    'watch-cycle-card', 'resume-label', 'resume'].map(id => [id, element('div')]));
  const projection = { pending: false, snapshot: { history_adopted: true, readiness: 'ready', origins: [],
    foreground: { cycle_id: null } }, actions: [] };
  projection.snapshot.foreground.cycle_id = 'first-view';
  projection.snapshot.origins = [{ anime_id: 101, state: { current: {
    cycle_id: 'first-view', status: 'active', kind: 'watching', episode: 1,
  } } }];
  projection.actions = [{ command: 'reconcile', capabilityId: 'repair-cycle', groups: [] }];
  const context = vm.createContext({ matchConfirmed: true, syncAccountActive: true, tab: { id: 71 },
    accountActivityEpoch: 0, localWriteRevision: 'revision', playerFound: true,
    watchProjection: null, pauseSessionStateReload: false, renderResume: async () => {},
    watchCard: elements.get('watch-cycle-card'), watchActions: elements.get('watch-actions'),
    watchFeedback: elements.get('watch-feedback'), set: (id, value) => { elements.get(id).textContent = value; },
    t: key => key, requestBackground: async type => {
      if (type === 'popup-watch-history') return { ok: true, payload: projection };
      projection.snapshot.foreground.cycle_id = null;
      projection.snapshot.origins = [];
      projection.actions = [{ command: 'start', capabilityId: 'next-automatic-start' }];
      return { ok: false };
    },
    document: { createElement: element, getElementById: id => elements.get(id) } });
  context.clearResume = () => {};
  vm.runInContext(`${source.slice(start, end)}\n globalThis.run = renderWatchCycle;`, context);
  await context.run();
  const button = elements.get('watch-actions').children.find(child => child.tagName === 'BUTTON');
  await button.events.click();
  assert.equal(elements.get('watch-feedback').textContent, 'watchActionFailed');
  assert.equal(elements.get('watch-cycle-card').hidden, false, 'failure stays visible when successor has only automatic Start');
});

test('same popup keeps browser fallback after adoption or unknown history', async () => {
  for (const transition of [{ snapshot: { history_adopted: true } }, { snapshot: {} }]) {
    const result = await render({ match: { status: 'ok', animeId: 1 }, records: { 'naruto::3': history(1) },
      syncAccountActive: true, watchProjection: { snapshot: { history_adopted: false } }, transition });
    assert.match(result.textContent, /^episodeLabel:3 · 10:00.*resumeLocalOnly/);
  }
});

test('late legacy bulk response cannot restore resume after adoption', async () => {
  const result = await render({ match: { status: 'ok', animeId: 1 }, records: { 'naruto::3': history(1) },
    syncAccountActive: true, bulk: { 1: { episode: 12, position_sec: 1000 } },
    watchProjection: { snapshot: { history_adopted: false } }, duringLoad: { snapshot: { history_adopted: true } } });
  assert.match(result.textContent, /^episodeLabel:3 · 10:00.*resumeLocalOnly/);
});

test('actual cycle renderer retains completion and shows only component tracked completions, not invented lifetime', async () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'popup.js'), 'utf8').replace(/\r\n/g, '\n');
  const start = source.indexOf('  let watchCycleRenderVersion = 0;');
  const end = source.indexOf('\n  let syncMarkRenderVersion', start);
  assert.ok(start >= 0 && end > start);
  const elements = new Map();
  const element = tag => ({ tagName: String(tag).toUpperCase(), hidden: true, textContent: '', children: [],
    replaceChildren(...children) { this.children = children; },
    append(child) { this.children.push(child); }, addEventListener() {}, querySelectorAll() { return this.children; } });
  for (const id of ['watch-completion', 'watch-current', 'watch-actions', 'watch-feedback', 'watch-cycle-card', 'resume-label', 'resume']) elements.set(id, element());
  const current = { cycle_id: 'cycle', status: 'active', kind: 'rewatching', tracked_start_ordinal: 2, episode: 3 };
  const snapshot = { requested_anime_id: 101, previously_completed: true, readiness: 'ready',
    start_state: { history_before_tracking_unknown: true }, foreground: { cycle_id: 'cycle' },
    origins: [{ history_id: 'same-history', anime_id: 101, state: { current } }], catalog: { season: 'SUMMER', season_year: 2026 } };
  snapshot.start_state.current = current;
  snapshot.origins[0].state = snapshot.start_state;
  const projection = { snapshot, actions: [] };
  const context = vm.createContext({ matchConfirmed: true, syncAccountActive: true, tab: { id: 71 },
    accountActivityEpoch: 0, localWriteRevision: 'revision', playerFound: true,
    watchProjection: null, pauseSessionStateReload: false, renderResume: async () => {},
    watchCard: elements.get('watch-cycle-card'), watchActions: elements.get('watch-actions'),
    watchFeedback: elements.get('watch-feedback'),
    set: (id, value) => { elements.get(id).textContent = value; },
    t: (key, value) => value === undefined ? key : `${key}:${value}`,
    requestBackground: async (type) => {
      assert.equal(type, 'popup-watch-history', 'opening popup only reads');
      return { ok: true, payload: projection };
    }, document: { createElement: element, getElementById: (id) => elements.get(id) },
  });
  context.clearResume = () => {};
  vm.runInContext(`${source.slice(start, end)}\n globalThis.run = renderWatchCycle;`, context);
  await context.run();
  assert.equal(elements.get('watch-completion').textContent, 'watchPreviouslyCompleted');
  const displayed = elements.get('watch-current').textContent;
  assert.ok(displayed.includes('watchRewatching'));
  assert.equal(displayed.includes('watchTrackedCycle:2'), false);
  assert.equal(displayed.includes('watchEarlierCountUnknown'), false);
  assert.equal(displayed, 'watchRewatching');
  assert.equal(displayed.includes('SUMMER'), false, 'calendar season is not a season number');
  snapshot.start_state.completed_count_lower_bound = 1;
  snapshot.foreground.cycle_id = null;
  current.status = 'paused';
  await context.run();
  assert.equal(elements.get('watch-completion').textContent, 'watchPreviouslyCompleted');
  assert.ok(elements.get('watch-current').textContent.includes('watchPaused'));
  assert.equal(elements.get('watch-current').textContent, 'watchPaused');
  snapshot.start_state.lifetime_completed_count = 5;
  await context.run();
  assert.equal(elements.get('watch-completion').textContent, 'watchPreviouslyCompleted', 'unknown tracking totals are not lifetime estimates');
  snapshot.watchlist_completed = false;
  await context.run();
  assert.equal(elements.get('watch-completion').textContent, '', 'cleared manual status does not render historical evidence as completion');
  snapshot.totals = { completed: 1 };
  await context.run();
  assert.equal(elements.get('watch-completion').textContent, 'watchPreviouslyCompleted');
  delete snapshot.watchlist_completed;
  const retainedCurrent = { ...current, status: 'active', tracked_start_ordinal: 6 };
  snapshot.start_state.lifetime_completed_count = 1;
  snapshot.foreground.cycle_id = 'retained';
  retainedCurrent.cycle_id = 'retained';
  snapshot.origins.push({ history_id: 'same-history', anime_id: 202, state: { current: retainedCurrent,
    lifetime_completed_count: 5, completed_count_lower_bound: 5 } });
  await context.run();
  assert.equal(elements.get('watch-completion').textContent, 'watchPreviouslyCompleted',
    'one component total, not a sum of overlapping lifetime counters');
  snapshot.origins[1].state.lifetime_completed_count = null;
  await context.run();
  assert.equal(elements.get('watch-completion').textContent, 'watchPreviouslyCompleted');
  assert.equal(elements.get('watch-completion').textContent.includes('watchCompletedCount:'), false, 'no invented lifetime sum');
  projection.actions = [{ command: 'pause', capabilityId: 'pause-action' }];
  await context.run();
  assert.equal(elements.get('watch-actions').children.length, 0, 'routine controls stay hidden');
  projection.pending = true;
  projection.pendingIntent = { animeId: 303, action: 'start', commandId: 'original-id' };
  await context.run();
  assert.equal(elements.get('watch-feedback').textContent, '');
  assert.ok(elements.get('watch-current').textContent.includes('watchRewatching'), 'pending preserves the actual current viewing state');
  const savedOrigins = snapshot.origins;
  const savedForeground = snapshot.foreground;
  snapshot.origins = [];
  snapshot.foreground = null;
  await context.run();
  assert.equal(elements.get('watch-current').textContent, '', 'pending idle state does not repeat the player prompt');
  assert.equal(elements.get('watch-feedback').textContent, '', 'pending recovery stays out of the user interface');
  snapshot.readiness = 'reconciliation_required';
  await context.run();
  assert.equal(elements.get('watch-current').textContent, '', 'do not announce reconciliation without an available choice');
  snapshot.readiness = 'ready';
  snapshot.origins = [savedOrigins[0]];
  await context.run();
  assert.ok(elements.get('watch-current').textContent.includes('watchPaused'), 'a paused viewing remains visible while saving is pending');
  snapshot.origins = savedOrigins;
  snapshot.foreground = savedForeground;
  await context.run();
  assert.equal(elements.get('watch-actions').children.length, 0, 'no technical recovery controls');
  projection.pendingIntent = null;
  await context.run();
  assert.equal(elements.get('watch-actions').children.length, 0, 'foreign account intent offers no retry');
  assert.equal(elements.get('watch-feedback').textContent.includes('303'), false);
  projection.settlementCapabilityId = 'opaque-check';
  await context.run();
  assert.equal(elements.get('watch-actions').children.length, 0, 'foreign intent exposes no recovery controls');
  assert.equal(elements.get('watch-feedback').textContent.includes('303'), false);
  projection.pendingIntent = { animeId: 303, action: 'start', commandId: 'original-id' };
  await context.run();
  assert.equal(elements.get('watch-actions').children.length, 0);
  projection.pending = false;
  projection.actions = [];
  snapshot.foreground.cycle_id = null;
  snapshot.origins = [];
  snapshot.previously_completed = false;
  snapshot.totals.completed = 0;
  await context.run();
  assert.equal(elements.get('watch-cycle-card').hidden, true, 'idle card with no history/action is not another play-video prompt');
  context.playerFound = false;
  for (const command of ['start', 'initialize']) {
    projection.actions = [{ command, capabilityId: 'automatic-only' }];
    await context.run();
    assert.equal(elements.get('watch-cycle-card').hidden, true, `${command} alone is automatic, not a user task`);
    assert.equal(elements.get('watch-actions').children.length, 0);
    assert.equal(elements.get('watch-current').textContent, '');
  }
  snapshot.previously_completed = true;
  await context.run();
  assert.equal(elements.get('watch-cycle-card').hidden, false, 'already-watched information is retained without a start button');
  assert.equal(elements.get('watch-completion').textContent, 'watchPreviouslyCompleted');
  projection.pending = true;
  await context.run();
  assert.equal(elements.get('watch-cycle-card').hidden, false, 'pending safety warning is never removed as empty space');
});

test('adopted or unknown history falls back to browser without a legacy network read', async () => {
  for (const watchProjection of [null, { snapshot: { history_adopted: true } },
    { snapshot: {} }, { snapshot: { history_adopted: 'false' } }]) {
    const result = await render({ match: { status: 'ok', animeId: 1 },
      records: { 'naruto::3': history(1) }, bulk: { 1: { position_sec: 600 } },
      syncAccountActive: true, watchProjection });
    assert.match(result.textContent, /^episodeLabel:3 · 10:00.*resumeLocalOnly/);
  }
  const result = await render({ match: { status: 'ok', animeId: 1 },
    records: { 'naruto::3': history(1) }, syncAccountActive: true,
    watchProjection: { snapshot: { history_adopted: false } } });
  assert.equal(result.hidden, false);
});

test('confirmed catalog ID rejects same-title progress from another anime', async () => {
  const result = await render({ match: { status: 'ok', animeId: 1 }, records: { 'naruto::3': history(999) } });
  assert.equal(result.hidden, true);
});

test('confirmed catalog ID rejects unbound legacy same-title progress', async () => {
  const result = await render({ match: { status: 'ok', animeId: 1 }, records: { 'naruto::3': history(undefined) } });
  assert.equal(result.hidden, true);
});

test('confirmed catalog identity retains progress despite a changed display title', async () => {
  const result = await render({ match: { status: 'ok', animeId: 1 }, records: { 'different alias::3': history(1) } });
  assert.equal(result.hidden, false);
  assert.ok(result.textContent.includes('10:00'));
});

test('same-ID local progress wins over newer same-title foreign history', async () => {
  const result = await render({ match: { status: 'ok', animeId: 1 }, records: {
    'naruto::3': history(1, 300),
    'naruto::4': { ...history(999), lastWatchedAt: 2 },
  } });
  assert.ok(result.textContent.includes('5:00'));
});

test('unmatched popup reads the signed-in owner and source only', async () => {
  const input = { match: { status: 'none' }, tabState: { localSourceKey: 'a' },
    unbound: { 'user:18': { records: { 'a::3': history(null) } } } };
  assert.equal((await render(input)).hidden, false);
  assert.equal((await render({ ...input, currentUserId: 19 })).hidden, true);
  assert.equal((await render({ ...input, tabState: { localSourceKey: 'b' } })).hidden, true);
});

test('unconfirmed guest retains title-bound browser-only legacy progress', async () => {
  const result = await render({ match: { status: 'none' }, records: { 'naruto::3': history(undefined) } });
  assert.equal(result.hidden, false);
  assert.ok(result.textContent.includes('10:00'));
});

test('malformed confirmed identity fails closed rather than returning to title matching', async () => {
  for (const animeId of [null, 0, -1, 'invalid', 1.5, true]) {
    const result = await render({ match: { status: 'ok', animeId }, records: { 'naruto::3': history(undefined) } });
    assert.equal(result.hidden, true);
  }
});

test('boolean local identity is not coerced into a real catalog ID', async () => {
  const result = await render({ match: { status: 'ok', animeId: 1 }, records: { 'naruto::3': history(true) } });
  assert.equal(result.hidden, true);
});

test('server same-ID progress keeps priority over local and active playback hides resume', async () => {
  const match = { status: 'ok', animeId: 1 };
  const records = { 'naruto::3': history(1) };
  const result = await render({ match, records, syncAccountActive: true,
    watchProjection: { snapshot: { history_adopted: false } }, bulk: { 1: { episode: 4, position_sec: 120, watched_at: '2026-01-01T00:00:00Z' } } });
  assert.ok(result.textContent.includes('2:00'));
  // Playing without a snapshot from page open: nothing to show, live progress is in the player card.
  assert.equal((await render({ match, records, playing: true })).hidden, true);
  // Playing with the snapshot taken when this page opened: show it, not the live history.
  const atOpen = { navigationToken: 'nav-1', animeId: 1, episode: 2, position: 1386, voice: 'AniLibria', at: null };
  const kept = await render({ match, records, playing: true, tabState: { navigationToken: 'nav-1', resumeAtOpen: atOpen } });
  assert.equal(kept.hidden, false);
  assert.ok(kept.textContent.includes('episodeLabel:2') && kept.textContent.includes('23:06'));
  assert.ok(kept.textContent.includes('AniLibria'));
  // A snapshot from another navigation or another anime is ignored.
  for (const stale of [{ ...atOpen, navigationToken: 'nav-0' }, { ...atOpen, animeId: 2 }]) {
    const hidden = await render({ match, records, playing: true, tabState: { navigationToken: 'nav-1', resumeAtOpen: stale } });
    assert.equal(hidden.hidden, true);
  }
});

test('adopted closed and incomplete snapshots explain why episode 9 comes from fallback', () => {
  const local = { ...history(101, 217), episode: 9, voice: 'AnimeVost', lastWatchedAt: Date.parse('2026-12-04T12:00:00Z') };
  const progress = { episode: 9, position_sec: 217, voice: 'AnimeVost', watched_at: '2026-12-04T12:00:00Z' };
  const closed = projection => { projection.snapshot.origins[0].state.current = null; projection.snapshot.cycles = []; };
  for (const [reason, change] of [
    ['no-completed-point', closed],
    ['incomplete-origins', projection => { closed(projection); projection.snapshot.page.has_more = true; }],
    ['incomplete-origins', projection => { closed(projection); projection.snapshot.page.origins_total = 2; }],
    ['foreground-mismatch', projection => { projection.snapshot.foreground.cycle_id = projection.snapshot.origins[0].state.current.cycle_id; }],
    ['pending', projection => { projection.pending = true; }],
    ['not-ready', projection => { projection.snapshot.readiness = 'reconciliation_required'; }],
    ['invalid-origin', projection => { projection.snapshot.origins[0].state.version = -1; }],
  ]) {
    const projection = cycleResumeProjection();
    change(projection);
    for (const source of ['browser', 'account']) {
      const result = AniRekoActivity.resolveResume({ projection, userId: 18, animeId: 101,
        records: source === 'browser' ? [local] : [], progress: source === 'account' ? progress : null });
      assert.equal(result.cycleReason, reason);
      assert.equal(result.point.source, source);
      assert.equal(result.point.episode, 9);
      assert.equal(result.point.position, 217);
    }
  }
});
