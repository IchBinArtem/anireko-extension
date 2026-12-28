const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');

const publicSecretPatterns = {
  cookie: /\b(?:cookie|unlock)\s*=\s*["']?[\w%+/.-]{8,}/iu,
  bearer: /\bBearer\s+[\w./+-]{16,}/iu,
  credential: /\b(?:password|passwd|api[_-]?key|client_secret|refresh_token)["']?\s*[:=]\s*["'][^"'\r\n]{8,}["']/iu,
  privateKey: /-----BEGIN (?:[A-Z]+ )*PRIVATE KEY-----/u,
  providerToken: /\b(?:ghp_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,}|AIza[A-Za-z0-9_-]{35}|sk-[A-Za-z0-9_-]{24,})\b/u,
  stagingHeaders: /staging\.anireko\.com[^\r\n]*\b(?:Cookie|Authorization)\s*:/iu,
};

function assertNoPublicSecrets(relative, text) {
  // Repeated hex characters are deterministic test fixtures, not credentials.
  const content = text.replace(/\b([a-f0-9])\1{63}\b/giu, '');
  for (const [type, pattern] of Object.entries(publicSecretPatterns)) {
    assert.ok(!pattern.test(content), `${relative}: possible ${type} secret`);
  }
}

test('public scan rejects a staged access cookie without printing its value', () => {
  const fakeHeader = ['Cookie: unlock', 'example-test-value'].join('=');
  assert.throws(() => assertNoPublicSecrets('public.js', fakeHeader), /public\.js: possible cookie secret/u);
});

test('popup layout drops the legacy account prompt and is removed with local data', () => {
  const popup = fs.readFileSync(path.join(__dirname, '..', 'popup.js'), 'utf8');
  assert.match(popup, /delete layout\.syncPromptDetail;\s*saveLayout\(\)/u);
  assert.doesNotMatch(popup, /layout\.syncPromptDetail\s*=(?!=)/u);
  assert.match(popup, /requestBackground\('popup-delete-local-data'\)[\s\S]*?localStorage\.removeItem\(LAYOUT_KEY\)/u);
});

function load(file, extras = {}) {
  const context = vm.createContext({ console, URL, ...extras });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', file), 'utf8'), context);
  return context;
}

test('store manifest retains native host controls and limits the Dream Cast MAIN observer', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'manifest.json'), 'utf8'));
  assert.deepEqual(manifest.permissions, ['storage']);
  assert.deepEqual(manifest.host_permissions, ['<all_urls>']);
  assert.equal(manifest.default_locale, 'en');
  assert.equal(manifest.name, '__MSG_extensionName__');
  assert.equal(manifest.description, '__MSG_extensionDescription__');
  assert.equal(manifest.action.default_title, '__MSG_extensionName__');
  assert.equal(manifest.optional_host_permissions, undefined);
  assert.equal(manifest.incognito, 'not_allowed');
  assert.deepEqual(manifest.content_scripts, [{
    matches: ['*://dreamerscast.com/home/release/*'],
    js: ['content/dreamcast-main.js'],
    world: 'MAIN',
    all_frames: false,
    run_at: 'document_start',
  }, {
    matches: ['<all_urls>'],
    js: ['lib/recognition.js', 'lib/progress.js', 'content/media-detector.js'],
    all_frames: true,
    match_origin_as_fallback: true,
    run_at: 'document_start',
  }, {
    matches: ['http://*/*', 'https://*/*'],
    exclude_matches: ['*://*.anireko.com/*'],
    js: ['lib/list-marks.js', 'content/list-marks.js'],
    all_frames: false,
    run_at: 'document_idle',
  }]);
});

