const test = require('node:test');
const assert = require('node:assert/strict');
require('../lib/usage-stats.js');
const { create, siteHost, sampled, foundGroup } = globalThis.AniRekoUsageStats;

const MINUTE = 60_000;
const START = Date.parse('2026-12-25T10:00:00Z');
const plain = value => JSON.parse(JSON.stringify(value));
const settled = async () => { for (let i = 0; i < 30; i += 1) await new Promise(setImmediate); };

function area(data = {}) {
  return { data, reads: 0, writes: 0,
    async get(keys) { this.reads += 1; return plain(Object.fromEntries([keys].flat().filter(key => key in data).map(key => [key, data[key]]))); },
    async set(items) { this.writes += 1; Object.assign(data, plain(items)); },
    async clear() { for (const key of Object.keys(data)) delete data[key]; } };
}

const accepted = (diagnostics = true, fresh = true) => ({
  'privacy-consent': { version: 1, acceptedAt: 1, diagnostics }, 'start-screen': { version: 1, acceptedAt: 1, fresh } });

function setup({ local = accepted(), session = {}, policy = { history: true, sample_bps: 0 }, baseUrl = 'https://stats.example' } = {}) {
  const f = { time: START, calls: [], storage: { local: area(local), session: area(session) },
    basic: async () => ({ status: 200, json: async () => policy }), history: async () => ({ status: 202, json: async () => null }) };
  let id = 0;
  f.open = () => create({ storage: f.storage, now: () => f.time, build: '0.3.33', baseUrl,
    randomUUID: () => `${(id += 1).toString(16).padStart(8, '0')}-0000-4000-8000-000000000000`,
    fetchImpl: (url, init) => {
      const kind = url.split('/').pop();
      f.calls.push({ kind, url, init, body: JSON.parse(init.body) });
      return f[kind](init);
    } });
  f.stats = f.open();
  f.sent = kind => f.calls.filter(call => call.kind === kind).map(call => call.body);
  f.missing = async (key) => {
    await f.stats.page({ key, epoch: f.stats.epoch(), result: 'recognized', ms: 412 });
    f.time += 2000;
    assert.equal(await f.stats.press({ key, at: f.time }), true);
    f.time += 15_000;
    await f.stats.player({ key, readable: false, at: f.time, host: 'www.anime.example.org',
      probe: { videos: 0, iframes: [{ src: 'https://secret.example/path' }], shadowHosts: 1, customTags: ['private-tag'] } });
    await settled();
  };
  return f;
}

test('site names, sample and time groups follow the contract examples', () => {
  const label = 'a'.repeat(63);
  for (const [input, host] of [['example.org', 'example.org'], ['WWW.Example.ORG', 'example.org'], ['example.org:8443', 'example.org'],
    ['a.b.c.example.org', 'c.example.org'], ['www.a.b.example.org', 'b.example.org'], ['a.www.example.org', 'example.org'],
    ['xn--e1afmkfd.xn--p1ai', 'xn--e1afmkfd.xn--p1ai'], ['a.b.co.uk', 'b.co.uk'], ['192.168.0.1', null], ['192.168.0.1:8080', null],
    ['[::1]', null], ['[2001:db8::1]:443', null], ['localhost', null], ['localhost:3000', null], ['intranet', null], ['www.com', null],
    ['printer.local', null], ['a.b.corp.internal', null], ['app.localhost', null], ['site.test', null], ['nas.lan', null],
    ['a.b.router.home.arpa', null], ['a_b.example.org', null], ['-a.example.org', null], ['a..org', null], ['example.org.', null],
    [`${label}.org`, `${label}.org`], [`${label}a.org`, null], [`${label}.${label}.${label}.${label}.org`, null], ['', null]]) {
    assert.equal(siteHost(input), host, input);
  }
  for (const [head, bps, member] of [['00000000', 0, false], ['00000000', 1, true], ['000003e7', 1000, true], ['000003e8', 1000, false],
    ['0000270f', 9999, false], ['0000270f', 10000, true], ['00002710', 1, true], ['80000000', 3648, false], ['80000000', 3649, true],
    ['ffffffff', 7295, false], ['FFFFFFFF', 7296, true]]) {
    assert.equal(sampled(`${head}-0000-4000-8000-000000000000`, bps), member, `${head} ${bps}`);
  }
  for (const [ms, group] of [[0, 0], [999.9, 0], [1000, 1], [2999, 1], [3000, 2], [9999, 2], [10000, 3], [15000, 3], [15000.1, null]]) {
    assert.equal(foundGroup(ms), group, String(ms));
  }
});

