const test = require('node:test');
const assert = require('node:assert/strict');
require('../lib/list-marks.js');
require('../lib/trust.js');
require('../lib/api-client.js');
const vectors = require('./list-marks-key-vectors.json');

const marks = globalThis.AniRekoListMarks;
const completed = { anime_id: 1, status: 'completed', episode: null, keys: ['some title', 'an alias'] };
const watching = { anime_id: 2, status: 'watching', episode: 12, keys: ['other title'] };
const unknown = { anime_id: 3, status: 'watching', episode: null, keys: ['unknown episode'] };
const payload = { version: 1, user_id: 18, truncated: false, items: [completed, watching, unknown] };

test('shared key contract preserves years and seasons and strips only bracketed progress from page titles', () => {
  for (const { title, key } of vectors) assert.equal(marks.keyFor(title), key);
  assert.deepEqual(marks.titleKeys('Имя [ТВ-2] [1-14 из 24] / Some Title (2011)'), [
    'имя тв 2', 'some title 2011',
  ]);
  assert.equal(marks.keyFor('x!'), '');
});

test('unambiguous exact aliases converge, unknown episodes and collisions do not draw marks', () => {
  const index = marks.buildIndex(payload, 18);
  const find = title => marks.resolveMark(marks.titleKeys(title), index);
  assert.deepEqual(find('Some Title / An Alias'), { status: 'completed', episode: null });
  assert.equal(find('Other Title').episode, 12);
  assert.equal(find('Some Title II'), null);
  assert.equal(find('Some Title / Other Title'), null);
  assert.equal(find('Some Title / Unlisted Alias'), null);
  assert.equal(find('Some Title / x'), null);
  assert.equal(find('Unknown Episode'), null);
  assert.equal(find('Some Title / Unknown Episode'), null);
  assert.equal(marks.buildIndex(payload, 19), null);
  assert.equal(marks.buildIndex({ ...payload, items: [{ ...watching, episode: '12' }] }, 18), null);
  assert.equal(marks.buildIndex({ ...payload, items: [{ ...watching, keys: Array(7).fill('bad') }] }, 18), null);
  const collision = marks.buildIndex({ ...payload, items: [completed, { ...watching, keys: ['some title'] }] }, 18);
  assert.equal(collision.has('some title'), false);
});

test('marks messages are bounded and allowed only from active third-party top frames', () => {
  const { validListMarksMessage } = globalThis.AniRekoTrust;
  const sender = { id: 'extension', frameId: 0, documentId: 'native', documentLifecycle: 'active',
    url: 'https://fixture.test/list', tab: { id: 7, url: 'https://fixture.test/new' } };
  const message = { type: 'list-marks', keys: [['some title']] };
  assert.equal(validListMarksMessage(message, sender, 'extension'), true);
  assert.equal(validListMarksMessage({ ...message, keys: [] }, sender, 'extension'), true);
  for (const bad of [{ frameId: 1 }, { documentLifecycle: 'cached' }, { id: 'site' },
    { tab: { id: 7, url: 'https://other.test' } },
    { url: 'https://www.anireko.com', tab: { id: 7, url: 'https://www.anireko.com' } }]) {
    assert.equal(validListMarksMessage(message, { ...sender, ...bad }, 'extension'), false);
  }
  for (const keys of [Array(81).fill(['some title']), [Array(81).fill('some title')],
    [['a'.repeat(541)]], [['Some Title']], [['ok']], ['some title'], [[]]]) {
    assert.equal(validListMarksMessage({ ...message, keys }, sender, 'extension'), false);
  }
});

test('marks API sends the expected account only and honors Retry-After', async () => {
  const client = globalThis.AniRekoApiClient.create({ baseUrl: 'https://anireko.com',
    fetchImpl: async (url, init) => {
      assert.equal(url, 'https://anireko.com/api/extension/list-marks.php?expected_user_id=18');
      assert.equal(init.credentials, 'include');
      assert.equal(init.method ?? 'GET', 'GET');
      return new Response(JSON.stringify(payload), { headers: { 'Retry-After': '120' } });
    } });
  await assert.rejects(client.request('list-marks', { expectedUserId: 0 }), /payload_invalid/u);
  const result = await client.request('list-marks', { expectedUserId: 18, keys: ['page title'] });
  assert.deepEqual(result.payload, payload);
  assert.equal(result.retryAfterMs, 120_000);
});