test('sensor messages require the real sender origin, top frame and fresh document token', () => {
  let now = 1_800_000_000_000;
  const trust = load('lib/trust.js', { Date: { now: () => now } }).AniRekoTrust;
  const sender = {
    id: 'extension-id', frameId: 0, documentId: 'doc-1',
    url: 'https://anime.example/watch', origin: 'https://anime.example',
    tab: { id: 7, url: 'https://anime.example/watch' },
  };
  const message = {
    type: 'recognition', title: 'Anime title', observedAt: now,
    documentToken: '1234567890abcdef', documentUrl: 'https://anime.example/watch',
  };
  assert.equal(trust.validateSensorMessage(message, sender, 'extension-id').ok, true);
  assert.equal(trust.validateSensorMessage({ ...message, documentUrl: 'https://evil.example' }, sender, 'extension-id').ok, false);
  assert.equal(trust.validateSensorMessage(message, { ...sender, frameId: 2 }, 'extension-id').reason, 'top_frame_required');
  assert.equal(trust.validateSensorMessage({ ...message, observedAt: now - 300_001 }, sender, 'extension-id').ok, false);
  assert.equal(trust.validateSensorMessage({ ...message, alternativeTitles: ['ハンツー×トラッシュ'] }, sender, 'extension-id').ok, true);
  for (const alternativeTitles of [{}, ['x'], ['x'.repeat(181)], Array(5).fill('Title'), [42]]) {
    assert.equal(trust.validateSensorMessage({ ...message, alternativeTitles }, sender, 'extension-id').ok, false);
  }
});

test('episode and voice signals reject malformed cross-frame payloads', () => {
  const now = 1_800_000_000_000;
  const trust = load('lib/trust.js', { Date: { now: () => now } }).AniRekoTrust;
  const sender = {
    id: 'extension-id', frameId: 2, documentId: 'player-doc',
    url: 'https://player.example/embed', origin: 'https://player.example',
    tab: { id: 7, url: 'https://anime.example/watch' },
  };
  const envelope = {
    observedAt: now,
    documentToken: '1234567890abcdef',
    documentUrl: 'https://player.example/embed',
  };
  assert.equal(trust.validateSensorMessage({
    ...envelope, type: 'episode-observed', episode: 8,
    authoritative: false, sourceKind: 'player-dom',
  }, sender, 'extension-id').ok, true);
  assert.equal(trust.validateSensorMessage({
    ...envelope, type: 'episode-observed', episode: 77,
    authoritative: true, sourceKind: 'player-message', sourceFrameUrl: 'javascript:alert(1)',
  }, sender, 'extension-id').reason, 'payload_invalid');
  const relay = {
    ...envelope, type: 'episode-observed', episode: 8,
    authoritative: true, sourceKind: 'player-message', sourceFrameUrl: 'https://other.example/embed',
  };
  assert.equal(trust.validateSensorMessage(relay, sender, 'extension-id').reason, 'top_frame_required');
  assert.equal(trust.validateSensorMessage(relay, { ...sender, frameId: 0 }, 'extension-id').ok, true);
  assert.equal(trust.validateSensorMessage({
    ...envelope, type: 'voice-change', voice: 'x'.repeat(101),
  }, sender, 'extension-id').reason, 'payload_invalid');
  assert.equal(trust.validateSensorMessage({
    ...envelope, type: 'player-interaction', interactionKind: 'pointer',
  }, sender, 'extension-id').ok, true);
  assert.equal(trust.validateSensorMessage({
    ...envelope, type: 'player-interaction', interactionKind: 'synthetic',
  }, sender, 'extension-id').reason, 'payload_invalid');
});

test('top-frame player hints require bounded HTTP iframe geometry and episode', () => {
  const now = 1_800_000_000_000;
  const trust = load('lib/trust.js', { Date: { now: () => now } }).AniRekoTrust;
  const sender = {
    id: 'extension-id', frameId: 0, documentId: 'top-doc',
    url: 'https://anime.example/watch', origin: 'https://anime.example',
    tab: { id: 7, url: 'https://anime.example/watch' },
  };
  const envelope = {
    type: 'frame-visibility', observedAt: now,
    documentToken: '1234567890abcdef', documentUrl: 'https://anime.example/watch',
  };
  assert.equal(trust.validateSensorMessage({
    ...envelope,
    frames: [{
      src: 'https://player.example/embed?episode=6', visible: true,
      episode: 6, rect: { width: 800, height: 450 },
    }],
  }, sender, 'extension-id').ok, true);
  assert.equal(trust.validateSensorMessage({
    ...envelope,
    frames: [{
      src: 'javascript:alert(1)', visible: true,
      episode: 6, rect: { width: 800, height: 450 },
    }],
  }, sender, 'extension-id').reason, 'payload_invalid');
});