test('a user of an earlier version is counted at once, without detailed statistics', async () => {
  for (const start of [{}, { 'start-screen': { version: 1 } }]) {
    const f = setup({ local: { 'privacy-consent': { version: 1, acceptedAt: 1, diagnostics: true }, ...start } });
    await f.stats.activity();
    await f.missing('a').catch(() => {});
    assert.deepEqual(f.sent('basic').map(({ event, stats }) => [event, stats]), [['launch', false], ['day_returning', false]]);
    assert.equal(f.storage.local.data['usage-stats'].record, null);
    assert.equal(f.sent('history').length, 0);
  }
  const refused = setup({ local: { 'privacy-consent': { version: 1, declinedAt: 1 } } });
  await refused.stats.activity();
  assert.equal(refused.calls.length, 0);
});

test('a late answer to an earlier request does not replace the newer policy', async () => {
  const f = setup();
  const answers = [];
  f.basic = () => new Promise(done => answers.push(policy => done({ status: 200, json: async () => policy })));
  const opened = f.stats.activity();
  while (answers.length < 2) await new Promise(setImmediate);
  answers[1]({ history: false, sample_bps: 0 });
  await settled();
  answers[0]({ history: true, sample_bps: 10_000 });
  await opened;
  assert.equal(f.storage.local.data['usage-stats'].policy.history, false);
});

test('without a collector address nothing is read, stored or sent', async () => {
  const f = setup({ baseUrl: null });
  await f.stats.activity();
  await f.stats.page({ key: 'a', epoch: 0, result: 'not_found', ms: 1 });
  await f.stats.apiError('search', 500);
  assert.equal(await f.stats.press({ key: 'a', at: START }), false);
  assert.equal(await f.stats.change(async () => 'done'), 'done');
  assert.deepEqual([f.calls.length, f.storage.local.reads, f.storage.session.reads], [0, 0, 0]);
});

test('nothing is counted before AniReko is turned on or after a refusal', async () => {
  for (const local of [{}, { 'start-screen': { version: 1 } }, { ...accepted(), 'privacy-consent': { version: 1, declinedAt: 1 } }]) {
    const f = setup({ local });
    await f.stats.activity();
    await f.stats.page({ key: 'a', epoch: f.stats.epoch(), result: 'not_found', ms: 1 });
    await settled();
    assert.equal(f.calls.length, 0);
  }
});

test('launches and days are counted once, a lost request is not repeated', async () => {
  const f = setup();
  f.basic = async () => { throw new Error('offline'); };
  await f.stats.activity();
  await settled();
  assert.deepEqual(f.sent('basic').map(body => body.event).sort(), ['day_new', 'launch']);
  assert.deepEqual(f.calls[0].body, { v: 1, project: 'anireko_extension', build: '0.3.33', event: 'launch', stats: true });
  assert.equal(f.calls[0].init.credentials, 'omit');
  // A stopped worker is not a new launch.
  f.stats = f.open();
  await f.stats.activity();
  await settled();
  assert.equal(f.calls.length, 2);
  // A new browser session on the same day, then the next day.
  await f.storage.session.clear();
  f.stats = f.open();
  await f.stats.activity();
  f.time += 24 * 60 * MINUTE;
  await f.stats.activity();
  await settled();
  assert.deepEqual(f.sent('basic').slice(2).map(body => body.event), ['launch', 'day_returning']);
  // The clock went back: the day was already counted.
  f.time -= 24 * 60 * MINUTE;
  await f.stats.activity();
  await settled();
  assert.equal(f.calls.length, 4);
});

test('an updated copy starts as returning and a switched off copy sends no details', async () => {
  const f = setup({ local: accepted(false, false) });
  await f.stats.activity();
  await f.stats.page({ key: 'a', epoch: f.stats.epoch(), result: 'not_found', ms: 1 });
  await f.stats.report('a', 'page');
  await settled();
  assert.deepEqual(f.sent('basic').map(body => [body.event, body.stats]).sort(), [['day_returning', false], ['launch', false]]);
  assert.equal(f.sent('history').length, 0);
  assert.equal(f.storage.local.data['usage-stats'].record, null);
});

test('messages of a busy page read storage once a minute', async () => {
  const f = setup();
  await f.stats.activity();
  await settled();
  const reads = f.storage.local.reads;
  for (let i = 0; i < 1000; i += 1) await f.stats.activity();
  assert.equal(f.storage.local.reads, reads);
});

