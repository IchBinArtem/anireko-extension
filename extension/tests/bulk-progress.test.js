const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
function storage(seed = {}) {
  const data = structuredClone(seed);
  return {
    async get(keys) { return Object.fromEntries((Array.isArray(keys) ? keys : [keys]).filter(k => Object.hasOwn(data, k)).map(k => [k, structuredClone(data[k])])); },
    async set(items) { Object.assign(data, structuredClone(items)); },
    async remove(keys) { for (const key of Array.isArray(keys) ? keys : [keys]) delete data[key]; },
    async clear() { for (const key of Object.keys(data)) delete data[key]; },
    async setAccessLevel() {}, data,
  };
}
function worker(local = storage(), session = storage()) {
  Object.assign(local.data, { 'privacy-consent': { version: 1, acceptedAt: Date.now() },
    'auto-mark': true, 'sync-account': { id: 1 } });
  const chrome = { runtime: { id: 'id', onMessage: { addListener() {} } },
    storage: { local, session, onChanged: { addListener(fn) { local.changed = fn; } } },
    tabs: { onRemoved: { addListener() {} }, query: async () => [] }, action: {} };
  const context = vm.createContext({ chrome, console, crypto: require('node:crypto').webcrypto, URL, URLSearchParams,
    TextEncoder, AbortSignal, setTimeout, fetch: async () => { throw Error('unexpected fetch'); } });
  context.importScripts = (...files) => files.forEach(file => {
    if (file === 'lib/api-client.js') context.AniRekoApiClient = { create: () => ({ request: (...args) => {
      if (args[0] === 'session-info') {
        context.sessionRequests++;
        return Promise.resolve({ ok: true, payload: { success: true, user: { id: context.userId } } });
      }
      return context.fixtureRequest(...args);
    } }) };
    else vm.runInContext(fs.readFileSync(path.join(root, file), 'utf8'), context);
  });
  vm.runInContext(fs.readFileSync(path.join(root, 'service-worker.js'), 'utf8'), context);
  context.sessionRequests = 0;
  context.userId = 1;
  return context;
}
const message = { type: 'popup-progress-all', expectedUserId: 1, purpose: 'activity' };

test('list mark requests coalesce and serve only the requested, drawable result', async () => {
  const context = worker();
  let calls = 0;
  context.fixtureRequest = async (action, input) => {
    calls++;
    assert.equal(action, 'list-marks');
    assert.deepEqual({ ...input }, { expectedUserId: 1 });
    return { ok: true, status: 200, payload: { version: 1, user_id: 1, truncated: false, items: [
      { anime_id: 1, status: 'completed', episode: null, keys: ['completed title'] },
      { anime_id: 2, status: 'watching', episode: null, keys: ['unknown episode'] },
    ] } };
  };
  assert.equal((await context.listMarksReply([])).enabled, true);
  assert.equal(context.sessionRequests + calls, 0);
  const replies = await Promise.all([
    context.listMarksReply([['unlisted']]),
    context.listMarksReply([['completed title'], ['completed title', 'unknown episode'], ['unlisted']]),
  ]);
  assert.equal(calls, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(replies.map(reply => reply.matches))),
    [[null], [{ status: 'completed', episode: null }, null, null]]);
});

test('missing list marks endpoint stays quiet across worker restart and switch changes', async () => {
  const session = storage();
  const context = worker(storage(), session);
  let calls = 0;
  context.fixtureRequest = async () => { calls++; return { ok: false, status: 404 }; };
  const candidate = [['some title']];
  assert.equal((await context.listMarksReply(candidate)).available, false);
  assert.ok(session.data['list-marks-missing-v1'] > Date.now() + 23 * 3600_000);
  const restarted = worker(storage(), session);
  restarted.fixtureRequest = context.fixtureRequest;
  assert.equal((await restarted.listMarksReply(candidate)).available, false);
  restarted.clearListMarks();
  assert.equal((await restarted.listMarksReply(candidate)).available, false);
  assert.equal(calls, 1);
  assert.equal(restarted.sessionRequests, 0);
  restarted.nowAfter404 = session.data['list-marks-missing-v1'] + 1;
  vm.runInContext('Date.now = () => nowAfter404', restarted);
  restarted.fixtureRequest = async () => {
    calls++;
    return { ok: true, status: 200, payload: { version: 1, user_id: 1, truncated: false, items: [] } };
  };
  assert.equal((await restarted.listMarksReply(candidate)).available, true);
  assert.equal(calls, 2);
});