test('active wrapper frame visibility uses the browser origin when its sender URL is about:blank', () => {
  const now = 1_800_000_000_000;
  const trust = load('lib/trust.js', { Date: { now: () => now } }).AniRekoTrust;
  const sender = {
    id: 'extension-id', frameId: 4, documentId: 'wrapper-doc', documentLifecycle: 'active',
    url: 'about:blank', origin: 'https://anime.example',
    tab: { id: 7, url: 'https://anime.example/watch' },
  };
  const report = {
    type: 'frame-visibility', observedAt: now, frames: [],
    documentToken: '1234567890abcdef', documentUrl: 'https://anime.example/wrapper',
  };
  const validate = (message, source) => trust.validateSensorMessage(message, source, 'extension-id').ok;
  assert.equal(validate(report, sender), true);
  assert.equal(validate({ ...report, documentUrl: 'https://other.example/wrapper' }, sender), false);
  assert.equal(validate({ ...report, type: 'player-progress' }, sender), false);
  assert.equal(validate(report, { ...sender, frameId: 0 }), false);
  assert.equal(validate(report, { ...sender, documentId: undefined }), false);
  assert.equal(validate(report, { ...sender, documentLifecycle: 'cached' }), false);
  assert.equal(validate(report, { ...sender, url: report.documentUrl, documentLifecycle: 'cached' }), false);
  assert.equal(validate(report, { ...sender, origin: 'null' }), false);
});

test('child frames may report only their own bounded iframe visibility', () => {
  const now = 1_800_000_000_000;
  const trust = load('lib/trust.js', { Date: { now: () => now } }).AniRekoTrust;
  const sender = {
    id: 'extension-id', frameId: 4, documentId: 'wrapper-doc',
    url: 'https://wrapper.example/embed', origin: 'https://wrapper.example',
    tab: { id: 7, url: 'https://anime.example/watch' },
  };
  const result = trust.validateSensorMessage({
    type: 'frame-visibility', observedAt: now,
    documentToken: '1234567890abcdef', documentUrl: 'https://wrapper.example/embed',
    frames: [{
      src: 'https://player.example/video', visible: true,
      episode: 6, rect: { width: 800, height: 450 },
    }],
  }, sender, 'extension-id');
  assert.equal(result.ok, true);
  assert.equal(result.documentUrl, 'https://wrapper.example/embed');
  assert.equal(result.frameId, 4);
  assert.equal(result.topFrame, false);
});

