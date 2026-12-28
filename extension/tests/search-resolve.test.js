const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');

const extensionDir = path.join(__dirname, '..');
const serviceWorkerPath = process.env.ANIREKO_SW_UNDER_TEST || path.join(extensionDir, 'service-worker.js');

test('popup history prunes expired and oldest entries across concurrent writes', async () => {
  const { context, storage } = loadServiceWorker({});
  const binding = context.captureLocalWrite();
  const now = Date.now();
  const entries = Object.fromEntries(Array.from({ length: 100 }, (_, id) => [
    `popup-history:18:${id + 1}`, { fetchedAt: now - 1000 + id },
  ]));
  await storage.local.set({
    ...entries,
    'popup-history:19:1': { fetchedAt: now - 25 * 60 * 60_000 },
    'unrelated-setting': true,
  });
  await Promise.all([
    context.savePopupHistory(binding, 18, 101, {}),
    context.savePopupHistory(binding, 19, 102, {}),
  ]);
  const saved = await storage.local.get(null);
  assert.equal(Object.keys(saved).filter(key => key.startsWith('popup-history:')).length, 100);
  for (const key of ['popup-history:19:1', 'popup-history:18:1', 'popup-history:18:2']) {
    assert.equal(saved[key], undefined);
  }
  assert.ok(saved['popup-history:18:101']);
  assert.ok(saved['popup-history:19:102']);
  assert.equal(saved['unrelated-setting'], true);
});

function legacyProgressHistory(count = 1) {
  return { records: Object.fromEntries(Array.from({ length: count }, (_, index) => [index, {
    animeId: index + 101, episode: 1, position: 80, duration: 310,
    watchedSeconds: 100, lastWatchedAt: Date.now() - 1000 - index,
  }])) };
}

function popupImportFixture(count = 1) {
  let userId = 18;
  let failSecondPreview = false;
  const requests = [];
  const { context, storage } = loadServiceWorker({ fetchImpl: async (url, init) => {
    assert.match(String(url), /progress-import\.php$/);
    const request = JSON.parse(init.body);
    requests.push(request);
    if (failSecondPreview && request.operation === 'preview' && request.positions[0].anime_id === 151) {
      return { ok: false, status: 503, json: async () => ({}) };
    }
    const result = request.operation === 'preview' ? 'ready' : 'imported';
    return { ok: true, status: 200, json: async () => ({ user_id: userId,
      positions: request.positions.map(({ anime_id }) => ({ anime_id, result })) }) };
  } });
  const history = legacyProgressHistory(count);
  context.activeSyncAccount = async () => ({ userId });
  context.loadHistory = async () => history;
  return { context, storage, requests, history,
    rebind(id) { userId = id; }, failPreview(value) { failSecondPreview = value; } };
}

test('legacy history is never sent to a different account after import or from existing migration markers', async () => {
  for (const previous of [null, 'legacy-progress-sync-v1', 'legacy-progress-sync-v1:18']) {
    const fixture = popupImportFixture();
    const { context, storage, requests, history } = fixture;
    const binding = context.captureLocalWrite();
    await storage.local.set({ 'watch-history': history });
    if (previous) await storage.local.set({ [previous]: { animeIds: [101] } });
    else {
      assert.equal((await context.syncStoredPositions(18, binding)).imported, true);
      assert.equal(requests.length, 2);
    }
    fixture.rebind(19);
    const count = requests.length;
    const savedHistoryBlocks = [];
    context.popupTabState = async () => ({ match: { status: 'ok', animeId: 101, exact: true } });
    context.popupTabExists = async () => true;
    context.persistPopupTabState = async () => {};
    context.syncCurrentOrHistoryFromPopup = async (_state, options) => {
      savedHistoryBlocks.push(options.skipSavedHistory);
      return {};
    };
    await context.syncPopupPositions({ expectedUserId: 19 }, binding);
    await context.syncPopupCurrent({ expectedUserId: 19, confirmLegacyHistory: true }, binding);
    assert.equal(requests.length, count);
    assert.deepEqual(savedHistoryBlocks, [true, true]);
    assert.deepEqual((await storage.local.get('watch-history'))['watch-history'], history);
  }
});

test('legacy title confirmation reserves account A before account B can import it', async () => {
  const { context, storage, requests, history, rebind } = popupImportFixture();
  const record = { ...history.records[0], animeId: undefined };
  history.records = { 'legacy title::1': record };
  const state = { match: { status: 'ok', animeId: 101, exact: true, title: 'Legacy title' },
    recognition: { title: 'Legacy title' }, player: { episode: 1, playbackStarted: false } };
  context.popupTabState = async () => state;
  context.popupTabExists = async () => true;
  context.persistPopupTabState = async () => {};
  context.verifyWatchDocument = async () => false;
  await context.syncPopupCurrent({ tabId: 1, expectedUserId: 18, confirmLegacyHistory: true });
  assert.equal(record.animeId, 101);
  rebind(19);
  const result = await context.syncStoredPositions(19, context.captureLocalWrite());
  assert.equal(requests.length, 0);
  assert.equal(result.blockSavedHistory, true);
  assert.equal((await storage.local.get('legacy-progress-sync-v1'))['legacy-progress-sync-v1'].userId, 18);
});

test('a second account waits for the first manual legacy reservation to persist', async () => {
  const { context, storage, requests, history, rebind } = popupImportFixture();
  const record = { ...history.records[0], animeId: undefined };
  history.records = { 'legacy title::1': record };
  const state = { match: { status: 'ok', animeId: 101, exact: true, title: 'Legacy title' },
    recognition: { title: 'Legacy title' }, player: { episode: 1, playbackStarted: false } };
  context.verifyWatchDocument = async () => false;
  const originalSet = storage.local.set;
  let entered, release;
  const started = new Promise(resolve => { entered = resolve; });
  const held = new Promise(resolve => { release = resolve; });
  storage.local.set = async items => {
    if (items['legacy-progress-sync-v1']?.userId === 18) {
      entered();
      await held;
    }
    return originalSet(items);
  };

  const a = context.syncCurrentOrHistoryFromPopup(state, { confirmLegacyHistory: true });
  await Promise.race([started, a.then(() => assert.fail('Manual confirmation did not reserve the legacy owner'))]);
  assert.equal(record.animeId, undefined);
  rebind(19);
  const b = context.syncStoredPositions(19, context.captureLocalWrite());
  await new Promise(resolve => setImmediate(resolve));
  release();
  await a;
  assert.equal((await b).blockSavedHistory, true);
  assert.equal(requests.length, 0);
});

test('a known replacement session cannot show an in-page resume hint from the old binding', async () => {
  const { context, storage, chrome } = loadServiceWorker({});
  const messages = [];
  chrome.tabs.sendMessage = async (_tabId, message) => { messages.push(message); };
  await storage.local.set({
    'auto-mark': true, 'sync-account': { id: 18 },
    'resume-bulk': { userId: 18, byAnime: { 101: { episode: 1, position_sec: 150,
      duration_sec: 900, watched_at: new Date().toISOString(), voice: 'Account A voice' } } },
  });
  const session = id => ({ ok: true, payload: { success: true, user: { id } } });
  context.noteSessionIdentity(session(18));
  const state = { navigationToken: 'first-document', topDocumentId: 'native-doc', pageUrl: 'https://player.test/anime',
    match: { status: 'ok', exact: true, animeId: 101, title: 'Local anime' } };
  vm.runInContext('stateByTab', context)[1] = state;
  const originalSend = chrome.tabs.sendMessage;
  chrome.tabs.sendMessage = async (id, message, target) => {
    if (message.type !== 'anireko-detector-status') return originalSend(id, message, target);
    const current = vm.runInContext('stateByTab', context)[id];
    return { ok: true, documentUrl: current.pageUrl, documentToken: current.navigationToken, resumeRoute: 0 };
  };
  await context.maybeSendResumeHint(1, state, context.captureLocalWrite());
  assert.equal(messages[0]?.voice, 'Account A voice');
  context.noteSessionIdentity(session(19));
  assert.equal(messages[1]?.type, 'anireko-dismiss-resume-hint');
  assert.equal(messages[1]?.documentToken, 'first-document');
  assert.equal(state.resumeAtOpen, undefined);
  const later = { ...state, navigationToken: 'second-document', resumeAtOpen: null };
  vm.runInContext('stateByTab', context)[1] = later;
  await context.maybeSendResumeHint(1, later, context.captureLocalWrite());
  assert.equal(messages.filter(message => message.type === 'anireko-resume-hint').length, 1);
  assert.equal(later.resumeAtOpen, null);

  await storage.local.set({ 'watch-history': { records: { recent: {
    animeId: 101, episode: 3, position: 240, duration: 900, lastWatchedAt: Date.now(), voice: 'Browser voice',
  } } } });
  const local = { ...later, navigationToken: 'third-document' };
  vm.runInContext('stateByTab', context)[1] = local;
  await context.maybeSendResumeHint(1, local, context.captureLocalWrite());
  assert.equal(messages.at(-1)?.voice, 'Browser voice');
  assert.equal(local.resumeAtOpen?.userId, null);
});

test('playback or turning hints off while the page hint is being prepared cancels it', async () => {
  for (const [moment, cancel] of [['before the hint exists', true], ['while the page is asked', false], ['never', null]]) {
    const { context, storage, chrome } = loadServiceWorker({});
    await storage.local.set({ 'watch-history': { records: { recent: {
      animeId: 101, episode: 3, position: 240, duration: 900, lastWatchedAt: Date.now(), voice: 'Browser voice',
    } } } });
    const state = { navigationToken: 'document', topDocumentId: 'native-doc', pageUrl: 'https://player.test/anime',
      match: { status: 'ok', exact: true, animeId: 101, title: 'Local anime' } };
    vm.runInContext('stateByTab', context)[1] = state;
    const shown = [];
    chrome.tabs.sendMessage = async (_id, message) => {
      if (message.type === 'anireko-resume-hint') shown.push(message);
      if (message.type !== 'anireko-detector-status') return undefined;
      if (cancel === false) context.cancelPageHint(1, state);
      return { ok: true, documentUrl: state.pageUrl, documentToken: state.navigationToken, resumeRoute: 0 };
    };
    if (cancel) context.cancelPageHint(1, state);
    await context.maybeSendResumeHint(1, state, context.captureLocalWrite());
    assert.equal(shown.length, cancel === null ? 1 : 0, moment);
    assert.equal(state.resumeAtOpen?.episode, 3, 'the popup still knows where the user stopped');
  }
});

test('a short silent preview does not block the page hint, an episode does', async () => {
  for (const [player, expected] of [
    [{ playing: true, muted: true, duration: 20 }, 1],
    [{ playing: true, muted: true, duration: 1400 }, 0],
    [{ playing: true, muted: false, duration: 20 }, 0],
    [{ playing: false, muted: false, duration: 1400 }, 1],
  ]) {
    const { context, storage, chrome } = loadServiceWorker({});
    await storage.local.set({ 'watch-history': { records: { recent: {
      animeId: 101, episode: 3, position: 240, duration: 900, lastWatchedAt: Date.now(), voice: 'Browser voice',
    } } } });
    for (const startsLater of [false, true]) {
      const state = { navigationToken: 'document', topDocumentId: 'native-doc', pageUrl: 'https://player.test/anime',
        match: { status: 'ok', exact: true, animeId: 101, title: 'Local anime' }, player: startsLater ? null : player };
      vm.runInContext('stateByTab', context)[1] = state;
      let shown = 0;
      chrome.tabs.sendMessage = async (_id, message) => {
        if (message.type === 'anireko-resume-hint') shown += 1;
        if (message.type !== 'anireko-detector-status') return undefined;
        state.player = player;
        return { ok: true, documentUrl: state.pageUrl, documentToken: state.navigationToken, resumeRoute: 0 };
      };
      await context.maybeSendResumeHint(1, state, context.captureLocalWrite());
      assert.equal(shown, expected, JSON.stringify({ player, startsLater }));
    }
  }
});

test('a restarted worker revokes an account hint stored for the previous session', async () => {
  const { context, storage, chrome } = loadServiceWorker({});
  const messages = [];
  chrome.tabs.sendMessage = async (id, message) => { messages.push([id, message.type, message.documentToken]); };
  await storage.session.set({ 'tab:31': { resumeAtOpen: { userId: 18, navigationToken: 'account-a-document' } },
    'tab:32': { resumeAtOpen: { userId: null, navigationToken: 'browser-document' } } });
  const get = storage.session.get.bind(storage.session);
  storage.session.get = async keys => structuredClone(await get(keys));
  context.noteSessionIdentity({ ok: true, payload: { success: true, user: { id: 19 } } });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(messages, [[31, 'anireko-dismiss-resume-hint', 'account-a-document']]);
  assert.equal((await storage.session.get('tab:31'))['tab:31'].resumeAtOpen, undefined);
});

test('partial legacy import preserves live success and never repeats committed batches', async () => {
  const fixture = popupImportFixture(51);
  const { context, history, requests, storage } = fixture;
  const binding = context.captureLocalWrite();
  context.syncPopupCurrent = async () => ({ ok: true, status: 200, payload: { progressSynced: true } });
  fixture.failPreview(true);
  const partial = await context.syncPopupPositions({ expectedUserId: 18 }, binding);
  assert.equal(partial.payload.progressSynced, true);
  assert.equal(partial.payload.legacyImport.imported, true);
  assert.equal(partial.payload.legacyImport.failed, true);
  assert.equal((await storage.local.get('legacy-progress-sync-v1'))['legacy-progress-sync-v1'].animeIds.length, 50);
  assert.deepEqual(requests.map(row => [row.operation, row.positions.length]), [['preview', 50], ['apply', 50], ['preview', 1]]);
  fixture.rebind(19);
  await context.syncPopupPositions({ expectedUserId: 19 }, binding);
  assert.equal(requests.length, 3);
  fixture.rebind(18);
  await new Promise(resolve => setTimeout(resolve, 2));
  history.records[50].lastWatchedAt = Date.now();
  history.records[50].position = 190;
  fixture.failPreview(false);
  await context.syncPopupPositions({ expectedUserId: 18 }, binding);
  assert.deepEqual(requests.slice(3).map(row => [row.operation, ...row.positions.map(item => item.anime_id)]),
    [['preview', 151], ['apply', 151]]);
  assert.equal(requests.at(-1).positions[0].position_sec, 80);
});

test('an incomplete legacy marker with no saved batch cannot re-collect browser history', async () => {
  const { context, storage, requests } = popupImportFixture();
  await storage.local.set({
    'legacy-progress-sync-v1': { userId: 18, startedAt: Date.now() - 2000, complete: false, animeIds: [42] },
  });
  const result = await context.syncStoredPositions(18, context.captureLocalWrite());
  assert.equal(result.blockSavedHistory, true);
  assert.equal(requests.length, 0);
});

test('successful import does not turn a current conflict into success', async () => {
  for (const current of [
    { ok: false, status: 409, payload: { error: 'conflict' } },
    { ok: true, status: 200, payload: { writeFailed: true, writeStatus: 409 } },
  ]) {
    const { context, requests } = popupImportFixture();
    context.syncPopupCurrent = async () => current;
    const result = await context.syncPopupPositions({ expectedUserId: 18 }, context.captureLocalWrite());
    assert.equal(result.ok, current.ok);
    assert.equal(result.status, current.status);
    for (const [key, value] of Object.entries(current.payload)) assert.equal(result.payload[key], value);
    assert.equal(result.payload.legacyImport.imported, true);
    assert.equal(result.payload.legacyImport.failed, false);
    assert.equal(requests.filter(row => row.operation === 'apply').length, 1);
  }
});

test('popup history eviction cannot recreate a snapshot invalidated by a later write', async () => {
  const { context, storage } = loadServiceWorker({});
  const binding = context.captureLocalWrite();
  const get = storage.local.get;
  let release;
  let reportRead;
  const held = new Promise(resolve => { release = resolve; });
  const started = new Promise(resolve => { reportRead = resolve; });
  storage.local.get = async keys => {
    if (keys === null) {
      reportRead();
      await held;
    }
    return get(keys);
  };
  const save = context.savePopupHistory(binding, 18, 101, {});
  await started;
  try {
    await context.removeLocal(binding, 'popup-history:18:101');
  } finally {
    release();
    await save;
  }
  assert.equal((await get('popup-history:18:101'))['popup-history:18:101'], undefined);
});

test('playback account checks reuse the session while explicit checks force one refresh', async () => {
  let requests = 0;
  const { context, storage } = loadServiceWorker({
    fetchImpl: async (url) => {
      assert.match(String(url), /session-info\.php/);
      requests++;
      return { ok: true, status: 200, json: async () => ({ success: true, user: { id: 18 } }) };
    },
  });
  await storage.local.set({ 'auto-mark': true, 'sync-account': { id: 18 } });
  const binding = context.captureLocalWrite();
  for (let check = 0; check < 3; check++) {
    assert.equal((await context.activeSyncAccount(binding))?.userId, 18);
  }
  assert.equal(requests, 1);
  assert.equal((await context.activeSyncAccount(binding, true))?.userId, 18);
  assert.equal((await context.activeSyncAccount(binding))?.userId, 18);
  assert.equal(requests, 2);
});

test('late cold history hydration cannot discard another tab’s locally saved position', async () => {
  const { context, storage } = loadServiceWorker({});
  const originalGet = storage.local.get;
  let readStarted;
  let releaseRead;
  const started = new Promise(resolve => { readStarted = resolve; });
  const held = new Promise(resolve => { releaseRead = resolve; });
  let firstHistoryRead = true;
  storage.local.get = async keys => {
    if (keys !== 'watch-history' || !firstHistoryRead) return originalGet(keys);
    firstHistoryRead = false;
    const snapshot = await originalGet(keys);
    readStarted();
    await held;
    return snapshot;
  };
  const makeState = (title, animeId, position) => ({
    recognition: { title }, match: { status: 'ok', exact: true, animeId },
    player: { episode: 1, currentTime: position, duration: 1200, observedAt: Date.now(), reason: 'pause' },
  });
  const slow = context.loadHistory(context.captureLocalWrite());
  await started;
  try {
    const first = makeState('First tab', 42, 105);
    await context.queueHistoryUpdate(first, first.player, null);
  } finally {
    releaseRead();
    await slow;
  }

  const second = makeState('Second tab', 51, 42);
  await context.queueHistoryUpdate(second, second.player, null);
  const history = (await originalGet('watch-history'))['watch-history'];
  assert.equal(history.records['first tab::1']?.position, 105);
  assert.equal(history.records['second tab::1']?.position, 42);
});

function dreamCastSensorFixture(url = 'https://dreamerscast.com/home/release/621-test', selectedOptions = []) {
  const listeners=new Map(), sent=[];let selected='Серия 1', playerVideos=[];
  function video(src,inside) {const handlers=new Map();return {tagName:'VIDEO',isConnected:true,src,currentSrc:src,
    readyState:4,currentTime:100,duration:1000,paused:false,ended:false,seeking:false,muted:false,volume:1,
    playbackRate:1,hidden:false,inside,closest(selector){return selector==='#player'&&this.isConnected&&this.inside?{}:null;},
    getBoundingClientRect(){return {width:800,height:450};},addEventListener(type,fn){handlers.set(type,fn);},
    emit(type){assert.ok(handlers.has(type));handlers.get(type)();}};}
  const old=video('blob:old',true),next=video('blob:new',false);playerVideos=[old];
  const document={documentElement:{},title:'',readyState:'complete',
    addEventListener(type,fn){const list=listeners.get(type)||[];list.push(fn);listeners.set(type,list);},
    querySelectorAll(selector){if(selector==='#player video')return playerVideos;if(selector==='video')return [old,next];
      if(selector==='select')return selectedOptions.map(textContent => ({ selectedOptions: [{ textContent }] }));
      if(selector==='#player .pjs-player-active-pl')return [{textContent:selected}];return [];},
    querySelector(selector){return selector==='#player video'?playerVideos[0]||null:selector==='video'?old:null;}};
  const window={addEventListener(){},navigation:{addEventListener(){}}};window.top=window;
  const context=vm.createContext({document,window,location:new URL(url),
    chrome:{runtime:{id:'test-extension-id',onMessage:{addListener(){}},sendMessage(m){sent.push(m);return Promise.resolve();}}},
    getComputedStyle:()=>({display:'block',visibility:'visible',opacity:'1'}),MutationObserver:class{observe(){} disconnect(){}},
    Element:class{},Node:{ELEMENT_NODE:1},setTimeout(){},clearTimeout(){},setInterval(){return 1;},clearInterval(){},queueMicrotask(){},URL});
  for(const file of ['lib/recognition.js','lib/progress.js','content/media-detector.js'])
    vm.runInContext(fs.readFileSync(path.join(extensionDir,file),'utf8'),context,{filename:file});
  return {old,next,url,sent,proof(n){for(const fn of listeners.get('anireko-dreamcast-prototype')||[])fn({detail:JSON.stringify({episode:n})});},
    episode(detail){for(const fn of listeners.get('episodeChange')||[])fn({detail});},
    replace(){old.isConnected=false;next.inside=true;next.paused=true;playerVideos=[next];selected='Серия 2';},
    progress(){return sent.filter(m=>m.type==='player-progress');}};
}

test('player messages skip invalid episode labels and preserve valid episode evidence', () => {
  const withValidLabel = dreamCastSensorFixture('https://player.example/watch', ['Episode 0', 'Серия 5000']);
  withValidLabel.old.emit('play');
  assert.equal(withValidLabel.progress().at(-1).episode, 5000);

  const withPlayerUrl = dreamCastSensorFixture('https://player.example/watch?episode=7', ['Episode 5001']);
  withPlayerUrl.old.emit('play');
  assert.equal(withPlayerUrl.progress().at(-1).episode, 7);
  withPlayerUrl.episode({ episodeNumber: 'Episode 9999', episode: 8 });
  assert.equal(withPlayerUrl.progress().at(-1).episode, 8);
});

test('ordinary player reports a new media generation when the same element switches source', () => {
  const sensor = dreamCastSensorFixture('https://player.example/watch');
  sensor.old.emit('play');
  const first = sensor.progress().at(-1);
  sensor.old.emit('pause');
  assert.equal(sensor.progress().at(-1).mediaGeneration, first.mediaGeneration);
  sensor.old.src = sensor.old.currentSrc = 'blob:replacement';
  sensor.old.emit('loadedmetadata');
  const replacement = sensor.progress().at(-1);
  assert.equal(replacement.playerInstanceId, first.playerInstanceId);
  assert.ok(replacement.mediaGeneration > first.mediaGeneration);
  assert.ok(!JSON.stringify(replacement).includes('blob:replacement'));
});

function clonedSessionStorage() {
  const storage=makeStorage();
  return {...storage, get:async keys=>structuredClone(await storage.get(keys)),
    set:async items=>storage.set(structuredClone(items))};
}

for (const batch of [false,true]) {
  test(`Dream Cast worker queue selects the latest paused replacement after ${batch?'null batch':'direct handoff'}`, async () => {
    const sensor=dreamCastSensorFixture();sensor.proof(1);const first=sensor.progress().at(-1);
    const session=clonedSessionStorage();
    const {context,chrome}=loadServiceWorker({sessionStorage:session,fetchImpl:async()=>({ok:true,status:200,json:async()=>({data:[]})})});
    const sender={id:chrome.runtime.id,documentId:'top',frameId:0,url:sensor.url,tab:{id:7,url:sensor.url}};
    context.seedState={tabId:7,topDocumentId:'top',navigationToken:first.documentToken,pageUrl:sensor.url,
      pageNavigationAt:Date.now()-100,sourceOrigin:'https://dreamerscast.com',players:{},frames:[],frameReports:{},documents:{}};
    vm.runInContext("stateByTab['7']=seedState",context);
    const send=m=>chrome.runtime.onMessage.listener(m,sender,()=>{});
    const drain=async()=>{await new Promise(resolve=>setImmediate(resolve));await vm.runInContext("tabQueues['7']",context);};
    send(first);await drain();assert.equal(context.seedState.player.episode,1);assert.equal(context.seedState.player.playing,true);
    sensor.replace();let before=sensor.progress().length;
    if(batch)sensor.proof(null);sensor.proof(2);
    if(batch) assert.ok(sensor.progress().length-before>=2, 'null and replacement arrive before the queue drains');
    for(const message of sensor.progress().slice(before))send(message);
    await drain();assert.equal(context.seedState.player.episode,2);assert.equal(context.seedState.player.paused,true);
    before=sensor.progress().length;sensor.old.emit('pause');assert.equal(sensor.progress().length,before);
    sensor.next.emit('pause');send(sensor.progress().at(-1));await drain();
    assert.equal(context.seedState.player.episode,2);assert.equal(context.seedState.player.reason,'pause');
    assert.equal(Object.keys(context.seedState.players).length,2);
    const restarted=loadServiceWorker({sessionStorage:session,fetchImpl:async()=>({ok:true,status:200,json:async()=>({data:[]})})});
    restarted.chrome.runtime.onMessage.listener({type:'frame-visibility',pageUrl:sensor.url,documentUrl:sensor.url,
      documentToken:first.documentToken,frames:[],observedAt:Date.now()},sender,()=>{});
    await new Promise(resolve=>setImmediate(resolve));await vm.runInContext("tabQueues['7']",restarted.context);
    const restored=(await session.get('tab:7'))['tab:7'];
    assert.equal(restored.player?.episode,2);assert.equal(restored.player.paused,true);
    const live=vm.runInContext("stateByTab['7']",restarted.context);
    assert.equal(restarted.context.progressEventCurrent(restarted.context.captureProgressEvent(live),restarted.context.captureLocalWrite()),false);
  });
}

test('ordinary multi-frame worker queue prefers playing media after confirming iframe visibility', async () => {
  const {context}=loadServiceWorker({fetchImpl:async()=>({ok:true,status:200,json:async()=>({data:[]})})});
  const now=Date.now(),url='https://example.com/watch',childUrl='https://player.example/embed';
  context.seedState={tabId:7,topDocumentId:'top',navigationToken:'top-token',pageUrl:url,sourceOrigin:'https://example.com',
    players:{},frames:[],frameReports:{},documents:{}};
  vm.runInContext("stateByTab['7']=seedState",context);
  const top={topFrame:true,documentId:'top',documentToken:'top-token',documentUrl:url,origin:'https://example.com',topOrigin:'https://example.com'};
  const child={topFrame:false,documentId:'child',documentToken:'child-token',documentUrl:childUrl,origin:'https://player.example',topOrigin:'https://example.com',frameId:1};
  const common={type:'player-progress',currentTime:20,duration:1000,locallyVisible:true,observedAt:now,reason:'pause'};
  context.queueSensorMessage({...common,frameUrl:url,playerInstanceId:'top-video',episode:2,playing:false,paused:true,playbackStarted:true},
    {tab:{id:7,url},frameId:0,documentId:'top'},top);
  context.queueSensorMessage({...common,frameUrl:childUrl,playerInstanceId:'child-video',episode:1,playing:true,paused:false},
    {tab:{id:7,url},frameId:1,documentId:'child'},child);
  await vm.runInContext("tabQueues['7']",context);
  assert.equal(context.seedState.displayPlayer?.documentId, 'top');
  assert.equal(context.seedState.player, null, 'the display fallback is unavailable for progress writes');
  context.queueSensorMessage({ type: 'frame-visibility', observedAt: now, frames: [] },
    { tab: { id: 7, url }, frameId: 1, documentId: 'child' }, child);
  context.queueSensorMessage({
    type: 'frame-visibility',
    observedAt: now,
    frames: [{ src: childUrl, visible: true, rect: { width: 640, height: 360 } }],
  }, { tab: { id: 7, url }, frameId: 0, documentId: 'top' }, top);
  await vm.runInContext("tabQueues['7']",context);
  assert.equal(context.seedState.player?.documentId, 'child');
  assert.equal(context.seedState.displayPlayer, null);
  assert.equal(context.activePlayer(context.seedState).documentId,'child');
});

test('a playing video in an unconfirmed frame cannot displace the paused visible episode', () => {
  const { context } = loadServiceWorker();
  const now = Date.now();
  const state = {
    pageUrl: 'https://animesss.com/aniserials/video/action/3586-gerb-demonov.html',
    players: {
      episode: {
        frameId: 2, frameVisible: true, locallyVisible: true, episode: 6,
        duration: 1491, observedAt: now, lastAdvancedAt: now, progress: 0.008,
        playing: true, paused: false,
      },
      competing: {
        frameId: 3, frameVisible: null, locallyVisible: true,
        duration: 1491, observedAt: now, lastAdvancedAt: now, playing: true,
      },
    },
  };
  const { episode, competing } = state.players;
  assert.equal(context.activePlayer(state), episode);
  episode.playing = false;
  episode.paused = true;
  assert.equal(context.activePlayer(state), episode);
  assert.equal(context.playerEntryForEpisodeSignal(state, {
    topFrame: true, sourceKind: 'document-event',
  }), null, 'an ambiguous episode signal cannot relabel the paused episode');
  episode.frameVisible = false;
  assert.equal(context.activePlayer(state), null);
  competing.frameVisible = true;
  assert.equal(context.activePlayer(state), competing);
});

test('Dream Cast stored display yields to a mismatched current receipt', () => {
  const {context}=loadServiceWorker({fetchImpl:async()=>({ok:true,status:200,json:async()=>({data:[]})})});
  const url='https://dreamerscast.com/home/release/621-test', token='1234567890abcdef';
  const player={documentId:'top',frameId:0,frameUrl:url,playerInstanceId:'video-1',playerSequence:1,mediaGeneration:1,episode:1};
  const state={tabId:7,topDocumentId:'top',navigationToken:token,pageUrl:url,player,players:{one:player}};
  assert.equal(context.activePlayer(state),player);
  const scope={topFrame:true,documentId:'top',documentToken:token,documentUrl:url};
  assert.equal(context.captureDreamCastReceipt({type:'player-progress',playerInstanceId:'video-2',playerSequence:2,mediaGeneration:2}, {tab:{id:7}},scope),true);
  assert.equal(context.activePlayer(state),null);
});

test('cold Dream Cast selection rejects missing, malformed, stale and ambiguous saved identity', () => {
  const url='https://dreamerscast.com/home/release/621-test';
  const {context}=loadServiceWorker({fetchImpl:async()=>({ok:true,status:200,json:async()=>({data:[]})})});
  const valid={documentId:'top',frameId:0,frameUrl:url,playerInstanceId:'video-1',playerSequence:1,mediaGeneration:1,episode:1};
  const state={tabId:7,topDocumentId:'top',navigationToken:'1234567890abcdef',pageUrl:url,player:valid,players:{one:{...valid}}};
  assert.equal(context.activePlayer(state),state.players.one);
  for(const bad of [null, {...valid,playerSequence:undefined}, {...valid,mediaGeneration:0},
    {...valid,documentId:'old'}, {...valid,frameUrl:`${url}#old`}, {...valid,episode:2}]) {
    assert.equal(context.activePlayer({...state,player:bad}),null);
  }
  assert.equal(context.activePlayer({...state,players:{one:{...valid},duplicate:{...valid}}}),null);
});

test('cold worker retains paused Dream Cast display without authorizing old progress', async () => {
  const session=clonedSessionStorage(),url='https://dreamerscast.com/home/release/621-test';
  const sensor=dreamCastSensorFixture();sensor.old.paused=true;sensor.proof(1);const sample=sensor.progress().at(-1);
  const first=loadServiceWorker({sessionStorage:session,fetchImpl:async()=>({ok:true,status:200,json:async()=>({data:[]})})});
  const sender={id:first.chrome.runtime.id,documentId:'top',frameId:0,url,tab:{id:7,url}};
  first.context.seedState={tabId:7,topDocumentId:'top',navigationToken:sample.documentToken,pageUrl:url,
    pageNavigationAt:Date.now()-100,sourceOrigin:'https://dreamerscast.com',players:{},frames:[],frameReports:{},documents:{}};
  vm.runInContext("stateByTab['7']=seedState",first.context);
  first.chrome.runtime.onMessage.listener(sample,sender,()=>{});
  await new Promise(resolve=>setImmediate(resolve));await vm.runInContext("tabQueues['7']",first.context);
  assert.equal((await session.get('tab:7'))['tab:7'].player.episode,1);
  const requests=[];
  const second=loadServiceWorker({sessionStorage:session,fetchImpl:async(url,options)=>{requests.push({url,options});return {ok:true,status:200,json:async()=>({data:[]})};}});
  second.chrome.runtime.onMessage.listener({type:'frame-visibility',pageUrl:url,documentUrl:url,
    documentToken:sample.documentToken,frames:[],observedAt:Date.now()},sender,()=>{});
  await new Promise(resolve=>setImmediate(resolve));await vm.runInContext("tabQueues['7']",second.context);
  const stored=(await session.get('tab:7'))['tab:7'];
  assert.equal(stored.player?.episode,1);assert.equal(stored.player.paused,true);
  const state=vm.runInContext("stateByTab['7']",second.context);
  const event=second.context.captureProgressEvent(state);
  assert.equal(second.context.progressEventCurrent(event,second.context.captureLocalWrite()),false);
  state.recognition={title:'Fixture',url};state.match={status:'ok',exact:true,animeId:101,completionMetadataReady:true,resolvedAt:Date.now()};
  requests.length=0;
  await second.context.queueHistoryUpdate(state,state.player,null);
  await second.context.maybeSyncProgress(state,true);
  await second.context.refreshCompletionMetadataForPlayback(state);
  assert.equal((await second.storage.local.get('watch-history'))['watch-history'],undefined);
  assert.equal(requests.length,0);
  sensor.replace();sensor.proof(2);const newer=sensor.progress().at(-1);
  second.chrome.runtime.onMessage.listener(newer,sender,()=>{});
  assert.equal(second.context.activePlayer(state),null, 'a newer receipt immediately fences the restored player');
  await new Promise(resolve=>setImmediate(resolve));await vm.runInContext("tabQueues['7']",second.context);
  assert.equal((await session.get('tab:7'))['tab:7'].player.episode,2);
});

test('Dream Cast fragment receipt uses the full current URL and rejects the old URL', () => {
  const {context}=loadServiceWorker({fetchImpl:async()=>({ok:true,status:200,json:async()=>({data:[]})})});
  const oldUrl='https://dreamerscast.com/home/release/621-test', newUrl=`${oldUrl}#chapter`;
  const scope={topFrame:true,documentId:'top',documentToken:'1234567890abcdef',documentUrl:newUrl};
  const sender={documentId:'top',frameId:0,tab:{id:7,url:newUrl}};
  context.fixtureScope=scope; context.fixtureUrl=newUrl;
  vm.runInContext("latestTopDocumentByTab.set('7',{...fixtureScope,url:fixtureUrl})",context);
  const message={type:'player-progress',playerSequence:1,mediaGeneration:1,playerInstanceId:'video-1'};
  assert.equal(context.captureDreamCastReceipt(message,sender,{...scope,documentUrl:oldUrl}),false);
  assert.equal(context.captureDreamCastReceipt(message,sender,scope),true);
  assert.equal(context.dreamCastMessageReceiptCurrent(message,sender,scope),true);
  assert.equal(context.dreamCastMessageReceiptCurrent(message,sender,{...scope,documentUrl:oldUrl}),false);
});

test('Dream Cast newer sensor receipt fences old progress before consent completes', async () => {
  const {context,storage,chrome}=loadServiceWorker({fetchImpl:async()=>({ok:true,status:200,json:async()=>({data:[]})})});
  const url='https://dreamerscast.com/home/release/621-test',token='1234567890abcdef',now=Date.now();
  const scope={topFrame:true,documentId:'top',documentToken:token,documentUrl:url,origin:'https://dreamerscast.com',topOrigin:'https://dreamerscast.com'};
  const sender={id:chrome.runtime.id,documentId:'top',frameId:0,url,tab:{id:7,url}};
  const player={episode:1,currentTime:100,duration:1200,playerSequence:1,mediaGeneration:1,playerInstanceId:'video-1',documentId:'top',frameId:0,frameUrl:url};
  context.seedState={tabId:7,topDocumentId:'top',navigationToken:token,pageUrl:url,sourceOrigin:scope.topOrigin,recognition:{title:'Primary',url},
    match:{status:'ok',exact:true,animeId:101},player,players:{'top:video-1':player},frames:[],frameReports:{},documents:{}};
  vm.runInContext("stateByTab['7']=seedState",context);
  assert.equal(context.captureDreamCastReceipt({type:'player-progress',playerSequence:1,mediaGeneration:1,playerInstanceId:'video-1'},sender,scope),true);
  const event=context.captureProgressEvent(context.seedState),binding=context.captureLocalWrite();assert.equal(context.progressEventCurrent(event,binding),true);
  const original=storage.local.get;let release;const blocked=new Promise(resolve=>{release=resolve});storage.local.get=async keys=>{if(keys==='privacy-consent')await blocked;return original(keys)};
  chrome.runtime.onMessage.listener({type:'player-progress',documentUrl:url,documentToken:token,observedAt:now,frameUrl:url,playerInstanceId:'video-1',playerSequence:2,mediaGeneration:2,
    episode:null,episodeAuthoritative:true,currentTime:null,duration:null,watched:false,paused:true,playing:false,locallyVisible:true,reason:'episode-change'},sender,()=>{});
  assert.equal(context.progressEventCurrent(event,binding),false);
  release();await new Promise(resolve=>setImmediate(resolve));await vm.runInContext("tabQueues['7']",context);
  assert.equal(Object.keys((await storage.local.get('watch-history'))['watch-history']?.records||{}).length,0);
});

test('Dream Cast receipts reject old documents and unrelated child progress', async () => {
  const {context}=loadServiceWorker({fetchImpl:async()=>({ok:true,status:200,json:async()=>({data:[]})})});
  const url='https://dreamerscast.com/home/release/621-test',token='1234567890abcdef';
  const scope={topFrame:true,documentId:'top-new',documentToken:token,documentUrl:url,origin:'https://dreamerscast.com',topOrigin:'https://dreamerscast.com'},sender={documentId:'top-new',frameId:0,tab:{id:7,url}};
  const player={episode:1,currentTime:100,duration:1200,playerSequence:1,mediaGeneration:1,playerInstanceId:'video-1',documentId:'top-new',frameId:0,frameUrl:url};
  context.seedState={tabId:7,topDocumentId:'top-new',navigationToken:token,pageUrl:url,sourceOrigin:scope.topOrigin,recognition:{title:'Primary',url},match:{status:'ok',exact:true,animeId:101},player,players:{},frames:[],frameReports:{},documents:{}};
  vm.runInContext("stateByTab['7']=seedState",context);const message={type:'player-progress',playerSequence:1,mediaGeneration:1,playerInstanceId:'video-1'};
  assert.equal(context.captureDreamCastReceipt(message,sender,scope),true);const binding=context.captureLocalWrite(),event=context.captureProgressEvent(context.seedState);assert.equal(context.progressEventCurrent(event,binding),true);
  assert.equal(context.captureDreamCastReceipt({...message,playerSequence:2},sender,{...scope,documentId:'top-old'}),false);assert.equal(context.progressEventCurrent(event,binding),true);
  assert.equal(context.captureDreamCastReceipt({...message,playerSequence:99},sender,{...scope,topFrame:false,documentId:'child'}),true);
  context.seedState.player={...player,documentId:'child',frameId:1};assert.equal(context.progressEventCurrent(context.captureProgressEvent(context.seedState),binding),false);
  const otherPage={...context.seedState,pageUrl:'https://example.org/watch',sourceOrigin:'https://example.org'};
  assert.equal(context.dreamCastProgressReceiptCurrent(context.captureProgressEvent(otherPage)),true);
  context.seedState.player=player;const manual={...context.seedState,player:{...player,episode:3,reason:'manual-history-sync'}};assert.equal(context.progressEventCurrent(context.captureProgressEvent(manual,context.seedState),binding),true);
  await context.disableTab(7);assert.equal(vm.runInContext("latestDreamCastReceiptByTab.has('7')",context),false);
});

test('Dream Cast unstarted new episode does not inherit playback or overwrite history', async () => {
  const {context,storage}=loadServiceWorker({fetchImpl:async()=>({ok:true,status:200,json:async()=>({data:[]})})});
  const url='https://dreamerscast.com/home/release/621-test',token='1234567890abcdef',now=Date.now();
  const scope={topFrame:true,documentId:'top',documentToken:token,documentUrl:url,origin:'https://dreamerscast.com',topOrigin:'https://dreamerscast.com'},sender={documentId:'top',frameId:0,tab:{id:7,url}};
  const previous={episode:1,currentTime:100,duration:1200,playerSequence:1,mediaGeneration:1,playerInstanceId:'video-1',documentId:'top',frameId:0,frameUrl:url,observedAt:now,playbackStarted:true,playing:true,locallyVisible:true};
  context.seedState={tabId:7,topDocumentId:'top',navigationToken:token,pageUrl:url,pageNavigationAt:now-100,sourceOrigin:scope.topOrigin,recognition:{title:'Primary',url},match:{status:'ok',exact:true,animeId:101,resolvedAt:now,completionMetadataReady:true},player:previous,players:{'top:video-1':previous},frames:[],frameReports:{},documents:{}};
  vm.runInContext("stateByTab['7']=seedState",context);
  const next={type:'player-progress',documentUrl:url,documentToken:token,frameUrl:url,playerInstanceId:'video-1',playerSequence:2,mediaGeneration:2,episode:2,episodeAuthoritative:true,currentTime:0,duration:1200,observedAt:now+1000,playbackStarted:false,playing:false,paused:true,watched:false,locallyVisible:true,reason:'episode-change'};
  assert.equal(context.captureDreamCastReceipt(next,sender,scope),true);context.queueSensorMessage(next,sender,scope);await vm.runInContext("tabQueues['7']",context);
  assert.equal(context.seedState.player.playbackStarted,false);
  assert.equal((await storage.local.get('watch-history'))['watch-history']?.records?.['primary::2'],undefined);
});

test('Dream Cast queued older sample is not published after newer invalidation', async () => {
  const {context,storage}=loadServiceWorker({fetchImpl:async()=>({ok:true,status:200,json:async()=>({data:[]})})});
  const url='https://dreamerscast.com/home/release/621-test',token='1234567890abcdef',now=Date.now();
  const scope={topFrame:true,documentId:'top',documentToken:token,documentUrl:url,origin:'https://dreamerscast.com',topOrigin:'https://dreamerscast.com'},sender={documentId:'top',frameId:0,tab:{id:7,url}};
  context.seedState={tabId:7,topDocumentId:'top',navigationToken:token,pageUrl:url,pageNavigationAt:now-100,sourceOrigin:scope.topOrigin,recognition:{title:'Primary',url},match:{status:'ok',exact:true,animeId:101,resolvedAt:now,completionMetadataReady:true},players:{},frames:[],frameReports:{},documents:{}};
  vm.runInContext("stateByTab['7']=seedState",context);let release;context.blockedQueue=new Promise(resolve=>{release=resolve});vm.runInContext("tabQueues['7']=blockedQueue",context);
  const common={type:'player-progress',frameUrl:url,documentUrl:url,documentToken:token,playerInstanceId:'video-1',mediaGeneration:1,observedAt:now,locallyVisible:true,episodeAuthoritative:true,reason:'episode-change'};
  const published=[];const original=storage.session.set.bind(storage.session);storage.session.set=async items=>{if(items['tab:7']?.player)published.push(items['tab:7'].player.episode);return original(items)};
  assert.equal(context.captureDreamCastReceipt({...common,playerSequence:1},sender,scope),true);context.queueSensorMessage({...common,playerSequence:1,episode:1,currentTime:100,duration:1200,watched:false,playing:true,paused:false},sender,scope);
  assert.equal(context.captureDreamCastReceipt({...common,playerSequence:2},sender,scope),true);context.queueSensorMessage({...common,playerSequence:2,episode:null,currentTime:null,duration:null,watched:false,playing:false,paused:true},sender,scope);
  release();await vm.runInContext("tabQueues['7']",context);assert.ok(!published.includes(1));assert.equal(context.seedState.players['top:video-1'].episode,null);
});

test('Dream Cast local clear removes an unpublished receipt', async () => {
  const {context}=loadServiceWorker({fetchImpl:async()=>({ok:true,status:200,json:async()=>({data:[]})})});
  const url='https://dreamerscast.com/home/release/621-test',token='1234567890abcdef',scope={topFrame:true,documentId:'top',documentToken:token,documentUrl:url,origin:'https://dreamerscast.com',topOrigin:'https://dreamerscast.com'};
  context.fixtureScope=scope;context.fixtureUrl=url;vm.runInContext("latestTopDocumentByTab.set('7',{...fixtureScope,url:fixtureUrl})",context);
  assert.equal(context.captureDreamCastReceipt({type:'player-progress',playerSequence:1,mediaGeneration:1,playerInstanceId:'video-1'},{tab:{id:7,url}},scope),true);
  assert.equal((await context.handlePopupRequest({type:'popup-delete-local-data'})).status,200);assert.equal(vm.runInContext("latestDreamCastReceiptByTab.has('7')",context),false);
});

test('Dream Cast watch time cannot cross a skipped media-source transition', async () => {
  for (const [nextGeneration,expected] of [[1,5],[2,0]]) {
    const {context,storage}=loadServiceWorker({fetchImpl:async()=>({ok:true,status:200,json:async()=>({data:[]})})});
    const url='https://dreamerscast.com/home/release/621-test',token='1234567890abcdef',now=Date.now();
    const scope={topFrame:true,documentId:'top',documentToken:token,documentUrl:url,origin:'https://dreamerscast.com',topOrigin:'https://dreamerscast.com'},sender={documentId:'top',frameId:0,tab:{id:7,url}};
    const previous={episode:1,currentTime:100,duration:1200,playerSequence:1,mediaGeneration:1,playerInstanceId:'video-1',documentId:'top',frameId:0,frameUrl:url,
      observedAt:now,playbackStarted:true,playing:true,paused:false,ended:false,seeking:false,watched:false,locallyVisible:true,reason:'timeupdate'};
    context.seedState={tabId:7,topDocumentId:'top',navigationToken:token,pageUrl:url,pageNavigationAt:now-100,sourceOrigin:scope.topOrigin,
      recognition:{title:'Primary',url},match:{status:'ok',exact:true,animeId:101,resolvedAt:now,completionMetadataReady:true},player:previous,players:{'top:video-1':previous},frames:[],frameReports:{},documents:{}};
    vm.runInContext("stateByTab['7']=seedState",context);
    const next={type:'player-progress',documentUrl:url,documentToken:token,frameUrl:url,playerInstanceId:'video-1',playerSequence:4,mediaGeneration:nextGeneration,
      episode:1,episodeAuthoritative:true,currentTime:105,duration:1200,observedAt:now+5000,playbackStarted:true,playing:false,paused:true,ended:false,seeking:false,watched:false,locallyVisible:true,reason:'pause'};
    assert.equal(context.captureDreamCastReceipt(next,sender,scope),true);context.queueSensorMessage(next,sender,scope);await vm.runInContext("tabQueues['7']",context);
    const history=(await storage.local.get('watch-history'))['watch-history'];assert.equal(history.records['primary::1'].watchedSeconds,expected);
  }
});

test('Dream Cast cold worker restores a matching document after rejecting an old one', async () => {
  const session=makeStorage(),url='https://dreamerscast.com/home/release/621-test',token='1234567890abcdef',now=Date.now();
  await session.set({'tab:7':{tabId:7,topDocumentId:'top-new',navigationToken:token,pageUrl:url,pageNavigationAt:now-100,sourceOrigin:'https://dreamerscast.com',
    recognition:{title:'Primary',url},match:{status:'ok',exact:true,animeId:101,resolvedAt:now,completionMetadataReady:true},players:{},frames:[],frameReports:{},documents:{}}});
  const {context,chrome,storage}=loadServiceWorker({sessionStorage:session,fetchImpl:async()=>({ok:true,status:200,json:async()=>({data:[]})})});
  const send=async(doc,documentToken)=>{const sender={id:chrome.runtime.id,documentId:doc,frameId:0,url,tab:{id:7,url}};
    chrome.runtime.onMessage.listener({type:'player-progress',documentUrl:url,documentToken,observedAt:now,frameUrl:url,playerInstanceId:'video-1',playerSequence:1,mediaGeneration:1,
      episode:1,episodeAuthoritative:true,currentTime:10,duration:1200,playbackStarted:true,watched:false,playing:true,paused:false,locallyVisible:true,reason:'play'},sender,()=>{});
    await new Promise(resolve=>setImmediate(resolve));await vm.runInContext("tabQueues['7']",context);};
  await send('top-old','oldtoken123456789');assert.equal((await storage.session.get('tab:7'))['tab:7'].topDocumentId,'top-new');
  await send('top-new',token);const state=(await storage.session.get('tab:7'))['tab:7'];assert.equal(state.player.episode,1);assert.equal(state.topDocumentId,'top-new');
});

test('actual legacy progress fails closed without an authenticated adoption snapshot', async () => {
  const posts = [];
  const { context } = loadServiceWorker({ historyFetchImpl: async () => (
    { ok: true, status: 200, json: async () => ({}) }
  ), fetchImpl: async (_url, options) => {
    if (options.method === 'POST') posts.push(options.body);
    return { ok: true, status: 200, json: async () => ({}) };
  } });
  context.activeSyncAccount = async () => ({ userId: 18 });
  const state = { sourceOrigin: 'https://source.example', match: { status: 'ok', exact: true, animeId: 101 },
    player: { playbackStarted: true, episode: 1, currentTime: 10, duration: 1200 } };
  await context.maybeSyncProgress(state, true);
  assert.deepEqual(posts, [], 'unsupported history contract must not fall back to a legacy writer');
});

function adoptionSnapshot(adopted = false) {
  return { user_id: 18, requested_anime_id: 101, effective_anime_id: 101,
    history_adopted: adopted, readiness: 'ready',
    foreground: { anime_id: 101, generation: 0, cycle_id: null } };
}

function adoptionState() {
  return { sourceOrigin: 'https://source.example', pageUrl: 'https://source.example/watch',
    topDocumentId: 'native-document-a', navigationToken: 'navigation-a',
    recognition: { title: 'Known anime' },
    match: { status: 'ok', exact: true, animeId: 101, type: 'TV', totalEpisodes: 12,
      releaseStatus: 'FINISHED', completionMetadataReady: true },
    player: { watched: true, playbackStarted: true, episode: 2, currentTime: 1000, duration: 1200 } };
}

const controllerHistoryId = '22222222-2222-4222-8222-222222222222';
const controllerCycleId = '33333333-3333-4333-8333-333333333333';
function controllerSnapshot(started = false) {
  const current = started ? { cycle_id: controllerCycleId, status: 'active', kind: 'rewatching',
    tracked_start_ordinal: 2, episode: 3, position_sec: 600, duration_sec: 1200, voice: null } : null;
  const state = { anime_id: 101, version: started ? 1 : 0, current,
    previously_completed: true, history_before_tracking_unknown: false,
    lifetime_completed_count: 1, completed_count_lower_bound: 1, tracked_completed_count: 1 };
  return { ...adoptionSnapshot(started), primary_history_id: controllerHistoryId,
    start_anime_id: 101, start_state: state, origins: started
      ? [{ history_id: controllerHistoryId, anime_id: 101, state }] : [],
    reconciliation_token: 'a'.repeat(64), previously_completed: true,
    foreground: { anime_id: 101, generation: started ? 1 : 0, cycle_id: started ? controllerCycleId : null },
    catalog: { anime_id: 101, title: 'Known anime', season: 'SUMMER', season_year: 2026 },
    totals: { started: started ? 2 : 1, completed: 1, cancelled: 0 } };
}

function prepareController(context, chrome) {
  const state = { ...adoptionState(), tabId: 71 };
  context.testHistoryState = state;
  vm.runInContext('stateByTab[71] = testHistoryState;', context);
  context.activeSyncAccount = async () => ({ userId: 18 });
  chrome.tabs.sendMessage = async (_tabId, message, options) => {
    if (message.type !== 'anireko-detector-status') return;
    assert.equal(options.documentId, 'native-document-a');
    return { ok: true, documentUrl: state.pageUrl, documentToken: state.navigationToken };
  };
  const send = (message) => new Promise((resolve) => {
    chrome.runtime.onMessage.listener(message,
      { id: chrome.runtime.id, url: `chrome-extension://${chrome.runtime.id}/popup.html` }, resolve);
  });
  return { state, send };
}

function naturalPlayer(position = 10, observedAt = 10000, extras = {}) {
  return { episode: 1, currentTime: position, duration: 1200, observedAt, watched: false,
    playing: true, paused: false, ended: false, seeking: false, playbackStarted: true,
    reason: 'timeupdate', documentId: 'frame-document-a', frameUrl: 'https://player.example/watch',
    playerInstanceId: 'native-video-a', ...extras };
}

function observedPlayer(context, state, ...args) {
  const previous = naturalPlayer(...args);
  const current = state.player;
  state.player = previous;
  context.recordWatchObservation(context.captureProgressEvent(state), context.captureLocalWrite());
  state.player = current;
  return previous;
}

function completeControllerSnapshot(started = false) {
  const snapshot = controllerSnapshot(started);
  snapshot.page = { has_more: false, next: null, origins_total: snapshot.origins.length };
  snapshot.totals.open = started ? 1 : 0;
  return snapshot;
}

test('manual sync cold-loads the active cycle and prefers live position over saved history', async () => {
  const posts = [];
  const snapshot = completeControllerSnapshot(true);
  snapshot.history_adopted = true;
  const { context, chrome, storage } = loadServiceWorker({
    fetchImpl: async () => { throw Error('unexpected_legacy_endpoint'); },
    historyFetchImpl: async (_url, options) => {
      if (options.method === 'POST') {
        const request = JSON.parse(options.body);
        posts.push(request);
        snapshot.start_state.version++;
        return { ok: true, status: 200, json: async () => ({ history_id: controllerHistoryId,
          anime_id: 101, foreground: snapshot.foreground, state: snapshot.start_state }) };
      }
      return { ok: true, status: 200, json: async () => snapshot };
    },
  });
  const { state } = prepareController(context, chrome);
  await storage.local.set({ 'watch-history': { records: {
    'known anime::12': { animeId: 101, episode: 12, position: 1200, duration: 1200,
      completed: true, lastWatchedAt: Date.now() },
  }, days: {} } });
  state.player = naturalPlayer(120, Date.now(), { episode: 5 });
  const result = await context.syncCurrentOrHistoryFromPopup(state);
  assert.equal(result.writeFailed, false);
  assert.equal(posts.length, 1);
  assert.equal(posts[0].command, 'progress');
  assert.equal(posts[0].cycle_id, snapshot.foreground.cycle_id);
  assert.equal(posts[0].episode, 5);
  assert.equal(posts[0].position_sec, 120);
});

test('ordinary watched ticks in an active cycle stay local even after the previous sync is more than five minutes old', async () => {
  let reads = 0;
  const { context, chrome } = loadServiceWorker({
    fetchImpl: async () => { throw Error('unexpected_network'); },
    historyFetchImpl: async (_url, options) => {
      assert.notEqual(options.method, 'POST');
      reads++;
      return { ok: true, status: 200, json: async () => completeControllerSnapshot(true) };
    },
  });
  const { state } = prepareController(context, chrome);
  state.player = naturalPlayer(1000, Date.now(), { episode: 2, watched: true });
  state.progressSync = { key: '101:2', at: Date.now() - 600_000, position: 990 };
  const binding = context.captureLocalWrite();
  await context.loadWatchController(context.captureProgressEvent(state), binding, 18);
  let accountChecks = 0;
  context.activeSyncAccount = async () => { accountChecks++; return { userId: 18 }; };
  for (let tick = 0; tick < 20; tick++) {
    state.player = naturalPlayer(1000 + tick, Date.now(), { episode: 2, watched: true });
    await context.maybeSyncProgress(state, false, binding);
  }
  assert.equal(reads, 1);
  assert.equal(accountChecks, 0);
});

for (const mode of ['pending', 'replayed', 'not-applied', 'cooldown', 'accepted before restart', 'explicit settlement']) test('native end during '+mode+' progress preserves its original cycle', async () => {
  const replay = mode !== 'pending';
  const rejected = mode === 'not-applied';
  const restarting = mode === 'accepted before restart';
  const explicit = mode === 'explicit settlement';
  const cooldown = mode === 'cooldown' || restarting;
  let requestHash;
  const posts = [];
  let enterPost, releasePost;
  const entered = new Promise(resolve => { enterPost = resolve; });
  const released = new Promise(resolve => { releasePost = resolve; });
  const snapshot = completeControllerSnapshot(true);
  snapshot.history_adopted = true;
  const transport = {
    fetchImpl: async () => { throw Error('unexpected_endpoint'); },
    historyFetchImpl: async (_url, options) => {
      if (options.method !== 'POST') return { ok: true, status: 200, json: async () => snapshot };
      const request = JSON.parse(options.body);
      if (request.operation === 'settle') {
        if (explicit) {
          enterPost();
          await released;
          snapshot.start_state.version++;
          snapshot.start_state.current.episode = posts[0].episode;
          snapshot.start_state.current.position_sec = posts[0].position_sec;
        }
        return { ok: true, status: 200, json: async () => ({ settlement_version: 1, outcome: rejected ? 'not_applied' : 'accepted',
          current_user_id: 18, history_id: request.history_id, anime_id: request.anime_id,
          command_id: request.command_id, original_operation: 'command', command_kind: 'progress',
          request_hash: requestHash }) };
      }
      posts.push(request);
      if (replay && posts.length === 1) return { ok: false, status: 503, json: async () => ({}) };
      if (!explicit && posts.length === (replay ? 2 : 1)) { enterPost(); await released; }
      snapshot.start_state.version++;
      snapshot.start_state.current.episode = posts.at(-1).episode;
      snapshot.start_state.current.position_sec = posts.at(-1).position_sec;
      if ((rejected || restarting) && posts.length === 2) return { ok: false, status: 409, json: async () => ({}) };
      return { ok: true, status: 200, json: async () => ({ history_id: controllerHistoryId,
        anime_id: 101, foreground: snapshot.foreground, state: snapshot.start_state }) };
    },
  };
  const { context, chrome, storage } = loadServiceWorker(transport);
  const { state } = prepareController(context, chrome);
  state.player = naturalPlayer(1198, Date.now(), { episode: 2, mediaGeneration: 1, watched: true });
  const binding = context.captureLocalWrite();
  await context.loadWatchController(context.captureProgressEvent(state), binding, 18);
  let first = context.maybeSyncProgress(state, true, binding);
  if (replay) {
    await first;
    await vm.runInContext('watchRecoveryFlight', context);
    state.player = naturalPlayer(1199, Date.now(), { episode: 2, mediaGeneration: 1, watched: true });
    await context.maybeSyncProgress(state, true, binding);
    assert.equal(posts.length, 1, 'unadmitted local observation must not replace the journal witness');
    const { operation: _operation, ...original } = posts[0];
    requestHash = await context.AniRekoWatchRequestHash.hash('history-command', original);
    if (explicit) {
      context.testSettlement = { id: 'test-settlement', commandId: original.command_id,
        userId: 18, revision: binding.revision };
      vm.runInContext('watchSettlementCapability = { ...testSettlement, generation: watchControllerGeneration }', context);
      first = context.settleWatchCommand(binding, 'test-settlement');
    } else if (!cooldown) {
      first = context.retryWatchCommand(binding, posts[0].command_id);
    }
  }
  if (!cooldown) await entered;
  state.player = naturalPlayer(1200, Date.now(), { episode: 2, mediaGeneration: 1, watched: true,
    ended: true, playing: false, paused: true, reason: 'ended' });
  const final = context.maybeSyncProgress(state, true, binding);
  if (cooldown) {
    await final;
    const pendingEnd = await storage.local.get('watch-deferred-end-v1');
    assert.equal(Object.keys(pendingEnd['watch-deferred-end-v1']).length, 1);
    if (restarting) {
      context.confirmDeferredEndPredecessor = async () => { throw Error('worker interrupted'); };
    }
    first = context.retryWatchCommand(binding, posts[0].command_id);
    await entered;
  }
  releasePost();
  if (restarting) {
    await assert.rejects(first, /worker interrupted/);
    const { 'watch-command-pending-v1': pending } = await storage.local.get('watch-command-pending-v1');
    assert.equal(pending.version, 2);
    assert.equal(pending.terminalOutcome.outcome, 'accepted');
    const restarted = loadServiceWorker({ ...transport, localStorage: storage.local });
    restarted.context.activeSyncAccount = async () => ({ userId: 18 });
    const newBinding = restarted.context.captureLocalWrite();
    assert.equal((await restarted.context.retryWatchCommand(newBinding, posts[0].command_id)).ok, true);
    restarted.context.recoverPendingWatch(newBinding);
    await vm.runInContext('watchRecoveryFlight', restarted.context);
  } else {
    await Promise.all([first, final]);
  }
  if (cooldown && !restarting) {
    vm.runInContext('watchRecoveryCheckAt = 0', context);
    context.recoverPendingWatch(binding);
    await vm.runInContext('watchRecoveryFlight', context);
  }
  assert.deepEqual(posts.map(request => [request.cycle_id, request.position_sec]), [
    [controllerCycleId, 1198], ...(replay && !explicit ? [[controllerCycleId, 1198]] : []), ...(rejected ? [] : [[controllerCycleId, 1200]]),
  ]);
  if (!rejected) assert.equal(posts.at(-1).expected_version, posts[0].expected_version + 1);
});

for (const mode of ['writing', 'replaying', 'failing', 'failing with a TV finale']) test('native movie end survives another tab '+mode+' progress', async () => {
  const posts = [];
  let signal, release;
  const entered = new Promise(resolve => { signal = resolve; });
  const held = new Promise(resolve => { release = resolve; });
  const first = completeControllerSnapshot(true);
  const movie = completeControllerSnapshot(true);
  const finale = mode === 'failing with a TV finale';
  const failing = mode.startsWith('failing');
  const episode = finale ? 12 : null;
  movie.requested_catalog_completion = { type: finale ? 'TV' : 'MOVIE', release_status: 'FINISHED',
    episodes_total: finale ? 12 : 1, release_episodes_total: finale ? 12 : 1 };
  movie.requested_anime_id = movie.effective_anime_id = movie.start_anime_id = 102;
  movie.foreground.anime_id = movie.catalog.anime_id = movie.start_state.anime_id = movie.origins[0].anime_id = 102;
  const movieCycle = '44444444-4444-4444-8444-444444444444';
  movie.foreground.cycle_id = movie.start_state.current.cycle_id = movieCycle;
  const rows = { 101: first, 102: movie };
  const { context, chrome } = loadServiceWorker({
    fetchImpl: async () => { throw Error('unexpected_endpoint'); },
    historyFetchImpl: async (url, options) => {
      if (options.method !== 'POST') {
        return { ok: true, status: 200, json: async () => rows[new URL(url).searchParams.get('anime_id')] };
      }
      const request = JSON.parse(options.body);
      posts.push(request);
      if (request.anime_id === 101) {
        signal(); await held;
        if (failing && posts.length === 1) return { ok: false, status: 503, json: async () => ({}) };
      }
      const row = rows[request.anime_id];
      row.start_state.version++;
      if (request.command === 'complete') {
        row.foreground.generation++;
        row.foreground.cycle_id = null;
        row.start_state.current = null;
      }
      return { ok: true, status: 200, json: async () => ({ history_id: controllerHistoryId,
        anime_id: request.anime_id, foreground: row.foreground, state: row.start_state }) };
    },
  });
  const { state: tabA } = prepareController(context, chrome);
  const tabB = { ...adoptionState(), tabId: 72, topDocumentId: 'native-document-b', navigationToken: 'navigation-b' };
  tabB.match = { ...tabB.match, animeId: 102, type: finale ? 'TV' : 'MOVIE', totalEpisodes: episode };
  context.tabB = tabB;
  vm.runInContext('stateByTab[72] = tabB', context);
  chrome.tabs.sendMessage = async (tabId, _message, options) => {
    const tab = tabId === 71 ? tabA : tabB;
    assert.equal(options.documentId, tab.topDocumentId);
    return { ok: true, documentUrl: tab.pageUrl, documentToken: tab.navigationToken };
  };
  tabA.player = naturalPlayer(200, 11000, { episode: 2 });
  tabB.player = naturalPlayer(599, 11000, { episode, duration: 600, watched: true });
  const binding = context.captureLocalWrite();
  await context.loadWatchController(context.captureProgressEvent(tabA), binding, 18);
  await context.loadWatchController(context.captureProgressEvent(tabB), binding, 18);
  let pendingA;
  if (mode === 'replaying') {
    const capture = context.captureCycleProgress(context.captureProgressEvent(tabA), binding);
    await capture.journal.admit(capture.intent);
    pendingA = context.retryWatchCommand(binding, capture.intent.request.command_id);
  } else {
    pendingA = context.maybeSyncProgress(tabA, true, binding);
  }
  await entered;
  tabB.player = naturalPlayer(600, 12000, { episode, duration: 600, watched: true,
    ended: true, playing: false, paused: true, reason: 'ended' });
  const pendingB = context.maybeSyncProgress(tabB, true, binding);
  await new Promise(setImmediate);
  release();
  await Promise.all([pendingA, pendingB]);
  await context.finalizeRemovedTab(72, binding);
  assert.deepEqual(posts.map(request => [request.anime_id, request.command, request.position_sec]),
    [[101, 'progress', 200], [102, 'complete', 600]], 'unrelated title completes before the retry');
  assert.equal(posts[1].cycle_id, movieCycle);
  if (failing) {
    assert.equal((await context.retryWatchCommand(binding, posts[0].command_id)).ok, true);
    assert.deepEqual(posts[2], posts[0], 'the parked title retains its exact original request');
  }
  const terminal = (await context.readWatchTerminals(binding))['18:102'];
  assert.equal(terminal.ended, true);
  assert.match(terminal.lineage, /^[a-f0-9]{64}$/u);
});

test('a stale deferred recovery cannot consume a newer end for the same cycle', async () => {
  const { context, storage } = loadServiceWorker({ fetchImpl: async () => { throw Error('unexpected_endpoint'); } });
  const binding = context.captureLocalWrite();
  const key = 'watch-deferred-end-v1';
  const cycle = '18:cycle';
  const old = { request: { command_id: 'old', episode: 2 } };
  const replacement = { request: { command_id: 'new', episode: 3 } };
  await context.updateDeferredWatchEnd(binding, cycle, old);
  await context.updateDeferredWatchEnd(binding, cycle, replacement);
  assert.equal(await context.updateDeferredWatchEnd(binding, cycle, null, 'old',
    () => { throw Error('stale recovery must not admit a write'); }), false);
  assert.deepEqual(JSON.parse(JSON.stringify((await storage.local.get(key))[key][cycle])), replacement);
  assert.equal(await context.updateDeferredWatchEnd(binding, cycle, null, 'new'), true);
  assert.equal((await storage.local.get(key))[key][cycle], undefined);
});

test('receipt confirmation is available to a deferred end saved after the receipt', async () => {
  const { context, storage } = loadServiceWorker({ fetchImpl: async () => { throw Error('unexpected_endpoint'); } });
  const binding = context.captureLocalWrite();
  const first = { command: 'progress', command_id: 'admitted-progress', cycle_id: controllerCycleId, expected_user_id: 18 };
  const key = 'watch-replay-progress-v1';
  const deferred = 'watch-deferred-end-v1';
  const cycle = '18:' + controllerCycleId;
  await storage.session.set({ [key]: { commandId: first.command_id } });
  await context.confirmDeferredEndPredecessor(binding, first);
  await storage.session.set({ [key]: { commandId: 'unrelated-progress' } });
  await context.confirmDeferredEndPredecessor(binding, { ...first, command_id: 'unrelated-progress',
    cycle_id: '44444444-4444-4444-8444-444444444444' });
  await context.updateDeferredWatchEnd(binding, cycle, { request: { command_id: 'end' },
    predecessorCommandId: 'different-progress', predecessorConfirmed: false });
  assert.equal((await storage.local.get(deferred))[deferred][cycle].predecessorConfirmed, false);
  await context.updateDeferredWatchEnd(binding, cycle, { request: { command_id: 'end' },
    predecessorCommandId: first.command_id, predecessorConfirmed: false });
  assert.equal((await storage.local.get(deferred))[deferred][cycle].predecessorConfirmed, true);
});

test('stored end recovery rotates titles and preserves its cooldown across worker restart', async () => {
  const reads = [];
  const transport = {
    fetchImpl: async () => { throw Error('unexpected_endpoint'); },
    historyFetchImpl: async (url, options) => {
      assert.notEqual(options.method, 'POST');
      reads.push(new URL(url).searchParams.get('anime_id'));
      return { ok: false, status: 503, json: async () => ({}) };
    },
  };
  let subject = loadServiceWorker(transport);
  const terminal = { ended: true, episode: 2, duration: 1200, lineage: 'a'.repeat(64),
    finalProgress: { originalDocument: { document_id: 'doc', navigation_token: 'nav' } } };
  await subject.storage.local.set({ 'watch-terminal-barriers-v1': { version: 1,
    byScope: { '18:101': { ...terminal, finalProgress: { ...terminal.finalProgress, anime_id: 101 } },
      '18:102': { ...terminal, finalProgress: { ...terminal.finalProgress, anime_id: 102 } } } } });
  const run = async function (now) {
    subject.context.activeSyncAccount = async () => ({ userId: 18 });
    subject.context.testClock = now;
    vm.runInContext('Date.now = () => testClock', subject.context);
    subject.context.recoverPendingWatch(subject.context.captureLocalWrite());
    await vm.runInContext('watchRecoveryFlight', subject.context);
  };
  const now = Date.now();
  await run(now);
  assert.deepEqual(reads, ['101']);
  subject = loadServiceWorker({ ...transport, localStorage: subject.storage.local });
  await run(now + 30000);
  assert.deepEqual(reads, ['101']);
  await run(now + 90000);
  assert.deepEqual(reads, ['101', '102']);
});

test('cycle progress reuses the journal refresh instead of reading history twice after POST', async () => {
  const methods = [];
  const snapshot = completeControllerSnapshot(true);
  snapshot.history_adopted = true;
  const { context, chrome } = loadServiceWorker({
    fetchImpl: async () => { throw Error('unexpected_endpoint'); },
    historyFetchImpl: async (_url, options) => {
      methods.push(options.method || 'GET');
      if (options.method !== 'POST') return { ok: true, status: 200, json: async () => snapshot };
      const request = JSON.parse(options.body);
      assert.equal(request.command, 'progress');
      snapshot.start_state.version++;
      return { ok: true, status: 200, json: async () => ({ history_id: controllerHistoryId,
        anime_id: 101, foreground: snapshot.foreground, state: snapshot.start_state }) };
    },
  });
  const { state } = prepareController(context, chrome);
  state.player = naturalPlayer(15, Date.now());
  const binding = context.captureLocalWrite();
  await context.loadWatchController(context.captureProgressEvent(state), binding, 18);
  await context.maybeSyncProgress(state, true, binding);
  assert.deepEqual(methods, ['GET', 'POST', 'GET']);
});

test('native play advancing to pause or end proves playback before the first timeupdate', () => {
  const { context, chrome } = loadServiceWorker({ fetchImpl: async () => { throw Error('unexpected_network'); } });
  const { state } = prepareController(context, chrome);
  for (const reason of ['pause', 'ended']) {
    state.player = naturalPlayer(reason === 'ended' ? 1200 : 1199, 13000, {
      reason, paused: true, playing: false, ended: reason === 'ended', watched: true,
    });
    const previous = observedPlayer(context, state, 1197, 10000, { reason: 'play', watched: true });
    const natural = context.naturalWatchInterval(context.captureProgressEvent(state), previous);
    assert.equal(natural?.tail, true);
    assert.equal(natural?.afterPlay, true);
    assert.equal(context.naturalWatchInterval(context.captureProgressEvent(state), previous), null);
  }
});

test('natural start proof rejects seek-open, pauses, synthetic media, replacements and an initial position', () => {
  const { context, chrome } = loadServiceWorker({ fetchImpl: async () => { throw Error('unexpected_network'); } });
  const { state } = prepareController(context, chrome);
  state.player = naturalPlayer(15, 15000);
  const captured = () => context.captureProgressEvent(state);
  assert.ok(context.naturalWatchInterval(captured(), observedPlayer(context, state)));
  assert.equal(context.naturalWatchInterval(captured(), naturalPlayer()), null, 'unobserved samples cannot authorize Start');
  assert.equal(context.naturalWatchInterval(captured(), null), null);
  for (const change of [{ seeking: true }, { seeking: undefined }, { paused: true }, { playing: false },
    { ended: true }, { watched: true }, { reason: 'seeked' }, { episode: 2 },
    { playerInstanceId: 'replacement' }, { documentId: 'replacement' }, { currentTime: 200 }]) {
    state.player = naturalPlayer(15, 15000, change);
    assert.equal(context.naturalWatchInterval(captured(), observedPlayer(context, state)), null, JSON.stringify(change));
  }
  state.player = naturalPlayer(15, 15000);
  const saved = context.captureProgressEvent({ ...state, player: { ...state.player } }, state);
  assert.equal(context.naturalWatchInterval(saved, observedPlayer(context, state)), null);
  const stale = observedPlayer(context, state);
  context.invalidateWatchController();
  assert.equal(context.naturalWatchInterval(captured(), stale), null, 'mapping invalidation requires new samples');
  const oldAccount = observedPlayer(context, state);
  vm.runInContext('localWriteRevision = crypto.randomUUID()', context);
  assert.equal(context.naturalWatchInterval(captured(), oldAccount), null, 'another account cannot inherit playback proof');
});

test('actual automatic Start needs no popup, preserves previous completion and only future media is progress', async () => {
  const posts = []; let started = false;
  const subject = loadServiceWorker({ historyFetchImpl: async (_url, options) => {
    if (options.method === 'POST') {
      const request = JSON.parse(options.body); posts.push(request); started = true;
      const snapshot = completeControllerSnapshot(true);
      return { ok: true, status: 200, json: async () => ({ history_id: controllerHistoryId,
        anime_id: 101, foreground: snapshot.foreground, state: snapshot.start_state }) };
    }
    return { ok: true, status: 200, json: async () => completeControllerSnapshot(started) };
  }, fetchImpl: async () => { throw Error('legacy_or_other_endpoint'); } });
  const { state } = prepareController(subject.context, subject.chrome);
  state.player = naturalPlayer(15, 15000);
  await subject.context.maybeSyncProgress(state, true, undefined, state, observedPlayer(subject.context, state));
  assert.deepEqual(posts.map(request => request.command), ['start']);
  assert.equal(posts[0].expected_foreground_generation, 0);
  assert.equal(posts[0].expected_version, 0);
  assert.equal((await subject.storage.local.get('watch-command-pending-v1'))['watch-command-pending-v1'], undefined);
  state.player = naturalPlayer(20, 20000);
  await subject.context.maybeSyncProgress(state, true, undefined, state, observedPlayer(subject.context, state, 15, 15000));
  assert.deepEqual(posts.map(request => request.command), ['start', 'progress']);
  assert.equal(posts[1].position_sec, 20);
  assert.equal(completeControllerSnapshot(true).start_state.previously_completed, true);
  assert.equal(completeControllerSnapshot(true).totals.completed, 1, 'a start is not another completion');
});

test('automatic Start fails closed on partial origins, competing paused, reconciliation and unknown pagination', async () => {
  for (const defect of ['partial', 'missing-page', 'paused', 'reconciliation']) {
    const snapshot = completeControllerSnapshot();
    if (defect === 'partial') snapshot.page.has_more = true;
    if (defect === 'missing-page') delete snapshot.page;
    if (defect === 'reconciliation') snapshot.readiness = 'reconciliation_required';
    if (defect === 'paused') {
      const origin = completeControllerSnapshot(true).origins[0]; origin.state.current.status = 'paused';
      snapshot.origins = [origin]; snapshot.page.origins_total = 1; snapshot.totals.open = 1;
    }
    const posts = [];
    const subject = loadServiceWorker({ historyFetchImpl: async (_url, options) => {
      if (options.method === 'POST') posts.push(options.body);
      return { ok: true, status: 200, json: async () => snapshot };
    }, fetchImpl: async () => { throw Error('unexpected_endpoint'); } });
    const { state } = prepareController(subject.context, subject.chrome);
    state.player = naturalPlayer(15, 15000);
    await subject.context.maybeSyncProgress(state, true, undefined, state, observedPlayer(subject.context, state));
    assert.deepEqual(posts, [], defect);
  }
});

test('terminal barrier survives worker restart and prevents Complete80 backseek from starting the same episode', async () => {
  const posts = []; const snapshot = completeControllerSnapshot();
  snapshot.history_adopted = true;
  const transport = { historyFetchImpl: async (_url, options) => {
    if (options.method === 'POST') posts.push(options.body);
    return { ok: true, status: 200, json: async () => snapshot };
  }, fetchImpl: async () => { throw Error('unexpected_endpoint'); } };
  const first = loadServiceWorker(transport);
  const initial = prepareController(first.context, first.chrome);
  initial.state.player = naturalPlayer(960, 15000, { episode: 12, watched: true });
  await first.context.maybeSyncProgress(initial.state, true);
  const stored = (await first.storage.local.get('watch-terminal-barriers-v1'))['watch-terminal-barriers-v1'];
  assert.equal(stored.byScope['18:101'].episode, 12);
  const second = loadServiceWorker({ ...transport, localStorage: first.storage.local });
  const restarted = prepareController(second.context, second.chrome);
  restarted.state.player = naturalPlayer(15, 25000, { episode: 12 });
  await second.context.maybeSyncProgress(restarted.state, true, undefined, restarted.state,
    observedPlayer(second.context, restarted.state, 10, 20000, { episode: 12 }));
  assert.deepEqual(posts, [], 'new document and below80 are not a new repeat proof');
});

test('episode1 at80 is not an anime-terminal barrier and natural episode2 may start ordinary tracking', async () => {
  const posts = []; let started = false;
  const subject = loadServiceWorker({ historyFetchImpl: async (_url, options) => {
    const snapshot = completeControllerSnapshot(started); snapshot.previously_completed = false;
    if (options.method === 'POST') {
      posts.push(JSON.parse(options.body)); started = true;
      const current = completeControllerSnapshot(true);
      return { ok: true, status: 200, json: async () => ({ history_id: controllerHistoryId,
        anime_id: 101, foreground: current.foreground, state: current.start_state }) };
    }
    return { ok: true, status: 200, json: async () => snapshot };
  }, fetchImpl: async () => { throw Error('unexpected_endpoint'); } });
  const { state } = prepareController(subject.context, subject.chrome);
  state.match.totalEpisodes = 2;
  state.player = naturalPlayer(960, 15000, { watched: true });
  await subject.context.maybeSyncProgress(state, true);
  assert.equal((await subject.storage.local.get('watch-terminal-barriers-v1'))['watch-terminal-barriers-v1'], undefined);
  state.player = naturalPlayer(15, 25000, { episode: 2 });
  await subject.context.maybeSyncProgress(state, true, undefined, state, observedPlayer(subject.context, state, 10, 20000, { episode: 2 }));
  assert.deepEqual(posts.map(request => request.command), ['start']);
});

test('lost automatic Start ACK retains one original intent and never replays or creates a replacement', async () => {
  const posts = [];
  const subject = loadServiceWorker({ historyFetchImpl: async (_url, options) => {
    if (options.method === 'POST') { posts.push(options.body); throw Error('lost_ack'); }
    return { ok: true, status: 200, json: async () => completeControllerSnapshot() };
  }, fetchImpl: async () => { throw Error('unexpected_endpoint'); } });
  const { state } = prepareController(subject.context, subject.chrome);
  state.player = naturalPlayer(15, 15000);
  await subject.context.maybeSyncProgress(state, true, undefined, state, observedPlayer(subject.context, state));
  const pending = (await subject.storage.local.get('watch-command-pending-v1'))['watch-command-pending-v1'];
  state.player = naturalPlayer(20, 20000);
  await subject.context.maybeSyncProgress(state, true, undefined, state, observedPlayer(subject.context, state, 15, 15000));
  assert.equal(posts.length, 1);
  assert.deepEqual((await subject.storage.local.get('watch-command-pending-v1'))['watch-command-pending-v1'], pending);
});

test('automatic recovery replays the original once after the persisted deadline, including worker restart', async () => {
  const posts = [];
  const first = loadServiceWorker({ historyFetchImpl: async (_url, options) => {
    if (options.method === 'POST') { posts.push(options.body); throw Error('lost_ack'); }
    return { ok: true, status: 200, json: async () => completeControllerSnapshot() };
  }, fetchImpl: async () => { throw Error('unexpected_endpoint'); } });
  const { state } = prepareController(first.context, first.chrome);
  state.player = naturalPlayer(15, 15000);
  await first.context.maybeSyncProgress(state, true, undefined, state, observedPlayer(first.context, state));
  await new Promise(resolve => setImmediate(resolve));
  const original = (await first.storage.local.get('watch-command-pending-v1'))['watch-command-pending-v1'];
  assert.equal(posts.length, 1);
  await first.storage.local.set({ 'watch-recovery-v1': { commandId: original.request.command_id, nextAt: Date.now() + 60000 } });
  const second = loadServiceWorker({ localStorage: first.storage.local, historyFetchImpl: async (_url, options) => {
    if (options.method === 'POST') {
      posts.push(options.body);
      return { ok: true, status: 200, json: async () => ({ history_id: controllerHistoryId,
        anime_id: 101, foreground: controllerSnapshot(true).foreground, state: controllerSnapshot(true).start_state }) };
    }
    return { ok: true, status: 200, json: async () => controllerSnapshot(true) };
  }, fetchImpl: async () => { throw Error('unexpected_endpoint'); } });
  prepareController(second.context, second.chrome);
  second.context.recoverPendingWatch(second.context.captureLocalWrite());
  await vm.runInContext('watchRecoveryFlight', second.context);
  assert.equal(posts.length, 1, 'restart preserves the retry deadline');
  await second.storage.local.set({ 'watch-recovery-v1': { commandId: original.request.command_id, nextAt: 0 } });
  vm.runInContext('watchRecoveryCheckAt = 0', second.context);
  second.context.recoverPendingWatch(second.context.captureLocalWrite());
  second.context.recoverPendingWatch(second.context.captureLocalWrite());
  await vm.runInContext('watchRecoveryFlight', second.context);
  assert.equal(posts.length, 2, 'simultaneous events send only one retry');
  assert.equal(posts[1], posts[0], 'retry preserves the original body and UUID');
  assert.equal((await second.storage.local.get('watch-command-pending-v1'))['watch-command-pending-v1'], undefined);
});

test('a permanently invalid manual retry settles before releasing its journal slot', async () => {
  const operations = [];
  let context;
  const worker = loadServiceWorker({ historyFetchImpl: async (_url, options) => {
    if (options.method !== 'POST') {
      operations.push('GET');
      return { ok: true, status: 200, json: async () => completeControllerSnapshot() };
    }
    const { operation, ...request } = JSON.parse(options.body);
    operations.push(operation);
    if (operation === 'command') return { ok: false, status: 400, json: async () => ({}) };
    return { ok: true, status: 200, json: async () => ({ settlement_version: 1, outcome: 'not_applied',
      current_user_id: 18, history_id: request.history_id, anime_id: request.anime_id,
      command_id: request.command_id, original_operation: 'command', command_kind: request.command,
      request_hash: await context.AniRekoWatchRequestHash.hash('history-command', request) }) };
  } });
  context = worker.context;
  const { state } = prepareController(context, worker.chrome);
  state.player = naturalPlayer(15, 15000);
  await context.maybeSyncProgress(state, true, undefined, state, observedPlayer(context, state));
  const key = 'watch-command-pending-v1';
  const original = (await worker.storage.local.get(key))[key];
  assert.ok(original);
  operations.length = 0;
  const result = await context.retryWatchCommand(context.captureLocalWrite(), original.request.command_id, true);
  assert.equal(result.ok, true);
  assert.deepEqual(operations, ['command', 'settle', 'GET']);
  assert.equal((await worker.storage.local.get(key))[key], undefined);
});

test('automatic recovery retains pending and server backoff after a rate limit', async () => {
  const posts = [];
  const first = loadServiceWorker({ historyFetchImpl: async (_url, options) => {
    if (options.method === 'POST') { posts.push(options.body); throw Error('lost_ack'); }
    return { ok: true, status: 200, json: async () => completeControllerSnapshot() };
  }, fetchImpl: async () => { throw Error('unexpected_endpoint'); } });
  const { state } = prepareController(first.context, first.chrome);
  state.player = naturalPlayer(15, 15000);
  await first.context.maybeSyncProgress(state, true, undefined, state, observedPlayer(first.context, state));
  await new Promise(resolve => setImmediate(resolve));
  const original = (await first.storage.local.get('watch-command-pending-v1'))['watch-command-pending-v1'];
  await first.storage.local.set({ 'watch-recovery-v1': { commandId: original.request.command_id, nextAt: 0 } });
  const limited = loadServiceWorker({ localStorage: first.storage.local, historyFetchImpl: async (_url, options) => {
    if (options.method === 'POST') {
      posts.push(options.body);
      return { ok: false, status: 429, headers: { get: () => '3600' }, json: async () => ({}) };
    }
    return { ok: true, status: 200, json: async () => controllerSnapshot() };
  }, fetchImpl: async () => { throw Error('unexpected_endpoint'); } });
  prepareController(limited.context, limited.chrome);
  limited.context.recoverPendingWatch(limited.context.captureLocalWrite());
  await vm.runInContext('watchRecoveryFlight', limited.context);
  const cooldown = (await limited.storage.local.get('watch-recovery-v1'))['watch-recovery-v1'];
  assert.ok(cooldown.nextAt >= Date.now() + 3590000, 'server retry-after is retained');
  assert.deepEqual((await limited.storage.local.get('watch-command-pending-v1'))['watch-command-pending-v1'], original);
  const restarted = loadServiceWorker({ localStorage: first.storage.local, historyFetchImpl: async () => {
    throw Error('must_not_retry_before_deadline');
  }, fetchImpl: async () => { throw Error('unexpected_endpoint'); } });
  prepareController(restarted.context, restarted.chrome);
  restarted.context.recoverPendingWatch(restarted.context.captureLocalWrite());
  await vm.runInContext('watchRecoveryFlight', restarted.context);
  assert.equal(posts.length, 2);
});

test('initial history POST Retry-After survives worker restart until the exact deadline', async () => {
  const calls = [];
  const retryAfterSeconds = 3600;
  const now = Date.now();
  const first = loadServiceWorker({ historyFetchImpl: async (_url, init) => {
    calls.push({ method: init.method ?? 'GET', body: init.body });
    if (init.method === 'POST') return { ok: false, status: 429,
      headers: { get: key => key === 'Retry-After' ? String(retryAfterSeconds) : null },
      json: async () => ({ error: 'rate_limited' }) };
    return { ok: true, status: 200, json: async () => controllerSnapshot() };
  }, fetchImpl: async () => { throw new Error('unexpected_endpoint'); } });
  first.context.testClock = now;
  vm.runInContext('Date.now = () => testClock', first.context);
  const { send } = prepareController(first.context, first.chrome);
  const revision = (await first.context.handlePopupRequest({ type: 'popup-runtime-info' })).payload.localWriteRevision;
  const read = await send({ type: 'popup-watch-history', tabId: 71, expectedRevision: revision });
  const result = await send({ type: 'popup-watch-command', expectedRevision: revision,
    capabilityId: read.payload.actions.find(action => action.command === 'start').capabilityId });
  assert.equal(result.payload.pending, true);
  assert.deepEqual(calls.map(call => call.method), ['GET', 'POST']);
  const pending = (await first.storage.local.get('watch-command-pending-v1'))['watch-command-pending-v1'];
  assert.equal(pending.request.command_id, JSON.parse(calls[1].body).command_id);
  const deadline = now + retryAfterSeconds * 1000;
  const cooldown = (await first.storage.local.get('watch-recovery-v1'))['watch-recovery-v1'];
  assert.equal(cooldown?.commandId, pending.request.command_id);
  assert.equal(cooldown.nextAt, deadline);

  const restarted = loadServiceWorker({ localStorage: first.storage.local, historyFetchImpl: async (_url, init) => {
    calls.push({ method: init.method ?? 'GET', body: init.body });
    const snapshot = controllerSnapshot(true);
    return { ok: true, status: 200, json: async () => init.method === 'POST' ? {
      history_id: controllerHistoryId, anime_id: 101, foreground: snapshot.foreground, state: snapshot.start_state,
    } : snapshot };
  }, fetchImpl: async () => { throw new Error('unexpected_endpoint'); } });
  prepareController(restarted.context, restarted.chrome);
  restarted.context.testClock = deadline - 1;
  vm.runInContext('Date.now = () => testClock', restarted.context);
  restarted.context.recoverPendingWatch(restarted.context.captureLocalWrite());
  await vm.runInContext('watchRecoveryFlight', restarted.context);
  assert.deepEqual(calls.map(call => call.method), ['GET', 'POST']);
  assert.deepEqual((await restarted.storage.local.get('watch-command-pending-v1'))['watch-command-pending-v1'], pending);

  restarted.context.testClock = deadline;
  restarted.context.recoverPendingWatch(restarted.context.captureLocalWrite());
  await vm.runInContext('watchRecoveryFlight', restarted.context);
  assert.deepEqual(calls.map(call => call.method), ['GET', 'POST', 'POST', 'GET']);
  assert.equal(calls[2].body, calls[1].body);
  assert.equal((await restarted.storage.local.get('watch-command-pending-v1'))['watch-command-pending-v1'], undefined);
});

test('restart honors Retry-After and then sends only the latest deferred position', async () => {
  const calls = [];
  const now = Date.now();
  const deadline = now + 3_600_000;
  const snapshot = completeControllerSnapshot(true);
  snapshot.history_adopted = true;
  let notifyFirstPost;
  let releaseFirstPost;
  const firstPost = new Promise(resolve => { notifyFirstPost = resolve; });
  const pendingResponse = new Promise(resolve => { releaseFirstPost = resolve; });
  const transport = {
    fetchImpl: async () => { throw Error('unexpected_endpoint'); },
    historyFetchImpl: async (_url, init) => {
      const request = init.body && JSON.parse(init.body);
      calls.push(request || 'read');
      if (!request) return { ok: true, status: 200, json: async () => snapshot };
      const attempt = calls.filter(call => call !== 'read').length;
      if (attempt === 1) {
        notifyFirstPost();
        await pendingResponse;
        return { ok: false, status: 429, headers: { get: key => key === 'Retry-After' ? '3600' : null },
          json: async () => ({ error: 'rate_limited' }) };
      }
      if (attempt === 3) {
        return { ok: false, status: 429, headers: { get: key => key === 'Retry-After' ? '7200' : null },
          json: async () => ({ error: 'rate_limited' }) };
      }
      snapshot.start_state.version++;
      Object.assign(snapshot.start_state.current, { episode: request.episode,
        position_sec: request.position_sec, duration_sec: request.duration_sec, voice: request.voice });
      return { ok: true, status: 200, json: async () => ({ history_id: controllerHistoryId,
        anime_id: 101, foreground: snapshot.foreground, state: snapshot.start_state }) };
    },
  };
  function clock(subject, time) {
    subject.context.testClock = time;
    vm.runInContext('Date.now = () => testClock', subject.context);
  }
  const first = loadServiceWorker(transport);
  clock(first, now);
  const { state } = prepareController(first.context, first.chrome);
  state.player = naturalPlayer(100, now, { reason: 'pause' });
  const binding = first.context.captureLocalWrite();
  await first.context.loadWatchController(first.context.captureProgressEvent(state), binding, 18);
  const firstWrite = first.context.maybeSyncProgress(state, true, binding);
  await firstPost;
  state.player = naturalPlayer(105, now + 1, { reason: 'pause' });
  const inFlightBoundary = first.context.maybeSyncProgress(state, true, binding);
  for (let turn = 0; turn < 10; turn++) await new Promise(resolve => setImmediate(resolve));
  const deferredKey = 'watch-deferred-end-v1';
  const deferred = (await first.storage.local.get(deferredKey))[deferredKey] || {};
  releaseFirstPost();
  await Promise.all([firstWrite, inFlightBoundary]);
  assert.equal(Object.values(deferred)[0]?.request.position_sec, 105);
  await vm.runInContext('watchRecoveryFlight', first.context);
  const requests = () => calls.filter(call => call !== 'read');
  for (const position of [110, 120, 100]) {
    state.player = naturalPlayer(position, now + 200, { reason: 'pause', voice: 'Alternate Voice' });
    await first.context.maybeSyncProgress(state, true, binding);
  }
  assert.deepEqual(requests().map(call => call.position_sec), [100]);

  const restarted = loadServiceWorker({ ...transport, localStorage: first.storage.local });
  clock(restarted, deadline - 1);
  prepareController(restarted.context, restarted.chrome);
  const recover = async (subject = restarted) => {
    subject.context.recoverPendingWatch(subject.context.captureLocalWrite());
    await vm.runInContext('watchRecoveryFlight', subject.context);
  };
  const before = calls.length;
  for (let attempt = 0; attempt < 20; attempt++) await recover();
  assert.equal(calls.length, before);

  clock(restarted, deadline);
  await recover();
  assert.deepEqual(requests().map(call => call.position_sec), [100, 100, 100]);
  assert.deepEqual(requests()[0], requests()[1]);
  assert.equal(requests()[2].expected_version, requests()[1].expected_version + 1);
  assert.notEqual(requests()[2].command_id, requests()[1].command_id);
  assert.equal(requests()[2].voice, 'Alternate Voice');
  const finalDeadline = deadline + 7_200_000;
  const afterSecondRestart = loadServiceWorker({ ...transport, localStorage: restarted.storage.local });
  prepareController(afterSecondRestart.context, afterSecondRestart.chrome);
  clock(afterSecondRestart, finalDeadline - 1);
  const throttled = calls.length;
  for (let attempt = 0; attempt < 20; attempt++) await recover(afterSecondRestart);
  assert.equal(calls.length, throttled);
  clock(afterSecondRestart, finalDeadline);
  await recover(afterSecondRestart);
  assert.deepEqual(requests().map(call => call.position_sec), [100, 100, 100, 100]);
  assert.deepEqual(requests()[2], requests()[3]);
  const after = calls.length;
  for (let attempt = 0; attempt < 20; attempt++) await recover(afterSecondRestart);
  assert.equal(calls.length, after);
});

test('automatic recovery settles a 409 only with newer foreground or origin CAS in the original scope', async (t) => {
  for (const scenario of ['advanced-foreground', 'advanced-origin', 'other-origin', 'unchanged', 'other-effective-root']) {
    await t.test(scenario, async () => {
      const calls = [];
      let recovering = false;
      const transport = { historyFetchImpl: async (url, init) => {
        const { searchParams } = new URL(url);
        const wire = init.body && JSON.parse(init.body);
        calls.push({ operation: wire?.operation ?? init.method ?? 'GET', body: init.body,
          animeId: searchParams.get('anime_id'), userId: searchParams.get('expected_user_id') });
        if (wire?.operation === 'command') {
          if (!recovering) throw new Error('lost_ack');
          return { ok: false, status: 409, json: async () => ({ error: 'history_conflict' }) };
        }
        if (wire?.operation === 'settle') {
          const original = { ...wire }; delete original.operation;
          return { ok: true, status: 200, json: async () => ({ settlement_version: 1, outcome: 'not_applied',
            current_user_id: 18, history_id: wire.history_id, anime_id: wire.anime_id, command_id: wire.command_id,
            original_operation: 'command', command_kind: 'start',
            request_hash: await subject.context.AniRekoWatchRequestHash.hash('history-command', original) }) };
        }
        const foregroundAdvanced = recovering && ['advanced-foreground', 'other-effective-root'].includes(scenario);
        const snapshot = controllerSnapshot(foregroundAdvanced);
        if (foregroundAdvanced) snapshot.start_state.version = 0;
        if (recovering && ['advanced-origin', 'other-origin'].includes(scenario)) {
          const origin = controllerSnapshot(true).origins[0];
          snapshot.primary_history_id = '11111111-1111-4111-8111-111111111111';
          if (scenario === 'other-origin') origin.history_id = snapshot.primary_history_id;
          snapshot.origins = [origin];
        }
        if (recovering && scenario === 'other-effective-root') {
          snapshot.effective_anime_id = 202;
          snapshot.foreground.anime_id = 202;
        }
        return { ok: true, status: 200, json: async () => snapshot };
      }, fetchImpl: async () => { throw new Error('unexpected_endpoint'); } };
      const subject = loadServiceWorker(transport);
      const { send } = prepareController(subject.context, subject.chrome);
      const revision = (await subject.context.handlePopupRequest({ type: 'popup-runtime-info' })).payload.localWriteRevision;
      const read = await send({ type: 'popup-watch-history', tabId: 71, expectedRevision: revision });
      const result = await send({ type: 'popup-watch-command', expectedRevision: revision,
        capabilityId: read.payload.actions.find(action => action.command === 'start').capabilityId });
      assert.equal(result.ok, false);
      const pending = (await subject.storage.local.get('watch-command-pending-v1'))['watch-command-pending-v1'];
      assert.equal(pending.request.expected_foreground_generation, 0);
      assert.equal(pending.request.expected_version, 0);
      await subject.storage.local.set({ 'watch-recovery-v1': { commandId: pending.request.command_id, nextAt: 0 } });
      recovering = true;
      const restarted = loadServiceWorker({ ...transport, localStorage: subject.storage.local });
      prepareController(restarted.context, restarted.chrome);
      restarted.context.recoverPendingWatch(restarted.context.captureLocalWrite());
      await vm.runInContext('watchRecoveryFlight', restarted.context);

      const stale = ['advanced-foreground', 'advanced-origin'].includes(scenario);
      assert.deepEqual(calls.map(call => call.operation), stale
        ? ['GET', 'command', 'command', 'GET', 'settle', 'GET'] : ['GET', 'command', 'command', 'GET']);
      assert.equal(calls[2].body, calls[1].body);
      assert.equal(calls[3].animeId, '101');
      assert.equal(calls[3].userId, '18');
      const remaining = (await subject.storage.local.get('watch-command-pending-v1'))['watch-command-pending-v1'];
      if (stale) {
        const command = JSON.parse(calls[1].body);
        assert.deepEqual(JSON.parse(calls[4].body), { ...command, operation: 'settle' },
          'settlement must preserve original request');
        assert.equal(calls[5].animeId, '101');
        assert.equal(calls[5].userId, '18');
        assert.equal(remaining, undefined);
      } else {
        assert.deepEqual(remaining, pending);
      }
    });
  }
});

test('an acknowledged Start stays journaled when stop cleanup fails and the next retry only reads', async () => {
  const calls = [];
  const posts = [];
  const subject = loadServiceWorker({ historyFetchImpl: async (_url, init) => {
    calls.push(init.method ?? 'GET');
    if (init.method === 'POST') {
      posts.push(init.body);
      if (posts.length === 1) throw new Error('lost_ack');
      const snapshot = controllerSnapshot(true);
      return { ok: true, status: 200, json: async () => ({ history_id: controllerHistoryId,
        anime_id: 101, foreground: snapshot.foreground, state: snapshot.start_state }) };
    }
    return { ok: true, status: 200, json: async () => controllerSnapshot(posts.length > 1) };
  }, fetchImpl: async () => { throw new Error('unexpected_endpoint'); } });
  const { send } = prepareController(subject.context, subject.chrome);
  const revision = (await subject.context.handlePopupRequest({ type: 'popup-runtime-info' })).payload.localWriteRevision;
  const read = await send({ type: 'popup-watch-history', tabId: 71, expectedRevision: revision });
  await send({ type: 'popup-watch-command', expectedRevision: revision,
    capabilityId: read.payload.actions.find(action => action.command === 'start').capabilityId });
  const pendingKey = 'watch-command-pending-v1';
  const pending = (await subject.storage.local.get(pendingKey))[pendingKey];
  const stopKey = 'watch-manual-stop:18:101:71';
  const otherStopKey = 'watch-manual-stop:18:101:72';
  const stop = { documentId: pending.binding.document_id, navigationToken: pending.binding.navigation_token };
  await subject.storage.session.set({ [stopKey]: stop, [otherStopKey]: { ...stop, documentId: 'another-document' } });
  const remove = subject.storage.session.remove;
  subject.storage.session.remove = async () => { throw new Error('session_remove_failed'); };

  const retry = () => subject.context.retryWatchCommand(subject.context.captureLocalWrite(), pending.request.command_id);
  await assert.rejects(retry(), /session_remove_failed/);
  assert.deepEqual(calls, ['GET', 'POST', 'POST', 'GET']);
  assert.equal(posts[1], posts[0]);
  const retained = (await subject.storage.local.get(pendingKey))[pendingKey];
  assert.equal(retained.acknowledged, true);
  assert.deepEqual(retained.request, pending.request);
  assert.deepEqual((await subject.storage.session.get(stopKey))[stopKey], stop);

  subject.storage.session.remove = remove;
  assert.equal((await retry()).ok, true);
  assert.deepEqual(calls, ['GET', 'POST', 'POST', 'GET', 'GET']);
  assert.equal((await subject.storage.local.get(pendingKey))[pendingKey], undefined);
  assert.deepEqual(await subject.storage.session.get([stopKey, otherStopKey]), {
    [otherStopKey]: { ...stop, documentId: 'another-document' },
  });
});

test('privacy changes during conflict recovery stop off-page history reads and settlement', async (t) => {
  for (const operation of ['disable-sync', 'delete-local-data']) {
    await t.test(operation, async () => {
      const pendingKey = 'watch-command-pending-v1';
      const calls = [];
      const full = controllerSnapshot(true);
      let enterRead, releaseRead;
      const entered = new Promise(resolve => { enterRead = resolve; });
      const blocked = new Promise(resolve => { releaseRead = resolve; });
      const first = loadServiceWorker({ historyFetchImpl: async (_url, init) => {
        if (init.method === 'POST') throw new Error('lost_ack');
        return { ok: true, status: 200, json: async () => full };
      }, fetchImpl: async () => { throw new Error('unexpected_endpoint'); } });
      const initial = prepareController(first.context, first.chrome);
      const revision = (await first.context.handlePopupRequest({ type: 'popup-runtime-info' })).payload.localWriteRevision;
      const read = await initial.send({ type: 'popup-watch-history', tabId: 71, expectedRevision: revision });
      await initial.send({ type: 'popup-watch-command', expectedRevision: revision,
        capabilityId: read.payload.actions.find(action => action.command === 'pause').capabilityId });
      const pending = (await first.storage.local.get(pendingKey))[pendingKey];
      assert.equal(pending.request.cycle_id, controllerCycleId);
      await first.storage.local.set({ 'auto-mark': true,
        'watch-recovery-v1': { commandId: pending.request.command_id, nextAt: 0 } });

      const restarted = loadServiceWorker({ localStorage: first.storage.local, historyFetchImpl: async (url, init) => {
        if (init.method === 'POST') {
          calls.push(JSON.parse(init.body).operation);
          return { ok: false, status: 409, json: async () => ({ error: 'history_conflict' }) };
        }
        const page = new URL(url).searchParams.get('page');
        calls.push(page ? 'selected-cycle GET' : 'GET');
        if (page) {
          const origin = full.origins[0];
          return { ok: true, status: 200, json: async () => ({ ...full,
            selected_origin: { ...origin, state: { ...origin.state, version: pending.request.expected_version + 1 } } }) };
        }
        enterRead();
        await blocked;
        return { ok: true, status: 200, json: async () => ({ ...full, origins: [],
          primary_history_id: '11111111-1111-4111-8111-111111111111' }) };
      }, fetchImpl: async () => { throw new Error('unexpected_endpoint'); } });
      const { send } = prepareController(restarted.context, restarted.chrome);
      const currentRevision = (await restarted.context.handlePopupRequest({ type: 'popup-runtime-info' })).payload.localWriteRevision;
      restarted.context.recoverPendingWatch(restarted.context.captureLocalWrite());
      const flight = vm.runInContext('watchRecoveryFlight', restarted.context);
      let result;
      try {
        assert.equal(await Promise.race([entered.then(() => true), flight.then(() => false)]), true,
          'recovery must reach the first GET before privacy changes');
        result = await send(operation === 'disable-sync'
          ? { type: 'popup-update-preferences', operation, expectedRevision: currentRevision }
          : { type: 'popup-delete-local-data', expectedRevision: currentRevision });
      } finally {
        releaseRead();
        await flight;
      }
      assert.equal(result.ok, true);
      assert.deepEqual(calls, ['command', 'GET']);
      const stored = await restarted.storage.local.get(null);
      if (operation === 'disable-sync') {
        assert.equal(stored['auto-mark'], false);
        assert.deepEqual(stored[pendingKey], pending);
      } else {
        assert.deepEqual(stored, {});
      }
    });
  }
});

test('movie ended proof must belong to the original native media; opening after its end may automatically rewatch', async () => {
  for (const replacement of [false, true]) {
    const posts = [];
    const subject = loadServiceWorker({ historyFetchImpl: async (_url, options) => {
      if (options.method === 'POST') { posts.push(JSON.parse(options.body)); throw Error('retain_intent'); }
      const snapshot = completeControllerSnapshot(); snapshot.history_adopted = true;
      return { ok: true, status: 200, json: async () => snapshot };
    }, fetchImpl: async () => { throw Error('unexpected_endpoint'); } });
    const { state } = prepareController(subject.context, subject.chrome);
    state.match.type = 'MOVIE'; state.match.totalEpisodes = null;
    state.player = naturalPlayer(960, 15000, { episode: null, watched: true });
    await subject.context.maybeSyncProgress(state, true);
    state.player = naturalPlayer(1200, 20000, { episode: null, watched: true,
      playing: false, ended: true, reason: 'ended', playerInstanceId: replacement ? 'other-video' : 'native-video-a' });
    await subject.context.maybeSyncProgress(state, true);
    const barrier = (await subject.storage.local.get('watch-terminal-barriers-v1'))['watch-terminal-barriers-v1'].byScope['18:101'];
    assert.equal(barrier.ended, !replacement);
    state.player = naturalPlayer(15, 30000, { episode: null });
    await subject.context.maybeSyncProgress(state, true, undefined, state, observedPlayer(subject.context, state, 10, 25000, { episode: null }));
    assert.deepEqual(posts.map(request => request.command), replacement ? [] : ['start']);
  }
});

test('manual Complete and explicit original retry persist the barrier before POST, and failure preserves pending', async () => {
  const posts = [];
  const subject = loadServiceWorker({ historyFetchImpl: async (_url, options) => {
    if (options.method === 'POST') { posts.push(options.body); throw Error('lost_ack'); }
    return { ok: true, status: 200, json: async () => completeControllerSnapshot(true) };
  }, fetchImpl: async () => { throw Error('unexpected_endpoint'); } });
  const { state, send } = prepareController(subject.context, subject.chrome);
  state.player = naturalPlayer(1000, 15000, { episode: 3, watched: true });
  const revision = (await subject.context.handlePopupRequest({ type: 'popup-runtime-info' })).payload.localWriteRevision;
  const read = await send({ type: 'popup-watch-history', tabId: 71, expectedRevision: revision });
  const originalSet = subject.storage.local.set;
  subject.storage.local.set = async values => {
    if (Object.hasOwn(values, 'watch-terminal-barriers-v1')) throw Error('disk_failure');
    return originalSet(values);
  };
  const result = await send({ type: 'popup-watch-command', expectedRevision: revision,
    capabilityId: read.payload.actions.find(action => action.command === 'complete').capabilityId });
  assert.equal(result.ok, false);
  assert.deepEqual(posts, [], 'storage failure cannot silently permit Complete egress');
  const pending = (await subject.storage.local.get('watch-command-pending-v1'))['watch-command-pending-v1'];
  assert.equal(pending.request.command, 'complete');
  assert.match(pending.binding.media_lineage, /^[a-f0-9]{64}$/);
  assert.match(pending.binding.top_context, /^[a-f0-9]{64}$/);
  subject.storage.local.set = originalSet;
  await send({ type: 'popup-watch-retry', expectedRevision: revision, commandId: pending.request.command_id });
  assert.equal(posts.length, 1);
  const barrier = (await subject.storage.local.get('watch-terminal-barriers-v1'))['watch-terminal-barriers-v1'].byScope['18:101'];
  assert.equal(barrier.commandId, pending.request.command_id);
  assert.equal(barrier.ended, false, 'retry without original live source cannot borrow a later ended event');
  assert.equal(barrier.lineage, pending.binding.media_lineage, 'Retry retains only the immutable original hash');
  assert.equal(barrier.topContext, pending.binding.top_context, 'Retry retains original top context, not popup context');
});

test('Complete barrier-write/lost-ACK retry preserves original native proof and fences cached cycle authority before popup refresh', async () => {
  for (const failure of ['barrier-write', 'lost-ack']) for (const restart of [false, true]) {
    let finished = false; let started = false; let firstAck = true; let refined = false;
    const posts = [];
    const snapshot = () => {
      const value = completeControllerSnapshot(!finished || started);
      value.history_adopted = true;
      value.start_state.version = (finished ? (started ? 3 : 2) : 1) + Number(refined);
      value.foreground.generation = finished ? (started ? 3 : 2) : 1;
      value.totals.completed = finished ? 2 : 1;
      if (value.start_state.current) {
        Object.assign(value.start_state.current, { episode: null, position_sec: started ? 0 : 1000,
          duration_sec: 1200, cycle_id: started ? '32345678-1234-4234-8234-123456789abc' : controllerCycleId });
        value.foreground.cycle_id = value.start_state.current.cycle_id;
      }
      return value;
    };
    const transport = { historyFetchImpl: async (_url, options) => {
      if (options.method !== 'POST') return { ok: true, status: 200, json: async () => snapshot() };
      const request = JSON.parse(options.body); posts.push(request);
      if (request.command === 'complete') {
        finished = true;
        if (failure === 'lost-ack' && firstAck) { firstAck = false; throw Error('lost_ack'); }
      } else if (request.command === 'progress' && finished && request.position_sec === 1200
        && request.cycle_id === controllerCycleId) {
        refined = true;
      } else if (request.command === 'start') started = true;
      else return { ok: false, status: 409, json: async () => ({ error: 'stale_progress' }) };
      const value = snapshot();
      return { ok: true, status: 200, json: async () => ({ history_id: controllerHistoryId,
        anime_id: 101, foreground: value.foreground, state: value.start_state }) };
    }, fetchImpl: async () => { throw Error('unexpected_endpoint'); } };
    let subject = loadServiceWorker(transport);
    let controller = prepareController(subject.context, subject.chrome);
    const setMovie = () => {
      controller.state.match.type = 'MOVIE'; controller.state.match.totalEpisodes = null;
      controller.state.player = naturalPlayer(1000, 15000, { episode: null, watched: true, mediaGeneration: 1 });
    };
    setMovie();
    let revision = (await subject.context.handlePopupRequest({ type: 'popup-runtime-info' })).payload.localWriteRevision;
    const read = await controller.send({ type: 'popup-watch-history', tabId: 71, expectedRevision: revision });
    const originalSet = subject.storage.local.set;
    if (failure === 'barrier-write') subject.storage.local.set = async values => {
      if (Object.hasOwn(values, 'watch-terminal-barriers-v1')) throw Error('barrier_disk_failure');
      return originalSet(values);
    };
    const failed = await controller.send({ type: 'popup-watch-command', expectedRevision: revision,
      capabilityId: read.payload.actions.find(action => action.command === 'complete').capabilityId });
    assert.equal(failed.ok, false);
    if (failure === 'barrier-write') assert.deepEqual(posts, [], 'mandatory barrier failure sends no POST');
    const original = (await subject.storage.local.get('watch-command-pending-v1'))['watch-command-pending-v1'];
    assert.match(original.binding.media_lineage, /^[a-f0-9]{64}$/);
    subject.storage.local.set = originalSet;
    if (restart) {
      subject = loadServiceWorker({ ...transport, localStorage: subject.storage.local, sessionStorage: subject.storage.session });
      controller = prepareController(subject.context, subject.chrome); setMovie();
      revision = (await subject.context.handlePopupRequest({ type: 'popup-runtime-info' })).payload.localWriteRevision;
    }
    const retried = await controller.send({ type: 'popup-watch-retry', expectedRevision: revision,
      commandId: original.request.command_id });
    assert.equal(retried.ok, true);
    assert.equal((await subject.storage.local.get('watch-command-pending-v1'))['watch-command-pending-v1'], undefined);
    const completePosts = posts.filter(request => request.command === 'complete');
    for (const wire of completePosts) {
      const { operation, ...body } = wire;
      assert.equal(operation, 'command'); assert.deepEqual(body, JSON.parse(JSON.stringify(original.request)));
    }
    // No current controller/popup GET is inserted here. Native media must not
    // rehydrate the cached pre-Complete foreground or leave stale progress pending.
    controller.state.player = naturalPlayer(1200, 20000, { episode: null, watched: true, playing: false,
      paused: true, ended: true, reason: 'ended', mediaGeneration: 2 });
    await subject.context.maybeSyncProgress(controller.state, true);
    let barrier = (await subject.context.readWatchTerminals(subject.context.captureLocalWrite()))['18:101'];
    assert.equal(barrier.lineage, original.binding.media_lineage); assert.equal(barrier.ended, false);
    assert.equal(posts.filter(request => request.command === 'progress').length, 0);
    controller.state.player = naturalPlayer(1200, 25000, { episode: null, watched: true, playing: false,
      paused: true, ended: true, reason: 'ended', mediaGeneration: 1 });
    await subject.context.maybeSyncProgress(controller.state, true);
    barrier = (await subject.context.readWatchTerminals(subject.context.captureLocalWrite()))['18:101'];
    assert.equal(barrier.ended, true, 'only the original native media can complete its proof');
    controller.state.player = naturalPlayer(15, 35000, { episode: null });
    await subject.context.maybeSyncProgress(controller.state, true, undefined, controller.state,
      observedPlayer(subject.context, controller.state, 10, 30000, { episode: null }));
    assert.deepEqual(posts.map(request => request.command), [...completePosts.map(() => 'complete'), 'progress', 'start']);
    assert.equal((await subject.storage.local.get('watch-command-pending-v1'))['watch-command-pending-v1'], undefined);
    assert.equal(snapshot().totals.completed, 2, 'Start does not add another completion');
  }
});

test('movie reopen requires a known new top context, fresh scoped Play and natural opening; legacy stays unknown', async () => {
  for (const scenario of ['new-play', 'same-document', 'no-play', 'seek', 'no-advance', 'legacy', 'corrupt']) {
    const posts = [];
    const subject = loadServiceWorker({ historyFetchImpl: async (_url, options) => {
      if (options.method === 'POST') { posts.push(JSON.parse(options.body)); throw Error('retain_intent'); }
      const snapshot = completeControllerSnapshot(); snapshot.history_adopted = true;
      return { ok: true, status: 200, json: async () => snapshot };
    }, fetchImpl: async () => { throw Error('unexpected_endpoint'); } });
    const { state } = prepareController(subject.context, subject.chrome);
    state.match.type = 'MOVIE'; state.match.totalEpisodes = null;
    state.player = naturalPlayer(1000, 15000, { episode: null, watched: true });
    const binding = subject.context.captureLocalWrite();
    const originalContext = await subject.context.watchTopContext(subject.context.captureProgressEvent(state), binding);
    await subject.context.rememberWatchTerminal(binding, { expected_user_id: 18, expected_effective_anime_id: 101,
      command_id: controllerCycleId, episode: null, duration_sec: 1200 }, subject.context.captureProgressEvent(state),
      undefined, scenario === 'legacy' ? undefined : originalContext);
    if (scenario === 'corrupt') {
      const data = (await subject.storage.local.get('watch-terminal-barriers-v1'))['watch-terminal-barriers-v1'];
      data.byScope['18:101'].topContext = 'invalid'; await subject.storage.local.set({ 'watch-terminal-barriers-v1': data });
    }
    if (scenario !== 'same-document') {
      state.topDocumentId = 'native-document-b'; state.navigationToken = 'navigation-b';
      subject.chrome.tabs.sendMessage = async () => ({ ok: true, documentUrl: state.pageUrl, documentToken: state.navigationToken });
    }
    const playerIdentity = { episode: null, playerInstanceId: 'replacement-video' };
    if (scenario !== 'no-play') {
      state.player = naturalPlayer(0, 20000, { ...playerIdentity, reason: 'play' });
      subject.context.recordWatchObservation(subject.context.captureProgressEvent(state), binding);
    }
    state.player = naturalPlayer(scenario === 'no-advance' ? 10 : 15, 30000,
      { ...playerIdentity, ...(scenario === 'seek' ? { seeking: true, reason: 'seeked' } : {}) });
    await subject.context.maybeSyncProgress(state, true, undefined, state,
      observedPlayer(subject.context, state, 10, 25000, playerIdentity));
    assert.deepEqual(posts.map(request => request.command), scenario === 'new-play' ? ['start'] : [], scenario);
    assert.equal(completeControllerSnapshot().totals.completed, 1);
    const barrier = (await subject.storage.local.get('watch-terminal-barriers-v1'))['watch-terminal-barriers-v1'].byScope['18:101'];
    assert.equal(barrier.ended, false, 'new playback does not invent original ended proof');
  }
});

test('newborn Complete cannot poison terminal storage or offer an ineligible capability', async () => {
  const subject = loadServiceWorker({ fetchImpl: async () => { throw Error('unexpected_endpoint'); } });
  const { state } = prepareController(subject.context, subject.chrome);
  const binding = subject.context.captureLocalWrite();
  for (const duration of [null, 0, 299]) {
    await assert.rejects(subject.context.rememberWatchTerminal(binding, {
      expected_user_id: 18, expected_effective_anime_id: 101, episode: null, duration_sec: duration,
    }), /complete_media_ineligible/);
    assert.deepEqual(JSON.parse(JSON.stringify(await subject.context.readWatchTerminals(binding))), {});
    const snapshot = completeControllerSnapshot(true);
    Object.assign(snapshot.start_state.current, { episode: null, position_sec: 0, duration_sec: duration });
    const actions = subject.context.publishWatchCapabilities(subject.context.captureProgressEvent(state), binding, 18, snapshot);
    assert.equal(actions.actions.some(action => action.command === 'complete'), false);
  }
  await subject.context.rememberWatchTerminal(binding, {
    expected_user_id: 18, expected_effective_anime_id: 202, episode: 1, duration_sec: 600,
  });
  assert.equal((await subject.context.readWatchTerminals(binding))['18:202'].duration, 600);
});

test('unique paused repeat resumes in the middle of media without a new Start or opening requirement', async () => {
  for (const type of ['TV', 'MOVIE']) {
    const posts = []; let resumed = false;
    const subject = loadServiceWorker({ historyFetchImpl: async (_url, options) => {
      if (options.method === 'POST') {
        posts.push(JSON.parse(options.body)); resumed = true;
        const snapshot = completeControllerSnapshot(true);
        return { ok: true, status: 200, json: async () => ({ history_id: controllerHistoryId,
          anime_id: 101, foreground: snapshot.foreground, state: snapshot.start_state }) };
      }
      const snapshot = completeControllerSnapshot(true);
      if (!resumed) {
        snapshot.foreground.cycle_id = null;
        snapshot.start_state.current.status = 'paused';
      }
      return { ok: true, status: 200, json: async () => snapshot };
    }, fetchImpl: async () => { throw Error('unexpected_endpoint'); } });
    const { state } = prepareController(subject.context, subject.chrome);
    state.match.type = type;
    await subject.context.rememberWatchTerminal(subject.context.captureLocalWrite(), {
      expected_user_id: 18, expected_effective_anime_id: 101, episode: 12, duration_sec: 1200,
    });
    state.player = naturalPlayer(605, 15000, { episode: type === 'MOVIE' ? null : 3 });
    state.progressSync = { key: `101:${type === 'MOVIE' ? 'full' : 3}`, at: Date.now(), position: 600 };
    const previous = observedPlayer(subject.context, state, 600, 10000,
      { episode: state.player.episode, reason: 'play' });
    await subject.context.maybeSyncProgress(state, false, undefined, state, previous);
    assert.deepEqual(posts.map(request => request.command), ['resume']);
    assert.equal(posts[0].cycle_id, controllerCycleId);
  }
});

test('multi-episode terminal ended cannot turn replay of only the final episode into a new anime watch', async () => {
  for (const episode of [12, 1]) {
    const posts = [];
    const subject = loadServiceWorker({ historyFetchImpl: async (_url, options) => {
      if (options.method === 'POST') { posts.push(JSON.parse(options.body)); throw Error('keep_original'); }
      const snapshot = completeControllerSnapshot(); snapshot.history_adopted = true;
      return { ok: true, status: 200, json: async () => snapshot };
    }, fetchImpl: async () => { throw Error('unexpected_endpoint'); } });
    const { state } = prepareController(subject.context, subject.chrome);
    state.player = naturalPlayer(1200, 15000, { episode: 12, watched: true, playing: false, ended: true, reason: 'ended' });
    await subject.context.maybeSyncProgress(state, true);
    assert.equal((await subject.context.readWatchTerminals(subject.context.captureLocalWrite()))['18:101'].ended, true);
    state.player = naturalPlayer(15, 25000, { episode });
    await subject.context.maybeSyncProgress(state, false, undefined, state,
      observedPlayer(subject.context, state, 10, 20000, { episode }));
    assert.deepEqual(posts.map(request => request.command), episode === 1 ? ['start'] : []);
  }
});

test('full terminal capacity remains fail-closed for an unrecorded title after worker restart', async () => {
  const posts = [];
  const transport = { historyFetchImpl: async (_url, options) => {
    if (options.method === 'POST') posts.push(options.body);
    const snapshot = completeControllerSnapshot(); snapshot.history_adopted = true;
    return { ok: true, status: 200, json: async () => snapshot };
  }, fetchImpl: async () => { throw Error('unexpected_endpoint'); } };
  const first = loadServiceWorker(transport);
  const byScope = {};
  for (let id = 200; id < 700; id++) byScope[`18:${id}`] = { episode: 12, duration: 1200, lineage: null, commandId: null, ended: false };
  await first.storage.local.set({ 'watch-terminal-barriers-v1': { version: 1, byScope } });
  const initial = prepareController(first.context, first.chrome);
  initial.state.player = naturalPlayer(960, 15000, { episode: 12, watched: true });
  await assert.rejects(first.context.maybeSyncProgress(initial.state, true), /terminal_barrier_full/);
  const second = loadServiceWorker({ ...transport, localStorage: first.storage.local });
  const restarted = prepareController(second.context, second.chrome);
  restarted.state.player = naturalPlayer(15, 25000);
  await second.context.maybeSyncProgress(restarted.state, false, undefined, restarted.state,
    observedPlayer(second.context, restarted.state, 10, 20000));
  assert.deepEqual(posts, []);
  assert.equal(Object.keys((await second.storage.local.get('watch-terminal-barriers-v1'))['watch-terminal-barriers-v1'].byScope).length, 500);
});

for (const recovery of ['replay', 'settlement', 'off-page settlement']) test("short movie recovers an accepted completion by "+recovery+" after worker restart", async () => {
  const posts = []; let completed = false; let finalSaved = false;
  let settlements = 0; let completionHash; let restart = true;
  const historyFetchImpl = async (url, options) => {
    let snapshot = completeControllerSnapshot(!completed);
    snapshot.history_adopted = true;
    if (completed) {
      snapshot.foreground.generation = 2;
      snapshot.start_state.version = finalSaved ? 3 : 2;
      snapshot.origins = [{ history_id: controllerHistoryId, anime_id: 101, state: snapshot.start_state }];
      snapshot.page.origins_total = 1;
    }
    if (options.method === 'POST') {
      const request = JSON.parse(options.body);
      if (request.operation === 'settle') {
        settlements++;
        return { ok: true, status: 200, json: async () => ({ settlement_version: 1, outcome: 'accepted',
          current_user_id: 18, history_id: request.history_id, anime_id: request.anime_id,
          command_id: request.command_id, original_operation: 'command', command_kind: 'complete',
          request_hash: completionHash }) };
      }
      posts.push(request);
      if (request.command === 'complete') {
        const first = !completed;
        completed = true; snapshot = completeControllerSnapshot(); snapshot.history_adopted = true;
        snapshot.foreground.generation = 2; snapshot.start_state.version = 2;
        if (first) return { ok: false, status: 503, json: async () => ({}) };
        if (recovery !== 'replay') return { ok: false, status: 409, json: async () => ({}) };
      } else if (request.command === 'progress' && request.position_sec === request.duration_sec) {
        finalSaved = true; snapshot.start_state.version = 3;
      } else throw Error('retain_start');
      return { ok: true, status: 200, json: async () => ({ history_id: controllerHistoryId,
        anime_id: 101, foreground: snapshot.foreground, state: snapshot.start_state }) };
    }
    if (completed && !finalSaved && recovery === 'off-page settlement') {
      const page = new URL(url).searchParams.get('page');
      const origin = snapshot.origins[0];
      if (page) {
        assert.equal(JSON.parse(page).selected_cycle_id, controllerCycleId);
        if (restart) {
          restart = false;
          return { ok: false, status: 409, json: async () => ({ error: 'history_page_restart_required' }) };
        }
        snapshot.selected_origin = origin;
      }
      snapshot.origins = [];
      snapshot.page.has_more = true;
      snapshot.page.origins_total = 51;
    }
    return { ok: true, status: 200, json: async () => snapshot };
  };
  const fetchImpl = async () => { throw Error('unexpected_endpoint'); };
  let subject = loadServiceWorker({ historyFetchImpl, fetchImpl });
  let { state } = prepareController(subject.context, subject.chrome);
  state.match.type = 'MOVIE'; state.match.totalEpisodes = null;
  subject.context.testClock = Date.now();
  vm.runInContext('Date.now = () => testClock', subject.context);
  state.player = naturalPlayer(480, 10000, { episode: null, duration: 600, watched: true });
  await subject.context.loadWatchController(subject.context.captureProgressEvent(state), subject.context.captureLocalWrite(), 18);
  await subject.context.maybeSyncProgress(state, true);
  assert.deepEqual(posts.map(request => request.command), ['complete']);
  state.player = naturalPlayer(600, 110000, {
    episode: null, duration: 600, watched: true, ended: true, playing: false, reason: 'ended',
  });
  await subject.context.maybeSyncProgress(state, true);
  assert.deepEqual(posts.map(request => request.command), ['complete'], 'the original completion still owns the journal');
  const savedState = JSON.parse(JSON.stringify(state));
  subject = loadServiceWorker({ historyFetchImpl, fetchImpl, localStorage: subject.storage.local,
    sessionStorage: subject.storage.session });
  ({ state } = prepareController(subject.context, subject.chrome));
  Object.assign(state, savedState);
  subject.context.testClock = Date.now() + 120000;
  vm.runInContext('Date.now = () => testClock', subject.context);
  const { operation: _operation, ...original } = posts[0];
  completionHash = await subject.context.AniRekoWatchRequestHash.hash('history-command', original);
  if (recovery === 'off-page settlement') {
    await assert.rejects(subject.context.retryWatchCommand(subject.context.captureLocalWrite(), posts[0].command_id),
      /history_completion_origin_unavailable/);
    const pending = (await subject.storage.local.get('watch-command-pending-v1'))['watch-command-pending-v1'];
    assert.equal(pending.terminalOutcome.outcome, 'accepted');
  }
  const retry = await subject.context.retryWatchCommand(subject.context.captureLocalWrite(), posts[0].command_id);
  assert.equal(retry.ok, true);
  assert.deepEqual(posts[1], posts[0], 'recovery sends the original completion intent');
  assert.deepEqual(posts.map(request => request.command), ['complete', 'complete', 'progress']);
  assert.equal(settlements, recovery !== 'replay' ? 1 : 0);
  assert.equal(posts[2].cycle_id, posts[0].cycle_id);
  assert.equal(posts[2].position_sec, 600);
  subject.context.testClock += 5000;
  state.player = naturalPlayer(15, 140000, { episode: null, duration: 600 });
  await subject.context.maybeSyncProgress(state, false, undefined, state,
    observedPlayer(subject.context, state, 10, 135000, { episode: null, duration: 600 }));
  assert.deepEqual(posts.map(request => request.command), ['complete', 'complete', 'progress', 'start']);
});

test('native end of the same movie survives its in-flight Complete80', async () => {
  const posts = [];
  let entered, release;
  const holding = new Promise(resolve => { entered = resolve; });
  const held = new Promise(resolve => { release = resolve; });
  let snapshot = completeControllerSnapshot(true);
  snapshot.history_adopted = true;
  const { context, chrome } = loadServiceWorker({
    fetchImpl: async () => { throw Error('unexpected_endpoint'); },
    historyFetchImpl: async (_url, options) => {
      if (options.method !== 'POST') return { ok: true, status: 200, json: async () => snapshot };
      const request = JSON.parse(options.body);
      posts.push(request);
      if (request.command === 'complete') {
        entered();
        await held;
        snapshot = completeControllerSnapshot();
        snapshot.history_adopted = true;
        snapshot.foreground.generation = snapshot.start_state.version = 2;
      } else {
        snapshot.start_state.version++;
      }
      return { ok: true, status: 200, json: async () => ({ history_id: controllerHistoryId,
        anime_id: 101, foreground: snapshot.foreground, state: snapshot.start_state }) };
    },
  });
  const { state } = prepareController(context, chrome);
  Object.assign(state.match, { type: 'MOVIE', releaseStatus: 'FINISHED', totalEpisodes: 1 });
  const binding = context.captureLocalWrite();
  state.player = naturalPlayer(480, 10000, { episode: null, duration: 600, watched: true });
  await context.loadWatchController(context.captureProgressEvent(state), binding, 18);
  const complete = context.maybeSyncProgress(state, true, binding);
  await holding;
  state.player = naturalPlayer(600, 20000, { episode: null, duration: 600, watched: true,
    ended: true, playing: false, paused: true, reason: 'ended' });
  const end = context.maybeSyncProgress(state, true, binding);
  release();
  await Promise.all([complete, end]);
  await vm.runInContext('watchRecoveryFlight', context);
  assert.deepEqual(posts.map(request => [request.command, request.position_sec]), [['complete', 480], ['progress', 600]]);
  assert.equal(posts[1].cycle_id, posts[0].cycle_id);
});

test('an ended position survives a busy journal after Complete was already acknowledged', async () => {
  const posts = [];
  let snapshot = completeControllerSnapshot(true);
  snapshot.history_adopted = true;
  const { context, chrome } = loadServiceWorker({
    fetchImpl: async () => { throw Error('unexpected_endpoint'); },
    historyFetchImpl: async (_url, options) => {
      if (options.method !== 'POST') return { ok: true, status: 200, json: async () => snapshot };
      const request = JSON.parse(options.body);
      posts.push(request);
      if (request.command === 'complete') {
        snapshot = completeControllerSnapshot();
        snapshot.history_adopted = true;
        snapshot.foreground.generation = snapshot.start_state.version = 2;
      } else {
        assert.equal(request.command, 'progress');
        snapshot.start_state.version++;
      }
      return { ok: true, status: 200, json: async () => ({ history_id: controllerHistoryId,
        anime_id: 101, foreground: snapshot.foreground, state: snapshot.start_state }) };
    },
  });
  const { state } = prepareController(context, chrome);
  Object.assign(state.match, { type: 'MOVIE', releaseStatus: 'FINISHED', totalEpisodes: 1 });
  const binding = context.captureLocalWrite();
  state.player = naturalPlayer(600, 9000, {
    episode: null, duration: 600, watched: true, ended: true, playing: false, reason: 'ended',
  });
  await context.rememberWatchTerminal(binding, {
    expected_user_id: 18, expected_effective_anime_id: 101, episode: null, duration_sec: 600,
    command_id: '2ff99aa4-1234-4567-a9be-86213be97474',
  }, context.captureProgressEvent(state));
  state.player = naturalPlayer(480, 10000, { episode: null, duration: 600, watched: true });
  await context.loadWatchController(context.captureProgressEvent(state), binding, 18);
  await context.maybeSyncProgress(state, true);
  assert.deepEqual(posts.map(request => request.command), ['complete']);
  await vm.runInContext('watchRecoveryFlight', context);
  vm.runInContext('watchRecoveryCheckAt = 0', context);
  context.recoverPendingWatch(binding);
  await vm.runInContext('watchRecoveryFlight', context);
  assert.deepEqual(posts.map(request => request.command), ['complete'],
    'an earlier cycle ending does not advance the repeat to its duration');
  vm.runInContext('watchMutation = Object.freeze({})', context);
  state.player = naturalPlayer(600, 20000, {
    episode: null, duration: 600, watched: true, ended: true, playing: false, reason: 'ended',
  });
  await context.maybeSyncProgress(state, true);
  assert.deepEqual(posts.map(request => request.command), ['complete']);
  vm.runInContext('watchMutation = null; watchRecoveryCheckAt = 0', context);
  context.recoverPendingWatch(binding);
  await vm.runInContext('watchRecoveryFlight', context);
  assert.deepEqual(posts.map(request => request.command), ['complete', 'progress']);
  assert.equal(posts[1].cycle_id, posts[0].cycle_id);
  assert.equal(posts[1].position_sec, 600);
});

test('explicit Cancel survives worker restart on the same page; only a new play may start a fresh cycle', async () => {
  const posts = []; let snapshot = completeControllerSnapshot(true);
  const historyFetchImpl = async (_url, options) => {
    if (options.method === 'POST') {
      const request = JSON.parse(options.body); posts.push(request);
      if (request.command === 'cancel') {
        snapshot = completeControllerSnapshot(); snapshot.history_adopted = true;
        snapshot.foreground.generation = 2; snapshot.start_state.version = 2;
      } else if (request.command === 'start') {
        snapshot = completeControllerSnapshot(true); snapshot.start_state.version = 3;
        snapshot.foreground.generation = 3;
        snapshot.start_state.current.cycle_id = '44444444-4444-4444-8444-444444444444';
        snapshot.foreground.cycle_id = snapshot.start_state.current.cycle_id;
      } else throw Error('unexpected_command');
      return { ok: true, status: 200, json: async () => ({ history_id: controllerHistoryId,
        anime_id: 101, foreground: snapshot.foreground, state: snapshot.start_state }) };
    }
    return { ok: true, status: 200, json: async () => snapshot };
  };
  let subject = loadServiceWorker({ historyFetchImpl, fetchImpl: async () => { throw Error('unexpected_endpoint'); } });
  let { state } = prepareController(subject.context, subject.chrome);
  vm.runInContext('Date.now = () => 15000', subject.context);
  state.player = naturalPlayer(15, 15000);
  const binding = subject.context.captureLocalWrite();
  const projection = await subject.context.loadWatchController(subject.context.captureProgressEvent(state), binding, 18);
  await subject.context.executeWatchCapability(projection.actions.find(action => action.command === 'cancel').capabilityId, binding);
  assert.equal((await subject.storage.local.get('watch-command-pending-v1'))['watch-command-pending-v1'], undefined,
    'restart follows acknowledged Cancel and refreshed empty foreground');
  const storedPage = JSON.parse(JSON.stringify(state));
  await subject.storage.session.set({ 'tab:71': storedPage });
  subject = loadServiceWorker({ historyFetchImpl, localStorage: subject.storage.local,
    sessionStorage: subject.storage.session, fetchImpl: async () => { throw Error('unexpected_endpoint'); } });
  ({ state } = prepareController(subject.context, subject.chrome));
  Object.assign(state, (await subject.storage.session.get('tab:71'))['tab:71']);
  state.player = naturalPlayer(20, 20000);
  await subject.context.maybeSyncProgress(state, false, undefined, state, observedPlayer(subject.context, state, 15, 15000));
  assert.deepEqual(posts.map(request => request.command), ['cancel']);
  state.player = naturalPlayer(25, 25000);
  await subject.context.maybeSyncProgress(state, false, undefined, state,
    observedPlayer(subject.context, state, 20, 20000, { reason: 'play' }));
  assert.deepEqual(posts.map(request => request.command), ['cancel', 'start']);
  assert.equal((await subject.storage.local.get('watch-command-pending-v1'))['watch-command-pending-v1'], undefined,
    'accepted Start must refresh before clearing the manual stop');
  assert.equal((await subject.storage.session.get('watch-manual-stop:18:101:71'))['watch-manual-stop:18:101:71'], undefined,
    'accepted fresh cycle does not retain the old durable manual stop');
});

test('Cancel stop persistence failure prevents POST; original retry writes a conservative stop before delivery', async () => {
  const posts = []; let snapshot = completeControllerSnapshot(true);
  const subject = loadServiceWorker({ historyFetchImpl: async (_url, options) => {
    if (options.method === 'POST') {
      const request = JSON.parse(options.body); posts.push(request);
      assert.ok((await subject.storage.session.get('watch-manual-stop:18:101:retry'))['watch-manual-stop:18:101:retry'],
        'original retry persists its guard before server mutation');
      snapshot = completeControllerSnapshot(); snapshot.history_adopted = true;
      snapshot.foreground.generation = 2; snapshot.start_state.version = 2;
      return { ok: true, status: 200, json: async () => ({ history_id: controllerHistoryId,
        anime_id: 101, foreground: snapshot.foreground, state: snapshot.start_state }) };
    }
    return { ok: true, status: 200, json: async () => snapshot };
  }, fetchImpl: async () => { throw Error('unexpected_endpoint'); } });
  const { state } = prepareController(subject.context, subject.chrome);
  state.player = naturalPlayer(15, 15000);
  vm.runInContext('Date.now = () => 15000', subject.context);
  const binding = subject.context.captureLocalWrite();
  const projection = await subject.context.loadWatchController(subject.context.captureProgressEvent(state), binding, 18);
  const originalSet = subject.storage.session.set;
  subject.storage.session.set = async items => {
    if (Object.keys(items).some(key => key.startsWith('watch-manual-stop:'))) throw Error('session_write_failed');
    return originalSet(items);
  };
  await assert.rejects(subject.context.executeWatchCapability(
    projection.actions.find(action => action.command === 'cancel').capabilityId, binding), /session_write_failed/u);
  assert.deepEqual(posts, []);
  const pending = (await subject.storage.local.get('watch-command-pending-v1'))['watch-command-pending-v1'];
  assert.equal(pending.request.command, 'cancel');
  subject.storage.session.set = originalSet;
  await subject.context.retryWatchCommand(binding, pending.request.command_id);
  assert.deepEqual(posts.map(request => request.command), ['cancel']);
  assert.equal(posts[0].command_id, pending.request.command_id);
  assert.equal(subject.context.captureCycleProgress(subject.context.captureProgressEvent(state), binding), null,
    'a saved receipt revokes old current-document progress authority');
  await subject.context.loadWatchController(subject.context.captureProgressEvent(state), binding, 18);
  state.player = naturalPlayer(20, 20000);
  await subject.context.maybeSyncProgress(state, false, undefined, state, observedPlayer(subject.context, state, 15, 15000));
  assert.deepEqual(posts.map(request => request.command), ['cancel'], 'continued playback cannot undo an original retry');
});

test('disabling sync during recovery of a saved Cancel stop prevents another POST', async () => {
  const posts = [];
  const pendingKey = 'watch-command-pending-v1';
  const stopKey = 'watch-manual-stop:18:101:71';
  const transport = { historyFetchImpl: async (_url, init) => {
    if (init.method === 'POST') { posts.push(init.body); throw new Error('lost_ack'); }
    return { ok: true, status: 200, json: async () => completeControllerSnapshot(true) };
  }, fetchImpl: async () => { throw new Error('unexpected_endpoint'); } };
  const first = loadServiceWorker(transport);
  const initial = prepareController(first.context, first.chrome);
  const revision = (await first.context.handlePopupRequest({ type: 'popup-runtime-info' })).payload.localWriteRevision;
  const read = await initial.send({ type: 'popup-watch-history', tabId: 71, expectedRevision: revision });
  await initial.send({ type: 'popup-watch-command', expectedRevision: revision,
    capabilityId: read.payload.actions.find(action => action.command === 'cancel').capabilityId });
  const pending = (await first.storage.local.get(pendingKey))[pendingKey];
  assert.deepEqual(posts.map(body => JSON.parse(body).command), ['cancel']);
  await first.storage.local.set({ 'auto-mark': true,
    'watch-recovery-v1': { commandId: pending.request.command_id, nextAt: 0 } });

  const restarted = loadServiceWorker({ ...transport, localStorage: first.storage.local, sessionStorage: first.storage.session });
  const { send } = prepareController(restarted.context, restarted.chrome);
  const currentRevision = (await restarted.context.handlePopupRequest({ type: 'popup-runtime-info' })).payload.localWriteRevision;
  let enterLookup, resumeLookup;
  const entered = new Promise(resolve => { enterLookup = resolve; });
  const blocked = new Promise(resolve => { resumeLookup = resolve; });
  const getSession = restarted.storage.session.get;
  restarted.storage.session.get = async keys => {
    const values = await getSession(keys);
    if (keys === null && enterLookup) { const notify = enterLookup; enterLookup = null; notify(values[stopKey]); await blocked; }
    return values;
  };
  restarted.context.recoverPendingWatch(restarted.context.captureLocalWrite());
  const flight = vm.runInContext('watchRecoveryFlight', restarted.context);
  try {
    const existingStop = await Promise.race([entered, flight.then(() => null)]);
    assert.equal(existingStop?.commandId, pending.request.command_id);
    const result = await send({ type: 'popup-update-preferences', operation: 'disable-sync', expectedRevision: currentRevision });
    assert.equal(result.ok, true);
  } finally {
    resumeLookup();
    await flight;
  }
  assert.equal(posts.length, 1, 'stale recovery must not issue the Cancel POST');
  const stored = await restarted.storage.local.get([pendingKey, 'auto-mark']);
  assert.equal(stored['auto-mark'], false);
  assert.deepEqual(stored[pendingKey], pending);
});

test('closing a tab removes only its own session Cancel stops, preserving another tab and unresolved retry scope', async () => {
  const subject = loadServiceWorker();
  const stop = { documentId: 'native-a', navigationToken: 'navigation-a', observedAt: 15000 };
  await subject.storage.session.set({ 'watch-manual-stop:18:101:71': stop,
    'watch-manual-stop:18:101:72': stop, 'watch-manual-stop:18:101:retry': stop });
  await subject.context.finalizeRemovedTab(71);
  const remaining = await subject.storage.session.get(null);
  assert.equal(remaining['watch-manual-stop:18:101:71'], undefined);
  assert.deepEqual(remaining['watch-manual-stop:18:101:72'], stop);
  assert.deepEqual(remaining['watch-manual-stop:18:101:retry'], stop);
});

test('real play survives metadata ordering until natural advance; pause, seek and scope changes revoke it', async () => {
  for (const invalidate of [null, 'ratechange', 'pause', 'seeking', 'ended', 'document', 'player', 'episode', 'mapping', 'account']) {
    const posts = [];
    const snapshot = completeControllerSnapshot(true);
    snapshot.foreground.cycle_id = null;
    snapshot.start_state.current.status = 'paused';
    const subject = loadServiceWorker({ historyFetchImpl: async (_url, options) => {
      if (options.method === 'POST') {
        const request = JSON.parse(options.body); posts.push(request);
        snapshot.foreground.cycle_id = controllerCycleId;
        snapshot.foreground.generation = 2; snapshot.start_state.version = 2;
        snapshot.start_state.current.status = 'active';
        return { ok: true, status: 200, json: async () => ({ history_id: controllerHistoryId,
          anime_id: 101, foreground: snapshot.foreground, state: snapshot.start_state }) };
      }
      return { ok: true, status: 200, json: async () => snapshot };
    }, fetchImpl: async () => { throw Error('unexpected_endpoint'); } });
    const { context } = subject;
    const { state } = prepareController(context, subject.chrome);
    state.player = naturalPlayer(600, 10000, { reason: 'play', duration: null, episode: 3 });
    const play = state.player;
    await context.maybeSyncProgress(state, false);
    assert.deepEqual(posts, [], 'play with unknown duration is not natural advance');
    if (invalidate === 'pause' || invalidate === 'seeking' || invalidate === 'ended') {
      state.player = naturalPlayer(600, 11000, { reason: invalidate, episode: 3,
        ...(invalidate === 'pause' ? { paused: true, playing: false }
          : invalidate === 'ended' ? { ended: true, playing: false } : { seeking: true }) });
      await context.maybeSyncProgress(state, false, undefined, state, play);
    } else if (invalidate === 'mapping') context.invalidateWatchController();
    else if (invalidate === 'account') vm.runInContext("localWriteRevision = 'another-account'", context);
    const nativeDocument = invalidate === 'document' ? 'replacement-frame' : 'frame-document-a';
    const identity = { episode: invalidate === 'episode' ? 4 : 3, documentId: nativeDocument,
      playerInstanceId: invalidate === 'player' ? 'replacement-player' : 'native-video-a' };
    state.player = naturalPlayer(600, 12000, { reason: invalidate === 'ratechange' ? 'ratechange' : 'loadedmetadata', ...identity });
    const metadata = state.player;
    await context.maybeSyncProgress(state, false, undefined, state, play);
    assert.deepEqual(posts, [], 'metadata alone is not advance');
    state.player = naturalPlayer(605, 17000, identity);
    await context.maybeSyncProgress(state, false, undefined, state, metadata);
    assert.deepEqual(posts.map(request => request.command), invalidate === null || invalidate === 'ratechange' ? ['resume'] : [],
      `play→metadata→advance admission with ${invalidate || 'unchanged native scope'}`);
  }
});

function repairRow(group, origin, number) {
  return { effective_anime_id: group, anime_id: origin, history_id: controllerHistoryId,
    cycle_id: `33333333-3333-4333-8333-${String(number).padStart(12, '0')}`,
    competing: true, tracked_start_ordinal: number, episode: number, kind: 'rewatching',
    catalog: { anime_id: group, title: `Title ${group}`, title_ru: null, title_en: null,
      season: null, season_year: null } };
}

function repairSnapshot(rows, more = false) {
  const snapshot = controllerSnapshot();
  snapshot.history_adopted = true; snapshot.readiness = 'reconciliation_required';
  snapshot.component_choices = rows;
  const last = rows.at(-1);
  snapshot.page = { choices_has_more: more, choices_next: more ? {
    after_choice: { effective_anime_id: last.effective_anime_id, anime_id: last.anime_id,
      history_id: last.history_id, cycle_id: last.cycle_id }, snapshot_token: snapshot.reconciliation_token,
  } : null };
  return snapshot;
}

test('actual SW preserves complete repair choices across retries and settles a stale selection token', async () => {
  const rows = [repairRow(101, 101, 1), repairRow(101, 102, 2),
    repairRow(202, 202, 3), repairRow(202, 203, 4)];
  const first = repairSnapshot(rows.slice(0, 2), true);
  const second = repairSnapshot(rows.slice(2));
  const posts = []; const continuation = [];
  const recoveryCalls = [];
  let changedToken = false;
  const subject = loadServiceWorker({ historyFetchImpl: async (url, options) => {
    if (changedToken) {
      const request = options.body && JSON.parse(options.body);
      recoveryCalls.push(request?.operation ?? 'GET');
      if (request?.operation === 'select') {
        posts.push(options.body);
        return { ok: false, status: 409, json: async () => ({ error: 'history_conflict' }) };
      }
      if (request?.operation === 'settle') {
        posts.push(options.body);
        const { operation, ...originalRequest } = request;
        return { ok: true, status: 200, json: async () => ({ settlement_version: 1, outcome: 'not_applied',
          current_user_id: 18, history_id: request.history_id, anime_id: request.anime_id,
          command_id: request.command_id, original_operation: 'select', command_kind: 'select',
          request_hash: await subject.context.AniRekoWatchRequestHash.hash('history-select', originalRequest) }) };
      }
      return { ok: true, status: 200, json: async () => ({ ...controllerSnapshot(), reconciliation_token: 'b'.repeat(64) }) };
    }
    if (options.method === 'POST') { posts.push(options.body); throw new Error('lost_ack'); }
    const page = new URL(url).searchParams.get('page');
    if (page) continuation.push(JSON.parse(page));
    return { ok: true, status: 200, json: async () => page ? second : first };
  }, fetchImpl: async () => { throw new Error('unexpected_endpoint'); } });
  const { send } = prepareController(subject.context, subject.chrome);
  const revision = (await subject.context.handlePopupRequest({ type: 'popup-runtime-info' })).payload.localWriteRevision;
  for (const invalid of [undefined, [], [rows[0].cycle_id], [rows[0].cycle_id, rows[0].cycle_id],
    [rows[0].cycle_id, rows[1].cycle_id], [rows[0].cycle_id, 'foreign-cycle']]) {
    const read = await send({ type: 'popup-watch-history', tabId: 71, expectedRevision: revision });
    assert.equal(read.ok, true);
    const action = read.payload.actions.find(item => item.command === 'reconcile');
    assert.equal(action.groups.length, 2, 'related group outside visible root included');
    const result = await send({ type: 'popup-watch-command', expectedRevision: revision,
      capabilityId: action.capabilityId, ...(invalid === undefined ? {} : { choiceCycleIds: invalid }) });
    assert.equal(result.ok, false);
    assert.equal(posts.length, 0, 'no partial or inferred winner can reach POST');
  }
  const read = await send({ type: 'popup-watch-history', tabId: 71, expectedRevision: revision });
  const result = await send({ type: 'popup-watch-command', expectedRevision: revision,
    capabilityId: read.payload.actions[0].capabilityId, choiceCycleIds: [rows[1].cycle_id, rows[2].cycle_id] });
  assert.equal(result.ok, false, 'lost acknowledgement is unresolved');
  assert.equal(posts.length, 1);
  const original = JSON.parse(posts[0]);
  assert.equal(original.operation, 'select'); assert.equal(original.cycle_id, null);
  assert.equal(original.anime_id, 101); assert.equal(original.expected_effective_anime_id, 101);
  assert.deepEqual(original.choices, [rows[1], rows[2]].map(row =>
    ({ history_id: row.history_id, anime_id: row.anime_id, cycle_id: row.cycle_id })));
  assert.deepEqual(continuation[0], first.page.choices_next);
  const pending = (await subject.storage.local.get('watch-command-pending-v1'))['watch-command-pending-v1'];
  assert.equal(pending.action, 'history-select');
  const retry = await send({ type: 'popup-watch-retry', expectedRevision: revision, commandId: original.command_id });
  assert.equal(retry.ok, false);
  assert.equal(posts[1], posts[0], 'explicit retry preserves UUID/CAS and all winners');

  changedToken = true;
  const recovered = await send({ type: 'popup-watch-retry', expectedRevision: revision, commandId: original.command_id });
  assert.equal(recovered.ok, true);
  assert.deepEqual(recoveryCalls, ['select', 'GET', 'settle', 'GET']);
  assert.equal(posts[2], posts[0]);
  assert.deepEqual(JSON.parse(posts[3]), { ...original, operation: 'settle' });
  assert.equal((await subject.storage.local.get('watch-command-pending-v1'))['watch-command-pending-v1'], undefined);
});

test('actual SW bounds complete repair collection and offers no partial action beyond 500 choices', async () => {
  const rows = Array.from({ length: 501 }, (_, index) => repairRow(101, 101, index + 1));
  const pages = Array.from({ length: 6 }, (_, index) => repairSnapshot(rows.slice(index * 100, (index + 1) * 100), index < 5));
  let reads = 0; let posts = 0;
  const subject = loadServiceWorker({ historyFetchImpl: async (_url, options) => {
    if (options.method === 'POST') posts++;
    return { ok: true, status: 200, json: async () => pages[reads++] };
  }, fetchImpl: async () => { throw new Error('unexpected_endpoint'); } });
  const { send } = prepareController(subject.context, subject.chrome);
  const revision = (await subject.context.handlePopupRequest({ type: 'popup-runtime-info' })).payload.localWriteRevision;
  const read = await send({ type: 'popup-watch-history', tabId: 71, expectedRevision: revision });
  assert.equal(read.ok, true);
  assert.equal(reads, 6);
  assert.equal(read.payload.repairComplete, false);
  assert.equal(read.payload.actions.length, 0);
  assert.equal(posts, 0);
});

test('actual SW refuses stale token, duplicate cycles and incomplete repair pages without POST', async () => {
  for (const defect of ['token', 'duplicate', 'cursor', 'missing-page']) {
    const rows = [repairRow(101, 101, 1), repairRow(101, 102, 2)];
    const first = repairSnapshot(rows.slice(0, 1), true);
    const second = repairSnapshot(rows.slice(1));
    if (defect === 'token') second.reconciliation_token = 'b'.repeat(64);
    if (defect === 'duplicate') second.component_choices[0].cycle_id = rows[0].cycle_id;
    if (defect === 'cursor') first.page.choices_next.after_choice.anime_id = 999;
    if (defect === 'missing-page') delete second.component_choices;
    let posts = 0;
    const subject = loadServiceWorker({ historyFetchImpl: async (url, options) => {
      if (options.method === 'POST') posts++;
      return { ok: true, status: 200, json: async () => new URL(url).searchParams.has('page') ? second : first };
    }, fetchImpl: async () => { throw new Error('unexpected_endpoint'); } });
    const { send } = prepareController(subject.context, subject.chrome);
    const revision = (await subject.context.handlePopupRequest({ type: 'popup-runtime-info' })).payload.localWriteRevision;
    const read = await send({ type: 'popup-watch-history', tabId: 71, expectedRevision: revision });
    assert.equal(read.ok, false, defect);
    assert.equal(posts, 0);
  }
});

test('actual SW explicit settlement hides transferred intent and persists proof before original-root GET', async () => {
  const calls = []; let failOriginal = true; let userId = 18; let clientContext;
  const subject = loadServiceWorker({ historyFetchImpl: async (url, init) => {
    calls.push({ url, body: init.body, headers: init.headers });
    if (init.method === 'POST') {
      const wire = JSON.parse(init.body);
      if (wire.operation === 'command') { if (failOriginal) throw new Error('lost_ack'); throw new Error('unexpected_retry'); }
      assert.equal(wire.operation, 'settle');
      assert.equal(wire.expected_user_id, 18, 'old expectation is immutable');
      assert.equal(init.headers['X-Anireko-Watch-Expected-User'], '19');
      const original = { ...wire }; delete original.operation;
      return { ok: true, status: 200, json: async () => ({ settlement_version: 1, outcome: 'not_applied',
        current_user_id: 19, history_id: wire.history_id, anime_id: wire.anime_id, command_id: wire.command_id,
        original_operation: 'command', command_kind: 'start',
        request_hash: await clientContext.AniRekoWatchRequestHash.hash('history-command', original) }) };
    }
    if (!failOriginal) {
      const pending = (await subject.storage.local.get('watch-command-pending-v1'))['watch-command-pending-v1'];
      assert.equal(pending.version, 2, 'proof durable before GET');
      assert.equal(pending.terminalOutcome.current_user_id, 19);
      assert.equal(new URL(url).searchParams.get('anime_id'), '101', 'original root, not current title');
    }
    const snapshot = controllerSnapshot(); snapshot.user_id = userId;
    return { ok: true, status: 200, json: async () => snapshot };
  }, fetchImpl: async () => { throw new Error('unexpected_endpoint'); } });
  clientContext = subject.context;
  const { send } = prepareController(subject.context, subject.chrome);
  subject.context.activeSyncAccount = async () => ({ userId });
  const revision = (await subject.context.handlePopupRequest({ type: 'popup-runtime-info' })).payload.localWriteRevision;
  let read = await send({ type: 'popup-watch-history', tabId: 71, expectedRevision: revision });
  await send({ type: 'popup-watch-command', expectedRevision: revision,
    capabilityId: read.payload.actions.find(a => a.command === 'start').capabilityId });
  const original = (await subject.storage.local.get('watch-command-pending-v1'))['watch-command-pending-v1'];
  userId = 19;
  read = await send({ type: 'popup-watch-history', tabId: 71, expectedRevision: revision });
  assert.equal(read.payload.pendingIntent, null, 'new login alone must not expose previous target/action');
  assert.equal(typeof read.payload.settlementCapabilityId, 'string');
  const before = calls.length;
  assert.equal((await send({ type: 'popup-watch-settle', expectedRevision: revision, capabilityId: 'unknown' })).ok, false);
  assert.equal(calls.length, before);
  // Revocation at admission must not revoke its own reservation, but a later
  // controller/account change during the async account read must still fence it.
  subject.context.activeSyncAccount = async () => {
    subject.context.invalidateWatchController();
    return { userId };
  };
  assert.equal((await send({ type: 'popup-watch-settle', expectedRevision: revision,
    capabilityId: read.payload.settlementCapabilityId })).ok, false);
  assert.equal(calls.length, before, 'controller change before settlement must send no request');
  assert.equal((await subject.storage.local.get('watch-command-pending-v1'))['watch-command-pending-v1'].request.command_id,
    original.request.command_id, 'failed reservation preserves the original command');
  subject.context.activeSyncAccount = async () => ({ userId });
  read = await send({ type: 'popup-watch-history', tabId: 71, expectedRevision: revision });
  assert.equal(typeof read.payload.settlementCapabilityId, 'string');
  failOriginal = false;
  const result = await send({ type: 'popup-watch-settle', expectedRevision: revision,
    capabilityId: read.payload.settlementCapabilityId });
  assert.equal(result.ok, true);
  assert.equal(result.payload.outcome, 'not_applied');
  assert.equal(result.payload.snapshot, undefined, 'result is not current-document publication');
  assert.equal(result.payload.originalAnimeId, undefined, 'no unnecessary previous target exposure');
  assert.equal((await subject.storage.local.get('watch-command-pending-v1'))['watch-command-pending-v1'], undefined);
  const settle = JSON.parse(calls.find(c => c.body && JSON.parse(c.body).operation === 'settle').body);
  delete settle.operation;
  assert.deepEqual(settle, JSON.parse(JSON.stringify(original.request)));
});

test('automatic recovery of a transferred proof only runs as the owner of the proof', async () => {
  let userId = 18;
  const first = loadServiceWorker({ historyFetchImpl: async (_url, init) => {
    if (init.method === 'POST') {
      const wire = JSON.parse(init.body);
      if (wire.operation === 'command') throw new Error('lost_ack');
      assert.equal(wire.operation, 'settle');
      assert.equal(init.headers['X-Anireko-Watch-Expected-User'], '19');
      const original = { ...wire }; delete original.operation;
      return { ok: true, status: 200, json: async () => ({ settlement_version: 1, outcome: 'not_applied',
        current_user_id: userId, history_id: wire.history_id, anime_id: wire.anime_id, command_id: wire.command_id,
        original_operation: 'command', command_kind: 'start',
        request_hash: await first.context.AniRekoWatchRequestHash.hash('history-command', original) }) };
    }
    const stored = await first.storage.local.get('watch-command-pending-v1');
    if (stored['watch-command-pending-v1']?.version === 2) {
      return { ok: false, status: 503, json: async () => ({}) };
    }
    return { ok: true, status: 200, json: async () => ({ ...controllerSnapshot(), user_id: userId }) };
  }, fetchImpl: async () => { throw new Error('unexpected_endpoint'); } });
  const { send } = prepareController(first.context, first.chrome);
  first.context.activeSyncAccount = async () => ({ userId });
  const revision = (await first.context.handlePopupRequest({ type: 'popup-runtime-info' })).payload.localWriteRevision;
  const original = await send({ type: 'popup-watch-history', tabId: 71, expectedRevision: revision });
  await send({ type: 'popup-watch-command', expectedRevision: revision,
    capabilityId: original.payload.actions.find(action => action.command === 'start').capabilityId });
  userId = 19;
  const transferred = await send({ type: 'popup-watch-history', tabId: 71, expectedRevision: revision });
  await vm.runInContext('watchRecoveryFlight', first.context);
  assert.equal(transferred.payload.pendingIntent, null);
  const result = await send({ type: 'popup-watch-settle', expectedRevision: revision,
    capabilityId: transferred.payload.settlementCapabilityId });
  assert.equal(result.payload.settled, true);
  assert.equal(result.payload.pending, true, 'failed original-root GET leaves the proof durable');
  const pending = (await first.storage.local.get('watch-command-pending-v1'))['watch-command-pending-v1'];
  assert.equal(pending.version, 2);
  assert.equal(pending.request.expected_user_id, 18);
  assert.equal(pending.terminalOutcome.current_user_id, 19);
  for (const owner of [19, 18]) {
    const local = owner === 19 ? first.storage.local : makeStorage();
    await local.set({ 'watch-command-pending-v1': pending,
      'watch-recovery-v1': { commandId: pending.request.command_id, nextAt: 0 } });
    const calls = [];
    const restarted = loadServiceWorker({ localStorage: local, historyFetchImpl: async (url, init) => {
      if (init.method === 'POST') {
        const { operation, ...request } = JSON.parse(init.body);
        calls.push({ operation, request, owner: init.headers['X-Anireko-Watch-Expected-User'] });
        return { ok: true, status: 200, json: async () => ({ ...pending.terminalOutcome, current_user_id: owner }) };
      }
      const { searchParams } = new URL(url);
      const stored = (await local.get('watch-command-pending-v1'))['watch-command-pending-v1'];
      calls.push({ operation: 'GET', animeId: searchParams.get('anime_id'),
        userId: searchParams.get('expected_user_id'), proofOwner: stored.terminalOutcome.current_user_id });
      return { ok: true, status: 200, json: async () => ({ ...controllerSnapshot(), user_id: owner }) };
    }, fetchImpl: async () => { throw new Error('unexpected_endpoint'); } });
    const { state } = prepareController(restarted.context, restarted.chrome);
    state.match.animeId = 202;
    restarted.context.activeSyncAccount = async () => ({ userId: owner });
    restarted.context.recoverPendingWatch(restarted.context.captureLocalWrite());
    await vm.runInContext('watchRecoveryFlight', restarted.context);
    assert.deepEqual(calls, owner === 18 ? [] : [
      { operation: 'GET', animeId: '101', userId: String(owner), proofOwner: owner },
    ]);
    const remaining = (await local.get('watch-command-pending-v1'))['watch-command-pending-v1'];
    if (owner === 18) assert.deepEqual(remaining, pending);
    else assert.equal(remaining, undefined);
  }
});

test('cycle terminal observation requires its own scoped fresh catalog proof', async () => {
  const { context, chrome } = loadServiceWorker({ historyFetchImpl: async () => (
    { ok: true, status: 200, json: async () => controllerSnapshot(true) }
  ), fetchImpl: async () => { throw new Error('unexpected_endpoint'); } });
  const { state, send } = prepareController(context, chrome);
  state.player.episode = 12;
  state.player.watched = true;
  const revision = (await context.handlePopupRequest({ type: 'popup-runtime-info' })).payload.localWriteRevision;
  const read = await send({ type: 'popup-watch-history', tabId: 71, expectedRevision: revision });
  assert.equal(read.ok, true);
  context.terminalState = state;
  const capture = vm.runInContext('captureCycleProgress(captureProgressEvent(terminalState), captureLocalWrite())', context);
  assert.equal(capture.intent.request.command, 'progress', 'stale FINISHED metadata cannot close a new cycle');
});

test('retained unconsumed ONGOING result cannot complete a cycle in actual producer order', async () => {
  const posts = [];
  let enteredSearch; let releaseSearch;
  const entered = new Promise((resolve) => { enteredSearch = resolve; });
  const blocked = new Promise((resolve) => { releaseSearch = resolve; });
  const transport = completionFetch({ failSearchCount: 0 });
  const { context, chrome, storage } = loadServiceWorker({
    historyFetchImpl: async (_url, options) => {
      if (options.method === 'POST') {
        posts.push(JSON.parse(options.body));
        return { ok: true, status: 200, json: async () => ({ history_id: controllerHistoryId,
          anime_id: 101, foreground: controllerSnapshot(true).foreground, state: controllerSnapshot(true).start_state }) };
      }
      return { ok: true, status: 200, json: async () => controllerSnapshot(true) };
    }, fetchImpl: async (url, init) => {
      if (url.includes('/api/search')) {
        enteredSearch(); await blocked;
        const payload = freshFinishedSearchPayload();
        payload.data[0].id = 101; payload.data[0].title = 'Known anime';
        payload.data[0].episodes = 13; payload.data[0].release_status = 'ONGOING';
        return { ok: true, status: 200, json: async () => payload };
      }
      return transport.fetchImpl(url, init);
    },
  });
  await bindSyncAccount(storage);
  const { state, send } = prepareController(context, chrome);
  state.player.episode = 12;
  const revision = (await context.handlePopupRequest({ type: 'popup-runtime-info' })).payload.localWriteRevision;
  assert.equal((await send({ type: 'popup-watch-history', tabId: 71, expectedRevision: revision })).ok, true);
  const old = context.refreshCompletionMetadataForPlayback(state);
  await entered;
  state.player = { ...state.player, currentTime: 1001 };
  releaseSearch(); await old;
  assert.equal(state.match.releaseStatus, 'FINISHED', 'result retained but old observation cannot publish');
  await Promise.all([context.maybeSyncProgress(state, true), context.refreshCompletionMetadataForPlayback(state)]);
  assert.equal(state.match.releaseStatus, 'ONGOING');
  assert.ok(posts.length > 0, 'actual cycle producer reaches POST');
  assert.equal(posts.some((request) => request.command === 'complete'), false);
});

test('native ended waits for final-episode metadata and completes without another player event', async () => {
  const posts = [];
  let snapshot = completeControllerSnapshot(true);
  let releaseSearch;
  let searchStarted;
  const entered = new Promise(resolve => { searchStarted = resolve; });
  const waitSearch = new Promise(resolve => { releaseSearch = resolve; });
  const { context, chrome } = loadServiceWorker({
    fetchImpl: async (url) => {
      if (!url.includes('/api/search')) throw Error('unexpected_endpoint');
      searchStarted();
      await waitSearch;
      const payload = freshFinishedSearchPayload();
      Object.assign(payload.data[0], { id: 101, title: 'Known anime', episodes: 12, release_status: 'FINISHED' });
      return { ok: true, status: 200, json: async () => payload };
    },
    historyFetchImpl: async (_url, options) => {
      if (options.method !== 'POST') return { ok: true, status: 200, json: async () => snapshot };
      posts.push(JSON.parse(options.body));
      snapshot = completeControllerSnapshot();
      snapshot.history_adopted = true;
      snapshot.start_state.version = snapshot.foreground.generation = 2;
      return { ok: true, status: 200, json: async () => ({ history_id: controllerHistoryId,
        anime_id: 101, foreground: snapshot.foreground, state: snapshot.start_state }) };
    },
  });
  const { state } = prepareController(context, chrome);
  state.match = { ...state.match, releaseStatus: 'ONGOING', completionMetadataReady: false };
  state.player = naturalPlayer(1200, Date.now(), {
    episode: 12, ended: true, watched: true, paused: true, playing: false, reason: 'ended',
  });
  const binding = context.captureLocalWrite();
  await context.loadWatchController(context.captureProgressEvent(state), binding, 18);
  const pending = context.maybeSyncProgress(state, true);
  await entered;
  assert.deepEqual(posts, []);
  releaseSearch();
  await pending;
  assert.equal(posts.length, 1);
  assert.equal(posts[0].command, 'complete');
  assert.equal(posts[0].episode, 12);
  assert.equal(posts[0].position_sec, 1200);
});

test('actual controller explicit start uses one immutable admission and fresh snapshot, not receipt', async () => {
  const posts = []; let started = false;
  const { context, chrome } = loadServiceWorker({
    historyFetchImpl: async (_url, options) => {
      if (options.method === 'POST') {
        posts.push(JSON.parse(options.body)); started = true;
        return { ok: true, status: 200, json: async () => ({ history_id: controllerHistoryId,
          anime_id: 101, foreground: controllerSnapshot(true).foreground, state: controllerSnapshot(true).start_state }) };
      }
      return { ok: true, status: 200, json: async () => controllerSnapshot(started) };
    },
    fetchImpl: async () => { throw new Error('unexpected_endpoint'); },
  });
  const { state, send } = prepareController(context, chrome);
  const revision = (await context.handlePopupRequest({ type: 'popup-runtime-info' })).payload.localWriteRevision;
  const read = await send({ type: 'popup-watch-history', tabId: 71, expectedRevision: revision });
  assert.equal(posts.length, 0, 'GET never implicitly starts');
  assert.equal(Object.isFrozen(state), false, 'capability must not recursively freeze live SW state');
  const start = read.payload.actions.find((action) => action.command === 'start');
  const request = { type: 'popup-watch-command', capabilityId: start.capabilityId, expectedRevision: revision };
  const results = await Promise.all([send(request), send(request)]);
  assert.equal(posts.length, 1, 'same capability has one admission/POST');
  assert.equal(posts[0].command, 'start'); assert.equal(posts[0].expected_version, 0);
  assert.equal(posts[0].expected_user_id, 18); assert.equal(posts[0].history_id, controllerHistoryId);
  assert.equal(results.filter((result) => result.ok).length, 1);
  const fresh = results.find((result) => result.ok).payload;
  assert.equal(fresh.snapshot.history_adopted, true);
  assert.ok(fresh.actions.some((action) => action.command === 'pause'));
});

test('actual controller restart retries original persisted bytes, never starts on startup', async () => {
  const posts = [];
  const first = loadServiceWorker({ historyFetchImpl: async (_url, options) => {
    if (options.method === 'POST') { posts.push(options.body); throw new Error('lost_ack'); }
    const snapshot = controllerSnapshot();
    if (new URL(_url).searchParams.get('anime_id') === '202') {
      snapshot.requested_anime_id = 202; snapshot.effective_anime_id = 202; snapshot.start_anime_id = 202;
      snapshot.foreground.anime_id = 202; snapshot.start_state.anime_id = 202; snapshot.catalog.anime_id = 202;
    }
    return { ok: true, status: 200, json: async () => snapshot };
  }, fetchImpl: async () => { throw new Error('unexpected_endpoint'); } });
  const initial = prepareController(first.context, first.chrome);
  const revision = (await first.context.handlePopupRequest({ type: 'popup-runtime-info' })).payload.localWriteRevision;
  const read = await initial.send({ type: 'popup-watch-history', tabId: 71, expectedRevision: revision });
  await initial.send({ type: 'popup-watch-command', expectedRevision: revision,
    capabilityId: read.payload.actions.find((action) => action.command === 'start').capabilityId });
  assert.equal(posts.length, 1);
  const persisted = await first.storage.local.get(null);
  assert.equal(persisted['watch-command-pending-v1'].acknowledged, false);
  initial.state.match = { ...initial.state.match, animeId: 202 };
  first.context.currentPendingState = initial.state;
  const descriptorRead = await initial.send({ type: 'popup-watch-history', tabId: 71, expectedRevision: revision });
  assert.equal(descriptorRead.payload.pending, false, 'independent title does not inherit the queue state');
  assert.equal(descriptorRead.payload.pendingIntent, null);
  const foreign = JSON.parse(JSON.stringify(persisted['watch-command-pending-v1']));
  foreign.request.expected_user_id = 17;
  await first.storage.local.set({ 'watch-command-pending-v1': foreign });
  const foreignRead = await initial.send({ type: 'popup-watch-history', tabId: 71, expectedRevision: revision });
  assert.equal(foreignRead.payload.pending, true);
  assert.equal(foreignRead.payload.pendingIntent, null, 'other account target/action stay private');
  await first.storage.local.set({ 'watch-command-pending-v1': persisted['watch-command-pending-v1'] });
  const second = loadServiceWorker({ localStorage: first.storage.local, historyFetchImpl: async (_url, options) => {
    if (options.method === 'POST') {
      posts.push(options.body);
      return { ok: true, status: 200, json: async () => ({ history_id: controllerHistoryId,
        anime_id: 101, foreground: controllerSnapshot(true).foreground, state: controllerSnapshot(true).start_state }) };
    }
    return { ok: true, status: 200, json: async () => controllerSnapshot(true) };
  }, fetchImpl: async () => { throw new Error('unexpected_endpoint'); } });
  const restarted = prepareController(second.context, second.chrome);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(posts.length, 1, 'startup must not replay');
  const nextRevision = (await second.context.handlePopupRequest({ type: 'popup-runtime-info' })).payload.localWriteRevision;
  const wrong = await restarted.send({ type: 'popup-watch-retry', expectedRevision: nextRevision, commandId: 'wrong-command' });
  assert.equal(wrong.ok, false); assert.equal(posts.length, 1, 'changed/unseen intent cannot be resent');
  const result = await restarted.send({ type: 'popup-watch-retry', expectedRevision: nextRevision, commandId: JSON.parse(posts[0]).command_id });
  assert.equal(result.ok, true);
  assert.equal(posts.length, 2);
  assert.equal(posts[1], posts[0], 'same original UUID/body/CAS after restart');
  assert.equal(result.payload.originalAnimeId, 101);
  assert.equal(result.payload.snapshot, undefined, 'retry receipt is not current-document state');
  assert.equal(Object.hasOwn(await second.storage.local.get(null), 'watch-command-pending-v1'), false);
});

test('actual acknowledged command survives restart and retries GET only', async () => {
  let acknowledged = false;
  const posts = [];
  const first = loadServiceWorker({ historyFetchImpl: async (_url, options) => {
    if (options.method === 'POST') {
      acknowledged = true; posts.push(options.body);
      return { ok: true, status: 200, json: async () => ({ history_id: controllerHistoryId,
        anime_id: 101, foreground: controllerSnapshot(true).foreground, state: controllerSnapshot(true).start_state }) };
    }
    return { ok: true, status: 200, json: async () => acknowledged ? {} : controllerSnapshot() };
  }, fetchImpl: async () => { throw new Error('unexpected_endpoint'); } });
  const initial = prepareController(first.context, first.chrome);
  const revision = (await first.context.handlePopupRequest({ type: 'popup-runtime-info' })).payload.localWriteRevision;
  const read = await initial.send({ type: 'popup-watch-history', tabId: 71, expectedRevision: revision });
  const result = await initial.send({ type: 'popup-watch-command', expectedRevision: revision,
    capabilityId: read.payload.actions.find((action) => action.command === 'start').capabilityId });
  assert.equal(result.ok, false);
  assert.equal((await first.storage.local.get('watch-command-pending-v1'))['watch-command-pending-v1'].acknowledged, true);
  const second = loadServiceWorker({ localStorage: first.storage.local, historyFetchImpl: async (_url, options) => {
    assert.notEqual(options.method, 'POST', 'acknowledged original command is never resent');
    return { ok: true, status: 200, json: async () => controllerSnapshot(true) };
  }, fetchImpl: async () => { throw new Error('unexpected_endpoint'); } });
  const restarted = prepareController(second.context, second.chrome);
  const nextRevision = (await second.context.handlePopupRequest({ type: 'popup-runtime-info' })).payload.localWriteRevision;
  assert.equal((await restarted.send({ type: 'popup-watch-retry', expectedRevision: nextRevision, commandId: JSON.parse(posts[0]).command_id })).ok, true);
  assert.equal(posts.length, 1);
});

test('popup restores acknowledged playback progress after the source document reloads', async () => {
  const posts = [];
  const snapshot = completeControllerSnapshot(true);
  const { context, chrome, storage } = loadServiceWorker({
    historyFetchImpl: async (_url, options) => {
      if (options.method === 'POST') {
        const request = JSON.parse(options.body);
        posts.push(request);
        snapshot.start_state.version++;
        snapshot.start_state.current.position_sec = request.position_sec;
        return { ok: true, status: 200, json: async () => ({ history_id: controllerHistoryId,
          anime_id: 101, foreground: snapshot.foreground, state: snapshot.start_state }) };
      }
      return { ok: true, status: 200, json: async () => snapshot };
    },
    fetchImpl: async () => { throw new Error('unexpected_endpoint'); },
  });
  const { state, send } = prepareController(context, chrome);
  state.player = { ...state.player, watched: false, currentTime: 123 };
  await context.maybeSyncProgress(state, true);

  const pendingKey = 'watch-command-pending-v1';
  let releaseAcknowledgement, navigated;
  const heldAcknowledgement = new Promise((resolve) => { releaseAcknowledgement = resolve; });
  const navigation = new Promise((resolve) => { navigated = resolve; });
  const originalSet = storage.local.set.bind(storage.local);
  storage.local.set = async (items) => {
    await originalSet(items);
    if (items[pendingKey]?.acknowledged === true) {
      state.topDocumentId = 'native-document-b';
      state.navigationToken = 'navigation-b';
      state.player = { playbackStarted: false };
      context.invalidateWatchController();
      navigated();
      await heldAcknowledgement;
    }
  };
  chrome.tabs.sendMessage = async (_tabId, message, options) => {
    if (message.type !== 'anireko-detector-status') return;
    if (options.documentId !== state.topDocumentId) return;
    return { ok: true, documentUrl: state.pageUrl, documentToken: state.navigationToken };
  };
  state.player = { ...state.player, currentTime: 255, playing: false, paused: true, reason: 'pause' };
  const pause = context.maybeSyncProgress(state, true);
  let read, reread;
  try {
    await Promise.race([navigation, pause]);
    assert.deepEqual(posts.map(request => [request.command, request.position_sec]), [['progress', 255]]);
    assert.equal((await storage.local.get(pendingKey))[pendingKey].acknowledged, true);
    const revision = (await context.handlePopupRequest({ type: 'popup-runtime-info' })).payload.localWriteRevision;
    const readHistory = () => send({ type: 'popup-watch-history', tabId: 71, expectedRevision: revision });
    const originalRemove = storage.local.remove.bind(storage.local);
    storage.local.remove = async (keys) => {
      await originalRemove(keys);
      if (keys === pendingKey) {
        // The popup requests a second projection when the journal entry disappears.
        reread = readHistory();
        await new Promise((resolve) => setImmediate(resolve));
      }
    };
    read = readHistory();
    await new Promise((resolve) => setImmediate(resolve));
  } finally { releaseAcknowledgement(); }
  await pause;
  for (const response of [await read, await reread]) {
    assert.equal(response.ok, true);
    assert.equal(response.payload.snapshot.origins[0].state.current.position_sec, 255);
    assert.equal(response.payload.pending, false, 'acknowledged progress does not block the new document');
    assert.equal(response.payload.pendingIntent, null);
  }
  assert.equal((await storage.local.get(pendingKey))[pendingKey], undefined);
  assert.equal(posts.length, 1, 'opening the popup must not repeat the progress POST');
});

async function admitAcknowledgedControllerProgress(context) {
  const journal = context.createWatchJournal(context.captureLocalWrite());
  const intent = journal.capture('history-command', {
    anime_id: 101, expected_effective_anime_id: 101, expected_user_id: 18,
    history_id: controllerHistoryId, cycle_id: controllerCycleId, command: 'progress',
    command_id: '44444444-4444-4444-8444-444444444444', expected_version: 1,
    expected_foreground_generation: 1, episode: 3, position_sec: 255, duration_sec: 1200, voice: null,
  }, { document_id: 'previous-document', navigation_token: 'previous-navigation', revision: 1 });
  await journal.admit(intent);
  assert.equal((await journal.deliver(18)).acknowledged, true);
  return intent.request.command_id;
}

test('popup acknowledged progress honors persisted cooldowns without a second history GET', async () => {
  let now = 5000;
  let historyStatus = 429;
  const calls = [];
  const snapshot = controllerSnapshot(true);
  const historyFetchImpl = async (_url, options) => {
    calls.push(options.method ?? 'GET');
    if (options.method === 'POST') return { ok: true, status: 200, json: async () => ({
      history_id: controllerHistoryId, anime_id: 101, foreground: snapshot.foreground, state: snapshot.start_state,
    }) };
    if (historyStatus !== 200) return { ok: false, status: historyStatus, json: async () => ({}),
      headers: { get: key => historyStatus === 429 && key === 'Retry-After' ? '3600' : null } };
    return { ok: true, status: 200, json: async () => snapshot };
  };
  const first = loadServiceWorker({ historyFetchImpl });
  first.context.testClock = now;
  vm.runInContext('Date.now = () => testClock', first.context);
  const firstPopup = prepareController(first.context, first.chrome);
  const commandId = await admitAcknowledgedControllerProgress(first.context);
  const read = ({ context }, { send }) => send({ type: 'popup-watch-history', tabId: 71,
    expectedRevision: context.captureLocalWrite().revision });

  assert.equal((await read(first, firstPopup)).ok, false);
  assert.deepEqual(calls, ['POST', 'GET'], '429 does not trigger a second GET through projection');
  const deadline = now + 3600000;
  const recovery = (await first.storage.local.get('watch-recovery-v1'))['watch-recovery-v1'];
  assert.equal(recovery.commandId, commandId);
  assert.equal(recovery.nextAt, deadline);
  assert.equal((await read(first, firstPopup)).ok, false);
  assert.deepEqual(calls, ['POST', 'GET']);

  const restarted = loadServiceWorker({ localStorage: first.storage.local, historyFetchImpl });
  vm.runInContext('Date.now = () => testClock', restarted.context);
  const restartedPopup = prepareController(restarted.context, restarted.chrome);
  now = deadline - 1;
  restarted.context.testClock = now;
  assert.equal((await read(restarted, restartedPopup)).ok, false);
  assert.deepEqual(calls, ['POST', 'GET'], 'worker restart does not reset pacing');
  now = deadline;
  restarted.context.testClock = now;
  historyStatus = 503;
  assert.equal((await read(restarted, restartedPopup)).ok, false);
  assert.deepEqual(calls, ['POST', 'GET', 'GET'], 'temporary failure also stops projection fallback');
  const secondRecovery = (await restarted.storage.local.get('watch-recovery-v1'))['watch-recovery-v1'];
  assert.equal(secondRecovery.nextAt, deadline + 15 * 60_000, 'temporary failure uses the existing backoff');
  assert.equal((await read(restarted, restartedPopup)).ok, false);
  assert.deepEqual(calls, ['POST', 'GET', 'GET']);

  restarted.context.testClock = secondRecovery.nextAt;
  historyStatus = 200;
  const result = await read(restarted, restartedPopup);
  assert.equal(result.ok, true);
  assert.equal(result.payload.pending, false);
  assert.deepEqual(calls, ['POST', 'GET', 'GET', 'GET'], 'confirmed recovery supplies the fresh projection directly');
});

test('popup acknowledged progress refresh stays scoped to the current account and title', async () => {
  const scopes = [];
  let holdOriginal = false;
  let firstGet, releaseGet;
  const entered = new Promise((resolve) => { firstGet = resolve; });
  const held = new Promise((resolve) => { releaseGet = resolve; });
  let enterOther, releaseOther;
  const otherEntered = new Promise((resolve) => { enterOther = resolve; });
  const otherHeld = new Promise((resolve) => { releaseOther = resolve; });
  let holdOther = false;
  let activeUser = 18;
  const { context, chrome } = loadServiceWorker({
    historyFetchImpl: async (url, options) => {
      const animeId = Number(new URL(url).searchParams.get('anime_id'));
      const snapshot = controllerSnapshot(options.method === 'POST' || animeId === 101);
      if (options.method === 'POST') return { ok: true, status: 200, json: async () => ({
        history_id: controllerHistoryId, anime_id: 101, foreground: snapshot.foreground, state: snapshot.start_state,
      }) };
      snapshot.user_id = activeUser;
      snapshot.requested_anime_id = snapshot.effective_anime_id = snapshot.foreground.anime_id = animeId;
      scopes.push([activeUser, animeId]);
      if (holdOther && animeId === 202) {
        enterOther();
        await otherHeld;
      }
      if (holdOriginal && activeUser === 18 && animeId === 101) {
        holdOriginal = false;
        firstGet();
        await held;
      }
      return { ok: true, status: 200, json: async () => snapshot };
    },
  });
  const { state, send } = prepareController(context, chrome);
  const second = { ...state, tabId: 72, match: { ...state.match, animeId: 202 } };
  context.testOtherTitle = second;
  vm.runInContext('stateByTab[72] = testOtherTitle;', context);
  context.activeSyncAccount = async () => ({ userId: activeUser });

  const read = (tabId) => send({ type: 'popup-watch-history', tabId,
    expectedRevision: context.captureLocalWrite().revision });
  const sameTitle = { ...state, tabId: 73 };
  context.testSameTitle = sameTitle;
  vm.runInContext('stateByTab[73] = testSameTitle;', context);
  await admitAcknowledgedControllerProgress(context);
  scopes.length = 0;
  assert.equal((await read(72)).payload.pending, false);
  assert.deepEqual(scopes, [[18, 202]], 'another title cannot trigger recovery of the original');
  holdOriginal = true;
  const initial = read(71);
  try {
    await entered;
    for (const [userId, tabId, animeId] of [[18, 72, 202], [19, 71, 101]]) {
      activeUser = userId;
      const other = await Promise.race([read(tabId), new Promise((resolve) => setImmediate(resolve))]);
      assert.equal(other?.ok, true, 'unrelated scope keeps its own history read available');
      assert.equal(other.payload.snapshot.requested_anime_id, animeId);
    }
    assert.deepEqual(scopes, [[18, 202], [18, 101], [19, 101]]);
    activeUser = 18;
    vm.runInContext('invalidateWatchController()', context);
    const sameTitleProjection = await context.loadWatchController(
      context.captureProgressEvent(sameTitle),
      context.captureLocalWrite(), 18);
    const oldPause = sameTitleProjection.actions.find(action => action.command === 'pause');
    assert.ok(oldPause, 'another tab holds a capability for the old history version');
    context.testOldPause = oldPause.capabilityId;
    holdOther = true;
    const other = read(72);
    await otherEntered;
    releaseGet();
    assert.equal((await initial).ok, true, 'unrelated navigation cannot cancel acknowledged refresh');
    assert.equal(vm.runInContext('watchCycleCapabilities.has(testOldPause)', context), false);
    releaseOther();
    assert.equal((await other).ok, true, 'acknowledged refresh cannot cancel another history read');
  } finally { activeUser = 18; releaseGet(); releaseOther(); await initial; }
});

test('actual command rejects a replaced native document before durable admission', async () => {
  const posts = [];
  const { context, chrome, storage } = loadServiceWorker({ historyFetchImpl: async (_url, options) => {
    if (options.method === 'POST') posts.push(options.body);
    return { ok: true, status: 200, json: async () => controllerSnapshot() };
  }, fetchImpl: async () => { throw new Error('unexpected_endpoint'); } });
  const { state, send } = prepareController(context, chrome);
  const revision = (await context.handlePopupRequest({ type: 'popup-runtime-info' })).payload.localWriteRevision;
  const read = await send({ type: 'popup-watch-history', tabId: 71, expectedRevision: revision });
  chrome.tabs.sendMessage = async () => ({ ok: true, documentUrl: state.pageUrl, documentToken: 'new-document-same-url' });
  const result = await send({ type: 'popup-watch-command', expectedRevision: revision,
    capabilityId: read.payload.actions.find((action) => action.command === 'start').capabilityId });
  assert.equal(result.ok, false);
  assert.deepEqual(posts, []);
  assert.equal(Object.hasOwn(await storage.local.get(null), 'watch-command-pending-v1'), false);
});

test('actual controller obtains off-page foreground origin with the exact snapshot token', async () => {
  const pages = [];
  const full = controllerSnapshot(true);
  const { context, chrome } = loadServiceWorker({ historyFetchImpl: async (url) => {
    const page = new URL(url).searchParams.get('page');
    pages.push(page);
    return { ok: true, status: 200, json: async () => page
      ? { ...full, origins: [], selected_origin: full.origins[0] }
      : { ...full, origins: [] } };
  }, fetchImpl: async () => { throw new Error('unexpected_endpoint'); } });
  const { send } = prepareController(context, chrome);
  const revision = (await context.handlePopupRequest({ type: 'popup-runtime-info' })).payload.localWriteRevision;
  const response = await send({ type: 'popup-watch-history', tabId: 71, expectedRevision: revision });
  assert.equal(response.ok, true);
  assert.deepEqual(JSON.parse(pages[1]), { selected_cycle_id: controllerCycleId, snapshot_token: 'a'.repeat(64) });
  assert.ok(response.payload.actions.some((action) => action.command === 'pause'));
});

test('actual media producer learns the cycle without retrobinding and ignores old completed history', async () => {
  const posts = [];
  const full = controllerSnapshot(true);
  const { context, chrome, storage } = loadServiceWorker({ historyFetchImpl: async (_url, options) => {
    if (options.method === 'POST') {
      const payload = JSON.parse(options.body); posts.push(payload);
      return { ok: true, status: 200, json: async () => ({ history_id: controllerHistoryId,
        anime_id: 101, foreground: full.foreground, state: { ...full.start_state, version: 2 } }) };
    }
    return { ok: true, status: 200, json: async () => full };
  }, fetchImpl: async () => { throw new Error('legacy_endpoint_must_not_be_called'); } });
  const { state } = prepareController(context, chrome);
  state.player = { ...state.player, watched: false, currentTime: 100 };
  await storage.local.set({ 'watch-history': { days: {}, records: {
    'known anime::12': { animeId: 101, episode: 12, completed: true, position: 1200, duration: 1200 },
  } } });
  await context.maybeSyncProgress(state, true);
  assert.deepEqual(posts, [], 'first observation learns foreground, never retrobinds that observation');
  state.player = { ...state.player, currentTime: 150 };
  await context.maybeSyncProgress(state, true);
  assert.equal(posts.length, 1);
  assert.equal(posts[0].command, 'progress', 'previous completion cannot complete the current cycle');
  assert.equal(posts[0].cycle_id, controllerCycleId);
  assert.equal(posts[0].expected_version, 1);
  assert.equal(posts[0].position_sec, 150);
  assert.equal(posts[0].episode, 2);
  state.player = { ...state.player, episode: 3, currentTime: 0.4 };
  await context.maybeSyncProgress(state, true);
  assert.equal(posts.length, 1, 'episode change cannot replace the verified position with rounded zero');
  state.player = { ...state.player, currentTime: 150, resumeSession: { episode: 2, eligible: true } };
  await context.maybeSyncProgress(state, true);
  assert.equal(posts.length, 1, 'qualification from the prior episode cannot authorize the new episode');
});

test('authoritative episode signal mutating the same player rejects captured cycle progress', async () => {
  const posts = [];
  const full = controllerSnapshot(true);
  const { context, chrome } = loadServiceWorker({ historyFetchImpl: async (_url, options) => {
    if (options.method === 'POST') {
      posts.push(JSON.parse(options.body));
      return { ok: true, status: 200, json: async () => ({ history_id: controllerHistoryId,
        anime_id: 101, foreground: full.foreground, state: full.start_state }) };
    }
    return { ok: true, status: 200, json: async () => full };
  }, fetchImpl: async () => { throw new Error('legacy_endpoint_must_not_be_called'); } });
  const { state, send } = prepareController(context, chrome);
  state.player.watched = false;
  state.player.documentId = 'native-document-a';
  state.player.frameId = 0; state.player.locallyVisible = true;
  state.players = { main: state.player };
  const reference = state.player;
  const revision = (await context.handlePopupRequest({ type: 'popup-runtime-info' })).payload.localWriteRevision;
  assert.equal((await send({ type: 'popup-watch-history', tabId: 71, expectedRevision: revision })).ok, true);
  let enteredGate; let releaseGate;
  const entered = new Promise((resolve) => { enteredGate = resolve; });
  const blocked = new Promise((resolve) => { releaseGate = resolve; });
  context.activeSyncAccount = async () => { enteredGate(); await blocked; return { userId: 18 }; };
  const pending = context.maybeSyncProgress(state, true);
  await entered;
  context.episodeSignalState = state;
  assert.equal(vm.runInContext("applyEpisodeSignal(episodeSignalState, { episode: 1, authoritative: true, sourceKind: 'playlist', topFrame: true, documentId: 'native-document-a' })", context), true);
  assert.equal(state.player, reference, 'actual signal producer mutates original object');
  assert.equal(state.player.episode, 1);
  releaseGate(); await pending;
  assert.deepEqual(posts, [], 'old captured episode cannot enter durable network command');
});

test('actual popup saved movie sync cannot complete an adopted active cycle', async () => {
  const posts = [];
  const full = controllerSnapshot(true);
  const { context, chrome, storage } = loadServiceWorker({ historyFetchImpl: async (_url, options) => {
    if (options.method === 'POST') {
      posts.push(JSON.parse(options.body));
      return { ok: true, status: 200, json: async () => ({ history_id: controllerHistoryId,
        anime_id: 101, foreground: full.foreground, state: full.start_state }) };
    }
    return { ok: true, status: 200, json: async () => full };
  }, fetchImpl: async (url) => {
    if (url.includes('/api/auth/session-info.php')) {
      return { ok: true, status: 200, json: async () => ({ success: true, user: { id: 18 } }) };
    }
    throw new Error('legacy_endpoint_must_not_be_called');
  } });
  await storage.local.set({ 'auto-mark': true, 'sync-account': { id: 18, boundAt: Date.now() },
    'privacy-consent': { version: 1, acceptedAt: Date.now() },
    'watch-history': { days: {}, records: { 'known anime::full': {
      animeId: 101, episode: null, position: 1200, duration: 1200, completed: true, lastWatchedAt: 2000,
    } } } });
  const { state, send } = prepareController(context, chrome);
  state.match.type = 'MOVIE';
  state.player = { player: 'iframe-shell', playbackStarted: false };
  const revision = (await context.handlePopupRequest({ type: 'popup-runtime-info' })).payload.localWriteRevision;
  assert.equal((await send({ type: 'popup-watch-history', tabId: 71, expectedRevision: revision })).ok, true);
  await send({ type: 'popup-sync-current', tabId: 71, expectedUserId: 18, expectedRevision: revision });
  assert.deepEqual(posts, [], 'previous saved completion cannot write current cycle');
  const read = await send({ type: 'popup-watch-history', tabId: 71, expectedRevision: revision });
  const complete = read.payload.actions.find((action) => action.command === 'complete');
  assert.ok(complete, 'explicit user Complete remains available independently of playback');
  assert.equal((await send({ type: 'popup-watch-command', capabilityId: complete.capabilityId, expectedRevision: revision })).ok, true);
  assert.equal(posts.length, 1);
  assert.equal(posts[0].command, 'complete', 'only explicitly selected capability can complete this cycle');
});

test('actual controller clear drains entered journal persistence and rejects old command callback', async () => {
  const posts = [];
  const { context, chrome, storage } = loadServiceWorker({
    historyFetchImpl: async (_url, options) => {
      if (options.method === 'POST') posts.push(options.body);
      return { ok: true, status: 200, json: async () => controllerSnapshot() };
    }, fetchImpl: async () => { throw new Error('unexpected_endpoint'); },
  });
  const { send } = prepareController(context, chrome);
  const revision = (await context.handlePopupRequest({ type: 'popup-runtime-info' })).payload.localWriteRevision;
  const read = await send({ type: 'popup-watch-history', tabId: 71, expectedRevision: revision });
  let release; let entered;
  const blocked = new Promise((resolve) => { release = resolve; });
  const waiting = new Promise((resolve) => { entered = resolve; });
  const originalSet = storage.local.set;
  storage.local.set = async (items) => {
    const captured = JSON.parse(JSON.stringify(items));
    if (Object.hasOwn(items, 'watch-command-pending-v1')) { entered(); await blocked; }
    return originalSet(captured);
  };
  const command = send({ type: 'popup-watch-command', expectedRevision: revision,
    capabilityId: read.payload.actions.find((action) => action.command === 'start').capabilityId });
  await waiting;
  let cleared = false;
  const clear = send({ type: 'popup-delete-local-data', expectedRevision: revision }).then((value) => { cleared = true; return value; });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(cleared, false, 'clear must wait for entered journal storage write');
  release(); await Promise.all([command, clear]);
  assert.deepEqual(await storage.local.get(null), {});
  assert.deepEqual(posts, [], 'invalidated admission never starts network mutation');
});

test('playback never falls back to legacy writes for history responses', async () => {
  for (const [name, snapshot] of [
    ['false', adoptionSnapshot(false), true],
    ['true even with zero totals', { ...adoptionSnapshot(true), totals: { started: 0, completed: 0 } }, false],
    ['unsupported', {}, false],
    ['boolean string', adoptionSnapshot('false'), false],
    ['foreign owner', { ...adoptionSnapshot(false), user_id: 19 }, false],
    ['foreign target', { ...adoptionSnapshot(false), requested_anime_id: 202 }, false],
    ['effective ID outside int4', { ...adoptionSnapshot(false), effective_anime_id: 2147483648,
      foreground: { anime_id: 2147483648, generation: 0, cycle_id: null } }, false],
    ['reconciliation', { ...adoptionSnapshot(false), readiness: 'reconciliation_required' }, false],
    ['false with active cycle', { ...adoptionSnapshot(false), foreground: {
      anime_id: 101, generation: 1, cycle_id: '11111111-1111-4111-8111-111111111111' } }, false],
  ]) {
    const posts = []; let reads = 0;
    const { context } = loadServiceWorker({
      historyFetchImpl: async () => { reads++; return { ok: true, status: 200, json: async () => snapshot }; },
      fetchImpl: async (url, options) => {
        if (options.method === 'POST') posts.push(url);
        return { ok: true, status: 200, json: async () => ({ success: true, data: { status: null } }) };
      },
    });
    context.activeSyncAccount = async () => ({ userId: 18 });
    const state = adoptionState();
    await Promise.all([context.maybeSyncProgress(state, true), context.refreshCompletionMetadataForPlayback(state)]);
    assert.equal(reads, 1, `${name}: producers share one exact-binding read`);
    assert.equal(posts.length, 0, `${name}: no legacy write`);
  }
});

test('popup history survives a player update without authorizing a stale progress event', async () => {
  let release;
  const held = new Promise(resolve => { release = resolve; });
  const { context } = loadServiceWorker({ historyFetchImpl: async () => {
    await held;
    return { ok: true, status: 200, json: async () => adoptionSnapshot(false) };
  } });
  const state = { ...adoptionState(), tabId: 7 };
  context.seedState = state;
  vm.runInContext("stateByTab['7'] = seedState", context);
  const event = context.captureProgressEvent(state);
  const binding = context.captureLocalWrite();
  const popupRead = context.readWatchHistory(event, binding, 18, true, true);
  const progressRead = context.readWatchHistory(event, binding, 18);
  state.player = { ...state.player, currentTime: 1001 };
  release();
  assert.equal((await popupRead)?.history_adopted, false);
  assert.equal(await progressRead, null);
});

test('overlapping popup history refreshes share the same live read', async () => {
  let reads = 0;
  let release;
  const held = new Promise(resolve => { release = resolve; });
  const { context } = loadServiceWorker({ historyFetchImpl: async () => {
    reads++;
    await held;
    return { ok: true, status: 200, json: async () => adoptionSnapshot(false) };
  } });
  const state = adoptionState();
  const event = context.captureProgressEvent(state);
  const binding = context.captureLocalWrite();
  const first = context.readWatchHistory(event, binding, 18, true);
  const second = context.readWatchHistory(event, binding, 18, true);
  release();
  const snapshots = await Promise.all([first, second]);
  assert.equal(reads, 1);
  assert.deepEqual(snapshots.map(snapshot => snapshot?.history_adopted), [false, false]);
  await context.readWatchHistory(event, binding, 18, true);
  assert.equal(reads, 2, 'refresh after completion still fetches a new snapshot');
});

test('delayed adoption read cannot authorize a changed document or manual match', async () => {
  for (const change of ['document', 'match', 'account']) {
    let release; let entered;
    const blocked = new Promise((resolve) => { release = resolve; });
    const reading = new Promise((resolve) => { entered = resolve; });
    const posts = [];
    const { context } = loadServiceWorker({
      historyFetchImpl: async () => { entered(); await blocked;
        return { ok: true, status: 200, json: async () => adoptionSnapshot(false) }; },
      fetchImpl: async (_url, options) => { posts.push(options.body);
        return { ok: true, status: 200, json: async () => ({}) }; },
    });
    context.activeSyncAccount = async () => ({ userId: 18 });
    const state = adoptionState();
    const pending = context.maybeSyncProgress(state, true);
    await reading;
    if (change === 'document') state.topDocumentId = 'same-url-new-document';
    if (change === 'match') state.match = { status: 'ok', exact: true, animeId: 202 };
    if (change === 'account') vm.runInContext('localWriteRevision = crypto.randomUUID(); localWriteBarrier.invalidate();', context);
    release(); await pending;
    assert.deepEqual(posts, [], change);
  }
});

test('popup history listener is readonly and rejects persisted-only document state', async () => {
  let reads = 0; const posts = [];
  const { context, chrome } = loadServiceWorker({
    historyFetchImpl: async () => { reads++; return { ok: true, status: 200, json: async () => adoptionSnapshot(true) }; },
    fetchImpl: async (_url, options) => { posts.push(options.body); throw new Error('unexpected_write'); },
  });
  context.activeSyncAccount = async () => ({ userId: 18 });
  const state = { ...adoptionState(), tabId: 71 };
  chrome.tabs.sendMessage = async (_tabId, message, options) => {
    assert.equal(message.type, 'anireko-detector-status');
    assert.equal(options.documentId, state.topDocumentId);
    return { ok: true, documentUrl: state.pageUrl, documentToken: state.navigationToken };
  };
  context.testHistoryState = state;
  vm.runInContext('stateByTab[71] = testHistoryState;', context);
  const revision = (await context.handlePopupRequest({ type: 'popup-runtime-info' })).payload.localWriteRevision;
  const send = (tabId) => new Promise((resolve) => {
    chrome.runtime.onMessage.listener({ type: 'popup-watch-history', tabId, expectedRevision: revision },
      { id: chrome.runtime.id, url: `chrome-extension://${chrome.runtime.id}/popup.html` }, resolve);
  });
  const result = await send(71);
  assert.equal(result.status, 200); assert.equal(result.payload.snapshot.history_adopted, true);
  assert.equal((await send(72)).status, 409);
  assert.equal(reads, 1); assert.deepEqual(posts, [], 'open/read never initializes or starts a cycle');
});

test('adopted history blocks actual popup manual sync and final tab-close producers', async () => {
  for (const producer of ['popup', 'tab-close']) {
    const posts = [];
    const { context, storage } = loadServiceWorker({
      historyFetchImpl: async () => ({ ok: true, status: 200, json: async () => adoptionSnapshot(true) }),
      fetchImpl: async (url, options) => { if (options.method === 'POST') posts.push(url);
        return { ok: true, status: 200, json: async () => ({ success: true, data: { status: null } }) }; },
    });
    context.activeSyncAccount = async () => ({ userId: 18 });
    const state = { ...adoptionState(), tabId: 71 };
    if (producer === 'popup') {
      context.testHistoryState = state;
      vm.runInContext('stateByTab[71] = testHistoryState;', context);
      const response = await context.syncPopupCurrent({ tabId: 71, expectedUserId: 18 });
      assert.equal(response.payload.progressSynced, false);
      assert.equal(response.payload.statusSynced, false);
    } else {
      await storage.session.set({ 'tab:71': state });
      await context.finalizeRemovedTab(71);
      assert.equal((await storage.session.get('tab:71'))['tab:71'], undefined);
    }
    assert.deepEqual(posts, [], producer);
  }
});

function makeStorage() {
  const data = new Map();
  return {
    get: async (keys) => {
      if (keys == null) return Object.fromEntries(data);
      const wanted = Array.isArray(keys) ? keys : [keys];
      const out = {};
      for (const key of wanted) {
        if (data.has(key)) out[key] = data.get(key);
      }
      return out;
    },
    set: async (items) => {
      for (const [key, value] of Object.entries(items)) {
        data.set(key, value);
      }
    },
    remove: async (keys) => {
      for (const key of Array.isArray(keys) ? keys : [keys]) {
        data.delete(key);
      }
    },
    clear: async () => data.clear(),
    setAccessLevel: async () => {},
  };
}

function loadServiceWorker({ fetchImpl, historyFetchImpl, localStorage, sessionStorage } = {}) {
  const local = localStorage || makeStorage();
  const session = sessionStorage || makeStorage();
  const actionCalls = {
    icon: [],
    badgeText: [],
    badgeBackgroundColor: [],
    badgeTextColor: [],
    title: [],
  };
  void local.set({
    'privacy-consent': { version: 1, acceptedAt: Date.now() },
  });
  const chrome = {
    runtime: {
      id: 'test-extension-id',
      getManifest: () => ({ version: '0.0.0' }),
      onMessage: { addListener(listener) { this.listener = listener; } },
    },
    storage: {
      local,
      session,
      setAccessLevel: async () => {},
    },
    tabs: {
      onRemoved: { addListener() {} },
      onActivated: { addListener(listener) { this.listener = listener; } },
      get: async (tabId) => ({ id: tabId }),
      query: async () => [],
      sendMessage: async () => {},
    },
    action: {
      setBadgeText: async (value) => actionCalls.badgeText.push(value),
      setBadgeBackgroundColor: async (value) => actionCalls.badgeBackgroundColor.push(value),
      setBadgeTextColor: async (value) => actionCalls.badgeTextColor.push(value),
      setTitle: async (value) => actionCalls.title.push(value),
      setIcon: async (value) => actionCalls.icon.push(value),
    },
    i18n: {
      getMessage: (key) => ({
        extensionName: 'AniReko',
        actionRequiredTitle: 'AniReko — требуется выбрать аниме',
      }[key] || ''),
    },
  };

  const context = vm.createContext({
    console,
    crypto: require('node:crypto').webcrypto,
    URL,
    URLSearchParams,
    TextEncoder,
    globalThis: undefined,
    AbortSignal,
    setTimeout,
    // Existing legacy tests model a supported, explicitly unadopted account.
    // Adoption regressions supply their own history transport, not a bypass of
    // the actual controller/validator or writer admission.
    fetch: async (url, options) => {
      if (new URL(url).pathname === '/api/extension/history.php') {
        if (historyFetchImpl) return historyFetchImpl(url, options);
        const query = new URL(url).searchParams;
        const animeId = Number(query.get('anime_id'));
        return { ok: true, status: 200, json: async () => ({
          user_id: Number(query.get('expected_user_id')), requested_anime_id: animeId,
          effective_anime_id: animeId, history_adopted: false, readiness: 'ready',
          foreground: { anime_id: animeId, generation: 0, cycle_id: null },
        }) };
      }
      return fetchImpl(url, options);
    },
    chrome,
  });
  context.globalThis = context;
  context.importScripts = function importScripts(...urls) {
    for (const url of urls) {
      const filePath = path.resolve(extensionDir, url);
      vm.runInContext(fs.readFileSync(filePath, 'utf8'), context);
    }
  };
  vm.runInContext(fs.readFileSync(serviceWorkerPath, 'utf8'), context);
  return { context, storage: { local, session }, chrome, actionCalls };
}

test('actual popup clear drains a started history writer before reporting success', async () => {
  const { context, storage, chrome } = loadServiceWorker({
    fetchImpl: async () => { throw new Error('unexpected_network'); },
  });
  vm.runInContext("historyCache = { records: { episode: { animeId: 101, lastWatchedAt: 1 } }, days: {} };", context);
  const originalSet = storage.local.set;
  let releaseWrite;
  const blocked = new Promise((resolve) => { releaseWrite = resolve; });
  let enteredWrite;
  const entered = new Promise((resolve) => { enteredWrite = resolve; });
  storage.local.set = async (items) => {
    if (Object.hasOwn(items, 'watch-history')) {
      // Chrome storage captures values independently of later in-memory edits.
      const captured = JSON.parse(JSON.stringify(items));
      enteredWrite();
      await blocked;
      return originalSet(captured);
    }
    return originalSet(items);
  };
  vm.runInContext('historyNeedsCheckpoint = true;', context);
  const writer = context.flushHistory('pause', false, context.captureLocalWrite());
  await entered;
  let replied = false;
  const response = new Promise((resolve) => {
    const retained = chrome.runtime.onMessage.listener(
      { type: 'popup-delete-local-data' },
      { id: chrome.runtime.id, url: `chrome-extension://${chrome.runtime.id}/popup.html` },
      (value) => { replied = true; resolve(value); },
    );
    assert.equal(retained, true);
  });
  try {
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(replied, false, 'clear must not acknowledge while an entered writer can restore data');
  } finally {
    releaseWrite();
    await writer;
    await response;
  }
  assert.equal((await response).status, 200);
  assert.deepEqual(await storage.local.get(null), {});
});

test('queued progress cannot substitute a replacement anime and player', async () => {
  const sent = [];
  const { context } = loadServiceWorker({ fetchImpl: async (_url, options) => {
    sent.push(JSON.parse(options.body));
    return { ok: true, status: 200, json: async () => ({}) };
  } });
  context.activeSyncAccount = async () => ({ userId: 18 });
  const state = { sourceOrigin: 'https://source.example', match: { status: 'ok', exact: true, animeId: 101 },
    player: { playbackStarted: true, episode: 1, currentTime: 10, duration: 1200 } };
  const queued = context.maybeSyncProgress(state, true);
  state.match = { status: 'ok', exact: true, animeId: 202 };
  state.player = { playbackStarted: true, episode: 2, currentTime: 250, duration: 1200 };
  await queued;
  assert.deepEqual(sent, []);
});

test('stable queued identity uses the event media values captured before the queue', async () => {
  const sent = [];
  const snapshot = completeControllerSnapshot(true);
  snapshot.history_adopted = true;
  const { context, chrome } = loadServiceWorker({
    historyFetchImpl: async (_url, options) => {
      if (options.method === 'POST') sent.push(JSON.parse(options.body));
      return { ok: true, status: 200, json: async () => snapshot };
    },
    fetchImpl: async () => { throw Error('unexpected_legacy_endpoint'); },
  });
  const { state } = prepareController(context, chrome);
  state.player = naturalPlayer(10, Date.now(), { voice: 'Original' });
  await context.loadWatchController(context.captureProgressEvent(state), context.captureLocalWrite(), 18);
  const queued = context.maybeSyncProgress(state, true);
  state.player.currentTime = 250;
  state.player.voice = 'Later';
  await queued;
  assert.equal(sent.length, 1);
  assert.equal(sent[0].position_sec, 10);
  assert.equal(sent[0].voice, 'Original');
});

test('late cycle progress ACK after local clear cannot recreate the journal', async () => {
  let resolvePost;
  const response = new Promise((resolve) => { resolvePost = resolve; });
  let enteredPost;
  const entered = new Promise((resolve) => { enteredPost = resolve; });
  const snapshot = completeControllerSnapshot(true);
  snapshot.history_adopted = true;
  const { context, chrome, storage } = loadServiceWorker({
    historyFetchImpl: async (_url, options) => {
      if (options.method === 'POST') { enteredPost(); return response; }
      return { ok: true, status: 200, json: async () => snapshot };
    },
    fetchImpl: async () => { throw Error('unexpected_legacy_endpoint'); },
  });
  const { state } = prepareController(context, chrome);
  state.player = naturalPlayer(10, Date.now());
  const binding = context.captureLocalWrite();
  await context.loadWatchController(context.captureProgressEvent(state), binding, 18);
  const queued = context.maybeSyncProgress(state, true);
  await entered;
  const clearing = context.handlePopupRequest({ type: 'popup-delete-local-data' });
  while (context.localWriteCurrent(binding)) await new Promise(setImmediate);
  resolvePost({ ok: true, status: 200, json: async () => ({ history_id: controllerHistoryId,
    anime_id: 101, foreground: snapshot.foreground, state: snapshot.start_state }) });
  await queued;
  assert.equal((await clearing).status, 200);
  assert.deepEqual(await storage.local.get(null), {});
});

test('old popup preference capability cannot restore consent after clear', async () => {
  const { context, storage } = loadServiceWorker({ fetchImpl: async () => { throw Error('unexpected_network'); } });
  const original = await context.handlePopupRequest({ type: 'popup-runtime-info' });
  await context.handlePopupRequest({ type: 'popup-delete-local-data' });
  const response = await context.handlePopupRequest({ type: 'popup-update-preferences',
    operation: 'accept-consent', diagnostics: false, expectedRevision: original.payload.localWriteRevision });
  assert.equal(response.status, 409);
  assert.deepEqual(await storage.local.get(null), {});
  const fresh = await context.handlePopupRequest({ type: 'popup-runtime-info' });
  const accepted = await context.handlePopupRequest({ type: 'popup-update-preferences',
    operation: 'accept-consent', diagnostics: false, expectedRevision: fresh.payload.localWriteRevision });
  assert.equal(accepted.status, 200);
  assert.equal((await storage.local.get('privacy-consent'))['privacy-consent'].diagnostics, false);
});

test('later diagnostics choice preserves general consent, sync preference and history without network', async () => {
  const { context, storage } = loadServiceWorker({ fetchImpl: async () => { throw Error('unexpected_network'); } });
  await storage.local.set({ 'privacy-consent': { version: 1, acceptedAt: 123, diagnostics: false },
    'auto-mark': false, 'sync-account': { id: 18 }, 'watch-history': { records: { keep: 1 } } });
  for (const diagnostics of [true, false]) {
    const runtime = await context.handlePopupRequest({ type: 'popup-runtime-info' });
    const result = await context.handlePopupRequest({ type: 'popup-update-preferences', operation: 'set-diagnostics',
      diagnostics, expectedRevision: runtime.payload.localWriteRevision });
    assert.equal(result.status, 200);
    const data = await storage.local.get(null);
    assert.equal(data['privacy-consent'].diagnostics, diagnostics);
    assert.equal(data['privacy-consent'].acceptedAt, 123);
    assert.equal(data['auto-mark'], false);
    assert.equal(data['sync-account'].id, 18);
    assert.equal(data['watch-history'].records.keep, 1);
  }
});

test('later diagnostics choice cannot grant missing, declined, old or malformed consent', async () => {
  for (const consent of [null, { version: 1, declinedAt: 1, diagnostics: true },
    { version: 0, acceptedAt: 1 }, { version: 1, acceptedAt: 1, declinedAt: 2 }]) {
    const { context, storage } = loadServiceWorker({ fetchImpl: async () => { throw Error('unexpected_network'); } });
    await storage.local.set({ 'privacy-consent': consent });
    const before = JSON.stringify(await storage.local.get(null));
    const runtime = await context.handlePopupRequest({ type: 'popup-runtime-info' });
    const result = await context.handlePopupRequest({ type: 'popup-update-preferences', operation: 'set-diagnostics',
      diagnostics: true, expectedRevision: runtime.payload.localWriteRevision });
    assert.equal(result.status, 409);
    assert.equal(JSON.stringify(await storage.local.get(null)), before);
  }
  const { context, storage } = loadServiceWorker({ fetchImpl: async () => { throw Error('unexpected_network'); } });
  const runtime = await context.handlePopupRequest({ type: 'popup-runtime-info' });
  const bad = await context.handlePopupRequest({ type: 'popup-update-preferences', operation: 'set-diagnostics',
    diagnostics: 'true', expectedRevision: runtime.payload.localWriteRevision });
  assert.equal(bad.status, 400);
  assert.equal((await storage.local.get('privacy-consent'))['privacy-consent'].diagnostics, undefined);
});

test('clear during later diagnostics read cannot resurrect the old accepted choice', async () => {
  const { context, storage } = loadServiceWorker({ fetchImpl: async () => { throw Error('unexpected_network'); } });
  const runtime = await context.handlePopupRequest({ type: 'popup-runtime-info' });
  const original = storage.local.get;
  let enter, release;
  const entered = new Promise(done => { enter = done; });
  const held = new Promise(done => { release = done; });
  storage.local.get = async keys => {
    const snapshot = await original(keys);
    if ([keys].flat()[0] === 'privacy-consent') { enter(); await held; }
    return snapshot;
  };
  const pending = context.handlePopupRequest({ type: 'popup-update-preferences', operation: 'set-diagnostics',
    diagnostics: true, expectedRevision: runtime.payload.localWriteRevision });
  await entered;
  // The held read belongs to the choice, so the deletion can finish only after the release.
  const deletion = context.handlePopupRequest({ type: 'popup-delete-local-data' });
  release();
  await assert.rejects(pending, /write_binding_changed/);
  await deletion;
  assert.deepEqual(await original(null), {});
});

test('diagnostic dispatch awaiting storage is fenced by a later opt-out', async () => {
  const calls = [];
  const { context, storage } = loadServiceWorker({ fetchImpl: async url => {
    calls.push(url); return { ok: true, status: 200, json: async () => ({}) };
  } });
  await storage.local.set({ 'privacy-consent': { version: 1, acceptedAt: 1, diagnostics: true } });
  const now = Date.now();
  const current = { recognition: { title: 'Synthetic', observedAt: now - 60_000 },
    match: { status: 'ok', exact: true, animeId: 1 }, players: {}, pageUrl: 'https://media.example.test/watch',
    pageNavigationAt: 1, playerInteractionNavigationAt: 1, playerInteractionAt: now - 60_000,
    playerInteractionPageUrl: 'https://media.example.test/watch', probe: { videos: 0, iframes: [{ src: 'https://player.example.test/' }] } };
  const original = storage.local.get;
  let enter, release;
  const entered = new Promise(done => { enter = done; });
  const held = new Promise(done => { release = done; });
  storage.local.get = async keys => {
    const snapshot = await original(keys);
    if (Array.isArray(keys) && keys.includes('diag-sent')) { enter(); await held; }
    return snapshot;
  };
  const binding = context.captureLocalWrite();
  const pending = context.maybeSendDiagnostic(current, binding);
  await entered;
  const runtime = await context.handlePopupRequest({ type: 'popup-runtime-info' });
  await context.handlePopupRequest({ type: 'popup-update-preferences', operation: 'set-diagnostics',
    diagnostics: false, expectedRevision: runtime.payload.localWriteRevision });
  release();
  await assert.rejects(pending, /write_binding_changed/);
  assert.equal(calls.length, 0);
  assert.equal((await original('privacy-consent'))['privacy-consent'].diagnostics, false);
});

test('diagnostic dispatch requires the saved opt-in and keeps the existing anonymous payload boundary', async () => {
  for (const diagnostics of [false, true]) {
    const calls = [];
    const { context, storage } = loadServiceWorker({ fetchImpl: async (url, init) => {
      calls.push({ url, init }); return { ok: true, status: 200, json: async () => ({}) };
    } });
    await storage.local.set({ 'privacy-consent': { version: 1, acceptedAt: 1, diagnostics } });
    const current = { recognition: { title: 'Do not upload this title', observedAt: Date.now() - 60_000 },
      match: { status: 'ok', exact: true, animeId: 1 }, players: {}, pageUrl: 'https://media.example.test/private/path?q=private',
      pageNavigationAt: 1, playerInteractionNavigationAt: 1, playerInteractionAt: Date.now() - 60_000,
      playerInteractionPageUrl: 'https://media.example.test/private/path?q=private',
      probe: { videos: 0, iframes: [{ src: 'https://player.example.test/embed/secret' }] } };
    await context.maybeSendDiagnostic(current);
    assert.equal(calls.length, diagnostics ? 1 : 0);
    if (diagnostics) {
      assert.equal(calls[0].init.credentials, 'omit');
      const payload = JSON.parse(calls[0].init.body);
      assert.deepEqual(Object.keys(payload).sort(), ['ext_version', 'host', 'probe', 'report_kind']);
      assert.equal(payload.host, 'media.example.test');
      assert.equal(calls[0].init.body.includes('private'), false);
      assert.equal(calls[0].init.body.includes('Do not upload'), false);
      assert.equal(calls[0].init.body.includes('/embed/secret'), false);
    }
  }
});

test('local history queue captures media and match before its asynchronous turn', async () => {
  const { context, storage } = loadServiceWorker({ fetchImpl: async () => { throw Error('unexpected_network'); } });
  const state = { recognition: { title: 'Captured Anime', voice: 'Original' },
    match: { status: 'ok', exact: true, animeId: 101 }, topVoice: 'Original',
    player: { episode: 1, currentTime: 10, duration: 1200, progress: 0.01,
      observedAt: 1000, reason: 'pause', watched: false } };
  const queued = context.queueHistoryUpdate(state, state.player,
    { episode: 1, currentTime: 5, observedAt: -4000, playbackStarted: true });
  state.player.currentTime = 250;
  state.topVoice = 'Later';
  await queued;
  const record = (await storage.local.get('watch-history'))['watch-history'].records['captured anime::1'];
  assert.equal(record.position, 10);
  assert.equal(record.voice, 'Original');
  assert.equal(record.animeId, 101);
  const detail = Object.values((await storage.local.get('watch-history'))['watch-history'].days)[0].details[0];
  assert.equal(detail.voice, 'Original', 'captured current voice is retained');
});

test('day details snapshot actual observations, not mutable resume, and keep legacy and overflow partial', async () => {
  const { context, storage } = loadServiceWorker({ fetchImpl: async () => { throw Error('unexpected_network'); } });
  const midnight = new Date(2026, 9, 5, 0, 0, 0).getTime();
  const state = { recognition: { title: 'Observed Anime' }, match: { status: 'ok', exact: true, animeId: 100 } };
  const send = async (overrides, previous = null) => {
    state.player = { episode: 1, currentTime: 10, duration: 1200, observedAt: midnight,
      reason: 'pause', playbackStarted: true, ...overrides };
    await context.queueHistoryUpdate(state, state.player, previous);
  };
  await send({ observedAt: midnight - 5000, voice: 'A' });
  await send({ currentTime: 15, observedAt: midnight, voice: 'A' },
    { currentTime: 10, observedAt: midnight - 5000, playbackStarted: true });
  await send({ currentTime: 2, observedAt: midnight + 1000, reason: 'seeked', voice: 'A' });
  await send({ currentTime: 40, observedAt: midnight + 2000, voice: 'B' },
    { currentTime: 35, observedAt: midnight - 3000, playbackStarted: true });
  state.match = { status: 'ok', exact: true, animeId: 101 };
  await send({ currentTime: 50, observedAt: midnight + 3000, voice: 'A' },
    { currentTime: 45, observedAt: midnight - 2000, playbackStarted: true });
  const history = (await storage.local.get('watch-history'))['watch-history'];
  const key = context.localDateKey(midnight);
  const prior = history.days[context.localDateKey(midnight - 5000)];
  const day = history.days[key];
  assert.equal(prior, undefined, 'an opened episode without playback time is not day activity');
  assert.equal(day.watchedSeconds, 15, 'whole delta goes to observation date');
  assert.equal(day.details.length, 3, 'voice and confirmed identity are separate');
  assert.equal(day.details[0].watchedSeconds, 5);
  assert.equal(day.details[0].position, 15, 'a seek without playback does not move the day observation');
  assert.equal(day.details[0].animeId, 100);
  assert.equal(day.details[2].animeId, 101);
  await send({ currentTime: 999, observedAt: midnight + 500, voice: 'A' });
  assert.equal(day.details[2].position, 50, 'older observations cannot replace the confirmed endpoint');
  for (let n = 2; n <= 35; n++) {
    await send({ episode: n, currentTime: 20, observedAt: midnight + 10_000 + n },
      { episode: n, currentTime: 15, observedAt: midnight + 5000 + n, playbackStarted: true });
  }
  assert.equal(day.details.length, 32);
  assert.equal(day.detailsPartial, true);
  assert.equal(day.episodeKeys.length, 35, 'cap does not change existing totals');
});

test('existing day without details stays partial even with zero total', async () => {
  const localStorage = makeStorage();
  const observedAt = new Date(2026, 9, 5, 12).getTime();
  const key = '2026-10-05';
  await localStorage.set({ 'watch-history': { records: { 'legacy::1': { title: 'Legacy', episode: 1,
    watchedSeconds: 0, voice: 'Old voice', lastWatchedAt: observedAt - 1000 } },
    days: { [key]: { watchedSeconds: 0, episodeKeys: [] } } } });
  const { context, storage } = loadServiceWorker({ localStorage, fetchImpl: async () => { throw Error('unexpected_network'); } });
  const state = { recognition: { title: 'Legacy' }, match: { status: 'ok', exact: true, animeId: 101 },
    player: { episode: 1, currentTime: 5, duration: 1200, observedAt, reason: 'pause' } };
  await context.queueHistoryUpdate(state, state.player,
    { episode: 1, currentTime: 0, observedAt: observedAt - 5000, playbackStarted: true });
  const day = (await storage.local.get('watch-history'))['watch-history'].days[key];
  assert.equal(day.detailsPartial, true);
  assert.equal(day.details[0].watchedSeconds, 5);
  assert.equal(day.details[0].voice, null, 'old record voice is not an observation');
});

test('opening or seeking episodes keeps resume but adds no episode to the day', async () => {
  const { context, storage } = loadServiceWorker({ fetchImpl: async () => { throw Error('unexpected_network'); } });
  const observedAt = new Date(2026, 11, 6, 12).getTime();
  const state = { recognition: { title: 'Browsed Anime' }, match: { status: 'ok', exact: true, animeId: 7 } };
  for (let episode = 1; episode <= 5; episode++) {
    state.player = { episode, currentTime: 0, duration: 1440, observedAt: observedAt + episode, reason: 'loadedmetadata' };
    await context.queueHistoryUpdate(state, state.player, null);
  }
  state.player = { episode: 5, currentTime: 600, duration: 1440, observedAt: observedAt + 10, reason: 'seeked', playbackStarted: true };
  await context.queueHistoryUpdate(state, state.player, { episode: 5, currentTime: 0, observedAt: observedAt + 5, playbackStarted: true });
  const history = (await storage.local.get('watch-history'))['watch-history'];
  assert.equal(history.records['browsed anime::5'].position, 600, 'resume still follows the player');
  assert.equal(history.days[context.localDateKey(observedAt)], undefined);
  state.player = { episode: 5, currentTime: 605, duration: 1440, observedAt: observedAt + 5010, reason: 'timeupdate', playbackStarted: true };
  await context.queueHistoryUpdate(state, state.player, { ...history.records['browsed anime::5'], currentTime: 600, observedAt: observedAt + 10, playbackStarted: true, episode: 5 });
  const day = (await storage.local.get('watch-history'))['watch-history'].days[context.localDateKey(observedAt)];
  assert.deepEqual(Array.from(day?.episodeKeys || []), ['browsed anime::5'], 'only the episode actually played counts today');
});

test('local history queue rejects a replacement page or anime before writing', async () => {
  const { context, storage } = loadServiceWorker({ fetchImpl: async () => { throw Error('unexpected_network'); } });
  const state = { recognition: { title: 'Old Anime' }, navigationToken: 'old-document',
    match: { status: 'ok', exact: true, animeId: 101 },
    player: { episode: 1, currentTime: 10, duration: 1200, observedAt: 1000, reason: 'pause' } };
  const queued = context.queueHistoryUpdate(state, state.player, null);
  state.navigationToken = 'new-document';
  state.match = { status: 'ok', exact: true, animeId: 202 };
  await queued;
  assert.equal((await storage.local.get('watch-history'))['watch-history'], undefined);
});

test('unmatched metadata without playback does not enter local history', async () => {
  const { context, storage } = loadServiceWorker({ fetchImpl: async () => { throw Error('unexpected_network'); } });
  const state = { tabId: 5, recognition: { title: 'Unresolved Anime' }, match: { status: 'none' },
    player: { episode: 1, currentTime: 10, duration: 1200, observedAt: 1000, reason: 'pause' } };
  for (const duration of [30, 1200]) {
    state.player.duration = duration;
    await context.queueHistoryUpdate(state, state.player, null);
  }
  assert.equal((await storage.local.get('watch-history'))['watch-history'], undefined);
});

test('unmatched local history resumes only for the same source and owner and counts once after binding', async () => {
  let requests = 0;
  const { context, storage, chrome } = loadServiceWorker({ fetchImpl: async () => {
    requests++;
    throw Error('unexpected_network');
  } });
  const pageUrl = 'https://anime.example/watch?private=secret';
  context.noteSessionIdentity({ ok: true, payload: { success: false } });
  const state = { tabId: 5, sourceOrigin: 'https://anime.example', pageUrl, localSourceKey: 'source-a',
    recognition: { title: 'Unresolved Anime' }, match: { status: 'none' }, navigationToken: 'first',
    topDocumentId: 'doc', player: { episode: 4, voice: 'Dub', currentTime: 10, duration: 1200,
      playbackStarted: true, playing: true, observedAt: 1000, reason: 'pause' } };
  const tabs = vm.runInContext('stateByTab', context);
  tabs[5] = state;
  await context.queueHistoryUpdate(state, state.player, null);
  for (let i = 0; i < 7; i++) {
    const previous = state.player;
    state.player = { ...previous, currentTime: previous.currentTime + 10, observedAt: previous.observedAt + 10000 };
    await context.queueHistoryUpdate(state, state.player, previous);
  }
  const history = async () => (await storage.local.get('watch-history'))['watch-history'];
  const saved = await history();
  await context.maybeSyncProgress(state, true);
  assert.equal(requests, 0);
  assert.deepEqual(Object.keys(saved.records), []);
  assert.equal(JSON.stringify(saved).includes('secret'), false);
  const activity = context.AniRekoActivity;
  const day = data => Object.values(activity.browserDays(data, 'guest').days)[0];
  assert.equal(day(saved).watchedSeconds, 70);
  assert.equal(day(saved).details[0].voice, 'Dub');
  assert.equal(Object.keys(activity.browserDays(saved, 'user:12').days).length, 0);
  const hints = [];
  chrome.tabs.sendMessage = async (id, message) => {
    if (message.type === 'anireko-detector-status') return { ok: true, documentUrl: pageUrl,
      documentToken: tabs[id].navigationToken, resumeRoute: 0 };
    if (message.type === 'anireko-resume-hint') hints.push(message);
  };
  async function visit(token, localSourceKey) {
    tabs[5] = { ...state, player: null, navigationToken: token, localSourceKey };
    await context.maybeSendResumeHint(5, tabs[5], context.captureLocalWrite());
  }
  await visit('other', 'source-b');
  assert.equal(hints.length, 0);
  await storage.local.set({ 'resume-hint': false });
  await visit('disabled', 'source-a');
  assert.equal(tabs[5].resumeAtOpen.position, 80);
  assert.equal(hints.length, 0);
  await storage.local.set({ 'resume-hint': true });
  await visit('reload', 'source-a');
  assert.equal(hints[0]?.position, 80);
  assert.equal(hints[0].episode, 4);
  assert.equal(hints[0].voice, 'Dub');
  assert.equal(hints[0].accountBacked, false);
  context.noteSessionIdentity({ ok: true, payload: { success: true, user: { id: 12 } } });
  await visit('foreign', 'source-a');
  assert.equal(hints.length, 1);
  context.noteSessionIdentity({ ok: true, payload: { success: true } });
  tabs[5] = state;
  state.match = { status: 'ok', exact: true, animeId: 42 };
  const previous = state.player;
  state.player = { ...previous, currentTime: 90, observedAt: 81000 };
  await context.queueHistoryUpdate(state, state.player, previous);
  assert.equal(day(await history()).episodeKeys.length, 1);
  assert.equal(day(await history()).watchedSeconds, 80);
  const evicted = await history();
  evicted.unbound.guest.records = {};
  assert.equal(day(evicted).episodeKeys.length, 1);
});

test('unmatched retention leaves confirmed history intact and bounds owners and records', async () => {
  const { context, storage } = loadServiceWorker({});
  const records = Object.fromEntries(Array.from({ length: 125 }, (_, i) => [i, { lastWatchedAt: i }]));
  await storage.local.set({ 'watch-history': { records: { confirmed: { animeId: 11 } }, days: {},
    unbound: { guest: { records, days: {}, updatedAt: 50 } } } });
  const state = { recognition: { title: 'Test' }, match: { status: 'none' }, localSourceKey: 'scope',
    player: { episode: 1, playbackStarted: true, currentTime: 25, duration: 1000, reason: 'pause', observedAt: 500 } };
  for (const id of [0, 1, 2, 3, 4]) {
    context.noteSessionIdentity({ ok: true, payload: { success: Boolean(id), user: { id } } });
    state.player.observedAt++;
    await context.queueHistoryUpdate(state, state.player, null);
    const saved = (await storage.local.get('watch-history'))['watch-history'];
    assert.equal(saved.records.confirmed.animeId, 11);
    assert(Object.keys(saved.unbound).length <= 4);
    if (id === 0) {
      assert.equal(Object.keys(saved.unbound.guest.records).length, 125);
      assert.equal(saved.unbound.guest.records[0], undefined);
    }
    if (id === 4) assert.equal(saved.unbound.guest, undefined);
  }
});

test('unmatched recognition isolates releases and expired sessions before writing progress', async () => {
  let user = 18;
  let late;
  const { context, storage } = loadServiceWorker({ fetchImpl: async url => {
    if (String(url).includes('/api/search')) return { ok: true, status: 200, json: async () => ({ data: [] }) };
    assert.match(String(url), /session-info/);
    if (late) await late;
    if (user === 'offline') throw Error('offline');
    const id = user;
    return { ok: true, status: 200, json: async () => id ? { success: true, user: { id } } : { success: false } };
  } });
  context.statusIcon = () => ({});
  const origin = 'https://old.yummyani.me';
  const sender = { tab: { id: 9 }, frameId: 0, documentId: 'top' };
  const top = { topFrame: true, documentToken: 'stable-document-token', documentId: 'top', topOrigin: origin, origin };
  const state = () => vm.runInContext('stateByTab[9]', context);
  const history = async () => (await storage.local.get('watch-history'))['watch-history'];
  let url;
  async function recognize(path, title = 'Same Name') {
    url = origin + '/catalog/item/' + path;
    top.documentUrl = url;
    await context.updateTabState({ type: 'recognition', title, url, observedAt: Date.now() }, sender, top);
    return state().localSourceKey;
  }
  const tick = currentTime => context.updateTabState({ type: 'player-progress', playerInstanceId: 'video-1',
    episode: 4, voice: 'Dub', playing: true, playbackStarted: true, locallyVisible: true, mediaGeneration: 1,
    currentTime, duration: 1200, frameUrl: url, observedAt: Date.now(), reason: 'pause' }, sender, top);
  const expire = () => vm.runInContext('sessionInfoExpiresAt = 0', context);
  const key = await recognize('first?secret=ignore');
  assert.match(key, /^[a-f0-9]{64}$/);
  assert.equal(await recognize('first?secret=ignore', 'Corrected Name'), key);
  assert.equal(context.localReleaseKey(origin + '/shows/one/episode-5?secret=yes', origin), '/shows/one');
  assert.equal(context.localReleaseKey(origin + '/shows/two#scene', origin), '/shows/two');
  assert.equal(await recognize('first/episode/4#new'), key);
  await tick(10);
  await tick(69);
  assert.equal((await history()).unbound['user:18'].records[key + '::4'].resumePoint, null);
  await tick(70);
  assert.equal((await history()).unbound['user:18'].records[key + '::4'].resumePoint.position, 70);
  const other = await recognize('second');
  assert.notEqual(other, key);
  await tick(150);
  assert.equal((await history()).unbound['user:18'].records[other + '::4'].resumePoint, null);
  for (const next of [19, null]) {
    user = next;
    expire();
    await assert.rejects(tick(200), /write_binding_changed/);
    await tick(201);
    assert.equal((await history()).unbound[next ? 'user:19' : 'guest'].records[other + '::4'].resumePoint, null);
  }
  user = 'offline';
  expire();
  await tick(300);
  const buckets = (await history()).unbound;
  assert.equal(buckets.guest.records[other + '::4'].position, 201);
  const offline = context.localHistoryOwner();
  assert.match(offline, /^offline:/);
  assert.equal(buckets[offline], undefined);
  assert.equal(vm.runInContext('Object.values(offlineHistory.records)[0].position', context), 300);
  const durable = JSON.stringify(buckets);
  for (let n = 1; n <= 6; n++) {
    expire();
    await tick(300 + n);
    assert.equal(JSON.stringify((await history()).unbound), durable);
  }
  assert.equal(buckets['user:18'].records[other + '::4'].position, 150);
  let release;
  late = new Promise(resolve => { release = resolve; });
  expire();
  const pending = tick(400);
  await new Promise(resolve => setImmediate(resolve));
  context.noteSessionIdentity({ ok: true, payload: { success: true, user: { id: 22 } } });
  release();
  await assert.rejects(pending, /write_binding_changed/);
  assert.equal(vm.runInContext('offlineHistory', context), null);
  assert.equal(JSON.stringify((await history()).unbound), durable);
  context.noteSessionIdentity({ ok: false, status: 503 });
  assert.notEqual(context.localHistoryOwner(), offline);
  const secondFailure = context.localHistoryOwner();
  context.noteSessionIdentity({ ok: false, status: 503 });
  assert.notEqual(context.localHistoryOwner(), secondFailure);
  assert.equal(context.AniRekoActivity.resumeRecords(await history(), null, 'Same Name', other, context.localHistoryOwner()).length, 0);
  assert.equal(JSON.stringify(await history()).includes('secret'), false);
});

test('unmatched manual binding merges prior episodes and daily detail without another tick', async () => {
  const { context, storage } = loadServiceWorker({});
  context.noteSessionIdentity({ ok: true, payload: { success: false } });
  const detail = (episode, seconds, at) => ({ title: 'Same Title', titleKey: 'scope', animeId: null,
    episode, watchedSeconds: seconds, voice: 'Dub', observedAt: at, position: at });
  const history = { records: {}, days: { today: { watchedSeconds: 40, episodeKeys: ['same title::1'],
    details: [{ ...detail(1, 40, 100), animeId: 7, titleKey: null }] } },
    unbound: { guest: { records: { 'scope::1': {}, 'scope::2': {} },
      days: { today: { watchedSeconds: 100, episodeKeys: ['scope::1', 'scope::2'],
        details: [detail(1, 30, 50), detail(2, 70, 70)] } } } } };
  await storage.local.set({ 'watch-history': history });
  vm.runInContext(`stateByTab['5'] = { recognition: { title: 'Same Title' }, localSourceKey: 'scope',
    match: { status: 'ambiguous', query: 'Same Title', candidates: [{ animeId: 7, title: 'Catalog' }] } }`, context);
  assert.equal((await context.bindPopupAnime({tabId: 5, animeId: 7, query: 'Same Title'})).ok, true);
  const saved = (await storage.local.get('watch-history'))['watch-history'];
  for (const record of Object.values(saved.unbound.guest.records)) assert.equal(record.boundId, 7);
  const day = context.AniRekoActivity.browserDays(saved, 'guest').days.today;
  assert.equal(day.watchedSeconds, 140);
  assert.equal(day.episodeKeys.length, 2);
  assert.equal(day.details.length, 2);
  assert.equal(day.details[0].watchedSeconds, 70);
  assert.equal(day.details[0].position, 100);
  assert.equal(day.details[1].animeId, 7);
  assert.equal(saved.days.today.details[0].watchedSeconds, 40);
  saved.unbound.guest.records = {};
  saved.days.today.details[0].title = 'Alias';
  saved.days.today.episodeKeys = ['alias::1'];
  assert.equal(context.AniRekoActivity.browserDays(saved, 'guest').days.today.episodeKeys.length, 2);
  context.bindLocalDays(saved.unbound.guest, 'scope', 8);
  const rebound = context.AniRekoActivity.browserDays(saved, 'guest').days.today;
  assert.equal(rebound.episodeKeys.length, 3);
  assert.equal(rebound.details.length, 3);
  assert.equal(rebound.watchedSeconds, 140);
  assert.equal(saved.unbound.guest.days.today.bindings.scope, 8);
});

test('unmatched SPA recognition sends a new hint for the next ambiguous title', async () => {
  const {context, chrome, storage} = loadServiceWorker({});
  const url = 'https://anime.example/anime/stable-release';
  const top = {topFrame:true, topOrigin:'https://anime.example', documentId:'top',
    documentUrl:url, documentToken:'shared-document-token'};
  const sender = { tab:{id:8}, frameId:0, documentId:'top' };
  const hints = [];
  chrome.tabs.sendMessage = async (_, msg) => {
    if (msg.type === 'anireko-detector-status') return { ok:true, documentToken:top.documentToken, documentUrl:url, resumeRoute:1 };
    if (msg.type === 'anireko-resume-hint') hints.push(msg.title);
  };
  context.noteSessionIdentity({ok:true, payload:{success:false}});
  context.resolveAnimeMatch = async query => ({status:'ambiguous',query});
  context.statusIcon = () => ({});
  const recognize = async title => {
    await context.updateTabState({type:'recognition', title, url, observedAt:Date.now()}, sender, top);
    await new Promise(resolve => setImmediate(resolve));
    return vm.runInContext('stateByTab[8]',context);
  };
  const records = {};
  for (const title of ['First', 'Second']) {
    const state = await recognize(title);
    records[state.localSourceKey + '::1'] = {localOwner:'guest',episode:1,position:123,voice:'Dub',lastWatchedAt:1};
  }
  await storage.local.set({'watch-history':{records:{},days:{},unbound:{guest:{records,days:{}}}}});
  await recognize('First');
  await recognize('Second');
  assert.deepEqual(hints,['First','Second']);
});

test('unmatched provider pages resume on revisit with new tracking parameters and separate same-title releases', async () => {
  const { context, chrome, storage } = loadServiceWorker({});
  context.noteSessionIdentity({ ok: true, payload: { success: false } });
  context.resolveAnimeMatch = async query => ({ status: 'none', query });
  context.statusIcon = () => ({});
  const hints = [];
  let tab = 30;
  chrome.tabs.sendMessage = async (id, msg) => {
    const state = vm.runInContext('stateByTab', context)[id];
    if (msg.type === 'anireko-detector-status') return { ok: true, documentToken: state.navigationToken,
      documentUrl: state.pageUrl, resumeRoute: 0 };
    if (msg.type === 'anireko-resume-hint') hints.push(msg.position);
  };
  async function visit(url) {
    const id = ++tab;
    const top = { topFrame: true, topOrigin: new URL(url).origin, documentUrl: url,
      documentId: 'doc-' + id, documentToken: 'navigation-token-' + id };
    await context.updateTabState({ type: 'recognition', title: 'Магическая революция', url, observedAt: Date.now() },
      { tab: { id }, frameId: 0, documentId: top.documentId }, top);
    await new Promise(resolve => setImmediate(resolve));
    return vm.runInContext('stateByTab', context)[id].localSourceKey;
  }
  const records = {};
  for (const [release, other] of [
    ['https://animesss.com/aniserials/video/action/3586-gerb-demonov.html', '3587'],
    ['https://dreamerscast.com/home/release/621-test', '622'],
    ['https://old.yummyani.me/catalog/item/magicheskaya-revolyuciya', 'other'],
  ]) {
    const key = await visit(release + '?utm_source=fixture-one');
    assert.match(key, /^[a-f0-9]{64}$/);
    const position = tab * 10;
    records[key + '::4'] = { localOwner: 'guest', episode: 4, position, voice: 'Dub', lastWatchedAt: 1 };
    await storage.local.set({ 'watch-history': { records: {}, days: {}, unbound: { guest: { records, days: {} } } } });
    assert.equal(await visit(release + '?utm_source=fixture-two#episode'), key);
    assert.deepEqual(hints.splice(0), [position]);
    assert.notEqual(await visit(release.replace(/3586|621|magicheskaya-revolyuciya/u, other)), key);
    assert.equal(hints.length, 0);
  }
  assert.equal(JSON.stringify(records).includes('fixture-'), false);
  for (const path of ['/', '/watch', '/player/', '/watch?id=42', '/player#episode', '/%zz']) {
    const url = 'https://anime.example' + path;
    const key = await visit(url);
    assert.match(key, /^visit:/);
    assert.notEqual(await visit(url), key);
  }
  for (const url of ['bad input', null, 'https://other.example/anime/test', 'https://user@anime.example/anime/test']) {
    assert.equal(context.localReleaseKey(url, 'https://anime.example'), null);
  }
});

test('unmatched nested generic routes do not produce stable release keys', () => {
  const { context } = loadServiceWorker({});
  const origin = 'https://anime.example';
  for (const path of ['/anime/watch?id=1', '/anime/watch?id=2', '/shows/player?episode=1',
    '/shows/player#episode-2', '/shows/player.html', '/catalog/item/index.html?id=3']) {
    assert.equal(context.localReleaseKey(origin + path, origin), null, path);
  }
  for (const [path, key] of [
    ['/anime/watch-this/episode-2?id=1', '/anime/watch-this'],
    ['/shows/player-one/episode-2#scene', '/shows/player-one'],
    ['/catalog/item/watchmen?tracking=once', '/catalog/item/watchmen'],
  ]) {
    assert.equal(context.localReleaseKey(origin + path, origin), key, path);
  }
});

test('unmatched query-only routes count activity without reusing positions across visits', async () => {
  const {context,storage} = loadServiceWorker({});
  context.noteSessionIdentity({ok:true,payload:{success:false}});
  context.statusIcon = () => ({});
  context.resolveAnimeMatch = async query => ({status:'none',query});
  const sender = {tab:{id:12},frameId:0,documentId:'doc'};
  const top = {topFrame:true,documentId:'doc',documentToken:'shared-document-token',topOrigin:'https://anime.example'};
  async function visit(id) {
    const url = top.topOrigin + '/anime/watch?id=' + id;
    await context.updateTabState({type:'recognition',title:'Same',url,observedAt:Date.now()},sender,{...top,documentUrl:url});
    const state = vm.runInContext('stateByTab[12]',context);
    assert.match(state.localSourceKey,/^visit:/);
    return state;
  }
  const first = await visit('fixture-one');
  const key = first.localSourceKey;
  first.player = {episode:1,playbackStarted:true,playing:true,currentTime:1,duration:1200,observedAt:1000,reason:'pause'};
  await context.queueHistoryUpdate(first,first.player,null);
  for (let i = 1; i <= 6; i++) {
    const previous = first.player;
    first.player = {...previous,currentTime:1 + 10*i,observedAt:1000 + 10000*i};
    await context.queueHistoryUpdate(first,first.player,previous);
  }
  const h = (await storage.local.get('watch-history'))['watch-history'];
  assert.equal(h.unbound.guest.records[key + '::1'].resumePoint.position,61);
  assert.equal(Object.values(h.unbound.guest.days)[0].watchedSeconds,60);
  assert.equal(Object.values(h.unbound.guest.days)[0].episodeKeys.length,1);
  assert.equal(JSON.stringify(h).includes('fixture-one'),false);
  const second = await visit('fixture-two');
  assert.notEqual(second.localSourceKey,key);
  assert.equal(context.AniRekoActivity.resumeRecords(h,null,'Same',second.localSourceKey,'guest').length,0);
});

test('unmatched quota rejection preserves confirmed updates and retries pending observations', async () => {
  const {context,storage} = loadServiceWorker({});
  const local = storage.local;
  const get = local.get, set = local.set;
  local.get = async keys => structuredClone(await get(keys));
  let reject = true;
  local.set = async data => {
    if (reject && data['watch-history']?.unbound) throw Error('QUOTA_BYTES exceeded');
    await set(structuredClone(data));
  };
  await set({'watch-history':{records:{existing:{animeId:77,position:81}},days:{}}});
  context.noteSessionIdentity({ok:true,payload:{success:false}});
  const state = {recognition:{title:'New'},match:{status:'none'},localSourceKey:'scope',
    player:{episode:1,playbackStarted:true,currentTime:45,duration:900,observedAt:1000,reason:'pause'}};
  await context.queueHistoryUpdate(state,state.player,null);
  state.match = {status:'ok',exact:true,animeId:2};
  await context.queueHistoryUpdate(state,state.player,null);
  const read = async () => (await get('watch-history'))['watch-history'];
  assert.equal((await read()).records.existing.position,81);
  assert.equal((await read()).records['new::1'].position,45);
  assert.equal((await read()).unbound,undefined);
  reject = false;
  await context.checkpointLocalHistory(context.captureLocalWrite());
  assert.equal((await read()).unbound.guest.records['scope::1'].position,45);
  assert.equal((await read()).records.existing.position,81);
});

test('unmatched sustained quota failures throttle both write attempts and retain dirty progress', async () => {
  const { context, storage } = loadServiceWorker({});
  context.noteSessionIdentity({ ok: true, payload: { success: false } });
  const local = storage.local;
  const set = local.set;
  let attempts = 0;
  local.set = async values => {
    if (values['watch-history'] && ++attempts <= 4) throw Error('QUOTA_BYTES exceeded');
    return set(values);
  };
  const state = { recognition: { title: 'Local' }, match: { status: 'none' }, localSourceKey: 'scope' };
  const tick = position => {
    state.player = { episode: 1, playbackStarted: true, currentTime: position, duration: 900,
      observedAt: position * 1000, reason: 'timeupdate' };
    return context.queueHistoryUpdate(state, state.player, null);
  };
  for (const start of [1, 20]) {
    vm.runInContext('historyLastFlushAt -= HISTORY_FLUSH_INTERVAL_MS', context);
    await assert.rejects(tick(start), /QUOTA_BYTES/);
    for (let i = 1; i <= 10; i++) await tick(start + i);
    assert.equal(attempts, start === 1 ? 2 : 4);
    assert.equal(vm.runInContext('historyNeedsCheckpoint', context), true);
  }
  await context.checkpointLocalHistory(context.captureLocalWrite());
  assert.equal(attempts, 5);
  assert.equal((await local.get('watch-history'))['watch-history'].unbound.guest.records['scope::1'].position, 30);
  assert.equal(vm.runInContext('historyNeedsCheckpoint', context), false);
});

test('unmatched serialized quota preserves recent days and positions', () => {
  const { context } = loadServiceWorker({});
  const bucket = { records: { latest: { position: 120 } }, days: {} };
  for (let i = 0; i < 90; i++) {
    bucket.days[String(i).padStart(2, '0')] = { details: Array.from({length:32}, () => ({
      title: 'я'.repeat(180), voice: '声'.repeat(80), watchedSeconds: 100 })) };
  }
  assert(Buffer.byteLength(JSON.stringify(bucket)) > 768 * 1024);
  context.limitLocalBytes(bucket);
  assert(Buffer.byteLength(JSON.stringify(bucket)) <= 768 * 1024);
  assert(bucket.days['89']);
  assert.equal(bucket.records.latest.position, 120);
});

test('unmatched malformed storage does not break guest statistics or confirmed history', async () => {
  const { context, storage } = loadServiceWorker({});
  const activity = context.AniRekoActivity;
  const h = { records: { 'legacy::1': { position: 100 }, 'legacy::2': null, 'legacy::3': 4, 'legacy::4': [] }, days: { today: { watchedSeconds: 20 } },
    unbound: { guest: { records: null, days: { today: { watchedSeconds: 40, episodeKeys: 7, details: {} }, bad: null } },
      'user:3': { days: null }, 'user:4': null } };
  assert.equal(activity.browserDays(h, 'guest').days.today.watchedSeconds, 60);
  assert.equal(activity.browserDays(h, 'user:3').days.today.watchedSeconds, 20);
  assert.equal(activity.resumeRecords(h, null, 'Legacy', 'source', 'guest').length, 1);
  assert.equal(activity.resumeRecords(h, null, undefined, 'source', 'guest').length, 0);
  assert.equal(activity.resumeRecords(h, null, 'Legacy', 'source', 'user:3').length, 0);
  await storage.local.set({ 'watch-history': h });
  const state = { recognition: { title: 'Test' }, match: { status: 'ambiguous' }, localSourceKey: 'scope',
    player: { episode: 1, playbackStarted: true, currentTime: 25, duration: 1000, reason: 'pause', observedAt: 500 } };
  await context.queueHistoryUpdate(state, state.player, null);
  assert.equal((await storage.local.get('watch-history'))['watch-history'].unbound.guest.records, null);
  context.noteSessionIdentity({ ok: true, payload: { success: false } });
  await context.queueHistoryUpdate(state, state.player, null);
  const saved = (await storage.local.get('watch-history'))['watch-history'];
  assert.equal(saved.unbound.guest.records['scope::1'].position, 25);
  assert.equal(saved.records['legacy::1'].position, 100);
});

test('metadata response for a replaced player cannot publish or write completion', async () => {
  const { context } = loadServiceWorker({ fetchImpl: async () => { throw Error('unexpected_network'); } });
  let enteredResolve;
  const entered = new Promise((resolve) => { enteredResolve = resolve; });
  let releaseResolve;
  const delayed = new Promise((resolve) => { releaseResolve = resolve; });
  context.resolveAnimeMatch = async () => { enteredResolve(); return delayed; };
  const state = { recognition: { title: 'Old Anime' }, sourceOrigin: 'https://anime.example',
    match: { status: 'ok', exact: true, animeId: 101, completionMetadataReady: false },
    player: { episode: 12, watched: true, currentTime: 1200, duration: 1200 } };
  const originalMatch = state.match;
  const pending = context.refreshCompletionMetadataForPlayback(state);
  await entered;
  state.player = { episode: 1, watched: false, currentTime: 10, duration: 1200 };
  releaseResolve({ status: 'ok', exact: true, animeId: 101, completionMetadataReady: true,
    releaseStatus: 'FINISHED', totalEpisodes: 12 });
  await pending;
  assert.equal(state.match, originalMatch);
  assert.equal(state.autoMark, undefined);
  assert.equal(vm.runInContext("completionMetadataRefreshedInSession.has('101:12')", context), false);
});

test('observed account replacement prevents publishing a late cycle progress ACK', async () => {
  let releasePost;
  const delayed = new Promise((resolve) => { releasePost = resolve; });
  let enteredPost;
  const entered = new Promise((resolve) => { enteredPost = resolve; });
  const snapshot = completeControllerSnapshot(true);
  snapshot.history_adopted = true;
  const { context, chrome, storage } = loadServiceWorker({
    historyFetchImpl: async (_url, options) => {
      if (options.method === 'POST') { enteredPost(); return delayed; }
      return { ok: true, status: 200, json: async () => snapshot };
    },
    fetchImpl: async () => { throw Error('unexpected_legacy_endpoint'); },
  });
  const session = (id) => ({ ok: true, payload: { success: true, user: { id } } });
  context.noteSessionIdentity(session(18));
  const { state } = prepareController(context, chrome);
  state.player = naturalPlayer(10, Date.now());
  await context.loadWatchController(context.captureProgressEvent(state), context.captureLocalWrite(), 18);
  const pending = context.maybeSyncProgress(state, true);
  await entered;
  context.noteSessionIdentity(session(19));
  releasePost({ ok: true, status: 200, json: async () => ({ history_id: controllerHistoryId,
    anime_id: 101, foreground: snapshot.foreground, state: snapshot.start_state }) });
  await pending;
  const record = (await storage.local.get('watch-command-pending-v1'))['watch-command-pending-v1'];
  assert.equal(record.acknowledged, false);
  assert.equal(state.progressSync, undefined);
});

test('late taste response cannot repopulate a cache after clear', async () => {
  let releaseTaste;
  const delayed = new Promise((resolve) => { releaseTaste = resolve; });
  const { context } = loadServiceWorker({ fetchImpl: async () => delayed });
  const pending = context.resolveTasteMatch(101, 'user:18');
  const observed = assert.rejects(pending, /write_binding_changed/);
  await context.handlePopupRequest({ type: 'popup-delete-local-data' });
  releaseTaste({ ok: true, status: 200, json: async () => ({ data: {
    has_profile: true, match_percent: 90, label_key: 'very_likely', confidence_label_key: 'high' } }) });
  await observed;
  assert.equal(vm.runInContext('tasteCache.size', context), 0);
});

test('a distinct concurrent control cannot borrow the first control success', async () => {
  const { context } = loadServiceWorker({ fetchImpl: async () => { throw Error('unexpected_network'); } });
  let release;
  const delayed = new Promise((resolve) => { release = resolve; });
  let secondRan = false;
  const first = context.exclusiveLocalControl(async () => delayed);
  try {
    await assert.rejects(context.exclusiveLocalControl(async () => { secondRan = true; }), /local_control_busy/);
  } finally { release(); await first; }
  assert.equal(secondRan, false);
});

test('old metadata cleanup cannot release a new same-key reservation', async () => {
  const { context } = loadServiceWorker({ fetchImpl: async () => { throw Error('unexpected_network'); } });
  const releases = [];
  const entered = [];
  context.resolveAnimeMatch = async () => new Promise((resolve) => { releases.push(resolve); entered.shift()?.(); });
  const state = { recognition: { title: 'Reserved Anime' }, sourceOrigin: 'https://anime.example',
    match: { status: 'ok', exact: true, animeId: 101, completionMetadataReady: false },
    player: { episode: 12, watched: true } };
  const waitForEntry = () => new Promise((resolve) => entered.push(resolve));
  const firstEntered = waitForEntry();
  const first = context.refreshCompletionMetadataForPlayback(state); await firstEntered;
  await context.handlePopupRequest({ type: 'popup-delete-local-data' });
  const secondEntered = waitForEntry();
  const second = context.refreshCompletionMetadataForPlayback(state);
  // One queued turn is enough to inspect admission: no timeout is the oracle.
  await new Promise((resolve) => setImmediate(resolve));
  try {
    assert.equal(releases.length, 2, 'new epoch must admit the same metadata key');
    await secondEntered;
    const reservation = vm.runInContext("completionMetadataRefreshInFlight.get('101:12')", context);
    releases[0]({ status: 'error' }); await first;
    assert.equal(vm.runInContext("completionMetadataRefreshInFlight.get('101:12')", context), reservation);
    await context.refreshCompletionMetadataForPlayback(state);
    assert.equal(releases.length, 2, 'concurrent current-epoch attempt must collapse');
  } finally {
    releases.forEach((release) => release({ status: 'error' }));
    await Promise.all([first, second]);
  }
  assert.equal(vm.runInContext('completionMetadataRefreshInFlight.size', context), 0);
});

test('tab close cleans persisted state without uploading stale playback after a worker restart', async () => {
  const sent = [];
  const { context, storage } = loadServiceWorker({ fetchImpl: async (_url, options) => {
    sent.push(JSON.parse(options.body)); return { ok: true, status: 204, json: async () => null };
  } });
  context.activeSyncAccount = async () => ({ userId: 18 });
  await storage.session.set({ 'tab:5': { tabId: 5, navigationToken: 'stored-document',
    pageUrl: 'https://anime.example/watch', sourceOrigin: 'https://anime.example',
    match: { status: 'ok', exact: true, animeId: 101 },
    player: { playbackStarted: true, episode: 1, currentTime: 10, duration: 1200 } } });
  await context.finalizeRemovedTab(5);
  assert.equal(sent.length, 0);
  assert.equal((await storage.session.get('tab:5'))['tab:5'], undefined);
});

for (const boundary of ['close', 'restart', 'pause then close', 'player close', 'pagehide then close', 'close during another mutation']) test('attested progress is sent once at '+ boundary, async () => {
  const posts = [];
  let releaseResponse;
  let signalRequest;
  const heldResponse = new Promise(resolve => { releaseResponse = resolve; });
  const requestStarted = new Promise(resolve => { signalRequest = resolve; });
  const snapshot = completeControllerSnapshot(true);
  snapshot.history_adopted = true;
  const workerOptions = {
    fetchImpl: async () => { throw Error('unexpected_legacy_endpoint'); },
    historyFetchImpl: async (_url, options) => {
      if (options.method === 'POST') {
        const request = JSON.parse(options.body);
        if (request.operation === 'initialize') {
          signalRequest();
          await heldResponse;
          return { ok: false, status: 429, json: async () => ({}) };
        }
        posts.push(request);
        return { ok: true, status: 200, json: async () => ({ history_id: controllerHistoryId,
          anime_id: 101, foreground: snapshot.foreground, state: snapshot.start_state }) };
      }
      return { ok: true, status: 200, json: async () => snapshot };
    },
  };
  let { context, chrome, storage } = loadServiceWorker(workerOptions);
  const { state } = prepareController(context, chrome);
  state.player = naturalPlayer(15, Date.now());
  state.progressSync = { key: '101:1', at: Date.now(), position: 10 };
  await context.loadWatchController(context.captureProgressEvent(state), context.captureLocalWrite(), 18);
  await context.maybeSyncProgress(state, false);
  assert.deepEqual(posts, [], 'ordinary playback retained the next exact live observation');
  if (boundary === 'pause then close' || boundary === 'pagehide then close') {
    state.player = { ...state.player, reason: boundary.split(' ')[0] };
    await context.maybeSyncProgress(state, true);
    assert.equal(posts.length, 1);
  } else if (boundary === 'player close') {
    await context.flushTabProgress(71, context.captureLocalWrite(), false);
    assert.equal(posts.length, 1);
  }
  if (boundary === 'restart') {
    await storage.session.set({ 'tab:71': JSON.parse(JSON.stringify(state)) });
    ({ context, chrome, storage } = loadServiceWorker({ ...workerOptions,
      localStorage: storage.local, sessionStorage: storage.session }));
    context.activeSyncAccount = async () => ({ userId: 18 });
  } else {
    context.invalidateWatchController();
  }
  if (boundary === 'close during another mutation') {
    const other = { ...adoptionState(), tabId: 72, topDocumentId: 'native-document-b', navigationToken: 'nav-b' };
    other.match = { ...other.match, animeId: 202 };
    context.otherCloseTestTab = other;
    vm.runInContext('stateByTab[72] = otherCloseTestTab', context);
    chrome.tabs.sendMessage = async id => {
      if (id !== 72) throw Error('closed_document');
      return { ok: true, documentUrl: other.pageUrl, documentToken: other.navigationToken };
    };
    const binding = context.captureLocalWrite();
    const otherSnapshot = { ...completeControllerSnapshot(), primary_history_id: null };
    const projection = context.publishWatchCapabilities(context.captureProgressEvent(other), binding, 18, otherSnapshot);
    const mutation = context.executeWatchCapability(projection.actions.find(action => action.command === 'initialize').capabilityId, binding);
    await Promise.race([requestStarted, mutation.then(() => assert.fail('the other tab must reach its held POST'))]);
    const closed = context.finalizeRemovedTab(71);
    const completed = await Promise.race([closed.then(() => true), new Promise(resolve => setImmediate(() => resolve(false)))]);
    releaseResponse();
    await mutation;
    assert.equal(completed, false, 'tab close waits for the other tab’s reservation');
    await closed;
  } else {
    chrome.tabs.sendMessage = () => { throw Error('closed_document'); };
    await context.finalizeRemovedTab(71);
  }
  assert.equal(posts.length, 1);
  assert.equal(posts[0].command, 'progress');
  assert.equal(posts[0].cycle_id, controllerCycleId);
  assert.equal(posts[0].position_sec, 15);
  assert.equal((await storage.session.get('tab-close-progress:71'))['tab-close-progress:71'], undefined);
});

test('tab close cannot adopt another tab ID stored under its key', async () => {
  const { context, storage } = loadServiceWorker({ fetchImpl: async () => { throw Error('unexpected_network'); } });
  let authorizations = 0;
  context.activeSyncAccount = async () => { authorizations++; return { userId: 18 }; };
  await storage.session.set({ 'tab:5': { tabId: 6, sourceOrigin: 'https://anime.example',
    match: { status: 'ok', exact: true, animeId: 101 },
    player: { playbackStarted: true, episode: 1, currentTime: 10, duration: 1200 } } });
  await context.finalizeRemovedTab(5);
  assert.equal(authorizations, 0);
});

test('popup session cache survives worker memory loss and refreshes after ten minutes', async () => {
  let requests = 0;
  const { context } = loadServiceWorker({ fetchImpl: async () => {
    requests++;
    return { ok: true, status: 200, json: async () => ({ success: true, user: { id: 18, name: 'Viewer' } }) };
  } });
  const read = () => context.handlePopupRequest({ type: 'popup-session-info' });
  assert.equal((await read()).payload.user.id, 18);
  vm.runInContext('sessionInfoCache = null; sessionInfoExpiresAt = 0;', context);
  assert.equal((await read()).payload.user.id, 18);
  assert.equal(requests, 1);
  vm.runInContext('sessionInfoExpiresAt -= 10 * 60_000;', context);
  await read();
  assert.equal(requests, 2);
});

test('a guest popup session expires within six seconds and never fetches taste', async () => {
  let requests = 0;
  const { context } = loadServiceWorker({ fetchImpl: async (url) => {
    assert.match(String(url), /session-info\.php/);
    requests++;
    return { ok: true, status: 200, json: async () => requests === 1
      ? { success: false } : { success: true, user: { id: 18 } } };
  } });
  const read = () => context.handlePopupRequest({ type: 'popup-session-info' });
  assert.equal((await read()).payload.success, false);
  assert.equal((await context.resolveTasteMatch(101, 'guest')).status, 'guest');
  assert.equal(requests, 1);
  vm.runInContext('sessionInfoExpiresAt -= 6_000', context);
  assert.equal((await read()).payload.user.id, 18);
  assert.equal(requests, 2);
});

test('popup exposes only a neutral mark for a persistently rejected save on its account', async () => {
  const { context, chrome, storage } = loadServiceWorker();
  const { state } = prepareController(context, chrome);
  context.privacyConsentAccepted = async () => true;
  await storage.local.set({
    'auto-mark': true, 'sync-account': { id: 18 },
    'watch-recovery-v1': { commandId: 'rejected-command', rejected: 403, manualRejected: true },
    'watch-command-pending-v1': { request: { command_id: 'rejected-command', expected_user_id: 18, anime_id: 202, episode: 7 } },
    'watch-history': { records: { prior: { animeId: 202, title: 'Previous title' } } },
  });
  await storage.session.set({ 'popup-session-info-v1': { user: { id: 18 } } });
  const status = (userId) => context.handlePopupRequest({
    type: 'popup-watch-save-status', tabId: 71, animeId: state.match.animeId, expectedUserId: userId,
  });
  const own = await status(18);
  assert.deepEqual(JSON.parse(JSON.stringify(own)), { unsaved: true });
  await storage.local.set({ 'sync-account': { id: 19 } });
  await storage.session.set({ 'popup-session-info-v1': { user: { id: 19 } } });
  const foreign = await status(19);
  assert.deepEqual(JSON.parse(JSON.stringify(foreign)), { unsaved: false });
});

test('a stuck watch command is parked without losing its immutable intent or backoff', async () => {
  const { context, storage } = loadServiceWorker();
  const binding = context.captureLocalWrite();
  const key = 'watch-command-pending-v1';
  const recoveryKey = 'watch-recovery-v1';
  const parkedKey = 'watch-parked-v1';
  const request = (animeId, effectiveId, commandId, userId = 18) => ({
    anime_id: animeId, expected_effective_anime_id: effectiveId, command_id: commandId, expected_user_id: userId,
  });
  const a = { action: 'history-command', request: request(101, 100, 'a'), acknowledged: false };
  const b = { action: 'history-command', request: request(202, 200, 'b'), acknowledged: true };
  const pacing = { commandId: 'a', attempt: 2, nextAt: 123456 };
  await storage.local.set({ [key]: a, [recoveryKey]: pacing });

  await context.selectWatchLane(binding, request(102, 100, 'alias'));
  await context.selectWatchLane(binding, request(303, 300, 'foreign', 19));
  assert.deepEqual((await storage.local.get(key))[key], a, 'aliases and account transitions preserve order');
  await context.selectWatchLane(binding, b.request);
  const displaced = await storage.local.get([key, parkedKey]);
  assert.equal(displaced[key], null, 'unrelated title can admit a new write');
  assert.deepEqual(JSON.parse(JSON.stringify(displaced[parkedKey]['18:100'])), { record: a, recovery: pacing });

  await storage.local.set({ [key]: b });
  await context.selectWatchLane(binding, a.request);
  const restored = await storage.local.get([key, recoveryKey, parkedKey]);
  assert.deepEqual(JSON.parse(JSON.stringify(restored[key])), a);
  assert.deepEqual(JSON.parse(JSON.stringify(restored[recoveryKey])), pacing);
  assert.deepEqual(JSON.parse(JSON.stringify(restored[parkedKey]['18:200'].record)), b, 'acknowledgement survives switching lanes');
  assert.equal(restored[parkedKey]['18:100'], undefined);
});

test('initialize rejection expires when the episode changes in the same document', () => {
  const { context } = loadServiceWorker();
  const binding = context.captureLocalWrite();
  const event = { topDocumentId: 'doc', navigationToken: 'nav', match: { animeId: 101 }, player: { episode: 2 } };
  const marker = { userId: 18, animeId: 101, documentId: 'doc', navigationToken: 'nav',
    episode: 2, revision: binding.revision };
  assert.equal(context.currentInitializeRejection(marker, event, binding, 18), true);
  assert.equal(context.currentInitializeRejection(marker, { ...event, player: { episode: 3 } }, binding, 18), false);
});

test('initialize respects its account Retry-After and invalidates the session on 409', async () => {
  let posts = 0;
  const { context, chrome, storage } = loadServiceWorker({
    historyFetchImpl: async (_url, options) => {
      assert.equal(options.method, 'POST');
      posts++;
      return { ok: false, status: posts === 1 ? 429 : 409,
        headers: { get: key => key === 'Retry-After' && posts === 1 ? '120' : null },
        json: async () => ({}) };
    },
  });
  const { state } = prepareController(context, chrome);
  const binding = context.captureLocalWrite();
  await storage.session.set({ 'popup-session-info-v1': { user: { id: 18 } } });
  vm.runInContext('sessionInfoExpiresAt = Date.now() + 60_000', context);
  const snapshot = completeControllerSnapshot();
  snapshot.primary_history_id = null;
  const initialize = () => {
    const projection = context.publishWatchCapabilities(context.captureProgressEvent(state), binding, 18, snapshot);
    return context.executeWatchCapability(projection.actions.find(action => action.command === 'initialize').capabilityId, binding);
  };
  assert.equal((await initialize()).status, 429);
  const blocked = await initialize();
  assert.equal(blocked.status, 429);
  assert.ok(blocked.retryAfterMs > 115_000);
  assert.equal(posts, 1);
  await storage.session.remove('watch-init-backoff:18');
  assert.equal((await initialize()).status, 409);
  assert.equal(vm.runInContext('sessionInfoExpiresAt', context), 0);
  assert.equal((await storage.session.get('popup-session-info-v1'))['popup-session-info-v1'], undefined);
});

test('manual sync renews its binding after a guest session resolves to the requested account', async () => {
  let userId = 18;
  const { context } = loadServiceWorker({ fetchImpl: async () => ({
    ok: true, status: 200, json: async () => ({ success: true, user: { id: userId } }),
  }) });
  context.noteSessionIdentity({ ok: true, payload: { success: false } });
  const before = context.captureLocalWrite().revision;
  context.syncPopupPositions = async (_message, binding) => {
    assert.notEqual(binding.revision, before);
    assert.equal(context.localWriteCurrent(binding), true);
    return { ok: true, status: 200, payload: { progressSynced: true } };
  };
  const message = { type: 'popup-sync-current', expectedUserId: 18, expectedRevision: before };
  const result = await context.handlePopupRequest(message);
  assert.equal(result.payload.progressSynced, true);
  assert.notEqual(result.payload.localWriteRevision, before);
  userId = 19;
  const mismatch = await context.handlePopupRequest({ ...message, expectedRevision: result.payload.localWriteRevision });
  assert.equal(mismatch.payload.error, 'account_changed');
});

test('session response binds the newly shown account to a fresh popup capability', async () => {
  const { context } = loadServiceWorker({ fetchImpl: async () => ({ ok: true, status: 200,
    json: async () => ({ success: true, user: { id: 19 } }) }) });
  context.noteSessionIdentity({ ok: true, payload: { success: true, user: { id: 18 } } });
  vm.runInContext('sessionInfoExpiresAt = 0', context);
  const runtime = await context.handlePopupRequest({ type: 'popup-runtime-info' });
  const session = await context.handlePopupRequest({ type: 'popup-session-info',
    expectedRevision: runtime.payload.localWriteRevision });
  assert.equal(session.payload.user.id, 19);
  assert.equal(typeof session.payload.localWriteRevision, 'string');
  assert.notEqual(session.payload.localWriteRevision, runtime.payload.localWriteRevision);
  const result = await context.handlePopupRequest({ type: 'popup-update-preferences', operation: 'disable-sync',
    expectedRevision: session.payload.localWriteRevision });
  assert.equal(result.status, 200);
});

test('guest session refresh keeps local clear available in the actual popup account renderer', async () => {
  const { context, storage } = loadServiceWorker({ fetchImpl: async () => ({ ok: false, status: 401,
    json: async () => ({ success: false, error: 'unauthorized' }) }) });
  context.noteSessionIdentity({ ok: true, payload: { success: true, user: { id: 18 } } });
  vm.runInContext('sessionInfoExpiresAt = 0', context);
  const runtime = await context.handlePopupRequest({ type: 'popup-runtime-info' });
  await storage.local.set({ sentinel: 'must-clear' });
  const elements = new Map();
  const popup = vm.createContext({
    document: { getElementById(id) { if (!elements.has(id)) elements.set(id, {}); return elements.get(id); } },
    siteBase: 'https://anireko.com', siteLocale: 'ru', stored: {}, SYNC_ACCOUNT_KEY: 'sync-account',
    autoMarkToggle: {}, syncAccountActive: false, currentUserId: null, t: (key) => key,
    localWriteRevision: runtime.payload.localWriteRevision, accountActivityEpoch: 0, sessionEpoch: 0,
    PRIVACY_CONSENT_KEY: 'privacy-consent', PRIVACY_CONSENT_VERSION: 1, setSyncPrompt: () => {}, DEEP_LINK_SIGN_IN: '/extension#anireko-login',
    chrome: { storage: { local: { get: async () => ({ 'privacy-consent': { version: 1, acceptedAt: 1 } }) } },
      runtime: { sendMessage: message => context.handlePopupRequest(message) } },
    requestBackground: (type) => context.handlePopupRequest({ type, expectedRevision: popup.localWriteRevision }),
  });
  const source = fs.readFileSync(path.join(extensionDir, 'popup.js'), 'utf8');
  const start = source.indexOf('  async function renderAccount() {');
  const end = source.indexOf('  function setCheck(', start);
  assert.ok(start >= 0 && end > start, 'extract the unchanged production account renderer');
  vm.runInContext(source.slice(start, end), popup);
  await popup.renderAccount();
  assert.notEqual(popup.localWriteRevision, runtime.payload.localWriteRevision);
  assert.equal(popup.autoMarkToggle.disabled, true, 'guest must not gain account sync');
  const result = await popup.requestBackground('popup-delete-local-data');
  assert.equal(result.status, 200);
  assert.equal((await storage.local.get('sentinel')).sentinel, undefined);
});

test('manual sync after worker restart requires a verifiable live document', async () => {
  const sent = [];
  const { context, storage } = loadServiceWorker({ fetchImpl: async (_url, options) => {
    sent.push(JSON.parse(options.body)); return { ok: true, status: 204, json: async () => null };
  } });
  context.activeSyncAccount = async () => ({ userId: 18 });
  await storage.session.set({ 'tab:5': { tabId: 5, navigationToken: 'stored-document',
    recognition: { title: 'Restored Anime' }, pageUrl: 'https://anime.example/watch',
    sourceOrigin: 'https://anime.example', match: { status: 'ok', exact: true, animeId: 101 },
    player: { playbackStarted: true, episode: 1, currentTime: 10, duration: 1200 } } });
  const response = await context.syncPopupCurrent({ tabId: 5, expectedUserId: 18 });
  assert.equal(response.status, 200);
  assert.equal(response.payload.progressSynced, false);
  assert.equal(sent.length, 0);
});

test('popup recovery rejects a persisted state belonging to a different native tab', async () => {
  const { context, storage } = loadServiceWorker({ fetchImpl: async () => { throw Error('unexpected_network'); } });
  await storage.session.set({ 'tab:5': { tabId: 6 } });
  assert.equal(await context.popupTabState(5), null);
  assert.equal(vm.runInContext("stateByTab['5']", context), undefined);
});

test('popup recovery preserves a sensor publication that wins during the session read', async () => {
  const { context, storage } = loadServiceWorker({ fetchImpl: async () => { throw Error('unexpected_network'); } });
  let releaseRead;
  storage.session.get = async () => new Promise((resolve) => { releaseRead = resolve; });
  const pending = context.popupTabState(5);
  vm.runInContext("stateByTab['5'] = { tabId: 5, navigationToken: 'new-document' };", context);
  const winner = vm.runInContext("stateByTab['5']", context);
  releaseRead({ 'tab:5': { tabId: 5, navigationToken: 'old-document' } });
  assert.equal(await pending, winner);
  assert.equal(vm.runInContext("stateByTab['5']", context), winner);
});

test('popup recovery cannot admit a late persisted state after account invalidation', async () => {
  const { context, storage } = loadServiceWorker({ fetchImpl: async () => { throw Error('unexpected_network'); } });
  let releaseRead;
  storage.session.get = async () => new Promise((resolve) => { releaseRead = resolve; });
  const pending = context.popupTabState(5);
  vm.runInContext('localWriteBarrier.invalidate();', context);
  releaseRead({ 'tab:5': { tabId: 5 } });
  await assert.rejects(pending, /write_binding_changed/);
  assert.equal(vm.runInContext("stateByTab['5']", context), undefined);
});

test('routine progress ticks do not redraw the action icon without a semantic transition', async () => {
  const { context, actionCalls } = loadServiceWorker({
    fetchImpl: async () => ({ ok: false, status: 404, json: async () => ({}) }),
  });
  context.statusIcon = (size, state) => ({ size, key: context.actionIconRenderKey(state) });
  const state = {
    recognition: { title: 'Test Anime' },
    match: { status: 'ok' },
    player: {
      playbackStarted: true,
      playing: true,
      watched: false,
      currentTime: 5,
      progress: 0.01,
      reason: 'timeupdate',
    },
  };

  await context.updateActionIcon(7, state);
  await context.updateActionIcon(7, {
    ...state,
    player: { ...state.player, currentTime: 10, progress: 0.02 },
  });
  await context.updateActionIcon(7, {
    ...state,
    player: { ...state.player, currentTime: 15, progress: 0.03 },
  });
  assert.equal(actionCalls.icon.length, 1, 'same playing state renders once');

  const paused = { ...state, player: { ...state.player, playing: false, reason: 'pause' } };
  await context.updateActionIcon(7, paused);
  await context.updateActionIcon(7, {
    ...paused,
    player: { ...paused.player, currentTime: 16, progress: 0.04, reason: 'timeupdate' },
  });
  assert.equal(actionCalls.icon.length, 2, 'pause transition renders exactly once');

  await context.updateActionIcon(7, { ...paused, match: { status: 'ambiguous' } });
  assert.equal(actionCalls.icon.length, 3, 'manual attention transition renders exactly once');
  await context.updateActionIcon(7, { ...paused, match: { status: 'ok', manual: true } });
  assert.equal(actionCalls.icon.length, 4, 'manual resolution renders exactly once');
});

test('navigation and tab removal invalidate per-tab action presentation caches', async () => {
  const { context, actionCalls } = loadServiceWorker({
    fetchImpl: async () => ({ ok: false, status: 404, json: async () => ({}) }),
  });
  context.statusIcon = (size, state) => ({ size, key: context.actionIconRenderKey(state) });
  const sender = { tab: { id: 9 }, frameId: 0, documentId: 'doc-1' };
  const firstContext = {
    topFrame: true,
    documentToken: 'token-1',
    documentId: 'doc-1',
    topOrigin: 'https://anime.example',
    origin: 'https://anime.example',
  };
  const firstPage = {
    type: 'page-observed',
    url: 'https://anime.example/watch/1',
    observedAt: Date.now(),
  };

  await context.updateTabState(firstPage, sender, firstContext);
  await context.updateTabState(firstPage, sender, firstContext);
  assert.equal(actionCalls.icon.length, 1, 'same document keeps its render cache');

  await context.updateTabState(
    { ...firstPage, url: 'https://anime.example/watch/2' },
    { ...sender, documentId: 'doc-2' },
    { ...firstContext, documentToken: 'token-2', documentId: 'doc-2' },
  );
  assert.equal(actionCalls.icon.length, 2, 'new document forces one fresh render');

  await context.finalizeRemovedTab(9);
  await context.updateActionIcon(9, {});
  assert.equal(actionCalls.icon.length, 3, 'closed tab drops its presentation cache');
});

test('delayed player interaction cannot cross a same-document navigation epoch', async () => {
  const { context, storage } = loadServiceWorker({
    fetchImpl: async () => ({ ok: false, status: 404, json: async () => ({}) }),
  });
  context.statusIcon = (size, state) => ({ size, key: context.actionIconRenderKey(state) });
  const now = Date.now();
  const sender = { tab: { id: 10 }, frameId: 0, documentId: 'top-doc' };
  const topContext = {
    topFrame: true,
    documentToken: 'top-token',
    documentId: 'top-doc',
    topOrigin: 'https://anime.example',
    origin: 'https://anime.example',
  };

  await context.updateTabState({
    type: 'page-observed',
    url: 'https://anime.example/watch/old',
    observedAt: now - 2_000,
  }, sender, topContext);
  await context.updateTabState({
    type: 'page-observed',
    url: 'https://anime.example/watch/new',
    observedAt: now,
  }, sender, topContext);

  const frameSender = { tab: { id: 10 }, frameId: 1, documentId: 'player-doc' };
  const frameContext = {
    topFrame: false,
    documentToken: 'player-token',
    documentId: 'player-doc',
    topOrigin: 'https://anime.example',
    origin: 'https://player.example',
  };
  await context.updateTabState({
    type: 'player-interaction',
    interactionKind: 'pointer',
    frameUrl: 'https://player.example/embed',
    observedAt: now,
  }, frameSender, frameContext);

  let stored = (await storage.session.get('tab:10'))['tab:10'];
  assert.equal(stored.playerInteractionAt, undefined);
  assert.equal(stored.lastRejectReason, 'stale_player_interaction');

  await context.updateTabState({
    type: 'player-interaction',
    interactionKind: 'pointer',
    frameUrl: 'https://player.example/embed',
    observedAt: now + 1,
  }, frameSender, frameContext);
  stored = (await storage.session.get('tab:10'))['tab:10'];
  assert.equal(stored.playerInteractionAt, now + 1);
  assert.equal(stored.playerInteractionNavigationAt, now);
  assert.equal(stored.playerInteractionPageUrl, 'https://anime.example/watch/new');
});

test('failed action icon writes are retried and cached only after success', async () => {
  const { context, chrome, actionCalls } = loadServiceWorker({
    fetchImpl: async () => ({ ok: false, status: 404, json: async () => ({}) }),
  });
  context.statusIcon = (size, state) => ({ size, key: context.actionIconRenderKey(state) });
  let attempts = 0;
  chrome.action.setIcon = async (value) => {
    attempts += 1;
    if (attempts === 1) throw new Error('temporary action failure');
    actionCalls.icon.push(value);
  };
  const state = {
    recognition: { title: 'Test Anime' },
    match: { status: 'ok' },
    player: { playbackStarted: true, playing: true },
  };

  assert.equal(await context.updateActionIcon(8, state), false);
  assert.equal(await context.updateActionIcon(8, state), true);
  assert.equal(await context.updateActionIcon(8, state), false);
  assert.equal(attempts, 2);
  assert.equal(actionCalls.icon.length, 1);
});

function httpErrorFetch(status = 503) {
  const calls = [];
  async function fetchImpl(url, init) {
    calls.push({ url, init });
    return { ok: false, status, json: async () => ({}) };
  }
  return { fetchImpl, calls };
}

function staleCompletedMatch() {
  return {
    status: 'ok',
    query: 'Stale Title',
    animeId: 42,
    title: 'Stale Title',
    slug: 'stale-title',
    year: 2024,
    type: 'TV',
    totalEpisodes: 12,
    releaseStatus: 'FINISHED',
    completionMetadataReady: true,
    exact: true,
    resolvedAt: Date.now(),
  };
}

async function seedStaleCache({ context, storage }) {
  const key = context.titleSearchKey('Stale Title');
  await storage.local.set({
    'search-cache': {
      [key]: {
        match: staleCompletedMatch(),
        expiresAt: Date.now() + 24 * 3600 * 1000,
      },
    },
    'search-cache-version': 9,
  });
  return key;
}

test('current-title alternatives resolve a missing primary once, without cross-tuple cache reuse', async () => {
  const queries = [];
  const { context } = loadServiceWorker({ fetchImpl: async (url) => {
    const query = new URL(url).searchParams.get('q');
    queries.push(query);
    return { ok: true, status: 200, json: async () => ({ data: query === 'Hantsu x Trash'
      ? [{ id: 11758, title: 'Охотник и корзина', subtitle: 'Hantsu x Trash', exact_alias_match: true }]
      : [] }) };
  } });
  assert.equal((await context.resolveAnimeMatch('Водное поло на грани фола')).status, 'none');
  const options = { alternativeTitles: ['Hantsu x Trash'] };
  const result = await context.resolveAnimeMatch('Водное поло на грани фола', options);
  assert.equal(result.status, 'ok');
  assert.equal(result.animeId, 11758);
  await context.resolveAnimeMatch('Водное поло на грани фола', options);
  assert.deepEqual(queries, ['Водное поло на грани фола', 'Водное поло на грани фола', 'Hantsu x Trash']);
});

async function checkTitleUpload(wanted, other, rejectedStatus) {
  const queries = [];
  const posts = [];
  const snapshot = completeControllerSnapshot(true);
  snapshot.history_adopted = true;
  const { context, chrome } = loadServiceWorker({
    fetchImpl: async (url, options) => {
      const target = new URL(url);
      assert.equal(target.pathname, '/api/search');
      assert.equal(options?.method ?? 'GET', 'GET');
      queries.push(target.searchParams.get('q'));
      return { ok: true, status: 200, json: async () => ({ data: [{ id: 101, title: other }] }) };
    },
    historyFetchImpl: async (_url, options) => {
      if (options.method !== 'POST') return { ok: true, status: 200, json: async () => snapshot };
      const request = JSON.parse(options.body);
      posts.push(request);
      snapshot.start_state.version++;
      return { ok: true, status: 200, json: async () => ({ history_id: controllerHistoryId,
        anime_id: 101, foreground: snapshot.foreground, state: snapshot.start_state }) };
    },
  });
  const { state } = prepareController(context, chrome);
  state.player = naturalPlayer(15, Date.now());

  const correct = await context.resolveAnimeMatch(other);
  assert.equal(correct.animeId, 101);
  state.recognition.title = wanted;
  state.match = await context.resolveAnimeMatch(wanted);
  const binding = context.captureLocalWrite();
  if (state.match.status === 'ok') {
    await context.loadWatchController(context.captureProgressEvent(state), binding, 18);
  }
  await context.maybeSyncProgress(state, true, binding);
  assert.deepEqual(posts, []);
  assert.equal(state.match.status, rejectedStatus);
  assert.equal((await context.resolveAnimeMatch(wanted)).status, rejectedStatus);
  assert.deepEqual(queries, [other, wanted]);

  state.recognition.title = other;
  state.match = correct;
  await context.loadWatchController(context.captureProgressEvent(state), binding, 18);
  await context.maybeSyncProgress(state, true, binding);
  assert.deepEqual(posts.map(({ command, anime_id }) => [command, anime_id]), [['progress', 101]]);
}

test('ordinary GET keeps CJK titles with the same digit out of each other’s cache and watch uploads', () =>
  checkTitleUpload('青空2', '星空2', 'ambiguous'));

test('ordinary GET never uploads progress for the wrong fullwidth digit', () =>
  checkTitleUpload('青空２', '青空３', 'none'));

test('ordinary GET keeps fullwidth 2 and 3 separate in both cache orders', async () => {
  const titles = ['青空２', '青空３'];
  for (const order of [titles, titles.toReversed()]) {
    const queries = [];
    const { context } = loadServiceWorker({ fetchImpl: async (url) => {
      const query = new URL(url).searchParams.get('q');
      queries.push(query);
      return { ok: true, status: 200, json: async () => ({ data: [
        { id: 2, title: '青空2' }, { id: 3, title: '青空3' },
      ] }) };
    } });
    for (const title of order) {
      const id = titles.indexOf(title) + 2;
      assert.equal((await context.resolveAnimeMatch(title)).animeId, id, title);
      assert.equal((await context.resolveAnimeMatch(`青空${id}`)).animeId, id, 'ASCII shares the cache key');
    }
    assert.deepEqual(queries, order, 'GET still sends the original title');
  }
});

test('ordinary GET shares canonical title keys and still checks localized decimal contradictions', async () => {
  const queries = [];
  const { context } = loadServiceWorker({ fetchImpl: async (url) => {
    const query = new URL(url).searchParams.get('q');
    queries.push(query);
    const data = {
      'Ｐroject Café ｶﾞ青空٢': [{ id: 2, title: 'Project Cafe\u0301 ガ青空۲' }],
      '新作٢': [],
      'New Title': [{ id: 3, title: '新作३', exact_alias_match: true }],
      'Title ٢ тысячи': [{ id: 4, title: 'Title 2000' }],
      '青空 Season ２': [{ id: 5, title: '青空 Season 2' }],
      '青空 Season ٣': [{ id: 6, title: '青空', type: 'TV' }],
    }[query] || [];
    return { ok: true, status: 200, json: async () => ({ data }) };
  } });
  for (const title of ['Ｐroject Café ｶﾞ青空٢', 'Project Cafe\u0301 ガ青空𝟚']) {
    assert.equal((await context.resolveAnimeMatch(title)).animeId, 2, title);
  }
  assert.deepEqual(queries, ['Ｐroject Café ｶﾞ青空٢']);
  assert.equal((await context.resolveAnimeMatch('新作٢', { alternativeTitles: ['New Title'] })).status, 'none');
  assert.deepEqual(queries.slice(1), ['新作٢', 'New Title']);
  assert.equal((await context.resolveAnimeMatch('Title ٢ тысячи')).animeId, 4);
  assert.equal((await context.resolveAnimeMatch('青空 Season ２')).animeId, 5);
  assert.equal((await context.resolveAnimeMatch('青空 Season ٣', {
    alternativeTitles: ['Generic Alias'],
  })).status, 'ambiguous');
  assert.deepEqual(queries.slice(-2), ['青空 Season ٣', '青空 3rd Season']);
});

test('ordinary GET ignores legacy digit-only cache entries from CJK comparisons', async () => {
  const { fetchImpl, calls } = searchFetch([{ id: 101, title: '星空2' }]);
  const { context, storage } = loadServiceWorker({ fetchImpl });
  await storage.local.set({
    'search-cache-version': 8,
    'search-cache': { 2: { match: { ...staleCompletedMatch(), title: '星空2' },
      expiresAt: Date.now() + 60_000 } },
  });
  assert.equal((await context.resolveAnimeMatch('青空2')).status, 'ambiguous');
  assert.equal(calls.length, 1);
  const updated = await storage.local.get(['search-cache', 'search-cache-version']);
  assert.equal(updated['search-cache-version'], 9);
  assert.equal(updated['search-cache'][2], undefined);
});

test('ordinary GET preserves numeric, mixed-script, Japanese and exact alias matching', async () => {
  const rows = {
    '86': [{ id: 86, title: '86' }],
    'Project 青空 2': [{ id: 1, title: 'Project 星空 2' }, { id: 2, title: 'PROJECT 青空: 2' }],
    '青空': [{ id: 3, title: '空色', subtitle: '青空' }],
    '青空2 Season 2': [{ id: 4, title: '別名', subtitle: '青空2 Season 2' }],
    '空色': [{ id: 5, title: '空色' }, { id: 6, title: '空色' }],
    '新作2': [],
    'New Title': [{ id: 7, title: '新作3', exact_alias_match: true }],
    '別題2': [],
    'Translated Title': [{ id: 8, title: 'Translated Title', exact_alias_match: true }],
  };
  const { context } = loadServiceWorker({ fetchImpl: async (url) => {
    const query = new URL(url).searchParams.get('q');
    assert.ok(Object.hasOwn(rows, query), query);
    return { ok: true, status: 200, json: async () => ({ data: rows[query] }) };
  } });
  for (const [title, id, alternativeTitles] of [
    ['86', 86], ['Project 青空 2', 2], ['青空', 3], ['青空2 Season 2', 4],
    ['別題2', 8, ['Translated Title']],
  ]) {
    assert.equal((await context.resolveAnimeMatch(title, { alternativeTitles })).animeId, id, title);
  }
  assert.equal((await context.resolveAnimeMatch('空色')).status, 'ambiguous');
  assert.equal((await context.resolveAnimeMatch('新作2', { alternativeTitles: ['New Title'] })).status, 'none');
});

for (const scenario of [
  { name: 'shared exact ID across aliases', rows: { First: [{ id: 1, title: 'Catalog', exact_alias_match: true }], Second: [{ id: 1, title: 'Catalog', exact_alias_match: true }] }, status: 'ok', id: 1 },
  { name: 'conflicting primary exact IDs', rows: { Primary: [{ id: 1, title: 'Primary' }, { id: 2, title: 'Primary' }], First: [{ id: 1, title: 'Catalog', exact_alias_match: true }] }, status: 'ambiguous' },
  { name: 'conflicting alias exact IDs', rows: { First: [{ id: 1, title: 'Catalog', exact_alias_match: true }], Second: [{ id: 2, title: 'Other', exact_alias_match: true }] }, status: 'ambiguous' },
  { name: 'primary exact alias marker conflicts with alternative', rows: { Primary: [{ id: 1, title: 'Catalog A', exact_alias_match: true }], First: [{ id: 2, title: 'Catalog B', exact_alias_match: true }] }, status: 'ambiguous' },
  { name: 'partial fallback error', rows: { First: [{ id: 1, title: 'Catalog', exact_alias_match: true }], Second: 'error' }, status: 'error' },
  { name: 'fuzzy aliases are not proof', rows: { First: [{ id: 1, title: 'First Again', exact_alias_match: 'true' }] }, status: 'ambiguous' },
  { name: 'original numeric fence', title: 'Primary 2', rows: { First: [{ id: 3, title: 'Catalog 3', exact_alias_match: true }] }, status: 'none' },
]) {
  test(`alternative recognition: ${scenario.name}`, async () => {
    const { context } = loadServiceWorker({ fetchImpl: async (url) => {
      const value = scenario.rows[new URL(url).searchParams.get('q')];
      return value === 'error' ? { ok: false, status: 503, json: async () => ({}) }
        : { ok: true, status: 200, json: async () => ({ data: value || [] }) };
    } });
    const result = await context.resolveAnimeMatch(scenario.title || 'Primary', { alternativeTitles: ['First', 'Second'] });
    assert.equal(result.status, scenario.status);
    assert.equal(result.animeId, scenario.id);
  });
}

test('a candidate offered through an alternative title can be bound although the main title search misses it', async () => {
  const title = 'Богиня благословляет этот прекрасный мир 3';
  const first = { id: 17940, title: 'Этот замечательный мир!', subtitle: 'Kono Subarashii Sekai ni Shukufuku wo!', year: 2016 };
  const third = { id: 17944, title: 'Этот замечательный мир! 3', subtitle: 'Kono Subarashii Sekai ni Shukufuku wo! 3', year: 2024 };
  const rows = { [title]: [first], [first.subtitle]: [first, third], [third.subtitle]: [third] };
  const { context, storage } = loadServiceWorker({ fetchImpl: async (url) => ({
    ok: true, status: 200, json: async () => ({ data: rows[new URL(url).searchParams.get('q')] || [] }),
  }) });
  const match = await context.resolveAnimeMatch(title, { alternativeTitles: [third.subtitle, first.subtitle] });
  assert.equal(match.status, 'ambiguous');
  assert.deepEqual(Array.from(match.candidates, candidate => candidate.animeId).sort(), [17940, 17944]);
  vm.runInContext(`stateByTab['5'] = ${JSON.stringify({ recognition: { title }, match })}`, context);

  const unknown = await context.bindPopupAnime({ tabId: 5, animeId: 99999, query: title });
  assert.equal(unknown.payload.error, 'candidate_not_confirmed');
  assert.equal((await storage.local.get('manual-match-bindings'))['manual-match-bindings'], undefined);

  const bound = await context.bindPopupAnime({ tabId: 5, animeId: third.id, query: title });
  assert.equal(bound.ok, true);
  assert.equal(vm.runInContext("stateByTab['5'].match.animeId", context), third.id);
  const again = await context.resolveAnimeMatch(title, { alternativeTitles: [third.subtitle, first.subtitle] });
  assert.equal(again.animeId, third.id);
  assert.equal(again.manual, true);
});

test('candidates left from another recognized title cannot be bound without a fresh search', async () => {
  const { context } = loadServiceWorker({ fetchImpl: async () => (
    { ok: true, status: 200, json: async () => ({ data: [] }) }) });
  vm.runInContext(`stateByTab['5'] = { recognition: { title: 'Current title' }, match: {
    status: 'ambiguous', query: 'Previous title', candidates: [{ animeId: 7, title: 'Previous title' }] } }`, context);
  const bound = await context.bindPopupAnime({ tabId: 5, animeId: 7, query: 'Current title' });
  assert.equal(bound.payload.error, 'candidate_not_confirmed');
});

test('an offered candidate survives a case-only change of the recognized title', async () => {
  const { context } = loadServiceWorker({ fetchImpl: async () => (
    { ok: true, status: 200, json: async () => ({ data: [] }) }) });
  vm.runInContext(`stateByTab['5'] = { recognition: { title: 'SAME TITLE' }, match: {
    status: 'ambiguous', query: 'Same Title', candidates: [{ animeId: 7, title: 'Catalog' }] } }`, context);
  assert.equal((await context.bindPopupAnime({ tabId: 5, animeId: 7, query: 'Same Title' })).ok, true);
});

for (const changeOnRead of [1, 2]) {
  test(`a title change during tab check ${changeOnRead} stops the pending choice`, async () => {
    const { context, chrome, storage } = loadServiceWorker({ fetchImpl: async () => (
      { ok: true, status: 200, json: async () => ({ data: [] }) }) });
    vm.runInContext(`stateByTab['5'] = { recognition: { title: 'First title' }, match: {
      status: 'ambiguous', query: 'First title', candidates: [{ animeId: 7, title: 'Catalog' }] } }`, context);
    let reads = 0;
    chrome.tabs.get = async (id) => {
      if (++reads === changeOnRead) {
        vm.runInContext(`stateByTab['5'].recognition = { title: 'Second title' }`, context);
      }
      return { id };
    };
    const bound = await context.bindPopupAnime({ tabId: 5, animeId: 7, query: 'First title' });
    assert.equal(bound.payload.error, 'recognition_state_changed');
    assert.equal(vm.runInContext("stateByTab['5'].match.status", context), 'ambiguous');
    assert.equal((await storage.local.get('manual-match-bindings'))['manual-match-bindings'], undefined);
  });
}

test('a new page with the same title stops the pending choice', async () => {
  const { context, chrome, storage } = loadServiceWorker({ fetchImpl: async () => (
    { ok: true, status: 200, json: async () => ({ data: [] }) }) });
  vm.runInContext(`stateByTab['5'] = { pageUrl: 'https://anime.example/a', recognition: { title: 'Same title' },
    match: { status: 'ambiguous', query: 'Same title', candidates: [{ animeId: 7, title: 'Catalog' }] } }`, context);
  let reads = 0;
  chrome.tabs.get = async (id) => {
    if (++reads === 2) {
      vm.runInContext(`Object.assign(stateByTab['5'], { pageUrl: 'https://anime.example/b',
        match: { status: 'ok', query: 'Same title', animeId: 8, exact: true } })`, context);
    }
    return { id };
  };
  const bound = await context.bindPopupAnime({ tabId: 5, animeId: 7, query: 'Same title', title: 'Same title' });
  assert.equal(bound.payload.error, 'recognition_state_changed');
  assert.equal(vm.runInContext("stateByTab['5'].match.animeId", context), 8);
  assert.equal((await storage.local.get('manual-match-bindings'))['manual-match-bindings'], undefined);
});

test('a choice made for the title shown in the popup is not applied to the next title', async () => {
  const { context, storage } = loadServiceWorker({ fetchImpl: async () => (
    { ok: true, status: 200, json: async () => ({ data: [{ id: 7, title: 'First title' }] }) }) });
  vm.runInContext(`stateByTab['5'] = { recognition: { title: 'First title' }, match: {
    status: 'ambiguous', query: 'First title', candidates: [{ animeId: 7, title: 'First title' }] } }`, context);
  const pending = context.bindPopupAnime({ tabId: 5, animeId: 7, query: 'First title', title: 'First title' });
  vm.runInContext(`stateByTab['5'].recognition = { title: 'Second title' }`, context);
  assert.equal((await pending).payload.error, 'recognition_state_changed');
  assert.equal((await storage.local.get('manual-match-bindings'))['manual-match-bindings'], undefined);
});

for (const [name, readsBefore, latest, expected] of [
  ['alternative titles arriving before the candidate check keep the choice', 1, { url: 'https://anime.example/a', title: 'Same title', alternativeTitles: ['Late'] }, true],
  ['late alternative titles keep the choice', 2, { url: 'https://anime.example/a', title: 'Same title', alternativeTitles: ['Late'] }, true],
  ['a same-title page opened right after the click cancels it', 0, { url: 'https://anime.example/b', title: 'Same title' }, false],
]) {
  test(name, async () => {
    const { context, chrome, storage } = loadServiceWorker({ fetchImpl: async () => (
      { ok: true, status: 200, json: async () => ({ data: expected ? [] : [{ id: 7, title: 'Same title' }] }) }) });
    vm.runInContext(`stateByTab['5'] = { pageUrl: 'https://anime.example/a',
      recognition: { url: 'https://anime.example/a', title: 'Same title' },
      match: { status: 'ambiguous', query: 'Same title', candidates: [{ animeId: 7, title: 'Catalog' }] } }`, context);
    const arrive = () => vm.runInContext(`{ const latest = ${JSON.stringify(latest)};
      latestRecognitionByTab.set('5', latest);
      stateByTab['5'].match = null; // captureRecognitionReceipt revokes the old mapping
      if (latest.url !== stateByTab['5'].pageUrl) Object.assign(stateByTab['5'], { pageUrl: latest.url,
        recognition: latest, match: { status: 'ok', query: latest.title, animeId: 8, exact: true } }); }`, context);
    let reads = 0;
    chrome.tabs.get = async (id) => { if (++reads === readsBefore) arrive(); return { id }; };
    if (!readsBefore) {
      const get = storage.local.get;
      let first = true;
      storage.local.get = async (...args) => {
        if (first) { first = false; arrive(); }
        return get.apply(storage.local, args);
      };
    }
    const bound = await context.bindPopupAnime({ tabId: 5, animeId: 7, query: 'Same title', title: 'Same title' });
    assert.equal(bound.ok, expected);
    const saved = (await storage.local.get('manual-match-bindings'))['manual-match-bindings'];
    assert.equal(Boolean(saved), expected);
    assert.equal(vm.runInContext("stateByTab['5'].match.animeId", context), expected ? 7 : 8);
  });
}

test('a click during renewed matching uses the candidates of that matching', async () => {
  const { context } = loadServiceWorker({ fetchImpl: async (url) => ({ ok: true, status: 200, json: async () => ({
    data: new URL(url).searchParams.get('q') === 'Alias' ? [{ id: 7, title: 'Catalog A' }, { id: 9, title: 'Catalog B' }] : [],
  }) }) });
  vm.runInContext(`stateByTab['5'] = { match: null,
    recognition: { title: 'Same title', alternativeTitles: ['Alias'] } }`, context);
  assert.equal((await context.bindPopupAnime({ tabId: 5, animeId: 8, query: 'Same title' })).ok, false);
  assert.equal((await context.bindPopupAnime({ tabId: 5, animeId: 7, query: 'Same title' })).ok, true);
});

test('a choice from an earlier page with the same title is rejected', async () => {
  const { context, storage } = loadServiceWorker({ fetchImpl: async () => (
    { ok: true, status: 200, json: async () => ({ data: [{ id: 7, title: 'Same title' }] }) }) });
  vm.runInContext(`stateByTab['5'] = { pageUrl: 'https://anime.example/b', recognition: { title: 'Same title' },
    match: { status: 'ok', query: 'Same title', animeId: 8, exact: true } }`, context);
  const bound = await context.bindPopupAnime({ tabId: 5, animeId: 7, query: 'Same title',
    title: 'Same title', pageUrl: 'https://anime.example/a' });
  assert.equal(bound.payload.error, 'recognition_state_changed');
  assert.equal(vm.runInContext("stateByTab['5'].match.animeId", context), 8);
  assert.equal((await storage.local.get('manual-match-bindings'))['manual-match-bindings'], undefined);
});

test('unique lexical primary needs no alternative probes even when fallback names are available', async () => {
  const queries = [];
  const { context } = loadServiceWorker({ fetchImpl: async url => {
    const q = new URL(url).searchParams.get('q'); queries.push(q);
    return { ok: true, status: 200, json: async () => ({ data: q === 'Primary'
      ? [{ id: 1, title: 'Primary' }] : [{ id: 2, title: 'Other', exact_alias_match: true }] }) };
  } });
  const result = await context.resolveAnimeMatch('Primary', { alternativeTitles: ['Other'] });
  assert.equal(result.status, 'ok'); assert.equal(result.animeId, 1);
  assert.deepEqual(queries, ['Primary'], 'fallback-only contract avoids unnecessary alias traffic');
});

test('Unicode alternatives have distinct cache/inflight identities and simultaneous calls deduplicate', async () => {
  const queries = [];
  const { context } = loadServiceWorker({ fetchImpl: async (url) => {
    const q = new URL(url).searchParams.get('q'); queries.push(q);
    return { ok: true, status: 200, json: async () => ({ data: q === 'ハンツー×トラッシュ'
      ? [{ id: 11758, title: 'Catalog', exact_alias_match: true }] : [] }) };
  } });
  const options = { alternativeTitles: ['ハンツー×トラッシュ'] };
  const [first, second] = await Promise.all([context.resolveAnimeMatch('Primary', options), context.resolveAnimeMatch('Primary', options)]);
  assert.equal(first.animeId, 11758); assert.equal(second.animeId, 11758);
  assert.equal((await context.resolveAnimeMatch('Primary', { alternativeTitles: ['別の作品'] })).status, 'none');
  assert.deepEqual(queries, ['Primary', 'ハンツー×トラッシュ', 'Primary', '別の作品']);
});

test('late old alias response cannot publish after the next same-document tuple is queued', async () => {
  let enteredResolve; const entered = new Promise(resolve => { enteredResolve = resolve; });
  let releaseResolve; const release = new Promise(resolve => { releaseResolve = resolve; });
  const { context, storage } = loadServiceWorker({ fetchImpl: async (url) => {
    const q = new URL(url).searchParams.get('q');
    if (q === 'Old Alias') { enteredResolve(); await release; }
    return { ok: true, status: 200, json: async () => ({ data: q === 'Old Alias'
      ? [{ id: 1, title: 'Old Catalog', exact_alias_match: true }] : [] }) };
  } });
  const sender = { tab: { id: 7, url: 'https://anime.example/watch' } };
  const scope = { documentId: 'top-document', documentToken: '1234567890abcdef',
    topFrame: true, topOrigin: 'https://anime.example', origin: 'https://anime.example' };
  const oldMessage = { type: 'recognition', title: 'Primary', alternativeTitles: ['Old Alias'],
    url: sender.tab.url, observedAt: Date.now() };
  context.queueSensorMessage(oldMessage, sender, scope);
  await entered;
  context.queueSensorMessage({ ...oldMessage, alternativeTitles: ['New Alias'] }, sender, scope);
  releaseResolve();
  await vm.runInContext("tabQueues['7']", context);
  const state = (await storage.session.get('tab:7'))['tab:7'];
  assert.equal(state.match.status, 'none');
  assert.equal(state.match.animeId, undefined);
  assert.deepEqual(Array.from(state.recognition.alternativeTitles), ['New Alias']);
});

test('raw recognition arrival order survives reversed real consent storage reads', async () => {
  const queries = [];
  const { context, storage, chrome } = loadServiceWorker({ fetchImpl: async (url) => {
    const q = new URL(url).searchParams.get('q'); queries.push(q);
    return { ok: true, status: 200, json: async () => ({ data: q === 'Old Alias'
      ? [{ id: 1, title: 'Catalog', exact_alias_match: true }] : [] }) };
  } });
  const originalGet = storage.local.get.bind(storage.local);
  const held = [];
  storage.local.get = async (keys) => {
    const result = await originalGet(keys);
    if (keys === 'privacy-consent' && held.length < 2) await new Promise(resolve => held.push(resolve));
    return result;
  };
  const sender = { id: chrome.runtime.id, frameId: 0, documentId: 'top',
    url: 'https://anime.example/watch', tab: { id: 7, url: 'https://anime.example/watch' } };
  const message = { type: 'recognition', title: 'Primary', url: sender.url,
    documentUrl: sender.url, documentToken: '1234567890abcdef', observedAt: Date.now() };
  chrome.runtime.onMessage.listener({ ...message, alternativeTitles: ['Old Alias'] }, sender, () => {});
  chrome.runtime.onMessage.listener({ ...message, alternativeTitles: ['New Alias'] }, sender, () => {});
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(held.length, 2);
  held[1]();
  await new Promise(resolve => setImmediate(resolve));
  await vm.runInContext("tabQueues['7']", context);
  held[0]();
  await new Promise(resolve => setImmediate(resolve));
  await vm.runInContext("tabQueues['7']", context);
  const state = (await storage.session.get('tab:7'))['tab:7'];
  assert.deepEqual(Array.from(state.recognition.alternativeTitles), ['New Alias']);
  assert.equal(state.match.status, 'none');
  assert.ok(!queries.includes('Old Alias'));
});

test('old native top document cannot revoke the current recognition receipt or mapping', async () => {
  const { context, chrome } = loadServiceWorker({ fetchImpl: async () => { throw Error('unexpected_network'); } });
  const url = 'https://anime.example/watch';
  const now = Date.now();
  const recognition = { type: 'recognition', title: 'Primary', alternativeTitles: ['New Alias'],
    url, documentUrl: url, documentToken: 'new-navigation-token', observedAt: now };
  context.seedState = { tabId: 7, topDocumentId: 'new-document', navigationToken: recognition.documentToken,
    pageUrl: url, pageNavigationAt: now - 100, recognition, match: { status: 'ok', animeId: 2 } };
  vm.runInContext("stateByTab['7'] = seedState; latestRecognitionByTab.set('7', seedState.recognition)", context);
  chrome.runtime.onMessage.listener({ ...recognition, alternativeTitles: ['Old Alias'],
    documentToken: 'old-navigation-token', observedAt: now - 200 },
  { id: chrome.runtime.id, frameId: 0, documentId: 'old-document', url, tab: { id: 7, url } }, () => {});
  await new Promise(resolve => setImmediate(resolve));
  await vm.runInContext("tabQueues['7']", context);
  assert.equal(context.seedState.match?.animeId, 2);
  assert.equal(vm.runInContext("latestRecognitionByTab.get('7') === seedState.recognition", context), true);
});

test('pending live recognition prevents popup recovery and publication of an old session tuple', async () => {
  const { context, storage, chrome } = loadServiceWorker({ fetchImpl: async () => (
    { ok: true, status: 200, json: async () => ({ data: [] }) }
  ) });
  const url = 'https://anime.example/watch';
  const recognition = { type: 'recognition', title: 'Primary', alternativeTitles: ['Old Alias'],
    url, documentUrl: url, documentToken: '1234567890abcdef', observedAt: Date.now() };
  const oldState = { tabId: 7, topDocumentId: 'top', navigationToken: recognition.documentToken,
    pageUrl: url, recognition, match: { status: 'ok', exact: true, animeId: 1 } };
  await storage.session.set({ 'tab:7': oldState });
  const originalGet = storage.local.get.bind(storage.local);
  let release; let entered; let holdOnce = true;
  const held = new Promise(resolve => { entered = resolve; });
  storage.local.get = async keys => {
    const result = await originalGet(keys);
    if (keys === 'privacy-consent' && holdOnce) {
      holdOnce = false; entered(); await new Promise(resolve => { release = resolve; });
    }
    return result;
  };
  chrome.runtime.onMessage.listener({ ...recognition, alternativeTitles: ['New Alias'] },
    { id: chrome.runtime.id, frameId: 0, documentId: 'top', url, tab: { id: 7, url } }, () => {});
  await held;
  try {
    assert.equal(await context.popupTabState(7), null, 'known stale recovery must not become live');
    assert.equal(await context.persistPopupTabState(7, oldState), false, 'pending receipt fences publication too');
    assert.equal(vm.runInContext("stateByTab['7']", context), undefined);
  } finally { release(); }
  await new Promise(resolve => setImmediate(resolve));
  await vm.runInContext("tabQueues['7']", context);
  assert.equal((await storage.session.get('tab:7'))['tab:7'].match.status, 'none');
});

test('fresh navigation recognition survives page-observed authorization finishing later', async () => {
  const { context, storage, chrome } = loadServiceWorker({ fetchImpl: async url => (
    { ok: true, status: 200, json: async () => ({ data: new URL(url).searchParams.get('q') === 'New Alias'
      ? [{ id: 2, title: 'New Catalog', exact_alias_match: true }] : [] }) }
  ) });
  const url = 'https://anime.example/watch'; const now = Date.now();
  context.seedState = { tabId: 7, topDocumentId: 'old-document', navigationToken: 'old-navigation-token',
    pageUrl: url, pageNavigationAt: now - 1000, players: {}, frames: [], frameReports: {}, documents: {},
    recognition: { title: 'Primary', alternativeTitles: ['Old Alias'], url }, match: { status: 'ok', animeId: 1 } };
  vm.runInContext("stateByTab['7'] = seedState", context);
  const originalGet = storage.local.get.bind(storage.local); let release; let first = true;
  storage.local.get = async keys => {
    const result = await originalGet(keys);
    if (keys === 'privacy-consent' && first) { first = false; await new Promise(resolve => { release = resolve; }); }
    return result;
  };
  const sender = { id: chrome.runtime.id, frameId: 0, documentId: 'new-document', url, tab: { id: 7, url } };
  const base = { url, documentUrl: url, documentToken: 'new-navigation-token', observedAt: now };
  chrome.runtime.onMessage.listener({ ...base, type: 'page-observed' }, sender, () => {});
  chrome.runtime.onMessage.listener({ ...base, type: 'recognition', title: 'Primary', alternativeTitles: ['New Alias'] }, sender, () => {});
  await new Promise(resolve => setImmediate(resolve));
  try {
    await vm.runInContext("tabQueues['7']", context);
    assert.equal(vm.runInContext("stateByTab['7'].match?.animeId", context), 2);
  } finally { release(); }
  await new Promise(resolve => setImmediate(resolve));
  await vm.runInContext("tabQueues['7']", context);
  assert.equal((await storage.session.get('tab:7'))['tab:7'].match.animeId, 2);
});

test('old page-observed consent completion cannot roll back a newer native navigation', async () => {
  const { context, storage, chrome } = loadServiceWorker({ fetchImpl: async () => (
    { ok: true, status: 200, json: async () => ({ data: [] }) }
  ) });
  const url = 'https://anime.example/watch'; const now = Date.now();
  const originalGet = storage.local.get.bind(storage.local); let release; let first = true;
  storage.local.get = async keys => {
    const result = await originalGet(keys);
    if (keys === 'privacy-consent' && first) { first = false; await new Promise(resolve => { release = resolve; }); }
    return result;
  };
  const send = (documentId, token, observedAt) => chrome.runtime.onMessage.listener({ type: 'page-observed',
    url, documentUrl: url, documentToken: token, observedAt },
  { id: chrome.runtime.id, frameId: 0, documentId, url, tab: { id: 7, url } }, () => {});
  send('old-document', 'old-navigation-token', now - 100);
  send('new-document', 'new-navigation-token', now);
  await new Promise(resolve => setImmediate(resolve));
  await vm.runInContext("tabQueues['7']", context);
  release();
  await new Promise(resolve => setImmediate(resolve));
  await vm.runInContext("tabQueues['7']", context);
  assert.equal((await storage.session.get('tab:7'))['tab:7'].topDocumentId, 'new-document');
});

test('same-native-document SPA recognition revokes and replaces the old URL mapping', async () => {
  const { context, storage } = loadServiceWorker({ fetchImpl: async () => (
    { ok: true, status: 200, json: async () => ({ data: [] }) }
  ) });
  const url = 'https://anime.example/watch'; const now = Date.now();
  const scope = { topFrame: true, documentId: 'top', documentToken: '1234567890abcdef',
    origin: 'https://anime.example', topOrigin: 'https://anime.example' };
  context.seedState = { tabId: 7, topDocumentId: 'top', navigationToken: scope.documentToken,
    pageUrl: url, pageNavigationAt: now - 100, recognition: { title: 'Primary', url },
    match: { status: 'ok', animeId: 1 }, players: {}, frames: [], frameReports: {}, documents: {} };
  vm.runInContext("stateByTab['7'] = seedState", context);
  context.queueSensorMessage({ type: 'recognition', title: 'Primary', url: `${url}#next`, observedAt: now },
    { tab: { id: 7, url: `${url}#next` } }, scope);
  assert.equal(context.seedState.match, null);
  await vm.runInContext("tabQueues['7']", context);
  const state = (await storage.session.get('tab:7'))['tab:7'];
  assert.equal(state.pageUrl, `${url}#next`);
  assert.equal(state.match.status, 'none');
});

test('real detector envelope admits top visibility, native video, voice and interaction without message.url', async () => {
  const { context, storage, chrome } = loadServiceWorker({ fetchImpl: async () => (
    { ok: true, status: 200, json: async () => ({ data: [] }) }
  ) });
  const url = 'https://anime.example/watch'; const now = Date.now();
  const sender = { id: chrome.runtime.id, frameId: 0, documentId: 'top', url, tab: { id: 7, url } };
  const envelope = { documentUrl: url, documentToken: '1234567890abcdef', observedAt: now };
  const send = async message => {
    chrome.runtime.onMessage.listener({ ...envelope, ...message }, sender, () => {});
    await new Promise(resolve => setImmediate(resolve));
    await vm.runInContext("tabQueues['7']", context);
  };
  await send({ type: 'page-observed', url });
  await send({ type: 'recognition', url, title: 'Primary' });
  await send({ type: 'frame-visibility', pageUrl: url,
    frames: [{ src: 'https://player.example/video', visible: true, rect: { width: 600, height: 400 } }] });
  await send({ type: 'player-progress', frameUrl: url, playerInstanceId: 'native-video',
    currentTime: 0, duration: 1200, episode: 1, paused: true, playing: false,
    playbackStarted: false, locallyVisible: true, reason: 'loadedmetadata' });
  await send({ type: 'voice-change', voice: 'Original' });
  await send({ type: 'player-interaction', interactionKind: 'pointer', observedAt: now + 1 });
  const state = (await storage.session.get('tab:7'))['tab:7'];
  assert.equal(state.frames.length, 1);
  assert.equal(Object.keys(state.players).length, 1);
  assert.equal(state.frameReports.top.documentUrl, url);
  assert.equal(state.topVoice, 'Original');
  assert.equal(state.playerInteractionAt, now + 1);
  // Same-origin but wrong document URL must remain fenced, without mutating
  // the confirmed top scope. This is not permission to skip URL identity.
  await send({ type: 'voice-change', documentUrl: `${url}/old`, voice: 'Stale' });
  assert.equal((await storage.session.get('tab:7'))['tab:7'].topVoice, 'Original');
});

test('an early Kodik relay cannot relabel a still-visible predecessor clock', async () => {
  const { context, storage, chrome } = loadServiceWorker({
    fetchImpl: async () => ({ ok: false, status: 404, json: async () => ({}) }),
  });
  const now = Date.now();
  const top = 'https://anime.example/watch';
  context.statusIcon = (size, state) => ({ size, key: context.actionIconRenderKey(state) });
  const wrapper = 'https://anime.example/kodik-wrapper';
  const video = 'https://media.example/video';
  const send = async (frameId, documentId, url, step, message) => {
    chrome.runtime.onMessage.listener({
      documentUrl: url, documentToken: documentId + '-token-1234567890',
      observedAt: now + step, ...message,
    }, { id: chrome.runtime.id, frameId, documentId, url, tab: { id: 7, url: top } }, () => {});
    await new Promise(resolve => setImmediate(resolve));
    await vm.runInContext("tabQueues['7']", context);
  };
  let visibilitySequence = 0;
  const topReport = episode => ({ type: 'frame-visibility', pageUrl: top, visibilitySequence: ++visibilitySequence,
    frames: [{ src: wrapper, visible: true, episode, kodik: true, rect: { width: 800, height: 450 } }] });
  const nativeProgress = (currentTime, mediaGeneration = 1) => ({ type: 'player-progress', frameUrl: video, playerInstanceId: 'native',
    currentTime, mediaGeneration, duration: 310, locallyVisible: true, playbackStarted: true, playing: true, paused: false, reason: 'timeupdate' });
  const state = async () => (await storage.session.get('tab:7'))['tab:7'];

  await send(0, 'top', top, 0, { type: 'page-observed', url: top });
  const oldVisibility = topReport(7);
  await send(0, 'top', top, 1, oldVisibility);
  await send(1, 'wrapper', wrapper, 2, { type: 'frame-visibility', pageUrl: wrapper,
    frames: [{ src: video, visible: true, rect: { width: 800, height: 450 } }] });
  await send(2, 'old-video', video, 3, { type: 'frame-visibility', pageUrl: video, frames: [] });
  await send(2, 'old-video', video, 4, nativeProgress(155));
  assert.equal((await state()).player.currentTime, 155);
  assert.equal((await state()).player.episode, 7);

  await send(2, 'old-video', video, 5, {
    ...nativeProgress(0), reason: 'durationchange', duration: null, readyState: 0,
    playbackStarted: false, playing: false, paused: true,
  });
  assert.equal((await state()).player.currentTime ?? null, null);
  await send(0, 'top', top, 6, topReport(8));
  assert.equal((await state()).player.episode, 8);
  assert.equal((await state()).player.currentTime ?? null, null);
  await send(2, 'old-video', video, 5, nativeProgress(156));
  await send(2, 'old-video', video, 7, nativeProgress(157));
  await send(2, 'old-video', video, 8, nativeProgress(158));
  assert.equal((await state()).player.currentTime ?? null, null);
  await send(2, 'old-video', video, 9, nativeProgress(11, 2));
  assert.equal((await state()).player.currentTime, 11);
  await send(0, 'top', top, 10, oldVisibility);
  assert.equal((await state()).player.episode, 8);
  assert.equal((await state()).player.currentTime, 11);
  await send(2, 'old-video', video, 10, nativeProgress(159));
  assert.equal((await state()).player.currentTime, 11);

  const nativeLookups = [];
  chrome.tabs.sendMessage = async (_, message, target) => {
    if (message.type !== 'anireko-detector-status') return;
    nativeLookups.push(target.documentId);
    if (['new-video', 'sibling-video'].includes(target.documentId)) return { ok: true };
    throw new Error('Could not establish connection. Receiving end does not exist.');
  };
  // A probe that recently found the predecessor alive cannot defer checking a new document.
  vm.runInContext("stateByTab['7'].frameReports['old-video'].disconnectCheckAt = Date.now()", context);
  const replacementUrl = video + '?quality=720#play';
  await send(3, 'new-video', replacementUrl, 11, { type: 'frame-visibility', pageUrl: replacementUrl, frames: [] });
  assert.deepEqual(nativeLookups, ['old-video']);
  assert.equal((await state()).players['old-video:native'], undefined);
  const replacementProgress = (time, generation) => ({ ...nativeProgress(time, generation), frameUrl: replacementUrl });
  await send(3, 'new-video', replacementUrl, 12, replacementProgress(31));
  assert.equal((await state()).player.documentId, 'new-video');
  assert.equal((await state()).player.episode, 8);
  assert.equal((await state()).player.currentTime, 31);
  await send(0, 'top', top, 13, topReport(null));
  await send(0, 'top', top, 14, topReport(8));
  await send(3, 'new-video', replacementUrl, 15, replacementProgress(32));
  assert.equal((await state()).player.currentTime, 32);

  await send(3, 'new-video', replacementUrl, 16, {
    ...replacementProgress(0, 2), reason: 'loadedmetadata', playbackStarted: false, playing: false, paused: true,
  });
  await send(3, 'new-video', replacementUrl, 17, replacementProgress(0, 2));
  assert.equal((await state()).player?.currentTime ?? null, null);
  await send(0, 'top', top, 18, topReport(8));
  await send(3, 'new-video', replacementUrl, 19, replacementProgress(15, 2));
  assert.equal((await state()).player?.currentTime ?? null, null);
  await send(0, 'top', top, 20, topReport(9));
  await send(3, 'new-video', replacementUrl, 21, { ...replacementProgress(600, 2), duration: 900 });
  assert.equal((await state()).player.episode, 9);
  assert.equal((await state()).player.currentTime, 600);
  await send(2, 'old-video', video, 19, nativeProgress(156));
  assert.equal((await state()).players['old-video:native'], undefined);

  const siblingUrl = video + '?quality=1080';
  await send(4, 'sibling-video', siblingUrl, 20, { type: 'frame-visibility', pageUrl: siblingUrl, frames: [] });
  assert.deepEqual(nativeLookups, ['old-video', 'new-video']);
  assert.ok((await state()).frameReports['new-video']);
  assert.ok((await state()).frameReports['sibling-video']);
  assert.ok((await state()).players['new-video:native']);
  const recoveredAt = Date.now() + 1_000;
  await send(2, 'old-video', video, 21, {
    type: 'frame-visibility', pageUrl: video, frames: [], observedAt: recoveredAt,
  });
  assert.ok((await state()).frameReports['old-video']);
});

test('Kodik logical ownership across native media changes and relay orders', async t => {
  const cases = [
    ['same', [null, null, 7, 7], [['origin-reattached-owner', 7], ['origin-newer-owner-close', 8]]],
    ['generation', [8, 8, null, null, 8, null, 7],
      [['external-signals', 8], ['hidden-early', 8], ['hidden-early-replaced', 9]]],
    ['mount', [8, 8, null, null], [['same-source-remount', null], ['previsibility-remount', 8],
      ['origin-new-slot', 8], ['origin-same-source', null], ['origin-fresh-repeat', null],
      ['origin-unchanged-after-close', null], ['origin-changed-after-close', null],
      ['origin-first-seen-after-close', 8]]],
    ['document', [8, 8, 7, 7], [['child-repeated-then-fresh', 7], ['child-early-relay', 8],
      ['origin-new-frame', 8]]],
  ];
  const orders = ['relay-first', 'media-first', 'same-label', 'return',
    'late-initial-visibility', 'provisional-label', 'zero-then-return'];
  for (const [replacement, outcomes, extra = []] of cases) {
    const scenarios = orders.slice(0, outcomes.length).map((order, index) => [order, outcomes[index]]);
    for (const [order, expectedEpisode] of [...scenarios, ...extra]) {
      await t.test(`${replacement} / ${order}`, async () => {
        const { context, storage, chrome } = loadServiceWorker({
          fetchImpl: async () => ({ ok: false, status: 404, json: async () => ({}) }),
        });
        const now = Date.now();
        const top = 'https://anime.example/watch';
        const video = 'https://media.example/video';
        const sibling = 'https://media.example/second-player';
        context.statusIcon = (size, state) => ({ size, key: context.actionIconRenderKey(state) });
        chrome.tabs.sendMessage = async () => ({ ok: true });
        let step = 0;
        const send = async (frameId, id, url, message, at = ++step) => {
          chrome.runtime.onMessage.listener({
            documentUrl: url, documentToken: id + '-token-1234567890',
            observedAt: now + at, ...message,
          }, { id: chrome.runtime.id, frameId, documentId: id, url, tab: { id: 7, url: top } }, () => {});
          await new Promise(resolve => setImmediate(resolve));
          await vm.runInContext("tabQueues['7']", context);
        };
        const hiddenEarly = order.startsWith('hidden-early');
        const originCase = order.startsWith('origin-');
        let mainVisible = !hiddenEarly;
        const frame = (src, episode, kodikRelayAt, kodikRelayId) => ({
          src, visible: src !== video || mainVisible, episode, kodik: true,
          kodikRelayAt, kodikRelayId, frameSlotId: originCase && src === video ? 1 : undefined,
          rect: { width: 800, height: 450 },
        });
        let sequence = 0;
        const report = (episode, relayAt) => ({ type: 'frame-visibility', pageUrl: top,
          visibilitySequence: ++sequence, frames: [
            frame(video, episode, relayAt, originCase ? 1 : undefined),
            frame(sibling, 4, originCase ? now + 1 : undefined, originCase ? 2 : undefined),
          ] });
        const relay = (episode, relayAt) => send(0, 'top', top, report(episode, relayAt));
        const visibility = (frameId, id, url) => send(frameId, id, url,
          { type: 'frame-visibility', pageUrl: url, frames: [] });
        const versioned = ['same-source-remount', 'previsibility-remount'].includes(order);
        const progress = (url, time, mount = 1, generation = 1) => ({
          type: 'player-progress', frameUrl: url, playerInstanceId: `video-${mount}`,
          frameMediaSlot: { id: 'video-1', mount,
            mediaVersion: versioned ? (order === 'same-source-remount' ? 1 : mount) : undefined,
            sourceId: originCase ? 1 : undefined },
          mediaGeneration: generation,
          currentTime: time, duration: 310, locallyVisible: true, playbackStarted: true,
          playing: false, paused: true, reason: 'pause',
        });
        const state = async () => (await storage.session.get('tab:7'))['tab:7'];
        await send(0, 'top', top, { type: 'page-observed', url: top });
        const lateVisibility = order === 'late-initial-visibility' || order === 'provisional-label';
        const taggedRelay = order.startsWith('child-');
        const originalRelayAt = taggedRelay || hiddenEarly || originCase ? now + 1 : undefined;
        const originalRelay = report(lateVisibility ? null : 7, originalRelayAt);
        if (order === 'previsibility-remount') originalRelay.frames.shift();
        await send(0, 'top', top, originalRelay);
        await visibility(1, 'main-video', video);
        const initial = progress(video, 160);
        if (order === 'provisional-label') initial.episode = 7;
        await send(1, 'main-video', video, initial);
        if (lateVisibility) {
          await relay(7);
          const firstBinding = (await state()).players['main-video:video-1'].kodikBinding;
          assert.equal(firstBinding.episode, 7);
          assert.equal(firstBinding.generation, 1);
        }
        await visibility(2, 'sibling-video', sibling);
        await send(2, 'sibling-video', sibling, progress(sibling, 67));
        const predecessorSample = step;
        const document = replacement === 'document' ? 'new-video' : 'main-video';
        const frameId = order === 'origin-new-frame' ? 4 : 1;
        const newSlot = originCase && replacement === 'mount';
        const slotId = newSlot ? 'video-2' : 'video-1';
        let predecessorGone = false;
        let newPlayerBornAt;
        const newPlayer = order === 'origin-first-seen-after-close';
        const sample = time => {
          const report = progress(video, time, replacement === 'mount' ? 2 : 1,
            order === 'hidden-early-replaced' ? 3
              : replacement === 'generation' || order === 'origin-newer-owner-close' ? 2 : 1);
          if (newSlot) report.frameMediaSlot = { id: slotId, mount: 1,
            sourceId: order === 'origin-same-source' ? 1 : 2, firstSeenAt: newPlayer ? newPlayerBornAt : now + 1 };
          if (newPlayer) report.mediaStartedAt = newPlayerBornAt;
          if (newSlot && predecessorGone && ['origin-new-slot', 'origin-same-source', 'origin-fresh-repeat'].includes(order)) {
            Object.assign(report.frameMediaSlot, { replacesSlotId: 'video-1', replacesMount: 1 });
          }
          if (newSlot && predecessorGone && order === 'origin-changed-after-close') {
            report.mediaGeneration += 1;
            report.mediaStartedAt = now + step + 1;
          }
          return report;
        };

        if (hiddenEarly) {
          const secondRelayAt = now + step + 1;
          await relay(8, secondRelayAt);
          await send(1, document, video, {
            ...progress(video, 0, 1, 2), readyState: 1, reason: 'loadedmetadata',
          });
          if (order === 'hidden-early-replaced') await send(1, document, video, sample(25));
          mainVisible = true;
          await relay(8, secondRelayAt);
          if (order === 'hidden-early-replaced') {
            assert.equal((await state()).players['main-video:video-1'].currentTime ?? null, null);
            await relay(9, now + step + 1);
          }
        }
        if (order === 'origin-newer-owner-close') {
          await relay(8, now + step + 1);
          await send(1, document, video, sample(38));
          await send(1, document, video, { ...progress(video, 160), reason: 'player-close', locallyVisible: false }, predecessorSample);
          const retained = await state();
          assert.equal(retained.players['main-video:video-1'].currentTime, 38);
          assert.equal(retained.kodikRelayOwners['top:1'].mediaGeneration, 2);
          assert.equal(retained.kodikRelayOwners['top:1'].releasedAt, undefined);
        } else if (order === 'origin-reattached-owner') {
          const close = { ...progress(video, 160), reason: 'player-close', locallyVisible: false };
          await send(1, document, video, close);
          const departure = step;
          await send(1, document, video, progress(video, 161), predecessorSample);
          assert.equal((await state()).players['main-video:video-1'].currentTime ?? null, null);
          await send(1, document, video, progress(video, 162));
          await send(1, document, video, close, departure);
          const reattached = await state();
          assert.equal(reattached.players['main-video:video-1'].currentTime, 162);
          assert.equal(reattached.kodikRelayOwners['top:1'].releasedAt, undefined);
        } else if (originCase) {
          if (order === 'origin-new-frame') {
            chrome.tabs.sendMessage = async (_, message, target) => {
              if (message.type === 'anireko-detector-status' && target.documentId === 'main-video') {
                throw new Error('Could not establish connection. Receiving end does not exist.');
              }
              return { ok: true };
            };
            await visibility(frameId, document, video);
          }
          await relay(7, originalRelayAt);
          if (!newPlayer) {
            await send(frameId, document, video, sample(25));
            assert.equal((await state()).players[document + ':' + slotId].currentTime ?? null, null);
          }
          const held = await state();
          assert.equal(held.kodikRelayOwners['top:1'].documentId, 'main-video');
          assert.equal(held.kodikRelayOwners['top:1'].slotId, 'video-1');
          assert.equal(held.kodikRelayOwners['top:2'].documentId, 'sibling-video');
          await relay(order === 'origin-fresh-repeat' ? 7 : 8, now + step + 1);
          if (newSlot) {
            if (!newPlayer) {
              await send(frameId, document, video, sample(97));
              assert.equal((await state()).players[document + ':' + slotId].currentTime ?? null, null);
            }
            await send(1, document, video, { ...progress(video, 160), reason: 'player-close', locallyVisible: false });
            predecessorGone = true;
            if (newPlayer) newPlayerBornAt = now + step + 1;
          }
        } else if (taggedRelay) {
          if (order === 'child-early-relay') await relay(8, now + step + 1);
          if (order === 'child-repeated-then-fresh') {
            chrome.tabs.sendMessage = async (_, message, target) => {
              if (message.type === 'anireko-detector-status' && target.documentId === 'main-video') {
                throw new Error('Could not establish connection. Receiving end does not exist.');
              }
              return { ok: true };
            };
            await visibility(3, 'observer-video', 'https://media.example/observer');
            assert.equal((await state()).players['main-video:video-1'], undefined);
          }
          await send(1, document, video, {
            type: 'frame-visibility', pageUrl: video, frames: [], documentStartedAt: now + step + 1,
          });
          if (order === 'child-repeated-then-fresh') {
            await relay(7, originalRelayAt);
            await send(1, document, video, sample(21));
            assert.equal((await state()).players['new-video:video-1'].currentTime ?? null, null);
            await relay(7, now + step + 1);
          }
        } else if (replacement === 'document') {
          await relay(null);
          await visibility(1, document, video);
        }
        if (['relay-first', 'return', 'same-source-remount'].includes(order)) await relay(8);
        if (order === 'same-label') await relay(7);
        if (order === 'previsibility-remount') {
          await send(1, document, video, sample(21));
          const entries = Object.values((await state()).players).filter(player => player.documentId === document);
          assert.equal(entries.length, 1);
          assert.equal(entries[0].playerInstanceId, 'video-2');
          await relay(8, now + step + 1);
        }
        if (order === 'external-signals') {
          const signal = (sourceKind, authoritative) => send(0, 'top', top, {
            type: 'episode-observed', url: top, episode: 7, sourceKind, authoritative,
          });
          await signal('document-event', true);
          await send(1, document, video, sample(21));
          await signal('top-dom', false);
          await signal('document-event', true);
          const unconfirmed = (await state()).players['main-video:video-1'];
          assert.equal(unconfirmed.episode, null);
          assert.equal(unconfirmed.currentTime, null);
          await relay(8);
        }
        if (order === 'media-first' || order === 'late-initial-visibility') {
          await send(1, document, video, sample(21));
          const unconfirmed = await state();
          const candidate = unconfirmed.players[`${document}:video-1`];
          if (replacement === 'document') {
            assert.equal(candidate.episode ?? null, null);
            assert.notEqual(unconfirmed.player?.documentId, document);
          } else if (replacement !== 'same') {
            assert.equal(candidate.currentTime ?? null, null);
          }
          await relay(8);
          if (replacement !== 'document') {
            assert.equal((await state()).players[`${document}:video-1`].currentTime ?? null, null);
          }
        }
        if (order === 'return') await relay(7);
        if (order === 'provisional-label') {
          // A provisional top-DOM label must not bypass relay invalidation.
          vm.runInContext("stateByTab['7'].players['main-video:video-1'].episodeSignalKind = 'top-dom'", context);
          await relay(8);
          assert.equal((await state()).players['main-video:video-1'].currentTime ?? null, null);
          await send(1, document, video, { ...progress(video, 173), episode: 7 });
        } else if (order === 'zero-then-return') {
          await relay(8);
          await send(1, document, video, { ...sample(0), readyState: 1, reason: 'loadedmetadata' });
          const zero = (await state()).players['main-video:video-1'];
          assert.equal(zero.currentTime ?? null, null);
          assert.equal(zero.kodikBinding.episode, 8);
          assert.equal(zero.kodikBinding.generation, 2);
          await relay(7);
          await send(1, document, video, progress(video, 15, 1, 3));
          assert.equal((await state()).players['main-video:video-1'].currentTime, 15);
          await send(1, document, video, progress(video, 173, 1, 3));
        } else {
          await send(frameId, document, video, sample(173));
        }
        await send(0, 'top', top, originalRelay);
        await send(1, 'main-video', video, progress(video, 169), predecessorSample);

        const saved = await state();
        const main = saved.players[`${document}:${slotId}`];
        assert.equal(main.currentTime ?? null, expectedEpisode == null ? null : 173);
        if (expectedEpisode != null) assert.equal(main.episode, expectedEpisode);
        assert.equal(saved.players['sibling-video:video-1'].episode, 4);
        assert.equal(saved.players['sibling-video:video-1'].currentTime, 67);
        if (replacement === 'mount') assert.equal(main.playerInstanceId, 'video-2');
        if (replacement === 'document') assert.equal(saved.players['main-video:video-1'], undefined);
      });
    }
  }
});

test('a late top page does not consume another origin’s early detector requests', async () => {
  const { context, storage, chrome } = loadServiceWorker({
    fetchImpl: async () => ({ ok: false, status: 404, json: async () => ({}) }),
  });
  const a = 'https://first.example/watch';
  const b = 'https://second.example/watch';
  const wrapper = 'https://player.example/wrapper';
  const leaf = 'https://player.example/movie';
  const refreshes = [];
  context.statusIcon = (size, state) => ({ size, key: context.actionIconRenderKey(state) });
  chrome.tabs.sendMessage = async (_, message, target) => {
    if (message.type === 'anireko-refresh-initial-detector') refreshes.push(target.documentId);
    return { ok: true };
  };
  const now = Date.now();
  let step = 0;
  const send = async (frameId, id, url, top, message) => {
    chrome.runtime.onMessage.listener({
      documentUrl: url, documentToken: id + '-token-1234567890', observedAt: now + ++step, ...message,
    }, { id: chrome.runtime.id, frameId, documentId: id, url, tab: { id: 7, url: top } }, () => {});
    await new Promise(resolve => setImmediate(resolve));
    await vm.runInContext("tabQueues['7']", context);
  };
  await send(1, 'wrapper-b', wrapper, b, {
    type: 'frame-visibility', pageUrl: wrapper,
    frames: [{ src: leaf, visible: true, rect: { width: 800, height: 450 } }],
  });
  await send(2, 'leaf-b', leaf, b, {
    type: 'player-progress', frameUrl: leaf, reason: 'discovered', locallyVisible: true,
    playbackStarted: false, paused: true, currentTime: 0, duration: 310,
  });
  await send(0, 'top-a', a, a, { type: 'page-observed', url: a });
  assert.deepEqual(refreshes, []);
  await send(0, 'top-b', b, b, { type: 'page-observed', url: b });
  assert.deepEqual(refreshes, ['wrapper-b', 'leaf-b']);
  assert.equal(Object.keys((await storage.session.get('tab:7'))['tab:7'].players).length, 0);
});

test('ordinary retry never publishes a revoked old alias, even temporarily', async () => {
  let enteredResolve; const entered = new Promise(resolve => { enteredResolve = resolve; });
  let releaseResolve; const release = new Promise(resolve => { releaseResolve = resolve; });
  const { context, storage } = loadServiceWorker({ fetchImpl: async (url) => {
    const q = new URL(url).searchParams.get('q');
    if (q === 'Old Alias') { enteredResolve(); await release; }
    return { ok: true, status: 200, json: async () => ({ data: q === 'Old Alias'
      ? [{ id: 1, title: 'Catalog', exact_alias_match: true }] : [] }) };
  } });
  const sender = { tab: { id: 7, url: 'https://anime.example/watch' } };
  const scope = { documentId: 'top-document', documentToken: '1234567890abcdef',
    topFrame: true, topOrigin: 'https://anime.example', origin: 'https://anime.example' };
  const recognition = { type: 'recognition', title: 'Primary', alternativeTitles: ['Old Alias'],
    url: sender.tab.url, observedAt: Date.now() };
  context.seedState = { tabId: 7, navigationToken: scope.documentToken, topDocumentId: scope.documentId,
    pageUrl: sender.tab.url, sourceOrigin: scope.topOrigin, recognition, players: {}, frames: [], frameReports: {}, documents: {},
    match: { status: 'error', query: 'Primary', resolvedAt: Date.now() - 61_000 } };
  vm.runInContext("stateByTab['7'] = seedState", context);
  const published = [];
  const originalSet = storage.session.set.bind(storage.session);
  storage.session.set = async items => {
    if (items['tab:7']?.match?.animeId) published.push(items['tab:7'].match.animeId);
    return originalSet(items);
  };
  context.queueSensorMessage({ type: 'probe-update', url: sender.tab.url, observedAt: Date.now() }, sender, scope);
  await entered;
  context.queueSensorMessage({ ...recognition, alternativeTitles: ['New Alias'] }, sender, scope);
  assert.equal(context.seedState.match, null);
  releaseResolve();
  await vm.runInContext("tabQueues['7']", context);
  assert.deepEqual(published, []);
  assert.equal((await storage.session.get('tab:7'))['tab:7'].match.status, 'none');
});

test('explicit season does not search generic alternatives', async () => {
  const queries = [];
  const { context } = loadServiceWorker({ fetchImpl: async (url) => {
    queries.push(new URL(url).searchParams.get('q'));
    return { ok: true, status: 200, json: async () => ({ data: [] }) };
  } });
  assert.equal((await context.resolveAnimeMatch('Primary Season 2', { alternativeTitles: ['First'] })).status, 'none');
  assert.ok(!queries.includes('First'));
});

test('forceRefresh returns an error on transient search failure, not a stale cached ok', async () => {
  const { fetchImpl, calls } = httpErrorFetch(503);
  const { context, storage } = loadServiceWorker({ fetchImpl });
  await seedStaleCache({ context, storage });

  const result = await context.resolveAnimeMatch('Stale Title', { forceRefresh: true });

  assert.equal(result.status, 'error');
  assert.equal(result.query, 'Stale Title');
  assert.equal(result.animeId, undefined);
  assert.match(result.error, /HTTP 503/);
  assert.equal(calls.length, 1);
});

test('forceRefresh returns an error during global backoff, not a stale cached ok', async () => {
  const { fetchImpl, calls } = httpErrorFetch(503);
  const { context, storage } = loadServiceWorker({ fetchImpl });
  await seedStaleCache({ context, storage });

  // Prime the global backoff with an unrelated title that has no cache entry.
  const primer = await context.resolveAnimeMatch('Other Title');
  assert.equal(primer.status, 'error');
  assert.match(primer.error, /HTTP 503/);
  assert.ok(calls.length >= 1);

  const callsBeforeBackoff = calls.length;
  const forced = await context.resolveAnimeMatch('Stale Title', { forceRefresh: true });

  assert.equal(forced.status, 'error');
  assert.equal(forced.error, 'search backoff');
  assert.equal(forced.animeId, undefined);
  assert.equal(
    calls.length,
    callsBeforeBackoff,
    'forced refresh must not hit the network while global backoff is active'
  );
});

// KAN-2763 end-to-end guard: the failing paths above must also stop
// maybeAutoMark from treating a stale cached match as a fresh metadata
// refresh. Here the account/trust gates are fully open (auto-mark bound,
// session-info/status-get succeed), so under the old fall-back-to-cache bug
// the stale FINISHED metadata would drive a real status-write: any completed
// write in these tests is the regression manifesting.
function freshFinishedSearchPayload() {
  return {
    data: [{
      id: 42,
      title: 'Stale Title',
      slug: 'stale-title',
      year: 2024,
      type: 'TV',
      episodes: 12,
      release_status: 'FINISHED',
    }],
  };
}

function completionFetch({ searchStatus = 503, failSearchCount = Infinity } = {}) {
  const calls = [];
  let searchAttempts = 0;
  async function fetchImpl(url, init) {
    calls.push({ url, init });
    if (url.includes('/api/search')) {
      searchAttempts += 1;
      if (searchAttempts <= failSearchCount) {
        return { ok: false, status: searchStatus, json: async () => ({}) };
      }
      return { ok: true, status: 200, json: async () => freshFinishedSearchPayload() };
    }
    if (url.includes('/api/auth/session-info.php')) {
      return { ok: true, status: 200, json: async () => ({ success: true, user: { id: 7 } }) };
    }
    if (url.includes('/api/anime/status.php')) {
      if (init?.method === 'POST') {
        return { ok: true, status: 200, json: async () => ({ success: true }) };
      }
      return { ok: true, status: 200, json: async () => ({ success: true, data: { status: 'watching' } }) };
    }
    return { ok: false, status: 404, json: async () => ({}) };
  }
  return { fetchImpl, calls, searchAttempts: () => searchAttempts };
}

function terminalEpisodeState() {
  return {
    recognition: { title: 'Stale Title' },
    sourceOrigin: 'https://player.example',
    match: staleCompletedMatch(),
    player: { watched: true, episode: 12 },
  };
}

async function bindSyncAccount(storage) {
  await storage.local.set({
    'auto-mark': true,
    'sync-account': { id: 7, login: 'tester', boundAt: Date.now() },
    'privacy-consent': { version: 1, acceptedAt: Date.now() },
  });
}

function statusWrites(calls) {
  return calls.filter((call) => call.url.includes('/api/anime/status.php')
    && call.init?.method === 'POST');
}

test('same-episode tick retains scoped forced metadata without writing the old media event', async () => {
  const transport = completionFetch({ failSearchCount: 0 });
  let releaseSearch; let enteredSearch;
  const entered = new Promise((resolve) => { enteredSearch = resolve; });
  const delayed = new Promise((resolve) => { releaseSearch = resolve; });
  const { context, storage } = loadServiceWorker({ fetchImpl: async (url, init) => {
    if (url.includes('/api/search')) { enteredSearch(); await delayed; }
    return transport.fetchImpl(url, init);
  } });
  await bindSyncAccount(storage);
  const state = terminalEpisodeState();
  state.player.currentTime = 260;
  const originalMatch = state.match;
  const pending = context.refreshCompletionMetadataForPlayback(state);
  await entered;
  state.player = { ...state.player, currentTime: 261 };
  releaseSearch();
  await pending;
  assert.equal(state.match, originalMatch, 'old observation does not publish');
  assert.equal(statusWrites(transport.calls).length, 0, 'old media cannot write');
  await context.refreshCompletionMetadataForPlayback(state);
  assert.equal(transport.searchAttempts(), 1, 'next current observation consumes this forced result');
  assert.equal(state.match.completionMetadataReady, true);
  assert.equal(statusWrites(transport.calls).length, 0, 'metadata refresh has no status side effect');
});

test('completion metadata freshness cannot be borrowed by another stale state', async () => {
  let searches = 0;
  const transport = completionFetch({ failSearchCount: 0 });
  const { context, storage } = loadServiceWorker({ fetchImpl: async (url, init) => {
    if (url.includes('/api/search')) {
      searches += 1;
      const payload = freshFinishedSearchPayload();
      payload.data[0].episodes = 13;
      payload.data[0].release_status = 'ONGOING';
      return { ok: true, status: 200, json: async () => payload };
    }
    return transport.fetchImpl(url, init);
  } });
  await bindSyncAccount(storage);
  const first = terminalEpisodeState();
  const second = terminalEpisodeState();
  await context.refreshCompletionMetadataForPlayback(first);
  await context.refreshCompletionMetadataForPlayback(second);
  assert.equal(statusWrites(transport.calls).length, 0, 'both states must consume fresh ONGOING metadata');
  assert.equal(second.match.releaseStatus, 'ONGOING');
  assert.equal(searches, 2, 'independent state cannot borrow a boolean freshness proof');
});

for (const change of ['episode', 'document', 'rematch', 'account']) {
  test(`retained completion metadata is rejected after ${change} changes`, async () => {
    const transport = completionFetch({ failSearchCount: 0 });
    let releaseSearch; let enteredSearch;
    const entered = new Promise((resolve) => { enteredSearch = resolve; });
    const delayed = new Promise((resolve) => { releaseSearch = resolve; });
    const { context, storage } = loadServiceWorker({ fetchImpl: async (url, init) => {
      if (url.includes('/api/search')) { enteredSearch(); await delayed; }
      return transport.fetchImpl(url, init);
    } });
    await bindSyncAccount(storage);
    context.noteSessionIdentity({ ok: true, payload: { success: true, user: { id: 7 } } });
    const state = terminalEpisodeState();
    state.topDocumentId = 'document-a';
    const pending = context.refreshCompletionMetadataForPlayback(state);
    await entered;
    if (change === 'episode') state.player = { ...state.player, episode: 1 };
    if (change === 'document') state.topDocumentId = 'document-b';
    if (change === 'rematch') state.match = { ...state.match };
    if (change === 'account') context.noteSessionIdentity({ ok: true, payload: { success: true, user: { id: 8 } } });
    const currentMatch = state.match;
    releaseSearch();
    await pending;
    assert.equal(state.match, currentMatch);
    assert.equal(statusWrites(transport.calls).length, 0);
    context.metadataScopeState = state;
    assert.equal(vm.runInContext('completionMetadataResults.has(metadataScopeState)', context), false);
  });
}

test('maybeAutoMark does not complete from stale cache when forced refresh fails transiently', async () => {
  const { fetchImpl, calls } = completionFetch();
  const { context, storage } = loadServiceWorker({ fetchImpl });
  await seedStaleCache({ context, storage });
  await bindSyncAccount(storage);
  const state = terminalEpisodeState();

  await context.refreshCompletionMetadataForPlayback(state);

  assert.equal(state.autoMark, undefined);
  assert.equal(statusWrites(calls).length, 0, 'no completed write from stale metadata');
  assert.equal(
    vm.runInContext("completionMetadataRefreshedInSession.has('42:12')", context),
    false,
    'failed refresh must not be recorded as fresh'
  );
  assert.equal(
    vm.runInContext("(completionMetadataRefreshRetryAt['42:12'] || 0) > Date.now()", context),
    true,
    'bounded retry is scheduled instead'
  );

  const callsAfterFirstAttempt = calls.length;
  await context.refreshCompletionMetadataForPlayback(state);
  assert.equal(
    calls.length,
    callsAfterFirstAttempt,
    'retry backoff prevents a request storm on repeated ticks'
  );
});

test('completion metadata becomes ready after a successful bounded retry', async () => {
  const { fetchImpl, calls, searchAttempts } = completionFetch({ failSearchCount: 1 });
  const { context, storage } = loadServiceWorker({ fetchImpl });
  await seedStaleCache({ context, storage });
  await bindSyncAccount(storage);
  const state = terminalEpisodeState();

  await context.refreshCompletionMetadataForPlayback(state);

  assert.equal(searchAttempts(), 1);
  assert.equal(statusWrites(calls).length, 0);
  assert.equal(state.autoMark, undefined);

  // Advance only the internal retry/backoff clocks; production still waits
  // for the existing 120-second bounded retry window.
  vm.runInContext("searchBackoffUntil = 0; completionMetadataRefreshRetryAt['42:12'] = 0", context);
  await context.refreshCompletionMetadataForPlayback(state);

  assert.equal(searchAttempts(), 2);
  assert.equal(statusWrites(calls).length, 0);
  assert.equal(state.match.completionMetadataReady, true);
  assert.equal(
    vm.runInContext("completionMetadataRefreshedInSession.has('42:12')", context),
    true,
    'only the successful retry is recorded as fresh'
  );
});

test('maybeAutoMark does not complete from stale cache during global backoff', async () => {
  const { fetchImpl, calls } = completionFetch();
  const { context, storage } = loadServiceWorker({ fetchImpl });
  await seedStaleCache({ context, storage });
  await bindSyncAccount(storage);

  // Prime global backoff via an unrelated title.
  const primer = await context.resolveAnimeMatch('Other Title');
  assert.equal(primer.status, 'error');

  const state = terminalEpisodeState();
  const callsBeforeBackoff = calls.length;
  await context.refreshCompletionMetadataForPlayback(state);

  assert.equal(state.autoMark, undefined);
  assert.equal(statusWrites(calls).length, 0);
  assert.equal(
    vm.runInContext("completionMetadataRefreshedInSession.has('42:12')", context),
    false
  );
  assert.equal(
    calls.length,
    callsBeforeBackoff,
    'forced refresh during backoff must not hit the network'
  );
});

test('forced refresh makes finished metadata available to the cycle command', async () => {
  const calls = [];
  async function fetchImpl(url, init) {
    calls.push({ url, init });
    if (url.includes('/api/search')) {
      return {
        ok: true,
        status: 200,
        json: async () => freshFinishedSearchPayload(),
      };
    }
    if (url.includes('/api/auth/session-info.php')) {
      return { ok: true, status: 200, json: async () => ({ success: true, user: { id: 7 } }) };
    }
    if (url.includes('/api/anime/status.php')) {
      if (init?.method === 'POST') {
        return { ok: true, status: 200, json: async () => ({ success: true }) };
      }
      return { ok: true, status: 200, json: async () => ({ success: true, data: { status: 'watching' } }) };
    }
    return { ok: false, status: 404, json: async () => ({}) };
  }
  const { context, storage } = loadServiceWorker({ fetchImpl });
  await bindSyncAccount(storage);
  // Cached metadata is stale: title was ONGOING with 12 planned episodes.
  const key = context.titleSearchKey('Stale Title');
  await storage.local.set({
    'search-cache': {
      [key]: {
        match: { ...staleCompletedMatch(), releaseStatus: 'ONGOING' },
        expiresAt: Date.now() + 24 * 3600 * 1000,
      },
    },
    'search-cache-version': 9,
  });
  const state = terminalEpisodeState();
  state.match = { ...staleCompletedMatch(), releaseStatus: 'ONGOING' };

  await context.refreshCompletionMetadataForPlayback(state);

  assert.equal(statusWrites(calls).length, 0);
  assert.equal(state.match.releaseStatus, 'FINISHED');
  assert.equal(state.match.completionMetadataReady, true);
});

test('non-forceRefresh still falls back to a stale cache during global backoff', async () => {
  const { fetchImpl, calls } = httpErrorFetch(503);
  const { context, storage } = loadServiceWorker({ fetchImpl });
  await seedStaleCache({ context, storage });

  const cached = await context.resolveAnimeMatch('Stale Title');
  assert.equal(cached.status, 'ok');
  assert.equal(cached.animeId, 42);

  const callsBeforeBackoff = calls.length;
  const primer = await context.resolveAnimeMatch('Other Title');
  assert.equal(primer.status, 'error');
  assert.equal(calls.length, callsBeforeBackoff + 1);

  const fallback = await context.resolveAnimeMatch('Stale Title');

  assert.equal(fallback.status, 'ok');
  assert.equal(fallback.animeId, 42);
  assert.equal(calls.length, callsBeforeBackoff + 1);
});

function searchFetch(rows) {
  const calls = [];
  async function fetchImpl(url, init) {
    calls.push({ url, init });
    if (url.includes('/api/search')) {
      return { ok: true, status: 200, json: async () => ({ data: rows }) };
    }
    return { ok: false, status: 404, json: async () => ({}) };
  }
  return { fetchImpl, calls };
}

test('Russian number words make 3000 exact and exclude the 100000 lookalike', async () => {
  const { fetchImpl } = searchFetch([
    {
      id: 19119,
      title: 'Три тысячи лет практики ци',
      subtitle: 'Lian Qi Lianle 3000 Nian',
      slug: 'lian-qi-lianle-3000-nian',
      year: 2022,
      type: 'ONA',
      episodes: 16,
      release_status: 'FINISHED',
    },
    {
      id: 19120,
      title: 'Практикуя ци сто тысяч лет',
      subtitle: 'Lian Qi Shi Wan Nian',
      slug: 'lian-qi-shi-wan-nian',
      year: 2023,
      type: 'ONA',
      episodes: 360,
      release_status: 'ONGOING',
    },
  ]);
  const { context } = loadServiceWorker({ fetchImpl });

  const result = await context.resolveAnimeMatch('3000 лет практики ци');

  assert.equal(context.titleSearchKey('3000 лет практики ци'), '3000 лет практики ци');
  assert.equal(
    context.titleSearchKey('Три тысячи лет практики ци'),
    context.titleSearchKey('3000 лет практики ци'),
  );
  assert.notEqual(
    context.titleSearchKey('Практикуя ци сто тысяч лет'),
    context.titleSearchKey('3000 лет практики ци'),
  );
  assert.equal(result.status, 'ok');
  assert.equal(result.exact, true);
  assert.equal(result.animeId, 19119);
  const mixedDigitsResult = await context.resolveAnimeMatch('3 тысячи лет практики ци');
  assert.equal(
    context.titleSearchKey('3 тысячи лет практики ци'),
    context.titleSearchKey('Три тысячи лет практики ци'),
  );
  assert.equal(mixedDigitsResult.status, 'ok');
  assert.equal(mixedDigitsResult.animeId, 19119);
  const manualSearch = await context.popupSearchAnime('Три тысячи лет практики ци');
  assert.deepEqual(
    Array.from(manualSearch.payload.candidates, (candidate) => candidate.animeId),
    [19119],
  );
  const mixedDigitsManualSearch = await context.popupSearchAnime('3 тысячи лет практики ци');
  assert.deepEqual(
    Array.from(mixedDigitsManualSearch.payload.candidates, (candidate) => candidate.animeId),
    [19119],
  );
});

test('empty explicit-season search resolves and binds the catalog-confirmed season', async () => {
  const calls = [];
  const title = 'Монолог фармацевта 3 сезон';
  const root = { id: 18555, title: 'Монолог фармацевта', subtitle: 'Kusuriya no Hitorigoto', type: 'TV' };
  const third = { id: 18558, title: 'Монолог фармацевта 3', subtitle: 'Kusuriya no Hitorigoto 3rd Season', type: 'TV', exact_alias_match: true };
  const second = { id: 18557, title: 'Монолог фармацевта 2', subtitle: 'Kusuriya no Hitorigoto 2nd Season', type: 'TV' };
  const rows = { [title]: [], [root.title]: [root, third, second], [third.subtitle]: [third] };
  const { context, storage } = loadServiceWorker({ fetchImpl: async (url) => {
    const query = new URL(url).searchParams.get('q');
    calls.push(query);
    assert.ok(Object.hasOwn(rows, query), `unexpected query: ${query}`);
    return { ok: true, status: 200, json: async () => ({ data: rows[query] }) };
  } });
  await storage.local.set({ 'search-cache-version': 7, 'search-cache': {
    [context.titleSearchKey(title)]: { match: { status: 'none', query: title }, expiresAt: Date.now() + 86400000 },
  } });
  const result = await context.resolveAnimeMatch(title);
  assert.equal(result.status, 'ok');
  assert.equal(result.animeId, third.id);
  assert.equal(result.seasonAlias, true);
  assert.deepEqual(calls, [title, root.title, third.subtitle]);
  const search = await context.popupSearchAnime(title);
  assert.equal(search.payload.candidates[0].animeId, third.id);
  vm.runInContext(`stateByTab['5'] = { recognition: { title: ${JSON.stringify(title)} } }`, context);
  const bound = await context.bindPopupAnime({ tabId: 5, animeId: third.id, query: title });
  assert.equal(bound.ok, true);
  assert.equal(vm.runInContext("stateByTab['5'].match.animeId", context), third.id);
});

test('empty season search never confirms the first or a different season without an exact alias', async () => {
  const root = { id: 1, title: 'Тестовая сага', subtitle: 'Test Saga', type: 'TV' };
  const other = { id: 2, title: 'Тестовая сага 2', subtitle: 'Test Saga 2nd Season', type: 'TV' };
  const { context } = loadServiceWorker({ fetchImpl: async (url) => {
    const query = new URL(url).searchParams.get('q');
    const rows = query === root.title ? [root, other] : [];
    return { ok: true, status: 200, json: async () => ({ data: rows }) };
  } });
  const result = await context.resolveAnimeMatch('Тестовая сага 3 сезон');
  assert.equal(result.status, 'ambiguous');
  assert.equal(context.confirmedAnimeMatch(result), false);
  assert.equal(result.animeId, undefined);
});

test('explicit fourth season resolves through a unique catalog alias probe', async () => {
  const calls = [];
  const fourthSeason = {
    id: 13124,
    title: 'Власть книжного червя: Приёмная дочь лорда',
    subtitle: 'Honzuki no Gekokujou: Shisho ni Naru Tame ni wa Shudan wo Erandeiraremasen - Ryoushu no Youjo',
    slug: 'honzuki-no-gekokujou-ryoushu-no-youjo',
    year: 2026,
    type: 'TV',
    episodes: 24,
    release_status: 'ONGOING',
    exact_alias_match: true,
  };
  const primaryRows = [
    {
      id: 13126,
      title: 'Власть книжного червя 3',
      subtitle: 'Honzuki no Gekokujou 3rd Season',
      year: 2022,
      type: 'TV',
    },
    {
      id: 13123,
      title: 'Власть книжного червя',
      subtitle: 'Honzuki no Gekokujou: Shisho ni Naru Tame ni wa Shudan wo Erandeiraremasen',
      year: 2019,
      type: 'TV',
    },
    {
      id: 13125,
      title: 'Власть книжного червя 2',
      subtitle: 'Honzuki no Gekokujou 2nd Season',
      year: 2020,
      type: 'TV',
    },
    { id: 13127, title: 'Власть книжного червя OVA', year: 2020, type: 'OVA' },
    { id: 13128, title: 'Власть книжного червя: Рекапы', year: 2022, type: 'SPECIAL' },
    fourthSeason,
  ];
  async function fetchImpl(url) {
    calls.push(url);
    const query = new URL(url).searchParams.get('q');
    const rows = /4th Season$/iu.test(query) ? [fourthSeason] : primaryRows;
    return { ok: true, status: 200, json: async () => ({ data: rows }) };
  }
  const { context, storage } = loadServiceWorker({ fetchImpl });
  const wanted = context.titleSearchKey('Власть книжного червя 4 сезон');
  await storage.local.set({
    'search-cache-version': 6,
    'search-cache': {
      [wanted]: {
        match: { status: 'ambiguous', query: 'Власть книжного червя 4 сезон' },
        expiresAt: Date.now() + 24 * 3600 * 1000,
      },
    },
  });

  const result = await context.resolveAnimeMatch('Власть книжного червя 4 сезон');

  assert.equal(result.status, 'ok');
  assert.equal(result.exact, true);
  assert.equal(result.manual, false);
  assert.equal(result.seasonAlias, true);
  assert.equal(result.animeId, 13124);
  assert.equal(context.confirmedAnimeMatch(result), true);
  assert.equal((await storage.local.get('search-cache-version'))['search-cache-version'], 9);
  assert.equal(calls.length, 2);
  assert.equal(new URL(calls[0]).searchParams.get('limit'), '20');
  assert.equal(new URL(calls[0]).searchParams.get('exact_alias'), '1');
  assert.equal(
    new URL(calls[1]).searchParams.get('q'),
    'Honzuki no Gekokujou: Shisho ni Naru Tame ni wa Shudan wo Erandeiraremasen 4th Season',
  );

  const manualSearch = await context.popupSearchAnime('Власть книжного червя 4 сезон');
  assert.equal(manualSearch.ok, true);
  assert.equal(manualSearch.payload.candidates[0].animeId, 13124);
});

test('season alias probe stays ambiguous when the catalog does not confirm one unique serial', async () => {
  const primaryRows = [
    {
      id: 1,
      title: 'Тестовая сага',
      subtitle: 'Test Saga',
      year: 2020,
      type: 'TV',
    },
    { id: 4, title: 'Тестовая сага: Новая арка', subtitle: 'Test Saga: New Arc', year: 2026, type: 'TV' },
  ];
  async function fetchImpl(url) {
    const query = new URL(url).searchParams.get('q');
    const rows = /4th Season$/iu.test(query) ? [primaryRows[0]] : primaryRows;
    return { ok: true, status: 200, json: async () => ({ data: rows }) };
  }
  const { context, storage } = loadServiceWorker({ fetchImpl });
  const before = Date.now();

  const result = await context.resolveAnimeMatch('Тестовая сага 4 сезон');
  const cache = (await storage.local.get('search-cache'))['search-cache'];
  const cached = cache[context.titleSearchKey('Тестовая сага 4 сезон')];

  assert.equal(result.status, 'ambiguous');
  assert.equal(result.animeId, undefined);
  assert.ok(cached.expiresAt >= before);
  assert.ok(cached.expiresAt <= before + 5 * 60_000 + 1000);
});

test('manual search does not probe or reorder an existing unique exact season title', async () => {
  let calls = 0;
  async function fetchImpl() {
    calls += 1;
    return { ok: true, status: 200, json: async () => ({ data: [{
      id: 4,
      title: 'Тестовая сага 4 сезон',
      subtitle: 'Test Saga Season 4',
      year: 2026,
      type: 'TV',
    }] }) };
  }
  const { context } = loadServiceWorker({ fetchImpl });

  const result = await context.popupSearchAnime('Тестовая сага 4 сезон');

  assert.equal(result.ok, true);
  assert.equal(result.payload.candidates[0].animeId, 4);
  assert.equal(calls, 1);
});

test('manual season search keeps primary candidates when the alias probe is unavailable', async () => {
  let calls = 0;
  async function fetchImpl() {
    calls += 1;
    if (calls === 1) {
      return { ok: true, status: 200, json: async () => ({ data: [{
        id: 1,
        title: 'Тестовая сага',
        subtitle: 'Test Saga',
        year: 2020,
        type: 'TV',
      }] }) };
    }
    return { ok: false, status: 503, json: async () => ({}) };
  }
  const { context } = loadServiceWorker({ fetchImpl });

  const result = await context.popupSearchAnime('Тестовая сага 4 сезон');

  assert.equal(result.ok, true);
  assert.deepEqual(Array.from(result.payload.candidates, (candidate) => candidate.animeId), [1]);
});

test('automatic season probe failure stays ambiguous, retries soon, and does not trip global backoff', async () => {
  let calls = 0;
  async function fetchImpl() {
    calls += 1;
    if (calls === 1) {
      return { ok: true, status: 200, json: async () => ({ data: [{
        id: 1,
        title: 'Тестовая сага',
        subtitle: 'Test Saga',
        year: 2020,
        type: 'TV',
      }] }) };
    }
    return { ok: false, status: 503, json: async () => ({}) };
  }
  const { context, storage } = loadServiceWorker({ fetchImpl });

  const before = Date.now();
  const result = await context.resolveAnimeMatch('Тестовая сага 4 сезон');
  const cache = (await storage.local.get('search-cache'))['search-cache'];
  const cached = cache[context.titleSearchKey('Тестовая сага 4 сезон')];

  assert.equal(result.status, 'ambiguous');
  assert.equal(calls, 2);
  assert.ok(cached.expiresAt >= before);
  assert.ok(cached.expiresAt <= before + 5 * 60_000 + 1000);
  assert.equal(vm.runInContext('searchBackoffUntil', context), 0);
});

test('action badge and title stay highlighted until the user resolves the match', async () => {
  const { context, actionCalls } = loadServiceWorker({
    fetchImpl: async () => ({ ok: false, status: 404, json: async () => ({}) }),
  });
  const state = {
    recognition: { title: 'Неоднозначное имя' },
    match: { status: 'ambiguous' },
    taste: null,
  };

  await context.updateMatchBadge(42, state);
  assert.deepEqual({ ...actionCalls.badgeText.at(-1) }, { tabId: 42, text: '!' });
  assert.deepEqual(
    { ...actionCalls.badgeBackgroundColor.at(-1) },
    { tabId: 42, color: '#ffa502' },
  );
  assert.deepEqual({ ...actionCalls.title.at(-1) }, {
    tabId: 42,
    title: 'AniReko — требуется выбрать аниме',
  });

  state.match = { status: 'none' };
  state.taste = { status: 'ok', percent: 46, labelKey: 'mixed' };
  await context.updateMatchBadge(42, state);
  assert.deepEqual({ ...actionCalls.badgeText.at(-1) }, { tabId: 42, text: '!' });
  assert.deepEqual(
    { ...actionCalls.badgeBackgroundColor.at(-1) },
    { tabId: 42, color: '#ffa502' },
  );

  state.match = { status: 'ok', exact: true, animeId: 19119 };
  await context.updateMatchBadge(42, state);
  assert.deepEqual({ ...actionCalls.badgeText.at(-1) }, { tabId: 42, text: '46' });
  assert.deepEqual(
    { ...actionCalls.badgeBackgroundColor.at(-1) },
    { tabId: 42, color: '#ffd93d' },
  );
  assert.deepEqual({ ...actionCalls.title.at(-1) }, { tabId: 42, title: 'AniReko' });
});

test('multiple exact catalog rows remain ambiguous', async () => {
  const { fetchImpl } = searchFetch([
    { id: 10, title: 'Одинаковое имя', type: 'TV', episodes: 12, release_status: 'FINISHED' },
    { id: 11, title: 'Одинаковое имя', type: 'ONA', episodes: 6, release_status: 'FINISHED' },
  ]);
  const { context } = loadServiceWorker({ fetchImpl });

  const result = await context.resolveAnimeMatch('Одинаковое имя');

  assert.equal(result.status, 'ambiguous');
  assert.deepEqual(Array.from(result.candidates, (candidate) => candidate.animeId), [10, 11]);
});

test('cached sole candidate becomes exact when only an intraword hyphen differs', async () => {
  const { fetchImpl, calls } = searchFetch([]);
  const { context, storage } = loadServiceWorker({ fetchImpl });
  const title = 'Мое анти-божественное оружие';
  const wanted = context.titleSearchKey(title);
  await storage.local.set({
    'search-cache-version': 9,
    'search-cache': {
      [wanted]: {
        match: {
          status: 'ambiguous',
          query: title,
          candidates: [{
            animeId: 37259,
            title: 'Моё антибожественное оружие',
            slug: 'wo-de-ni-tian-shen-qi',
            year: 2024,
            type: 'ONA',
            totalEpisodes: 16,
            releaseStatus: 'FINISHED',
            completionMetadataReady: true,
          }],
        },
        expiresAt: Date.now() + 60_000,
      },
    },
  });

  const result = await context.resolveAnimeMatch(title);

  assert.equal(result.status, 'ok');
  assert.equal(result.animeId, 37259);
  assert.equal(result.exact, true);
  assert.equal(result.manual, false);
  assert.equal(calls.length, 0);
});

test('one merely fuzzy catalog result still requires user confirmation', async () => {
  const { fetchImpl } = searchFetch([{
    id: 42,
    title: 'Совсем другое оружие',
    slug: 'other-weapon',
    year: 2024,
    type: 'ONA',
    episodes: 12,
    release_status: 'FINISHED',
  }]);
  const { context } = loadServiceWorker({ fetchImpl });

  const result = await context.resolveAnimeMatch('Мое анти-божественное оружие');

  assert.equal(result.status, 'ambiguous');
  assert.deepEqual(Array.from(result.candidates, (candidate) => candidate.animeId), [42]);
});

test('manual binding is local, title-scoped, and authorizes only the selected anime id', async () => {
  const { fetchImpl } = searchFetch([{
    id: 19119,
    title: 'Три тысячи лет практики ци',
    slug: 'lian-qi-lianle-3000-nian',
    year: 2022,
    type: 'ONA',
    episodes: 16,
    release_status: 'FINISHED',
  }]);
  const { context, storage } = loadServiceWorker({ fetchImpl });
  const candidate = context.catalogCandidate({
    id: 19119,
    title: 'Три тысячи лет практики ци',
    slug: 'lian-qi-lianle-3000-nian',
    year: 2022,
    type: 'ONA',
    episodes: 16,
    release_status: 'FINISHED',
  });
  const wanted = context.titleSearchKey('3000 лет практики ци');

  await context.saveManualMatchBinding(wanted, candidate);
  const result = await context.resolveAnimeMatch('3000 лет практики ци');
  const stored = await storage.local.get('manual-match-bindings');

  assert.equal(result.status, 'ok');
  assert.equal(result.manual, true);
  assert.equal(result.exact, false);
  assert.equal(result.animeId, 19119);
  assert.equal(context.confirmedAnimeMatch(result), true);
  assert.equal(stored['manual-match-bindings'].version, 2);
  assert.deepEqual(Object.keys(stored['manual-match-bindings'].items), [wanted]);
});

test('manual binding never stores or replays the raw search query', async () => {
  const { fetchImpl, calls } = searchFetch([{
    id: 19119,
    title: 'Три тысячи лет практики ци',
    slug: 'lian-qi-lianle-3000-nian',
    year: 2022,
    type: 'ONA',
    episodes: 16,
    release_status: 'FINISHED',
  }]);
  const { context, storage } = loadServiceWorker({ fetchImpl });
  const candidate = context.catalogCandidate({
    id: 19119,
    title: 'Три тысячи лет практики ци',
    slug: 'lian-qi-lianle-3000-nian',
    year: 2022,
    type: 'ONA',
    episodes: 16,
    release_status: 'FINISHED',
  });
  const wanted = context.titleSearchKey('3000 лет практики ци');

  await context.saveManualMatchBinding(
    wanted,
    candidate,
    'https://source.example/watch/3000-let-praktiki-ci'
  );
  const stored = await storage.local.get('manual-match-bindings');
  const serialized = JSON.stringify(stored['manual-match-bindings']);
  assert.equal(serialized.includes('source.example'), false);
  assert.equal(serialized.includes('https://'), false);

  const refreshed = await context.resolveAnimeMatch('3000 лет практики ци', { forceRefresh: true });
  const searchUrl = new URL(calls.at(-1).url);
  assert.equal(refreshed.manual, true);
  assert.equal(searchUrl.searchParams.get('q'), 'Три тысячи лет практики ци');
});

test('legacy version-1 bindings with raw lookup queries are ignored without replay', async () => {
  const { fetchImpl, calls } = searchFetch([]);
  const { context, storage } = loadServiceWorker({ fetchImpl });
  const wanted = context.titleSearchKey('Legacy source title');
  await storage.local.set({
    'manual-match-bindings': {
      version: 1,
      items: {
        [wanted]: {
          animeId: 42,
          title: 'Catalog title',
          lookupQuery: 'https://private.example/watch/secret',
        },
      },
    },
  });

  const result = await context.resolveAnimeMatch('Legacy source title');

  assert.equal(result.status, 'none');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url.includes('private.example'), false);
  assert.equal(new URL(calls[0].url).searchParams.get('q'), 'Legacy source title');
});

test('concurrent manual bindings are serialized instead of losing one title', async () => {
  const { context, storage } = loadServiceWorker({ fetchImpl: async () => {
    throw new Error('network must not be called');
  } });
  const first = context.catalogCandidate({ id: 10, title: 'Первый', type: 'TV' });
  const second = context.catalogCandidate({ id: 11, title: 'Второй', type: 'ONA' });

  await Promise.all([
    context.saveManualMatchBinding(context.titleSearchKey('Source one'), first),
    context.saveManualMatchBinding(context.titleSearchKey('Source two'), second),
  ]);

  const stored = await storage.local.get('manual-match-bindings');
  assert.deepEqual(
    Object.keys(stored['manual-match-bindings'].items).sort(),
    ['source one', 'source two']
  );
});

test('revoked privacy consent blocks popup search and every account write gate', async () => {
  const calls = [];
  const { context, storage } = loadServiceWorker({ fetchImpl: async (url, init) => {
    calls.push({ url, init });
    return { ok: false, status: 500, json: async () => ({}) };
  } });
  await bindSyncAccount(storage);
  await storage.local.set({
    'privacy-consent': { version: 1, declinedAt: Date.now() },
  });

  const search = await context.popupSearchAnime('Три тысячи лет практики ци');
  await context.refreshCompletionMetadataForPlayback(terminalEpisodeState());

  assert.equal(search.status, 403);
  assert.equal(search.payload.error, 'privacy_consent_required');
  assert.equal(calls.length, 0);
});

test('manual duplicate selection starts the confirmed live position only for the current account and document', async () => {
  const animeId = 19119;
  const ownerId = 18;
  const title = 'Одинаковое имя';
  for (const scenario of ['current', 'wrong-account', 'stale-document']) {
    const posts = [];
    const empty = completeControllerSnapshot(false);
    empty.requested_anime_id = empty.effective_anime_id = empty.start_anime_id = animeId;
    empty.start_state.anime_id = empty.foreground.anime_id = empty.catalog.anime_id = animeId;
    const started = completeControllerSnapshot(true);
    started.requested_anime_id = started.effective_anime_id = started.start_anime_id = animeId;
    started.start_state.anime_id = started.foreground.anime_id = started.catalog.anime_id = started.origins[0].anime_id = animeId;
    started.start_state.current.position_sec = 300;
    const response = (payload) => ({ ok: true, status: 200, json: async () => payload });
    const { context, chrome, storage } = loadServiceWorker({
      fetchImpl: async (url) => url.includes('/api/auth/session-info.php')
        ? response({ success: true, user: { id: ownerId } })
        : response({ success: true, data: { has_profile: false } }),
      historyFetchImpl: async (_url, options) => {
        if (options.method !== 'POST') return response(posts.length ? started : empty);
        posts.push(JSON.parse(options.body));
        return response({ history_id: controllerHistoryId, anime_id: animeId,
          foreground: started.foreground, state: started.start_state });
      },
    });
    const state = { ...adoptionState(), tabId: 71, localSourceKey: 'ambiguous-release',
      recognition: { title }, match: { status: 'ambiguous', query: title, candidates: [
        { animeId, title, type: 'ONA', totalEpisodes: 16, releaseStatus: 'FINISHED', completionMetadataReady: true },
        { animeId: 19120, title },
      ] },
      player: naturalPlayer(300, Date.now(), { episode: 2, reason: 'seeked', watched: true, playing: false, paused: true }),
    };
    context.statusIcon = () => ({});
    context.testHistoryState = state;
    vm.runInContext('stateByTab[71] = testHistoryState;', context);
    chrome.tabs.sendMessage = async (_id, message) => {
      if (message.type !== 'anireko-detector-status') return;
      return { ok: true, documentUrl: state.pageUrl,
        documentToken: scenario === 'stale-document' ? 'different-document' : state.navigationToken };
    };
    await storage.local.set({ 'auto-mark': true,
      'sync-account': { id: scenario === 'wrong-account' ? 19 : ownerId } });
    context.noteSessionIdentity({ ok: true, payload: { success: true, user: { id: ownerId } } });
    await context.queueHistoryUpdate(state, state.player, null);
    await context.maybeSyncProgress(state, true);
    assert.deepEqual(posts, [], `${scenario}: unconfirmed playback must stay local`);
    const saved = (await storage.local.get('watch-history'))['watch-history'];
    assert.equal(Boolean(saved?.unbound?.['user:18']?.records['ambiguous-release::2']?.resumePoint), false);

    const bound = await context.bindPopupAnime({ tabId: 71, animeId, query: title });
    assert.equal(bound.ok, true, scenario);
    assert.equal(bound.payload.match.animeId, animeId);
    assert.equal(bound.payload.match.manual, true);
    assert.deepEqual(posts.map(({ command, anime_id, expected_user_id, position_sec }) =>
      [command, anime_id, expected_user_id, position_sec]),
    scenario === 'current' ? [['start', animeId, ownerId, 300]] : [], scenario);
  }
});

test('manual selection immediately completes the selected active cycle with the live position', async () => {
  const calls = [];
  const posts = [];
  const snapshot = completeControllerSnapshot(true);
  snapshot.requested_anime_id = snapshot.effective_anime_id = snapshot.start_anime_id = 19119;
  snapshot.start_state.anime_id = snapshot.origins[0].anime_id = snapshot.foreground.anime_id = 19119;
  async function fetchImpl(url, init) {
    calls.push({ url, init });
    if (url.includes('/api/search')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ data: [{
          id: 19119,
          title: 'Три тысячи лет практики ци',
          slug: 'lian-qi-lianle-3000-nian',
          year: 2022,
          type: 'ONA',
          episodes: 16,
          release_status: 'FINISHED',
        }] }),
      };
    }
    if (url.includes('/api/auth/session-info.php')) {
      return { ok: true, status: 200, json: async () => ({ success: true, user: { id: 7 } }) };
    }
    if (url.includes('/api/anime/19119/match')) {
      return { ok: true, status: 200, json: async () => ({ success: true, data: { has_profile: false } }) };
    }
    if (url.includes('/api/extension/progress.php')) {
      return { ok: true, status: 204, json: async () => null };
    }
    if (url.includes('/api/anime/status.php')) {
      return init?.method === 'POST'
        ? { ok: true, status: 200, json: async () => ({ success: true }) }
        : { ok: true, status: 200, json: async () => ({ success: true, data: { status: null } }) };
    }
    return { ok: false, status: 404, json: async () => ({}) };
  }
  const { context, chrome } = loadServiceWorker({ fetchImpl, historyFetchImpl: async (_url, options) => {
    if (options.method === 'POST') {
      posts.push(JSON.parse(options.body));
      snapshot.start_state.version++;
      snapshot.start_state.current = null;
      snapshot.foreground.cycle_id = null;
      snapshot.foreground.generation++;
      snapshot.origins = [];
      snapshot.totals.open = snapshot.page.origins_total = 0;
      return { ok: true, status: 200, json: async () => ({ history_id: controllerHistoryId,
        anime_id: 19119, foreground: snapshot.foreground, state: snapshot.start_state }) };
    }
    return { ok: true, status: 200, json: async () => snapshot };
  } });
  const { state } = prepareController(context, chrome);
  state.recognition = { title: '3000 лет практики ци' };
  state.player = naturalPlayer(1260, Date.now(), {
    watched: true, episode: 16, duration: 1260, voice: 'АниСтар',
  });

  const response = await context.bindPopupAnime({
    tabId: 71,
    animeId: 19119,
    query: 'Три тысячи лет практики ци',
  });

  assert.equal(response.ok, true);
  assert.equal(calls.filter((call) => call.init?.method === 'POST').length, 0);
  assert.equal(posts.length, 1);
  assert.equal(posts[0].command, 'complete');
  assert.equal(posts[0].anime_id, 19119);
  assert.equal(posts[0].episode, 16);
  assert.equal(posts[0].position_sec, 1260);
});

test('manual sync reports no writes when neither live nor saved progress is available', async () => {
  const calls = [];
  const { context, storage } = loadServiceWorker({ fetchImpl: async (url, init) => {
    calls.push({ url, init });
    if (url.includes('/api/auth/session-info.php')) {
      return { ok: true, status: 200, json: async () => ({ success: true, user: { id: 7 } }) };
    }
    return { ok: false, status: 404, json: async () => ({}) };
  } });
  await bindSyncAccount(storage);
  vm.runInContext(`stateByTab['5'] = {
    recognition: { title: 'Waiting Anime' },
    sourceOrigin: 'https://anime.example',
    match: { status: 'ok', exact: true, animeId: 42 },
    player: { player: 'iframe-shell', episode: 2, playbackStarted: false }
  }`, context);

  const response = await context.syncPopupCurrent({ tabId: 5, expectedUserId: 7 });

  assert.equal(response.ok, true);
  assert.equal(response.payload.progressSynced, false);
  assert.equal(response.payload.statusSynced, false);
  assert.equal(calls.some((call) => call.init?.method === 'POST'), false);
});

test('manual sync uses the latest saved episode when the current episode is unknown', async () => {
  const { context, storage } = loadServiceWorker({ fetchImpl: async () => {
    throw new Error('network must not be called while selecting history');
  } });
  await storage.local.set({
    'watch-history': {
      records: {
        'history selection anime::3': {
          animeId: 42,
          episode: 3,
          position: 1200,
          duration: 1200,
          completed: true,
          lastWatchedAt: 1000,
        },
        'history selection anime::4': {
          animeId: 42,
          episode: 4,
          position: 600,
          duration: 1200,
          completed: false,
          lastWatchedAt: 2000,
        },
      },
      days: {},
    },
  });
  const selected = context.historyPlayerForManualSync({
    recognition: { title: 'History Selection Anime' },
    match: { status: 'ok', exact: true, animeId: 42 },
    player: { player: 'iframe-shell', playbackStarted: false },
  }, await context.loadHistory());

  assert.equal(selected.episode, 4);
  assert.equal(selected.currentTime, 600);
  assert.equal(selected.watched, false);
});

test('manual sync never reuses a same-title history record bound to another anime', async () => {
  const { context } = loadServiceWorker({ fetchImpl: async () => {
    throw new Error('network must not be called while selecting history');
  } });
  const selected = context.historyPlayerForManualSync({
    recognition: { title: 'Fruits Basket' },
    match: { status: 'ok', exact: true, animeId: 52 },
    player: { player: 'iframe-shell', episode: 26, playbackStarted: false },
  }, {
    records: {
      'fruits basket::26': {
        animeId: 51,
        episode: 26,
        position: 1200,
        duration: 1200,
        completed: true,
        lastWatchedAt: 2000,
      },
    },
    days: {},
  });

  assert.equal(selected, null);
});

for (const [label, episode] of [['saved movie', null], ['saved movie without voice', null], ['saved terminal episode', 12], ['saved unfinished repeat', 12],
  ['paused live episode', 5], ['paused live episode on adopted history', 5]]) {
  test(`manual sync seeds the first cycle from a ${label} position`, async () => {
    const posts = [];
    let snapshot = completeControllerSnapshot();
    if (label.endsWith('adopted history')) snapshot.history_adopted = true;
    const { context, chrome, storage } = loadServiceWorker({
      fetchImpl: async () => { throw Error('unexpected_legacy_endpoint'); },
      historyFetchImpl: async (_url, options) => {
        if (options.method !== 'POST') return { ok: true, status: 200, json: async () => snapshot };
        const request = JSON.parse(options.body);
        posts.push(request);
        if (request.command === 'start' && request.finish === true) {
          snapshot = completeControllerSnapshot();
          snapshot.history_adopted = true;
          snapshot.foreground.generation = snapshot.start_state.version = 1;
        } else if (request.command === 'start') {
          snapshot = completeControllerSnapshot(true);
          Object.assign(snapshot.start_state.current, {
            episode: request.episode, position_sec: request.position_sec,
            duration_sec: request.duration_sec, voice: request.voice,
          });
        } else throw Error('unexpected_command');
        return { ok: true, status: 200, json: async () => ({ history_id: controllerHistoryId,
          anime_id: 101, foreground: snapshot.foreground, state: snapshot.start_state }) };
      },
    });
    const { state } = prepareController(context, chrome);
    const live = episode === 5;
    state.player = live ? naturalPlayer(120, Date.now(), { episode, paused: true, playing: false, voice: 'Live' })
      : { player: 'iframe-shell', episode, playbackStarted: false };
    if (episode === null) state.match.type = 'MOVIE';
    const savedVoice = label === 'saved movie without voice' ? null : 'Saved';
    if (savedVoice === null) {
      state.player.voice = 'Different player';
      state.topVoice = state.voice = 'Different provider';
    }
    const position = episode === null ? 600 : live || label === 'saved unfinished repeat' ? 120 : 1200;
    await storage.local.set({ 'watch-history': { records: {
      [`known anime::${episode ?? 'full'}`]: { title: 'Known anime',
        ...(episode === null ? { animeId: 101 } : {}), episode, position, duration: 1200,
        completed: episode !== null, voice: savedVoice, lastWatchedAt: Date.now() },
    }, days: {} } });
    if (episode === 12) {
      const confirmation = await context.syncPopupCurrent({ tabId: 71, expectedUserId: 18 });
      assert.equal(confirmation.payload.confirmationRequired, true);
      assert.equal(posts.length, 0);
    }
    const result = await context.syncPopupCurrent({ tabId: 71, expectedUserId: 18, confirmLegacyHistory: true });
    assert.equal(result.payload.writeFailed, false);
    assert.equal(result.payload.progressSynced, true);
    assert.deepEqual(posts.map(request => request.command), ['start']);
    assert.equal(posts[0].finish, label === 'saved terminal episode' ? true : undefined);
    assert.equal(posts[0].episode, episode);
    assert.equal(posts[0].position_sec, position);
    assert.equal(posts[0].voice, live ? 'Live' : savedVoice);
  });
}
test('manual sync reports a failed cycle write and preserves the pending command', async () => {
  const snapshot = completeControllerSnapshot(true);
  snapshot.history_adopted = true;
  const posts = [];
  const { context, chrome, storage } = loadServiceWorker({
    fetchImpl: async () => { throw Error('unexpected_legacy_endpoint'); },
    historyFetchImpl: async (_url, options) => {
      if (options.method === 'POST') {
        posts.push(JSON.parse(options.body));
        return { ok: false, status: 503, json: async () => ({ error: 'temporary' }) };
      }
      return { ok: true, status: 200, json: async () => snapshot };
    },
  });
  const { state } = prepareController(context, chrome);
  state.player = naturalPlayer(120, Date.now(), { episode: 5 });
  const response = await context.syncPopupCurrent({ tabId: 71, expectedUserId: 18 });
  assert.equal(response.status, 200);
  assert.equal(response.payload.progressSynced, false);
  assert.equal(response.payload.writeFailed, true);
  assert.equal(posts.length, 1);
  const pending = (await storage.local.get('watch-command-pending-v1'))['watch-command-pending-v1'];
  assert.equal(pending.acknowledged, false);
  assert.equal(pending.request.command_id, posts[0].command_id);
});
test('history fallback still fails closed for an untrusted source origin', async () => {
  const calls = [];
  const { context, storage } = loadServiceWorker({ fetchImpl: async (url, init) => {
    calls.push({ url, init });
    if (url.includes('/api/auth/session-info.php')) {
      return { ok: true, status: 200, json: async () => ({ success: true, user: { id: 7 } }) };
    }
    return { ok: false, status: 404, json: async () => ({}) };
  } });
  await bindSyncAccount(storage);
  await storage.local.set({
    'watch-history': {
      records: {
        'untrusted anime::2': {
          animeId: 42,
          episode: 2,
          position: 600,
          duration: 600,
          completed: true,
          lastWatchedAt: 2000,
        },
      },
      days: {},
    },
  });
  vm.runInContext(`stateByTab['5'] = {
    recognition: { title: 'Untrusted Anime' },
    sourceOrigin: 'chrome-extension://malicious',
    match: { status: 'ok', exact: true, animeId: 42 },
    player: { player: 'iframe-shell', episode: 2, playbackStarted: false }
  }`, context);

  const response = await context.syncPopupCurrent({ tabId: 5, expectedUserId: 7 });

  assert.equal(response.payload.progressSynced, false);
  assert.equal(response.payload.statusSynced, false);
  assert.equal(calls.some((call) => call.init?.method === 'POST'), false);
});

test('manual sync for a stale tab catches the tabs.get rejection and performs no write', async () => {
  const { context, storage, chrome } = loadServiceWorker({ fetchImpl: async () => {
    throw new Error('network must not be called');
  } });
  await storage.local.set({
    'auto-mark': true,
    'sync-account': { id: 7 },
    'privacy-consent': { version: 1, acceptedAt: Date.now() },
  });
  await storage.session.set({
    'tab:999': {
      recognition: { title: 'Closed tab anime' },
      sourceOrigin: 'https://anime.example',
      match: { status: 'ok', exact: true, animeId: 42 },
      player: { playbackStarted: true, currentTime: 100, duration: 310, episode: 2 },
    },
  });
  chrome.tabs.get = async () => { throw new Error('No tab with id: 999'); };

  const response = await context.syncPopupCurrent({ tabId: 999, expectedUserId: 7 });

  assert.equal(response.ok, false);
  assert.equal(response.status, 404);
  assert.equal(response.payload.error, 'tab_not_found');
});
test('manual sync imports eligible local progress for the bound account without confirmation', async () => {
  const calls = [];
  const { context, chrome, storage } = loadServiceWorker({ fetchImpl: async (url, options) => {
    if (new URL(url).pathname === '/api/auth/session-info.php') {
      return { ok: true, status: 200, json: async () => ({ success: true, user: { id: 18 } }) };
    }
    assert.equal(new URL(url).pathname, '/api/extension/progress-import.php');
    const body = JSON.parse(options.body);
    calls.push(body);
    return { ok: true, status: 200, json: async () => ({
      user_id: 18,
      positions: body.positions.map(row => ({ anime_id: row.anime_id,
        result: body.operation === 'apply' ? 'imported' : row.anime_id === 42 ? 'ready' : 'server_newer' })),
    }) };
  } });
  const { send } = prepareController(context, chrome);
  let account = 18;
  context.activeSyncAccount = async () => ({ userId: account });
  const now = Date.now();
  const watched = { title: 'Example', watchedSeconds: 62, duration: 900, voice: 'Voice' };
  await storage.local.set({ 'watch-history': { records: {
    first: { ...watched, animeId: 42, episode: 1, position: 120, lastWatchedAt: now - 3000 },
    latest: { ...watched, animeId: 42, episode: 2, position: 180, lastWatchedAt: now - 1000 },
    remoteNewer: { ...watched, animeId: 51, episode: null, position: 75, lastWatchedAt: now - 2000 },
    unrecognised: { ...watched, episode: 1, position: 90, lastWatchedAt: now - 1000 },
  } } });
  const sync = { type: 'popup-sync-current', expectedUserId: 18 };
  account = 19;
  assert.equal((await send(sync)).ok, false);
  assert.equal(calls.length, 0);
  account = 18;
  const result = await send(sync);
  assert.equal(result.payload.legacyImport.imported, true);
  assert.equal(result.payload.legacyImport.failed, false);
  assert.deepEqual(calls.map(call => call.operation), ['preview', 'apply']);
  assert.deepEqual(calls[0].positions, [
    { anime_id: 42, observed_at_ms: now - 1000 }, { anime_id: 51, observed_at_ms: now - 2000 },
  ]);
  assert.deepEqual(calls[1].positions.map(row => [row.anime_id, row.position_sec]), [[42, 180]]);
  await send(sync);
  assert.equal(calls.length, 2);
});

test('switching tabs persists accumulated local activity once without contacting AniReko', async () => {
  const calls = [];
  const detectNetwork = async url => {
    calls.push(url);
    throw Error('unexpected_network');
  };
  const { context, storage, chrome } = loadServiceWorker({
    fetchImpl: detectNetwork, historyFetchImpl: detectNetwork,
  });
  await storage.local.set({ 'auto-mark': true, 'sync-account': { id: 18 } });
  const snapshots = [];
  const set = storage.local.set;
  storage.local.set = async items => {
    if (Object.hasOwn(items, 'watch-history')) {
      snapshots.push(JSON.parse(JSON.stringify(items['watch-history'])));
    }
    return set(items);
  };
  const state = { recognition: { title: 'Local samples' },
    match: { status: 'ok', exact: true, animeId: 42 } };
  const now = new Date();
  now.setHours(12, 0, 0, 0);
  for (let tick = 0; tick < 4; tick++) {
    const previous = state.player;
    state.player = { episode: 1, currentTime: 10 + tick * 5, duration: 1200,
      observedAt: now.getTime() + tick * 5000,
      reason: 'timeupdate', playbackStarted: true, playing: true };
    await context.queueHistoryUpdate(state, state.player, previous);
  }
  assert.equal(snapshots.length, 1, 'ticks use the existing disk-write throttle');
  // The first tick saves the resume position only; the day starts once time accrues.
  assert.equal(Object.values(snapshots[0].days)[0]?.watchedSeconds ?? 0, 0);

  chrome.tabs.onActivated.listener({ tabId: 99, windowId: 1 });
  await vm.runInContext('historyQueue', context);
  assert.equal(snapshots.length, 2);
  assert.equal(Object.values(snapshots[1].days)[0].watchedSeconds, 15);
  assert.equal(snapshots[1].records['local samples::1'].position, 25);

  chrome.tabs.onActivated.listener({ tabId: 98, windowId: 1 });
  await vm.runInContext('historyQueue', context);
  assert.equal(snapshots.length, 2, 'switching again with no new samples does not write');

  const pendingReceipt = vm.runInContext('historyCheckpointRevision', context);
  chrome.tabs.onActivated.listener({ tabId: 97, windowId: 1 });
  await vm.runInContext('historyQueue', context);
  const previous = state.player;
  state.player = { ...previous, currentTime: 30, observedAt: previous.observedAt + 5000 };
  await context.queueHistoryUpdate(state, state.player, previous, context.captureLocalWrite(), pendingReceipt);
  assert.equal(snapshots.length, 3, 'a report admitted after the boundary checkpoints its new data');
  assert.equal(Object.values(snapshots[2].days)[0].watchedSeconds, 20);

  const beforeClose = state.player;
  state.player = { ...beforeClose, currentTime: 35, observedAt: beforeClose.observedAt + 5000 };
  await context.queueHistoryUpdate(state, state.player, beforeClose);
  assert.equal(snapshots.length, 3);
  await context.finalizeRemovedTab(99);
  assert.equal(snapshots.length, 4, 'closing a background tab also checkpoints');
  assert.equal(Object.values(snapshots[3].days)[0].watchedSeconds, 25);
  assert.deepEqual(calls, []);
});

test('history authorization denial after worker restart retires cached account resume', async () => {
  for (const status of [401, 403, 503]) {
    const { context, storage, chrome } = loadServiceWorker({
      historyFetchImpl: async () => ({ status, ok: false, json: async () => ({}) }),
      fetchImpl: async () => { throw new Error('unexpected_session_request'); },
    });
    const restore = context.activeSyncAccount;
    const { state, send } = prepareController(context, chrome);
    context.activeSyncAccount = restore;
    await storage.local.set({ 'auto-mark': true, 'sync-account': { id: 18 } });
    await storage.session.set({ 'popup-session-info-v1': { user: { id: 18 }, fetchedAt: Date.now() } });
    await storage.local.set({ 'resume-bulk': { userId: 18, byAnime: {
      101: { episode: 2, position_sec: 150, duration_sec: 900, voice: null, watched_at: new Date().toISOString() },
    } } });
    const { localWriteRevision } = (await context.handlePopupRequest({ type: 'popup-runtime-info' })).payload;
    const result = await send({ type: 'popup-watch-history', tabId: 71, expectedRevision: localWriteRevision, refresh: true });
    assert.equal(result.status, status);
    assert.equal(result.payload?.cachedResumeProgress?.position_sec, status === 503 ? 150 : undefined);
    const saved = await storage.session.get('popup-session-info-v1');
    assert.equal(saved['popup-session-info-v1']?.user.id, status === 503 ? 18 : undefined);
    const hints = [];
    chrome.tabs.sendMessage = async (_id, message) => {
      if (message.type === 'anireko-detector-status') return { ok: true, documentUrl: state.pageUrl,
        documentToken: state.navigationToken, resumeRoute: 0 };
      hints.push(message);
    };
    await context.maybeSendResumeHint(71, state, context.captureLocalWrite());
    assert.equal(hints.some(message => message.type === 'anireko-resume-hint'), status === 503);
  }
});

test('a late history denial cannot retire a renewed session for the same account', async () => {
  let entered, finish;
  const started = new Promise(resolve => { entered = resolve; });
  const held = new Promise(resolve => { finish = resolve; });
  const { context, storage, chrome } = loadServiceWorker({
    historyFetchImpl: async () => { entered(); await held; return { status: 401, ok: false, json: async () => ({}) }; },
    fetchImpl: async () => { throw new Error('unexpected_session_request'); },
  });
  const restore = context.activeSyncAccount;
  const { send } = prepareController(context, chrome);
  context.activeSyncAccount = restore;
  await storage.local.set({ 'auto-mark': true, 'sync-account': { id: 18 } });
  await storage.session.set({ 'popup-session-info-v1': { user: { id: 18 }, fetchedAt: Date.now() } });
  const { localWriteRevision } = (await context.handlePopupRequest({ type: 'popup-runtime-info' })).payload;
  const pending = send({ type: 'popup-watch-history', tabId: 71, expectedRevision: localWriteRevision, refresh: true });
  await started;
  const renewed = { ok: true, payload: { success: true, user: { id: 18 } } };
  context.noteSessionIdentity(renewed);
  finish();
  assert.equal((await pending).status, 503);
  assert.equal(await context.currentSessionInfo(), renewed);
  assert.equal((await storage.session.get('popup-session-info-v1'))['popup-session-info-v1'].user.id, 18);
});

test('journal history denial retires restored authorization without releasing acknowledged progress', async () => {
  const calls = [];
  const snapshot = controllerSnapshot(true);
  const subject = loadServiceWorker({ historyFetchImpl: async (_url, options) => {
    calls.push(options.method ?? 'GET');
    if (options.method === 'POST') return { ok: true, status: 200, json: async () => ({
      history_id: controllerHistoryId, anime_id: 101, foreground: snapshot.foreground, state: snapshot.start_state,
    }) };
    return { ok: false, status: 401, json: async () => ({}) };
  } });
  const { context, storage, chrome } = subject;
  const restore = context.activeSyncAccount;
  const { state, send } = prepareController(context, chrome);
  const commandId = await admitAcknowledgedControllerProgress(context);
  const journalKey = 'watch-command-pending-v1';
  const original = JSON.parse(JSON.stringify((await storage.local.get(journalKey))[journalKey]));
  assert.equal(original.acknowledged, true);
  assert.equal(original.request.command_id, commandId);
  context.activeSyncAccount = restore;
  await storage.local.set({ 'auto-mark': true, 'sync-account': { id: 18 },
    'resume-bulk': { userId: 18, byAnime: { 101: { episode: 2, position_sec: 150,
      duration_sec: 900, voice: null, watched_at: new Date().toISOString() } } },
  });
  await storage.session.set({ 'popup-session-info-v1': { user: { id: 18 }, fetchedAt: Date.now() } });
  const revision = context.captureLocalWrite().revision;
  const result = await send({ type: 'popup-watch-history', tabId: 71, expectedRevision: revision, refresh: true });
  assert.equal(result.status, 401);
  assert.equal(result.payload?.cachedResumeProgress, undefined);
  assert.equal((await storage.session.get('popup-session-info-v1'))['popup-session-info-v1'], undefined);
  assert.deepEqual(JSON.parse(JSON.stringify((await storage.local.get(journalKey))[journalKey])), original);
  assert.deepEqual(calls, ['POST', 'GET']);
  const hints = [];
  chrome.tabs.sendMessage = async (_id, message) => { hints.push(message); };
  await context.maybeSendResumeHint(71, state, context.captureLocalWrite());
  assert.equal(hints.some(message => message.type === 'anireko-resume-hint'), false);
});

test('authorization denial on a direct history alias also retires the captured session', async () => {
  const first = repairSnapshot([repairRow(101, 101, 1)], true);
  const urls = [];
  const subject = loadServiceWorker({ historyFetchImpl: async url => {
    urls.push(new URL(url));
    return urls.length === 1 ? { ok: true, status: 200, json: async () => first }
      : { ok: false, status: 403, json: async () => ({}) };
  } });
  const { context, storage, chrome } = subject;
  const restore = context.activeSyncAccount;
  const { send } = prepareController(context, chrome);
  context.activeSyncAccount = restore;
  await storage.local.set({ 'auto-mark': true, 'sync-account': { id: 18 } });
  await storage.session.set({ 'popup-session-info-v1': { user: { id: 18 }, fetchedAt: Date.now() } });
  const result = await send({ type: 'popup-watch-history', tabId: 71,
    expectedRevision: context.captureLocalWrite().revision, refresh: true });
  assert.equal(urls.length, 2);
  assert.equal(urls[1].searchParams.has('page'), true);
  assert.equal(result.status, 403);
  assert.equal((await storage.session.get('popup-session-info-v1'))['popup-session-info-v1'], undefined);
});

test('foreign hint revocation checks tabs restored while session storage is pending', async () => {
  const { context, storage, chrome } = loadServiceWorker({});
  const messages = [];
  chrome.tabs.sendMessage = async (id, message) => { messages.push([id, message.documentToken]); };
  const old = token => ({ resumeAtOpen: { userId: 18, navigationToken: token } });
  const active = { resumeAtOpen: { userId: 19, navigationToken: 'new-document' } };
  const get = storage.session.get.bind(storage.session);
  let release;
  storage.session.get = keys => keys === null ? new Promise(resolve => { release = resolve; }) : get(keys);
  context.noteSessionIdentity({ ok: true, payload: { success: true, user: { id: 19 } } });
  const tabs = vm.runInContext('stateByTab', context);
  tabs[31] = old('restored-document');
  tabs[32] = active;
  release({ 'tab:31': old('restored-document'), 'tab:32': old('old-document') });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(tabs[31].resumeAtOpen, undefined);
  assert.equal(tabs[32], active);
  assert.equal(active.resumeAtOpen.userId, 19);
  assert.deepEqual(messages, [[31, 'restored-document'], [32, 'old-document']]);
});

test('history denial makes the next popup session read discover the replacement immediately', async () => {
  let sessionReads = 0;
  const { context, storage, chrome } = loadServiceWorker({
    historyFetchImpl: async () => ({ status: 401, ok: false, json: async () => ({}) }),
    fetchImpl: async url => {
      assert.match(url, /session-info\.php/);
      sessionReads++;
      return { status: 200, ok: true, json: async () => ({ success: true, user: { id: 19, name: 'Replacement' } }) };
    },
  });
  const active = context.activeSyncAccount;
  const { send } = prepareController(context, chrome);
  context.activeSyncAccount = active;
  await storage.local.set({ 'auto-mark': true, 'sync-account': { id: 18 } });
  await storage.session.set({ 'popup-session-info-v1': { user: { id: 18 }, fetchedAt: Date.now() } });
  const initial = await send({ type: 'popup-runtime-info' });
  assert.equal((await send({ type: 'popup-watch-history', tabId: 71,
    expectedRevision: initial.payload.localWriteRevision, refresh: true })).status, 401);
  assert.equal(sessionReads, 0);
  const reopened = await send({ type: 'popup-session-info' });
  assert.equal(reopened.payload?.user?.id, 19);
  assert.equal(sessionReads, 1);
  assert.notEqual(reopened.payload.localWriteRevision, initial.payload.localWriteRevision);
});

test('persisted foreign hint scrub cannot overwrite a tab write during its read', async () => {
  const { context, storage } = loadServiceWorker({});
  const key = 'tab:31';
  const old = { navigationToken: 'old', resumeAtOpen: { userId: 18, navigationToken: 'old' } };
  const newer = { navigationToken: 'new', resumeAtOpen: { userId: 19, navigationToken: 'new' } };
  await storage.session.set({ [key]: old });
  const get = storage.session.get.bind(storage.session);
  let held = false, release, begin;
  const started = new Promise(resolve => { begin = resolve; });
  storage.session.get = async keys => {
    const data = structuredClone(await get(keys));
    if (keys !== key || held) return data;
    held = true;
    return new Promise(resolve => {
      release = () => resolve(data);
      begin();
    });
  };
  context.noteSessionIdentity({ ok: true, payload: { success: true, user: { id: 19 } } });
  await started;
  await context.setSession(context.captureLocalWrite(), { [key]: newer });
  release();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual((await get(key))[key], newer);
});

test('a late tab writer cannot restore foreign resume after the first observed identity', async () => {
  const { context, storage } = loadServiceWorker({});
  const key = 'tab:31';
  const state = { navigationToken: 'doc', resumeAtOpen: { userId: 18, navigationToken: 'doc' } };
  await storage.session.set({ [key]: structuredClone(state) });
  const heldState = structuredClone(state);
  const oldBinding = context.captureLocalWrite();
  context.noteSessionIdentity({ ok: true, payload: { success: true, user: { id: 19 } } });
  await new Promise(resolve => setImmediate(resolve));
  heldState.player = { episode: 3 };
  await context.setSession(oldBinding, { [key]: heldState });
  const saved = (await storage.session.get(key))[key];
  assert.equal(saved.player.episode, 3);
  assert.equal(saved.resumeAtOpen, undefined);
});

test('episode signals cannot relabel a route-bound iframe sample', () => {
  const { context } = loadServiceWorker({});
  const player = { player: 'html5', frameUrl: 'https://player.test/watch?episode=10',
    documentId: 'native-player', frameVisible: true, locallyVisible: true,
    playbackStarted: true, playing: true, currentTime: 42, duration: 310,
    episode: 10, frameRouteEpisode: true, observedAt: Date.now() };
  const state = { player, players: { active: player } };
  const signals = [
    { topFrame: true, sourceKind: 'player-message', sourceFrameUrl: 'https://player.test/watch?episode=5' },
    { topFrame: false, sourceKind: 'document-event', documentId: 'native-player' },
  ];
  for (const signal of signals) {
    assert.equal(context.applyEpisodeSignal(state, { ...signal, episode: 5, authoritative: true }), true);
    assert.equal(player.episode, 10);
    assert.equal(player.currentTime, 42);
  }
  player.frameRouteEpisode = false;
  assert.equal(context.applyEpisodeSignal(state, { ...signals[1], episode: 11, authoritative: true }), true);
  assert.equal(player.episode, 11);
});

test('a route-bound iframe is selected over playable state from its retired document', () => {
  const { context } = loadServiceWorker({});
  const old = { frameId: 7, documentId: 'old', locallyVisible: true,
    playbackStarted: true, playing: true, currentTime: 280, duration: 310, episode: 5, observedAt: Date.now() - 10 };
  const pending = { frameId: 7, documentId: 'current', locallyVisible: true, frameVisible: true,
    playbackStarted: false, playing: false, currentTime: null, duration: null, episode: 10,
    frameRouteEpisode: true, frameRoutePending: true, observedAt: Date.now() };
  const other = { ...old, frameId: 8, documentId: 'other', playing: false, frameVisible: false };
  const state = { players: { old, pending, other } };
  assert.equal(context.activePlayer(state, { requireConfirmedVisibility: false }), pending);
  pending.frameVisible = null;
  assert.equal(context.activePlayer(state, { requireConfirmedVisibility: false }), old);
});
