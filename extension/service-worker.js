importScripts(
  'lib/runtime-config.js',
  'lib/api-client.js',
  'lib/list-marks.js',
  'lib/trust.js',
  'lib/recognition.js',
  'lib/auto-mark.js',
  'lib/activity.js',
  'lib/watch-write-barrier.js',
  'lib/watch-request-hash.js',
  'lib/watch-command-journal.js',
  'lib/page-report.js',
  'lib/usage-stats.js'
);

const siteApi = AniRekoApiClient.create({
  baseUrl: AniRekoRuntimeConfig.apiBase,
  fetchImpl: fetch.bind(globalThis),
});
const usageStats = AniRekoUsageStats.create({
  storage: chrome.storage,
  fetchImpl: fetch.bind(globalThis),
  randomUUID: () => crypto.randomUUID(),
  build: chrome.runtime.getManifest?.().version,
  baseUrl: AniRekoRuntimeConfig.statsBase,
});
const USAGE_OPS = { search: 'search', 'session-info': 'account', 'progress-all': 'progress', 'progress-import': 'progress',
  'history-initialize': 'progress', 'history-read': 'progress', 'history-select': 'progress', 'history-settle': 'progress' };
const apiClient = Object.freeze({
  base: siteApi.base,
  async request(action, input) {
    const usageEpoch = usageStats.epoch();
    const failed = status => usageStats.apiError(action === 'history-command'
      ? (input?.command === 'complete' ? 'mark' : 'progress') : USAGE_OPS[action] || 'other', status, usageEpoch).catch(() => {});
    let response;
    try {
      response = await siteApi.request(action, input);
    } catch (error) {
      // A request that this extension refused to build never reached the network.
      if (!['payload_invalid', 'endpoint_not_allowed'].includes(error?.message)) failed(0);
      throw error;
    }
    // Signed out and "changed meanwhile" are ordinary answers.
    if (!response.ok && ![401, 409].includes(response.status)
      && !(action === 'list-marks' && response.status === 404)) failed(response.status);
    return response;
  },
});

const stateByTab = {};
const tabQueues = {};
const latestRecognitionByTab = new Map();
const latestTopDocumentByTab = new Map();
const pendingInitialDetectorsByTab = new Map();
const latestDreamCastReceiptByTab = new Map();
const tabStateFlushAt = {};
const actionIconRenderKeyByTab = new Map();
const actionBadgeRenderKeyByTab = new Map();
let historyQueue = Promise.resolve();
const progressSyncQueues = new WeakMap();
const playbackMetadataRefreshes = new WeakMap();
const lastLiveCyclePositions = new WeakMap();
// Volatile, exact-source snapshots only. Unknown is never legacy permission.
// One read per binding; an unavailable read/conflict stays closed until an
// explicit refresh. No timeupdate polling or persisted false classification.
const watchHistoryReads = new WeakMap();
const watchCycleCapabilities = new Map();
const watchCycleJournals = new Set();
const watchPreparedSnapshots = new WeakMap();
let watchControllerGeneration = 0;
let watchRefreshRevision = 0;
const watchRefreshRevisions = new Map();
const watchSnapshotRefreshRevisions = new WeakMap();
let watchMutation = null;
let watchSettlementCapability = null;
const WATCH_RECOVERY_KEY = 'watch-recovery-v1';
const WATCH_PARKED_KEY = 'watch-parked-v1';
const WATCH_END_RECOVERY_KEY = 'watch-end-recovery-v1';
const WATCH_DEFERRED_END_KEY = 'watch-deferred-end-v1';
const WATCH_RECOVERY_INTERVAL_MS = 5 * 60_000;
const WATCH_RECOVERY_MAX_INTERVAL_MS = 6 * 60 * 60_000;
let watchRecoveryCheckAt = 0;
let watchRecoveryFlight = null;
let watchProgressRefreshFlight = null;
const WATCH_TERMINAL_KEY = 'watch-terminal-barriers-v1';
const watchObservationScopes = new WeakMap();
const watchPlayObservations = new WeakMap();
let watchTerminalQueue = Promise.resolve();
// An opening window is only a candidate filter, never a terminal-barrier timeout.
const WATCH_OPENING_SECONDS = 60;
let localWriteBarrier = AniRekoWatchWriteBarrier.create();
let localWriteRevision = crypto.randomUUID();
let localControlInFlight = null;

function captureLocalWrite() {
  return Object.freeze({ barrier: localWriteBarrier, token: localWriteBarrier.capture(), revision: localWriteRevision });
}

function localWriteCurrent(binding) {
  return binding?.barrier === localWriteBarrier && binding.revision === localWriteRevision
    && binding.barrier.current(binding.token);
}

function requireLocalWrite(binding) {
  if (!localWriteCurrent(binding)) throw new Error('write_binding_changed');
}

function writeOperationInFlight(operations, key) {
  return localWriteCurrent(operations.get(key)?.binding);
}

function reserveWriteOperation(operations, key, binding) {
  requireLocalWrite(binding);
  if (writeOperationInFlight(operations, key)) return null;
  const reservation = Object.freeze({ binding });
  operations.set(key, reservation);
  return reservation;
}

function releaseWriteOperation(operations, key, reservation) {
  if (operations.get(key) === reservation) operations.delete(key);
}

function setLocal(binding, items) {
  requireLocalWrite(binding);
  return binding.barrier.write(binding.token, () => chrome.storage.local.set(items));
}

function removeLocal(binding, keys) {
  requireLocalWrite(binding);
  return binding.barrier.write(binding.token, () => chrome.storage.local.remove(keys));
}

const resumeScrubReads = new Map();

function invalidateResumeScrubReads(keys) {
  for (const key of keys) {
    const read = resumeScrubReads.get(key);
    if (read) read.changed = true;
  }
}

function setSession(binding, items) {
  requireLocalWrite(binding);
  if (sessionInfoCache?.ok || sessionInfoCache?.status === 401 || sessionInfoCache?.status === 403) {
    const userKey = sessionIdentityKey(sessionInfoCache);
    for (const [key, state] of Object.entries(items)) {
      const owner = state?.resumeAtOpen?.userId;
      if (/^tab:\d+$/u.test(key) && owner && userKey !== 'user:' + owner) delete state.resumeAtOpen;
    }
  }
  invalidateResumeScrubReads(Object.keys(items));
  return binding.barrier.write(binding.token, () => chrome.storage.session.set(items));
}

function removeSession(binding, keys) {
  requireLocalWrite(binding);
  invalidateResumeScrubReads([keys].flat());
  return binding.barrier.write(binding.token, () => chrome.storage.session.remove(keys));
}

function exclusiveLocalControl(operation) {
  // Never let a distinct control operation borrow another operation's ACK.
  if (localControlInFlight) return Promise.reject(new Error('local_control_busy'));
  invalidateWatchController();
  const previous = localWriteBarrier;
  localWriteRevision = crypto.randomUUID();
  // Close before the first await. Reopening uses a new instance, so callbacks
  // holding the old instance cannot become valid after control completes.
  const pending = previous.closeAndClear(operation).then(() => {
    localWriteBarrier = AniRekoWatchWriteBarrier.create();
  });
  localControlInFlight = pending;
  pending.then(() => { if (localControlInFlight === pending) localControlInFlight = null; },
    () => { if (localControlInFlight === pending) localControlInFlight = null; });
  return pending;
}

function invalidateActionPresentation(tabId) {
  const key = String(tabId);
  actionIconRenderKeyByTab.delete(key);
  actionBadgeRenderKeyByTab.delete(key);
}

// --- Server-load hardening (KAN-2695) ---
// Search mapping is cached globally: one /api/search call per unique title,
// shared across tabs/sessions. Errors trigger exponential backoff so a broken
// API is never hammered.
const SEARCH_CACHE_KEY = 'search-cache';
const SEARCH_CACHE_MAX = 200;
// v8 invalidates explicit-season misses that skipped the base-title search.
const SEARCH_CACHE_VERSION = 9;
const SEARCH_TTL_OK_MS = 7 * 24 * 3600 * 1000;
const SEARCH_TTL_MISS_MS = 24 * 3600 * 1000;
const SEARCH_TTL_PARTIAL_MS = 5 * 60 * 1000;
const searchInFlight = new Map();
let searchFailCount = 0;
let searchBackoffUntil = 0;

// History writes are debounced: full-object rewrite of watch-history on every
// 5s tick was the hottest local path. Non-timeupdate events flush immediately.
const HISTORY_FLUSH_INTERVAL_MS = 15000;
let historyCache = null;
const dirtyLocalBuckets = new WeakSet();
let historyNeedsCheckpoint = false;
let historyCheckpointRevision = 0;
let historyLastFlushAt = 0;

const completionMetadataRefreshedInSession = new Set();
// Provenance belongs to the consuming state and exact match, never anime:episode alone.
let completionMetadataResults = new WeakMap();
const completionMetadataRefreshInFlight = new Map();
const completionMetadataRefreshRetryAt = {};
const SYNC_ACCOUNT_KEY = 'sync-account';
const PRIVACY_CONSENT_KEY = 'privacy-consent';
// Which first screen this person has seen, and when they accepted it.
const START_SCREEN_KEY = 'start-screen';
const START_SCREEN_VERSION = 1;
const PRIVACY_CONSENT_VERSION = 1;
const MANUAL_MATCH_BINDINGS_KEY = 'manual-match-bindings';
const MANUAL_MATCH_BINDINGS_VERSION = 2;
const MANUAL_MATCH_BINDINGS_MAX = 200;
let manualMatchBindingsQueue = Promise.resolve();

async function privacyConsentAccepted() {
  const stored = await chrome.storage.local.get(PRIVACY_CONSENT_KEY);
  const consent = stored[PRIVACY_CONSENT_KEY];
  return consent?.version === PRIVACY_CONSENT_VERSION && Number.isFinite(consent.acceptedAt);
}

// True for someone who never answered an earlier version. Statistics count them as new.
async function firstTimeHere() {
  const stored = await chrome.storage.local.get([PRIVACY_CONSENT_KEY, START_SCREEN_KEY]);
  return stored[START_SCREEN_KEY] ? stored[START_SCREEN_KEY].fresh === true : !stored[PRIVACY_CONSENT_KEY];
}

function httpHost(value) {
  try {
    return new URL(value).hostname;
  } catch {
    return '';
  }
}

async function disableTab(tabId, writeBinding = captureLocalWrite()) {
  try { await chrome.tabs.sendMessage(tabId, { type: 'anireko-disable-detector' }); } catch { /* no script */ }
  delete stateByTab[String(tabId)];
  delete tabQueues[String(tabId)];
  latestRecognitionByTab.delete(String(tabId));
  latestTopDocumentByTab.delete(String(tabId));
  pendingInitialDetectorsByTab.delete(String(tabId));
  latestDreamCastReceiptByTab.delete(String(tabId));
  delete tabStateFlushAt[String(tabId)];
  invalidateActionPresentation(tabId);
  if (writeBinding !== false) await removeSession(writeBinding, `tab:${tabId}`);
}

async function authorizedDocument(messageContext) {
  if (!await privacyConsentAccepted()) return false;
  return /^https?:\/\//.test(messageContext.origin)
    && /^https?:\/\//.test(messageContext.topOrigin);
}

chrome.storage.local.setAccessLevel?.({ accessLevel: 'TRUSTED_CONTEXTS' })?.catch(() => {});
chrome.storage.session.setAccessLevel?.({ accessLevel: 'TRUSTED_CONTEXTS' })?.catch(() => {});

// Sync is deliberately bound to one immutable AniReko user id. A site login
// in the same Chrome profile replaces the host cookie globally; without this
// guard an enabled extension would silently start writing into the newly
// logged-in account (e.g. a support/demo account). Every mutating sync checks
// the live cookie session, and the server compares expected_user_id again to
// close the race between this check and the write.
const SESSION_INFO_TTL_MS = 60_000;
const POPUP_SESSION_TTL_MS = 10 * 60_000;
const POPUP_SESSION_KEY = 'popup-session-info-v1';
let sessionInfoCache = null;
let sessionInfoExpiresAt = 0;
let sessionInfoInFlight = null;

function sessionIdentityKey(result) {
  const userId = Number(result?.payload?.user?.id);
  return result?.ok && result?.payload?.success && Number.isInteger(userId) && userId > 0
    ? `user:${userId}`
    : 'guest';
}

let offlineOwner = null;
let offlineHistory = null;
function localHistoryOwner() {
  if (!sessionInfoCache) return null;
  return offlineOwner || sessionIdentityKey(sessionInfoCache);
}

function noteSessionIdentity(result) {
  const previousOwner = localHistoryOwner();
  const nextKey = sessionIdentityKey(result);
  const previousKey = sessionInfoCache ? sessionIdentityKey(sessionInfoCache) : null;
  sessionInfoCache = result;
  offlineOwner = !result?.ok && ![401, 403].includes(result?.status)
    ? 'offline:' + crypto.randomUUID() : null;
  offlineHistory = offlineOwner ? { records: {}, days: {} } : null;
  sessionInfoExpiresAt = Date.now() + SESSION_INFO_TTL_MS;
  if (previousKey !== null && previousKey !== nextKey) {
    // An observed cookie-account transition is a new write epoch. Pending
    // responses keep their original binding and cannot publish into it.
    invalidateWatchController();
    clearListMarks();
    localWriteRevision = crypto.randomUUID();
    localWriteBarrier.invalidate();
    tasteCache.clear();
    tasteInFlight.clear();
    for (const state of Object.values(stateByTab)) {
      state.taste = null;
    }
  }
  if (previousKey !== nextKey || previousOwner !== localHistoryOwner()) {
    dismissForeignResumeHints(nextKey, captureLocalWrite());
    if (previousKey !== null || nextKey === 'guest') refreshActionIcons();
    else {
      // The first sign-in check of a restarted worker: old icons stay only when
      // the previous worker saw the same account. This read is queued before the
      // caller replaces the saved account.
      chrome.storage.session.get(POPUP_SESSION_KEY).then(stored => {
        if (nextKey !== `user:${stored[POPUP_SESSION_KEY]?.user?.id}`) refreshActionIcons(true);
      }).catch(() => {});
    }
  }
  return result;
}

function dismissForeignResumeHints(userKey, binding, expectedSession = userKey) {
  const dismissed = new Set();
  // A browser position keeps its place in the popup, but a page hint that also
  // says "finished" belongs to the account.
  const hintOwner = hint => hint?.userId ?? hint?.finishedUserId;
  const foreign = hint => Boolean((hint?.localOwner && hint.localOwner !== localHistoryOwner())
    || (hintOwner(hint) && userKey !== 'user:' + hintOwner(hint)));
  async function scrubPersistedHint(key, tabId) {
    const read = { changed: false };
    resumeScrubReads.set(key, read);
    try {
      do {
        read.changed = false;
        const state = (await chrome.storage.session.get(key))[key];
        requireLocalWrite(binding);
        if (sessionIdentityKey(sessionInfoCache) !== expectedSession || resumeScrubReads.get(key) !== read) return;
        if (read.changed) continue;
        dismiss(tabId, stateByTab[tabId]);
        if (foreign(state?.resumeAtOpen)) {
          dismiss(tabId, state);
          await setSession(binding, { [key]: state });
        }
        return;
      } while (true);
    } finally {
      if (resumeScrubReads.get(key) === read) resumeScrubReads.delete(key);
    }
  }
  function dismiss(tabId, state) {
    const hint = state?.resumeAtOpen;
    if (!foreign(hint)) return;
    if (hint.localOwner && hint.localOwner !== localHistoryOwner()) {
      cancelPageHint(tabId, state);
      delete state.resumeAtOpen;
      return;
    }
    const userId = hintOwner(hint);
    if (hint.userId) delete state.resumeAtOpen;
    else delete hint.finishedUserId;
    if (!hint.navigationToken) return;
    const key = JSON.stringify([tabId, hint.navigationToken, userId]);
    if (dismissed.has(key)) return;
    dismissed.add(key);
    chrome.tabs.sendMessage(Number(tabId), { type: 'anireko-dismiss-resume-hint',
      documentToken: hint.navigationToken, userId }, { frameId: 0 }).catch(() => {});
  }

  for (const [tabId, state] of Object.entries(stateByTab)) dismiss(tabId, state);
  // A worker restart can leave an earlier hint in a still-open document.
  chrome.storage.session.get(null).then(stored => {
    requireLocalWrite(binding);
    if (sessionIdentityKey(sessionInfoCache) !== expectedSession) return;
    for (const [tabId, state] of Object.entries(stateByTab)) dismiss(tabId, state);
    for (const [key, state] of Object.entries(stored)) {
      if (!/^tab:\d+$/u.test(key)) continue;
      const tabId = key.slice(4);
      if (!foreign(state?.resumeAtOpen)) continue;
      dismiss(tabId, state);
      void scrubPersistedHint(key, tabId).catch(() => {});
    }
  }).catch(() => {});
}

async function currentSessionInfo(force = false, writeBinding = captureLocalWrite(), ttl = SESSION_INFO_TTL_MS) {
  requireLocalWrite(writeBinding);
  if (!force && !sessionInfoCache && !sessionInfoInFlight) {
    const saved = (await chrome.storage.session.get(POPUP_SESSION_KEY))[POPUP_SESSION_KEY];
    requireLocalWrite(writeBinding);
    const age = Date.now() - saved?.fetchedAt;
    if (!sessionInfoCache && !sessionInfoInFlight && Number.isFinite(saved?.fetchedAt) && age >= 0 && age < ttl
      && Number.isSafeInteger(saved.user?.id) && saved.user.id > 0) {
      sessionInfoCache = { ok: true, status: 200, payload: { success: true, user: saved.user } };
      offlineOwner = null;
      offlineHistory = null;
      sessionInfoExpiresAt = saved.fetchedAt + SESSION_INFO_TTL_MS;
    }
  }
  const cacheTtl = sessionInfoCache?.ok
    ? (sessionIdentityKey(sessionInfoCache) === 'guest' ? 5_000 : ttl)
    : SESSION_INFO_TTL_MS;
  if (!force && sessionInfoCache && Date.now() < sessionInfoExpiresAt - SESSION_INFO_TTL_MS + cacheTtl) return sessionInfoCache;
  if (sessionInfoInFlight) return sessionInfoInFlight;
  const pending = apiClient.request('session-info')
    .catch(() => ({ ok: false, status: 503, payload: null }))
    .then(async (result) => {
      requireLocalWrite(writeBinding);
      noteSessionIdentity(result);
      const binding = captureLocalWrite();
      const user = result.payload?.user;
      const id = Number(user?.id);
      if (sessionIdentityKey(result) === `user:${id}`) {
        await setSession(binding, { [POPUP_SESSION_KEY]: { fetchedAt: sessionInfoExpiresAt - SESSION_INFO_TTL_MS,
          user: { id, name: typeof user.name === 'string' ? user.name.slice(0, 200) : '' } } }).catch(() => {});
      } else {
        await removeSession(binding, POPUP_SESSION_KEY).catch(() => {});
      }
      return result;
    })
    .finally(() => { if (sessionInfoInFlight === pending) sessionInfoInFlight = null; });
  sessionInfoInFlight = pending;
  return pending;
}

async function activeSyncAccount(writeBinding = captureLocalWrite(), forceSession = false, ttl = SESSION_INFO_TTL_MS) {
  if (!await privacyConsentAccepted()) return null;
  const stored = await chrome.storage.local.get(['auto-mark', SYNC_ACCOUNT_KEY]);
  const bound = stored[SYNC_ACCOUNT_KEY];
  const expectedUserId = Number(bound?.id);
  if (stored['auto-mark'] !== true || !Number.isInteger(expectedUserId) || expectedUserId < 1) {
    return null;
  }
  try {
    const { ok, payload } = await currentSessionInfo(forceSession, writeBinding, ttl);
    requireLocalWrite(writeBinding);
    const currentUserId = Number(payload?.user?.id);
    if (!ok || !payload?.success || currentUserId !== expectedUserId) return null;
    return { userId: expectedUserId };
  } catch {
    return null;
  }
}

// Match% (KAN-2697): icon badge + popup row instead of a floating in-page
// widget. Per-anime in-memory cache; guest answers are not cached so the %
// appears right after login without waiting out the TTL.
const TASTE_TTL_MS = 15 * 60_000;
const tasteCache = new Map();
const tasteInFlight = new Map();
// Site palette --match-* (style.css) — verdict buckets from anirekoMatchLabelKey.
const MATCH_BADGE_COLORS = {
  very_likely: '#4ecdc4',
  likely: '#8bc34a',
  mixed: '#ffd93d',
  unlikely: '#ff6b6b',
};

function normalizedUrl(value) {
  try {
    const url = new URL(value);
    url.hash = '';
    return url.href;
  } catch {
    return value || '';
  }
}

function looseFrameKey(value) {
  try {
    const url = new URL(value);
    return `${url.origin}${url.pathname}`.replace(/\/$/u, '');
  } catch {
    return normalizedUrl(value);
  }
}

// Exact match first (query string differs between two embeds of the same
// player), then origin+pathname fallback for iframes that navigated away from
// their src attribute — but only when the fallback is unambiguous.
function frameContext(state, frameUrl, documentId) {
  return AniRekoTrust.resolveFrameContext(
    state.frameReports || {},
    state.topDocumentId || null,
    frameUrl,
    documentId || null
  );
}

function removeFrameReportAndPlayers(state, documentId) {
  const report = state.frameReports[documentId];
  const predecessor = report && kodikDocumentPredecessor(state, documentId, report);
  if (predecessor) {
    // A sibling can discover the detachment before the replacement reports.
    // Keep only relay evidence, never the disconnected player or its clock.
    const retained = { ...state.kodikPredecessorsByFrame,
      [report.frameId]: { ...predecessor, documentId, removedAt: Date.now() } };
    state.kodikPredecessorsByFrame = Object.fromEntries(Object.entries(retained)
      .sort(([, left], [, right]) => right.removedAt - left.removedAt).slice(0, 20));
  }
  releaseKodikOwners(state, documentId);
  delete state.frameReports[documentId];
  state.documents[documentId] = { ...state.documents[documentId], disconnectedAt: Date.now() };
  if (state.player?.documentId === documentId) state.player = null;
  if (state.displayPlayer?.documentId === documentId) state.displayPlayer = null;
  for (const [key, player] of Object.entries(state.players || {})) {
    if (player.documentId === documentId) delete state.players[key];
  }
}

async function retireDisconnectedFrameReports(state, context, writeBinding) {
  const now = Date.now();
  const targetUrl = AniRekoTrust.looseFrameUrl(context.documentUrl);
  const firstReport = !state.frameReports[context.documentId];
  for (const [documentId, report] of Object.entries(state.frameReports)) {
    if (documentId === context.documentId || report.frameId === context.frameId
      || (!firstReport && now - (report.disconnectCheckAt || 0) < 5000)) continue;
    const competingPlayer = Object.values(state.players || {}).some(player => player.documentId === documentId);
    if (!competingPlayer && AniRekoTrust.looseFrameUrl(report.documentUrl) !== targetUrl) continue;
    // A reloaded wrapper can recreate a child at a different URL with a new
    // native frame ID. Keep live siblings ambiguous, retire only absent receivers.
    report.disconnectCheckAt = now;
    let disconnected = false;
    try {
      await chrome.tabs.sendMessage(state.tabId, { type: 'anireko-detector-status' }, { documentId });
    } catch (error) {
      disconnected = /receiving end does not exist|no document with id/iu.test(String(error?.message));
    }
    requireLocalWrite(writeBinding);
    if (!stateMatchesLatestReceipt(state.tabId, state)) return false;
    if (disconnected) removeFrameReportAndPlayers(state, documentId);
  }
  return true;
}

function kodikMediaBinding(player) {
  if (player?.kodikBinding) return player.kodikBinding;
  if (!Number.isInteger(player?.kodikPlaybackEpisode)) return null;
  return { episode: player.kodikPlaybackEpisode, mount: 1,
    generation: player.kodikPlaybackGeneration ?? player.mediaGeneration };
}

function trustedKodikEpisode(resolvedFrame) {
  return resolvedFrame?.kodik === true && resolvedFrame.visible === true
    && Number.isInteger(resolvedFrame.episode) ? resolvedFrame.episode : null;
}

function relayChangedSince(relay, predecessor) {
  return predecessor && relay.episode !== predecessor.episode && relay.receivedAt > predecessor.receivedAt;
}

function observeUnboundKodikRelay(state, player, mediaBoundary, predecessor) {
  if (!Object.values(state.frameReports || {}).some(report => report.frames?.some(frame => frame.kodikRelayAt != null))) {
    return null;
  }
  const relay = AniRekoTrust.observeKodikRelay(state.frameReports, state.topDocumentId, player.frameUrl, player.documentId);
  if (!relay || (mediaBoundary && !(relay.receivedAt > mediaBoundary || relayChangedSince(relay, predecessor)))) return null;
  return relay;
}

const MAX_KODIK_RELAY_OWNERS = 50;
function sameKodikOwner(owner, documentId, slot) {
  return owner?.documentId === documentId && owner?.slotId === slot?.id;
}

function kodikClaimConflicts(state, relay, documentId, slot, directRelay, player) {
  if (!relay.origin) return false;
  const owner = state.kodikRelayOwners?.[relay.origin];
  // Retain earlier claims until the top document changes. Evicting a live
  // claim would let an old relay authorize a second player.
  if (!owner) return Object.keys(state.kodikRelayOwners || {}).length >= MAX_KODIK_RELAY_OWNERS;
  const released = Number.isFinite(owner.releasedAt);
  if (sameKodikOwner(owner, documentId, slot)) {
    const reattached = player.locallyVisible === true && player.observedAt > owner.releasedAt;
    return released && slot.mount <= (owner.mount ?? 1) && !reattached;
  }
  // A changed label cannot displace a still-mounted owner. Inserting a
  // replacement alongside it is safe only once the predecessor is gone.
  if (!released || !slot || !(relay.receivedAt > owner.receivedAt)) return true;
  const sameDocument = owner.documentId === documentId;
  if (sameDocument && (!slot.sourceId || !owner.sourceId || slot.sourceId === owner.sourceId)) return true;
  const relayDocumentReplaced = owner.relayDocumentId && relay.documentId && relay.documentId !== owner.relayDocumentId
    && (relay.predecessorDocumentId === owner.relayDocumentId
      || (Number.isInteger(relay.documentFrameId) && relay.documentFrameId === owner.relayFrameId));
  const ancestorReplaced = relay.ancestorFrameSlots?.some(edge =>
    owner.ancestorFrameSlots?.some(prior => edge.replaces === prior.slot
      || (edge.slot === prior.slot && edge.child !== prior.child)));
  const samePosition = sameDocument
    ? slot.replacesSlotId === owner.slotId && slot.replacesMount === owner.mount
    : relayDocumentReplaced || (relay.frameSlot != null && relay.frameSlot === owner.frameSlot)
      || (relay.replacesFrameSlot != null && relay.replacesFrameSlot === owner.frameSlot)
      || ancestorReplaced
      || (Number.isInteger(relay.frameId) && relay.frameId === owner.frameId);
  // A sibling's own reload cannot make it a replacement. A slot first seen
  // after departure can qualify with its own real media load.
  const newPlayer = slot.firstSeenAt > owner.releasedAt && player.mediaStartedAt > owner.releasedAt;
  if (!samePosition && !newPlayer) return true;
  // A same-label relay can renew ownership only from a new native document
  // speaking directly. A repeat within the same document identifies no slot.
  return relay.episode === owner.episode && (!directRelay || owner.documentId === documentId);
}

function releaseKodikOwners(state, documentId, close = null) {
  const observedAt = close?.observedAt ?? Date.now();
  let changed = false;
  for (const owner of Object.values(state.kodikRelayOwners || {})) {
    if (owner.documentId !== documentId) continue;
    if (close && (!sameKodikOwner(owner, documentId, close.frameMediaSlot)
      || close.frameMediaSlot.mount !== (owner.mount ?? 1)
      || (Number.isSafeInteger(owner.mediaGeneration)
        && (!Number.isSafeInteger(close.mediaGeneration) || close.mediaGeneration < owner.mediaGeneration))
      || observedAt < (owner.nativeObservedAt ?? 0))) continue;
    if (!Number.isFinite(owner.releasedAt) || observedAt > owner.releasedAt) {
      owner.releasedAt = observedAt;
      changed = true;
    }
  }
  return changed;
}

function rememberKodikOwner(state, player, relay) {
  const slot = player.frameMediaSlot;
  if (!relay?.origin || !slot || player.locallyVisible !== true || player.frameVisible !== true
    || player.kodikAwaitingEpisode || player.reason === 'player-close'
    || relay.episode === null || player.kodikBinding?.episode !== relay.episode) return;
  const owner = state.kodikRelayOwners?.[relay.origin];
  if (owner && relay.receivedAt < owner.receivedAt) return;
  const sameOwner = sameKodikOwner(owner, player.documentId, slot);
  if (!sameOwner && !(player.currentTime > 0)) return;
  state.kodikRelayOwners ||= {};
  state.kodikRelayOwners[relay.origin] = {
    episode: relay.episode, receivedAt: relay.receivedAt, documentId: player.documentId,
    slotId: slot.id, mount: slot.mount, sourceId: slot.sourceId ?? (sameOwner ? owner.sourceId : undefined),
    frameId: relay.frameId, frameSlot: relay.frameSlot,
    ancestorFrameSlots: relay.ancestorFrameSlots,
    relayDocumentId: relay.documentId, relayFrameId: relay.documentFrameId,
    nativeObservedAt: player.observedAt, mediaGeneration: player.mediaGeneration,
  };
}

function kodikRelayEvidence(state, resolvedFrame, documentId, player, mediaBoundary, precedingRelay) {
  const episode = trustedKodikEpisode(resolvedFrame);
  if (episode === null) return { episode, stale: false };
  const receivedAt = resolvedFrame.kodikRelayAt;
  const report = state.frameReports?.[documentId];
  const predecessor = report?.kodikPredecessor;
  // Visibility refresh republishes the original relay time. A different
  // episode can be announced before the replacement document starts.
  const childBoundary = predecessor && episode === predecessor.episode
    ? report.documentStartedAt : predecessor?.receivedAt;
  const relayDocumentId = resolvedFrame.kodikRelayDocumentId;
  const relayReport = state.frameReports?.[relayDocumentId];
  const relay = { episode, receivedAt, origin: resolvedFrame.kodikRelayOrigin,
    frameId: report?.frameId, frameSlot: resolvedFrame.targetFrameSlot,
    ancestorFrameSlots: resolvedFrame.ancestorFrameSlots,
    replacesFrameSlot: resolvedFrame.replacesTargetFrameSlot, documentId: relayDocumentId,
    documentFrameId: relayReport?.frameId, predecessorDocumentId: relayReport?.kodikPredecessor?.documentId, stale: false };
  const staleChild = childBoundary && !(receivedAt > childBoundary);
  const staleMedia = mediaBoundary && !(receivedAt > mediaBoundary || relayChangedSince(relay, precedingRelay));
  return staleChild || staleMedia || kodikClaimConflicts(state, relay, documentId, player.frameMediaSlot,
    documentId === resolvedFrame.kodikRelayDocumentId, player)
    ? { episode: null, stale: true } : relay;
}

function kodikDocumentPredecessor(state, documentId, report) {
  const resolvedFrame = frameContext(state, report.documentUrl, documentId);
  const owners = Object.values(state.players || {})
    .filter(player => player.documentId === documentId)
    .map(kodikMediaBinding)
    .filter(binding => Number.isFinite(binding?.relayAt));
  const owner = owners.sort((left, right) => right.relayAt - left.relayAt)[0];
  if (owner) return { episode: owner.episode, receivedAt: owner.relayAt };
  return Number.isFinite(resolvedFrame?.kodikRelayAt)
    ? { episode: resolvedFrame.episode, receivedAt: resolvedFrame.kodikRelayAt }
    : report.kodikPredecessor ?? null;
}

function resolveKodikMedia(player, relayEpisode, previousBinding, previousEpisode = null, relayAt = undefined) {
  const mount = player.frameMediaSlot?.mount ?? 1;
  const generation = player.mediaGeneration;
  const ready = player.kodikNativeReady
    ?? (player.readyState !== 0 && Number.isFinite(player.duration) && player.duration > 0);
  const knownMedia = Number.isSafeInteger(generation) && ready && player.locallyVisible === true;
  // A contradictory provisional label cannot lend its existing clock to a relay.
  const binding = previousBinding || (knownMedia && relayEpisode !== null && Number.isInteger(previousEpisode) && relayEpisode !== previousEpisode
    ? { episode: previousEpisode, mount, generation, mediaVersion: player.frameMediaSlot?.mediaVersion } : null);
  const mediaVersion = player.frameMediaSlot?.mediaVersion;
  const sameMedia = binding && (mediaVersion != null && binding.mediaVersion != null
    ? mediaVersion === binding.mediaVersion : mount === binding.mount && generation === binding.generation);
  const canOwn = relayEpisode !== null && (!binding || (sameMedia === (relayEpisode === binding.episode)));
  return {
    binding: knownMedia && canOwn
      ? { episode: relayEpisode, mount, generation, mediaVersion, relayAt: relayAt ?? binding?.relayAt } : binding,
    awaiting: Boolean(binding && !sameMedia && !canOwn),
    hideClock: Boolean(binding && (!canOwn || !knownMedia)),
    nativeReady: ready,
  };
}

function refreshNestedFrameVisibility(state, context) {
  if (context.topFrame || !Object.values(state.players || {}).some(player =>
    player.documentId === context.documentId && player.locallyVisible === true && hasVideoEvidence(player))) return;
  const now = Date.now();
  const targets = AniRekoTrust.frameVisibilityRefreshTargets(
    state.frameReports, state.topDocumentId, context.documentUrl, context.documentId
  );
  for (const documentId of targets) {
    const report = state.frameReports[documentId];
    if (now - Math.max(report.observedAt, report.refreshRequestedAt || 0) < 10_000) continue;
    report.refreshRequestedAt = now;
    chrome.tabs.sendMessage(state.tabId, { type: 'anireko-refresh-frame-visibility' }, { documentId }).catch(() => {});
  }
}

function hasVideoEvidence(player) {
  return Number.isFinite(player?.duration) && player.duration > 0;
}

function eligibleSignalPlayer(player) {
  return hasVideoEvidence(player)
    && AniRekoTrust.playerVisibilityConfirmed(player);
}

function activePlayerEntry(state) {
  // An unconfirmed frame can still be the source of an ambiguous episode signal.
  const active = activePlayer(state, { requireConfirmedVisibility: false });
  return Object.entries(state.players || {}).find(([, player]) => player === active) || null;
}

function playerEntryForEpisodeSignal(state, signal) {
  const entries = Object.entries(state.players || {}).filter(([, player]) => eligibleSignalPlayer(player));
  let candidates;
  if (!signal.topFrame) {
    candidates = entries.filter(([, player]) => player.documentId === signal.documentId);
  } else if (signal.sourceKind === 'player-message') {
    const exact = normalizedUrl(signal.sourceFrameUrl);
    candidates = entries.filter(([, player]) => normalizedUrl(player.frameUrl) === exact);
    if (candidates.length === 0) {
      const loose = looseFrameKey(signal.sourceFrameUrl);
      candidates = entries.filter(([, player]) => looseFrameKey(player.frameUrl) === loose);
    }
  } else {
    candidates = entries;
  }
  if (candidates.length !== 1) return null;
  const active = activePlayerEntry(state);
  return active && active[0] === candidates[0][0] ? candidates[0] : null;
}

function applyEpisodeSignal(state, signal) {
  const target = playerEntryForEpisodeSignal(state, signal);
  if (!target) return false;
  const [, player] = target;
  if (player.kodikFrame || (player.frameRouteEpisode && signal.episode !== player.episode)) return true;
  if (signal.authoritative || player.episode == null) {
    player.episode = signal.episode;
    player.episodeAuthoritative = Boolean(signal.authoritative);
    player.episodeSignalKind = signal.sourceKind;
  }
  return true;
}

function queueEpisodeSignal(state, signal) {
  if (applyEpisodeSignal(state, signal)) return;
  const cutoff = Date.now() - 30_000;
  state.pendingEpisodeSignals = [...(state.pendingEpisodeSignals || []), signal]
    .filter((item) => Number(item.observedAt) >= cutoff)
    .slice(-10);
}

async function flushBeforeEpisodeSignal(state, signal, binding) {
  const player = playerEntryForEpisodeSignal(state, signal)?.[1];
  if (player && !player.kodikFrame && !player.frameRouteEpisode && player === state.player && player.episode !== signal.episode
    && (signal.authoritative || player.episode == null)) {
    await flushTabProgress(state.tabId, binding, false);
  }
  return localWriteCurrent(binding) && stateMatchesLatestReceipt(state.tabId, state);
}

async function applyPendingEpisodeSignals(state, binding) {
  const cutoff = Date.now() - 30_000;
  const pending = [];
  for (const signal of state.pendingEpisodeSignals || []) {
    if (Number(signal.observedAt) < cutoff) continue;
    if (!await flushBeforeEpisodeSignal(state, signal, binding)) return false;
    if (!applyEpisodeSignal(state, signal)) pending.push(signal);
  }
  state.pendingEpisodeSignals = pending;
  return true;
}

function activePlayerHint(state) {
  const candidates = (state.frames || []).filter((frame) => frame.visible === true
    && Number.isInteger(frame.episode)
    && frame.rect?.width >= 240
    && frame.rect?.height >= 135);
  if (candidates.length !== 1) return null;
  const hint = candidates[0];
  return {
    player: 'iframe-shell',
    frameUrl: hint.src,
    episode: hint.episode,
    voice: state.topVoice || state.recognition?.voice || null,
    frameVisible: true,
    locallyVisible: true,
    playbackStarted: false,
    playing: false,
    paused: true,
    observedAt: Date.now(),
  };
}

const RU_NUMBER_WORD_VALUES = Object.freeze({
  ноль: 0,
  один: 1,
  одна: 1,
  одно: 1,
  два: 2,
  две: 2,
  три: 3,
  четыре: 4,
  пять: 5,
  шесть: 6,
  семь: 7,
  восемь: 8,
  девять: 9,
  десять: 10,
  одиннадцать: 11,
  двенадцать: 12,
  тринадцать: 13,
  четырнадцать: 14,
  пятнадцать: 15,
  шестнадцать: 16,
  семнадцать: 17,
  восемнадцать: 18,
  девятнадцать: 19,
  двадцать: 20,
  тридцать: 30,
  сорок: 40,
  пятьдесят: 50,
  шестьдесят: 60,
  семьдесят: 70,
  восемьдесят: 80,
  девяносто: 90,
  сто: 100,
  двести: 200,
  триста: 300,
  четыреста: 400,
  пятьсот: 500,
  шестьсот: 600,
  семьсот: 700,
  восемьсот: 800,
  девятьсот: 900,
});
const RU_NUMBER_WORD_SCALES = Object.freeze({
  тысяча: 1000,
  тысячи: 1000,
  тысяч: 1000,
  миллион: 1_000_000,
  миллиона: 1_000_000,
  миллионов: 1_000_000,
});

function normalizeRussianNumberWords(tokens) {
  const normalized = [];
  for (let index = 0; index < tokens.length;) {
    let cursor = index;
    let total = 0;
    let current = 0;
    let matched = false;
    while (cursor < tokens.length) {
      const token = tokens[cursor];
      const nextToken = tokens[cursor + 1];
      if (/^\d+$/u.test(token)
        && (matched || Object.prototype.hasOwnProperty.call(RU_NUMBER_WORD_SCALES, nextToken))) {
        current += Number(token);
      } else if (Object.prototype.hasOwnProperty.call(RU_NUMBER_WORD_VALUES, token)) {
        current += RU_NUMBER_WORD_VALUES[token];
      } else if (Object.prototype.hasOwnProperty.call(RU_NUMBER_WORD_SCALES, token)) {
        current ||= 1;
        total += current * RU_NUMBER_WORD_SCALES[token];
        current = 0;
      } else {
        break;
      }
      matched = true;
      cursor += 1;
    }
    if (matched) {
      normalized.push(String(total + current));
      index = cursor;
    } else {
      normalized.push(tokens[index]);
      index += 1;
    }
  }
  return normalized;
}

function foldTitleDigits(value) {
  return value.replace(/(?![0-9])\p{Nd}/gu, (digit) => {
    const codePoint = digit.codePointAt(0);
    let first = codePoint;
    // Decimal digits are assigned in ordered sets of ten. Some sets are adjacent.
    while (/\p{Nd}/u.test(String.fromCodePoint(first - 1))) first--;
    return String((codePoint - first) % 10);
  });
}

function normalizeTitleCharacters(value) {
  // Fold width forms without equating unrelated compatibility characters.
  const title = String(value || '').replace(/[\uFF01-\uFF5E\uFF61-\uFF9F]+/gu, (text) => text.normalize('NFKC'));
  return foldTitleDigits(title).normalize('NFC');
}

function titleKeyFromCharacters(title, separators = /[^\p{L}\p{M}0-9]+/gu) {
  const tokens = title
    .toLocaleLowerCase('ru')
    .replace(/ё/gu, 'е')
    .replace(separators, ' ')
    .trim()
    .split(/\s+/u)
    .filter(Boolean);
  return normalizeRussianNumberWords(tokens).join(' ');
}

function titleSearchKey(value) {
  return titleKeyFromCharacters(normalizeTitleCharacters(value));
}

function titleExactKeys(value) {
  const source = normalizeTitleCharacters(value);
  const compactIntrawordHyphens = source.replace(
    /([a-zа-я])[-‐‑‒–—―]+([a-zа-я])/giu,
    '$1$2',
  );
  return new Set([
    titleKeyFromCharacters(source),
    titleKeyFromCharacters(compactIntrawordHyphens),
  ].filter(Boolean));
}

function lexicallyExactTitle(left, right) {
  const rightKeys = titleExactKeys(right);
  return Array.from(titleExactKeys(left)).some((key) => rightKeys.has(key));
}

function titleNumberTokens(value) {
  // Keep the existing numeric evidence rules, including digits next to CJK letters.
  const key = titleKeyFromCharacters(normalizeTitleCharacters(value), /[^a-zа-я0-9]+/gu);
  return key.split(' ').filter((token) => /^\d+$/u.test(token));
}

function numericallyCompatibleCandidate(query, candidate) {
  const wantedNumbers = titleNumberTokens(query);
  if (!wantedNumbers.length) return true;
  const candidateNumbers = new Set([
    ...titleNumberTokens(candidate?.title),
    ...titleNumberTokens(candidate?.subtitle),
  ]);
  // A translation may legitimately omit a number, but an explicit different
  // number is a strong contradiction (3000 years is not 100000 years).
  if (!candidateNumbers.size) return true;
  return wantedNumbers.every((number) => candidateNumbers.has(number));
}

function explicitSeasonRequest(value) {
  const title = String(value || '').trim();
  const patterns = [
    /^(.*?)(?:\s+|[-:])(\p{Nd}{1,2})(?:-?(?:й|ый|ий))?\s*сезон(?:а)?$/iu,
    /^(.*?)(?:\s+|[-:])сезон\s*(\p{Nd}{1,2})$/iu,
    /^(.*?)(?:\s+|[-:])(\p{Nd}{1,2})(?:st|nd|rd|th)?\s*season$/iu,
    /^(.*?)(?:\s+|[-:])season\s*(\p{Nd}{1,2})$/iu,
  ];
  for (const pattern of patterns) {
    const match = title.match(pattern);
    if (!match) continue;
    const seasonNumber = Number(foldTitleDigits(match[2]));
    const baseTitle = String(match?.[1] || '').trim();
    if (baseTitle.length >= 2 && Number.isInteger(seasonNumber)
      && seasonNumber >= 2 && seasonNumber <= 99) {
      return { baseTitle, seasonNumber };
    }
  }
  return null;
}

function englishOrdinal(value) {
  const number = Number(value);
  const lastTwo = number % 100;
  if (lastTwo >= 11 && lastTwo <= 13) return `${number}th`;
  return `${number}${({ 1: 'st', 2: 'nd', 3: 'rd' })[number % 10] || 'th'}`;
}

function serialSeasonCandidate(candidate) {
  return ['TV', 'ONA'].includes(String(candidate?.type || '').toUpperCase());
}

function catalogCandidate(row) {
  const animeId = Number(row?.id ?? row?.animeId);
  if (!Number.isInteger(animeId) || animeId < 1) return null;
  const title = String(row?.title || '').trim();
  if (!title) return null;
  const yearRaw = row?.year;
  const year = yearRaw == null ? null : Number(yearRaw);
  const totalEpisodesRaw = row?.episodes ?? row?.totalEpisodes;
  const totalEpisodes = totalEpisodesRaw == null ? null : Number(totalEpisodesRaw);
  const completionMetadataReady = ['type', 'episodes', 'release_status']
    .every((key) => Object.prototype.hasOwnProperty.call(row, key))
    || row?.completionMetadataReady === true;
  return {
    animeId,
    title,
    subtitle: String(row?.subtitle || '').trim() || null,
    slug: String(row?.slug || '').trim() || null,
    year: Number.isInteger(year) && year > 0 ? year : null,
    type: String(row?.type || '').trim() || null,
    totalEpisodes: Number.isInteger(totalEpisodes) && totalEpisodes > 0 ? totalEpisodes : null,
    releaseStatus: String(row?.release_status ?? row?.releaseStatus ?? '').trim() || null,
    completionMetadataReady,
    exactAliasMatch: row?.exact_alias_match === true || row?.exactAliasMatch === true,
  };
}

async function manualMatchBinding(wanted) {
  const stored = await chrome.storage.local.get(MANUAL_MATCH_BINDINGS_KEY);
  const container = stored[MANUAL_MATCH_BINDINGS_KEY];
  if (container?.version !== MANUAL_MATCH_BINDINGS_VERSION) return null;
  const binding = container.items?.[wanted];
  const candidate = catalogCandidate(binding);
  if (!candidate) return null;
  return candidate;
}

async function saveManualMatchBinding(wanted, candidate, _ignoredLegacyQuery, writeBinding = captureLocalWrite()) {
  const mutation = manualMatchBindingsQueue.catch(() => {}).then(async () => {
    const stored = await chrome.storage.local.get(MANUAL_MATCH_BINDINGS_KEY);
    const current = stored[MANUAL_MATCH_BINDINGS_KEY];
    const items = current?.version === MANUAL_MATCH_BINDINGS_VERSION
      ? { ...(current.items || {}) }
      : {};
    items[wanted] = {
      ...candidate,
      boundAt: Date.now(),
    };
    const ordered = Object.entries(items)
      .sort(([, left], [, right]) => Number(right.boundAt || 0) - Number(left.boundAt || 0))
      .slice(0, MANUAL_MATCH_BINDINGS_MAX);
    await setLocal(writeBinding, {
      [MANUAL_MATCH_BINDINGS_KEY]: {
        version: MANUAL_MATCH_BINDINGS_VERSION,
        items: Object.fromEntries(ordered),
      },
    });
  });
  manualMatchBindingsQueue = mutation.catch(() => {});
  return mutation;
}

async function removeManualMatchBinding(wanted, writeBinding = captureLocalWrite()) {
  const mutation = manualMatchBindingsQueue.catch(() => {}).then(async () => {
    const stored = await chrome.storage.local.get(MANUAL_MATCH_BINDINGS_KEY);
    const current = stored[MANUAL_MATCH_BINDINGS_KEY];
    if (current?.version !== MANUAL_MATCH_BINDINGS_VERSION || !current.items?.[wanted]) return;
    const items = { ...current.items };
    delete items[wanted];
    await setLocal(writeBinding, {
      [MANUAL_MATCH_BINDINGS_KEY]: { version: MANUAL_MATCH_BINDINGS_VERSION, items },
    });
  });
  manualMatchBindingsQueue = mutation.catch(() => {});
  return mutation;
}

function watchProjectionPending(stored, userId, snapshot) {
  const request = stored[AniRekoWatchCommandJournal.key]?.request;
  const lane = userId + ':' + snapshot?.effective_anime_id;
  return Boolean(watchLane(request) === lane
    || (stored[AniRekoWatchCommandJournal.key] && request?.expected_user_id !== userId)
    || stored[WATCH_PARKED_KEY]?.[lane]);
}

// «Где остановился» right on the page: one small hint per page load, so the
// user does not have to open the popup. Built only from local data (browser
// history and the account's cached cycle and bulk progress) — no extra request.
const RESUME_HINT_PREF_KEY = 'resume-hint';
function cancelPageHint(tabId, state) {
  // The hint may still be on its way when playback starts or it is turned off.
  if (state) state.hintCancelledToken = state.navigationToken;
  const hint = state?.resumeAtOpen;
  if (!hint || hint.navigationToken !== state.navigationToken || hint.pageDismissed) return;
  hint.pageDismissed = true;
  chrome.tabs.sendMessage(Number(tabId), { type: 'anireko-dismiss-resume-hint',
    documentToken: hint.navigationToken, pageRoute: state.pageUrl?.split('#', 1)[0] },
  { frameId: 0 }).catch(() => {});
}

async function maybeSendResumeHint(tabId, state, writeBinding, titleCheck = null) {
  const token = state?.navigationToken;
  const confirmed = confirmedAnimeMatch(state.match);
  const sourceKey = state.localSourceKey;
  if (!token || state.resumeHintToken === token || (!confirmed && !sourceKey)) return;
  const ownerKey = localHistoryOwner();
  state.resumeHintToken = token;
  const documentId = state.topDocumentId;
  const route = state.pageUrl?.split('#', 1)[0];
  const animeId = confirmed ? Number(state.match.animeId) : null;
  const sameTitle = live => confirmed
    ? confirmedAnimeMatch(live.match) && Number(live.match.animeId) === animeId
    : live.match && !confirmedAnimeMatch(live.match) && live.localSourceKey === sourceKey
      && localHistoryOwner() === ownerKey;
  const journalKey = AniRekoWatchCommandJournal.key;
  const stored = await chrome.storage.local.get(['watch-history', RESUME_BULK_KEY, 'auto-mark',
    SYNC_ACCOUNT_KEY, RESUME_HINT_PREF_KEY, PRIVACY_CONSENT_KEY, journalKey, WATCH_PARKED_KEY]);
  requireLocalWrite(writeBinding);
  const consent = stored[PRIVACY_CONSENT_KEY];
  if (consent?.version !== PRIVACY_CONSENT_VERSION || !Number.isFinite(consent.acceptedAt)) return;
  const boundId = stored['auto-mark'] === true ? stored[SYNC_ACCOUNT_KEY]?.id : null;
  const accountStillCurrent = () => Number.isSafeInteger(boundId) && boundId > 0
    && sessionIdentityKey(sessionInfoCache) === 'user:' + boundId && Date.now() < sessionInfoExpiresAt;
  const accountId = confirmed && accountStillCurrent() ? boundId : null;
  let projection = null;
  if (accountId !== null) {
    const key = popupHistoryKey(accountId, animeId);
    const snapshot = (await chrome.storage.local.get(key))[key]?.snapshot;
    requireLocalWrite(writeBinding);
    projection = { snapshot, pending: watchProjectionPending(stored, accountId, snapshot) };
  }
  const { point: best, lastLaunch: latestLaunch } = AniRekoActivity.resolveResume({
    projection, userId: accountId, animeId,
    records: AniRekoActivity.resumeRecords(stored['watch-history'], animeId, undefined,
      Date.now() < sessionInfoExpiresAt ? sourceKey : null, ownerKey),
    progress: AniRekoActivity.cachedResumeProgress(stored[RESUME_BULK_KEY], accountId, animeId),
  });
  const current = stateByTab[String(tabId)];
  if (!best || (sourceKey && current?.localSourceKey !== sourceKey)
    || (best.localOwner && (best.localOwner !== localHistoryOwner() || Date.now() >= sessionInfoExpiresAt))
    || (best.source !== 'browser' && !accountStillCurrent())
    || current?.navigationToken !== token || current.topDocumentId !== documentId
    || !sameTitle(current)
    || current.resumeAtOpen?.navigationToken === token) return;
  current.resumeHintToken = token;
  const watched = best.completed || (best.duration > 0 && best.position / best.duration >= 0.8);
  const lastLaunch = latestLaunch && latestLaunch.lastWatchedAt > best.at
    && (latestLaunch.episode !== best.episode || Math.round(latestLaunch.position) !== Math.round(best.position))
    ? { episode: latestLaunch.episode ?? null, position: latestLaunch.position, at: latestLaunch.lastWatchedAt,
      voice: latestLaunch.voice || null, navigationToken: latestLaunch.navigationToken || null }
    : null;
  // Where the user stopped before this page opened. The popup keeps showing it
  // while the video plays; live progress would only repeat the player card.
  current.resumeAtOpen = { navigationToken: token, animeId, episode: best.episode,
    ...(best.localOwner ? { localSourceKey: sourceKey, localOwner: ownerKey } : {}),
    position: Math.round(best.position), voice: best.voice ? String(best.voice).slice(0, 80) : null,
    at: best.at > 0 ? best.at : null, watched, lastLaunch,
    userId: best.source === 'browser' ? null : accountId };
  await setSession(writeBinding, { [`tab:${tabId}`]: current });
  requireLocalWrite(writeBinding);
  // Already watching, or turned off: no toast on the page.
  if (stored[RESUME_HINT_PREF_KEY] === false || !route || !documentId || watchingPlayer(current.player)
    || current.hintCancelledToken === token) return;
  // The hint also says that the title is already finished. A slow account
  // answer must not hold back the saved position.
  if (titleCheck) await Promise.race([titleCheck, new Promise(resolve => setTimeout(resolve, 1500))]);
  // Decided once: an answer that comes later has no saved owner to dismiss it.
  const known = titleCheck && localWriteCurrent(writeBinding) && titleCompleted(current)
    ? titleCompletions.get(current) : null;
  if (known && current.resumeAtOpen?.navigationToken === token && !current.resumeAtOpen.userId) {
    // Saved before the hint appears: a restarted worker must still find its owner.
    current.resumeAtOpen.finishedUserId = known.userId;
    await setSession(writeBinding, { [`tab:${tabId}`]: current });
  }
  try {
    const reply = await chrome.tabs.sendMessage(tabId, { type: 'anireko-detector-status' }, { documentId });
    if (!localWriteCurrent(writeBinding) || reply?.ok !== true || reply.documentToken !== token
      || reply.documentUrl?.split('#', 1)[0] !== route || !Number.isSafeInteger(reply.resumeRoute)
      || stateByTab[String(tabId)] !== current || current.pageUrl?.split('#', 1)[0] !== route
      || current.navigationToken !== token || watchingPlayer(current.player) || current.hintCancelledToken === token
      || !sameTitle(current) || (best.localOwner && (best.localOwner !== localHistoryOwner() || Date.now() >= sessionInfoExpiresAt))
      || (best.source !== 'browser' && !accountStillCurrent())) return;
    const owner = current.resumeAtOpen?.userId ?? current.resumeAtOpen?.finishedUserId;
    const finished = known && owner === known.userId && titleCompleted(current) ? known : null;
    await chrome.tabs.sendMessage(tabId, { type: 'anireko-resume-hint', documentToken: token,
      accountBacked: best.source !== 'browser' || Boolean(finished),
      userId: current.resumeAtOpen.userId ?? finished?.userId ?? null, resumeRoute: reply.resumeRoute,
      title: String((confirmed ? current.match.title : current.recognition.title) || '').slice(0, 180), episode: best.episode,
      position: Math.round(best.position), voice: best.voice ? String(best.voice).slice(0, 80) : null,
      watched, at: best.at > 0 ? best.at : null,
      finished: finished ? { rewatch: finished.rewatch } : null,
      lastLaunch: lastLaunch && { episode: lastLaunch.episode, position: lastLaunch.position, at: lastLaunch.at },
    }, { frameId: 0 });
  } catch { /* the page went away or has no detector */ }
}

// A short muted video is a page preview, not an episode being watched.
// The toolbar icon carries a check when the signed-in account has already
// finished the title on this page. One small read per page; the same 24-hour
// snapshot cache serves the popup.
const titleCompletionChecks = new WeakMap();
// Memory only: a restarted worker checks the account again before it draws.
let titleCompletions = new WeakMap();

function snapshotTitleCompleted(snapshot) {
  return (snapshot.watchlist_completed ?? snapshot.previously_completed) === true
    || snapshot.totals?.completed > 0;
}

// The viewing number when it is known, true for a repeat without a number.
function snapshotRewatch(snapshot) {
  const origins = [...(snapshot.origins || []), ...(snapshot.selected_origin ? [snapshot.selected_origin] : [])];
  const origin = origins.find(item => item.state?.current?.cycle_id === snapshot.foreground?.cycle_id);
  if (snapshot.readiness !== 'ready' || origin?.state?.current?.kind !== 'rewatching') return null;
  const count = snapshot.totals?.completed;
  return Number.isSafeInteger(count) && count > 0 && origin.anime_id === snapshot.requested_anime_id ? count + 1 : true;
}

function titleCompleted(state) {
  const known = titleCompletions.get(state);
  return known?.completed === true && confirmedAnimeMatch(state.match)
    && Number(state.match.animeId) === known.animeId
    && sessionIdentityKey(sessionInfoCache) === `user:${known.userId}`;
}

function refreshActionIcons(skipChecked = false) {
  for (const [tabId, state] of Object.entries(stateByTab)) {
    // This tab draws its icon after its own check.
    if (skipChecked && titleCompletionChecks.has(state)) continue;
    updateActionIcon(Number(tabId), state).catch(() => {});
  }
  // Tabs that this worker has not touched yet still show their last icon.
  chrome.storage.session.get(null).then(stored => {
    for (const [key, state] of Object.entries(stored)) {
      const tabId = key.slice(4);
      if (/^tab:\d+$/u.test(key) && !stateByTab[tabId]) updateActionIcon(Number(tabId), state).catch(() => {});
    }
  }).catch(() => {});
}

function publishTitleCompletion(userId, animeId, snapshot) {
  const completed = snapshotTitleCompleted(snapshot);
  const rewatch = snapshotRewatch(snapshot);
  for (const [tabId, state] of Object.entries(stateByTab)) {
    if (!confirmedAnimeMatch(state.match) || Number(state.match.animeId) !== animeId) continue;
    titleCompletions.set(state, { userId, animeId, completed, rewatch });
    updateActionIcon(Number(tabId), state).catch(() => {});
  }
}

async function checkTitleCompletion(state, writeBinding) {
  if (!state?.navigationToken || !confirmedAnimeMatch(state.match)) return;
  const animeId = Number(state.match.animeId);
  const check = [writeBinding.revision, state.navigationToken, animeId].join(':');
  if (titleCompletionChecks.get(state) === check) return;
  titleCompletionChecks.set(state, check);
  const account = await activeSyncAccount(writeBinding);
  requireLocalWrite(writeBinding);
  if (!account) return;
  const { userId } = account;
  const key = popupHistoryKey(userId, animeId);
  const saved = await savedPopupHistory(key);
  requireLocalWrite(writeBinding);
  const age = Date.now() - saved?.fetchedAt;
  if (age >= 0 && age < POPUP_HISTORY_TTL_MS && validWatchHistorySnapshot(saved.snapshot, userId, animeId)) {
    publishTitleCompletion(userId, animeId, saved.snapshot);
    return;
  }
  const generation = watchControllerGeneration;
  const revision = watchRefreshRevision;
  const response = await requestAuthenticatedWatchHistory(writeBinding, { anime_id: animeId, expected_user_id: userId });
  requireLocalWrite(writeBinding);
  if (response?.ok !== true || response.status !== 200
    || !validWatchHistorySnapshot(response.payload, userId, animeId)
    || !watchRefreshCurrent(revision, userId, animeId, response.payload.effective_anime_id)) return;
  // The popup or a finished command may have saved a newer snapshot meanwhile.
  let latest, revisionRead;
  do {
    revisionRead = popupHistorySaveRevision;
    latest = await savedPopupHistory(key);
  } while (revisionRead !== popupHistorySaveRevision);
  requireLocalWrite(writeBinding);
  if (latest?.fetchedAt !== saved?.fetchedAt && validWatchHistorySnapshot(latest?.snapshot, userId, animeId)) {
    publishTitleCompletion(userId, animeId, latest.snapshot);
    return;
  }
  // Another tab's navigation retires cache writes, not the answer for this page.
  if (generation !== watchControllerGeneration) {
    publishTitleCompletion(userId, animeId, response.payload);
    return;
  }
  await savePopupHistory(writeBinding, userId, animeId, response.payload);
}

function watchingPlayer(player) {
  return Boolean(player?.playing && (!player.muted || player.duration >= 300));
}

function confirmedAnimeMatch(match) {
  return match?.status === 'ok' && Boolean(match.animeId) && (match.exact === true || match.manual === true);
}

async function searchCatalogCandidates(query) {
  if (!await privacyConsentAccepted()) throw new Error('privacy consent required');
  const { ok, status, payload } = await apiClient.request('search', { query, limit: 20 });
  if (!ok) throw new Error(`HTTP ${status}`);
  return (Array.isArray(payload?.data) ? payload.data : [])
    .map(catalogCandidate)
    .filter((candidate) => candidate && numericallyCompatibleCandidate(query, candidate));
}

async function resolveSeasonAliasCandidate(title, primaryCandidates) {
  const request = explicitSeasonRequest(title);
  if (!request) return null;
  const roots = primaryCandidates.filter((candidate) => serialSeasonCandidate(candidate)
    && (lexicallyExactTitle(candidate.title, request.baseTitle)
      || lexicallyExactTitle(candidate.subtitle, request.baseTitle)));
  if (roots.length !== 1) return null;
  const aliasBase = String(roots[0].subtitle || roots[0].title || '').trim();
  if (!aliasBase) return null;

  const probe = `${aliasBase} ${englishOrdinal(request.seasonNumber)} Season`;
  if (probe.length > 180) return null;
  const primaryIds = new Set(primaryCandidates.map((candidate) => candidate.animeId));
  const confirmed = (await searchCatalogCandidates(probe))
    .filter((candidate) => serialSeasonCandidate(candidate)
      && candidate.exactAliasMatch === true
      && primaryIds.has(candidate.animeId));
  return confirmed.length === 1 ? confirmed[0] : null;
}

async function searchTitleCandidates(title) {
  const candidates = await searchCatalogCandidates(title);
  const season = explicitSeasonRequest(title);
  // The catalog may index "Title 3" but not "Title 3 сезон". Base-title
  // results are only candidates; automatic matching still requires the exact
  // requested-season alias below, never the base title or another season.
  return candidates.length === 0 && season
    ? searchCatalogCandidates(season.baseTitle)
    : candidates;
}

// KAN-2054 acceptance: map the recognized title to our anime_id via the
// existing public search API. Only the cleaned title string is sent.
// KAN-2695: global persistent cache + in-flight dedup + error backoff. Most
// titles use one search request; an explicit season may also need a base-title
// search and one bounded alias probe before it is cached.
function recognitionSearchIdentity(title, alternativeTitles = []) {
  const alternatives = AniRekoRecognition.normalizeAlternativeTitles(alternativeTitles, title);
  return alternatives.length ? JSON.stringify([titleSearchKey(title), alternatives]) : titleSearchKey(title);
}

function resolveAnimeMatch(title, { forceRefresh = false, alternativeTitles = [], writeBinding = captureLocalWrite() } = {}) {
  requireLocalWrite(writeBinding);
  const wanted = titleSearchKey(title);
  if (!wanted) return Promise.resolve({ status: 'none', query: title, resolvedAt: Date.now() });
  const alternatives = AniRekoRecognition.normalizeAlternativeTitles(alternativeTitles, title);
  const searchIdentity = recognitionSearchIdentity(title, alternatives);
  const requestKey = `${writeBinding.revision}:${searchIdentity}:${forceRefresh ? 'fresh' : 'cached'}`;
  let pending = searchInFlight.get(requestKey);
  if (!pending) {
    pending = resolveAnimeMatchWithBinding(title, wanted, forceRefresh, writeBinding, alternatives)
      .then((match) => ({ ...match, searchIdentity }))
      .finally(() => searchInFlight.delete(requestKey));
    searchInFlight.set(requestKey, pending);
  }
  return pending;
}

async function resolveAnimeMatchWithBinding(title, wanted, forceRefresh, writeBinding = captureLocalWrite(), alternatives = []) {
  const binding = await manualMatchBinding(wanted);
  requireLocalWrite(writeBinding);
  if (!binding) return resolveAnimeMatchUncached(title, recognitionSearchIdentity(title, alternatives), forceRefresh, writeBinding, alternatives);
  if (!forceRefresh) {
    return { status: 'ok', query: title, ...binding, exact: false, manual: true, resolvedAt: Date.now() };
  }
  try {
    const candidates = await searchCatalogCandidates(binding.title);
    const refreshed = candidates.find((candidate) => candidate.animeId === binding.animeId);
    if (!refreshed) {
      return { status: 'error', query: title, error: 'manual match not found', resolvedAt: Date.now() };
    }
    await saveManualMatchBinding(wanted, refreshed, undefined, writeBinding);
    return { status: 'ok', query: title, ...refreshed, exact: false, manual: true, resolvedAt: Date.now() };
  } catch (error) {
    return { status: 'error', query: title, error: String(error), resolvedAt: Date.now() };
  }
}

async function resolveAnimeMatchUncached(title, wanted, forceRefresh = false, writeBinding = captureLocalWrite(), alternatives = []) {
  const now = Date.now();
  const stored = await chrome.storage.local.get([SEARCH_CACHE_KEY, 'search-cache-version']);
  const cacheVersion = SEARCH_CACHE_VERSION;
  const cache = stored['search-cache-version'] === cacheVersion
    ? (stored[SEARCH_CACHE_KEY] || {})
    : {};
  const cached = cache[wanted];
  if (!forceRefresh && cached?.match && now < cached.expiresAt) {
    const onlyCandidate = cached.match.status === 'ambiguous'
      && Array.isArray(cached.match.candidates)
      && cached.match.candidates.length === 1
      ? catalogCandidate(cached.match.candidates[0])
      : null;
    if (!alternatives.length && onlyCandidate && (lexicallyExactTitle(onlyCandidate.title, title)
      || lexicallyExactTitle(onlyCandidate.subtitle, title))) {
      const promoted = {
        status: 'ok', query: title, ...onlyCandidate, exact: true, manual: false,
        seasonAlias: false, resolvedAt: now,
      };
      cache[wanted] = { match: promoted, expiresAt: now + SEARCH_TTL_PARTIAL_MS };
      await setLocal(writeBinding, {
        [SEARCH_CACHE_KEY]: cache,
        'search-cache-version': cacheVersion,
      });
      return promoted;
    }
    return cached.match;
  }
  if (now < searchBackoffUntil) {
    const fallback = { status: 'error', query: title, error: 'search backoff', resolvedAt: now };
    if (forceRefresh || alternatives.length) return fallback;
    return cached?.match || fallback;
  }
  try {
    const results = await searchTitleCandidates(title);
    let match = { status: 'none', query: title, resolvedAt: now };
    let seasonProbeUnavailable = false;
    if (results.length) {
      const exact = results.filter((candidate) => lexicallyExactTitle(candidate.title, title)
        || lexicallyExactTitle(candidate.subtitle, title));
      let seasonAlias = null;
      if (exact.length === 0) {
        try {
          seasonAlias = await resolveSeasonAliasCandidate(title, results);
        } catch {
          // The primary result is still useful. Keep the title ambiguous and
          // retry soon without poisoning the global search backoff.
          seasonProbeUnavailable = true;
        }
      }
      match = exact.length === 1 || seasonAlias
        ? {
          status: 'ok', query: title, ...(exact[0] || seasonAlias), exact: true,
          manual: false, seasonAlias: Boolean(seasonAlias), resolvedAt: now,
        }
        : { status: 'ambiguous', query: title, candidates: exact.length ? exact : results, resolvedAt: now };
    }
    if (match.status !== 'ok' && alternatives.length && !explicitSeasonRequest(title)) {
      const exactById = new Map(results
        .filter((candidate) => candidate.exactAliasMatch || lexicallyExactTitle(candidate.title, title)
          || lexicallyExactTitle(candidate.subtitle, title))
        .map((candidate) => [candidate.animeId, candidate]));
      const allById = new Map(results.map((candidate) => [candidate.animeId, candidate]));
      // Every planned response must complete. A first success or partial error
      // cannot prove uniqueness; primary exact conflicts remain conflicts.
      for (const alternative of alternatives) {
        const candidates = await searchCatalogCandidates(alternative);
        requireLocalWrite(writeBinding);
        for (const candidate of candidates) {
          if (!numericallyCompatibleCandidate(title, candidate)) continue;
          allById.set(candidate.animeId, candidate);
          if (candidate.exactAliasMatch || lexicallyExactTitle(candidate.title, alternative)
            || lexicallyExactTitle(candidate.subtitle, alternative)) {
            exactById.set(candidate.animeId, candidate);
          }
        }
      }
      const exact = [...exactById.values()];
      match = exact.length === 1
        ? { status: 'ok', query: title, ...exact[0], exact: true, manual: false, resolvedAt: now }
        : allById.size
          ? { status: 'ambiguous', query: title, candidates: exact.length ? exact : [...allById.values()], resolvedAt: now }
          : { status: 'none', query: title, resolvedAt: now };
    }
    requireLocalWrite(writeBinding);
    searchFailCount = 0;
    searchBackoffUntil = 0;
    const retryAmbiguousSeason = match.status === 'ambiguous'
      && Boolean(explicitSeasonRequest(title));
    cache[wanted] = {
      match,
      expiresAt: now + (match.status !== 'ok'
        ? seasonProbeUnavailable || retryAmbiguousSeason
          ? SEARCH_TTL_PARTIAL_MS : SEARCH_TTL_MISS_MS
        : match.completionMetadataReady ? SEARCH_TTL_OK_MS : SEARCH_TTL_PARTIAL_MS),
    };
    const keys = Object.keys(cache);
    if (keys.length > SEARCH_CACHE_MAX) {
      keys.sort((left, right) => cache[left].expiresAt - cache[right].expiresAt)
        .slice(0, keys.length - SEARCH_CACHE_MAX)
        .forEach((key) => delete cache[key]);
    }
    await setLocal(writeBinding, {
      [SEARCH_CACHE_KEY]: cache,
      'search-cache-version': cacheVersion,
    });
    return match;
  } catch (error) {
    requireLocalWrite(writeBinding);
    searchFailCount += 1;
    searchBackoffUntil = now + Math.min(30 * 60_000, 30_000 * 2 ** (searchFailCount - 1));
    const fallback = { status: 'error', query: title, error: String(error), resolvedAt: now };
    if (forceRefresh || alternatives.length) return fallback;
    return cached?.match || fallback;
  }
}

// Taste match% for the recognized anime (KAN-2697). Uses the shared cookie
// session; guests get {status:'guest'} and no badge.
function resolveTasteMatch(animeId, userKey, writeBinding = captureLocalWrite()) {
  if (userKey === 'guest') return Promise.resolve({ status: 'guest', animeId, userKey, resolvedAt: Date.now() });
  requireLocalWrite(writeBinding);
  const cacheKey = `${userKey}:${animeId}`;
  const cached = tasteCache.get(cacheKey);
  if (cached && Date.now() < cached.expiresAt) return Promise.resolve(cached.taste);
  let pending = tasteInFlight.get(cacheKey);
  if (!pending) {
    pending = resolveTasteMatchUncached(animeId, userKey, cacheKey, writeBinding)
      .finally(() => { if (tasteInFlight.get(cacheKey) === pending) tasteInFlight.delete(cacheKey); });
    tasteInFlight.set(cacheKey, pending);
  }
  return pending;
}

async function resolveTasteMatchUncached(animeId, userKey, cacheKey, writeBinding = captureLocalWrite()) {
  const now = Date.now();
  try {
    const { ok, status, payload } = await apiClient.request('taste-match', { animeId });
    requireLocalWrite(writeBinding);
    if (!ok) throw new Error(`HTTP ${status}`);
    const data = payload?.data || {};
    let taste;
    if (!data.has_profile) {
      taste = { status: 'guest', animeId, userKey, resolvedAt: now };
    } else if (data.suppressed || data.match_percent == null
      || data.confidence_label_key === 'low') {
      // Low-confidence/suppressed % must not be presented as calibrated
      // (compatibility-ux-guard invariant 7).
      taste = { status: 'no-data', animeId, userKey, resolvedAt: now };
    } else {
      taste = {
        status: 'ok',
        animeId,
        userKey,
        percent: Number(data.match_percent),
        labelKey: String(data.label_key || 'mixed'),
        confidence: String(data.confidence_label_key || 'medium'),
        resolvedAt: now,
      };
    }
    if (taste.status !== 'guest') {
      tasteCache.set(cacheKey, { taste, expiresAt: now + TASTE_TTL_MS });
      if (tasteCache.size > 100) {
        tasteCache.delete(tasteCache.keys().next().value);
      }
    }
    return taste;
  } catch (error) {
    requireLocalWrite(writeBinding);
    return { status: 'error', animeId, userKey, error: String(error), resolvedAt: now };
  }
}

function matchBadgePresentation(state) {
  const taste = state.taste;
  const actionRequired = Boolean(state.recognition?.title)
    && ['ambiguous', 'none'].includes(state.match?.status);
  const showBadge = taste?.status === 'ok' && Number.isFinite(taste.percent);
  const text = actionRequired ? '!' : showBadge ? String(taste.percent) : '';
  const color = actionRequired
    ? '#ffa502'
    : showBadge ? MATCH_BADGE_COLORS[taste.labelKey] || MATCH_BADGE_COLORS.mixed : null;
  const title = actionRequired
    ? chrome.i18n?.getMessage('actionRequiredTitle') || 'AniReko — требуется выбрать аниме'
    : chrome.i18n?.getMessage('extensionName') || 'AniReko';
  return {
    key: JSON.stringify([text, color, title]),
    text,
    color,
    title,
  };
}

// Callback form with lastError read: closing a tab mid-call otherwise logs
// "Unchecked runtime.lastError: No tab with id" even when the promise is awaited.
function callAction(method, details) {
  return new Promise((resolve, reject) => {
    const result = chrome.action[method](details, () => {
      const error = chrome.runtime?.lastError;
      if (error) reject(new Error(error.message));
      else resolve();
    });
    if (typeof result?.then === 'function') result.then(resolve, reject);
  });
}

async function updateMatchBadge(tabId, state) {
  const presentation = matchBadgePresentation(state);
  const cacheKey = String(tabId);
  if (actionBadgeRenderKeyByTab.get(cacheKey) === presentation.key) return false;
  try {
    await callAction('setBadgeText', {
      tabId,
      text: presentation.text,
    });
    if (presentation.color) {
      await callAction('setBadgeBackgroundColor', { tabId, color: presentation.color });
      if (chrome.action.setBadgeTextColor) {
        await callAction('setBadgeTextColor', { tabId, color: '#0a0a0f' });
      }
    }
    if (chrome.action.setTitle) {
      await callAction('setTitle', { tabId, title: presentation.title });
    }
    actionBadgeRenderKeyByTab.set(cacheKey, presentation.key);
    return true;
  } catch {
    return false;
  }
}

// Auto-report unreadable players (KAN-2715): an exact/manual catalog match is
// confirmed and the user actually interacted with a player, but no readable
// <video> appeared within the grace period. Anonymous by design — fetch
// WITHOUT credentials, hostname only (no path/query), structural probe only.
// Server stores 1 report/host/day; client dedups per host for 7 days.
const DIAG_DEDUP_MS = 7 * 24 * 3600 * 1000;
const diagInFlight = new Set();
const diagTimers = new Set();

function diagnosticProbe(probe) {
  const iframeHosts = [...new Set((probe?.iframes || []).map((frame) => {
    try {
      return new URL(frame.src).hostname;
    } catch {
      return null;
    }
  }).filter(Boolean))].slice(0, 10);
  return {
    videos: probe?.videos ?? 0,
    shadowHosts: probe?.shadowHosts ?? 0,
    episodeAttrElements: probe?.episodeAttrElements ?? 0,
    episodeParsed: probe?.episodeParsed ?? null,
    readyState: probe?.readyState ?? '',
    customTags: probe?.customTags ?? [],
    iframeHosts,
  };
}

// One delayed check per tab: fires after the grace period so late-initializing
// players (click-to-load) don't produce false reports. If the service worker
// dies before the timer fires, the report simply happens on a later visit.
function scheduleDiagTimer(tabId, delay, attempt, retryMs, writeBinding = captureLocalWrite()) {
  diagTimers.add(tabId);
  setTimeout(async () => {
    diagTimers.delete(tabId);
    if (!localWriteCurrent(writeBinding)) return;
    const latest = stateByTab[tabId];
    if (!latest || latest.diagSentAt || latest.diagDone) return;
    await maybeSendDiagnostic(latest, writeBinding).catch(() => {});
    if (!localWriteCurrent(writeBinding)) return;
    // Проба могла дозреть позже грейса (медленный SPA) — ограниченные
    // ретраи вместо пересоздания таймера на каждом сообщении.
    if (!latest.diagSentAt && !latest.diagDone && attempt < 3) {
      scheduleDiagTimer(tabId, retryMs, attempt + 1, retryMs, writeBinding);
    }
  }, delay);
}

// A random name of one opened page for the statistics, never sent anywhere.
function usagePage(state) {
  return usageStats.enabled ? state.usagePage ||= crypto.randomUUID() : null;
}

// Samples kept from an earlier visit to the page say nothing about this one.
function readablePlayer(state) {
  return Object.values(state.players || {}).some(player => Number.isFinite(player?.duration) && player.duration > 0
    && !(player.observedAt < state.pageNavigationAt));
}

function noteRecognition(tabId, state, epoch) {
  const result = { ok: 'recognized', ambiguous: 'ambiguous', none: 'not_found' }[state.match?.status];
  // The first answer counts, and only while its page is still the open one.
  if (!usageStats.enabled || !result || state.usageCounted || !stateMatchesLatestReceipt(tabId, state)
    || pageReopened(tabId, state) || state.recognition.observedAt < state.pageNavigationAt) return;
  state.usageCounted = true;
  usageStats.page({ key: usagePage(state), epoch, result,
    ms: Date.now() - (state.pageNavigationAt || state.recognition.observedAt) }).catch(() => {});
}

function notePlayerPress(tabId, state, at) {
  if (!usageStats.enabled || state.usagePress) return;
  state.usagePress = at;
  const key = usagePage(state);
  usageStats.press({ key, at }).then((started) => {
    if (!started || stateByTab[tabId] !== state || state.usagePage !== key) return;
    if (readablePlayer(state)) return void notePlayerFound(state, at);
    chrome.tabs.sendMessage(Number(tabId), { type: 'anireko-await-player', documentToken: state.navigationToken,
      until: at + 15000 }, { frameId: 0 }).catch(() => {});
  }).catch(() => {});
}

function notePlayerFound(state, at) {
  if (!state.usagePress || state.usageFound) return;
  state.usageFound = true;
  usageStats.player({ key: usagePage(state), readable: true, at }).catch(() => {});
}

// In-memory (сознательно НЕ в persisted-state): рестарт SW должен уметь
// начать цикл заново — diagSentAt/diagDone в состоянии защищают от дублей.
const diagCycles = new Set();

async function maybeScheduleDiagnostic(tabId, writeBinding = captureLocalWrite()) {
  const current = stateByTab[tabId];
  if (!current?.recognition?.title || !confirmedAnimeMatch(current.match)
    || !Number.isFinite(current.playerInteractionAt)
    || current.playerInteractionPageUrl !== (current.pageUrl || current.recognition.url)
    || current.playerInteractionNavigationAt !== current.pageNavigationAt
    || current.diagSentAt || current.diagDone
    || diagTimers.has(tabId)) return;
  const stored = await chrome.storage.local.get(['diag-grace-ms', PRIVACY_CONSENT_KEY]);
  requireLocalWrite(writeBinding);
  if (stored[PRIVACY_CONSENT_KEY]?.diagnostics !== true) return;
  const cycleKey = `${tabId}:${current.pageUrl || current.recognition.url}`;
  if (diagCycles.has(cycleKey)) return;
  if (diagCycles.size > 500) diagCycles.clear();
  diagCycles.add(cycleKey);
  const graceMs = Number.isFinite(stored['diag-grace-ms']) ? stored['diag-grace-ms'] : 15000;
  const signalAt = Math.max(current.recognition.observedAt, current.playerInteractionAt);
  const delay = Math.max(500, signalAt + graceMs + 250 - Date.now());
  scheduleDiagTimer(tabId, delay, 1, Math.max(graceMs, 5000), writeBinding);
}

async function maybeSendDiagnostic(current, writeBinding = captureLocalWrite()) {
  const recognition = current.recognition;
  const probe = current.probe;
  if (!recognition?.title || !probe || !confirmedAnimeMatch(current.match)
    || !Number.isFinite(current.playerInteractionAt)
    || current.playerInteractionPageUrl !== (current.pageUrl || recognition.url)
    || current.playerInteractionNavigationAt !== current.pageNavigationAt
    || current.diagSentAt) return;
  const readablePlayer = Object.values(current.players || {})
    .some((player) => Number.isFinite(player.duration) && player.duration > 0);
  if (readablePlayer) {
    // Плеер читается — репорт по этой странице не понадобится никогда.
    current.diagDone = true;
    return;
  }
  const playerSignal = (probe.iframes?.length || 0) > 0
    || (probe.shadowHosts || 0) > 0
    || (probe.customTags?.length || 0) > 0
    || (probe.videos || 0) > 0;
  if (!playerSignal) return;
  const stored = await chrome.storage.local.get(['diag-grace-ms', 'diag-sent', PRIVACY_CONSENT_KEY]);
  requireLocalWrite(writeBinding);
  const privacy = stored[PRIVACY_CONSENT_KEY];
  if (privacy?.version !== PRIVACY_CONSENT_VERSION || !Number.isFinite(privacy.acceptedAt)
    || Object.hasOwn(privacy, 'declinedAt') || privacy.diagnostics !== true) return;
  const graceMs = Number.isFinite(stored['diag-grace-ms']) ? stored['diag-grace-ms'] : 15000;
  const signalAt = Math.max(recognition.observedAt, current.playerInteractionAt);
  if (Date.now() - signalAt < graceMs) return;

  let host;
  try {
    host = new URL(current.pageUrl || recognition.url).hostname;
  } catch {
    return;
  }
  const inFlightKey = `player_unreadable:${host}`;
  if (!host || diagInFlight.has(inFlightKey)) return;
  const sent = stored['diag-sent'] || {};
  if ((sent[host] || 0) > Date.now() - DIAG_DEDUP_MS) return;
  diagInFlight.add(inFlightKey);
  try {
    const { ok, status } = await apiClient.request('diagnostic', {
      payload: {
        report_kind: 'player_unreadable',
        host,
        ext_version: chrome.runtime.getManifest().version,
        probe: diagnosticProbe(probe),
      },
    });
    if (ok || status === 204) {
      requireLocalWrite(writeBinding);
      current.diagSentAt = Date.now();
      const pruned = Object.fromEntries(Object.entries({ ...sent, [host]: Date.now() })
        .sort(([, left], [, right]) => right - left)
        .slice(0, 50));
      await setLocal(writeBinding, { 'diag-sent': pruned });
    }
  } catch { /* transient — retried on a later visit */ } finally {
    diagInFlight.delete(inFlightKey);
  }
}

// A report from the popup, sent only by the user's click. The worker takes the
// page from trusted tab state, never from the popup. One report per page and kind
// in a browser session; the site keeps one a day.
const PAGE_REPORTS_KEY = 'page-reports-sent';
const pageReportsSent = new Set();
const pageReportsInFlight = new Map();
let pageReportsSaving = Promise.resolve();
async function sendPageReport(tabId, kind, writeBinding = captureLocalWrite(), shown = undefined) {
  if (!Number.isInteger(tabId) || tabId <= 0 || !AniRekoPageReport.KINDS.includes(kind)) {
    return { ok: false, status: 400, payload: { error: 'invalid_report' } };
  }
  if (!await privacyConsentAccepted()) {
    return { ok: false, status: 403, payload: { error: 'privacy_consent_required' } };
  }
  const saved = await popupTabState(tabId, writeBinding);
  const stored = (await chrome.storage.session.get(PAGE_REPORTS_KEY))[PAGE_REPORTS_KEY] || [];
  // The last read. From here to the request nothing waits, so a refusal, another
  // page or a late recognition cannot slip in between the checks and the sending.
  const tab = await chrome.tabs.get(tabId);
  requireLocalWrite(writeBinding);
  const state = stateByTab[String(tabId)] || saved;
  const report = state?.pageUrl && stateMatchesLatestReceipt(tabId, state) && state.pageUrl === saved?.pageUrl && tab.url === state.pageUrl
    ? AniRekoPageReport.build({
      kind,
      state,
      pageTitle: tab.title,
      extVersion: chrome.runtime.getManifest().version,
      browser: AniRekoPageReport.browserLabel(globalThis.navigator?.userAgentData?.brands, globalThis.navigator?.userAgent),
    }) : null;
  // The popup only names the page and title it showed: the click was about those.
  if (!report || (shown && (shown.pageUrl !== state.pageUrl || shown.title !== (state.recognition?.title || null)))) {
    return { ok: false, status: 409, payload: { error: 'recognition_state_changed' } };
  }
  const pageKey = `${kind}:${report.page_url}`;
  if (pageReportsSent.has(pageKey) || stored.includes(pageKey)) {
    return { ok: true, status: 200, payload: { duplicate: true } };
  }
  // A second press, also from a reopened popup, gets the outcome of the first one.
  if (pageReportsInFlight.has(pageKey)) return pageReportsInFlight.get(pageKey);
  const sending = (async () => {
    usageStats.report(usagePage(state), kind === 'anime_missing' ? 'page' : 'player').catch(() => {});
    const response = await apiClient.request('page-report', { payload: report });
    if (!response.ok) return response;
    // Local data deleted meanwhile stays deleted.
    if (localWriteCurrent(writeBinding)) {
      pageReportsSent.add(pageKey);
      // One writer at a time: two reports may finish together.
      pageReportsSaving = pageReportsSaving.then(async () => {
        const sent = (await chrome.storage.session.get(PAGE_REPORTS_KEY))[PAGE_REPORTS_KEY] || [];
        await setSession(writeBinding, { [PAGE_REPORTS_KEY]: [...sent, pageKey].slice(-50) });
      }).catch(() => {});
      await pageReportsSaving;
    }
    return { ok: true, status: 204, payload: { duplicate: false } };
  })();
  pageReportsInFlight.set(pageKey, sending);
  try {
    return await sending;
  } finally {
    if (pageReportsInFlight.get(pageKey) === sending) pageReportsInFlight.delete(pageKey);
  }
}

// Open pages stop at once: no hint, no detector, no icon of a found title.
async function stopOpenTabs() {
  const stored = Object.keys(await chrome.storage.session.get(null)).filter(key => /^tab:\d+$/u.test(key));
  // All tabs: a page that is just opening has no state here yet.
  const open = (await chrome.tabs.query({}).catch(() => [])).map(tab => tab.id).filter(Number.isInteger);
  const tabIds = [...new Set([...Object.keys(stateByTab), ...stored.map(key => key.slice(4)), ...open].map(Number))];
  await Promise.all(tabIds.map(async (tabId) => {
    await disableTab(tabId, false);
    updateActionIcon(tabId, {}).catch(() => {});
    updateMatchBadge(tabId, {}).catch(() => {});
  }));
  if (stored.length) await chrome.storage.session.remove(stored);
}

// Auto-mark «watching» on the site (KAN-2695/KAN-2743). Storage key
// `auto-mark` is enabled only after explicit account binding in the popup.
// Работает только при совпадении live cookie-сессии с bound user id и exact
// catalog match. Only anime_id + expected user id leave the browser; the
// server still derives the target from the cookie and never overwrites
// watching/completed/dropped.
// Trigger threshold: ≥2 просмотренных серий ИЛИ полностью просмотренная
// серия №2+. Последнее важно для поздней установки расширения: если оно впервые
// увидело пользователя уже на 3-й серии, требовать ещё одну локальную запись
// нелогично — сам номер серии уже подтверждает, что тайтл смотрят. Серия №1
// остаётся сценарием «попробовал»; фильм без разметки серий — один полный просмотр.
const AUTO_MARK_MIN_EPISODES = 2;

function localReleaseKey(pageUrl, origin) {
  let url;
  try { url = new URL(pageUrl); } catch { return null; }
  if (!/^https?:$/u.test(url.protocol) || url.origin !== origin || url.username || url.password) return null;
  if (isDreamCastReleaseUrl(pageUrl)) return url.pathname.split('/')[3].split('-')[0];
  if (url.hostname === 'animesss.com') {
    const id = /^\/aniserials\/video\/[a-z0-9_-]+\/(\d+)-[^/]+\.html\/?$/iu.exec(url.pathname)?.[1];
    if (id) return 'aniserials:' + id;
  }
  const genericEndpoint = /^(?:watch|player|index|anime|video)(?:\.html?)?$/iu;
  // Stable release segments only. Episode paths, query strings and fragments vary between visits.
  const release = /^\/(catalog\/item|anime|titles?|release|shows)\/([\p{L}\p{N}._-]+)(?=\/|$)/iu.exec(url.pathname);
  if (release) {
    if (genericEndpoint.test(release[2])) return null;
    if (release[1].toLowerCase() !== 'shows') return release[0];
  }
  // A generic endpoint may select a different release by query or hash. Do not
  // retain those values (even hashed) or carry its position into another visit.
  if ((url.search || url.hash) && !/^\/shows\/[a-z0-9_-]+(?:\/|$)/iu.test(url.pathname)) return null;
  const path = url.pathname.replace(/\/(?:episodes?|series|seriya|ep)[-_/]?\d+(?:\.html?)?\/?$/iu, '')
    .replace(/\/$/u, '');
  return /^\/(?:[a-z0-9_-]{1,80}\/)*[a-z0-9_-]{1,80}(?:\.html?)?$/iu.test(path)
    && !genericEndpoint.test(path.slice(1)) ? path : null;
}

function historyTitleKey(title) {
  return String(title || '').toLocaleLowerCase().replace(/\s+/gu, ' ').trim();
}

function countWatchedForTitle(history, titleKey, animeId) {
  let episodes = 0;
  let fullWatch = false;
  for (const [key, record] of Object.entries(history?.records || {})) {
    if (!record?.completed || !key.startsWith(`${titleKey}::`)
      || Number(record.animeId) !== Number(animeId)) continue;
    if (key.endsWith('::full')) fullWatch = true;
    else episodes += 1;
  }
  return { episodes, fullWatch };
}

async function trustedWriteContext(state) {
  const origin = AniRekoTrust.httpOrigin(state?.sourceOrigin);
  if (!origin) return { ok: false, reason: 'origin_not_trusted' };
  // The static content script can only exist where Chrome's native site-access
  // control currently allows it. Account mutation is independently guarded by
  // explicit sync opt-in, immutable user binding, and the server user check.
  return { ok: true, origin };
}

function watchHistoryBindingCurrent(entry, event, writeBinding, userId) {
  return entry?.userId === userId && entry.animeId === event.match.animeId
    && entry.generation === watchControllerGeneration
    && watchRefreshCurrent(entry.refreshRevision, userId, entry.animeId, entry.snapshot?.effective_anime_id)
    && entry.revision === writeBinding.revision && entry.pageUrl === event.pageUrl
    && entry.documentId === event.topDocumentId && entry.navigationToken === event.navigationToken
    && entry.sourceOrigin === event.sourceOrigin
    && localWriteCurrent(writeBinding);
}

function validWatchHistorySnapshot(value, userId, animeId) {
  const positive = (number) => Number.isSafeInteger(number) && number > 0 && number <= 2147483647;
  return value?.user_id === userId && value.requested_anime_id === animeId
    && typeof value.history_adopted === 'boolean' && positive(value.effective_anime_id)
    && ['ready', 'reconciliation_required'].includes(value.readiness)
    && value.foreground?.anime_id === value.effective_anime_id
    && Number.isSafeInteger(value.foreground.generation) && value.foreground.generation >= 0
    && (value.foreground.cycle_id === null || (typeof value.foreground.cycle_id === 'string'
      && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value.foreground.cycle_id)))
    && (value.history_adopted !== false || value.foreground.cycle_id === null);
}

const HISTORY_AUTH_DENIED = Symbol('history_auth_denied');

const historyAuthDenials = new WeakMap();

function historyAuthDenialReply(status) {
  return status ? { ok: false, status, payload: { error: 'history_auth_denied' } } : null;
}

async function requestAuthenticatedWatchHistory(binding, request) {
  requireLocalWrite(binding);
  const session = sessionInfoCache;
  const response = await apiClient.request('history-read', request);
  if ((response?.status === 401 || response?.status === 403) && localWriteCurrent(binding)
    && sessionInfoCache === session && sessionIdentityKey(session) === 'user:' + request.expected_user_id) {
    // The denial belongs to the session that sent the request, even if a
    // different document or journal caller is now waiting on that read.
    historyAuthDenials.set(binding, response.status);
    noteSessionIdentity({ ok: false, status: response.status, payload: null });
    sessionInfoExpiresAt = 0;
    await removeSession(captureLocalWrite(), POPUP_SESSION_KEY).catch(() => {});
  }
  return response;
}

async function readWatchHistory(event, writeBinding, userId, refresh = false, documentOnly = false, reportAuthDenial = false) {
  const isCurrent = () => documentOnly ? watchDocumentCurrent(event, writeBinding)
    : progressEventCurrent(event, writeBinding);
  if (!isCurrent()) return null;
  let entry = watchHistoryReads.get(event.liveState);
  const sameBinding = watchHistoryBindingCurrent(entry, event, writeBinding, userId);
  if (!sameBinding || (!entry.pending && (refresh || Date.now() - entry.fetchedAt >= POPUP_HISTORY_TTL_MS))) {
    entry = { userId, animeId: event.match.animeId, revision: writeBinding.revision,
      generation: watchControllerGeneration, refreshRevision: watchRefreshRevision,
      pageUrl: event.pageUrl, documentId: event.topDocumentId, navigationToken: event.navigationToken,
      sourceOrigin: event.sourceOrigin,
      snapshot: null, pending: null, fetchedAt: Date.now() };
    watchHistoryReads.set(event.liveState, entry);
    entry.pending = (async () => {
      try {
        const key = popupHistoryKey(userId, entry.animeId);
        const saved = refresh ? null : (await chrome.storage.local.get(key))[key];
        const age = Date.now() - saved?.fetchedAt;
        const reuse = age >= 0 && age < POPUP_HISTORY_TTL_MS
          && validWatchHistorySnapshot(saved.snapshot, userId, entry.animeId);
        if (watchHistoryReads.get(event.liveState) !== entry
          || !watchHistoryBindingCurrent(entry, event, writeBinding, userId)) return;
        const response = reuse ? { ok: true, status: 200, payload: saved.snapshot } : await requestAuthenticatedWatchHistory(writeBinding, {
          anime_id: entry.animeId, expected_user_id: userId,
        });
        entry.authDeniedStatus = historyAuthDenials.get(writeBinding);
        if (entry.authDeniedStatus) return;
        if (watchHistoryReads.get(event.liveState) !== entry
          || !watchHistoryBindingCurrent(entry, event, writeBinding, userId)) return;
        if (response?.ok === true && response.status === 200
          && validWatchHistorySnapshot(response.payload, userId, entry.animeId)
          && watchRefreshCurrent(entry.refreshRevision, userId, entry.animeId, response.payload.effective_anime_id)) {
          // Copy to prevent an async consumer or popup from changing admission.
          entry.snapshot = JSON.parse(JSON.stringify(response.payload));
          watchSnapshotRefreshRevisions.set(entry.snapshot, { generation: entry.generation, revision: entry.refreshRevision });
          if (reuse) entry.fetchedAt = saved.fetchedAt;
          else await savePopupHistory(writeBinding, userId, entry.animeId, entry.snapshot);
        }
      } catch { /* unavailable remains unknown, not an implicit legacy fallback */ }
      finally { entry.pending = null; }
    })();
  }
  await entry.pending;
  if (reportAuthDenial && entry.authDeniedStatus) return { [HISTORY_AUTH_DENIED]: entry.authDeniedStatus };
  if (!isCurrent() || watchHistoryReads.get(event.liveState) !== entry
    || !watchHistoryBindingCurrent(entry, event, writeBinding, userId)) return null;
  return entry.snapshot;
}

const POPUP_HISTORY_TTL_MS = 24 * 60 * 60_000;
const POPUP_HISTORY_LIMIT = 100;
const popupHistoryKey = (userId, animeId) => `popup-history:${userId}:${animeId}`;
let popupHistoryPrune = Promise.resolve();
let popupHistorySaveRevision = 0;
let popupHistoryWrites = Promise.resolve();

// The saved snapshot after every write that started before or during the read.
async function savedPopupHistory(key) {
  let revision, saved;
  do {
    revision = popupHistorySaveRevision;
    await popupHistoryWrites;
    saved = (await chrome.storage.local.get(key))[key];
  } while (revision !== popupHistorySaveRevision);
  return saved;
}

async function savePopupHistory(binding, userId, animeId, snapshot) {
  const key = popupHistoryKey(userId, animeId);
  const revision = ++popupHistorySaveRevision;
  // Preserve the original ordering against history invalidation. Only the
  // eviction pass waits behind other eviction passes.
  const saved = setLocal(binding, { [key]: { fetchedAt: Date.now(), snapshot } });
  popupHistoryWrites = Promise.allSettled([popupHistoryWrites, saved]);
  saved.then(() => {
    if (localWriteCurrent(binding)) publishTitleCompletion(userId, animeId, snapshot);
  }).catch(() => {});
  const prune = popupHistoryPrune.then(async () => {
    await saved;
    requireLocalWrite(binding);
    if (revision !== popupHistorySaveRevision) return;
    const now = Date.now();
    const entries = Object.entries(await chrome.storage.local.get(null))
      .filter(([name]) => name.startsWith('popup-history:'));
    const keep = new Set(entries
      .filter(([, value]) => Number.isFinite(value?.fetchedAt)
        && value.fetchedAt <= now && now - value.fetchedAt < POPUP_HISTORY_TTL_MS)
      .sort(([, a], [, b]) => b.fetchedAt - a.fetchedAt)
      .slice(0, POPUP_HISTORY_LIMIT)
      .map(([name]) => name));
    if (revision !== popupHistorySaveRevision) return;
    const evicted = entries.filter(([name]) => !keep.has(name)).map(([name]) => name);
    if (evicted.length) await removeLocal(binding, evicted);
  });
  // Observe both rejections immediately, even while a prior eviction is active.
  popupHistoryPrune = Promise.all([saved, prune]).catch(() => {});
  return prune;
}

function watchRefreshCurrent(revision, userId, animeId, effectiveAnimeId) {
  return (watchRefreshRevisions.get(userId + ':' + animeId) ?? 0) <= revision
    && (watchRefreshRevisions.get(userId + ':' + effectiveAnimeId) ?? 0) <= revision;
}

function watchSnapshotRefreshCurrent(snapshot, userId, animeId) {
  const version = watchSnapshotRefreshRevisions.get(snapshot);
  return !version || (version.generation === watchControllerGeneration
    && watchRefreshCurrent(version.revision, userId, animeId, snapshot.effective_anime_id));
}

function watchRequestRefreshCurrent(revision, request) {
  return watchRefreshCurrent(revision, request.expected_user_id, request.anime_id, request.expected_effective_anime_id);
}

function invalidateWatchController() {
  watchControllerGeneration++;
  watchRefreshRevisions.clear();
  watchCycleCapabilities.clear();
  watchSettlementCapability = null;
  for (const journal of watchCycleJournals) journal.invalidate();
}

function watchDocumentCurrent(event, binding) {
  const live = event.liveState;
  return localWriteCurrent(binding) && Number.isInteger(event.tabId)
    && stateByTab[String(event.tabId)] === live
    && live.pageUrl === event.pageUrl && live.topDocumentId === event.topDocumentId
    && live.navigationToken === event.navigationToken && live.sourceOrigin === event.sourceOrigin
    && confirmedAnimeMatch(live.match) && live.match.animeId === event.match.animeId;
}

async function verifyWatchDocument(event, binding) {
  if (!watchDocumentCurrent(event, binding) || !event.topDocumentId || !event.navigationToken) return false;
  try {
    // Native documentId targets the captured document, not any tab receiver.
    const reply = await chrome.tabs.sendMessage(event.tabId, { type: 'anireko-detector-status' },
      { documentId: event.topDocumentId });
    return watchDocumentCurrent(event, binding) && reply?.ok === true
      && reply.documentUrl === event.pageUrl && reply.documentToken === event.navigationToken;
  } catch { return false; }
}

async function persistWatchCompletionTarget(binding, record, foreground, state) {
  const request = record.request;
  const lineage = record.binding.media_lineage;
  if (record.action !== 'history-command' || request.command !== 'complete'
    || !lineage || request.position_sec >= request.duration_sec
    || foreground?.anime_id !== request.expected_effective_anime_id
    || foreground.cycle_id !== null || state?.current !== null
    || state.version !== request.expected_version + 1
    || foreground.generation !== request.expected_foreground_generation + 1) return;
  await rememberWatchTerminal(binding, request, null, lineage, undefined, {
    history_id: request.history_id, anime_id: request.anime_id, cycle_id: request.cycle_id,
    command_id: crypto.randomUUID(), voice: request.voice,
    expected_version: state.version, expected_foreground_generation: foreground.generation,
    originalDocument: { document_id: record.binding.document_id, navigation_token: record.binding.navigation_token },
  });
}

function watchLane(request) {
  return Number.isSafeInteger(request?.expected_user_id) && Number.isSafeInteger(request?.expected_effective_anime_id)
    ? `${request.expected_user_id}:${request.expected_effective_anime_id}` : null;
}

// Serialize journal access, but keep durable command order only within an
// account's effective anime. A swap is one storage write, even across a crash.
async function selectWatchLane(binding, request) {
  const key = AniRekoWatchCommandJournal.key;
  const items = await chrome.storage.local.get([key, WATCH_RECOVERY_KEY, WATCH_PARKED_KEY]);
  const active = items[key];
  const parked = items[WATCH_PARKED_KEY] || {};
  const scope = watchLane(request);
  if (!scope || watchLane(active?.request) === scope) return;
  if (active && (active.action !== 'history-command' || (active.terminalOutcome && active.terminalOutcome.current_user_id !== active.request.expected_user_id)
    || active.request.expected_user_id !== request.expected_user_id || !watchLane(active.request))) return;
  const next = parked[scope];
  if (!active && !next) return;
  const lanes = { ...parked };
  if (active) {
    const recovery = items[WATCH_RECOVERY_KEY];
    lanes[watchLane(active.request)] = { record: active,
      recovery: recovery?.commandId === active.request.command_id ? recovery
        : { commandId: active.request.command_id, nextAt: Date.now() + 60_000 } };
  }
  delete lanes[scope];
  await setLocal(binding, { [key]: next?.record ?? null, [WATCH_RECOVERY_KEY]: next?.recovery ?? null,
    [WATCH_PARKED_KEY]: lanes });
}

function createWatchJournal(binding, event = null, mediaEvent = false) {
  const journal = AniRekoWatchCommandJournal.create({
    beforeAcknowledge: (record, receipt) =>
      persistWatchCompletionTarget(binding, record, receipt.foreground, receipt.state),
    beforeReleaseAcceptedSettlement: async (record, snapshot) => {
      if (record.request.command === 'progress') {
        await confirmDeferredEndPredecessor(binding, record.request);
        return;
      }
      if (record.request.command !== 'complete' || snapshot.readiness !== 'ready') return;
      const request = record.request;
      const sameOrigin = row => row?.history_id === request.history_id && row.anime_id === request.anime_id;
      const origin = snapshot.origins?.find(sameOrigin);
      if (origin) {
        await persistWatchCompletionTarget(binding, record, snapshot.foreground, origin.state);
        return;
      }
      const token = snapshot.reconciliation_token;
      if (!record.binding.media_lineage || request.position_sec >= request.duration_sec
        || snapshot.foreground.cycle_id !== null
        || snapshot.foreground.generation !== request.expected_foreground_generation + 1
        || !/^[a-f0-9]{64}$/u.test(token || '')) return;
      const response = await requestAuthenticatedWatchHistory(binding, { anime_id: request.anime_id,
        expected_user_id: request.expected_user_id,
        page: { selected_cycle_id: request.cycle_id, snapshot_token: token } });
      requireLocalWrite(binding);
      const selected = response.payload;
      if (!response.ok || !validWatchHistorySnapshot(selected, request.expected_user_id, request.anime_id)
        || selected.reconciliation_token !== token || !sameOrigin(selected.selected_origin)) {
        if (response.status >= 500 || response.status === 429 || response.status === 0
          || response.status === 409
          || (response.ok && selected?.reconciliation_token !== token)) {
          await rememberWatchRetryAfter(binding, request.command_id, response.retryAfterMs);
          throw new Error('history_completion_origin_unavailable');
        }
        return;
      }
      await persistWatchCompletionTarget(binding, record, selected.foreground, selected.selected_origin.state);
    },
    storage: {
      get: async (key) => {
        requireLocalWrite(binding);
        const data = await chrome.storage.local.get(key);
        return data[key] === null ? {} : data;
      },
      set: (items) => setLocal(binding, items),
      remove: async (key) => {
        const record = (await chrome.storage.local.get(key))[key];
        await removeLocal(binding, key);
        if (record?.request?.command_id) {
          await removeSession(binding, 'watch-replay-progress-v1:' + record.request.command_id).catch(() => {});
        }
      },
    },
    authorize: async (userId) => {
      const account = await activeSyncAccount(binding);
      return localWriteCurrent(binding) && account?.userId === userId;
    },
    client: { request: async (action, request, originalBinding) => {
      requireLocalWrite(binding);
      // A validated acknowledgement can be settled after the playback tab closes.
      // Publishing capabilities still requires the live document.
      if (event && action !== 'history-read' && !await verifyWatchDocument(event, binding)) {
        throw new Error('current_document_required');
      }
      requireLocalWrite(binding);
      if (mediaEvent && action === 'history-command' && !progressEventCurrent(event, binding)) {
        throw new Error('media_binding_changed');
      }
      if (action === 'history-command' && request.command === 'cancel') {
        // Session storage survives MV3 worker suspension without borrowing a
        // persisted playback sample as natural proof. Retry without the original
        // live document records a conservative stop requiring a new real play.
        const stopKey = watchManualStopKey(request.expected_user_id, request.expected_effective_anime_id, event?.tabId);
        const existingStops = await chrome.storage.session.get(null);
        const stopPrefix = `watch-manual-stop:${request.expected_user_id}:${request.expected_effective_anime_id}:`;
        const hasStop = Object.entries(existingStops).some(([key, stop]) => key.startsWith(stopPrefix)
          && (stop?.commandId === request.command_id
            || (!event && originalBinding?.document_id && originalBinding?.navigation_token
              && stop?.documentId === originalBinding.document_id
              && stop?.navigationToken === originalBinding.navigation_token)));
        if (!hasStop) {
          await setSession(binding, { [stopKey]: {
            documentId: event?.topDocumentId || null, navigationToken: event?.navigationToken || null,
            observedAt: Date.now(), commandId: request.command_id,
          } });
        }
        if (event && !await verifyWatchDocument(event, binding)) throw new Error('current_document_required');
      }
      if (action === 'history-command' && request.command === 'complete') {
        // Covers automatic Complete, manual Complete and explicit original retry.
        // Failed persistence must prevent POST, not merely lose a local hint.
        await rememberWatchTerminal(binding, request, event, originalBinding?.media_lineage, originalBinding?.top_context);
        requireLocalWrite(binding);
        if (event && !await verifyWatchDocument(event, binding)) throw new Error('current_document_required');
        if (mediaEvent && !progressEventCurrent(event, binding)) throw new Error('media_binding_changed');
      }
      requireLocalWrite(binding);
      const response = action === 'history-read' ? await requestAuthenticatedWatchHistory(binding, request)
        : await apiClient.request(action, request);
      if (response.ok && localWriteCurrent(binding) && (action === 'history-select'
        || action === 'history-settle' || (action === 'history-command'
          && ['start', 'complete', 'cancel'].includes(request.command)))) clearListMarks();
      if (action !== 'history-read' && [401, 409].includes(response.status)) {
        sessionInfoExpiresAt = 0;
        await removeSession(binding, POPUP_SESSION_KEY).catch(() => {});
      }
      if (action !== 'history-read' && (response.ok || response.status === 409
        || response.status === 0 || response.status >= 500)) {
        const original = action === 'history-settle' ? request.request : request;
        if (original?.anime_id && original.expected_user_id) {
          await removeLocal(binding, [popupHistoryKey(original.expected_user_id, original.anime_id),
            popupHistoryKey(original.expected_user_id, original.expected_effective_anime_id || original.anime_id)]).catch(() => {});
        }
      }
      if (action === 'history-read' && !request.page && response.ok
        && validWatchHistorySnapshot(response.payload, request.expected_user_id, request.anime_id)) {
        await savePopupHistory(binding, request.expected_user_id, request.anime_id, response.payload).catch(() => {});
      }
      const commandId = action === 'history-settle' ? request.request?.command_id : request.command_id;
      if (commandId && action !== 'history-read' && [400, 403].includes(response.status)) {
        const previous = (await chrome.storage.local.get(WATCH_RECOVERY_KEY))[WATCH_RECOVERY_KEY];
        await setLocal(binding, { [WATCH_RECOVERY_KEY]: {
          ...(previous?.commandId === commandId && { attemptedEpisode: previous.attemptedEpisode ?? null, manualRejected: previous.manualRejected === true }),
          commandId, rejected: response.status,
        } });
        console.warn('AniReko history command rejected', response.status);
      } else if (commandId && Number.isFinite(response?.retryAfterMs) && response.retryAfterMs > 0) {
        await rememberWatchRetryAfter(binding, commandId, response.retryAfterMs);
      }
      return response;
    } },
  });
  watchCycleJournals.add(journal);
  return journal;
}

function freezeWatchValue(value) {
  if (value && typeof value === 'object') {
    Object.values(value).forEach(freezeWatchValue);
    Object.freeze(value);
  }
  return value;
}

function publishWatchCapabilities(event, binding, userId, snapshot, repair = null) {
  // Only the newest rendered snapshot for this source remains actionable.
  for (const [id, capability] of watchCycleCapabilities) {
    if (capability.event.liveState === event.liveState) watchCycleCapabilities.delete(id);
  }
  const actions = [];
  const add = (command, request, state = null) => {
    if (command !== 'initialize') {
      try { AniRekoApiClient.historyIntent('history-command', { ...request, command_id: crypto.randomUUID() }); }
      catch { return; }
    }
    const id = crypto.randomUUID();
    const capability = Object.freeze({ id, command, request: freezeWatchValue({ ...request }), userId,
      generation: watchControllerGeneration, event, binding });
    // Do not recursively freeze live SW state/barrier: they are reference fences.
    watchCycleCapabilities.set(id, capability);
    actions.push({ capabilityId: id, command, animeId: request.anime_id ?? event.match.animeId,
      cycleId: request.cycle_id ?? null, kind: state?.current?.kind ?? null,
      ordinal: state?.current?.tracked_start_ordinal ?? null });
  };
  if (snapshot.readiness === 'ready') {
    if (snapshot.primary_history_id === null) add('initialize', { expected_user_id: userId });
    const foreground = snapshot.foreground;
    const identity = (historyId, animeId, version) => ({
      expected_user_id: userId, history_id: historyId, anime_id: animeId,
      expected_effective_anime_id: snapshot.effective_anime_id, expected_version: version,
      expected_foreground_generation: foreground.generation,
    });
    if (snapshot.primary_history_id && snapshot.start_state?.current === null && foreground.cycle_id === null) {
      add('start', { ...identity(snapshot.primary_history_id, snapshot.start_anime_id, snapshot.start_state.version),
        command: 'start' });
    }
    const origins = [...(Array.isArray(snapshot.origins) ? snapshot.origins : [])];
    if (snapshot.selected_origin) origins.push(snapshot.selected_origin);
    const seen = new Set();
    for (const origin of origins) {
      const state = origin?.state;
      const current = state?.current;
      if (!current || seen.has(current.cycle_id)) continue;
      seen.add(current.cycle_id);
      const base = { ...identity(origin.history_id, origin.anime_id, state.version), cycle_id: current.cycle_id };
      if (current.status === 'active' && foreground.cycle_id === current.cycle_id) {
        const commands = Number.isSafeInteger(current.duration_sec) && current.duration_sec >= 300
          ? ['pause', 'cancel', 'complete'] : ['pause', 'cancel'];
        for (const command of commands) add(command, { ...base, command,
          ...(command === 'complete' ? { episode: current.episode, position_sec: current.position_sec,
            duration_sec: current.duration_sec, voice: current.voice } : {}) }, state);
      } else if (current.status === 'paused' && foreground.cycle_id === null) {
        for (const command of ['resume', 'cancel']) add(command, { ...base, command }, state);
      }
    }
  }
  if (repair?.complete === true && snapshot.readiness === 'reconciliation_required') {
    const id = crypto.randomUUID();
    const request = freezeWatchValue({ expected_user_id: userId, history_id: snapshot.primary_history_id,
      anime_id: snapshot.requested_anime_id, expected_effective_anime_id: snapshot.effective_anime_id,
      cycle_id: null, reconciliation_token: snapshot.reconciliation_token });
    // Validate root grammar before offering an action. No winner is chosen here.
    AniRekoApiClient.historyIntent('history-select', { ...request, command_id: crypto.randomUUID(), choices: [] });
    const capability = Object.freeze({ id, command: 'reconcile', request, repair: freezeWatchValue(repair), userId,
      generation: watchControllerGeneration, event, binding });
    watchCycleCapabilities.set(id, capability);
    actions.push({ capabilityId: id, command: 'reconcile', groups: repair.groups });
  }
  // Bounded volatile capabilities; eviction never deletes a durable pending command.
  while (watchCycleCapabilities.size > 512) watchCycleCapabilities.delete(watchCycleCapabilities.keys().next().value);
  return { snapshot, actions, repairComplete: repair?.complete ?? null };
}

async function loadWatchRepairChoices(event, binding, userId, snapshot) {
  const uuid = value => typeof value === 'string'
    && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value);
  const positive = value => Number.isSafeInteger(value) && value > 0 && value <= 2147483647;
  const tuple = row => [row.effective_anime_id, row.anime_id, row.history_id, row.cycle_id];
  const compare = (a, b) => {
    for (let index = 0; index < 4; index++) {
      if (a[index] !== b[index]) return a[index] < b[index] ? -1 : 1;
    }
    return 0;
  };
  const groups = new Map(); const seen = new Set(); let previous = null; let page = snapshot;
  const generation = watchControllerGeneration;
  for (;;) {
    if (!Array.isArray(page.component_choices) || page.component_choices.length > 100
      || typeof page.page?.choices_has_more !== 'boolean') throw new Error('history_choices_unavailable');
    for (const row of page.component_choices) {
      if (!positive(row?.effective_anime_id) || !positive(row.anime_id) || !uuid(row.history_id) || !uuid(row.cycle_id)
        || typeof row.competing !== 'boolean' || !Number.isSafeInteger(row.tracked_start_ordinal) || row.tracked_start_ordinal < 1
        || (row.episode !== null && (!Number.isSafeInteger(row.episode) || row.episode < 1 || row.episode > 5000))
        || !['watching', 'rewatching'].includes(row.kind) || row.catalog?.anime_id !== row.effective_anime_id
        || !['title', 'title_ru', 'title_en'].every(key => row.catalog[key] === null || typeof row.catalog[key] === 'string')) {
        throw new Error('history_choices_unavailable');
      }
      const key = tuple(row);
      if ((previous && compare(previous, key) >= 0) || seen.has(row.cycle_id)) throw new Error('history_page_restart_required');
      previous = key; seen.add(row.cycle_id);
      // Bounded volatile UI collection. Incomplete coverage never yields a POST.
      if (seen.size > 500) return { complete: false, groups: [] };
      if (!groups.has(row.effective_anime_id)) groups.set(row.effective_anime_id,
        { effectiveAnimeId: row.effective_anime_id, catalog: row.catalog, options: [], competing: row.competing });
      const group = groups.get(row.effective_anime_id);
      if (group.competing !== row.competing) throw new Error('history_page_restart_required');
      group.options.push({ cycleId: row.cycle_id, historyId: row.history_id, animeId: row.anime_id,
        ordinal: row.tracked_start_ordinal, episode: row.episode, kind: row.kind });
    }
    if (!page.page.choices_has_more) {
      if (page.page.choices_next !== null) throw new Error('history_choices_unavailable');
      break;
    }
    const next = page.page.choices_next;
    if (!previous || next?.snapshot_token !== snapshot.reconciliation_token
      || !next.after_choice || Object.keys(next.after_choice).length !== 4
      || compare(previous, tuple(next.after_choice)) !== 0) throw new Error('history_page_restart_required');
    if (!await verifyWatchDocument(event, binding) || generation !== watchControllerGeneration) throw new Error('current_document_required');
    const response = await requestAuthenticatedWatchHistory(binding, { anime_id: snapshot.requested_anime_id,
      expected_user_id: userId, page: next });
    page = response?.payload;
    if (response?.ok !== true || response.status !== 200 || !validWatchHistorySnapshot(page, userId, snapshot.requested_anime_id)
      || page.reconciliation_token !== snapshot.reconciliation_token || page.readiness !== snapshot.readiness
      || page.primary_history_id !== snapshot.primary_history_id || page.foreground.generation !== snapshot.foreground.generation
      || generation !== watchControllerGeneration) throw new Error('history_page_restart_required');
  }
  for (const group of groups.values()) {
    if (group.competing !== (group.options.length > 1)) throw new Error('history_choices_unavailable');
  }
  return { complete: true, groups: [...groups.values()].filter(group => group.competing) };
}

async function loadWatchController(event, binding, userId, suppliedSnapshot = null) {
  const generation = watchControllerGeneration;
  const refreshRevision = watchRefreshRevision;
  const prepared = watchPreparedSnapshots.get(event.liveState);
  if (suppliedSnapshot && prepared?.snapshot === suppliedSnapshot && prepared.userId === userId
    && prepared.generation === watchControllerGeneration && prepared.revision === binding.revision
    && watchRefreshCurrent(prepared.refreshRevision, userId, event.match.animeId, suppliedSnapshot.effective_anime_id)
    && watchDocumentCurrent(event, binding)) return prepared.projection;
  if (!await verifyWatchDocument(event, binding)) throw new Error('current_document_required');
  const supplied = suppliedSnapshot && watchSnapshotRefreshCurrent(suppliedSnapshot, userId, event.match.animeId)
    ? suppliedSnapshot : null;
  let snapshot = supplied || await readWatchHistory(event, binding, userId, true, true);
  if (!snapshot || !watchDocumentCurrent(event, binding)) throw new Error('history_snapshot_unavailable');
  const snapshotRevision = watchSnapshotRefreshRevisions.get(snapshot)?.revision ?? refreshRevision;
  const cycleId = snapshot.foreground.cycle_id;
  const visible = snapshot.origins?.some((origin) => origin.state?.current?.cycle_id === cycleId);
  if (cycleId && !visible) {
    const response = await requestAuthenticatedWatchHistory(binding, { anime_id: event.match.animeId,
      expected_user_id: userId, page: { selected_cycle_id: cycleId, snapshot_token: snapshot.reconciliation_token } });
    const selected = response.payload;
    if (!response.ok || response.status !== 200 || !validWatchHistorySnapshot(selected, userId, event.match.animeId)
      || selected.reconciliation_token !== snapshot.reconciliation_token
      || selected.foreground.cycle_id !== cycleId || selected.foreground.generation !== snapshot.foreground.generation
      || selected.selected_origin?.state?.current?.cycle_id !== cycleId) throw new Error('history_page_restart_required');
    snapshot = selected;
  }
  if (!await verifyWatchDocument(event, binding)) throw new Error('current_document_required');
  const repair = snapshot.readiness === 'reconciliation_required'
    ? await loadWatchRepairChoices(event, binding, userId, snapshot) : null;
  if (!await verifyWatchDocument(event, binding)) throw new Error('current_document_required');
  if (generation !== watchControllerGeneration
    || !watchRefreshCurrent(snapshotRevision, userId, event.match.animeId, snapshot.effective_anime_id)) {
    throw new Error('history_capability_changed');
  }
  const projection = publishWatchCapabilities(event, binding, userId, snapshot, repair);
  const pause = projection.actions.find(action => action.command === 'pause');
  watchPreparedSnapshots.set(event.liveState, { snapshot, projection, userId,
    progressCapability: pause && watchCycleCapabilities.get(pause.capabilityId),
    generation: watchControllerGeneration, refreshRevision, revision: binding.revision });
  return projection;
}

function reserveWatchMutation(progress = null) {
  let finish;
  const done = new Promise(resolve => { finish = resolve; });
  const reservation = Object.freeze({ done, finish, progress });
  watchMutation = reservation;
  return reservation;
}

function releaseWatchMutation(reservation) {
  if (watchMutation === reservation) watchMutation = null;
  reservation.finish();
}

async function executeWatchCapability(id, binding, choiceCycleIds, automaticEvent = null, initialPosition = null) {
  const capability = watchCycleCapabilities.get(id);
  if (watchMutation || !capability || capability.generation !== watchControllerGeneration
    || capability.binding.revision !== binding.revision || !watchDocumentCurrent(capability.event, binding)) {
    throw new Error('history_capability_changed');
  }
  const reservation = reserveWatchMutation();
  watchCycleCapabilities.delete(id);
  const commandEvent = automaticEvent || capability.event;
  if (automaticEvent && !progressEventCurrent(automaticEvent, binding)) {
    releaseWatchMutation(reservation);
    throw new Error('media_binding_changed');
  }
  const journal = createWatchJournal(binding, commandEvent, Boolean(automaticEvent));
  // Capture body, UUID and CAS synchronously, before any storage/session await.
  try {
    let choices = null;
    if (capability.command === 'reconcile') {
      if (!Array.isArray(choiceCycleIds) || choiceCycleIds.length !== capability.repair.groups.length
        || new Set(choiceCycleIds).size !== choiceCycleIds.length) throw new Error('history_choice_required');
      choices = capability.repair.groups.map(group => {
        const selected = group.options.filter(option => choiceCycleIds.includes(option.cycleId));
        if (selected.length !== 1) throw new Error('history_choice_required');
        return { history_id: selected[0].historyId, anime_id: selected[0].animeId, cycle_id: selected[0].cycleId };
      });
    } else if (choiceCycleIds !== undefined) throw new Error('history_choice_required');
    const intent = capability.command === 'initialize' ? null : journal.capture(
      capability.command === 'reconcile' ? 'history-select' : 'history-command', {
        ...capability.request, command_id: crypto.randomUUID(), ...(choices === null ? {} : { choices }),
        ...(capability.command === 'start' && initialPosition ? initialPosition : {}),
      }, { document_id: capability.event.topDocumentId, navigation_token: capability.event.navigationToken,
        revision: capability.generation });
    const account = await activeSyncAccount(binding);
    if (account?.userId !== capability.userId || !await verifyWatchDocument(capability.event, binding)) {
      throw new Error('history_capability_changed');
    }
    if (automaticEvent && !progressEventCurrent(automaticEvent, binding)) throw new Error('media_binding_changed');
    if (intent?.action === 'history-command') await selectWatchLane(binding, capability.request);
    if (capability.command === 'reconcile') {
      const parked = (await chrome.storage.local.get(WATCH_PARKED_KEY))[WATCH_PARKED_KEY];
      if (parked?.[watchLane(capability.request)] || capability.repair.groups.some(group =>
        parked?.[String(capability.userId) + ':' + group.effectiveAnimeId])) throw new Error('journal_full');
    }
    if (await journal.pending()) throw new Error('journal_full');
    let updatedSnapshot = null;
    if (capability.command === 'initialize') {
      const backoffKey = `watch-init-backoff:${capability.userId}`;
      const until = (await chrome.storage.session.get(backoffKey))[backoffKey] || 0;
      if (!watchDocumentCurrent(commandEvent, binding)
        || (automaticEvent && !progressEventCurrent(automaticEvent, binding))) throw new Error('history_capability_changed');
      if (Date.now() < until) return { ok: false, status: 429, retryAfterMs: until - Date.now() };
      const response = await apiClient.request('history-initialize', { expected_user_id: capability.userId });
      if (response.status === 429) {
        await setSession(binding, { [backoffKey]: Date.now() + (response.retryAfterMs ?? 60_000) });
      }
      if (response.status === 409) {
        sessionInfoExpiresAt = 0;
        await removeSession(binding, POPUP_SESSION_KEY);
        invalidateWatchController();
      }
      if (response.status === 400 || response.status === 403) {
        await setSession(binding, { [`watch-init-rejected:${commandEvent.tabId}`]: {
          documentId: commandEvent.topDocumentId, navigationToken: commandEvent.navigationToken,
          episode: commandEvent.player?.episode ?? null, revision: binding.revision,
          userId: capability.userId, animeId: commandEvent.match.animeId,
        } });
        console.warn('AniReko history initialization rejected', response.status);
      }
      if (!response.ok) return response;
      await removeSession(binding, [backoffKey, `watch-init-rejected:${commandEvent.tabId}`]);
    } else {
      const lineage = intent.request.command === 'complete'
        ? await watchMediaLineage(commandEvent, binding, intent.request.episode, intent.request.duration_sec) : null;
      const topContext = intent.request.command === 'complete'
        ? await watchTopContext(commandEvent, binding) : null;
      await journal.admit(intent, lineage || undefined, topContext || undefined);
      const delivered = await journal.deliver(capability.userId);
      if (!delivered.acknowledged) return { ok: false, status: 409, payload: { pending: true } };
      const refreshed = await journal.refresh(capability.userId);
      if (Number.isFinite(refreshed.response?.retryAfterMs)) {
        await rememberWatchRetryAfter(binding, intent.request.command_id, refreshed.response.retryAfterMs);
      }
      if (!refreshed.refreshed) return { ok: false, status: 409, payload: { pending: true, acknowledged: true } };
      if (validWatchHistorySnapshot(refreshed.snapshot, capability.userId, commandEvent.match.animeId)) {
        updatedSnapshot = refreshed.snapshot;
      }
    }
    // Accepted mutations retire every pre-command read, including other tabs and
    // GETs started while the command held its reservation.
    invalidateWatchController();
    if (capability.command === 'start' || capability.command === 'resume') {
      await removeSession(binding, [watchManualStopKey(capability.userId,
        capability.request.expected_effective_anime_id, capability.event.tabId),
      watchManualStopKey(capability.userId, capability.request.expected_effective_anime_id)]);
      watchPlayObservations.delete(capability.event.liveState);
    }
    const projection = await loadWatchController(commandEvent, binding, capability.userId, updatedSnapshot);
    return { ok: true, status: 200, payload: projection };
  } finally {
    watchCycleJournals.delete(journal);
    releaseWatchMutation(reservation);
  }
}

function recordWatchObservation(event, binding) {
  const scope = JSON.stringify([binding.revision, watchControllerGeneration, event.match.animeId, event.pageUrl,
    event.navigationToken, event.topDocumentId, event.sourceOrigin]);
  if (event.playerIsLive && event.playerReference && localWriteCurrent(binding)) {
    watchObservationScopes.set(event.playerReference, scope);
  }
  const player = event.player;
  const identity = JSON.stringify([player.documentId, player.playerInstanceId, player.frameUrl, player.episode, player.mediaGeneration]);
  const oldPlay = watchPlayObservations.get(event.liveState);
  if (!event.playerIsLive || !localWriteCurrent(binding) || !player.playing || player.paused !== false
    || player.ended || player.watched || player.seeking !== false
    || /pause|seek|episode-change|ended/iu.test(player.reason || '')
    || oldPlay?.scope !== scope || oldPlay?.identity !== identity) {
    watchPlayObservations.delete(event.liveState);
  }
  if (event.playerIsLive && localWriteCurrent(binding) && player.reason === 'play'
    && player.playing && player.paused === false && !player.ended
    && player.seeking === false && Number.isFinite(player.observedAt)) {
    watchPlayObservations.set(event.liveState, { scope, identity, observedAt: player.observedAt });
  }
  return scope;
}

function naturalWatchInterval(event, previous, binding = captureLocalWrite()) {
  const previousScope = previous && watchObservationScopes.get(previous);
  const previousPlay = watchPlayObservations.get(event.liveState);
  const currentScope = recordWatchObservation(event, binding);
  const player = event.player;
  // A short native run may end between timeupdate reports. Count the interval
  // only when this exact player previously emitted a live play observation.
  const stoppedAfterPlay = previousPlay?.scope === currentScope && previous?.reason === 'play'
    && previousPlay.observedAt === previous.observedAt && player.playing === false
    && ((player.reason === 'pause' && player.paused === true && !player.ended)
      || (player.reason === 'ended' && player.ended === true
        && Math.round(player.currentTime) === Math.round(player.duration)));
  if (!event.playerIsLive || !previous || previousScope !== currentScope || !previous.playing
    || (!stoppedAfterPlay && (!player.playing || player.paused !== false || player.ended))
    || previous.paused !== false || previous.ended
    || player.seeking !== false || previous.seeking !== false
    || /seek|episode-change/iu.test(player.reason || '') || /seek|episode-change/iu.test(previous.reason || '')
    || !player.documentId || player.documentId !== previous.documentId
    || !player.playerInstanceId || player.playerInstanceId !== previous.playerInstanceId
    || player.frameUrl !== previous.frameUrl || player.episode !== previous.episode
    || player.mediaGeneration !== previous.mediaGeneration
    || !Number.isFinite(player.duration) || player.duration < 300
    || Math.round(player.duration) !== Math.round(previous.duration)
    || (!stoppedAfterPlay && player.watched !== previous.watched)) return null;
  const wall = (player.observedAt - previous.observedAt) / 1000;
  const media = player.currentTime - previous.currentTime;
  if (!(wall > 0 && wall <= 15 && media > 0 && media <= 20)) return null;
  const play = stoppedAfterPlay ? previousPlay : watchPlayObservations.get(event.liveState);
  const afterPlay = Boolean(play && play.observedAt <= previous.observedAt);
  return Object.freeze({ stoppedAfterPlay, tail: player.watched === true, opening: !player.watched && previous.currentTime >= 0
    && previous.currentTime <= WATCH_OPENING_SECONDS && player.currentTime <= WATCH_OPENING_SECONDS,
    afterPlay, playObservedAt: afterPlay ? play.observedAt : null });
}

function watchManualStopKey(userId, animeId, tabId = null) {
  return `watch-manual-stop:${userId}:${animeId}:${Number.isSafeInteger(tabId) && tabId > 0 ? tabId : 'retry'}`;
}

async function watchMediaLineage(event, binding, episode, duration) {
  if (!event || !event.playerIsLive || !progressEventCurrent(event, binding)
    || (event.player.episode ?? null) !== episode || Math.round(event.player.duration) !== duration
    || !event.topDocumentId || !event.navigationToken || !event.player.documentId
    || !event.player.playerInstanceId || !event.player.frameUrl) return null;
  const lineage = [event.topDocumentId, event.navigationToken,
    event.player.documentId, event.player.frameUrl, event.player.playerInstanceId];
  if (Number.isSafeInteger(event.player.mediaGeneration)) lineage.push(event.player.mediaGeneration);
  const voice = event.player.voice || event.topVoice || event.recognition.voice || null;
  if (voice) lineage.push(voice);
  const bytes = new TextEncoder().encode(JSON.stringify(lineage));
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  if (!progressEventCurrent(event, binding)) throw new Error('media_binding_changed');
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

async function watchTopContext(event, binding) {
  if (!event || !progressEventCurrent(event, binding) || !event.topDocumentId || !event.navigationToken) return null;
  // Separate hash domain: a replacement player in the same top document is not
  // a new viewing context. The local proof contains no URL and is never uploaded.
  const bytes = new TextEncoder().encode(JSON.stringify(['anireko-watch-top-context-v1',
    event.topDocumentId, event.navigationToken]));
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  if (!progressEventCurrent(event, binding)) throw new Error('media_binding_changed');
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

async function readWatchTerminals(binding) {
  requireLocalWrite(binding);
  const stored = (await chrome.storage.local.get(WATCH_TERMINAL_KEY))[WATCH_TERMINAL_KEY];
  requireLocalWrite(binding);
  if (stored === undefined) return {};
  if (stored?.version !== 1 || !stored.byScope || typeof stored.byScope !== 'object'
    || Array.isArray(stored.byScope) || Object.keys(stored.byScope).length > 500) throw new Error('terminal_barrier_invalid');
  for (const [key, value] of Object.entries(stored.byScope)) {
    if (!/^\d+:\d+$/u.test(key) || !value || typeof value.ended !== 'boolean'
      || !(value.episode === null || (Number.isSafeInteger(value.episode) && value.episode > 0))
      || !Number.isSafeInteger(value.duration) || value.duration < 300
      || !(value.lineage === null || /^[a-f0-9]{64}$/u.test(value.lineage))
      || (Object.hasOwn(value, 'topContext') && (typeof value.topContext !== 'string'
        || !/^[a-f0-9]{64}$/u.test(value.topContext)))) throw new Error('terminal_barrier_invalid');
  }
  return stored.byScope;
}

function rememberWatchTerminal(binding, request, event = null, originalLineage, originalTopContext, finalProgress, nativeEnded = false) {
  if (originalLineage !== undefined && (typeof originalLineage !== 'string'
    || !/^[a-f0-9]{64}$/u.test(originalLineage))) return Promise.reject(new Error('terminal_barrier_invalid'));
  if (originalTopContext !== undefined && (typeof originalTopContext !== 'string'
    || !/^[a-f0-9]{64}$/u.test(originalTopContext))) return Promise.reject(new Error('terminal_barrier_invalid'));
  if (!Number.isSafeInteger(request.duration_sec) || request.duration_sec < 300
    || !(request.episode === null || (Number.isSafeInteger(request.episode) && request.episode > 0))) {
    return Promise.reject(new Error('complete_media_ineligible'));
  }
  const queued = watchTerminalQueue.catch(() => {}).then(async () => {
    const byScope = await readWatchTerminals(binding);
    const key = `${request.expected_user_id}:${request.expected_effective_anime_id}`;
    if (!Object.hasOwn(byScope, key) && Object.keys(byScope).length >= 500) throw new Error('terminal_barrier_full');
    const old = byScope[key];
    if (finalProgress !== undefined) {
      if (old?.commandId === request.command_id && old.lineage === originalLineage
        && (finalProgress === null || old.finalProgress === undefined)) {
        byScope[key] = { ...old, finalProgress };
        await setLocal(binding, { [WATCH_TERMINAL_KEY]: { version: 1, byScope } });
      }
      return;
    }
    if (request.command_id && old?.commandId === request.command_id) return;
    const observedLineage = await watchMediaLineage(event, binding, request.episode, request.duration_sec);
    const lineage = originalLineage || observedLineage;
    const same = lineage !== null && old?.lineage === lineage && old.episode === request.episode
      && old.duration === request.duration_sec;
    // A replacement player ending must not confirm the old terminal media.
    // Only a new admitted Complete intent may replace that durable binding.
    if (!request.command_id && old && !same) return;
    byScope[key] = { episode: request.episode, duration: request.duration_sec, lineage,
      ...(originalTopContext ? { topContext: originalTopContext }
        : same && old.topContext ? { topContext: old.topContext } : {}),
      ...(!request.command_id && same && old.finalProgress ? { finalProgress: old.finalProgress } : {}),
      commandId: request.command_id || (same ? old.commandId : null), ended: nativeEnded || Boolean(!request.command_id && same && old.ended)
        || Boolean(observedLineage && observedLineage === lineage
          && event.player.ended === true && event.player.reason === 'ended'
          && Math.round(event.player.currentTime) === request.duration_sec) };
    await setLocal(binding, { [WATCH_TERMINAL_KEY]: { version: 1, byScope } });
  });
  watchTerminalQueue = queued;
  return queued;
}

function completeOriginPage(snapshot) {
  return snapshot?.readiness === 'ready' && Array.isArray(snapshot.origins)
    && snapshot.page?.has_more === false && snapshot.page.next === null
    && Number.isSafeInteger(snapshot.page.origins_total)
    && snapshot.page.origins_total === snapshot.origins.length;
}

async function automaticWatchLifecycle(event, binding, userId, natural, snapshot) {
  if (!natural || watchMutation || !progressEventCurrent(event, binding)
    || !completeOriginPage(snapshot) || snapshot.foreground.cycle_id !== null) return false;
  if (natural.tail && (snapshot.history_adopted || snapshot.previously_completed)) return false;
  const stopKeys = [watchManualStopKey(userId, snapshot.effective_anime_id, event.tabId),
    watchManualStopKey(userId, snapshot.effective_anime_id)];
  const storedStops = await chrome.storage.session.get(stopKeys);
  if (!progressEventCurrent(event, binding)) return false;
  for (const stop of Object.values(storedStops)) {
    if (stop === undefined) continue;
    if (!stop || !Number.isFinite(stop.observedAt)
      || !(stop.documentId === null || typeof stop.documentId === 'string')
      || !(stop.navigationToken === null || typeof stop.navigationToken === 'string')) return false;
    const sameDocument = stop.documentId === null || (stop.documentId === event.topDocumentId
      && stop.navigationToken === event.navigationToken);
    if (sameDocument && !(natural.afterPlay && natural.playObservedAt > stop.observedAt)) return false;
  }
  const open = snapshot.origins.filter(origin => origin.state?.current);
  if (snapshot.totals?.open !== open.length) return false;
  // Incomplete multi-page origins conservatively require explicit repair/control.
  // Never start another cycle beside a paused one, even in another history.
  const command = snapshot.primary_history_id === null && open.length === 0 ? 'initialize'
    : open.length === 0 ? 'start'
      : open.length === 1 && natural.afterPlay && open[0].anime_id === event.match.animeId
        && open[0].state.current.status === 'paused' ? 'resume' : null;
  if (!command) return false;
  // Resume continues an existing cycle; only a new Start needs opening proof.
  if (command !== 'resume') {
    const barriers = await readWatchTerminals(binding);
    if (!progressEventCurrent(event, binding)) return false;
    const barrier = barriers[`${userId}:${snapshot.effective_anime_id}`];
    // Capacity itself is durable unknown evidence for an unrecorded title.
    if (!barrier && Object.keys(barriers).length >= 500) return false;
    if (barrier) {
      const multiSeries = event.match.type === 'TV' && event.match.releaseStatus === 'FINISHED'
        && event.match.completionMetadataReady === true && event.match.totalEpisodes >= 2;
      const currentTopContext = !multiSeries && barrier.topContext && natural.afterPlay
        ? await watchTopContext(event, binding) : null;
      if (!progressEventCurrent(event, binding)) return false;
      const newPlaybackContext = Boolean(currentTopContext && currentTopContext !== barrier.topContext
        && natural.afterPlay);
      const release = multiSeries
        ? Number.isInteger(event.player.episode) && event.player.episode < barrier.episode
        : (event.match.type === 'MOVIE' || event.match.totalEpisodes === 1)
          && (barrier.ended || newPlaybackContext);
      if (!natural.opening || !release) return false;
    } else if (snapshot.previously_completed) {
      if (!natural.opening || (event.match.type !== 'MOVIE' && event.player.episode !== 1)) return false;
    }
  }
  if (!watchSnapshotRefreshCurrent(snapshot, userId, event.match.animeId)) return false;
  const projection = await loadWatchController(event, binding, userId, snapshot);
  if (!progressEventCurrent(event, binding) || !watchSnapshotRefreshCurrent(snapshot, userId, event.match.animeId)) return false;
  const actions = projection.actions.filter(action => action.command === command);
  if (actions.length !== 1) return false;
  const player = event.player;
  const position = Math.round(player.currentTime);
  const duration = Math.round(player.duration);
  const finish = !snapshot.history_adopted && natural.stoppedAfterPlay && player.ended === true && player.watched === true
    && position === duration && event.match.releaseStatus === 'FINISHED'
    && (event.match.type === 'MOVIE' || event.match.completionMetadataReady === true)
    && AniRekoAutoMark.desiredStatus(event.match, player.episode) === 'completed';
  const initialPosition = (natural.tail || natural.stoppedAfterPlay) && position > 0 && position <= duration
    && resumeSessionEligible(player) ? {
    episode: player.episode ?? null, position_sec: position,
    duration_sec: duration, voice: player.voice || event.topVoice || null,
    ...(finish ? { finish: true } : {}),
  } : null;
  const result = await executeWatchCapability(actions[0].capabilityId, binding, undefined, event, initialPosition);
  if (command === 'initialize' && natural.stoppedAfterPlay && initialPosition && result.ok
    && progressEventCurrent(event, binding)) {
    const start = result.payload.actions.filter(action => action.command === 'start');
    if (start.length === 1) {
      await executeWatchCapability(start[0].capabilityId, binding, undefined, event, initialPosition);
    }
  }
  // No old observation is progress/Complete in the newly admitted cycle.
  return true;
}

async function readReplayProgressWitness(binding, record) {
  if (record?.request?.command !== 'progress') return null;
  const key = `watch-replay-progress-v1:${record.request.command_id}`;
  const legacy = 'watch-replay-progress-v1';
  const stored = await chrome.storage.session.get([key, legacy]);
  const witness = stored[key] ?? stored[legacy];
  requireLocalWrite(binding);
  if (witness?.commandId !== record.request.command_id
    || witness.documentId !== record.binding.document_id
    || witness.navigationToken !== record.binding.navigation_token) return null;
  return { identity: witness.identity, request: record.request };
}

async function preserveEndBehindPendingCommand(event, binding, target, inFlight) {
  const journal = createWatchJournal(binding);
  let pending;
  try {
    pending = await journal.pending();
    if (watchLane(pending?.request) !== watchLane(target)) {
      const parked = (await chrome.storage.local.get(WATCH_PARKED_KEY))[WATCH_PARKED_KEY];
      pending = parked?.[watchLane(target)]?.record ?? pending;
    }
  } finally {
    watchCycleJournals.delete(journal);
  }
  if (pending?.request.expected_user_id !== target.expected_user_id) return false;
  const witness = inFlight?.request?.command_id === pending.request.command_id
    ? inFlight : await readReplayProgressWitness(binding, pending);
  if (witness && pending.acknowledged) witness.confirmed = true;
  return preserveDeferredWatchEnd(event, binding, target, witness);
}

async function retryWatchCommand(binding, expectedCommandId, reportStatus = false, sameOwnerOnly = false) {
  if (watchMutation) throw new Error('history_capability_changed');
  const replayProgress = {};
  const reservation = reserveWatchMutation(replayProgress);
  // An original command receipt cannot leave pre-retry cycle capabilities live.
  // Revoke them before replay; publication still requires an explicit fresh read.
  invalidateWatchController();
  // Retry is authorized for the saved original target, not the currently shown anime.
  const journal = createWatchJournal(binding);
  try {
    const parked = (await chrome.storage.local.get(WATCH_PARKED_KEY))[WATCH_PARKED_KEY];
    const parkedCommand = Object.values(parked || {}).find(lane => lane.record.request.command_id === expectedCommandId);
    if (parkedCommand) {
      if ((await activeSyncAccount(binding))?.userId !== parkedCommand.record.request.expected_user_id) {
        throw new Error('journal_account_changed');
      }
      await selectWatchLane(binding, parkedCommand.record.request);
    }
    const pending = await journal.pending();
    if (!pending) throw new Error('journal_empty');
    if (typeof expectedCommandId !== 'string' || pending.request.command_id !== expectedCommandId) {
      throw new Error('journal_intent_changed');
    }
    const account = await activeSyncAccount(binding);
    if (!account) throw new Error('journal_account_changed');
    if (sameOwnerOnly && account.userId !== (pending.terminalOutcome?.current_user_id ?? pending.request.expected_user_id)) return;
    if (account.userId === pending.request.expected_user_id) {
      Object.assign(replayProgress, await readReplayProgressWitness(binding, pending));
    }
    let delivered;
    if (pending.version === 2) {
      delivered = pending.terminalOutcome.current_user_id === account.userId
        ? { settled: true, outcome: pending.terminalOutcome.outcome }
        : await journal.settle(account.userId);
    } else if (account.userId !== pending.request.expected_user_id) {
      delivered = await journal.settle(account.userId);
    } else {
      delivered = await journal.deliver(account.userId);
    }
    if (delivered.fenced) delivered = await journal.settle(account.userId);
    if (reportStatus && !delivered.acknowledged && !delivered.settled && delivered.response?.status === 400
      && account.userId === pending.request.expected_user_id) {
      delivered = await journal.settle(account.userId);
    }
    if (!delivered.acknowledged && !delivered.settled && delivered.response?.status === 409
      && account.userId === pending.request.expected_user_id) {
      requireLocalWrite(binding);
      const fresh = await requestAuthenticatedWatchHistory(binding, { anime_id: pending.request.anime_id,
        expected_user_id: account.userId });
      requireLocalWrite(binding);
      const snapshot = fresh?.payload;
      if (fresh?.ok && validWatchHistorySnapshot(snapshot, account.userId, pending.request.anime_id)) {
        await savePopupHistory(binding, account.userId, pending.request.anime_id, snapshot).catch(() => {});
      }
      const sameScope = fresh?.ok === true && fresh.status === 200 && snapshot?.user_id === account.userId
        && snapshot.requested_anime_id === pending.request.anime_id
        && snapshot.effective_anime_id === pending.request.expected_effective_anime_id
        && snapshot.foreground?.anime_id === pending.request.expected_effective_anime_id
        && Number.isSafeInteger(snapshot.foreground.generation);
      let stale = sameScope && pending.action === 'history-command'
        && snapshot.foreground.generation > pending.request.expected_foreground_generation;
      if (sameScope && pending.action === 'history-command' && !stale) {
        const origin = (Array.isArray(snapshot.origins) ? snapshot.origins : []).find(item =>
          item?.history_id === pending.request.history_id && item.anime_id === pending.request.anime_id);
        const start = snapshot.primary_history_id === pending.request.history_id
          && snapshot.start_anime_id === pending.request.anime_id ? snapshot.start_state : null;
        let state = origin?.state || start;
        if (!state && pending.request.cycle_id && /^[a-f0-9]{64}$/u.test(snapshot.reconciliation_token || '')) {
          requireLocalWrite(binding);
          const page = await requestAuthenticatedWatchHistory(binding, { anime_id: pending.request.anime_id,
            expected_user_id: account.userId, page: { selected_cycle_id: pending.request.cycle_id,
              snapshot_token: snapshot.reconciliation_token } });
          requireLocalWrite(binding);
          if (Number.isFinite(page?.retryAfterMs)) await rememberWatchRetryAfter(binding, expectedCommandId, page.retryAfterMs);
          const selected = page?.payload?.selected_origin;
          if (page?.ok === true && page.status === 200 && page.payload?.user_id === account.userId
            && page.payload.requested_anime_id === pending.request.anime_id
            && page.payload.effective_anime_id === pending.request.expected_effective_anime_id
            && page.payload.reconciliation_token === snapshot.reconciliation_token
            && selected?.history_id === pending.request.history_id && selected.anime_id === pending.request.anime_id) {
            state = selected.state;
          }
        }
        stale = state?.anime_id === pending.request.anime_id && Number.isSafeInteger(state.version)
          && state.version > pending.request.expected_version;
      }
      if (sameScope && pending.action === 'history-select'
        && /^[a-f0-9]{64}$/u.test(snapshot.reconciliation_token || '')
        && /^[a-f0-9]{64}$/u.test(pending.request.reconciliation_token || '')
        && snapshot.reconciliation_token !== pending.request.reconciliation_token) stale = true;
      if (stale) {
        delivered = await journal.settle(account.userId);
      }
      if (Number.isFinite(fresh?.retryAfterMs)) await rememberWatchRetryAfter(binding, expectedCommandId, fresh.retryAfterMs);
    }
    if (reportStatus && [400, 403].includes(delivered.response?.status)) {
      const recovery = (await chrome.storage.local.get(WATCH_RECOVERY_KEY))[WATCH_RECOVERY_KEY];
      if (recovery?.commandId === expectedCommandId) {
        await setLocal(binding, { [WATCH_RECOVERY_KEY]: { ...recovery, manualRejected: true } });
      }
    }
    if (!delivered.acknowledged && !delivered.settled) return { ok: false,
      status: reportStatus ? delivered.response?.status ?? 0 : 409,
      payload: { pending: true, retryAfterMs: delivered.response?.retryAfterMs,
        ...(reportStatus && delivered.response?.status === 409 && { error: 'conflict' }) } };
    if (delivered.acknowledged) {
      await confirmDeferredEndPredecessor(binding, pending.request, replayProgress);
    }
    let recoveredTerminal = null;
    const original = pending.request;
    const refreshed = await journal.refresh(account.userId, async (_record, snapshot) => {
      if (['start', 'resume'].includes(pending.request.command)
        && (delivered.acknowledged || delivered.outcome === 'accepted')) {
        const stops = await chrome.storage.session.get(null);
        const prefix = `watch-manual-stop:${account.userId}:${pending.request.expected_effective_anime_id}:`;
        const keys = Object.keys(stops).filter(key => key.startsWith(prefix)
          && (key === `${prefix}retry` || (stops[key]?.documentId === pending.binding.document_id
            && stops[key]?.navigationToken === pending.binding.navigation_token)));
        if (keys.length) await removeSession(binding, keys);
      }
      if ((!delivered.acknowledged && delivered.outcome !== 'accepted') || original.command !== 'complete'
        || account.userId !== original.expected_user_id) return;
      const terminal = (await readWatchTerminals(binding))[`${account.userId}:${original.expected_effective_anime_id}`];
      const target = terminal?.finalProgress;
      const foreground = snapshot.foreground;
      if (terminal?.ended && terminal.commandId === original.command_id && terminal.lineage === pending.binding.media_lineage
        && target?.cycle_id === original.cycle_id && foreground?.cycle_id === null
        && foreground.anime_id === original.expected_effective_anime_id
        && foreground.generation === target.expected_foreground_generation) {
        recoveredTerminal = terminal;
        const { originalDocument: _document, ...request } = target;
        return journal.capture('history-command', { ...request, command: 'progress',
          expected_user_id: account.userId, expected_effective_anime_id: original.expected_effective_anime_id,
          episode: terminal.episode, position_sec: terminal.duration, duration_sec: terminal.duration,
        }, { document_id: pending.binding.document_id, navigation_token: pending.binding.navigation_token,
          revision: watchControllerGeneration });
      }
    });
    if (Number.isFinite(refreshed.response?.retryAfterMs)) {
      await rememberWatchRetryAfter(binding, expectedCommandId, refreshed.response.retryAfterMs);
    }
    if (refreshed.successor) {
      const finalPosition = await journal.deliver(account.userId);
      if (!finalPosition.acknowledged) return { ok: false, status: 409, payload: { pending: true } };
      await rememberWatchTerminal(binding, original, null, recoveredTerminal.lineage, undefined, null);
      const finalRead = await journal.refresh(account.userId);
      if (!finalRead.refreshed) return { ok: false, status: 409, payload: { pending: true, acknowledged: true } };
    }
    if (refreshed.refreshed) invalidateWatchController();
    // This receipt is never a current-document projection. UI must explicitly reread.
    return { ok: refreshed.refreshed, status: refreshed.refreshed ? 200 : reportStatus ? 503 : 409,
      payload: { acknowledged: true, pending: !refreshed.refreshed, originalAnimeId: pending.request.anime_id,
        ...(refreshed.refreshed && { progressSynced: delivered.acknowledged || delivered.outcome === 'accepted' }),
        ...(!refreshed.refreshed && reportStatus && { error: 'refresh_failed' }),
        retryAfterMs: refreshed.response?.retryAfterMs } };
  } finally {
    watchCycleJournals.delete(journal);
    releaseWatchMutation(reservation);
  }
}

async function rememberWatchRetryAfter(binding, commandId, retryAfterMs) {
  if (!Number.isFinite(retryAfterMs) || retryAfterMs <= 0) return;
  const old = (await chrome.storage.local.get(WATCH_RECOVERY_KEY))[WATCH_RECOVERY_KEY];
  const nextAt = Math.max(Date.now() + retryAfterMs,
    old?.commandId === commandId && Number.isFinite(old.nextAt) ? old.nextAt : 0);
  await setLocal(binding, { [WATCH_RECOVERY_KEY]: { commandId, nextAt,
    attempt: old?.commandId === commandId && Number.isSafeInteger(old.attempt) ? old.attempt : 0 } });
}

let deferredWatchEndQueue = Promise.resolve();

function updateDeferredWatchEnd(binding, id, value, expectedCommand, beforeRemove) {
  const queued = deferredWatchEndQueue.catch(() => {}).then(async () => {
    requireLocalWrite(binding);
    const stored = (await chrome.storage.local.get(WATCH_DEFERRED_END_KEY))[WATCH_DEFERRED_END_KEY] || {};
    if (value) {
      if (!Object.hasOwn(stored, id) && Object.keys(stored).length >= 64) return false;
      if (value.predecessorCommandId && !value.predecessorConfirmed) {
        const key = 'watch-confirmed-progress-v1';
        const confirmed = (await chrome.storage.session.get(key))[key];
        if (confirmed?.[id]?.includes(value.predecessorCommandId)) {
          value = { ...value, predecessorConfirmed: true };
        }
      }
      if (value.ordinaryProgress && stored[id] && (!stored[id].ordinaryProgress
        || stored[id].observationAt > value.observationAt)) return false;
      stored[id] = value;
    } else {
      if (stored[id]?.request?.command_id !== expectedCommand) return false;
      if (beforeRemove) await beforeRemove();
      delete stored[id];
    }
    await setLocal(binding, { [WATCH_DEFERRED_END_KEY]: stored });
    return true;
  });
  deferredWatchEndQueue = queued;
  return queued;
}

function confirmDeferredEndPredecessor(binding, request, predecessor = null) {
  if (request?.command !== 'progress') return Promise.resolve();
  if (predecessor?.request?.command_id === request.command_id) predecessor.confirmed = true;
  const id = `${request.expected_user_id}:${request.cycle_id}`;
  const queued = deferredWatchEndQueue.catch(() => {}).then(async () => {
    requireLocalWrite(binding);
    const key = 'watch-confirmed-progress-v1';
    const confirmed = (await chrome.storage.session.get(key))[key] || {};
    const previous = confirmed[id] || [];
    if (!previous.includes(request.command_id)) {
      delete confirmed[id];
      confirmed[id] = [...previous.slice(-7), request.command_id];
      const oldest = Object.keys(confirmed).slice(0, Math.max(0, Object.keys(confirmed).length - 64));
      for (const cycle of oldest) delete confirmed[cycle];
      await setSession(binding, { [key]: confirmed });
    }
    const stored = (await chrome.storage.local.get(WATCH_DEFERRED_END_KEY))[WATCH_DEFERRED_END_KEY] || {};
    if (stored[id]?.predecessorCommandId !== request.command_id) return;
    await setLocal(binding, { [WATCH_DEFERRED_END_KEY]: {
      ...stored, [id]: { ...stored[id], predecessorConfirmed: true },
    } });
  });
  deferredWatchEndQueue = queued;
  return queued;
}

async function preserveDeferredWatchEnd(event, binding, target, predecessor) {
  const player = event.player;
  const duration = Math.round(player.duration);
  if (duration < 300 || Math.round(player.currentTime) !== duration || !event.playerIsLive
    || !progressEventCurrent(event, binding) || !(await trustedWriteContext(event)).ok
    || !await verifyWatchDocument(event, binding) || !progressEventCurrent(event, binding)) return;
  const complete = player.watched === true && AniRekoAutoMark.desiredStatus(event.match, player.episode) === 'completed'
    && !AniRekoAutoMark.needsMetadataRefresh(event.match, player.episode);
  const request = AniRekoApiClient.historyIntent('history-command', {
    ...target, command: complete ? 'complete' : 'progress', command_id: crypto.randomUUID(),
    episode: player.episode ?? null, position_sec: duration, duration_sec: duration,
    voice: player.voice || event.topVoice || event.recognition.voice || null,
  });
  const lineage = await watchMediaLineage(event, binding, request.episode, duration);
  const topContext = await watchTopContext(event, binding);
  if (!lineage || !topContext) return;
  if (complete) {
    const scope = `${request.expected_user_id}:${request.expected_effective_anime_id}`;
    const terminal = (await readWatchTerminals(binding))[scope];
    if (terminal?.lineage === lineage && terminal.episode === request.episode
      && terminal.duration === request.duration_sec && progressEventCurrent(event, binding)) {
      await rememberWatchTerminal(binding, { ...request, command_id: undefined }, event);
    }
  }
  const id = `${request.expected_user_id}:${request.cycle_id}`;
  const prior = predecessor?.request;
  const sameMedia = predecessor?.identity === closeProgressIdentity(event)
    && prior?.expected_user_id === request.expected_user_id && prior.history_id === request.history_id
    && prior.anime_id === request.anime_id && prior.cycle_id === request.cycle_id
    && prior.expected_foreground_generation === request.expected_foreground_generation
    && prior.expected_version === request.expected_version && prior.episode === request.episode
    && prior.duration_sec === request.duration_sec && prior.voice === request.voice;
  return updateDeferredWatchEnd(binding, id, { request, lineage, topContext,
    predecessorCommandId: sameMedia ? prior.command_id : null,
    predecessorPosition: sameMedia ? prior.position_sec : null,
    predecessorConfirmed: sameMedia && predecessor.confirmed === true,
    document: { document_id: event.topDocumentId, navigation_token: event.navigationToken } });
}

async function deferProgressBehindPending(binding, journal, request, document, observationAt, current, allowUnrelated = false) {
  const pending = await journal.pending();
  if (!pending || !current()) return false;
  const prior = pending?.request;
  const predecessor = prior?.command === 'progress' && pending.binding.document_id === document.document_id
    && pending.binding.navigation_token === document.navigation_token
    && ['expected_user_id', 'expected_effective_anime_id', 'history_id', 'anime_id',
      'cycle_id', 'expected_foreground_generation', 'expected_version'].every(key => prior[key] === request[key]);
  if (!predecessor && !allowUnrelated) return false;
  const id = `${request.expected_user_id}:${request.cycle_id}`;
  await updateDeferredWatchEnd(binding, id, {
    request, document, observationAt, ordinaryProgress: true,
    ...(predecessor && { predecessorCommandId: prior.command_id, predecessorConfirmed: pending.acknowledged,
      predecessorPosition: prior.position_sec, predecessorEpisode: prior.episode,
      predecessorDuration: prior.duration_sec, predecessorVoice: prior.voice }),
  });
  return true;
}

async function recoverDeferredWatchEnd(binding, journal, account, id, entry, snapshot) {
  const catalog = snapshot.requested_catalog_completion;
  const request = { ...entry.request };
  if (catalog && !entry.ordinaryProgress) {
    const totals = [catalog.episodes_total, catalog.release_episodes_total].filter(value => value !== null);
    const eligible = catalog.release_status === 'FINISHED'
      && totals.every(value => Number.isSafeInteger(value) && value > 0 && value <= 5000)
      && (totals.length < 2 || totals[0] === totals[1])
      && (catalog.type === 'MOVIE'
        ? (request.episode === null || request.episode === 1) && totals.every(total => total === 1)
        : totals.length > 0 && request.episode === totals[0]);
    request.command = eligible ? 'complete' : 'progress';
  }
  if (snapshot.effective_anime_id !== request.expected_effective_anime_id
    || snapshot.foreground.generation > request.expected_foreground_generation
    || (snapshot.readiness === 'ready' && snapshot.foreground.generation === request.expected_foreground_generation
      && snapshot.foreground.cycle_id !== request.cycle_id)) {
    await updateDeferredWatchEnd(binding, id, null, request.command_id);
    return;
  }
  if (snapshot.readiness !== 'ready' || snapshot.foreground.generation !== request.expected_foreground_generation) return;
  const origin = [...(snapshot.origins || []), snapshot.selected_origin].find(row =>
    row?.history_id === request.history_id && row.anime_id === request.anime_id
      && row.state?.current?.cycle_id === request.cycle_id && row.state.current.status === 'active');
  if (!origin || origin.state.version < request.expected_version) return;
  const current = origin.state.current;
  if (origin.state.version > request.expected_version && (
    origin.state.version !== request.expected_version + 1
    || entry.predecessorConfirmed !== true || !Number.isSafeInteger(entry.predecessorPosition) || current.position_sec !== entry.predecessorPosition
    || current.episode !== (entry.ordinaryProgress ? entry.predecessorEpisode : request.episode)
    || current.duration_sec !== (entry.ordinaryProgress ? entry.predecessorDuration : request.duration_sec)
    || current.voice !== (entry.ordinaryProgress ? entry.predecessorVoice : request.voice)
    || (!entry.ordinaryProgress && current.position_sec > request.position_sec))) {
    await updateDeferredWatchEnd(binding, id, null, request.command_id);
    return;
  }
  if (request.command === 'progress' && origin.state.current.episode === request.episode
    && origin.state.current.position_sec === request.position_sec
    && (origin.state.current.voice ?? null) === (request.voice ?? null)) {
    await updateDeferredWatchEnd(binding, id, null, request.command_id);
    return;
  }
  const intent = journal.capture('history-command', { ...request, expected_version: origin.state.version },
    { ...entry.document, revision: watchControllerGeneration });
  const complete = request.command === 'complete';
  if (complete && (!entry.lineage || !entry.topContext)) return;
  const admitted = await updateDeferredWatchEnd(binding, id, null, request.command_id, async () => {
    if (complete) {
      await rememberWatchTerminal(binding, request, null, entry.lineage, entry.topContext, undefined, true);
    }
    await journal.admit(intent, complete ? entry.lineage : undefined, complete ? entry.topContext : undefined);
  });
  if (!admitted) return;
  if ((await journal.deliver(account.userId)).acknowledged
    && (await journal.refresh(account.userId)).refreshed) invalidateWatchController();
}

async function recoverStoredWatchEnd(binding, journal) {
  const terminals = Object.entries(await readWatchTerminals(binding))
    .filter(([, terminal]) => terminal.ended && terminal.finalProgress?.originalDocument);
  const deferred = (await chrome.storage.local.get(WATCH_DEFERRED_END_KEY))[WATCH_DEFERRED_END_KEY] || {};
  const deferredEntries = Object.entries(deferred);
  if (!terminals.length && !deferredEntries.length) return;
  const stored = (await chrome.storage.local.get(WATCH_END_RECOVERY_KEY))[WATCH_END_RECOVERY_KEY];
  const now = Date.now();
  if (!localWriteCurrent(binding) || watchMutation
    || (Number.isFinite(stored?.nextAt) && now < stored.nextAt)) return;
  const account = await activeSyncAccount(binding);
  if (!account || watchMutation || !localWriteCurrent(binding)) return;
  const owned = [...terminals.filter(([scope]) => scope.startsWith(`${account.userId}:`)),
    ...deferredEntries.filter(([, entry]) => entry?.request?.expected_user_id === account.userId)];
  if (!owned.length) return;
  const reservation = reserveWatchMutation();
  try {
    const key = AniRekoWatchCommandJournal.key;
    const queue = await chrome.storage.local.get([key, WATCH_PARKED_KEY]);
    const active = queue[key];
    if (active && (active.action !== 'history-command' || (active.terminalOutcome && active.terminalOutcome.current_user_id !== active.request.expected_user_id)
      || active.request.expected_user_id !== account.userId)) return;
    const available = owned.filter(([scope, entry]) => {
      const lane = entry.request ? watchLane(entry.request) : scope;
      return lane && lane !== watchLane(active?.request) && !queue[WATCH_PARKED_KEY]?.[lane];
    });
    if (!available.length) return;
    const previousIndex = available.findIndex(([scope]) => scope === stored?.lastScope);
    const [scope, terminal] = available[(previousIndex + 1) % available.length];
    const effectiveId = Number(scope.split(':')[1]);
    const deferredEnd = terminal.request;
    const { originalDocument, ...request } = deferredEnd || terminal.finalProgress;
    await selectWatchLane(binding, deferredEnd || { expected_user_id: account.userId, expected_effective_anime_id: effectiveId });
    if (await journal.pending()) return;
    const pacing = { lastScope: scope, nextAt: Date.now() + 60_000 };
    await setLocal(binding, { [WATCH_END_RECOVERY_KEY]: pacing });
    const response = await requestAuthenticatedWatchHistory(binding, { anime_id: request.anime_id,
      expected_user_id: account.userId });
    const snapshot = response.payload;
    if (Number.isFinite(response.retryAfterMs)) {
      pacing.nextAt = Math.max(pacing.nextAt, Date.now() + response.retryAfterMs);
      await setLocal(binding, { [WATCH_END_RECOVERY_KEY]: pacing });
    }
    if (!response.ok || !validWatchHistorySnapshot(snapshot, account.userId, request.anime_id)) return;
    if (deferredEnd) {
      let target = snapshot;
      const cycleId = deferredEnd.cycle_id;
      const token = snapshot.reconciliation_token;
      if (snapshot.readiness === 'ready' && snapshot.foreground.cycle_id === cycleId
        && snapshot.foreground.generation === deferredEnd.expected_foreground_generation
        && ![...(snapshot.origins || []), snapshot.selected_origin].some(row =>
          row?.history_id === deferredEnd.history_id && row.state?.current?.cycle_id === cycleId)
        && /^[a-f0-9]{64}$/u.test(token || '')) {
        const selected = await requestAuthenticatedWatchHistory(binding, { anime_id: request.anime_id,
          expected_user_id: account.userId, page: { selected_cycle_id: cycleId, snapshot_token: token } });
        if (Number.isFinite(selected.retryAfterMs)) {
          pacing.nextAt = Math.max(pacing.nextAt, Date.now() + selected.retryAfterMs);
          await setLocal(binding, { [WATCH_END_RECOVERY_KEY]: pacing });
        }
        if (!selected.ok || !validWatchHistorySnapshot(selected.payload, account.userId, request.anime_id)
          || selected.payload.reconciliation_token !== token) return;
        target = selected.payload;
      }
      await recoverDeferredWatchEnd(binding, journal, account, scope, terminal, target);
      return;
    }
    const original = { ...request, command_id: terminal.commandId, expected_user_id: account.userId,
      expected_effective_anime_id: effectiveId, episode: terminal.episode, duration_sec: terminal.duration };
    if (snapshot.effective_anime_id !== effectiveId || snapshot.foreground.generation > request.expected_foreground_generation) {
      await rememberWatchTerminal(binding, original, null, terminal.lineage, undefined, null);
      return;
    }
    if (snapshot.readiness !== 'ready' || snapshot.foreground.cycle_id !== null
      || snapshot.foreground.generation !== request.expected_foreground_generation) return;
    const intent = journal.capture('history-command', { ...original, command: 'progress',
      command_id: request.command_id, position_sec: terminal.duration,
    }, { ...originalDocument, revision: watchControllerGeneration });
    await journal.admit(intent);
    if ((await journal.deliver(account.userId)).acknowledged) {
      await rememberWatchTerminal(binding, original, null, terminal.lineage, undefined, null);
      if ((await journal.refresh(account.userId)).refreshed) invalidateWatchController();
    }
  } finally {
    releaseWatchMutation(reservation);
  }
}

async function recordWatchRecoveryAttempt(binding, commandId, previous, now) {
  const attempt = previous?.commandId === commandId && Number.isSafeInteger(previous.attempt) && previous.attempt >= 0
    ? Math.min(previous.attempt + 1, 5) : 1;
  const delay = Math.min(WATCH_RECOVERY_MAX_INTERVAL_MS, WATCH_RECOVERY_INTERVAL_MS * (3 ** (attempt - 1)));
  const nextAt = now + delay;
  await setLocal(binding, { [WATCH_RECOVERY_KEY]: { commandId, nextAt, attempt } });
  return { nextAt, delay };
}

async function refreshAcknowledgedWatchProgress(binding, userId, animeId, commandId) {
  const inFlight = watchMutation;
  if (inFlight) await inFlight.done;
  if (watchMutation || !localWriteCurrent(binding)) return;
  const reservation = reserveWatchMutation();
  const journal = createWatchJournal(binding);
  // This account-scoped GET can settle after unrelated tab navigation.
  watchCycleJournals.delete(journal);
  try {
    const pending = await journal.pending();
    if (pending?.version !== 1 || !pending.acknowledged
      || pending.action !== 'history-command' || pending.request.command !== 'progress'
      || pending.request.expected_user_id !== userId || pending.request.anime_id !== animeId
      || pending.request.command_id !== commandId) return;
    const stored = await chrome.storage.local.get(WATCH_RECOVERY_KEY);
    const previous = stored[WATCH_RECOVERY_KEY];
    const now = Date.now();
    // A record without an attempt only schedules discovery by generic recovery.
    // Respect real backoff (including attempt 0 from an explicit Retry-After).
    if (previous?.commandId === commandId && Number.isSafeInteger(previous.attempt)
      && Number.isFinite(previous.nextAt) && previous.nextAt > now) {
      return { status: 429, retryAfterMs: previous.nextAt - now };
    }
    await recordWatchRecoveryAttempt(binding, commandId, previous, now);
    const refreshed = await journal.refresh(userId, async (record, snapshot) => {
      if (!validWatchHistorySnapshot(snapshot, userId, animeId)) throw new Error('history_snapshot_unavailable');
      await confirmDeferredEndPredecessor(binding, record.request);
    });
    if (refreshed.refreshed) {
      // The acknowledged POST advanced this history. Other titles can keep their
      // reads, but no tab may reuse a write capability for the prior version.
      const effectiveAnimeId = refreshed.snapshot.effective_anime_id;
      const revision = ++watchRefreshRevision;
      watchRefreshRevisions.set(`${userId}:${animeId}`, revision);
      watchRefreshRevisions.set(`${userId}:${effectiveAnimeId}`, revision);
      for (const [id, capability] of watchCycleCapabilities) {
        if (capability.userId === userId && (capability.event.match.animeId === animeId
          || capability.request.expected_effective_anime_id === effectiveAnimeId)) {
          watchCycleCapabilities.delete(id);
        }
      }
      if (watchSettlementCapability?.commandId === commandId) watchSettlementCapability = null;
      watchSnapshotRefreshRevisions.set(refreshed.snapshot, { generation: watchControllerGeneration, revision });
      return { snapshot: refreshed.snapshot, generation: watchControllerGeneration };
    }
    const denied = historyAuthDenials.get(binding);
    if (denied) return { [HISTORY_AUTH_DENIED]: denied };
    const retryAfterMs = refreshed.response?.retryAfterMs;
    await rememberWatchRetryAfter(binding, commandId, retryAfterMs);
    return { status: refreshed.response?.status === 429 ? 429 : 503, retryAfterMs };
  } catch {
    const denied = historyAuthDenials.get(binding);
    return denied ? { [HISTORY_AUTH_DENIED]: denied } : { status: 503 };
  } finally {
    watchCycleJournals.delete(journal);
    releaseWatchMutation(reservation);
  }
}

// Recover only the original same-account intent, using the existing idempotent
// journal. Persist admission before network so worker restarts cannot burst.
function recoverPendingWatch(binding, episodeChange = null) {
  if (watchRecoveryFlight || watchMutation || (!episodeChange && Date.now() < watchRecoveryCheckAt)) return;
  watchRecoveryCheckAt = Date.now() + 60_000;
  watchRecoveryFlight = (async () => {
    const key = AniRekoWatchCommandJournal.key;
    const queue = await chrome.storage.local.get([key, WATCH_RECOVERY_KEY, WATCH_PARKED_KEY, SYNC_ACCOUNT_KEY]);
    const now = Date.now();
    const boundUserId = queue[SYNC_ACCOUNT_KEY]?.id;
    const active = queue[key];
    const retry = queue[WATCH_RECOVERY_KEY];
    const due = (record, pacing) => {
      if (!record || record.request.expected_user_id !== boundUserId) return false;
      if (pacing?.rejected) {
        const episode = episodeChange?.player?.episode;
        return episodeChange?.match?.animeId === record.request.anime_id
          && Number.isSafeInteger(episode) && episode !== record.request.episode && episode !== pacing.attemptedEpisode;
      }
      return Number.isFinite(pacing?.nextAt) && pacing.nextAt <= now;
    };
    if (!due(active, retry)) {
      const next = Object.values(queue[WATCH_PARKED_KEY] || {}).find(lane => due(lane.record, lane.recovery));
      if (next && !watchMutation && localWriteCurrent(binding)
        && (await activeSyncAccount(binding))?.userId === boundUserId && !watchMutation) {
        const reservation = reserveWatchMutation();
        try { await selectWatchLane(binding, next.record.request); }
        finally { releaseWatchMutation(reservation); }
      }
    }
    const journal = createWatchJournal(binding);
    try {
      const pending = await journal.pending();
      if (!localWriteCurrent(binding)) return;
      if (!pending) {
        await recoverStoredWatchEnd(binding, journal);
        return;
      }
      const commandId = pending.request.command_id;
      const pace = async operation => {
        if (watchMutation || !localWriteCurrent(binding)) return null;
        const reservation = reserveWatchMutation();
        try {
          const saved = (await chrome.storage.local.get(key))[key];
          if (saved?.request.command_id !== commandId) return null;
          return await operation();
        } finally { releaseWatchMutation(reservation); }
      };
      const stored = await chrome.storage.local.get(WATCH_RECOVERY_KEY);
      if (watchMutation || !localWriteCurrent(binding)) return;
      const previous = stored[WATCH_RECOVERY_KEY];
      const now = Date.now();
      if (previous?.commandId === commandId && previous.rejected) {
        const episode = episodeChange?.player?.episode;
        if (episodeChange && watchDocumentCurrent(episodeChange, binding)
          && pending.request.anime_id === episodeChange.match.animeId
          && Number.isSafeInteger(episode) && episode !== pending.request.episode
          && episode !== previous.attemptedEpisode
          && (await activeSyncAccount(binding))?.userId === pending.request.expected_user_id
          && watchDocumentCurrent(episodeChange, binding)) {
          const admitted = await pace(async () => {
            await setLocal(binding, { [WATCH_RECOVERY_KEY]: { ...previous, attemptedEpisode: episode } });
            return true;
          });
          if (admitted) await retryWatchCommand(binding, commandId, false, true);
        } else {
          await recoverStoredWatchEnd(binding, journal);
        }
        return;
      }
      if (!previous || previous.commandId !== commandId || !Number.isFinite(previous.nextAt)) {
        await pace(() => setLocal(binding, { [WATCH_RECOVERY_KEY]: { commandId, nextAt: now + 60_000 } }));
        return;
      }
      if (now < previous.nextAt) {
        watchRecoveryCheckAt = Math.min(previous.nextAt, now + 60_000);
        await recoverStoredWatchEnd(binding, journal);
        return;
      }
      if ((await activeSyncAccount(binding))?.userId
        !== (pending.terminalOutcome?.current_user_id ?? pending.request.expected_user_id)) return;
      const attempt = await pace(() => recordWatchRecoveryAttempt(binding, commandId, previous, now));
      if (!attempt) return;
      const { nextAt, delay } = attempt;
      watchRecoveryCheckAt = Math.min(nextAt, now + 60_000);
      const outcome = await retryWatchCommand(binding, commandId, false, true);
      const retryAfter = outcome?.payload?.retryAfterMs;
      if (Number.isFinite(retryAfter) && retryAfter > delay && localWriteCurrent(binding)) {
        await pace(() => rememberWatchRetryAfter(binding, commandId, retryAfter));
        watchRecoveryCheckAt = Date.now() + 60_000;
      }
      if (outcome?.ok) {
        watchRecoveryCheckAt = 0;
        await recoverStoredWatchEnd(binding, journal);
      }
    } finally { watchCycleJournals.delete(journal); }
  })().catch(() => {}).finally(() => { watchRecoveryFlight = null; });
}
const lastRecoveryEpisodeByState = new WeakMap();

async function settleWatchCommand(binding, capabilityId) {
  const capability = watchSettlementCapability;
  if (watchMutation || !capability || capability.id !== capabilityId
    || capability.generation !== watchControllerGeneration || capability.revision !== binding.revision) {
    throw new Error('history_capability_changed');
  }
  const progress = {};
  const reservation = reserveWatchMutation(progress);
  invalidateWatchController();
  // The saved capability authorized this reservation before revocation. Track
  // the new generation so a subsequent account/controller change still fences it.
  const settlementGeneration = watchControllerGeneration;
  const journal = createWatchJournal(binding);
  try {
    const pending = await journal.pending();
    if (!pending || pending.request.command_id !== capability.commandId) throw new Error('journal_intent_changed');
    const account = await activeSyncAccount(binding);
    if (account?.userId !== capability.userId || settlementGeneration !== watchControllerGeneration) {
      throw new Error('journal_account_changed');
    }
    if (pending.request.expected_user_id === account.userId) {
      Object.assign(progress, await readReplayProgressWitness(binding, pending));
    }
    const settled = await journal.settle(account.userId);
    if (!settled.settled) return { ok: false, status: 409, payload: { pending: true } };
    if (settled.outcome === 'accepted') await confirmDeferredEndPredecessor(binding, pending.request, progress);
    const refreshed = await journal.refresh(account.userId);
    if (refreshed.refreshed) invalidateWatchController();
    // This proves only the saved original command. Never publish it as the
    // currently open document's state or disclose another login's old target.
    return { ok: refreshed.refreshed, status: refreshed.refreshed ? 200 : 409,
      payload: { settled: true, outcome: settled.outcome, pending: !refreshed.refreshed } };
  } finally {
    watchCycleJournals.delete(journal);
    releaseWatchMutation(reservation);
  }
}

function cycleProgressCapability(event, binding) {
  return [...watchCycleCapabilities.values()].find(item => item.command === 'pause'
    && item.generation === watchControllerGeneration && item.event.liveState === event.liveState
    && item.binding.revision === binding.revision && watchDocumentCurrent(item.event, binding));
}

function resumeSessionEligible(player) {
  const session = player.resumeSession;
  return !session || (session.eligible && session.episode === player.episode);
}

function captureCycleProgress(event, binding, previousTarget = null) {
  if (!event.playerIsLive || !event.player.playbackStarted || !Number.isFinite(event.player.currentTime)
    || !Number.isFinite(event.player.duration) || event.player.duration < 300) return null;
  const position = Math.round(event.player.currentTime);
  if (position <= 0 || position > Math.round(event.player.duration)
    || !resumeSessionEligible(event.player)) return null;
  const capability = cycleProgressCapability(event, binding);
  if (!capability || (previousTarget && ['expected_user_id', 'expected_effective_anime_id', 'anime_id',
    'history_id', 'cycle_id', 'expected_foreground_generation', 'expected_version'].some(key =>
    previousTarget[key] !== capability.request[key]))) return null;
  const journal = createWatchJournal(binding, event, true);
  try {
    // Only observations captured with this already-known cycle can complete it.
    // Previous local watched records are deliberately not consulted.
    const metadata = completionMetadataResults.get(event.liveState);
    const freshCompletion = !AniRekoAutoMark.needsMetadataRefresh(event.match, event.player.episode)
      || (metadata?.result === event.matchReference
        && metadata.match === event.matchReference
        && completionMetadataScopeCurrent(metadata.event, metadata.binding));
    const complete = freshCompletion && event.player.watched === true
      && (event.match.type === 'MOVIE' || event.match.completionMetadataReady === true)
      && AniRekoAutoMark.desiredStatus(event.match, event.player.episode) === 'completed';
    const intent = journal.capture('history-command', { ...capability.request,
      command: complete ? 'complete' : 'progress', command_id: crypto.randomUUID(),
      episode: event.player.episode ?? null, position_sec: position,
      duration_sec: Math.round(event.player.duration),
      voice: event.player.voice || event.topVoice || event.recognition.voice || null,
    }, { document_id: event.topDocumentId, navigation_token: event.navigationToken,
      revision: capability.generation });
    return Object.freeze({ journal, intent, generation: capability.generation,
      refreshRevision: watchRefreshRevision, userId: capability.userId });
  } catch {
    watchCycleJournals.delete(journal);
    return null;
  }
}

async function deliverCapturedCycle(captured, event, binding, userId, terminal = null) {
  if (watchMutation || captured.generation !== watchControllerGeneration || captured.userId !== userId
    || !watchRequestRefreshCurrent(captured.refreshRevision, captured.intent.request)
    || !progressEventCurrent(event, binding)) return false;
  const requestInFlight = captured.intent.request;
  const reservation = reserveWatchMutation(requestInFlight.command === 'progress'
    ? { identity: closeProgressIdentity(event), request: requestInFlight } : null);
  try {
    await selectWatchLane(binding, requestInFlight);
    if (await captured.journal.pending()) return false;
    if (!progressEventCurrent(event, binding)) return false;
    const request = captured.intent.request;
    const lineage = request.command === 'complete'
      ? await watchMediaLineage(event, binding, request.episode, request.duration_sec) : null;
    const topContext = request.command === 'complete' ? await watchTopContext(event, binding) : null;
    await captured.journal.admit(captured.intent, lineage || undefined, topContext || undefined);
    if (reservation.progress?.identity) {
      await setSession(binding, { [`watch-replay-progress-v1:${request.command_id}`]: { commandId: request.command_id,
        identity: reservation.progress.identity, documentId: event.topDocumentId,
        navigationToken: event.navigationToken } });
    }
    const delivered = await captured.journal.deliver(userId);
    if (!delivered.acknowledged) throw new Error('watch_progress_unconfirmed');
    await confirmDeferredEndPredecessor(binding, request, reservation.progress);
    if (terminal) {
      await rememberWatchTerminal(binding, { ...request, command_id: terminal.commandId },
        null, terminal.lineage, undefined, null);
    }
    const refreshed = await captured.journal.refresh(userId);
    if (Number.isFinite(refreshed.response?.retryAfterMs)) {
      await rememberWatchRetryAfter(binding, captured.intent.request.command_id, refreshed.response.retryAfterMs);
    }
    if (!refreshed.refreshed) return false;
    invalidateWatchController();
    const snapshot = refreshed.snapshot;
    const current = validWatchHistorySnapshot(snapshot, userId, event.match.animeId) ? snapshot : null;
    await loadWatchController(event, binding, userId, current);
    return true;
  } finally {
    releaseWatchMutation(reservation);
  }
}

async function syncCompletedMediaEnd(event, binding, userId, snapshot) {
  if (!snapshot || snapshot.foreground?.cycle_id !== null || !resumeSessionEligible(event.player)
    || event.player.ended !== true || event.player.reason !== 'ended') return false;
  if (!watchSnapshotRefreshCurrent(snapshot, userId, event.match.animeId)) return false;
  const effectiveId = snapshot.effective_anime_id;
  const completion = (await readWatchTerminals(binding))[`${userId}:${effectiveId}`];
  const target = completion?.finalProgress;
  if (!target || snapshot.foreground.generation !== target.expected_foreground_generation) return false;
  const duration = Math.round(event.player.duration);
  if (Math.round(event.player.currentTime) !== duration
    || !completion.lineage
    || await watchMediaLineage(event, binding, completion.episode, completion.duration) !== completion.lineage) return false;
  if (!watchSnapshotRefreshCurrent(snapshot, userId, event.match.animeId)) return false;
  const journal = createWatchJournal(binding, event, true);
  try {
    const { originalDocument: _document, ...request } = target;
    const intent = journal.capture('history-command', { ...request, command: 'progress',
      expected_user_id: userId, expected_effective_anime_id: effectiveId,
      episode: completion.episode, position_sec: duration, duration_sec: duration,
    }, { document_id: event.topDocumentId, navigation_token: event.navigationToken,
      revision: watchControllerGeneration });
    await deliverCapturedCycle({ journal, intent, userId, generation: watchControllerGeneration, refreshRevision: watchRefreshRevision },
      event, binding, userId, completion);
    return true;
  } finally {
    watchCycleJournals.delete(journal);
  }
}

async function refreshCompletionMetadataForPlayback(state, writeBinding = captureLocalWrite(), liveState = state) {
  const event = captureProgressEvent(state, liveState);
  let match = event.match;
  const player = event.player;
  if (!progressEventCurrent(event, writeBinding)) return;
  if (!player?.watched || !confirmedAnimeMatch(match)) return;
  const history = await loadHistory(writeBinding);
  requireLocalWrite(writeBinding);
  if (!progressEventCurrent(event, writeBinding)) return;
  const { episodes, fullWatch } = countWatchedForTitle(
    history, historyTitleKey(event.recognition?.title), match.animeId
  );
  const currentEpisode = Number(player.episode);
  const reachedLaterEpisode = Number.isInteger(currentEpisode) && currentEpisode >= 2;
  if (!fullWatch && episodes < AUTO_MARK_MIN_EPISODES && !reachedLaterEpisode) return;
  if (AniRekoAutoMark.needsMetadataRefresh(match, player.episode)) {
    const refreshKey = `${match.animeId}:${player.episode ?? 'unknown'}`;
    const now = Date.now();
    if (writeOperationInFlight(completionMetadataRefreshInFlight, refreshKey)
      || (completionMetadataRefreshRetryAt[refreshKey] || 0) > now) return;
    let metadata = completionMetadataResults.get(liveState);
    if (!metadata || !completionMetadataScopeCurrent(metadata.event, metadata.binding)
      || liveState.match !== metadata.match) metadata = null;
    if (!metadata) {
      const reservation = reserveWriteOperation(completionMetadataRefreshInFlight, refreshKey, writeBinding);
      if (!reservation) return;
      try {
        const refreshed = await resolveAnimeMatch(event.recognition?.title, {
          forceRefresh: true, alternativeTitles: event.recognition?.alternativeTitles, writeBinding,
        });
        requireLocalWrite(writeBinding);
        if (!completionMetadataScopeCurrent(event, writeBinding)
          || liveState.match !== event.matchReference) return;
        if (!confirmedAnimeMatch(refreshed)
          || Number(refreshed.animeId) !== Number(match.animeId)) {
          completionMetadataRefreshRetryAt[refreshKey] = now + 120_000;
          return;
        }
        metadata = { event, binding: writeBinding, match: event.matchReference, result: refreshed };
        completionMetadataResults.set(liveState, metadata);
        delete completionMetadataRefreshRetryAt[refreshKey];
        // Retain only catalog data. A newer tick must capture its own media intent.
        if (!progressEventCurrent(event, writeBinding)) return;
      } catch {
        if (progressEventCurrent(event, writeBinding)) completionMetadataRefreshRetryAt[refreshKey] = now + 120_000;
        return;
      } finally {
        releaseWriteOperation(completionMetadataRefreshInFlight, refreshKey, reservation);
      }
    }
    match = metadata.result;
    state.match = match;
    liveState.match = match;
    metadata.match = match;
    // The set is diagnostic only; admission uses the state-bound result above.
    completionMetadataRefreshedInSession.add(refreshKey);
  }
}

// Resume-прогресс на сайт (KAN-2725): серия/позиция/озвучка → «Мой список».
// То же согласие, что и auto-mark (один sync-тогл). Наружу уходит только
// anime_id + episode + position + voice — без URL/домена источника.
// Кэш «где остановился» для попапа: карта anime_id → progress, заполняется
// bulk-GET `?all=1` из попапа (1 запрос / 30 мин на юзера, все аниме сразу).
// Собственные watch-команды этот кэш больше не обновляют.
const RESUME_BULK_KEY = 'resume-bulk';
const BULK_FLOOR_MS = 60_000;
const BULK_FAILURE_BACKOFF_MS = 15 * 60_000;
const BULK_MAX_RETRY_MS = 7 * 24 * 3600_000;
let bulkFlight = null;
let bulkCacheQueue = Promise.resolve();

function withBulkCache(operation) {
  const pending = bulkCacheQueue.catch(() => {}).then(operation);
  bulkCacheQueue = pending.catch(() => {});
  return pending;
}

async function bulkAccountCurrent(userId, binding, validateSession = false) {
  requireLocalWrite(binding);
  const stored = await chrome.storage.local.get([PRIVACY_CONSENT_KEY, 'auto-mark', SYNC_ACCOUNT_KEY]);
  requireLocalWrite(binding);
  const consent = stored[PRIVACY_CONSENT_KEY];
  if (consent?.version !== PRIVACY_CONSENT_VERSION || !Number.isFinite(consent.acceptedAt)
    || stored['auto-mark'] !== true || Number(stored[SYNC_ACCOUNT_KEY]?.id) !== userId) return false;
  if (validateSession) await currentSessionInfo(false, binding, POPUP_SESSION_TTL_MS);
  requireLocalWrite(binding);
  return sessionIdentityKey(sessionInfoCache) === `user:${userId}`;
}

function bulkReply(map, fetchedAt, cached) {
  return { ok: true, status: 200, payload: { progress_all: map, fetchedAt, cached } };
}

function requestBulkProgress(message, binding) {
  const userId = Number(message.expectedUserId);
  if (!Number.isSafeInteger(userId) || userId < 1) {
    return Promise.resolve({ ok: false, status: 409, payload: { error: 'sync_account_mismatch' } });
  }
  if (bulkFlight && bulkFlight.userId === userId && bulkFlight.binding.revision === binding.revision) {
    if (message.purpose !== 'activity') bulkFlight.forceResume = true;
    if (message.force === true) bulkFlight.force = true;
    return bulkFlight.promise;
  }
  // Reserve synchronously, before the first storage or network await.
  const flight = { userId, binding, forceResume: message.purpose !== 'activity', force: message.force === true };
  bulkFlight = flight;
  const pending = Promise.resolve().then(() => runBulkProgress(flight)).finally(() => {
    if (bulkFlight === flight) bulkFlight = null;
  });
  flight.promise = pending;
  return pending;
}

async function runBulkProgress(flight) {
  const { userId, binding } = flight;
  const mismatch = { ok: false, status: 409, payload: { error: 'sync_account_mismatch' } };
  if (!await bulkAccountCurrent(userId, binding, true)) return mismatch;
  const admission = await withBulkCache(async () => {
    requireLocalWrite(binding);
    const stored = await chrome.storage.local.get(RESUME_BULK_KEY);
    requireLocalWrite(binding);
    const old = stored[RESUME_BULK_KEY];
    const now = Date.now();
    const authRejected = old?.authRejectedUserId === userId
      && (old?.authRejectedStatus === 401 || old?.authRejectedStatus === 409);
    const map = !authRejected && old?.userId === userId ? AniRekoActivity.normalizeProgressMap(old.byAnime, now) : null;
    const fetchedAt = Number.isFinite(old?.fetchedAt) ? old.fetchedAt : 0;
    const age = now - fetchedAt;
    const ttl = flight.forceResume ? 30 * 60_000 : 24 * 3600_000;
    if (!flight.force && map && fetchedAt > 0 && age >= 0 && age < ttl) return { map, fetchedAt };
    const attemptedAt = Number.isFinite(old?.attemptedAt) ? old.attemptedAt : 0;
    const retryAt = Number.isFinite(old?.retryAt) ? old.retryAt : 0;
    // A clock rollback never makes a past attempt look eligible.
    if ((attemptedAt > 0 && (now < attemptedAt || now - attemptedAt < BULK_FLOOR_MS)) || now < retryAt) {
      return { map, fetchedAt, cooldown: true, authStatus: authRejected ? old.authRejectedStatus : null };
    }
    if (!await bulkAccountCurrent(userId, binding)) return { mismatch: true };
    const next = old && typeof old === 'object' ? { ...old } : {};
    next.attemptedAt = now;
    next.retryAt = now + BULK_FLOOR_MS;
    await setLocal(binding, { [RESUME_BULK_KEY]: next });
    requireLocalWrite(binding);
    return { dispatch: true };
  });
  if (admission.mismatch || !await bulkAccountCurrent(userId, binding)) return mismatch;
  if (!admission.dispatch) {
    if (admission.map) return bulkReply(admission.map, admission.fetchedAt, true);
    if (admission.authStatus) return { ok: false, status: admission.authStatus, payload: { error: 'sync_account_mismatch' } };
    return { ok: false, status: 429, payload: { error: 'bulk_cooldown' } };
  }
  let response;
  try { response = await apiClient.request('progress-all', { expectedUserId: userId }); }
  catch { response = { ok: false, status: 503, payload: null }; }
  if (!await bulkAccountCurrent(userId, binding)) return mismatch;
  const result = await withBulkCache(async () => {
    requireLocalWrite(binding);
    const stored = await chrome.storage.local.get(RESUME_BULK_KEY);
    requireLocalWrite(binding);
    const old = stored[RESUME_BULK_KEY] || {};
    const now = Date.now();
    const previous = old.userId === userId ? AniRekoActivity.normalizeProgressMap(old.byAnime, now) : null;
    const authorizationFailure = response.status === 401 || response.status === 409;
    const incoming = response.ok && !authorizationFailure
      ? AniRekoActivity.normalizeProgressMap(response.payload?.progress_all, now) : null;
    const next = { ...old };
    if (incoming && flight.binding.revision === binding.revision) {
      next.userId = userId;
      next.byAnime = incoming;
      next.fetchedAt = now;
    } else if (!incoming) {
      const retry = Number.isFinite(response.retryAfterMs)
        ? Math.max(BULK_FAILURE_BACKOFF_MS, Math.min(BULK_MAX_RETRY_MS, response.retryAfterMs))
        : BULK_FAILURE_BACKOFF_MS;
      next.retryAt = Math.max(Number(next.retryAt) || 0, now + retry);
    }
    if (authorizationFailure) {
      next.authRejectedUserId = userId;
      next.authRejectedStatus = response.status;
    } else if (incoming) {
      delete next.authRejectedUserId;
      delete next.authRejectedStatus;
    }
    if (!await bulkAccountCurrent(userId, binding)) return { mismatch: true };
    await setLocal(binding, { [RESUME_BULK_KEY]: next });
    requireLocalWrite(binding);
    if (authorizationFailure) return { authorizationFailure: true };
    if (incoming) return { map: incoming, fetchedAt: now, cached: false };
    if (previous && old.authRejectedUserId !== userId) return { map: previous, fetchedAt: old.fetchedAt || 0, cached: true };
    return { failure: true };
  });
  if (result.mismatch || !await bulkAccountCurrent(userId, binding)) return mismatch;
  if (result.authorizationFailure) return { ok: false, status: response.status, payload: { error: 'sync_account_mismatch' } };
  if (result.map) return bulkReply(result.map, result.fetchedAt, result.cached);
  return { ok: false, status: response.status === 429 ? 429 : 503, payload: { error: 'bulk_unavailable' } };
}

const LIST_MARKS_CACHE_KEY = 'list-marks-cache-v1';
const LIST_MARKS_MISSING_KEY = 'list-marks-missing-v1';
const LIST_MARKS_TTL_MS = 30 * 60_000;
let listMarksGeneration = 0;
let listMarksSnapshot;
let listMarksFlight;
let listMarksMissingUntil;

function clearListMarks(refresh = true, retryAt) {
  const generation = ++listMarksGeneration;
  listMarksSnapshot = null;
  chrome.storage.session.remove(LIST_MARKS_CACHE_KEY).catch(() => {});
  chrome.tabs.query({}).then(tabs => {
    if (generation !== listMarksGeneration) return;
    for (const tab of tabs) chrome.tabs.sendMessage(tab.id, { type: 'anireko-list-marks-reset', refresh, retryAt },
      { frameId: 0 }).catch(() => {});
  }).catch(() => {});
}

chrome.storage.onChanged?.addListener((changes, area) => {
  if (area !== 'local') return;
  const preference = changes[AniRekoListMarks.PREF_KEY];
  const account = changes[SYNC_ACCOUNT_KEY];
  const sync = changes['auto-mark'];
  const consent = changes[PRIVACY_CONSENT_KEY];
  const accepted = value => value?.version === PRIVACY_CONSENT_VERSION && Number.isFinite(value.acceptedAt)
    && !Object.hasOwn(value, 'declinedAt');
  if (preference || sync || account?.oldValue?.id !== account?.newValue?.id
    || (consent && accepted(consent.oldValue) !== accepted(consent.newValue))) {
    const enabled = (!preference || (preference.newValue ?? AniRekoListMarks.DEFAULT_ENABLED))
      && (!sync || sync.newValue === true) && (!consent || accepted(consent.newValue));
    clearListMarks(Boolean(enabled));
  }
});

async function listMarksEnabled(binding) {
  const { PREF_KEY, DEFAULT_ENABLED } = AniRekoListMarks;
  const stored = await chrome.storage.local.get([PREF_KEY, PRIVACY_CONSENT_KEY, 'auto-mark', SYNC_ACCOUNT_KEY]);
  requireLocalWrite(binding);
  const consent = stored[PRIVACY_CONSENT_KEY];
  return (stored[PREF_KEY] ?? DEFAULT_ENABLED) === true && stored['auto-mark'] === true
    && consent?.version === PRIVACY_CONSENT_VERSION && Number.isFinite(consent.acceptedAt)
    && !Object.hasOwn(consent, 'declinedAt') && Number.isSafeInteger(stored[SYNC_ACCOUNT_KEY]?.id)
    && stored[SYNC_ACCOUNT_KEY].id > 0;
}

async function loadListMarks(binding, generation) {
  const current = () => localWriteCurrent(binding) && generation === listMarksGeneration;
  if (!await listMarksEnabled(binding) || !current()) return null;
  if (listMarksMissingUntil === undefined) {
    const stored = await chrome.storage.session.get(LIST_MARKS_MISSING_KEY);
    if (!current()) return null;
    listMarksMissingUntil = stored[LIST_MARKS_MISSING_KEY] || 0;
  }
  if (Date.now() < listMarksMissingUntil) return { retryAt: listMarksMissingUntil };
  const account = await activeSyncAccount(binding);
  if (!account || !current()) return null;
  const userId = account.userId;
  const now = Date.now();
  if (listMarksSnapshot === undefined) {
    const stored = await chrome.storage.session.get(LIST_MARKS_CACHE_KEY);
    if (!current()) return null;
    const saved = stored[LIST_MARKS_CACHE_KEY];
    listMarksSnapshot = saved?.userId === userId ? {
      ...saved, index: listMarksWindowCurrent(saved) ? AniRekoListMarks.buildIndex(saved.payload, userId) : null,
    } : null;
  }
  const old = listMarksSnapshot?.userId === userId ? listMarksSnapshot : null;
  if (old?.index && listMarksWindowCurrent(old)) return old;
  if (now < (old?.retryAt || 0)) return old;

  const startedAt = Date.now();
  const response = await apiClient.request('list-marks', { expectedUserId: userId })
    .catch(() => ({ ok: false, status: 503 }));
  if (!current() || !await listMarksEnabled(binding) || !await bulkAccountCurrent(userId, binding)
    || !current()) return null;
  if ([401, 409].includes(response.status)) {
    // A marks denial invalidates only this projection. The shared account
    // check and the history endpoint own the popup session's lifecycle.
    clearListMarks(false, Date.now() + SESSION_INFO_TTL_MS);
    return null;
  }
  if (response.status === 404) {
    listMarksMissingUntil = Date.now() + 24 * 3600_000;
    await setSession(binding, { [LIST_MARKS_MISSING_KEY]: listMarksMissingUntil }).catch(() => {});
    return { retryAt: listMarksMissingUntil };
  }
  const finishedAt = Date.now();
  const expiresAt = startedAt + LIST_MARKS_TTL_MS;
  const index = response.ok && finishedAt >= startedAt && finishedAt < expiresAt
    ? AniRekoListMarks.buildIndex(response.payload, userId) : null;
  const saved = index ? { userId, payload: response.payload, startedAt, expiresAt } : {
    userId, retryAt: finishedAt + Math.max(BULK_FAILURE_BACKOFF_MS,
      Math.min(BULK_MAX_RETRY_MS, response.retryAfterMs || 0)),
  };
  listMarksSnapshot = { ...saved, index };
  await setSession(binding, { [LIST_MARKS_CACHE_KEY]: saved }).catch(() => {});
  return current() ? listMarksSnapshot : null;
}

function listMarksWindowCurrent(result) {
  const now = Date.now();
  return Number.isSafeInteger(result.startedAt)
    && result.expiresAt === result.startedAt + LIST_MARKS_TTL_MS
    && now >= result.startedAt && now < result.expiresAt;
}

async function listMarksReply(groups) {
  const binding = captureLocalWrite();
  const generation = listMarksGeneration;
  // A document can check the local switch before scanning. Only candidate
  // groups can start a session check or request marks.
  if (!groups.length) return { enabled: await listMarksEnabled(binding) && generation === listMarksGeneration };
  if (listMarksFlight && listMarksFlight.generation !== generation) await listMarksFlight.promise.catch(() => {});
  if (!localWriteCurrent(binding) || generation !== listMarksGeneration) return { available: false };
  if (!listMarksFlight) {
    const reservation = { generation };
    listMarksFlight = reservation;
    reservation.promise = loadListMarks(binding, generation).finally(() => { listMarksFlight = null; });
  }
  const result = await listMarksFlight.promise;
  if (!result || !localWriteCurrent(binding) || generation !== listMarksGeneration) return { available: false };
  if (!result.index || !listMarksWindowCurrent(result)) return { available: false, retryAt: result.retryAt };
  const matches = groups.map(keys => AniRekoListMarks.resolveMark(keys, result.index));
  return { available: true, snapshot: result.startedAt, expiresAt: result.expiresAt, matches };
}

function captureProgressEvent(state, liveState = state) {
  return Object.freeze({
    match: Object.freeze({ ...(state.match || {}) }),
    player: Object.freeze({ ...(state.player || {}) }),
    recognition: Object.freeze({ ...(state.recognition || {}) }),
    sourceOrigin: state.sourceOrigin, topVoice: state.topVoice,
    pageUrl: liveState.pageUrl, navigationToken: liveState.navigationToken,
    topDocumentId: liveState.topDocumentId, tabId: liveState.tabId, liveState,
    playerReference: liveState.player,
    playerIsLive: state.player === liveState.player,
    // Manual legacy sync may carry a saved payload; fence the live media identity
    // captured at that same instant, not the saved record's synthetic episode.
    playerIdentity: Object.freeze({ episode: liveState.player?.episode,
      documentId: liveState.player?.documentId, frameUrl: liveState.player?.frameUrl }),
    matchReference: liveState.match,
  });
}

function completionMetadataScopeCurrent(event, writeBinding) {
  const live = event.liveState;
  return localWriteCurrent(writeBinding)
    && (!Number.isInteger(event.tabId) || stateByTab[String(event.tabId)] === live)
    && live.pageUrl === event.pageUrl && live.navigationToken === event.navigationToken
    && live.topDocumentId === event.topDocumentId && live.sourceOrigin === event.sourceOrigin
    && live.recognition?.title === event.recognition.title
    && Object.is(Number(live.match?.animeId), Number(event.match.animeId))
    && Object.is(Number(live.player?.episode), Number(event.player.episode));
}

function progressEventCurrent(event, writeBinding, allowUnpublished = false) {
  const live = event.liveState;
  return localWriteCurrent(writeBinding)
    && (!Number.isInteger(event.tabId) || stateByTab[String(event.tabId)] === live
      || (allowUnpublished && stateByTab[String(event.tabId)] === undefined))
    && live.pageUrl === event.pageUrl && live.navigationToken === event.navigationToken
    && live.topDocumentId === event.topDocumentId && live.sourceOrigin === event.sourceOrigin
    && live.player === event.playerReference
    && Object.is(live.player?.episode, event.playerIdentity.episode)
    && Object.is(live.player?.documentId, event.playerIdentity.documentId)
    && Object.is(live.player?.frameUrl, event.playerIdentity.frameUrl)
    && Object.is(Number(live.match?.animeId), Number(event.match.animeId))
    && dreamCastProgressReceiptCurrent(event);
}

function isDreamCastReleaseUrl(value) {
  try { const url = new URL(value); return url.hostname === 'dreamerscast.com'
    && /^\/home\/release\/\d+-[^/]+\/?$/u.test(url.pathname); } catch { return false; }
}

function dreamCastProgressReceiptCurrent(event) {
  let origin;
  try { origin = new URL(event.sourceOrigin); } catch { return true; }
  if (origin.hostname !== 'dreamerscast.com') return true;
  if (typeof event.pageUrl !== 'string') return false;
  if (!isDreamCastReleaseUrl(event.pageUrl)) return true;
  if (!event.playerIsLive && event.player?.reason === 'manual-history-sync') return true;
  if (Number.isInteger(event.player?.frameId) && event.player.frameId > 0) return false;
  const receipt = latestDreamCastReceiptByTab.get(String(event.tabId));
  return Boolean(receipt && receipt.documentId === event.topDocumentId
    && receipt.token === event.navigationToken && receipt.url === event.pageUrl
    && receipt.sequence === event.player?.playerSequence
    && receipt.playerId === event.player?.playerInstanceId
    && receipt.mediaGeneration === event.player?.mediaGeneration
    && event.player?.documentId === event.topDocumentId && event.player?.frameId === 0
    && stateMatchesLatestReceipt(event.tabId, event.liveState));
}

function closeProgressIdentity(event) {
  const { player } = event;
  if (!event.topDocumentId || !event.navigationToken || !player.documentId
    || !player.playerInstanceId || !player.frameUrl) return null;
  return JSON.stringify([event.tabId, event.topDocumentId, event.navigationToken, event.pageUrl,
    event.sourceOrigin, event.match.animeId, player.documentId, player.frameUrl,
    player.playerInstanceId, player.mediaGeneration, player.episode, Math.round(player.duration)]);
}

const pendingWatchedProgress = new WeakMap();

async function syncProgressOnce(state, urgent, writeBinding = captureLocalWrite(), event = captureProgressEvent(state), cycleCapture = null, natural = null) {
  if (!progressEventCurrent(event, writeBinding)) return;
  const match = event.match;
  const player = event.player;
  if (!confirmedAnimeMatch(match)) return;
  if (!player?.playbackStarted || !Number.isFinite(player.currentTime)
    || !Number.isFinite(player.duration) || player.duration < 300) return;
  const recovery = await chrome.storage.local.get([WATCH_RECOVERY_KEY, AniRekoWatchCommandJournal.key, SYNC_ACCOUNT_KEY]);
  const rejected = recovery[WATCH_RECOVERY_KEY];
  const pendingRequest = recovery[AniRekoWatchCommandJournal.key]?.request;
  if (rejected?.rejected
    && rejected.commandId === pendingRequest?.command_id
    && pendingRequest.expected_user_id === Number(recovery[SYNC_ACCOUNT_KEY]?.id)
    && pendingRequest.anime_id === match.animeId) return;
  const initKey = `watch-init-rejected:${event.tabId}`;
  const initRejection = (await chrome.storage.session.get(initKey))[initKey];
  if (currentInitializeRejection(initRejection, event, writeBinding, Number(recovery[SYNC_ACCOUNT_KEY]?.id))) return;
  if (!progressEventCurrent(event, writeBinding)) return;
  const now = Date.now();
  const sync = state.progressSync || {};
  const key = `${match.animeId}:${player.episode ?? 'full'}`;
  const voice = player.voice || event.topVoice || event.recognition?.voice || null;
  const pendingWatched = pendingWatchedProgress.get(state);
  const retryWatched = player.watched && pendingWatched?.revision === writeBinding.revision
    && pendingWatched.identity === closeProgressIdentity(event);
  urgent ||= retryWatched;
  const skipProgressUpload = !urgent || (sync.key === key && sync.position === Math.round(player.currentTime)
    && (sync.voice ?? null) === voice);
  const position = Math.round(player.currentTime);
  if (cycleCapture?.intent.request.command === 'progress' && position > 0
    && position <= Math.round(player.duration) && progressEventCurrent(event, writeBinding)
    && (await trustedWriteContext(event)).ok && await verifyWatchDocument(event, writeBinding)
    && progressEventCurrent(event, writeBinding) && cycleCapture.generation === watchControllerGeneration
    && watchRequestRefreshCurrent(cycleCapture.refreshRevision, cycleCapture.intent.request)) {
    const request = cycleCapture.intent.request;
    lastLiveCyclePositions.set(state, { event, binding: writeBinding, request,
      generation: cycleCapture.generation, refreshRevision: cycleCapture.refreshRevision });
    const identity = closeProgressIdentity(event);
    if (identity) {
      await setSession(writeBinding, { [`tab-close-progress:${event.tabId}`]: { identity, request,
        documentId: event.topDocumentId, navigationToken: event.navigationToken } }).catch(() => {});
      if (!progressEventCurrent(event, writeBinding)) return;
    }
    if (urgent && await deferProgressBehindPending(writeBinding, cycleCapture.journal, request, {
      document_id: event.topDocumentId, navigation_token: event.navigationToken,
    }, player.observedAt, () => progressEventCurrent(event, writeBinding)
      && watchRequestRefreshCurrent(cycleCapture.refreshRevision, request))) return;
    if (!progressEventCurrent(event, writeBinding)) return;
  }
  // Дребезг pause/seeked с той же позицией — не дублировать.
  if (skipProgressUpload && cycleCapture?.intent.request.command === 'progress'
    && !(player.ended && player.reason === 'ended')) return;
  const trust = await trustedWriteContext(event);
  if (!progressEventCurrent(event, writeBinding)) return;
  if (!trust.ok) {
    state.syncDeniedReason = trust.reason;
    return;
  }
  state.syncDeniedReason = null;
  // Reading history to find a cycle can reuse the session cache. The command
  // journal still verifies the current session before sending any mutation.
  const syncAccount = await activeSyncAccount(writeBinding, false);
  requireLocalWrite(writeBinding);
  if (!progressEventCurrent(event, writeBinding)) return;
  if (!syncAccount) return;
  const historySnapshot = await readWatchHistory(event, writeBinding, syncAccount.userId);
  if (!progressEventCurrent(event, writeBinding)) return;
  // An episode threshold is not anime completion. Only current terminal-eligible
  // catalog/media observations can suppress a later false repeat of this title.
  if (historySnapshot?.history_adopted && player.watched === true
    && (match.type === 'MOVIE' || match.completionMetadataReady === true)
    && AniRekoAutoMark.desiredStatus(match, player.episode) === 'completed') {
    await rememberWatchTerminal(writeBinding, { expected_user_id: syncAccount.userId,
      expected_effective_anime_id: historySnapshot.effective_anime_id,
      episode: player.episode ?? null, duration_sec: Math.round(player.duration) }, event);
    if (!progressEventCurrent(event, writeBinding)) return;
  }
  try {
    if (await syncCompletedMediaEnd(event, writeBinding, syncAccount.userId, historySnapshot)) return;
  } catch {
    if (progressEventCurrent(event, writeBinding)) state.syncWriteFailed = true;
    return;
  }
  if (cycleCapture) {
    if (skipProgressUpload && cycleCapture.intent.request.command === 'progress') return;
    try {
      if (await deliverCapturedCycle(cycleCapture, event, writeBinding, syncAccount.userId)) {
        if (retryWatched && pendingWatchedProgress.get(state) === pendingWatched) pendingWatchedProgress.delete(state);
        if (progressEventCurrent(event, writeBinding)) state.progressSync = { key, at: now, position, voice };
      }
    } catch {
      if (progressEventCurrent(event, writeBinding)) state.syncWriteFailed = true;
    }
    return;
  }
  if (natural && historySnapshot && completeOriginPage(historySnapshot)) {
    try {
      if (await automaticWatchLifecycle(event, writeBinding, syncAccount.userId, natural, historySnapshot)) return;
    } catch {
      if (progressEventCurrent(event, writeBinding)) state.syncWriteFailed = true;
      return;
    }
  }
  if (historySnapshot?.history_adopted === true && watchDocumentCurrent(event, writeBinding)) {
    // Populate bindings for future observations only.
    try { await loadWatchController(event, writeBinding, syncAccount.userId, historySnapshot); } catch { /* closed */ }
  }
}
function currentInitializeRejection(rejection, event, binding, userId) {
  return rejection?.userId === userId && rejection.animeId === event.match.animeId
    && rejection.revision === binding.revision && rejection.documentId === event.topDocumentId
    && rejection.navigationToken === event.navigationToken && rejection.episode === (event.player?.episode ?? null);
}
function maybeSyncProgress(state, urgent, writeBinding = captureLocalWrite(), liveState = state, previousPlayer = null) {
  if (!confirmedAnimeMatch(state.match)) return Promise.resolve();
  let event = captureProgressEvent(state, liveState);
  if (urgent && event.player?.watched && !previousPlayer?.watched) {
    const identity = closeProgressIdentity(event);
    if (identity) pendingWatchedProgress.set(state, { identity, revision: writeBinding.revision });
  }
  const natural = naturalWatchInterval(event, previousPlayer, writeBinding);
  const refreshOnEnd = event.player?.ended === true && event.player.reason === 'ended'
    && event.player.watched && AniRekoAutoMark.needsMetadataRefresh(event.match, event.player.episode);
  let cycleCapture = refreshOnEnd ? null : captureCycleProgress(event, writeBinding);
  const previous = progressSyncQueues.get(state);
  const queuedCapture = cycleCapture;
  const preserveWhileSending = urgent && watchMutation
    && queuedCapture?.intent.request.command === 'progress' && (async () => {
      const request = queuedCapture.intent.request;
      const current = () => progressEventCurrent(event, writeBinding)
        && queuedCapture.generation === watchControllerGeneration
        && watchRequestRefreshCurrent(queuedCapture.refreshRevision, request);
      if (request.position_sec <= 0 || !current() || !(await trustedWriteContext(event)).ok
        || !await verifyWatchDocument(event, writeBinding)) return false;
      return deferProgressBehindPending(writeBinding, queuedCapture.journal, request, {
        document_id: event.topDocumentId, navigation_token: event.navigationToken,
      }, event.player.observedAt, current);
    })().catch(() => false);
  let endedTarget = null;
  if (event.player?.ended === true && event.player.reason === 'ended') {
    const known = cycleProgressCapability(event, writeBinding)
      || watchPreparedSnapshots.get(event.liveState)?.progressCapability;
    if (known?.binding.revision === writeBinding.revision && watchDocumentCurrent(known.event, writeBinding)) {
      endedTarget = known.request;
    }
  }
  const inFlight = watchMutation;
  const preserved = endedTarget && (async () => {
    const saved = await preserveEndBehindPendingCommand(event, writeBinding, endedTarget, inFlight?.progress);
    return saved || ((previous || inFlight?.done)
      && preserveDeferredWatchEnd(event, writeBinding, endedTarget, inFlight?.progress));
  })().catch(() => {});
  let queued;
  queued = (previous || Promise.resolve())
    .catch(() => {})
    .then(async () => {
      if (preserveWhileSending) await preserveWhileSending;
      requireLocalWrite(writeBinding);
      if (endedTarget) {
        const savedEnd = await preserved;
        while (watchMutation?.done && progressEventCurrent(event, writeBinding)) {
          await watchMutation.done;
        }
        if (savedEnd) {
          await watchRecoveryFlight;
          const journal = createWatchJournal(writeBinding);
          try {
            await recoverStoredWatchEnd(writeBinding, journal);
          } finally {
            watchCycleJournals.delete(journal);
          }
          return;
        }
        if (!progressEventCurrent(event, writeBinding)) return;
        if (!watchMutation && !cycleProgressCapability(event, writeBinding)) {
          try {
            await loadWatchController(event, writeBinding, endedTarget.expected_user_id);
          } catch { /* Unknown history cannot authorize a replacement write. */ }
        }
      }
      if (refreshOnEnd) {
        await playbackMetadataRefreshes.get(liveState);
        if (!progressEventCurrent(event, writeBinding)) return;
        await refreshCompletionMetadataForPlayback(state, writeBinding, liveState);
        if (!progressEventCurrent(event, writeBinding)) return;
        event = captureProgressEvent(state, liveState);
        cycleCapture = captureCycleProgress(event, writeBinding, endedTarget);
      } else if (endedTarget && progressEventCurrent(event, writeBinding)) {
        if (cycleCapture) watchCycleJournals.delete(cycleCapture.journal);
        cycleCapture = captureCycleProgress(event, writeBinding, endedTarget);
      }
      return syncProgressOnce(state, urgent, writeBinding, event, cycleCapture, natural);
    })
    .finally(() => {
      if (cycleCapture) watchCycleJournals.delete(cycleCapture.journal);
      if (progressSyncQueues.get(state) === queued) progressSyncQueues.delete(state);
      if (event.player?.playbackStarted && localWriteCurrent(writeBinding)) {
        const episode = event.player.episode;
        const episodeChange = episode != null && episode !== lastRecoveryEpisodeByState.get(liveState)
          && !watchRecoveryFlight && !watchMutation && progressEventCurrent(event, writeBinding);
        if (episodeChange) lastRecoveryEpisodeByState.set(liveState, episode);
        recoverPendingWatch(writeBinding, episodeChange ? event : null);
      }
    });
  progressSyncQueues.set(state, queued);
  return queued;
}

function activePlayer(state, { requireConfirmedVisibility = true } = {}) {
  const now = Date.now();
  let players = Object.values(state.players || {});
  if (isDreamCastReleaseUrl(state.pageUrl)) {
    const receipt = latestDreamCastReceiptByTab.get(String(state.tabId));
    // A cold worker may show the previously selected player, but never infer
    // a different selection from stale scores. Writes still require a receipt.
    if (!receipt) {
      const saved = state.player;
      if (!saved || typeof state.navigationToken !== 'string' || !state.navigationToken
        || typeof state.topDocumentId !== 'string' || !state.topDocumentId
        || saved.documentId !== state.topDocumentId || saved.frameId !== 0 || saved.frameUrl !== state.pageUrl
        || typeof saved.playerInstanceId !== 'string' || !saved.playerInstanceId
        || !Number.isSafeInteger(saved.playerSequence) || saved.playerSequence < 1
        || !Number.isSafeInteger(saved.mediaGeneration) || saved.mediaGeneration < 1
        || !(saved.episode === null || (Number.isInteger(saved.episode) && saved.episode > 0 && saved.episode <= 5000))) return null;
      const matching = players.filter(player => player.documentId === saved.documentId && player.frameId === saved.frameId
        && player.frameUrl === saved.frameUrl && player.playerInstanceId === saved.playerInstanceId
        && player.playerSequence === saved.playerSequence && player.mediaGeneration === saved.mediaGeneration
        && player.episode === saved.episode);
      return matching.length === 1 ? matching[0] : null;
    }
    if (receipt.documentId !== state.topDocumentId
      || receipt.token !== state.navigationToken || receipt.url !== state.pageUrl) return null;
    players = players.filter(player => player.documentId === receipt.documentId && player.frameId === 0
      && player.frameUrl === receipt.url && player.playerInstanceId === receipt.playerId
      && player.playerSequence === receipt.sequence && player.mediaGeneration === receipt.mediaGeneration);
  }
  // A verified route report retires older documents of the same native iframe.
  // Their last playable sample can otherwise outrank metadata-only progress.
  const routed = players.filter(player => player.frameRouteEpisode && player.frameVisible === true
    && player.frameId > 0 && player.documentId);
  players = players.filter(player => !routed.some(route => route.frameId === player.frameId
    && route.documentId !== player.documentId && route.observedAt >= player.observedAt));
  // Rank only visible candidates so a rejected frame cannot mask a paused player.
  if (requireConfirmedVisibility) {
    players = players.filter(AniRekoTrust.playerVisibilityConfirmed);
  }
  return players.sort((left, right) => {
    const score = (player) => {
      const ageSeconds = Math.max(0, (now - player.observedAt) / 1000);
      return (player.playing ? 1000 : 0)
        + (player.frameVisible === true ? 250 : player.frameVisible === false ? -2000 : 0)
        + (player.locallyVisible ? 150 : -500)
        + (player.episode != null ? 350 : 0)
        + (player.duration >= 300 ? 150 : player.duration > 0 && player.duration < 120 ? -250 : 0)
        + (player.lastAdvancedAt && now - player.lastAdvancedAt < 15000 ? 300 : 0)
        + (player.muted ? -25 : 0)
        + (player.progress > 0 ? 20 : 0)
        - Math.min(ageSeconds, 300);
    };
    return score(right) - score(left);
  })[0] || null;
}

function actionIconRenderKey(state) {
  const animeFound = Boolean(state.recognition?.title);
  if (animeFound && ['ambiguous', 'none'].includes(state.match?.status)) return 'attention';
  if (!animeFound) return 'idle';
  if (state.player?.watched) return 'recognized:watched';
  if (state.player?.playing) return 'recognized:playing';
  if (state.player?.playbackStarted) return 'recognized:paused';
  return titleCompleted(state) ? 'recognized:completed' : 'recognized:idle';
}

function statusIcon(size, state) {
  const canvas = new OffscreenCanvas(size, size);
  const context = canvas.getContext('2d');
  const scale = size / 32;
  context.scale(scale, scale);

  const animeFound = Boolean(state.recognition?.title);
  const actionRequired = animeFound && ['ambiguous', 'none'].includes(state.match?.status);
  const player = state.player;
  const watched = Boolean(player?.watched);
  const playing = Boolean(player?.playing);
  const paused = Boolean(player?.playbackStarted) && !playing;
  const completed = actionIconRenderKey(state) === 'recognized:completed';

  // Base: centered brand "A" in a circle. Dimmed gray until an anime page is
  // recognized, bright brand gradient after.
  context.globalAlpha = animeFound ? 1 : 0.5;
  context.fillStyle = '#0a0a0f';
  context.beginPath();
  context.arc(16, 16, 15, 0, Math.PI * 2);
  context.fill();
  let brand = '#9ca3af';
  if (actionRequired) {
    brand = '#ffa502';
  } else if (animeFound) {
    brand = context.createLinearGradient(2, 2, 30, 30);
    brand.addColorStop(0, '#ff4757');
    brand.addColorStop(1, '#ff6b81');
  }
  context.strokeStyle = completed ? '#2ed573' : brand;
  context.lineWidth = completed ? 3 : 2;
  context.stroke();

  context.fillStyle = brand;
  context.beginPath();
  context.moveTo(15, 4.5);
  context.lineTo(7, 27);
  context.lineTo(11.5, 27);
  context.lineTo(13.5, 20.5);
  context.lineTo(18.5, 20.5);
  context.lineTo(20.7, 27);
  context.lineTo(25, 27);
  context.closePath();
  context.fill();
  context.fillStyle = '#0a0a0f';
  context.beginPath();
  context.moveTo(15.9, 10.5);
  context.lineTo(17.7, 17);
  context.lineTo(14.2, 17);
  context.closePath();
  context.fill();
  context.globalAlpha = 1;

  if (completed) {
    // Larger than the player badge: it must read at 16px at a glance.
    context.fillStyle = '#0a0a0f';
    context.beginPath();
    context.arc(21.5, 10.5, 11, 0, Math.PI * 2);
    context.fill();
    context.fillStyle = '#2ed573';
    context.beginPath();
    context.arc(21.5, 10.5, 9.5, 0, Math.PI * 2);
    context.fill();
    context.strokeStyle = '#ffffff';
    context.lineWidth = 3.4;
    context.lineCap = 'round';
    context.lineJoin = 'round';
    context.beginPath();
    context.moveTo(16.8, 10.8);
    context.lineTo(20.2, 14.2);
    context.lineTo(26.2, 7.2);
    context.stroke();
  }

  // Player state badge, top-right overlay (bottom is reserved for the
  // chrome match% badge text): ✓ watched / ▶ playing / ⏸ paused.
  if (actionRequired || watched || playing || paused) {
    const cx = 24;
    const cy = 8;
    context.fillStyle = actionRequired ? '#ffa502' : watched || playing ? '#2ed573' : '#ffa502';
    context.beginPath();
    context.arc(cx, cy, 7, 0, Math.PI * 2);
    context.fill();
    context.strokeStyle = '#0a0a0f';
    context.lineWidth = 1.5;
    context.stroke();
    context.fillStyle = '#ffffff';
    if (actionRequired) {
      context.fillStyle = '#0a0a0f';
      context.font = 'bold 11px sans-serif';
      context.textAlign = 'center';
      context.textBaseline = 'middle';
      context.fillText('!', cx, cy + 0.5);
    } else if (watched) {
      context.strokeStyle = '#ffffff';
      context.lineWidth = 2;
      context.lineCap = 'round';
      context.lineJoin = 'round';
      context.beginPath();
      context.moveTo(cx - 3.2, cy);
      context.lineTo(cx - 0.8, cy + 2.4);
      context.lineTo(cx + 3.2, cy - 2.4);
      context.stroke();
    } else if (playing) {
      context.beginPath();
      context.moveTo(cx - 2.2, cy - 3.8);
      context.lineTo(cx + 4, cy);
      context.lineTo(cx - 2.2, cy + 3.8);
      context.closePath();
      context.fill();
    } else {
      context.fillRect(cx - 2.4, cy - 3.2, 1.9, 6.4);
      context.fillRect(cx + 0.9, cy - 3.2, 1.9, 6.4);
    }
  }
  return context.getImageData(0, 0, size, size);
}

// setIcon is asynchronous: a later state must wait for the drawing in progress,
// otherwise it is compared with an outdated key and lost.
const actionIconWork = new Map();

function updateActionIcon(tabId, state) {
  const key = String(tabId);
  const work = (actionIconWork.get(key) || Promise.resolve()).then(() => drawActionIcon(tabId, state));
  actionIconWork.set(key, work);
  return work.finally(() => { if (actionIconWork.get(key) === work) actionIconWork.delete(key); });
}

async function drawActionIcon(tabId, state) {
  const displayState = state.displayPlayer ? { ...state, player: state.displayPlayer } : state;
  const renderKey = actionIconRenderKey(displayState);
  const cacheKey = String(tabId);
  if (actionIconRenderKeyByTab.get(cacheKey) === renderKey) return false;
  try {
    await callAction('setIcon', {
      tabId,
      imageData: {
        16: statusIcon(16, displayState),
        32: statusIcon(32, displayState),
      },
    });
    actionIconRenderKeyByTab.set(cacheKey, renderKey);
    return true;
  } catch (error) {
    if (!/No tab with id/i.test(String(error?.message))) console.warn('[AniReko] dynamic icon unavailable', error);
    return false;
  }
}

function localDateKey(timestamp) {
  const date = new Date(timestamp);
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

async function loadHistory(writeBinding = captureLocalWrite()) {
  requireLocalWrite(writeBinding);
  if (!historyCache) {
    const stored = await chrome.storage.local.get('watch-history');
    requireLocalWrite(writeBinding);
    if (historyCache) return historyCache;
    const map = value => value && typeof value === 'object' && !Array.isArray(value);
    const saved = stored['watch-history'] ?? { records: {}, days: {} };
    if (!map(saved) || (saved.records != null && !map(saved.records))
      || (saved.days != null && !map(saved.days))) throw Error('invalid_watch_history');
    historyCache = saved;
    historyCache.records ??= {};
    historyCache.days ??= {};
    if (historyCache.unbound && !map(historyCache.unbound)) delete historyCache.unbound;
    for (const [key, bucket] of Object.entries(historyCache.unbound || {})) {
      if (!map(bucket) || key.startsWith('offline:') || key === 'offline') {
        delete historyCache.unbound[key];
        continue;
      }
      if (!map(bucket.records)) bucket.records = {};
      for (const [id, value] of Object.entries(bucket.records)) {
        if (!map(value)) delete bucket.records[id];
      }
      if (!map(bucket.days)) bucket.days = {};
      for (const [date, day] of Object.entries(bucket.days)) {
        if (!map(day) || !Number.isFinite(day.watchedSeconds) || day.watchedSeconds < 0) {
          delete bucket.days[date];
          continue;
        }
        if (!Array.isArray(day.episodeKeys)) day.episodeKeys = [];
        if (!Array.isArray(day.details)) day.details = [];
      }
    }
    for (const record of Object.values(historyCache.records || {})) {
      if (!map(record)) continue;
      delete record.mediaSeconds;
      delete record.playbackRate;
      delete record.skips;
    }
  }
  return historyCache;
}

function legacyCurrentHistoryRecord(state, history) {
  if (!confirmedAnimeMatch(state?.match)) return null;
  const titleKey = historyTitleKey(state?.recognition?.title);
  if (!titleKey || !state?.player) return null;
  const episode = Number(state.player.episode ?? state.recognition?.episode);
  const episodeKey = Number.isInteger(episode) && episode > 0 ? episode : 'full';
  const record = history?.records?.[`${titleKey}::${episodeKey}`];
  if (!record || Number.isInteger(Number(record.animeId))
    || Number(record.position) <= 0
    || !Number.isFinite(Number(record.duration))
    || Number(record.duration) < 300) return null;
  return record;
}

async function bindLegacyCurrentHistoryRecord(state, history, record, writeBinding = captureLocalWrite()) {
  // A separate popup confirmation names the resolved catalog anime before a
  // legacy title-only record is upgraded. Background writes never guess.
  record.animeId = Number(state.match.animeId);
  history.updatedAt = Date.now();
  await setLocal(writeBinding, { 'watch-history': history });
}

function historyPlayerForManualSync(state, history) {
  const titleKey = historyTitleKey(state?.recognition?.title);
  if (!titleKey) return null;
  const candidates = Object.entries(history?.records || {})
    .map(([key, record]) => [key, AniRekoActivity.resumePoint(record)])
    .filter(([key, record]) => key.startsWith(`${titleKey}::`)
      && Number.isInteger(Number(record?.animeId))
      && Number(record.animeId) === Number(state?.match?.animeId)
      && Number(record?.position) > 0
      && Number.isFinite(Number(record?.duration))
      && Number(record.duration) >= 300)
    .map(([key, record]) => {
      const suffix = key.slice(titleKey.length + 2);
      const storedEpisode = Number(record.episode);
      const suffixEpisode = Number(suffix);
      const episode = Number.isInteger(storedEpisode) && storedEpisode > 0
        ? storedEpisode
        : Number.isInteger(suffixEpisode) && suffixEpisode > 0 ? suffixEpisode : null;
      return { record, episode };
    })
    .sort((left, right) => {
      const lastWatchedDelta = Number(right.record.lastWatchedAt || 0)
        - Number(left.record.lastWatchedAt || 0);
      if (lastWatchedDelta !== 0) return lastWatchedDelta;
      if (Boolean(left.record.completed) !== Boolean(right.record.completed)) {
        return Number(Boolean(right.record.completed)) - Number(Boolean(left.record.completed));
      }
      return 0;
    });
  const selected = candidates[0];
  if (!selected) return null;
  const position = Number(selected.record.position);
  const duration = Number(selected.record.duration);
  return {
    ...(state.player || {}),
    player: state.player?.player || 'local-history',
    episode: selected.episode,
    currentTime: position,
    duration,
    progress: Math.max(0, Math.min(1, position / duration)),
    watched: selected.record.completed === true,
    playbackStarted: true,
    playing: false,
    paused: true,
    ended: selected.record.completed === true,
    voice: selected.record.voice || null,
    reason: 'manual-history-sync',
    observedAt: Number(selected.record.lastWatchedAt) || Date.now(),
  };
}

async function syncCurrentOrHistoryFromPopup(state, options = {}, writeBinding = captureLocalWrite()) {
  state.syncWriteFailed = false;
  const history = await loadHistory(writeBinding);
  requireLocalWrite(writeBinding);
  const livePlayer = state.player;
  const liveUsable = Boolean(livePlayer?.playbackStarted) && resumeSessionEligible(livePlayer)
    && Number.isFinite(livePlayer.currentTime)
    && Number.isFinite(livePlayer.duration)
    && livePlayer.duration >= 300;
  const noWrite = { writeFailed: false, confirmationRequired: false };
  if (!liveUsable && options.skipSavedHistory) return noWrite;
  let legacyAccountId = null;
  if (!liveUsable) {
    const legacyRecord = legacyCurrentHistoryRecord(state, history);
    if (legacyRecord && options.confirmLegacyHistory !== true) {
      return {
        writeFailed: false,
        confirmationRequired: true,
        animeTitle: state.match.title || state.recognition?.title || '',
      };
    }
    if (legacyRecord) {
      const account = await activeSyncAccount(writeBinding);
      if (!account) return noWrite;
      legacyAccountId = account.userId;
      const marker = await claimLegacyProgress(legacyAccountId, writeBinding, true);
      if (marker.blocked) return noWrite;
      await bindLegacyCurrentHistoryRecord(state, history, legacyRecord, writeBinding);
    }
  }
  const player = liveUsable ? livePlayer : historyPlayerForManualSync(state, history);
  const failed = { writeFailed: true, confirmationRequired: false };
  if (!player || !confirmedAnimeMatch(state.match)) return noWrite;
  if (liveUsable && player.watched) await refreshCompletionMetadataForPlayback(state, writeBinding);
  const event = captureProgressEvent(state);
  if (liveUsable && (event.playerReference !== livePlayer || !progressEventCurrent(event, writeBinding))) return noWrite;
  if (!await verifyWatchDocument(event, writeBinding)) return noWrite;
  const trust = await trustedWriteContext(event);
  if (!trust.ok) {
    state.syncDeniedReason = trust.reason;
    return noWrite;
  }
  const account = await activeSyncAccount(writeBinding);
  if (!account || !watchDocumentCurrent(event, writeBinding)
    || (legacyAccountId !== null && account.userId !== legacyAccountId)
    || (liveUsable && !progressEventCurrent(event, writeBinding))) return noWrite;
  try {
    if (!liveUsable && legacyAccountId === null) {
      const marker = await claimLegacyProgress(account.userId, writeBinding, true);
      if (marker.blocked) return noWrite;
    }
    const snapshot = await readWatchHistory(event, writeBinding, account.userId, true, true);
    if (!snapshot) return { ...failed, historyReadFailed: true };
    if (snapshot.history_adopted && snapshot.foreground.cycle_id !== null) {
      if (!liveUsable) return noWrite;
      await loadWatchController(event, writeBinding, account.userId, snapshot);
      if (!progressEventCurrent(event, writeBinding)) return noWrite;
      await maybeSyncProgress(state, true, writeBinding);
      requireLocalWrite(writeBinding);
      return state.syncWriteFailed ? failed : noWrite;
    }

    const completed = !liveUsable && AniRekoActivity.completedResume(snapshot, event.match.animeId);
    if (completed && player.observedAt <= completed.at) return noWrite;
    const position = Math.round(player.currentTime);
    if (position < 1 || snapshot.foreground.cycle_id !== null) return noWrite;
    let projection = await loadWatchController(event, writeBinding, account.userId, snapshot);
    const initialize = projection.actions.find(action => action.command === 'initialize');
    const liveEvent = liveUsable ? event : null;
    if (initialize) {
      const result = await executeWatchCapability(initialize.capabilityId, writeBinding, undefined, liveEvent);
      if (!result.ok) return { ...failed, writeStatus: result.status };
      projection = result.payload;
    }
    const start = projection.actions.find(action => action.command === 'start');
    if (!start || !watchDocumentCurrent(event, writeBinding)
      || (liveUsable && !progressEventCurrent(event, writeBinding))) return noWrite;
    const canComplete = player.watched && position / Math.round(player.duration) >= 0.8
      && event.match.releaseStatus === 'FINISHED'
      && (event.match.type === 'MOVIE' || event.match.completionMetadataReady === true)
      && AniRekoAutoMark.desiredStatus(event.match, player.episode) === 'completed';
    const finish = canComplete && (!liveUsable || position === Math.round(player.duration));
    const voice = player.voice || (liveUsable ? event.topVoice : null) || null;
    const result = await executeWatchCapability(start.capabilityId, writeBinding, undefined, liveEvent, {
      episode: player.episode ?? null, position_sec: position,
      duration_sec: Math.round(player.duration), voice,
      ...(finish ? { finish: true } : {}),
    });
    if (!result.ok) return failed;
    if (!watchDocumentCurrent(event, writeBinding)) return noWrite;
    state.progressSync = { key: `${event.match.animeId}:${player.episode ?? 'full'}`, at: Date.now(), position, voice };
    const complete = canComplete && !finish && result.payload.actions.find(action => action.command === 'complete');
    if (complete && (!liveUsable || progressEventCurrent(event, writeBinding))) {
      const completion = await executeWatchCapability(complete.capabilityId, writeBinding, undefined, liveEvent);
      if (!completion.ok) return failed;
    }
    return noWrite;
  } catch {
    return failed;
  }
}
// Timeupdate ticks only mutate the in-memory history; the full-object storage
// write happens at most every 15s. Meaningful events (pause/ended/seeked/
// watched transition) flush immediately, so at most ~15s of counters are at
// risk if the service worker dies mid-session.
async function flushHistory(reason, watchedTransition, writeBinding) {
  requireLocalWrite(writeBinding);
  if (!historyCache || !historyNeedsCheckpoint) return;
  const now = Date.now();
  // Только ПЕРЕХОД через 80% форсирует flush; устоявшееся watched-состояние
  // (тики после порога до конца серии) живёт под обычным 15с-дебаунсом.
  if (reason === 'timeupdate' && !watchedTransition
    && now - historyLastFlushAt < HISTORY_FLUSH_INTERVAL_MS) {
    return;
  }
  const history = historyCache;
  for (const bucket of Object.values(history.unbound || {})) {
    if (dirtyLocalBuckets.has(bucket)) limitLocalBytes(bucket);
  }
  history.updatedAt = now;
  try {
    await setLocal(writeBinding, { 'watch-history': history });
  } catch (error) {
    if (!/quota/i.test(String(error?.message)) || !history.unbound) throw error;
    // Retry the confirmed checkpoint with the last durable local buckets.
    // Keep the uncommitted local observations dirty for the next checkpoint.
    requireLocalWrite(writeBinding);
    const saved = (await chrome.storage.local.get('watch-history'))['watch-history'];
    requireLocalWrite(writeBinding);
    const confirmed = { ...history };
    if (saved?.unbound) confirmed.unbound = saved.unbound;
    else delete confirmed.unbound;
    console.warn('[AniReko] Local history storage quota exceeded, checkpoint pending');
    await setLocal(writeBinding, { 'watch-history': confirmed });
    return;
  } finally {
    // Throttle failed attempts too. Only a complete write clears the dirty flag.
    if (localWriteCurrent(writeBinding)) historyLastFlushAt = Date.now();
  }
  historyNeedsCheckpoint = false;
}

// At most four local partitions. Budget serialized UTF-8, including long titles
// and voices. Only a changed partition is measured, once at its checkpoint.
function limitLocalBytes(bucket) {
  const encoder = new TextEncoder();
  const bytes = value => encoder.encode(JSON.stringify(value)).byteLength;
  let size = bytes(bucket);
  if (size > 768 * 1024) {
    for (const key of Object.keys(bucket.days).sort()) {
      if (size <= 768 * 1024) break;
      size -= bytes(bucket.days[key]);
      delete bucket.days[key];
    }
    for (const key of Object.keys(bucket.records).sort((a, b) =>
      (bucket.records[a]?.lastWatchedAt || 0) - (bucket.records[b]?.lastWatchedAt || 0))) {
      if (size <= 768 * 1024) break;
      size -= bytes(bucket.records[key]);
      delete bucket.records[key];
    }
  }
  dirtyLocalBuckets.delete(bucket);
}

function trimHistory(bucket, limit) {
  if (Object.keys(bucket.records).length > limit) {
    bucket.records = Object.fromEntries(Object.entries(bucket.records)
      .sort(([, left], [, right]) => (right?.lastWatchedAt || 0) - (left?.lastWatchedAt || 0)).slice(0, limit));
  }
  if (Object.keys(bucket.days).length > 90) {
    bucket.days = Object.fromEntries(Object.entries(bucket.days).sort(([a], [b]) => b.localeCompare(a)).slice(0, 90));
  }
}

function bindLocalDays(bucket, sourceKey, animeId) {
  if (!bucket || !sourceKey) return;
  dirtyLocalBuckets.add(bucket);
  const prefix = sourceKey + '::';
  for (const [key, record] of Object.entries(bucket.records)) {
    if (key.startsWith(prefix) && record && typeof record === 'object') record.boundId = animeId;
  }
  for (const day of Object.values(bucket.days)) {
    if (!day.episodeKeys.some(key => typeof key === 'string' && key.startsWith(prefix))) continue;
    day.bindings = { ...day.bindings, [sourceKey]: animeId };
  }
}

function queueHistoryUpdate(state, player, previousPlayer, writeBinding = captureLocalWrite(),
  checkpointRevision = historyCheckpointRevision) {
  const event = captureProgressEvent(state);
  const recognition = event.recognition;
  player = Object.freeze({ ...(player || {}) });
  previousPlayer = previousPlayer ? Object.freeze({ ...previousPlayer }) : null;
  const confirmed = confirmedAnimeMatch(event.match);
  const sourceKey = state.localSourceKey;
  const owner = localHistoryOwner();
  if ((!confirmed && (!owner || !event.matchReference || !sourceKey || !player.playbackStarted))
    || !recognition?.title || !Number.isFinite(player?.currentTime)) {
    return Promise.resolve();
  }
  if (isDreamCastReleaseUrl(event.pageUrl) && player.frameId === 0 && !player.playbackStarted) {
    return Promise.resolve();
  }
  // Episode is optional (movies / players without episode markup) — but an
  // episode-less record requires an episode-length duration (5+ min), so
  // short clips and ads never pollute the history.
  if (player.episode == null && !(Number.isFinite(player.duration) && player.duration >= 300)) {
    return Promise.resolve();
  }
  historyQueue = historyQueue.catch(() => {}).then(async () => {
    requireLocalWrite(writeBinding);
    if (!progressEventCurrent(event, writeBinding, true)) return;
    const ephemeral = !confirmed && owner === offlineOwner;
    const root = ephemeral ? null : await loadHistory(writeBinding);
    requireLocalWrite(writeBinding);
    if (!progressEventCurrent(event, writeBinding, true) || sourceKey !== state.localSourceKey
      || (!confirmed && (owner !== localHistoryOwner() || Date.now() >= sessionInfoExpiresAt))
      || confirmed !== confirmedAnimeMatch(state.match)) return;
    const history = ephemeral ? offlineHistory : confirmed ? root
      : ((root.unbound ??= {})[owner] ??= { records: {}, days: {} });
    const titleKey = confirmed ? historyTitleKey(recognition.title) : sourceKey;
    const recordKey = `${titleKey}::${player.episode ?? 'full'}`;
    if (ephemeral) {
      // Unknown identity must never compete with verified owners for storage.
      history.updatedAt = player.observedAt;
    } else if (!confirmed) {
      history.updatedAt = player.observedAt;
      dirtyLocalBuckets.add(history);
      const owners = Object.keys(root.unbound);
      if (owners.length > 4) {
        const oldest = owners.filter(key => key !== owner)
          .sort((a, b) => root.unbound[a].updatedAt - root.unbound[b].updatedAt)[0];
        delete root.unbound[oldest];
      }
    } else if (owner && sourceKey && state.boundHistoryKey !== owner + sourceKey && Date.now() < sessionInfoExpiresAt) {
      bindLocalDays(root.unbound?.[owner], sourceKey, Number(event.match.animeId));
      state.boundHistoryKey = owner + sourceKey;
    }
    if (!confirmed) {
      const scope = owner + ':' + sourceKey;
      if (previousPlayer?.historyScope !== scope) previousPlayer = null;
      event.playerReference.historyScope = scope;
    }
    const previousObservedAt = Number(previousPlayer?.observedAt);
    const wallDelta = (player.observedAt - previousObservedAt) / 1000;
    const mediaDelta = player.currentTime - Number(previousPlayer?.currentTime);
    const isSeek = /seek|episode-change/iu.test(player.reason || '');
    const sameDreamCastEpisode = !isDreamCastReleaseUrl(event.pageUrl) || player.frameId > 0
      || (previousPlayer?.episode === player.episode && Number.isFinite(previousPlayer?.currentTime)
        && Number.isSafeInteger(player.mediaGeneration) && player.mediaGeneration > 0
        && previousPlayer?.mediaGeneration === player.mediaGeneration
        && previousPlayer?.playerInstanceId === player.playerInstanceId && previousPlayer?.documentId === player.documentId);
    const watchedDelta = !isSeek && sameDreamCastEpisode
      && previousPlayer?.playbackStarted
      && wallDelta > 0 && wallDelta <= 15
      && mediaDelta > 0 && mediaDelta <= 20
      ? Math.min(wallDelta, mediaDelta)
      : 0;
    const matchedAnimeId = confirmed ? Number(event.match.animeId) : null;
    const storedRecord = history.records[recordKey];
    const existing = storedRecord?.animeId && Number(storedRecord.animeId) !== matchedAnimeId
      ? {
        title: recognition.title,
        episode: player.episode,
        watchedSeconds: 0,
        firstWatchedAt: player.observedAt,
      }
      : storedRecord || {
        title: recognition.title,
        episode: player.episode,
        watchedSeconds: 0,
        firstWatchedAt: player.observedAt,
      };
    const watchedTransition = Boolean(player.watched && !existing.completed);
    // The local resume threshold must not gate a confirmed live sync after a manual match.
    const resumeSessionKey = confirmed ? 'resumeSession' : 'localResumeSession';
    const priorSession = previousPlayer?.[resumeSessionKey];
    const sameMedia = previousPlayer && (!priorSession || priorSession.episode === player.episode)
      && ['episode', 'documentId', 'playerInstanceId', 'mediaGeneration']
      .every(key => previousPlayer[key] === player[key]);
    const previousSession = sameMedia ? priorSession : null;
    const start = previousSession?.start ?? (sameMedia ? previousPlayer.currentTime : player.currentTime);
    const seconds = (previousSession?.seconds || 0) + (sameMedia && previousPlayer.playing ? watchedDelta : 0);
    const eligible = Boolean(player.playbackStarted && (previousSession?.eligible
      || seconds >= 60 || player.currentTime - start >= 60));
    event.playerReference[resumeSessionKey] = { episode: player.episode, start, seconds, eligible };
    // A previous viewing of this episode cannot identify the current audio.
    const resumeVoice = player.voice || event.topVoice || recognition.voice || null;
    const observation = { animeId: matchedAnimeId, episode: player.episode, position: player.currentTime, duration: player.duration,
      voice: resumeVoice, completed: Boolean(player.watched), lastWatchedAt: player.observedAt };
    history.records[recordKey] = {
      ...existing,
      ...(!confirmed ? { localOwner: owner } : {}),
      title: recognition.title,
      episode: player.episode,
      animeId: matchedAnimeId,
      voice: resumeVoice,
      watchedSeconds: Math.round(((Number(existing.watchedSeconds) || 0) + watchedDelta) * 10) / 10,
      position: player.currentTime,
      duration: player.duration,
      progress: player.progress,
      completed: Boolean(existing.completed || player.watched),
      lastWatchedAt: player.observedAt,
      resumePoint: eligible && Math.round(player.currentTime) > 0 ? observation
        : (storedRecord === existing ? AniRekoActivity.resumePoint(existing) : null),
      lastLaunch: player.playbackStarted && Math.round(player.currentTime) > 0
        ? { ...observation, navigationToken: event.navigationToken } : existing.lastLaunch,
    };
    const dateKey = localDateKey(player.observedAt);
    if (!storedRecord) trimHistory(history, confirmed ? 500 : 125);
    // The day counts what was actually watched: opening an episode page, a
    // loaded player or a seek keeps the resume record above, but adds no
    // episode to today's activity until playback time accrues (or it finishes).
    // A report received before a tab switch can reach the history queue after it.
    const checkpointedSinceReceipt = checkpointRevision !== historyCheckpointRevision;
    if (watchedDelta <= 0 && !watchedTransition) {
      if (ephemeral) return;
      historyNeedsCheckpoint = true;
      await flushHistory(checkpointedSinceReceipt ? 'tab-checkpoint' : player.reason, watchedTransition, writeBinding);
      return;
    }
    const existingDay = history.days[dateKey];
    const day = existingDay || { watchedSeconds: 0, episodeKeys: [] };
    day.watchedSeconds = Math.round((day.watchedSeconds + watchedDelta) * 10) / 10;
    if (!day.episodeKeys.includes(recordKey)) day.episodeKeys.push(recordKey);
    if (!confirmed && day.episodeKeys.length > 500) day.episodeKeys.shift();
    // Day snapshots are observations, not references to the mutable resume record.
    if (!Array.isArray(day.details)) {
      day.details = [];
      day.detailsPartial = Boolean(existingDay);
    }
    const currentVoice = player.voice || event.topVoice || recognition.voice;
    const voice = typeof currentVoice === 'string' && currentVoice.trim() ? currentVoice.trim() : null;
    const episode = player.episode ?? null;
    if ((matchedAnimeId === null && titleKey.length > 180) || (voice && voice.length > 80)) {
      day.detailsPartial = true;
    } else {
      let detail = day.details.find(item => item && item.animeId === matchedAnimeId
        && (matchedAnimeId !== null || item.titleKey === titleKey)
        && item.episode === episode && item.voice === voice);
      if (!detail && day.details.length < 32) {
        detail = { animeId: matchedAnimeId, titleKey: matchedAnimeId === null ? titleKey : null,
          title: String(recognition.title).slice(0, 180), episode, voice, watchedSeconds: 0,
          observedAt: player.observedAt, position: player.currentTime, duration: player.duration };
        day.details.push(detail);
      } else if (!detail) day.detailsPartial = true;
      if (detail) {
        detail.watchedSeconds = Math.round(((Number(detail.watchedSeconds) || 0) + watchedDelta) * 10) / 10;
        if (player.observedAt >= detail.observedAt) {
          detail.title = String(recognition.title).slice(0, 180);
          detail.observedAt = player.observedAt;
          detail.position = player.currentTime;
          detail.duration = player.duration;
        }
      }
    }
    history.days[dateKey] = day;
    if (!existingDay) trimHistory(history, confirmed ? 500 : 125);
    if (ephemeral) return;

    historyNeedsCheckpoint = true;
    await flushHistory(checkpointedSinceReceipt ? 'tab-checkpoint' : player.reason, watchedTransition, writeBinding);
  });
  return historyQueue;
}

function pruneEarlyDetectors(documents) {
  const cutoff = Date.now() - 5 * 60_000;
  for (const [documentId, early] of documents) {
    if (early.observedAt < cutoff) documents.delete(documentId);
  }
}

function rememberEarlyDetector(tabId, message, sender, context) {
  const idlePlayer = message.type === 'player-progress' && !message.playbackStarted;
  const wrapper = message.type === 'frame-visibility' && message.frames.length > 0;
  if ((!idlePlayer && !wrapper) || !context.documentId
    || (sender.documentLifecycle && sender.documentLifecycle !== 'active')) return;
  const documents = pendingInitialDetectorsByTab.get(tabId) || new Map();
  pruneEarlyDetectors(documents);
  if (documents.has(context.documentId) || documents.size < 20) {
    documents.set(context.documentId, { pageUrl: normalizedUrl(sender.tab.url),
      topOrigin: context.topOrigin, observedAt: message.observedAt });
  }
  pendingInitialDetectorsByTab.set(tabId, documents);
}

function refreshEarlyDetectors(tabId, state) {
  const documents = pendingInitialDetectorsByTab.get(tabId);
  if (!documents) return;
  pruneEarlyDetectors(documents);
  // A delayed observation from another top document must not consume this
  // document's request. Ask the matching children for a fresh observation.
  for (const [documentId, early] of documents) {
    if (early.topOrigin === state.sourceOrigin && early.pageUrl === normalizedUrl(state.pageUrl)) {
      documents.delete(documentId);
      chrome.tabs.sendMessage(state.tabId, { type: 'anireko-refresh-initial-detector' }, { documentId }).catch(() => {});
    }
  }
  if (documents.size === 0) pendingInitialDetectorsByTab.delete(tabId);
}

async function updateTabState(message, sender, messageContext, writeBinding = captureLocalWrite()) {
  requireLocalWrite(writeBinding);
  const tabId = String(sender.tab.id);
  const storageKey = `tab:${tabId}`;
  let current = stateByTab[tabId];
  if (!current) {
    const stored = await chrome.storage.session.get(storageKey);
    requireLocalWrite(writeBinding);
    current = stored[storageKey] || { players: {}, frames: [], frameReports: {} };
  }
  current.documents ||= {};
  current.tabId = Number(tabId);
  if (messageContext.topFrame) {
    const receipt = latestTopDocumentByTab.get(tabId);
    // Every detector type shares this validated envelope, whereas url/pageUrl/
    // frameUrl are type-specific payload fields. Internal callers use the same
    // scope, with the payload fallback retained for predecessor test adapters.
    const documentUrl = messageContext.documentUrl || message.url || message.pageUrl || message.frameUrl;
    if (receipt && !sameTopDocument(receipt, messageContext, documentUrl)) return;
    const changedDocument = current.navigationToken
      && current.navigationToken !== messageContext.documentToken;
    // A validated page-observed arrival already fences the new native document;
    // its consent read may finish after recognition's independent consent read.
    const pendingNavigation = receipt?.message.type === 'page-observed';
    if (changedDocument && message.type !== 'page-observed' && !pendingNavigation) {
      current.lastRejectReason = 'stale_navigation';
      return;
    }
    if ((message.type === 'page-observed' || pendingNavigation)
      && (changedDocument || (current.pageUrl && current.pageUrl !== documentUrl))) {
      invalidateWatchController();
      invalidateActionPresentation(tabId);
      current = { players: {}, frames: [], frameReports: {}, documents: {} };
      current.tabId = Number(tabId);
      current.pageNavigationAt = receipt?.message.observedAt || message.observedAt;
      stateByTab[tabId] = current;
    }
    current.navigationToken = messageContext.documentToken;
    current.sourceOrigin = messageContext.topOrigin;
    current.topDocumentId = messageContext.documentId;
    // A title that arrives right behind page-observed supersedes it before its
    // state is published. The receipt still knows when the page was opened.
    if (receipt) current.pageNavigationAt ||= receipt.message.observedAt;
    if (pageReopened(tabId, current)) {
      // A new visit needs its own press. Players stay: their last sample rejects late older ones.
      current.pageNavigationAt = receipt.message.observedAt;
      for (const key of ['playerInteractionAt', 'playerInteractionPageUrl', 'playerInteractionNavigationAt',
        'usagePage', 'usageCounted', 'usagePress', 'usageFound']) delete current[key];
    }
  } else {
    const receipt = latestTopDocumentByTab.get(tabId);
    const topPending = receipt && !sameTopDocument(receipt,
      { documentId: current.topDocumentId, documentToken: current.navigationToken }, current.pageUrl);
    const differentPage = sender.tab?.url && normalizedUrl(sender.tab.url) !== normalizedUrl(current.pageUrl);
    if (!current.navigationToken || current.sourceOrigin !== messageContext.topOrigin || topPending || differentPage) {
      current.lastRejectReason = 'stale_navigation';
      rememberEarlyDetector(tabId, message, sender, messageContext);
      return;
    }
    const knownDocument = current.documents[messageContext.documentId];
    // A disconnected receiver can become active again on history traversal.
    // Require a new native visibility report before accepting its media.
    const awaitingFreshVisibility = knownDocument?.disconnectedAt
      && (message.type !== 'frame-visibility' || message.observedAt <= knownDocument.disconnectedAt);
    if (awaitingFreshVisibility || (knownDocument && knownDocument.token !== messageContext.documentToken)) {
      current.lastRejectReason = 'stale_navigation';
      return;
    }
    current.documents[messageContext.documentId] = {
      token: messageContext.documentToken,
      origin: messageContext.origin,
    };
  }
  current.lastRejectReason = null;
  if (message.type === 'page-observed') {
    current.pageUrl = message.url;
    current.pageNavigationAt ||= message.observedAt;
    if (message.probe) current.probe = message.probe;
  }
  if ((message.type === 'probe-update' || message.type === 'player-deadline')
    && !(message.observedAt <= current.pageNavigationAt)) {
    current.probe = message.probe;
    current.pageUrl ||= message.url;
    if (message.type === 'player-deadline' && current.usagePage) {
      usageStats.player({ key: current.usagePage, readable: readablePlayer(current), at: message.observedAt,
        probe: message.probe || {}, host: httpHost(current.pageUrl) }).catch(() => {});
    }
  }
  if (message.type === 'recognition') {
    const latestRecognition = latestRecognitionByTab.get(String(tabId));
    if (latestRecognition && latestRecognition !== message) return;
    if (current.recognition?.url && current.recognition.url !== message.url) {
      invalidateWatchController();
      invalidateActionPresentation(tabId);
      // SPA-переход, который не поймал page-observed (напр. только hash):
      // сбрасываем всё контекстное старой страницы, иначе players нового URL
      // получат stale-эпизод/пробу.
      current.players = {};
      current.frames = [];
      current.frameReports = {};
      current.player = null;
      current.pendingEpisodeSignals = [];
      current.pendingVoiceByDocument = {};
      current.topVoice = null;
      current.voice = null;
      current.probe = null;
      delete current.diagSentAt;
      delete current.diagDone;
      delete current.playerInteractionAt;
      delete current.playerInteractionPageUrl;
      delete current.playerInteractionNavigationAt;
      delete current.usagePage;
      delete current.usageCounted;
      delete current.usagePress;
      delete current.usageFound;
      current.pageNavigationAt = message.observedAt;
    }
    const nextSearchIdentity = recognitionSearchIdentity(message.title, message.alternativeTitles);
    const previousSearchIdentity = recognitionSearchIdentity(current.recognition?.title, current.recognition?.alternativeTitles);
    if (nextSearchIdentity !== previousSearchIdentity || current.pageUrl !== message.url) {
      if (current.recognition && (current.pageUrl !== message.url
        || historyTitleKey(current.recognition.title) !== historyTitleKey(message.title))) {
        delete current.hintCancelledToken;
        current.players = {};
        current.player = null;
      }
      delete current.boundHistoryKey;
      delete current.resumeHintToken;
      delete current.resumeAtOpen;
      delete current.localSourceKey;
      invalidateWatchController();
      invalidateActionPresentation(tabId);
      current.match = null;
    }
    current.recognition = message;
    current.pageUrl = message.url;
    if ((current.match?.searchIdentity || titleSearchKey(current.match?.query)) !== nextSearchIdentity) {
      const usageEpoch = usageStats.epoch();
      const resolved = await resolveAnimeMatch(message.title, { alternativeTitles: message.alternativeTitles, writeBinding });
      requireLocalWrite(writeBinding);
      if ((stateByTab[tabId] && stateByTab[tabId] !== current) || current.recognition !== message
        || current.pageUrl !== message.url
        || (latestRecognition && latestRecognitionByTab.get(String(tabId)) !== message)) return;
      current.match = resolved;
      noteRecognition(tabId, current, usageEpoch);
    }
  }
  if (message.type === 'player-interaction') {
    if (!Number.isFinite(current.pageNavigationAt)
      || message.observedAt <= current.pageNavigationAt) {
      current.lastRejectReason = 'stale_player_interaction';
    } else {
      current.playerInteractionAt = message.observedAt;
      current.playerInteractionPageUrl = current.pageUrl || current.recognition?.url || sender.tab.url;
      current.playerInteractionNavigationAt = current.pageNavigationAt;
      // The press counts only on a page that is already recognised.
      if (current.match?.status === 'ok') notePlayerPress(tabId, current, message.observedAt);
    }
  }
  if (message.type === 'voice-change') {
    if (messageContext.topFrame) {
      current.topVoice = message.voice;
      if (current.recognition) current.recognition.voice = message.voice;
    } else {
      current.pendingVoiceByDocument ||= {};
      current.pendingVoiceByDocument[messageContext.documentId] = message.voice;
      for (const player of Object.values(current.players || {})) {
        if (player.documentId === messageContext.documentId) player.voice = message.voice;
      }
    }
  }
  // Shadow-DOM/web-component players (KAN-2713): the top page knows the
  // episode (playlist/player attributes) while the <video> lives in a
  // cross-origin frame that reports episode=null — join the two here.
  if (message.type === 'episode-observed') {
    const signal = {
      episode: message.episode,
      authoritative: Boolean(message.authoritative),
      sourceKind: message.sourceKind,
      sourceFrameUrl: message.sourceFrameUrl || null,
      documentId: messageContext.documentId,
      topFrame: messageContext.topFrame,
      observedAt: message.observedAt,
    };
    if (!await flushBeforeEpisodeSignal(current, signal, writeBinding)) return;
    queueEpisodeSignal(current, signal);
  }
  if (message.type === 'frame-visibility') {
    current.frameReports ||= {};
    const previousReport = current.frameReports[messageContext.documentId];
    if (previousReport && (previousReport.visibilitySequence != null
      ? !Number.isSafeInteger(message.visibilitySequence) || message.visibilitySequence <= previousReport.visibilitySequence
      : message.observedAt < previousReport.observedAt)) return;
    if (!messageContext.topFrame && !await retireDisconnectedFrameReports(current, messageContext, writeBinding)) return;
    for (const [documentId, report] of Object.entries(current.frameReports)) {
      if (documentId !== messageContext.documentId && report.frameId === messageContext.frameId) {
        removeFrameReportAndPlayers(current, documentId);
      }
    }
    const predecessor = current.kodikPredecessorsByFrame?.[messageContext.frameId];
    current.frameReports[messageContext.documentId] = {
      documentUrl: messageContext.documentUrl,
      frameId: messageContext.frameId,
      frames: message.frames || [],
      hadFrameFork: previousReport?.hadFrameFork || message.hadFrameFork === true || message.frames.length > 1,
      observedAt: message.observedAt,
      visibilitySequence: message.visibilitySequence,
      documentStartedAt: message.documentStartedAt ?? previousReport?.documentStartedAt ?? message.observedAt,
      kodikPredecessor: previousReport?.kodikPredecessor
        ?? (predecessor?.documentId !== messageContext.documentId ? predecessor : null),
      disconnectCheckAt: previousReport?.disconnectCheckAt,
    };
    if (messageContext.topFrame) current.frames = message.frames || [];
    const revealedFrame = previousReport && message.frames.some(frame => frame.visible
      && previousReport.frames?.some(prior => prior.src === frame.src && !prior.visible));
    const wrappersToRefresh = new Set();
    for (const player of Object.values(current.players || {})) {
      const resolvedFrame = frameContext(current, player.frameUrl, player.documentId);
      player.frameVisible = resolvedFrame?.visible ?? null;
      const kodikFrame = player.kodikFrame === true || resolvedFrame?.kodik === true;
      player.kodikFrame = kodikFrame;
      if (revealedFrame && resolvedFrame?.visible !== true) {
        const wrapper = AniRekoTrust.hiddenKodikWrapperToRefresh(
          current.frameReports, current.topDocumentId, player.frameUrl, player.documentId
        );
        if (wrapper) wrappersToRefresh.add(wrapper);
      }
      if (player.frameMediaSlot && player.readyState !== 0 && hasVideoEvidence(player)
        && !player.kodikObservedRelay && !kodikMediaBinding(player)) {
        player.kodikObservedRelay = observeUnboundKodikRelay(current, player, player.kodikUnboundAfter, player.kodikPriorRelay);
      }
      if (kodikFrame || (!player.frameRouteEpisode && player.episodeAuthoritative !== true
        && (player.episode == null || player.episodeSignalKind === 'iframe-chain'))) {
        const priorBinding = kodikMediaBinding(player);
        const relay = kodikFrame ? kodikRelayEvidence(current, resolvedFrame, player.documentId, player,
          priorBinding ? null : player.kodikUnboundAfter, player.kodikPriorRelay) : null;
        const relayEpisode = relay ? relay.episode : resolvedFrame?.episode ?? null;
        const kodik = relay ? resolveKodikMedia(player, relayEpisode, priorBinding,
          player.currentTime > 0 ? player.episode : null, relay.receivedAt) : null;
        const nextEpisode = kodik?.awaiting || relay?.stale ? null : relayEpisode;
        const labelChanged = player.episode !== nextEpisode;
        const hidePreviousClock = ((kodik?.hideClock || relay?.stale) && (player.currentTime != null || player.playbackStarted))
          || (labelChanged && priorBinding);
        if (labelChanged || hidePreviousClock) {
          if (player === current.player) {
            await flushTabProgress(tabId, writeBinding, false);
            if (!stateMatchesLatestReceipt(tabId, current)) return;
          }
          if (hidePreviousClock) {
            Object.assign(player, {
              currentTime: null, progress: null, playing: false, paused: true,
              ended: false, watched: false, playbackStarted: false,
              lastAdvancedAt: null, resumeSession: null, localResumeSession: null, kodikRelaySince: message.observedAt,
            });
          }
        }
        if (kodik) {
          player.kodikBinding = kodik.binding;
          player.kodikAwaitingEpisode = kodik.awaiting || relay.stale;
          rememberKodikOwner(current, player, relay);
        }
        player.episode = nextEpisode;
        if (kodikFrame) player.episodeAuthoritative = false;
        player.episodeSignalKind = Number.isInteger(nextEpisode) ? 'iframe-chain' : null;
      }
    }
    for (const documentId of wrappersToRefresh) {
      chrome.tabs.sendMessage(sender.tab.id, { type: 'anireko-refresh-frame-visibility' }, { documentId }).catch(() => {});
    }
    refreshNestedFrameVisibility(current, messageContext);
    if (!await applyPendingEpisodeSignals(current, writeBinding)) return;
  }
  let updatedPlayerKey = null;
  let previousPlayer = null;
  if (message.type === 'player-progress') {
    const frameKey = sender.documentId || `frame-${sender.frameId ?? 0}`;
    const nativeKey = `${frameKey}:${message.playerInstanceId || 'video'}`;
    const resolvedFrame = frameContext(current, message.frameUrl, messageContext.documentId);
    current.players ||= {};
    // The detector only reuses a slot after its previous element disconnects.
    // Key by native document as well, so sibling frames never inherit a binding.
    const slotKey = sender.documentId && message.frameMediaSlot && `${frameKey}:${message.frameMediaSlot.id}`;
    const playerKey = slotKey || nativeKey;
    const previous = current.players[playerKey];
    const binding = kodikMediaBinding(previous);
    const mount = message.frameMediaSlot?.mount ?? 1;
    const previousMount = previous?.frameMediaSlot?.mount ?? 1;
    const generation = message.mediaGeneration;
    const kodikFrame = resolvedFrame?.kodik === true || previous?.kodikFrame === true;
    const relaySince = previous?.kodikRelaySince ?? previous?.kodikEpisodeChangedAt;
    // A close proves departure independently of whether its clock may still
    // update the slot. Exact mount and native sample order fence newer owners.
    const released = message.reason === 'player-close' && message.frameMediaSlot && message.locallyVisible === false
      && releaseKodikOwners(current, messageContext.documentId, message);
    const staleMedia = previous && (slotKey || previous.frameMediaSlot || kodikFrame) && (mount < previousMount
      || (mount === previousMount && message.playerInstanceId !== previous.playerInstanceId)
      || (mount === previousMount && Number.isSafeInteger(previous.mediaGeneration)
        && (Number.isSafeInteger(generation) ? generation < previous.mediaGeneration : kodikFrame))
      || message.observedAt < previous.observedAt || (relaySince && message.observedAt < relaySince));
    const routeRevision = !messageContext.topFrame && Number.isSafeInteger(message.frameRouteRevision)
      ? message.frameRouteRevision : null;
    if (staleMedia || (routeRevision !== null && routeRevision < (previous?.frameRouteRevision ?? 0))) {
      if (released && stateMatchesLatestReceipt(tabId, current)) {
        stateByTab[tabId] = current;
        await setSession(writeBinding, { [storageKey]: current });
      }
      return;
    }
    const dreamCast = messageContext.topFrame && isDreamCastReleaseUrl(message.frameUrl);
    if (dreamCast && (!Number.isSafeInteger(message.mediaGeneration) || message.mediaGeneration < 1
      || !Number.isSafeInteger(message.playerSequence) || message.playerSequence < 1
      || (Number.isSafeInteger(previous?.playerSequence) && message.playerSequence <= previous.playerSequence))) return;
    updatedPlayerKey = playerKey;
    previousPlayer = previous || null;
    const advanced = Number.isFinite(message.currentTime)
      && Number.isFinite(previous?.currentTime)
      && message.currentTime > previous.currentTime + 0.2;
    const frameNavigated = Boolean(previous?.frameUrl)
      && normalizedUrl(previous.frameUrl) !== normalizedUrl(message.frameUrl);
    const messageAuthoritative = message.episodeAuthoritative === true;
    const documentVoice = current.pendingVoiceByDocument?.[messageContext.documentId];
    const routeEpisode = AniRekoRecognition.episodeFromPlayerUrl(message.frameUrl);
    const frameRouteEpisode = routeRevision !== null && message.frameRouteEpisode === true
      && normalizedUrl(messageContext.documentUrl) === normalizedUrl(message.frameUrl)
      && routeEpisode === message.episode;
    const frameRoutePending = frameRouteEpisode && message.frameRoutePending === true;
    const sameNativeMedia = previous?.playerInstanceId === message.playerInstanceId && previous?.mediaGeneration === generation;
    const previousVersion = previous?.frameMediaSlot?.mediaVersion;
    const mediaVersion = message.frameMediaSlot?.mediaVersion;
    const sameLogicalMedia = mediaVersion != null && previousVersion != null
      ? mediaVersion === previousVersion : sameNativeMedia;
    // Keep the native turnover even when a hidden frame cannot yet resolve a relay.
    const unboundAfter = !binding && slotKey && !sameLogicalMedia
      && (previous?.frameMediaHadClock || previous?.kodikObservedRelay || previous?.kodikUnboundAfter)
      ? message.mediaStartedAt ?? message.observedAt : previous?.kodikUnboundAfter;
    const priorRelay = sameLogicalMedia ? previous?.kodikPriorRelay
      : previous?.kodikObservedRelay ?? previous?.kodikPriorRelay;
    const observedRelay = !binding && slotKey
      ? ((sameLogicalMedia ? previous?.kodikObservedRelay : null)
        ?? (message.readyState !== 0 && hasVideoEvidence(message) ? observeUnboundKodikRelay(current,
          { frameUrl: message.frameUrl, documentId: messageContext.documentId }, unboundAfter, priorRelay) : null))
      : null;
    const relay = kodikFrame ? kodikRelayEvidence(current, resolvedFrame, messageContext.documentId, message,
      binding ? null : unboundAfter, priorRelay) : null;
    let episodeResolution;
    if (relay) {
      episodeResolution = { episode: relay.episode, authoritative: false,
        signalKind: relay.episode === null ? null : 'iframe-chain' };
    } else if (frameRouteEpisode) {
      episodeResolution = { episode: routeEpisode, authoritative: false, signalKind: 'frame-route' };
    } else {
      episodeResolution = AniRekoTrust.resolvePlayerEpisode(message.episode, messageAuthoritative, previous, resolvedFrame?.episode, frameNavigated);
    }
    const kodik = relay ? resolveKodikMedia(message, relay.episode, binding, null, relay.receivedAt) : null;
    const kodikAwaitingEpisode = kodik?.awaiting === true || relay?.stale === true;
    // Zero after confirmed metadata can hand off ownership, but it is not
    // resumable playback and must never overwrite a previous saved position.
    const unavailableKodikClock = kodikAwaitingEpisode || kodik?.hideClock === true
      || (kodik?.binding && message.currentTime === 0);
    const sameMedia = sameNativeMedia && (!dreamCast || previous?.episode === episodeResolution.episode);
    if (previous && current.player === previous && (message.reason === 'player-close'
      || !sameMedia || frameNavigated || previous.episode !== episodeResolution.episode)) {
      await flushTabProgress(current.tabId, writeBinding, false).catch(() => {});
      if (!stateMatchesLatestReceipt(tabId, current)) return;
    }
    current.players[playerKey] = {
      ...previous,
      ...message,
      historyScope: undefined,
      frameRouteRevision: routeRevision,
      frameRouteEpisode,
      frameRoutePending,
      episode: kodikAwaitingEpisode ? null : episodeResolution.episode,
      episodeAuthoritative: episodeResolution.authoritative,
      episodeSignalKind: episodeResolution.signalKind,
      voice: documentVoice !== undefined ? documentVoice : (frameNavigated ? null : previous?.voice || null),
      frameId: sender.frameId ?? 0,
      documentId: sender.documentId || null,
      frameVisible: resolvedFrame?.visible ?? null,
      kodikFrame,
      kodikAwaitingEpisode,
      kodikBinding: kodik?.binding ?? null,
      kodikNativeReady: kodik?.nativeReady,
      kodikUnboundAfter: unboundAfter,
      kodikPriorRelay: priorRelay,
      kodikObservedRelay: observedRelay,
      frameMediaHadClock: slotKey ? message.currentTime > 0 || (sameLogicalMedia && previous?.frameMediaHadClock === true) : undefined,
      ...(unavailableKodikClock ? {
        currentTime: null, progress: null, playing: false, paused: true, ended: false, watched: false,
        resumeSession: null, localResumeSession: null,
      } : {}),
      playbackStarted: !unavailableKodikClock && !frameRoutePending
        && Boolean((sameMedia && !previous?.frameRoutePending && previous?.playbackStarted) || message.playbackStarted),
      lastAdvancedAt: sameMedia && !unavailableKodikClock && !frameRoutePending && !previous?.frameRoutePending
        ? (advanced ? message.observedAt : previous?.lastAdvancedAt || null) : null
    };
    rememberKodikOwner(current, current.players[playerKey], relay);
    const entries = Object.entries(current.players)
      .sort(([, left], [, right]) => right.observedAt - left.observedAt)
      .slice(0, 20);
    current.players = Object.fromEntries(entries);
    if (!await applyPendingEpisodeSignals(current, writeBinding)) return;
  }
  // A transient error or a match cached before completion metadata existed
  // must not freeze the mapping for the whole tab lifetime.
  const matchAge = Date.now() - (current.match?.resolvedAt || 0);
  const retryMatch = current.match?.status === 'error' && matchAge > 60_000;
  const retryCompletionMetadata = current.match?.status === 'ok'
    && current.match.completionMetadataReady !== true
    && matchAge > SEARCH_TTL_PARTIAL_MS;
  if (current.recognition?.title && (retryMatch || retryCompletionMetadata)) {
    const recognition = current.recognition;
    const usageEpoch = usageStats.epoch();
    const resolved = await resolveAnimeMatch(recognition.title, { alternativeTitles: recognition.alternativeTitles, writeBinding });
    requireLocalWrite(writeBinding);
    if (stateByTab[tabId] !== current || current.recognition !== recognition
      || (latestRecognitionByTab.has(tabId) && latestRecognitionByTab.get(tabId) !== recognition)) return;
    current.match = resolved;
    // The first answer may come only now. A page that already has one is not counted again.
    noteRecognition(tabId, current, usageEpoch);
    requireLocalWrite(writeBinding);
  }
  if (current.recognition?.title && current.sourceOrigin && !current.localSourceKey && current.match) {
    const release = localReleaseKey(current.pageUrl, current.sourceOrigin);
    if (release === null) current.localSourceKey = 'visit:' + crypto.randomUUID();
    else {
      const bytes = new TextEncoder().encode(JSON.stringify([current.sourceOrigin, release, null]));
      const recognition = current.recognition;
      const digest = await crypto.subtle.digest('SHA-256', bytes);
      requireLocalWrite(writeBinding);
      if (!current.match || current.recognition !== recognition || !stateMatchesLatestReceipt(tabId, current)) return;
      current.localSourceKey = Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
    }
  }
  if (current.localSourceKey && !confirmedAnimeMatch(current.match)
    && (!sessionInfoCache || Date.now() >= sessionInfoExpiresAt)) {
    const recognition = current.recognition;
    const match = current.match;
    const session = await currentSessionInfo(false, writeBinding);
    requireLocalWrite(writeBinding);
    if (session !== sessionInfoCache || current.match !== match || current.recognition !== recognition
      || !stateMatchesLatestReceipt(tabId, current)) return;
  }
  if (current.match?.status === 'ok' && current.match.animeId) {
    const tasteMatch = current.match;
    if (message.type === 'recognition' || current.taste?.animeId !== tasteMatch.animeId) {
      const userKey = sessionIdentityKey(await currentSessionInfo(false, writeBinding));
      requireLocalWrite(writeBinding);
      if (current.match !== tasteMatch || !stateMatchesLatestReceipt(tabId, current)) return;
      const freshTaste = await resolveTasteMatch(current.match.animeId, userKey, writeBinding);
      requireLocalWrite(writeBinding);
      if (current.match !== tasteMatch || !stateMatchesLatestReceipt(tabId, current)) return;
      current.taste = freshTaste;
    }
  } else {
    current.taste = null;
  }
  if (!stateMatchesLatestReceipt(tabId, current)) return;
  const detectedPlayer = activePlayer(current, { requireConfirmedVisibility: false });
  // Before the Kodik relay arrives (including after a same-src reload),
  // a series observation is unassigned, not a feature-length resume point.
  const kodikEpisodePending = detectedPlayer?.kodikAwaitingEpisode || (detectedPlayer?.episode == null && detectedPlayer?.frameId > 0
    && current.match?.type !== 'MOVIE' && current.match?.totalEpisodes !== 1
    && frameContext(current, detectedPlayer.frameUrl, detectedPlayer.documentId)?.kodik === true);
  const trustedPlayer = !kodikEpisodePending && detectedPlayer && AniRekoTrust.playerVisibilityConfirmed(detectedPlayer)
    ? detectedPlayer
    : null;
  const dreamCastPage = isDreamCastReleaseUrl(current.pageUrl);
  current.player = trustedPlayer || (dreamCastPage || detectedPlayer?.kodikAwaitingEpisode ? null : activePlayerHint(current));
  // Keep the visible player on screen without attributing another frame's
  // episode or voice to it while the highest-ranked candidate is unconfirmed.
  const visiblePlayer = !trustedPlayer && !kodikEpisodePending && detectedPlayer && !dreamCastPage ? activePlayer(current) : null;
  current.displayPlayer = visiblePlayer?.paused === true && visiblePlayer.playbackStarted === true
    ? visiblePlayer
    : null;
  current.voice = current.player?.voice
    || current.topVoice
    || current.recognition?.voice
    || null;
  if (updatedPlayerKey && current.player === current.players[updatedPlayerKey]) {
    await queueHistoryUpdate(current, current.player, previousPlayer, writeBinding, messageContext.historyCheckpointRevision);
    if (!stateMatchesLatestReceipt(tabId, current)) return;
    // Fire-and-forget: не блокируем очередь сообщений таба.
    const urgentSync = ['pause', 'ended', 'pagehide'].includes(message.reason)
      || Boolean(message.watched && !previousPlayer?.watched)
      || (previousPlayer?.episode != null && current.player.episode != null
        && previousPlayer.episode !== current.player.episode);
    const previousForSync = !isDreamCastReleaseUrl(current.pageUrl) || current.player.frameId > 0
      || (previousPlayer?.episode === current.player.episode
        && previousPlayer?.mediaGeneration === current.player.mediaGeneration
        && previousPlayer?.playerInstanceId === current.player.playerInstanceId
        && previousPlayer?.documentId === current.player.documentId) ? previousPlayer : null;
    maybeSyncProgress(current, urgentSync, writeBinding, current, previousForSync).catch(() => {});
  }
  // Catalog metadata refresh must not block the playback message queue.
  if (current.player?.watched && !current.player.ended && !playbackMetadataRefreshes.has(current)) {
    const refresh = refreshCompletionMetadataForPlayback(current, writeBinding).catch(() => {}).finally(() => {
      if (playbackMetadataRefreshes.get(current) === refresh) playbackMetadataRefreshes.delete(current);
    });
    playbackMetadataRefreshes.set(current, refresh);
  }
  requireLocalWrite(writeBinding);
  const now = Date.now();
  if (message.type === 'player-progress' && current.usagePress && !current.usageFound && readablePlayer(current)) {
    notePlayerFound(current, message.observedAt);
  }
  current.updatedAt = now;
  stateByTab[tabId] = current;
  if (messageContext.topFrame && current.pageUrl) refreshEarlyDetectors(tabId, current);
  // Playback inside an iframe never dispatches play on the top document.
  // A short silent preview is not the episode and leaves the hint available.
  if (watchingPlayer(trustedPlayer)) cancelPageHint(tabId, current);
  // Full-state storage write on every 5s tick was the hottest local path
  // (players + frames + probe serialize). Pure timeupdate ticks flush at most
  // every 10s; events/recognition/watched-transition flush immediately. The
  // popup reads storage, so worst case it shows progress ≤10s stale.
  const routineTick = message.type === 'player-progress'
    && message.reason === 'timeupdate'
    && Boolean(current.players[updatedPlayerKey]?.kodikAwaitingEpisode) === Boolean(previousPlayer?.kodikAwaitingEpisode)
    && !(message.watched && !previousPlayer?.watched);
  if (!routineTick || now - (tabStateFlushAt[tabId] || 0) >= 10000) {
    tabStateFlushAt[tabId] = now;
    await setSession(writeBinding, { [storageKey]: current });
  }
  maybeScheduleDiagnostic(tabId, writeBinding).catch(() => {});
  const titleCheck = checkTitleCompletion(current, writeBinding).catch(() => {});
  maybeSendResumeHint(Number(tabId), current, writeBinding, titleCheck).catch(() => {});
  // A restarted worker has not drawn this tab yet, but Chrome still shows its
  // last icon. Let the saved answer arrive first so that the check does not blink.
  if (!actionIconRenderKeyByTab.has(String(tabId))) {
    await Promise.race([titleCheck, new Promise(resolve => setTimeout(resolve, 300))]);
    if (stateByTab[tabId] !== current) return;
  }
  await Promise.all([
    updateActionIcon(sender.tab.id, current),
    updateMatchBadge(sender.tab.id, current),
  ]);
}

function isPopupSender(sender) {
  if (sender?.id !== chrome.runtime.id) return false;
  try {
    const url = new URL(sender.url || '');
    return url.protocol === 'chrome-extension:'
      && url.host === chrome.runtime.id
      && url.pathname === '/popup.html';
  } catch {
    return false;
  }
}

async function popupTabState(tabId, writeBinding = captureLocalWrite()) {
  requireLocalWrite(writeBinding);
  if (!Number.isInteger(tabId) || tabId < 1) return null;
  const memoryState = stateByTab[String(tabId)];
  if (memoryState) return stateMatchesLatestReceipt(tabId, memoryState) ? memoryState : null;
  const storageKey = `tab:${tabId}`;
  const stored = await chrome.storage.session.get(storageKey);
  requireLocalWrite(writeBinding);
  // Native/session recovery cannot replace a newer sensor publication. Admit
  // the exact persisted predecessor before sync captures its live ownership.
  if (stateByTab[String(tabId)]) {
    const live = stateByTab[String(tabId)];
    return stateMatchesLatestReceipt(tabId, live) ? live : null;
  }
  const state = stored[storageKey];
  if (!state || (state.tabId !== undefined && state.tabId !== tabId)) return null;
  if (!stateMatchesLatestReceipt(tabId, state)) return null;
  state.tabId = tabId;
  stateByTab[String(tabId)] = state;
  return state;
}

async function popupTabExists(tabId) {
  try {
    return Boolean(await chrome.tabs.get(tabId));
  } catch {
    return false;
  }
}

async function persistPopupTabState(tabId, state, writeBinding = captureLocalWrite()) {
  if (!await popupTabExists(tabId)) {
    delete stateByTab[String(tabId)];
    invalidateActionPresentation(tabId);
    await removeSession(writeBinding, `tab:${tabId}`);
    return false;
  }
  requireLocalWrite(writeBinding);
  if (!stateMatchesLatestReceipt(tabId, state)) return false;
  state.updatedAt = Date.now();
  stateByTab[String(tabId)] = state;
  await setSession(writeBinding, { [`tab:${tabId}`]: state });
  await Promise.all([
    updateActionIcon(tabId, state),
    updateMatchBadge(tabId, state),
  ]);
  return true;
}

async function popupSearchAnime(query) {
  if (!await privacyConsentAccepted()) {
    return { ok: false, status: 403, payload: { error: 'privacy_consent_required' } };
  }
  const cleaned = String(query || '').trim();
  if (cleaned.length < 2 || cleaned.length > 180) {
    return { ok: false, status: 400, payload: { error: 'invalid_query' } };
  }
  try {
    const candidates = await searchTitleCandidates(cleaned);
    const exact = candidates.filter((candidate) => lexicallyExactTitle(candidate.title, cleaned)
      || lexicallyExactTitle(candidate.subtitle, cleaned));
    const seasonAlias = exact.length === 0
      ? await resolveSeasonAliasCandidate(cleaned, candidates).catch(() => null)
      : null;
    const ordered = seasonAlias
      ? [seasonAlias, ...candidates.filter((candidate) => candidate.animeId !== seasonAlias.animeId)]
      : candidates;
    return { ok: true, status: 200, payload: { query: cleaned, candidates: ordered } };
  } catch {
    return { ok: false, status: 503, payload: { error: 'search_unavailable' } };
  }
}

async function bindPopupAnime(message, writeBinding = captureLocalWrite()) {
  const tabId = Number(message.tabId);
  const animeId = Number(message.animeId);
  const query = String(message.query || '').trim();
  if (!Number.isInteger(tabId) || tabId < 1 || !Number.isInteger(animeId) || animeId < 1
    || query.length < 2 || query.length > 180) {
    return { ok: false, status: 400, payload: { error: 'invalid_binding' } };
  }
  const state = await popupTabState(tabId, writeBinding);
  const recognizedTitle = String(state?.recognition?.title || '').trim();
  const wanted = titleSearchKey(recognizedTitle);
  // The popup names the page it showed: the tab may have moved on since.
  if (!state || !wanted || (message.title !== undefined && titleSearchKey(message.title) !== wanted)
    || (message.pageUrl !== undefined && message.pageUrl !== state.pageUrl)) {
    return { ok: false, status: 409, payload: { error: 'recognition_state_changed' } };
  }
  const pageUrl = state.pageUrl;
  const page = { documentId: state.topDocumentId, documentToken: state.navigationToken };
  // Offered candidates may come from an alternative page title, so searching
  // the main title again cannot be required to confirm them. Late aliases may clear the match.
  let candidate = state.match?.status === 'ambiguous' && titleSearchKey(state.match.query) === wanted
    ? state.match.candidates?.find((item) => item.animeId === animeId)
    : null;
  if (!await privacyConsentAccepted()) {
    return { ok: false, status: 403, payload: { error: 'privacy_consent_required' } };
  }
  if (!await popupTabExists(tabId)) {
    return { ok: false, status: 404, payload: { error: 'tab_not_found' } };
  }
  if (!candidate) {
    try {
      candidate = (await searchTitleCandidates(query))
        .find((item) => item.animeId === animeId);
      // Late aliases restart matching; join it instead of failing the choice.
      candidate ||= (await resolveAnimeMatch(recognizedTitle, {
        alternativeTitles: state.recognition?.alternativeTitles, writeBinding,
      })).candidates?.find((item) => item.animeId === animeId);
    } catch {
      return { ok: false, status: 503, payload: { error: 'search_unavailable' } };
    }
  }
  if (!candidate) {
    return { ok: false, status: 409, payload: { error: 'candidate_not_confirmed' } };
  }
  if (!await popupTabExists(tabId)) {
    return { ok: false, status: 404, payload: { error: 'tab_not_found' } };
  }
  // The tab can move to another page or title during any await; the choice
  // belongs only to the one it was made for.
  const pageChanged = () => {
    const latest = latestRecognitionByTab.get(String(tabId));
    // Late alternative titles on the same page must not cancel the choice.
    const receipt = latestTopDocumentByTab.get(String(tabId));
    return state.pageUrl !== pageUrl || (receipt && !sameTopDocument(receipt, page, pageUrl))
      || titleSearchKey(state.recognition?.title) !== wanted
      || Boolean(latest && (latest.url !== pageUrl || titleSearchKey(latest.title) !== wanted));
  };
  const changed = { ok: false, status: 409, payload: { error: 'recognition_state_changed' } };
  if (pageChanged()) return changed;
  await saveManualMatchBinding(wanted, candidate, undefined, writeBinding);
  requireLocalWrite(writeBinding);
  if (pageChanged()) return changed;
  state.match = {
    status: 'ok',
    query: recognizedTitle,
    ...candidate,
    exact: false,
    manual: true,
    resolvedAt: Date.now(),
  };
  usageStats.choice(usagePage(state)).catch(() => {});
  const userKey = sessionIdentityKey(await currentSessionInfo(false, writeBinding));
  const freshTaste = await resolveTasteMatch(candidate.animeId, userKey, writeBinding);
  requireLocalWrite(writeBinding);
  if (pageChanged()) return changed;
  state.taste = freshTaste;
  const tabExists = await popupTabExists(tabId);
  if (pageChanged()) return changed;
  if (state.localSourceKey) {
    historyQueue = historyQueue.catch(() => {}).then(async () => {
      const history = await loadHistory(writeBinding);
      requireLocalWrite(writeBinding);
      if (pageChanged() || state.match?.animeId !== candidate.animeId || Date.now() >= sessionInfoExpiresAt) return;
      const bucket = history.unbound?.[localHistoryOwner()];
      if (!bucket) return;
      bindLocalDays(bucket, state.localSourceKey, candidate.animeId);
      historyNeedsCheckpoint = true;
      await flushHistory('bind', false, writeBinding);
    });
    await historyQueue;
    if (pageChanged()) return changed;
  }
  if (tabExists) {
    await syncCurrentOrHistoryFromPopup(state, { confirmLegacyHistory: true }, writeBinding);
  }
  await persistPopupTabState(tabId, state, writeBinding);
  return { ok: true, status: 200, payload: { match: state.match } };
}

async function unbindPopupAnime(message, writeBinding = captureLocalWrite()) {
  const tabId = Number(message.tabId);
  const state = await popupTabState(tabId, writeBinding);
  const recognizedTitle = String(state?.recognition?.title || '').trim();
  const wanted = titleSearchKey(recognizedTitle);
  if (!state || !wanted) {
    return { ok: false, status: 409, payload: { error: 'recognition_state_changed' } };
  }
  if (!await privacyConsentAccepted()) {
    return { ok: false, status: 403, payload: { error: 'privacy_consent_required' } };
  }
  if (!await popupTabExists(tabId)) {
    return { ok: false, status: 404, payload: { error: 'tab_not_found' } };
  }
  await removeManualMatchBinding(wanted, writeBinding);
  usageStats.reject(usagePage(state)).catch(() => {});
  const recognition = state.recognition;
  const refreshed = await resolveAnimeMatch(recognizedTitle, {
    forceRefresh: true, alternativeTitles: recognition?.alternativeTitles, writeBinding,
  });
  requireLocalWrite(writeBinding);
  if (state.recognition !== recognition
    || (latestRecognitionByTab.has(String(tabId)) && latestRecognitionByTab.get(String(tabId)) !== recognition)) {
    return { ok: false, status: 409, payload: { error: 'recognition_state_changed' } };
  }
  state.match = refreshed;
  state.taste = confirmedAnimeMatch(state.match)
    ? await resolveTasteMatch(state.match.animeId, sessionIdentityKey(await currentSessionInfo(false, writeBinding)), writeBinding)
    : null;
  await persistPopupTabState(tabId, state, writeBinding);
  return { ok: true, status: 200, payload: { match: state.match } };
}

async function syncPopupCurrent(message, writeBinding = captureLocalWrite(), checkedStoredIds, blockSavedHistory) {
  const tabId = Number(message.tabId);
  const expectedUserId = Number(message.expectedUserId);
  const state = await popupTabState(tabId, writeBinding);
  if (!state) return { ok: false, status: 404, payload: { error: 'tab_state_not_found' } };
  if (!await popupTabExists(tabId)) {
    return { ok: false, status: 404, payload: { error: 'tab_not_found' } };
  }
  if (!confirmedAnimeMatch(state.match)) {
    return { ok: false, status: 409, payload: { error: 'anime_match_required' } };
  }
  const syncAccount = await activeSyncAccount(writeBinding);
  if (!syncAccount || syncAccount.userId !== expectedUserId) {
    return { ok: false, status: 409, payload: { error: 'sync_account_mismatch' } };
  }
  const savedHistoryBlocked = blockSavedHistory ?? (await legacyProgressMarker(expectedUserId, writeBinding)).blocked;
  const progressAt = Number(state.progressSync?.at || 0);
  const syncOutcome = await syncCurrentOrHistoryFromPopup(state, {
    confirmLegacyHistory: message.confirmLegacyHistory === true,
    skipSavedHistory: savedHistoryBlocked || checkedStoredIds?.has(Number(state.match.animeId)),
  }, writeBinding);
  await persistPopupTabState(tabId, state, writeBinding);
  return {
    ok: true,
    status: 200,
    payload: {
      progressSynced: Number(state.progressSync?.at || 0) > progressAt,
      statusSynced: false,
      writeFailed: syncOutcome.writeFailed,
      historyReadFailed: syncOutcome.historyReadFailed === true,
      ...(syncOutcome.writeStatus !== undefined && { writeStatus: syncOutcome.writeStatus }),
      confirmationRequired: syncOutcome.confirmationRequired === true,
      animeTitle: syncOutcome.animeTitle || null,
    },
  };
}

function collectProgressImport(history, now) {
  const latest = new Map();
  for (const record of Object.values(history.records || {})) {
    const point = AniRekoActivity.resumePoint(record);
    if (!point) continue;
    const { animeId, title } = record;
    const { episode, lastWatchedAt, voice } = point;
    const position = Math.round(point.position);
    const duration = Math.round(point.duration);
    if (!Number.isSafeInteger(animeId) || animeId < 1 || animeId > 2147483647
      || (episode != null && (!Number.isInteger(episode) || episode < 1 || episode > 5000))
      || !Number.isInteger(position) || !Number.isInteger(duration) || position < 1 || position > duration
      || duration < 300 || duration > 259200 || !Number.isSafeInteger(lastWatchedAt)
      || lastWatchedAt < 1577836800000 || lastWatchedAt > now || !(record.watchedSeconds >= 60)
      || (latest.get(animeId)?.position.observed_at_ms ?? 0) >= lastWatchedAt) continue;
    latest.set(animeId, { title: String(title || '').slice(0, 200),
      position: { anime_id: animeId, episode: episode ?? null, position_sec: position,
        duration_sec: duration, voice: String(voice || '').slice(0, 100), observed_at_ms: lastWatchedAt } });
  }
  return [...latest.values()].sort((left, right) =>
    right.position.observed_at_ms - left.position.observed_at_ms);
}

let localProgressSync = null;
const LEGACY_PROGRESS_SYNC_KEY = 'legacy-progress-sync-v1';

async function legacyProgressMarker(userId, binding) {
  const local = await chrome.storage.local.get(null);
  requireLocalWrite(binding);
  const previous = local[LEGACY_PROGRESS_SYNC_KEY];
  // Browser history has no account owner. Older global and per-account markers
  // can only prove that migration already took place, so never export it again.
  const scopedMarker = Object.entries(local).some(([key, value]) =>
    key.startsWith(`${LEGACY_PROGRESS_SYNC_KEY}:`) && Array.isArray(value?.animeIds));
  const unusable = previous && (previous.userId !== userId
    || (previous.complete !== true && !Array.isArray(previous.pendingPositions)));
  return { previous, blocked: scopedMarker || Boolean(unusable) };
}

let legacyProgressClaim = Promise.resolve();
function claimLegacyProgress(userId, binding, allowEmpty = false) {
  // A confirmation and a bulk import may overlap across account epochs.
  // Both consult the durable marker after the preceding claim has settled.
  const claim = legacyProgressClaim.then(async () => {
    const marker = await legacyProgressMarker(userId, binding);
    if (marker.previous || marker.blocked) return marker;
    const pendingPositions = collectProgressImport(await loadHistory(binding), Date.now())
      .map(row => row.position);
    if (!pendingPositions.length && !allowEmpty) return marker;
    const previous = { userId, complete: pendingPositions.length === 0, animeIds: [],
      ...(pendingPositions.length && { pendingPositions }) };
    await setLocal(binding, { [LEGACY_PROGRESS_SYNC_KEY]: previous });
    requireLocalWrite(binding);
    return { previous, blocked: false };
  });
  legacyProgressClaim = claim.catch(() => {});
  return claim;
}

async function syncStoredPositions(expectedUserId, binding) {
  const account = await activeSyncAccount(binding);
  if (!account || account.userId !== expectedUserId || !localWriteCurrent(binding)) return null;
  const { previous, blocked } = await claimLegacyProgress(account.userId, binding);
  const completedIds = new Set(previous?.animeIds || []);
  const outcome = { imported: false, failed: false, blockSavedHistory: blocked, animeIds: new Set(completedIds) };
  if (blocked || !previous || previous.complete) return outcome;

  const positions = previous.pendingPositions;
  const pending = new Map(positions.map(position => [position.anime_id, position]));
  for (const animeId of pending.keys()) outcome.animeIds.add(animeId);
  const checkpoint = () => setLocal(binding, { [LEGACY_PROGRESS_SYNC_KEY]: {
    userId: account.userId, complete: pending.size === 0, animeIds: [...completedIds],
    ...(pending.size && { pendingPositions: [...pending.values()] }),
  } });
  const request = async (operation, rows) => {
    requireLocalWrite(binding);
    const response = await apiClient.request('progress-import', {
      expectedUserId: account.userId, operation, positions: rows,
    });
    requireLocalWrite(binding);
    const results = response.payload?.positions;
    if (!response.ok || response.payload.user_id !== account.userId || !Array.isArray(results)
      || results.length !== rows.length || !results.every((row, i) => row.anime_id === rows[i].anime_id)) {
      throw new Error('progress_import_unavailable');
    }
    return results;
  };
  try {
    // Keep the original account's pending positions even as local history changes.
    if (!positions.length) await checkpoint();
    for (let index = 0; index < positions.length; index += 50) {
      const batch = positions.slice(index, index + 50);
      const checked = await request('preview', batch.map(({ anime_id, observed_at_ms }) => ({ anime_id, observed_at_ms })));
      const ready = batch.flatMap((position, i) => checked[i].result === 'ready'
        ? [{ ...position, server_revision: checked[i].server_revision ?? null }] : []);
      const applied = ready.length ? await request('apply', ready) : [];
      outcome.imported ||= applied.some(row => row.result === 'imported');
      for (const row of [...checked.filter(row => row.result !== 'ready'), ...applied]) {
        if (row.result === 'busy') continue;
        pending.delete(row.anime_id);
        completedIds.add(row.anime_id);
      }
      await checkpoint();
    }
    outcome.failed = pending.size > 0;
  } catch {
    outcome.failed = true;
  }
  return outcome;
}

async function syncPopupPositions(message, binding) {
  if (localProgressSync) return { ok: false, status: 409 };
  localProgressSync = (async () => {
    const stored = await syncStoredPositions(Number(message.expectedUserId), binding)
      .catch(() => ({ imported: false, failed: true, blockSavedHistory: true }));
    requireLocalWrite(binding);
    const current = await syncPopupCurrent(message, binding, stored?.animeIds, stored?.blockSavedHistory);
    if (!stored?.imported && !stored?.failed) return current;
    return { ...current, payload: { ...current.payload, legacyImport: {
      imported: stored.imported, failed: stored.failed,
    } } };
  })();
  try { return await localProgressSync; } finally { localProgressSync = null; }
}

async function handlePopupRequest(message, writeBinding = captureLocalWrite()) {
  if (message?.expectedRevision !== undefined && message.expectedRevision !== localWriteRevision) {
    return { ok: false, status: 409, payload: { error: 'write_binding_changed' } };
  }
  switch (message?.type) {
    case 'popup-runtime-info':
      recoverPendingWatch(writeBinding);
      return {
        ok: true,
        status: 200,
        payload: { siteBase: apiClient.base, testMode: AniRekoRuntimeConfig.testMode === true,
          localWriteRevision },
      };
    case 'popup-session-info': {
      const session = await currentSessionInfo(false, writeBinding,
        message.localHistory === true ? SESSION_INFO_TTL_MS : POPUP_SESSION_TTL_MS);
      // The read itself may observe an account transition. Pair exactly this
      // rendered account with a fresh capability, never rebind an old command.
      if (sessionInfoCache !== session) throw new Error('write_binding_changed');
      const freshBinding = captureLocalWrite();
      requireLocalWrite(freshBinding);
      return { ...session, payload: { ...(session.payload || {}),
        ...(offlineOwner ? { offlineOwner } : {}), localWriteRevision: freshBinding.revision } };
    }
    case 'popup-search-anime':
      return popupSearchAnime(message.query);
    case 'popup-bind-anime':
      return bindPopupAnime(message, writeBinding);
    case 'popup-unbind-anime':
      return unbindPopupAnime(message, writeBinding);
    case 'popup-watch-save-status': {
      const state = stateByTab[String(message.tabId)];
      const animeId = state?.match?.animeId;
      if (!confirmedAnimeMatch(state?.match) || animeId !== message.animeId) return null;
      const event = captureProgressEvent(state);
      const journalKey = AniRekoWatchCommandJournal.key;
      const [local, session] = await Promise.all([
        chrome.storage.local.get(['auto-mark', SYNC_ACCOUNT_KEY, WATCH_RECOVERY_KEY, WATCH_PARKED_KEY, journalKey]),
        chrome.storage.session.get(POPUP_SESSION_KEY),
      ]);
      const userId = local[SYNC_ACCOUNT_KEY]?.id;
      if (!watchDocumentCurrent(event, writeBinding) || !stateMatchesLatestReceipt(event.tabId, state)
        || !await privacyConsentAccepted() || local['auto-mark'] !== true
        || !Number.isSafeInteger(userId) || userId < 1 || userId !== message.expectedUserId
        || session[POPUP_SESSION_KEY]?.user?.id !== userId
        || !watchDocumentCurrent(event, writeBinding)) return null;
      const rejection = local[WATCH_RECOVERY_KEY];
      const pending = local[journalKey]?.request;
      const permanentlyRejected = (request, pacing) => request?.expected_user_id === userId
        && pacing?.commandId === request.command_id && pacing.manualRejected === true;
      const commandRejected = permanentlyRejected(pending, rejection)
        || Object.values(local[WATCH_PARKED_KEY] || {}).some(lane => permanentlyRejected(lane.record.request, lane.recovery));
      return { unsaved: commandRejected };
    }
    case 'popup-sync-current': {
      const identityBefore = sessionIdentityKey(sessionInfoCache);
      const session = await currentSessionInfo(true, writeBinding);
      const userId = Number(message.expectedUserId);
      if (!session.ok) return { ok: false, status: session.status };
      const signedInId = Number(session.payload?.user?.id);
      if (!session.payload?.success || !(signedInId > 0)) return { ok: false, status: 401 };
      if (signedInId !== userId) return { ok: false, status: 409, payload: { error: 'account_changed' } };
      if (!localWriteCurrent(writeBinding) && identityBefore === 'guest'
        && sessionIdentityKey(session) === `user:${userId}`) writeBinding = captureLocalWrite();
      requireLocalWrite(writeBinding);
      const state = stateByTab[String(message.tabId)];
      const animeId = state?.match?.animeId;
      const key = Number.isSafeInteger(userId) && Number.isSafeInteger(animeId)
        ? popupHistoryKey(userId, animeId) : null;
      const before = key ? (await chrome.storage.local.get(key))[key]?.fetchedAt : null;
      const local = await chrome.storage.local.get([WATCH_RECOVERY_KEY, WATCH_PARKED_KEY, AniRekoWatchCommandJournal.key]);
      const active = local[AniRekoWatchCommandJournal.key]?.request;
      const parked = Object.values(local[WATCH_PARKED_KEY] || {}).find(lane =>
        lane.record.request.expected_user_id === userId && lane.record.request.anime_id === animeId);
      const pending = active && (active.expected_user_id !== userId || active.anime_id === animeId)
        ? active : parked?.record.request;
      const rejected = pending === active ? local[WATCH_RECOVERY_KEY] : parked?.recovery;
      const retry = pending && (pending.expected_user_id !== userId
        || (rejected?.rejected && rejected.commandId === pending.command_id))
        && (await activeSyncAccount(writeBinding))?.userId === userId
        && state && confirmedAnimeMatch(state.match)
        && await verifyWatchDocument(captureProgressEvent(state), writeBinding);
      const result = retry ? await retryWatchCommand(writeBinding, pending.command_id, true)
        : await (message.confirmLegacyHistory === true || message.retryRejected === true
          ? syncPopupCurrent(message, writeBinding) : syncPopupPositions(message, writeBinding));
      const after = key ? (await chrome.storage.local.get(key))[key]?.fetchedAt : null;
      requireLocalWrite(writeBinding);
      if (retry && result.ok) {
        watchRecoveryCheckAt = 0;
        recoverPendingWatch(writeBinding);
      }
      return { ...result, payload: { ...result.payload, localWriteRevision: writeBinding.revision,
        historyRefreshed: after != null && after !== before } };
    }
    case 'popup-watch-history': {
      if (message.expectedRevision !== localWriteRevision || !Number.isInteger(message.tabId)) {
        return { ok: false, status: 409, payload: { error: 'write_binding_changed' } };
      }
      // Read only live sensor state: persisted state is not a document capability.
      const state = stateByTab[String(message.tabId)];
      if (!state || !confirmedAnimeMatch(state.match) || !state.topDocumentId || !state.navigationToken) {
        return { ok: false, status: 409, payload: { error: 'current_document_required' } };
      }
      const event = captureProgressEvent(state);
      const syncAccount = await activeSyncAccount(writeBinding, false, POPUP_SESSION_TTL_MS);
      if (!syncAccount || !watchDocumentCurrent(event, writeBinding)) {
        return { ok: false, status: 409, payload: { error: 'sync_account_mismatch' } };
      }
      const journalKey = AniRekoWatchCommandJournal.key;
      const saved = (await chrome.storage.local.get(journalKey))[journalKey];
      const userId = syncAccount.userId;
      const animeId = event.match.animeId;
      // Reload may invalidate the media journal after its POST was acknowledged.
      // Retire that receipt before publishing the replacement document's view.
      if (!watchProgressRefreshFlight && saved?.acknowledged === true && saved.request?.command === 'progress'
        && saved.request.expected_user_id === userId && saved.request.anime_id === animeId) {
        watchProgressRefreshFlight = { userId, animeId, revision: writeBinding.revision,
          pending: refreshAcknowledgedWatchProgress(writeBinding, userId, animeId, saved.request.command_id)
            .finally(() => { watchProgressRefreshFlight = null; }) };
      }
      const flight = watchProgressRefreshFlight;
      const refreshed = flight?.userId === userId && flight.animeId === animeId && flight.revision === writeBinding.revision
        ? await flight.pending : null;
      if (refreshed?.[HISTORY_AUTH_DENIED]) return historyAuthDenialReply(refreshed[HISTORY_AUTH_DENIED]);
      if (refreshed?.status) {
        if (!watchDocumentCurrent(event, writeBinding)) throw new Error('current_document_required');
        return { ok: false, status: refreshed.status, payload: { pending: true, retryAfterMs: refreshed.retryAfterMs } };
      }
      const key = popupHistoryKey(userId, animeId);
      const savedView = (await chrome.storage.local.get(key))[key];
      const receiptSnapshot = refreshed?.generation === watchControllerGeneration ? refreshed.snapshot : null;
      let snapshot = receiptSnapshot;
      if (!snapshot && savedView?.snapshot?.readiness === 'ready'
        && validWatchHistorySnapshot(savedView.snapshot, userId, animeId)) {
        snapshot = savedView.snapshot;
      }
      if ((message.refresh === true && !receiptSnapshot) || !snapshot) {
        snapshot = await readWatchHistory(event, writeBinding, userId, true, true, true);
        if (snapshot?.[HISTORY_AUTH_DENIED]) {
          return historyAuthDenialReply(snapshot[HISTORY_AUTH_DENIED]);
        }
      } else if (!receiptSnapshot && (!Number.isFinite(savedView?.fetchedAt) || savedView.fetchedAt > Date.now()
        || Date.now() - savedView.fetchedAt >= POPUP_HISTORY_TTL_MS)) {
        readWatchHistory(event, writeBinding, userId, true, true).catch(() => {});
      }
      if (!snapshot) {
        const cache = (await chrome.storage.local.get(RESUME_BULK_KEY))[RESUME_BULK_KEY];
        const sameAccount = await bulkAccountCurrent(userId, writeBinding);
        if (!watchDocumentCurrent(event, writeBinding)) throw new Error('current_document_required');
        return { ok: false, status: 503, payload: { error: 'history_unavailable',
          cachedResumeProgress: sameAccount ? AniRekoActivity.cachedResumeProgress(cache, userId, animeId) : null } };
      }
      const projection = await loadWatchController(event, writeBinding, userId, snapshot);
      const storedPending = await chrome.storage.local.get([journalKey, WATCH_PARKED_KEY, RESUME_BULK_KEY]);
      const applicable = storedPending[journalKey];
      const sameLane = watchLane(applicable?.request) === String(syncAccount.userId) + ':' + snapshot.effective_anime_id;
      if (!watchDocumentCurrent(event, writeBinding)) throw new Error('current_document_required');
      let pendingIntent = null;
      let settlementCapabilityId = null;
      if (applicable && (sameLane || applicable.request.expected_user_id !== syncAccount.userId)) {
        const journal = createWatchJournal(writeBinding);
        try {
          const pending = await journal.pending();
          if (pending) {
            const capability = Object.freeze({ id: crypto.randomUUID(), commandId: pending.request.command_id,
              userId: syncAccount.userId, generation: watchControllerGeneration, revision: writeBinding.revision });
            watchSettlementCapability = capability;
            settlementCapabilityId = capability.id;
          }
          if (pending?.request.expected_user_id === syncAccount.userId) {
            pendingIntent = { animeId: pending.request.anime_id,
              action: pending.request.command || 'reconcile', commandId: pending.request.command_id };
          }
        } finally { watchCycleJournals.delete(journal); }
      }
      if (!watchDocumentCurrent(event, writeBinding)) throw new Error('current_document_required');
      recoverPendingWatch(writeBinding);
      return { ok: true, status: 200, payload: { ...projection,
        pending: watchProjectionPending(storedPending, userId, snapshot), pendingIntent, settlementCapabilityId,
        cachedResumeProgress: AniRekoActivity.cachedResumeProgress(storedPending[RESUME_BULK_KEY], userId, animeId) } };
    }
    case 'popup-watch-command':
      if (message.expectedRevision !== localWriteRevision || typeof message.capabilityId !== 'string') {
        throw new Error('history_capability_changed');
      }
      return executeWatchCapability(message.capabilityId, writeBinding, message.choiceCycleIds);
    case 'popup-watch-retry':
      if (message.expectedRevision !== localWriteRevision) throw new Error('write_binding_changed');
      return retryWatchCommand(writeBinding, message.commandId);
    case 'popup-watch-settle':
      if (message.expectedRevision !== localWriteRevision || typeof message.capabilityId !== 'string') {
        throw new Error('write_binding_changed');
      }
      return settleWatchCommand(writeBinding, message.capabilityId);
    case 'popup-progress-all': {
      return requestBulkProgress(message, writeBinding);
    }
    case 'popup-update-preferences': {
      if (message.expectedRevision !== localWriteRevision) {
        return { ok: false, status: 409, payload: { error: 'write_binding_changed' } };
      }
      let items;
      let clearResume = false;
      switch (message.operation) {
        case 'accept-consent': {
          if (typeof message.diagnostics !== 'boolean') return { ok: false, status: 400, payload: null };
          const fresh = await firstTimeHere();
          requireLocalWrite(writeBinding);
          items = { [PRIVACY_CONSENT_KEY]: { version: PRIVACY_CONSENT_VERSION,
            acceptedAt: Date.now(), diagnostics: message.diagnostics },
            [START_SCREEN_KEY]: { version: START_SCREEN_VERSION, acceptedAt: Date.now(), fresh } };
          break;
        }
        case 'decline-consent': {
          const fresh = await firstTimeHere();
          requireLocalWrite(writeBinding);
          items = { [PRIVACY_CONSENT_KEY]: { version: PRIVACY_CONSENT_VERSION, declinedAt: Date.now() },
            [START_SCREEN_KEY]: { version: START_SCREEN_VERSION, fresh } };
          break;
        }
        case 'set-diagnostics': {
          if (typeof message.diagnostics !== 'boolean') return { ok: false, status: 400, payload: null };
          const stored = await chrome.storage.local.get([PRIVACY_CONSENT_KEY, START_SCREEN_KEY]);
          requireLocalWrite(writeBinding);
          const consent = stored[PRIVACY_CONSENT_KEY];
          if (consent?.version !== PRIVACY_CONSENT_VERSION || !Number.isFinite(consent.acceptedAt)
            || Object.hasOwn(consent, 'declinedAt')) {
            return { ok: false, status: 409, payload: { error: 'privacy_consent_required' } };
          }
          items = { [PRIVACY_CONSENT_KEY]: { ...consent, diagnostics: message.diagnostics } };
          // Turning the switch on is the same answer as the button of the first screen.
          if (message.diagnostics && !Number.isFinite(stored[START_SCREEN_KEY]?.acceptedAt)) {
            items[START_SCREEN_KEY] = { ...stored[START_SCREEN_KEY], version: START_SCREEN_VERSION, acceptedAt: Date.now() };
          }
          break;
        }
        case 'disable-sync':
          items = { 'auto-mark': false };
          break;
        case 'enable-sync': {
          const session = await currentSessionInfo(true, writeBinding);
          requireLocalWrite(writeBinding);
          const user = session?.payload?.user;
          if (!await privacyConsentAccepted() || !session.ok || !session.payload?.success
            || !Number.isSafeInteger(user?.id) || user.id !== message.expectedUserId) {
            return { ok: false, status: 409, payload: { error: 'sync_account_mismatch' } };
          }
          items = { 'auto-mark': true, [SYNC_ACCOUNT_KEY]: { id: user.id, name: String(user.name || '') } };
          clearResume = true;
          break;
        }
        case 'start-screen-shown':
          await setLocal(writeBinding, { [START_SCREEN_KEY]: { version: START_SCREEN_VERSION } });
          return { ok: true, status: 200, payload: { localWriteRevision } };
        case 'set-resume-hint':
          if (typeof message.enabled !== 'boolean') return { ok: false, status: 400, payload: null };
          await setLocal(writeBinding, { [RESUME_HINT_PREF_KEY]: message.enabled });
          if (!message.enabled) {
            const stored = await chrome.storage.session.get(null);
            for (const [id, state] of Object.entries(stateByTab)) cancelPageHint(id, state);
            for (const [key, state] of Object.entries(stored)) {
              if (/^tab:\d+$/u.test(key) && !stateByTab[key.slice(4)]) cancelPageHint(key.slice(4), state);
            }
          }
          return { ok: true, status: 200, payload: { localWriteRevision } };
        case 'set-list-marks':
          if (typeof message.enabled !== 'boolean') return { ok: false, status: 400, payload: null };
          await setLocal(writeBinding, { [AniRekoListMarks.PREF_KEY]: message.enabled });
          return { ok: true, status: 200, payload: { localWriteRevision } };
        case 'mark-resume-sync':
          if ((await activeSyncAccount(writeBinding))?.userId !== message.expectedUserId) {
            return { ok: false, status: 409, payload: { error: 'sync_account_mismatch' } };
          }
          if (!Number.isSafeInteger(message.animeId) || message.animeId < 1) {
            return { ok: false, status: 400, payload: { error: 'anime_match_required' } };
          }
          await setLocal(writeBinding, { [`popup-sync-at:${message.expectedUserId}:${message.animeId}`]: Date.now() });
          return { ok: true, status: 200, payload: { localWriteRevision } };
        default:
          return { ok: false, status: 400, payload: { error: 'request_not_allowed' } };
      }
      const control = operation => () => {
        requireLocalWrite(writeBinding);
        return exclusiveLocalControl(operation);
      };
      const applied = control(async () => {
        await chrome.storage.local.set(items);
        if (Object.hasOwn(items, 'auto-mark')) {
          const keys = Object.keys(await chrome.storage.session.get(null))
            .filter(key => key.startsWith('watch-replay-progress-v1') || key === 'watch-confirmed-progress-v1' || key.startsWith('tab-close-progress:'));
          if (keys.length) await chrome.storage.session.remove(keys);
        }
        if (clearResume) await chrome.storage.local.remove('resume-sync-at');
        // A read already in flight belongs to the old write binding.
        sessionInfoInFlight = null;
        // Preference changes rotate write authority without changing who is signed in.
        if (message.operation === 'accept-consent' || message.operation === 'decline-consent') {
          await chrome.storage.session.remove(POPUP_SESSION_KEY);
          sessionInfoCache = null;
          offlineOwner = offlineHistory = null;
          sessionInfoExpiresAt = 0;
        }
        if (message.operation === 'decline-consent') await stopOpenTabs();
      });
      await (Object.hasOwn(items, PRIVACY_CONSENT_KEY) ? usageStats.change(applied) : applied());
      if (message.operation === 'disable-sync') {
        dismissForeignResumeHints('guest', captureLocalWrite(), sessionIdentityKey(sessionInfoCache));
      }
      if (message.operation === 'disable-sync' || message.operation === 'decline-consent') {
        titleCompletions = new WeakMap();
        refreshActionIcons();
      }
      return { ok: true, status: 200, payload: { localWriteRevision } };
    }
    case 'popup-report-page':
      return sendPageReport(Number(message.tabId), message.kind, writeBinding,
        { pageUrl: message.pageUrl ?? null, title: message.title ?? null });
    case 'popup-delete-local-data': {
      await usageStats.change(() => exclusiveLocalControl(async () => {
      latestDreamCastReceiptByTab.clear();
      await stopOpenTabs();
      await chrome.storage.session.clear();
      await chrome.storage.local.clear();
      titleCompletions = new WeakMap();
      historyCache = null;
      historyNeedsCheckpoint = false;
      historyLastFlushAt = 0;
      pageReportsSent.clear();
      searchInFlight.clear();
      tasteCache.clear();
      tasteInFlight.clear();
      sessionInfoCache = null;
      offlineOwner = offlineHistory = null;
      sessionInfoExpiresAt = 0;
      sessionInfoInFlight = null;
      }));
      return { ok: true, status: 200, payload: null };
    }
    default:
      return { ok: false, status: 400, payload: { error: 'request_not_allowed' } };
  }
}

function sameTopDocument(receipt, context, url) {
  return receipt.documentId === context.documentId
    && receipt.documentToken === context.documentToken && receipt.url === url;
}

// Leaving and coming back inside one document ends with the same address and
// token. Only the later opening time tells the two visits apart.
function pageReopened(tabId, state) {
  const opened = latestTopDocumentByTab.get(String(tabId))?.message;
  return opened?.type === 'page-observed' && opened.observedAt > state.pageNavigationAt;
}
function stateMatchesLatestReceipt(tabId, state) {
  const receipt = latestTopDocumentByTab.get(String(tabId));
  if (receipt && !sameTopDocument(receipt,
    { documentId: state.topDocumentId, documentToken: state.navigationToken }, state.pageUrl)) return false;
  const recognition = latestRecognitionByTab.get(String(tabId));
  return !recognition || (recognition.url === state.recognition?.url
    && recognitionSearchIdentity(recognition.title, recognition.alternativeTitles)
      === recognitionSearchIdentity(state.recognition?.title, state.recognition?.alternativeTitles));
}

function captureRecognitionReceipt(message, sender, messageContext) {
  const tabId = String(sender.tab.id);
  const current = stateByTab[tabId];
  const receipt = latestTopDocumentByTab.get(tabId);
  if (messageContext.topFrame && message.type === 'page-observed') {
    // Old navigation arrivals cannot roll a newer native document back. The
    // detector's observation time orders navigation, not same-document titles.
    const navigationAt = receipt?.message.observedAt || current?.pageNavigationAt || 0;
    if (message.observedAt < navigationAt) return false;
    latestTopDocumentByTab.set(tabId, { ...messageContext, url: message.url, message });
    if (current && (current.topDocumentId !== messageContext.documentId
      || current.navigationToken !== messageContext.documentToken || current.pageUrl !== message.url)) {
      latestRecognitionByTab.delete(tabId);
      delete current.localSourceKey;
      current.match = null;
      invalidateWatchController();
      invalidateActionPresentation(Number(tabId));
    }
  }
  if (message.type === 'recognition') {
    const top = receipt || (current?.navigationToken ? {
      documentId: current.topDocumentId, documentToken: current.navigationToken, url: current.pageUrl,
    } : null);
    if (top && !sameTopDocument(top, messageContext, message.url)) {
      // Same native document may change its hash/SPA URL without page-observed.
      // A different native document still requires a navigation receipt first.
      if (top.documentId !== messageContext.documentId || top.documentToken !== messageContext.documentToken
        || message.observedAt < (receipt?.message.observedAt || current?.pageNavigationAt || 0)) return false;
      latestTopDocumentByTab.set(tabId, { ...messageContext, url: message.url, message });
    }
    const known = current?.documents?.[messageContext.documentId];
    if (known && known.token !== messageContext.documentToken) return false;
    if (current?.topDocumentId === messageContext.documentId && current.navigationToken
      && current.navigationToken !== messageContext.documentToken) return false;
    latestRecognitionByTab.set(tabId, message);
    if (!receipt) latestTopDocumentByTab.set(tabId, { ...messageContext, url: message.url, message });
    // Revoke old mapping immediately, before the serialized queue finishes a
    // delayed old tuple. Subsequent player writes cannot use that mapping.
    if (current?.recognition && (current.recognition.url !== message.url
      || recognitionSearchIdentity(current.recognition.title, current.recognition.alternativeTitles)
        !== recognitionSearchIdentity(message.title, message.alternativeTitles))) {
      delete current.localSourceKey;
      current.match = null;
      invalidateWatchController();
      invalidateActionPresentation(Number(tabId));
    }
  }
  return true;
}

function queueSensorMessage(message, sender, messageContext, writeBinding = captureLocalWrite(), receiptCaptured = false) {
  const tabId = String(sender.tab.id);
  if (!receiptCaptured && !captureRecognitionReceipt(message, sender, messageContext)) return;
  if (message.type === 'recognition') {
    if (latestRecognitionByTab.get(tabId) !== message) return;
  }
  const previous = tabQueues[tabId] || Promise.resolve();
  let queue;
  queue = previous
    .catch(() => {})
    .then(() => { requireLocalWrite(writeBinding); if (!dreamCastMessageReceiptCurrent(message, sender, messageContext)) return; return updateTabState(message, sender, messageContext, writeBinding); })
    .catch((error) => {
      // A newer local write (sign-out, reset, account switch) cancels queued updates on purpose.
      if (error?.message === 'write_binding_changed' || /No tab with id/i.test(String(error?.message))) return;
      console.error('[AniReko] state update failed', error);
    })
    .finally(() => {
      if (tabQueues[tabId] === queue) delete tabQueues[tabId];
    });
  tabQueues[tabId] = queue;
}

function captureDreamCastReceipt(message, sender, context) {
  if (message.type !== 'player-progress' || !context.topFrame || !isDreamCastReleaseUrl(context.documentUrl)) return true;
  if (!Number.isSafeInteger(message.mediaGeneration) || message.mediaGeneration < 1
    || !Number.isSafeInteger(message.playerSequence) || message.playerSequence < 1
    || typeof message.playerInstanceId !== 'string' || !message.playerInstanceId) return false;
  const key=String(sender.tab.id), previous=latestDreamCastReceiptByTab.get(key);
  const top=latestTopDocumentByTab.get(key), current=stateByTab[key];
  if (top ? !sameTopDocument(top,context,context.documentUrl)
    : current && (current.topDocumentId !== context.documentId || current.navigationToken !== context.documentToken
      || current.pageUrl !== context.documentUrl)) return false;
  if (previous && previous.documentId === context.documentId && previous.token === context.documentToken
    && message.playerSequence <= previous.sequence) return false;
  latestDreamCastReceiptByTab.set(key,{documentId:context.documentId,token:context.documentToken,
    url:context.documentUrl,sequence:message.playerSequence,playerId:message.playerInstanceId,mediaGeneration:message.mediaGeneration});
  return true;
}

function dreamCastMessageReceiptCurrent(message, sender, context) {
  if (message.type !== 'player-progress' || !context.topFrame || !isDreamCastReleaseUrl(context.documentUrl)) return true;
  const receipt=latestDreamCastReceiptByTab.get(String(sender.tab.id));
  return Boolean(receipt && receipt.documentId === context.documentId && receipt.token === context.documentToken
    && receipt.url === context.documentUrl && receipt.sequence === message.playerSequence
    && receipt.playerId === message.playerInstanceId && receipt.mediaGeneration === message.mediaGeneration);
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (isPopupSender(sender)) {
    usageStats.activity().catch(() => {});
    const binding = captureLocalWrite();
    const reply = result => sendResponse(historyAuthDenialReply(historyAuthDenials.get(binding)) || result);
    handlePopupRequest(message, binding)
      .then(reply)
      .catch(() => reply({ ok: false, status: 503, payload: null }));
    return true;
  }
  if (message?.type === 'list-marks') {
    if (!AniRekoTrust.validListMarksMessage(message, sender, chrome.runtime.id)) return;
    listMarksReply(message.keys).then(sendResponse).catch(() => sendResponse({ available: false }));
    return true;
  }
  const messageContext = AniRekoTrust.validateSensorMessage(message, sender, chrome.runtime.id);
  if (!messageContext.ok) return;
  usageStats.activity().catch(() => {});
  if (message.type === 'player-progress') messageContext.historyCheckpointRevision = historyCheckpointRevision;
  if (!captureDreamCastReceipt(message, sender, messageContext)) return;
  let writeBinding;
  try { writeBinding = captureLocalWrite(); } catch { return; }
  // Record arrival order synchronously, not consent-read completion order.
  if (!captureRecognitionReceipt(message, sender, messageContext)) return;
  authorizedDocument(messageContext)
    .then((allowed) => {
      if (message.type === 'recognition' && latestRecognitionByTab.get(String(sender.tab.id)) !== message) return;
      if (allowed && localWriteCurrent(writeBinding) && dreamCastMessageReceiptCurrent(message, sender, messageContext)) queueSensorMessage(message, sender, messageContext, writeBinding, true);
    })
    .catch(() => {});
});

async function flushTabProgress(tabId, writeBinding, removed) {
  const id = String(tabId);
  const storageKey = `tab:${tabId}`;
  const closeKey = `tab-close-progress:${tabId}`;
  let restored = null;
  try {
    if (removed) {
      await tabQueues[id]?.catch(() => {});
      await checkpointLocalHistory(writeBinding);
    }
    let state = stateByTab[id];
    if (!state) {
      const stored = await chrome.storage.session.get([storageKey, closeKey]);
      requireLocalWrite(writeBinding);
      // Admit only the exact browser tab's persisted predecessor. A concurrently
      // published state wins; an inconsistent embedded tab ID cannot be adopted.
      state = stateByTab[id] || stored[storageKey];
      if (state && state.tabId !== undefined && state.tabId !== tabId) state = null;
      if (state && !stateMatchesLatestReceipt(tabId, state)) state = null;
      if (state && !stateByTab[id]) {
        state.tabId = tabId;
        stateByTab[id] = state;
        restored = stored[closeKey];
      }
    }
    if (!state) return;
    await progressSyncQueues.get(state)?.catch(() => {});
    const live = lastLiveCyclePositions.get(state);
    const event = live?.event || captureProgressEvent(state);
    const restoredIdentity = restored && closeProgressIdentity(event);
    const saved = restoredIdentity && restored.identity === restoredIdentity && restored.request?.command === 'progress'
      && restored.request.position_sec > 0
      && restored.request.position_sec <= Math.round(event.player.duration)
      && restored.request.episode === (event.player.episode ?? null) ? restored.request : null;
    const request = live?.request || saved;
    const stillCurrent = () => live ? progressEventCurrent(event, live.binding)
      : watchDocumentCurrent(event, writeBinding) && stateMatchesLatestReceipt(tabId, state)
        && closeProgressIdentity(captureProgressEvent(state)) === restoredIdentity;
    if (!request || !stillCurrent()) return;
    const key = `${event.match.animeId}:${request.episode ?? 'full'}`;
    if (state.progressSync?.key === key && request.position_sec === state.progressSync.position
      && (state.progressSync.voice ?? null) === (request.voice ?? null)) return;
    const deferAttestedPosition = () => updateDeferredWatchEnd(writeBinding,
      `${request.expected_user_id}:${request.cycle_id}`, {
        request, observationAt: event.player.observedAt, ordinaryProgress: true,
        document: { document_id: event.topDocumentId, navigation_token: event.navigationToken },
      });
    const deferDuringMutation = async (mutation) => {
      if (!stillCurrent() || !await deferAttestedPosition()) return;
      mutation.done.then(() => {
        if (!localWriteCurrent(writeBinding)) return;
        watchRecoveryCheckAt = 0;
        recoverPendingWatch(writeBinding);
      }).catch(() => {});
    };
    while (watchMutation?.done && stillCurrent()) await watchMutation.done;
    if (!stillCurrent()) return;
    const pendingJournal = createWatchJournal(writeBinding);
    try {
      if (await deferProgressBehindPending(writeBinding, pendingJournal, request, {
        document_id: event.topDocumentId, navigation_token: event.navigationToken,
      }, event.player.observedAt, stillCurrent, true)) return;
    } finally {
      watchCycleJournals.delete(pendingJournal);
    }
    const account = await activeSyncAccount(writeBinding);
    if (account?.userId !== request.expected_user_id || !stillCurrent()) return;
    if (watchMutation) { await deferDuringMutation(watchMutation); return; }
    if (!live || live.generation !== watchControllerGeneration
      || !watchRequestRefreshCurrent(live.refreshRevision, request)) {
      const snapshot = await readWatchHistory(event, writeBinding, account.userId, false, true);
      if (watchMutation) { await deferDuringMutation(watchMutation); return; }
      const origin = snapshot?.origins?.find(row => row.history_id === request.history_id
        && row.anime_id === request.anime_id && row.state?.current?.cycle_id === request.cycle_id);
      if (snapshot?.readiness !== 'ready' || snapshot.foreground.cycle_id !== request.cycle_id
        || snapshot.foreground.generation !== request.expected_foreground_generation
        || origin?.state.version !== request.expected_version || !stillCurrent()) return;
      const current = origin.state.current;
      if (!live && current.episode === request.episode && current.position_sec === request.position_sec
        && (current.voice ?? null) === (request.voice ?? null)) return;
    }
    const reservation = reserveWatchMutation();
    const journal = createWatchJournal(writeBinding);
    try {
      await selectWatchLane(writeBinding, request);
      const pending = await journal.pending();
      if (!stillCurrent()) return;
      if (pending) {
        await deferAttestedPosition();
        return;
      }
      // The document attested this exact observation before Chrome closed it.
      const intent = journal.capture('history-command', request, {
        document_id: event.topDocumentId, navigation_token: event.navigationToken,
        revision: live?.generation ?? watchControllerGeneration,
      });
      await journal.admit(intent);
      if (!(await journal.deliver(account.userId)).acknowledged) return;
      await confirmDeferredEndPredecessor(writeBinding, request);
      if ((await journal.refresh(account.userId)).refreshed) {
        state.progressSync = { key, position: request.position_sec, voice: request.voice };
        invalidateWatchController();
      }
    } finally {
      watchCycleJournals.delete(journal);
      releaseWatchMutation(reservation);
    }
  } finally {
    if (removed) await clearRemovedTab(tabId, writeBinding, id, storageKey, closeKey);
  }
}

async function clearRemovedTab(tabId, writeBinding, id, storageKey, closeKey) {
  delete stateByTab[id];
  delete tabQueues[id];
  latestRecognitionByTab.delete(id);
  latestTopDocumentByTab.delete(id);
  pendingInitialDetectorsByTab.delete(id);
  latestDreamCastReceiptByTab.delete(id);
  delete tabStateFlushAt[id];
  invalidateActionPresentation(tabId);
  if (localWriteCurrent(writeBinding)) {
    await removeSession(writeBinding, [storageKey, closeKey, `watch-init-rejected:${tabId}`]);
    const stored = await chrome.storage.session.get(null);
    const ownedStops = Object.keys(stored).filter(key => /^watch-manual-stop:\d+:\d+:\d+$/u.test(key)
      && key.endsWith(`:${tabId}`));
    if (ownedStops.length) await removeSession(writeBinding, ownedStops);
  }
}

function finalizeRemovedTab(tabId, writeBinding = captureLocalWrite()) {
  return flushTabProgress(tabId, writeBinding, true);
}

function checkpointLocalHistory(writeBinding) {
  historyCheckpointRevision++;
  historyQueue = historyQueue.catch(() => {})
    .then(() => flushHistory('tab-checkpoint', false, writeBinding))
    .catch(() => {});
  return historyQueue;
}

chrome.tabs.onActivated?.addListener(() => {
  try {
    checkpointLocalHistory(captureLocalWrite());
  } catch {
    // Deletion and settings changes hold the local write barrier.
  }
});

chrome.tabs.onRemoved.addListener((tabId) => {
  finalizeRemovedTab(tabId).catch(() => {});
});

if (AniRekoRuntimeConfig.testMode === true) {
  globalThis.AniRekoTestHooks = Object.freeze({
    async waitForTabWork(tabId) {
      await tabQueues[String(tabId)];
      await progressSyncQueues.get(stateByTab[String(tabId)]);
    },
    async recoverPendingWatchNow() {
      watchRecoveryCheckAt = 0;
      recoverPendingWatch(captureLocalWrite());
      await watchRecoveryFlight;
    },
    expirePopupSession() {
      sessionInfoExpiresAt = 0;
      return chrome.storage.session.remove(POPUP_SESSION_KEY);
    },
    async resetLocalStorage() {
      await exclusiveLocalControl(async () => {
        const consent = await chrome.storage.local.get(['privacy-consent', 'start-screen']);
        await chrome.storage.local.clear();
        await chrome.storage.local.set(consent);
      });
    },
    resetVolatileCaches() {
      chrome.storage.session.remove(POPUP_SESSION_KEY).catch(() => {});
      historyCache = null;
      historyNeedsCheckpoint = false;
      historyLastFlushAt = 0;
      sessionInfoCache = null;
      offlineOwner = offlineHistory = null;
      sessionInfoExpiresAt = 0;
      sessionInfoInFlight = null;
      tasteCache.clear();
      tasteInFlight.clear();
      actionIconRenderKeyByTab.clear();
      actionBadgeRenderKeyByTab.clear();
      completionMetadataRefreshedInSession.clear();
      completionMetadataResults = new WeakMap();
      completionMetadataRefreshInFlight.clear();
      for (const key of Object.keys(completionMetadataRefreshRetryAt)) {
        delete completionMetadataRefreshRetryAt[key];
      }
    },
    syncProgress: maybeSyncProgress,
    seedLocalHistory(history) {
      const binding = captureLocalWrite();
      // Test fixtures use the real single writer, not an out-of-band storage race.
      historyQueue = historyQueue.catch(() => {}).then(async () => {
        await setLocal(binding, { 'watch-history': history });
        historyCache = null;
        historyNeedsCheckpoint = false;
        historyLastFlushAt = 0;
      });
      return historyQueue;
    },
    finalizeRemovedTab,
    stateForTab(tabId) {
      return stateByTab[String(tabId)] || null;
    },
    async manualHistoryPlayerForTab(tabId) {
      const state = stateByTab[String(tabId)] || null;
      return state ? historyPlayerForManualSync(state, await loadHistory()) : null;
    },
    dropTabState(tabId) {
      delete stateByTab[String(tabId)];
      invalidateActionPresentation(tabId);
    },
  });
}