test('nested player visibility requires one unique visible chain from the top document', () => {
  const now = 1_800_000_000_000;
  const trust = load('lib/trust.js', { Date: { now: () => now } }).AniRekoTrust;
  const frame = (src, visible, episode = null) => ({
    src, visible, episode, rect: { width: 800, height: 450 },
  });
  const report = (documentUrl, frames, observedAt = now) => ({ documentUrl, frames, observedAt });
  const reports = {
    top: report('https://anime.example/watch', [
      frame('https://wrapper.example/embed?episode=6', true, 6),
    ]),
    wrapper: report('https://wrapper.example/embed?episode=6', [
      frame('https://player.example/video?id=42', true),
    ]),
    player: report('https://player.example/video?id=42', []),
  };

  assert.equal(
    trust.resolveFrameVisibility(reports, 'top', 'https://player.example/video?id=42', 'player'),
    true,
  );
  assert.deepEqual(
    { ...trust.resolveFrameContext(reports, 'top', 'https://player.example/video?id=42', 'player') },
    { visible: true, episode: 6 },
  );
  assert.deepEqual(
    { ...trust.resolveFrameContext({
      ...reports,
      wrapper: report('https://wrapper.example/embed?episode=6', [
        frame('https://player.example/video?id=42', true, 7),
      ]),
    }, 'top', 'https://player.example/video?id=42', 'player') },
    { visible: true, episode: null },
  );
  assert.deepEqual(
    { ...trust.resolveFrameContext({
      ...reports,
      top: { ...reports.top, frames: [{ ...reports.top.frames[0], kodik: true, episode: null }] },
    }, 'top', 'https://player.example/video?id=42', 'player') },
    { visible: true, episode: null, kodik: true },
  );
  const hiddenLastHop = {
    ...reports,
    top: { ...reports.top, frames: [{ ...reports.top.frames[0], kodik: true }] },
    wrapper: report('https://wrapper.example/embed?episode=6', [
      frame('https://player.example/video?id=42', false),
    ]),
  };
  const replacement = {
    ...reports,
    top: { ...reports.top, frames: [{ ...reports.top.frames[0], kodik: true, frameSlotId: 2, replacesFrameSlotId: 1 }] },
    wrapper: { ...reports.wrapper, frames: [{ ...reports.wrapper.frames[0], frameSlotId: 1 }] },
  };
  const playerPath = () => trust.resolveFrameContext(replacement, 'top', 'https://player.example/video?id=42', 'player');
  assert.deepEqual({ ...playerPath().ancestorFrameSlots[0] }, { slot: 'top:2', child: 'wrapper', replaces: 'top:1' });
  replacement.wrapper.frames.push(frame('https://other.example/video', false));
  assert.equal(playerPath().ancestorFrameSlots, undefined);
  assert.equal(playerPath().targetFrameSlot, 'wrapper:1');
  replacement.wrapper.frames.pop();
  replacement.wrapper.hadFrameFork = true;
  assert.equal(playerPath().ancestorFrameSlots, undefined);
  assert.equal(playerPath().targetFrameSlot, 'wrapper:1');
  assert.equal(trust.resolveFrameVisibility(hiddenLastHop, 'top', 'https://player.example/video?id=42', 'player'), false);
  assert.equal(trust.hiddenKodikWrapperToRefresh(hiddenLastHop, 'top', 'https://player.example/video?id=42', 'player'), 'wrapper');
  hiddenLastHop.top.frames[0].visible = false;
  assert.equal(trust.hiddenKodikWrapperToRefresh(hiddenLastHop, 'top', 'https://player.example/video?id=42', 'player'), null);
  const staleWrapper = { ...reports, wrapper: { ...reports.wrapper, observedAt: now - 20_001 } };
  assert.equal(trust.resolveFrameContext(staleWrapper, 'top', 'https://player.example/video?id=42', 'player'), null);
  assert.deepEqual(
    [...trust.frameVisibilityRefreshTargets(staleWrapper, 'top', 'https://player.example/video?id=42', 'player')],
    ['top', 'wrapper'],
  );
  const diamond = {
    top: report('https://anime.example/watch', [
      frame('https://wrapper.example/a', true, 1),
      frame('https://wrapper.example/b', true, 2),
    ]),
    a: report('https://wrapper.example/a', [frame('https://wrapper.example/shared', true)]),
    b: report('https://wrapper.example/b', [frame('https://wrapper.example/shared', true)]),
    shared: report('https://wrapper.example/shared', [
      frame('https://player.example/video?id=42', true),
    ]),
    player: reports.player,
  };
  assert.equal(
    trust.resolveFrameContext(diamond, 'top', 'https://player.example/video?id=42', 'player'),
    null,
  );
  diamond.top.frames[1].episode = 1;
  assert.equal(
    trust.resolveFrameContext(diamond, 'top', 'https://player.example/video?id=42', 'player'),
    null,
  );
  assert.equal(
    trust.resolveFrameVisibility({
      ...reports,
      top: { ...reports.top, frames: [frame('https://wrapper.example/embed?episode=6', false)] },
    }, 'top', 'https://player.example/video?id=42', 'player'),
    null,
  );
  assert.equal(
    trust.resolveFrameVisibility({
      ...reports,
      wrapper: { ...reports.wrapper, frames: [frame('https://player.example/video?id=42', false)] },
    }, 'top', 'https://player.example/video?id=42', 'player'),
    false,
  );
  assert.equal(
    trust.resolveFrameVisibility({
      ...reports,
      duplicateWrapper: report('https://wrapper.example/embed?episode=6', [
        frame('https://player.example/video?id=42', true),
      ]),
    }, 'top', 'https://player.example/video?id=42', 'player'),
    null,
  );
  assert.equal(
    trust.resolveFrameVisibility({
      top: reports.top,
      unattached: reports.player,
    }, 'top', 'https://player.example/video?id=42', 'player'),
    null,
  );
  assert.equal(
    trust.resolveFrameVisibility({
      ...reports,
      wrapper: report('https://wrapper.example/embed?episode=6', [
        frame('https://player.example/video?id=42', true),
      ], now - 20_001),
    }, 'top', 'https://player.example/video?id=42', 'player'),
    null,
  );

  const hiddenRealVisibleDecoy = {
    top: report('https://anime.example/watch', [
      frame('https://wrapper.example/real', false),
      frame('https://wrapper.example/decoy', true),
    ]),
    realWrapper: report('https://wrapper.example/real', [
      frame('https://player.example/video?id=42', true),
    ]),
    decoyWrapper: report('https://wrapper.example/decoy', [
      frame('https://player.example/video?id=42#decoy', true),
    ]),
    realPlayer: report('https://player.example/video?id=42', []),
    decoyPlayer: report('https://player.example/video?id=42#decoy', []),
  };
  assert.equal(
    trust.resolveFrameVisibility(
      hiddenRealVisibleDecoy,
      'top',
      'https://player.example/video?id=42',
      'realPlayer',
    ),
    null,
  );
});