test('a failed player sends exactly the agreed fields and the next day sends totals', async () => {
  const f = setup();
  await f.stats.activity();
  await settled();
  await f.missing('a');
  const [upload] = f.sent('history');
  assert.deepEqual(upload, { v: 1, project: 'anireko_extension', build: '0.3.33', session: '00000001-0000-4000-8000-000000000000',
    id: '00000002-0000-4000-8000-000000000000', seq: 1, gap: false, events: [
      { t: 0, n: 'page', result: 'recognized', ms: 400, pg: 1 },
      { t: 17000, n: 'player', result: 'missing', ms: 15000, videos: 0, frames: 1, shadow: 1, host: 'anime.example.org', pg: 1 }] });
  // The same page counts once.
  await f.stats.page({ key: 'a', epoch: f.stats.epoch(), result: 'recognized', ms: 1 });
  assert.equal(await f.stats.press({ key: 'a', at: f.time }), false);
  await f.stats.page({ key: 'b', epoch: f.stats.epoch(), result: 'recognized', ms: 1 });
  await f.stats.press({ key: 'b', at: f.time });
  await f.stats.player({ key: 'b', readable: true, at: f.time + 1200 });
  f.time += 24 * 60 * MINUTE;
  await f.stats.activity();
  await settled();
  assert.deepEqual(f.sent('basic').at(-1).totals, { day: '2026-12-25', build: '0.3.33', recognized: 2, ambiguous: 0,
    not_found: 0, found_ms: [0, 1, 0, 0], missing: 1 });
});

test('a working session outside the sample is never sent', async () => {
  const f = setup();
  await f.stats.activity();
  await settled();
  for (let i = 0; i < 30; i += 1) await f.stats.page({ key: `p${i}`, epoch: f.stats.epoch(), result: 'recognized', ms: 1 });
  f.time += 20 * MINUTE;
  await f.stats.activity();
  await settled();
  assert.equal(f.sent('history').length, 0);
});

test('leaving early or a page without anything like a player is no attempt', async () => {
  const f = setup();
  await f.stats.activity();
  await settled();
  await f.stats.page({ key: 'a', epoch: f.stats.epoch(), result: 'recognized', ms: 1 });
  await f.stats.press({ key: 'a', at: f.time });
  await f.stats.player({ key: 'a', readable: false, at: f.time + 15_000, host: 'example.org', probe: { videos: 0, iframes: [], shadowHosts: 0, customTags: [] } });
  await settled();
  assert.equal(f.sent('history').length, 0);
  assert.equal(f.storage.local.data['usage-stats'].record.missing, 0);
});

test('switching off aborts, forgets the history and drops a late answer', async () => {
  const f = setup();
  await f.stats.activity();
  await settled();
  let aborted = false;
  f.history = init => new Promise((done, fail) => init.signal.addEventListener('abort', () => { aborted = true; fail(new Error('aborted')); }));
  const epoch = f.stats.epoch();
  const pending = f.missing('a');
  await settled();
  await f.stats.change(() => f.storage.local.set({ 'privacy-consent': { version: 1, acceptedAt: 1, diagnostics: false } }));
  await pending;
  assert.equal(aborted, true);
  assert.equal(f.storage.session.data['usage-history'].history, null);
  await f.stats.change(() => f.storage.local.set({ 'privacy-consent': { version: 1, acceptedAt: 1, diagnostics: true } }));
  await f.stats.page({ key: 'late', epoch, result: 'not_found', ms: 1 });
  await settled();
  assert.equal(f.storage.local.data['usage-stats'].record, null);
  assert.equal(f.sent('history').length, 1);
});

test('deleting all data leaves nothing behind and stops counting', async () => {
  const f = setup();
  await f.stats.activity();
  await settled();
  const calls = f.calls.length;
  await f.stats.change(() => Promise.all([f.storage.local.clear(), f.storage.session.clear()]));
  await f.stats.apiError('search', 500);
  f.time += 2 * MINUTE;
  await f.stats.activity();
  await settled();
  assert.equal(f.calls.length, calls);
  assert.deepEqual(f.storage.local.data, {});
});

test('a late counter answer brings nothing back after a deletion or a refusal', async () => {
  for (const operation of ['delete', 'refuse']) {
    const f = setup({ local: accepted(false) });
    const answers = [];
    f.basic = () => new Promise(done => answers.push(done));
    const pending = f.stats.activity();
    await settled();
    assert.equal(answers.length, 2);
    await f.stats.change(() => (operation === 'delete' ? Promise.all([f.storage.local.clear(), f.storage.session.clear()])
      : f.storage.local.set({ 'privacy-consent': { version: 1, declinedAt: 2 } })));
    assert.equal(f.calls.every(call => call.init.signal.aborted), true);
    const before = plain([f.storage.local.data, f.storage.session.data]);
    for (const done of answers) done({ status: 200, json: async () => ({ history: true, sample_bps: 0 }) });
    await pending;
    assert.deepEqual([f.storage.local.data, f.storage.session.data], before, operation);
  }
});

test('broken statistics storage does not stop a deletion', async () => {
  const f = setup();
  f.storage.session.get = async () => { throw new Error('broken'); };
  assert.equal(await f.stats.change(async () => { await f.storage.local.clear(); return 'done'; }), 'done');
  assert.deepEqual(f.storage.local.data, {});
});