test('a delayed marks reply and worker restart preserve its request-start expiry', async () => {
  const session = storage();
  const start = Date.now();
  const ttl = 30 * 60_000;
  const clock = (context, now) => {
    context.marksClock = now;
    vm.runInContext('Date.now = () => marksClock', context);
  };
  const context = worker(storage(), session);
  clock(context, start);
  const groups = [['some title']];
  let calls = 0;
  context.fixtureRequest = async () => {
    calls++;
    context.marksClock += 7 * 60_000;
    return { ok: true, status: 200, payload: { version: 1, user_id: 1, truncated: false, items: [] } };
  };
  assert.equal((await context.listMarksReply(groups)).expiresAt, start + ttl);
  const restored = worker(storage(), session);
  clock(restored, start + ttl - 1);
  restored.fixtureRequest = async () => { calls++; return { ok: false, status: 503 }; };
  assert.equal((await restored.listMarksReply(groups)).expiresAt, start + ttl);
  assert.equal(calls, 1);
  restored.marksClock = start + ttl;
  assert.equal((await restored.listMarksReply(groups)).available, false);
  assert.equal((await restored.listMarksReply(groups)).available, false);
  assert.equal(calls, 2);
});

test('an already expired response or a cache without request provenance is never served', async () => {
  const start = Date.now();
  const payload = { version: 1, user_id: 1, truncated: false, items: [] };
  const session = storage({ 'list-marks-cache-v1': { userId: 1, payload, fetchedAt: start } });
  const context = worker(storage(), session);
  context.marksClock = start;
  vm.runInContext('Date.now = () => marksClock', context);
  let calls = 0;
  context.fixtureRequest = async () => {
    calls++;
    context.marksClock += 30 * 60_000;
    return { ok: true, status: 200, payload };
  };
  assert.equal((await context.listMarksReply([['some title']])).available, false);
  assert.equal(calls, 1);
  assert.equal(session.data['list-marks-cache-v1'].payload, undefined);
});

test('marks denial only clears marks, preserving the restored account for an authoritative history 401', async () => {
  const snapshot = { fetchedAt: Date.now(), user: { id: 1, name: 'User' } };
  const session = storage({ 'popup-session-info-v1': snapshot });
  const context = worker(storage(), session);
  context.fixtureRequest = async action => {
    assert.equal(action, 'list-marks');
    return { ok: false, status: 401 };
  };
  assert.equal((await context.listMarksReply([['some title']])).available, false);
  assert.deepEqual(session.data['popup-session-info-v1'], snapshot);
  assert.equal(context.sessionRequests, 0);
});

test('only the latest generation can publish after delayed A/B/C/B requests', async () => {
  const local = storage();
  const session = storage();
  const context = worker(local, session);
  let entered, release;
  const dispatched = new Promise(resolve => { entered = resolve; });
  const held = new Promise(resolve => { release = resolve; });
  const owners = [];
  context.fixtureRequest = async (action, { expectedUserId }) => {
    assert.equal(action, 'list-marks');
    owners.push(expectedUserId);
    if (expectedUserId === 1) { entered(); await held; }
    return { ok: true, status: 200, payload: { version: 1, user_id: expectedUserId, truncated: false, items: [
      { anime_id: expectedUserId, status: 'watching', episode: expectedUserId, keys: ['some title'] },
    ] } };
  };
  const request = () => context.listMarksReply([['some title']]);
  const a = request();
  await dispatched;
  function switchTo(id) {
    const oldValue = local.data['sync-account'];
    local.data['sync-account'] = { id };
    context.userId = id;
    context.noteSessionIdentity({ ok: true, payload: { success: true, user: { id } } });
    local.changed({ 'sync-account': { oldValue, newValue: { id } } }, 'local');
    return request();
  }
  const b = switchTo(2), c = switchTo(3), latest = switchTo(2);
  release();
  for (const result of await Promise.all([a, b, c])) assert.equal(result.available, false);
  assert.equal((await latest).matches[0].episode, 2);
  assert.deepEqual(owners, [1, 2]);
  assert.equal(session.data['list-marks-cache-v1'].userId, 2);
});