test('local player episode stays ahead of inherited iframe episode across transient null reports', () => {
  const trust = load('lib/trust.js').AniRekoTrust;
  assert.deepEqual(
    { ...trust.resolvePlayerEpisode(null, false, {
      episode: 5,
      episodeAuthoritative: false,
      episodeSignalKind: 'player-report',
    }, 2, false) },
    { episode: 5, authoritative: false, signalKind: 'player-report' },
  );
  assert.deepEqual(
    { ...trust.resolvePlayerEpisode(null, false, {
      episode: 5,
      episodeAuthoritative: false,
      episodeSignalKind: 'iframe-chain',
    }, 2, false) },
    { episode: 2, authoritative: false, signalKind: 'iframe-chain' },
  );
});

test('child-frame player visibility fails closed until the top frame confirms it', () => {
  const trust = load('lib/trust.js').AniRekoTrust;
  assert.equal(trust.playerVisibilityConfirmed({
    frameId: 0, locallyVisible: true, frameVisible: null,
  }), true);
  assert.equal(trust.playerVisibilityConfirmed({
    frameId: 2, locallyVisible: true, frameVisible: null,
  }), false);
  assert.equal(trust.playerVisibilityConfirmed({
    frameId: 2, locallyVisible: true, frameVisible: false,
  }), false);
  assert.equal(trust.playerVisibilityConfirmed({
    frameId: 2, locallyVisible: true, frameVisible: true,
  }), true);
});