test('details from before a switch off are never sent, also when storage failed meanwhile', async () => {
  const f = setup();
  await f.stats.activity();
  await settled();
  await f.stats.page({ key: 'old', epoch: f.stats.epoch(), result: 'recognized', ms: 1 });
  const turn = diagnostics => f.stats.change(() => f.storage.local.set({ 'privacy-consent': { version: 1, acceptedAt: 1, diagnostics } }));
  const { get } = f.storage.session;
  f.storage.session.get = async () => { throw new Error('broken'); };
  await turn(false);
  f.storage.session.get = get;
  await turn(true);
  await f.stats.apiError('search', 500, f.stats.epoch());
  await settled();
  assert.deepEqual(f.sent('history').flatMap(body => body.events.map(event => event.n)), ['api_error']);
  assert.equal(f.storage.local.data['usage-stats'].record, null);
});

test('a request that failed after the switch changed is not recorded', async () => {
  const f = setup();
  await f.stats.activity();
  await settled();
  const epoch = f.stats.epoch();
  for (const diagnostics of [false, true]) {
    await f.stats.change(() => f.storage.local.set({ 'privacy-consent': { version: 1, acceptedAt: 1, diagnostics } }));
  }
  // The new choice needs its own policy before any history.
  await f.stats.apiError('search', 500, epoch);
  await settled();
  assert.equal(f.sent('history').length, 0);
  await f.stats.apiError('search', 500, f.stats.epoch());
  await settled();
  assert.equal(f.sent('history').length, 1);
});

test('a player that started after the wait is missing even when the timer is late', async () => {
  const f = setup();
  await f.stats.activity();
  await settled();
  await f.stats.page({ key: 'a', epoch: f.stats.epoch(), result: 'recognized', ms: 1 });
  await f.stats.press({ key: 'a', at: START });
  await f.stats.player({ key: 'a', readable: true, at: START + 20_000 });
  await f.stats.player({ key: 'a', readable: true, at: START + 21_000, host: 'example.org', probe: { videos: 1 } });
  const { found_ms, missing } = f.storage.local.data['usage-stats'].record;
  assert.deepEqual([found_ms, missing], [[0, 0, 0, 0], 1]);
});

test('the end of another wait does not use up a press', async () => {
  const f = setup();
  await f.stats.activity();
  await settled();
  await f.stats.page({ key: 'a', epoch: f.stats.epoch(), result: 'recognized', ms: 1 });
  await f.stats.press({ key: 'a', at: START });
  const end = at => f.stats.player({ key: 'a', readable: false, at, host: 'example.org', probe: { videos: 1 } });
  await end(START - 1);
  await end(START + 5000);
  await settled();
  assert.equal(f.sent('history').length, 0);
  await end(START + 14_999);
  await settled();
  assert.equal(f.sent('history').length, 1);
  assert.equal(f.storage.local.data['usage-stats'].record.missing, 1);
});

test('a quiet minute writes nothing', async () => {
  const f = setup();
  await f.stats.activity();
  await f.stats.page({ key: 'a', epoch: f.stats.epoch(), result: 'recognized', ms: 1 });
  await settled();
  const writes = () => [f.storage.local.writes, f.storage.session.writes];
  const before = writes();
  f.time += 2 * MINUTE;
  await f.stats.activity();
  await settled();
  assert.deepEqual(writes(), before);
});

test('an upload is repeated byte for byte, at most three times, also by a new worker', async () => {
  const f = setup();
  await f.stats.activity();
  await settled();
  f.history = async () => ({ status: 503, headers: { get: () => null }, json: async () => null });
  await f.missing('a');
  for (let i = 0; i < 5; i += 1) {
    f.time += 2 * MINUTE;
    f.stats = f.open();
    await f.stats.activity();
    await settled();
  }
  const uploads = f.calls.filter(call => call.kind === 'history').map(call => call.init.body);
  assert.equal(uploads.length, 3);
  assert.equal(new Set(uploads).size, 1);
  f.history = async () => ({ status: 202, json: async () => null });
  await f.stats.apiError('search', 0);
  await settled();
  assert.deepEqual(f.sent('history').at(-1).gap, true);
});

test('the server can stop the history', async () => {
  const f = setup();
  await f.stats.activity();
  await settled();
  f.history = async () => ({ status: 403, json: async () => ({ history: false, sample_bps: 0 }) });
  await f.missing('a');
  assert.equal(f.storage.session.data['usage-history'].history, null);
  f.time += 20 * MINUTE;
  await f.stats.apiError('search', 500);
  await settled();
  assert.equal(f.sent('history').length, 1);
});