test('persisted opt-out blocks marks and session traffic even with candidate keys', async () => {
  const session = storage();
  const local = storage({ 'list-marks': false });
  for (const context of [worker(local, session), worker(local, session)]) {
    context.fixtureRequest = async () => assert.fail('Unexpected marks request');
    assert.equal((await context.listMarksReply([])).enabled, false);
    assert.equal((await context.listMarksReply([['some title']])).available, false);
    assert.equal(context.sessionRequests, 0);
  }
});
test('coalesces concurrent callers and records admission before dispatch', async () => {
  const local = storage(), context = worker(local);
  let calls = 0, release;
  const wait = new Promise(resolve => { release = resolve; });
  context.fixtureRequest = async () => { calls++; assert.ok(local.data['resume-bulk'].attemptedAt); await wait; return { ok: true, status: 200, payload: { progress_all: {} } }; };
  const requests = [context.handlePopupRequest(message), context.handlePopupRequest({ ...message, purpose: 'resume' }), context.handlePopupRequest({ ...message, force: true })];
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls, 1); release();
  for (const response of await Promise.all(requests)) assert.equal(response.ok, true);
  assert.equal(context.sessionRequests, 1);
  assert.equal(local.data['resume-bulk'].fetchedAt > 0, true);
});
test('storage failure prevents dispatch and restart respects persisted floor', async () => {
  const local = storage(), context = worker(local); let calls = 0;
  context.fixtureRequest = async () => { calls++; return { ok: true, status: 200, payload: { progress_all: {} } }; };
  const original = local.set; local.set = async () => { throw Error('storage'); };
  await assert.rejects(context.handlePopupRequest(message)); assert.equal(calls, 0);
  local.set = original; local.data['resume-bulk'] = { attemptedAt: Date.now(), retryAt: Date.now() + 60000 };
  const restarted = worker(local); restarted.fixtureRequest = context.fixtureRequest;
  const result = await restarted.handlePopupRequest({ ...message, force: true });
  assert.equal(result.status, 429); assert.equal(calls, 0);
});
test('malformed response preserves old cache and failed cooldown', async () => {
  const old = { userId: 1, byAnime: {}, fetchedAt: Date.now() - 86400001 };
  const local = storage({ 'resume-bulk': old }), context = worker(local);
  context.fixtureRequest = async () => ({ ok: true, status: 200, payload: { progress_all: [] } });
  const result = await context.handlePopupRequest(message);
  assert.equal(result.ok, true); assert.equal(result.payload.cached, true);
  assert.equal(local.data['resume-bulk'].fetchedAt, old.fetchedAt);
  assert.ok(local.data['resume-bulk'].retryAt > Date.now());
});
test('429 retry-after persists and rollback cannot bypass admission', async () => {
  const local = storage(), context = worker(local); let calls = 0;
  context.fixtureRequest = async () => { calls++; return { ok: false, status: 429, retryAfterMs: 180000, payload: null }; };
  assert.equal((await context.handlePopupRequest(message)).status, 429);
  assert.ok(local.data['resume-bulk'].retryAt >= Date.now() + 899000);
  assert.equal(local.data['resume-bulk'].fetchedAt, undefined);
  assert.equal(context.sessionRequests, 1);
  local.data['resume-bulk'].attemptedAt = Date.now() + 100000;
  local.data['resume-bulk'].retryAt = 0;
  const restarted = worker(local); restarted.fixtureRequest = context.fixtureRequest;
  assert.equal((await restarted.handlePopupRequest({ ...message, force: true })).status, 429);
  assert.equal(calls, 1);
});
test('revoked account while response is pending neither returns nor publishes it', async () => {
  const local = storage(), context = worker(local); let release, entered;
  const waiting = new Promise(resolve => { release = resolve; });
  const started = new Promise(resolve => { entered = resolve; });
  context.fixtureRequest = async () => { entered(); await waiting; return { ok: true, status: 200, payload: { progress_all: {} } }; };
  const pending = context.handlePopupRequest(message); await started;
  local.data['auto-mark'] = false; release();
  assert.equal((await pending).status, 409);
  assert.equal(local.data['resume-bulk'].fetchedAt, undefined);
});
test('fresh resume uses valid title-less cache; over-cap response cannot replace it', async () => {
  const row = { episode: null, position_sec: 20, duration_sec: null, voice: null, watched_at: new Date().toISOString() };
  const local = storage({ 'resume-bulk': { userId: 1, byAnime: { 1: row }, fetchedAt: Date.now() } });
  const context = worker(local); let calls = 0;
  context.fixtureRequest = async () => { calls++; return { ok: true, status: 200, payload: {
    progress_all: Object.fromEntries(Array.from({ length: 501 }, (_, i) => [String(i + 1), row])) } }; };
  assert.equal((await context.handlePopupRequest({ ...message, purpose: 'resume' })).payload.cached, true);
  assert.equal(calls, 0);
  assert.equal(context.sessionRequests, 1);
  assert.equal((await context.handlePopupRequest({ ...message, force: true })).payload.cached, true);
  assert.equal(calls, 1);
  assert.equal(Object.keys(local.data['resume-bulk'].byAnime).length, 1);
});
test('consent revoked during the first local read prevents session and bulk requests', async () => {
  const local = storage(), context = worker(local); let release, entered, calls = 0;
  const wait = new Promise(resolve => { release = resolve; });
  const started = new Promise(resolve => { entered = resolve; });
  const get = local.get;
  local.get = async keys => { if (Array.isArray(keys) && keys.includes('privacy-consent')) { entered(); await wait; } return get(keys); };
  context.fixtureRequest = async () => { calls++; };
  const pending = context.handlePopupRequest(message); await started;
  local.data['privacy-consent'] = { version: 1, declinedAt: Date.now() }; release();
  assert.equal((await pending).status, 409);
  assert.equal(context.sessionRequests, 0); assert.equal(calls, 0);
});
test('clear during admission invalidates the flight before dispatch', async () => {
  const local = storage(), context = worker(local); let release, entered, calls = 0;
  const wait = new Promise(resolve => { release = resolve; });
  const started = new Promise(resolve => { entered = resolve; });
  const set = local.set;
  local.set = async items => { if (items['resume-bulk']) { entered(); await wait; } return set(items); };
  context.fixtureRequest = async () => { calls++; };
  const pending = context.handlePopupRequest(message); await started;
  const clear = context.handlePopupRequest({ type: 'popup-delete-local-data' });
  release(); await clear;
  await assert.rejects(pending, /write_binding_changed/);
  assert.equal(calls, 0); assert.equal(local.data['resume-bulk'], undefined);
});
test('clear during network invalidates response without restoring deleted data', async () => {
  const local = storage(), context = worker(local); let release, entered;
  const wait = new Promise(resolve => { release = resolve; });
  const started = new Promise(resolve => { entered = resolve; });
  context.fixtureRequest = async () => { entered(); await wait; return { ok: true, status: 200, payload: { progress_all: {} } }; };
  const pending = context.handlePopupRequest(message); await started;
  await context.handlePopupRequest({ type: 'popup-delete-local-data' }); release();
  await assert.rejects(pending, /write_binding_changed/);
  assert.equal(local.data['resume-bulk'], undefined);
});
test('reentrant call from the first storage read joins the reserved flight', async () => {
  const local = storage(), context = worker(local); let joined, calls = 0;
  const get = local.get;
  local.get = keys => {
    if (!joined) joined = context.handlePopupRequest({ ...message, force: true });
    return get(keys);
  };
  context.fixtureRequest = async () => { calls++; return { ok: true, status: 200, payload: { progress_all: {} } }; };
  const first = context.handlePopupRequest(message);
  assert.equal((await first).ok, true);
  assert.equal((await joined).ok, true);
  assert.equal(calls, 1); assert.equal(context.sessionRequests, 1);
});
for (const status of [401, 409]) test(`server ${status} never publishes the old account cache`, async () => {
  const row = { episode: 1, position_sec: 20, duration_sec: null, voice: null, watched_at: new Date().toISOString() };
  const prior = { userId: 1, byAnime: { 1: row }, fetchedAt: Date.now() };
  const local = storage({ 'resume-bulk': prior }), context = worker(local);
  context.fixtureRequest = async () => ({ ok: false, status, payload: null });
  const response = await context.handlePopupRequest({ ...message, force: true });
  assert.equal(response.ok, false); assert.equal(response.status, status);
  assert.equal(response.payload.progress_all, undefined);
  assert.deepEqual(local.data['resume-bulk'].byAnime, prior.byAnime);
  assert.equal(local.data['resume-bulk'].fetchedAt, prior.fetchedAt);
  assert.ok(local.data['resume-bulk'].retryAt > Date.now());
  const restarted = worker(local);
  restarted.fixtureRequest = async () => { throw Error('cooldown must not dispatch'); };
  const afterRestart = await restarted.handlePopupRequest(message);
  assert.equal(afterRestart.status, status);
  assert.equal(afterRestart.payload.progress_all, undefined);
});