test('only the background allowlist owns network egress', () => {
  const popup = fs.readFileSync(path.join(__dirname, '..', 'popup.js'), 'utf8');
  const detector = fs.readFileSync(path.join(__dirname, '..', 'content', 'media-detector.js'), 'utf8');
  const worker = fs.readFileSync(path.join(__dirname, '..', 'service-worker.js'), 'utf8');
  assert.equal(/\bfetch\s*\(/u.test(popup), false);
  assert.equal(/\bfetch\s*\(/u.test(detector), false);
  assert.equal(worker.includes("fetch.bind(globalThis)"), true);
  assert.equal(worker.includes("'api-base'"), false);
  assert.equal(/storage\.local\.(?:get|set|remove)\([^\n]*tab:/u.test(worker), false);
  assert.equal(worker.includes('setSession(writeBinding, { [storageKey]: current })'), true);
  assert.equal(/chrome\.storage\.local\.(?:set|remove|clear)\s*\(/u.test(popup), false);
  assert.equal(worker.includes('mediaSeconds: Math.round'), false);
  assert.equal(worker.includes('skips,'), false);
});

test('runtime has no duplicate permission manager or provider-specific player origins', () => {
  const worker = fs.readFileSync(path.join(__dirname, '..', 'service-worker.js'), 'utf8');
  const detector = fs.readFileSync(path.join(__dirname, '..', 'content', 'media-detector.js'), 'utf8');
  const recognition = fs.readFileSync(path.join(__dirname, '..', 'lib', 'recognition.js'), 'utf8');
  const popup = fs.readFileSync(path.join(__dirname, '..', 'popup.js'), 'utf8');
  assert.equal(worker.includes('chrome.permissions'), false);
  assert.equal(worker.includes('chrome.scripting'), false);
  assert.equal(popup.includes('chrome.permissions'), false);
  assert.equal(popup.includes('site-access-toggle'), false);
  assert.equal(worker.includes('const tabState = stateByTab'), false);
  assert.equal(detector.includes('detector-handshake'), false);
  assert.equal(/https?:\/\/[^\s/'"`]*(?:kodik|yummyani)/iu.test(`${detector}\n${recognition}`), false);
});

test('search cache invalidates pre-completion metadata and retries partial matches', () => {
  const worker = fs.readFileSync(path.join(__dirname, '..', 'service-worker.js'), 'utf8');
  assert.equal(worker.includes('const SEARCH_CACHE_VERSION = 8;'), true);
  assert.equal(worker.includes("['type', 'episodes', 'release_status']"), true);
  assert.equal(worker.includes('match.completionMetadataReady ? SEARCH_TTL_OK_MS : SEARCH_TTL_PARTIAL_MS'), true);
  assert.equal(worker.includes('current.match.completionMetadataReady !== true'), true);
  assert.match(worker, /forceRefresh: true, alternativeTitles: event\.recognition\?\.alternativeTitles, writeBinding/u);
  assert.equal(worker.includes('completionMetadataRefreshedInSession.add(refreshKey)'), true);
});

test('public API contract and client action allowlist stay aligned', () => {
  const contract = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'api-contract.json'), 'utf8'));
  const client = fs.readFileSync(path.join(__dirname, '..', 'lib', 'api-client.js'), 'utf8');
  assert.equal(contract.version, 5);
  assert.deepEqual(contract.rate_limit, {
    status: 429,
    retry_after_header: 'Retry-After',
  });
  for (const action of Object.keys(contract.actions)) {
    assert.equal(client.includes(`case '${action}'`), true, `missing client action ${action}`);
  }
  const clientActions = [...client.matchAll(/case '([^']+)'/g)].map((match) => match[1]);
  assert.deepEqual([...new Set(clientActions)].sort(), Object.keys(contract.actions).sort());
  // Site pages the popup links to; the site's own tests pin the same list.
  const popup = fs.readFileSync(path.join(__dirname, '..', 'popup.js'), 'utf8');
  assert.deepEqual(contract.deep_links, {
    'sign-in': '/{lang}/extension#anireko-login',
    'taste-details': '/{lang}/anime/{slug}-{id}#match-why',
  });
  assert.ok(popup.includes("DEEP_LINK_SIGN_IN = '/extension#anireko-login'"));
  assert.ok(popup.includes("DEEP_LINK_TASTE_DETAILS = '#match-why'"));
  assert.deepEqual(Object.keys(contract.actions).sort(), [
    'diagnostic', 'history-command', 'history-initialize', 'history-read', 'history-select', 'history-settle',
    'list-marks', 'page-report', 'progress-all', 'progress-import', 'search', 'session-info',
    'taste-match',
  ]);
});

test('taste match remains an account-linked request disclosed by privacy text', async () => {
  let request = null;
  const fetch = async (url, init) => {
    request = { url, init };
    return { ok: true, status: 200, json: async () => ({ percent: 75 }) };
  };
  const context = load('lib/api-client.js', {
    fetch,
    AbortSignal: { timeout: () => null },
  });
  const client = context.AniRekoApiClient.create({ baseUrl: 'https://anireko.com', fetchImpl: fetch });

  await client.request('taste-match', { animeId: 42 });

  assert.equal(request.url, 'https://anireko.com/api/anime/42/match');
  assert.equal(request.init.credentials, 'include');
});

test('public export contains every source and fixture used by release verification', () => {
  const repo = path.join(__dirname, '..', '..');
  const listed = new Set(fs.readFileSync(path.join(__dirname, '..', 'public-files.txt'), 'utf8')
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#')));
  const required = [
    '.github/dependabot.yml',
    '.github/workflows/extension-release.yml',
    'extension/api-contract.json',
    'extension/content/dreamcast-main.js',
    'extension/content/list-marks.js',
    'extension/lib/list-marks.js',
    'extension/tests/list-marks.test.js',
    'extension/tests/list-marks-key-vectors.json',
    'tests/e2e/extension-specs/list-marks.spec.ts',
    'extension/tests/dreamcast-navigation.test.js',
    'extension/tests/late-episode.test.js',
    'extension/scripts/cws_publish.py',
    'extension/tests/search-resolve.test.js',
    'extension/tests/popup-activity-details.test.js',
    'extension/tests/popup-render-order.test.js',
    'extension/tests/popup-resume.test.js',
    'extension/tests/fixtures/history-get-completed.json',
    'extension/tests/watch-history-client.test.js',
    'extension/tests/watch-command-journal.test.js',
    'extension/lib/watch-command-journal.js',
    'extension/lib/watch-request-hash.js',
    'extension/tests/watch-request-hash.test.js',
    'extension/tests/watch-request-hash-vectors.json',
    'extension/lib/watch-write-barrier.js',
    'extension/tests/watch-write-barrier.test.js',
    'extension/lib/activity.js',
    'extension/tests/activity.test.js',
    'extension/tests/bulk-progress.test.js',
    'extension/tests/bulk-response.test.js',
    'extension/tests/test_build_release.py',
    'extension/tests/test_cws_publish.py',
    'extension/tests/test_release_workflow.py',
    'tests/e2e/extension-specs/global-setup.cjs',
    'tests/e2e/extension-specs/extension.spec.ts-snapshots/current-cycle-resume-390-win32.png',
    'tests/e2e/extension-specs/extension.spec.ts-snapshots/current-cycle-second-watch-390-win32.png',
    'tests/e2e/extension-specs/extension.spec.ts-snapshots/viewing-not-started-390-win32.png',
    'tests/e2e/extension-specs/extension.spec.ts-snapshots/viewing-same-episode-390-win32.png',
    'tests/e2e/extension-specs/extension.spec.ts-snapshots/viewing-waiting-390-win32.png',
    'tests/e2e/extension-specs/ad.mp4',
    'tests/e2e/extension-specs/episode.mp4',
  ];
  for (const relative of required) {
    assert.equal(listed.has(relative), true, `public export misses ${relative}`);
    assert.equal(fs.existsSync(path.join(repo, relative)), true, `public source misses ${relative}`);
  }
  for (const name of fs.readdirSync(__dirname)) {
    if (name.endsWith('.test.js')) {
      const relative = `extension/tests/${name}`;
      assert.equal(listed.has(relative), true, `public export misses ${relative}`);
    }
  }

  assert.equal(listed.size, 85,'public export allowlist changed without an explicit review');
  const exactSupportFiles = new Set([
    '.github/dependabot.yml',
    '.github/workflows/extension-release.yml',
  ]);
  for (const relative of listed) {
    assertNoPublicSecrets(relative, fs.readFileSync(path.join(repo, relative), 'utf8'));
    assert.equal(
      relative.startsWith('extension/') || relative.startsWith('tests/e2e/') || exactSupportFiles.has(relative),
      true,
      `public export contains an unclassified path: ${relative}`,
    );
    assert.equal(relative.toLowerCase().endsWith('.php'), false,
      `public export contains server-side PHP: ${relative}`);
  }

  const rationaleByDoc = {
    'README.md': ['никогда не подключается к базе данных напрямую', 'Серверная реализация API, PHP-код, SQL, схема и хранилище данных'],
    'SECURITY.md': ['never connects directly to the database', 'Server implementation, PHP, SQL, storage, database schema'],
  };
  for (const [doc, rationale] of Object.entries(rationaleByDoc)) {
    const text = fs.readFileSync(path.join(__dirname, '..', doc), 'utf8');
    for (const phrase of rationale) {
      assert.equal(text.includes(phrase), true, `${doc} lost the public-boundary rationale: ${phrase}`);
    }
  }

  const allowlistText = fs.readFileSync(path.join(__dirname, '..', 'public-files.txt'), 'utf8');
  const exporterText = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'export_public.py'), 'utf8');
  assert.equal(allowlistText.includes('Public boundary is client-only.'), true);
  assert.equal(exporterText.includes('server-side guards are never exported.'), true);
});
