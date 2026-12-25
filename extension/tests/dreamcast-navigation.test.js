'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');
const root = path.join(__dirname, '..');
const base = 'https://dreamerscast.com/home/release/621-test';

function sensor(hasNavigation = true, { pageUrl = base, title = '', heading = '', playerWidth = 800, initialKodik = false, neutralChild = false, parserStartup = false } = {}) {
  const listeners = new Map(), navigation = new Map(), windowListeners = new Map(), sent = [];
  const frameListeners = new Map();
  const frame = {
    tagName: 'IFRAME', src: 'https://player.example/embed', contentWindow: {},
    contentDocument: { URL: initialKodik ? 'about:blank' : 'https://player.example/embed' },
    closest: selector => initialKodik && selector === '#player_kodik' ? frame : null,
    getRootNode: () => document,
    addEventListener(type, fn) { frameListeners.set(type, fn); },
    getBoundingClientRect: () => ({width:playerWidth,height:450}),
  };
  let label = 'Серия 1';
  const video = {tagName:'VIDEO', isConnected:true, src:'blob:one', currentSrc:'blob:one', readyState:4,
    currentTime:20, duration:1000, paused:false, ended:false, seeking:false, muted:false, volume:1,
    playbackRate:1, hidden:false, closest:() => ({}), getBoundingClientRect:() => ({width:800,height:450}), addEventListener() {}};
  let hints = 0, dismissedHints = 0, focused = true, now = 0;
  const timers = new Map();
  let frameInserted = !parserStartup;
  const deferredStart = [];
  const document = {documentElement:{ append() { hints++; } }, hasFocus: () => focused, title, readyState:parserStartup ? 'loading' : 'complete',
    createElement() {
      return { setAttribute() {}, append() {}, attachShadow: () => ({ append() {} }), addEventListener() {}, removeEventListener() {}, remove() { dismissedHints++; } };
    },
    removeEventListener() {},
    addEventListener(type, fn) { const list = listeners.get(type) || []; list.push(fn); listeners.set(type,list); },
    querySelectorAll(selector) { if (selector === 'main h1, article h1' && heading) return [{ textContent: heading, closest: () => null }];
      if (selector === 'iframe' || selector === 'video, iframe') return frameInserted ? [frame] : [];
      if (selector === '#player video' || selector === 'video') return neutralChild ? [] : [video];
      if (selector === '#player .pjs-player-active-pl') return [{textContent:label}]; return []; },
    querySelector(selector) {
      if (selector === 'iframe') return frameInserted ? frame : null;
      if (neutralChild) return null;
      if (selector.startsWith('video, iframe,')) return frame;
      return selector === '#player video' || selector === 'video' ? video : null;
    }};
  const window = {addEventListener(type, fn) { windowListeners.set(type, fn); }, removeEventListener(type) { windowListeners.delete(type); }};
  if (hasNavigation) window.navigation={addEventListener(type, fn) { navigation.set(type,fn); }};
  window.top = neutralChild ? {} : window;
  let intervalStarts = 0;
  const context = vm.createContext({document,window,location:new URL(pageUrl), crypto: {}, performance: {timeOrigin: Date.now(), now: () => now},
    chrome:{i18n:{getMessage: key => key},runtime:{id:'extension',
      onMessage:{addListener(fn) { windowListeners.set('extension-message', fn); }},
      sendMessage(message) { sent.push(message); return Promise.resolve(); }}},
    getComputedStyle:() => ({display:'block',visibility:'visible',opacity:'1'}),
    MutationObserver:class {observe() {} disconnect() {}}, Element:class {}, Node:{ELEMENT_NODE:1},
    setTimeout(fn, delay) { if (parserStartup) deferredStart.push(fn); timers.set(fn, delay); return fn; },
    clearTimeout(fn) { timers.delete(fn); }, requestAnimationFrame() {},
    setInterval() {return ++intervalStarts;}, clearInterval() {}, queueMicrotask(fn) {fn();}, URL});
  for (const file of ['lib/recognition.js','lib/progress.js','content/media-detector.js'])
    vm.runInContext(fs.readFileSync(path.join(root,file),'utf8'),context,{filename:file});
  return {sent, video, frame, get intervalStarts() { return intervalStarts; }, setLabel(value) {label=value;},
    focus(value, elapsed = 0) {
      now += elapsed;
      focused = value;
      windowListeners.get(value ? 'focus' : 'blur')?.();
      return hints;
    },
    play(muted, duration = 30) { for (const fn of listeners.get('play') || []) fn({ target: { muted, duration } }); },
    timerDelays() { return [...timers.values()]; },
    captureHint(accountBacked = false, userId) {
      let status;
      windowListeners.get('extension-message')({ type: 'anireko-detector-status' }, null, value => { status = value; });
      const { documentToken, resumeRoute } = status || sent.find(message => message.documentToken);
      return () => {
        windowListeners.get('extension-message')({ type: 'anireko-resume-hint',
          documentToken, resumeRoute, position: 300, accountBacked, userId });
        return hints;
      };
    },
    showHint(accountBacked = false) { return this.captureHint(accountBacked)(); },
    dismissHint(userId) {
      const { documentToken } = sent.find(message => message.documentToken);
      windowListeners.get('extension-message')({ type: 'anireko-dismiss-resume-hint', documentToken, userId });
      return dismissedHints;
    },
    relay(origin, episode, type = 'episodeChange') {
      windowListeners.get('message')({ origin, source: frame.contentWindow, data: { type, episode } });
    },
    kodik(episode, origin = 'https://player.example') {
      frame.closest = selector => selector === '#player_kodik' ? frame : null;
      windowListeners.get('message')?.({ origin, source: frame.contentWindow,
        data: { key: 'kodik_player_current_episode', value: { episode } } });
    },
    frameEpisode() {
      return sent.filter(message => message.type === 'frame-visibility').at(-1)?.frames[0]?.episode ?? null;
    },
    insertOpaqueFrame() { frameInserted = true; frame.contentDocument = null; },
    finishParsing() {
      document.readyState = 'interactive';
      for (const listener of listeners.get('DOMContentLoaded') || []) listener();
      deferredStart.shift()?.();
    },
    reloadFrame() {
      for (const listener of listeners.get('load') || []) listener({ target: frame });
      frameListeners.get('load')?.();
    },
    episode(value) { for (const fn of listeners.get('anireko-dreamcast-prototype') || []) fn({detail:JSON.stringify({episode:value})}); },
    navigate(url) {context.location=new URL(url); if (hasNavigation) navigation.get('currententrychange')({isTrusted:true});
      else windowListeners.get('popstate')();},
    last() {return sent.filter(m => m.type === 'player-progress').at(-1);}};
}

test('a same-document load preserves an explicit iframe episode, but a new document starts fresh', () => {
  const f = sensor();
  const episodes = () => f.sent.filter((message) => message.sourceKind === 'player-message').map(message => message.episode);
  f.relay('https://player.example', 6);
  f.reloadFrame();
  f.relay('https://player.example', undefined, 'nextEpisode');
  f.frame.contentDocument = { URL: f.frame.src };
  f.relay('https://player.example', undefined, 'nextEpisode');
  f.relay('https://player.example', 2);
  f.relay('https://player.example', undefined, 'nextEpisode');
  assert.deepEqual(episodes(), [6, 7, 2, 3]);
});

test('opaque iframe messages can set an absolute episode but cannot reuse an unverified baseline', () => {
  const f = sensor();
  f.frame.contentDocument = null;
  f.relay('https://player.example', 6);
  f.relay('https://player.example', undefined, 'nextEpisode');
  assert.deepEqual(f.sent.filter(message => message.sourceKind === 'player-message').map(message => message.episode), [6]);
});

test('a silent preview keeps the resume hint available, playback with sound does not', () => {
  const preview = sensor();
  preview.play(true);
  assert.equal(preview.showHint(), 1);
  const beforeAd = preview.timerDelays();
  preview.play(true);
  assert.deepEqual(preview.timerDelays(), beforeAd, 'a silent ad does not dismiss a hint on screen');
  const episode = sensor();
  episode.play(false);
  assert.equal(episode.showHint(), 0);
  const mutedEpisode = sensor();
  mutedEpisode.play(true, 1400);
  assert.equal(mutedEpisode.showHint(), 0);
});

test('an overdue timer cannot flash a resume hint on refocus', () => {
  const f = sensor();
  assert.equal(f.showHint(), 1);
  f.focus(false, 8500);
  assert.equal(f.focus(true), 1);
});

test('resume hint counts only focused time and cannot return after account revocation', () => {
  const f = sensor();
  f.focus(false);
  const initial = f.timerDelays();
  assert.equal(f.showHint(true), 0);
  assert.deepEqual(f.timerDelays(), initial);
  assert.equal(f.focus(true, 60000), 1);
  assert.deepEqual(f.timerDelays(), [...initial, 8000]);
  f.focus(false, 2500);
  assert.deepEqual(f.timerDelays(), initial);
  assert.equal(f.focus(true, 60000), 2);
  assert.deepEqual(f.timerDelays(), [...initial, 5500]);
  f.focus(false);
  f.dismissHint();
  assert.equal(f.focus(true), 2);
  assert.deepEqual(f.timerDelays(), initial);
});

test('resume hints reset on SPA navigation and stay suppressed after a hash-only change', async () => {
  const f = sensor();
  assert.equal(await f.showHint(), 1);
  f.navigate(`${base}#chapter`);
  assert.equal(await f.showHint(), 1);
  f.navigate(`${base}?episode=2`);
  assert.equal(await f.showHint(), 2);
});

test('account transition removes an account hint but keeps a browser-only hint', async () => {
  const account = sensor();
  assert.equal(await account.showHint(true), 1);
  assert.equal(account.dismissHint(), 1);
  const local = sensor();
  assert.equal(await local.showHint(), 1);
  assert.equal(local.dismissHint(), 0);
});

test('a generic episode URL with a small iframe does not start frame polling', () => {
  const unrelated = sensor(true, {
    pageUrl: 'https://news.example/episode-9',
    title: 'Local news',
    playerWidth: 180,
  });
  assert.equal(unrelated.intervalStarts, 0);
  const anime = sensor(true, {
    pageUrl: 'https://example.test/release',
    title: 'Streaming service',
    heading: 'Anime Title',
  });
  assert.equal(anime.intervalStarts, 1);
});

test('non-Kodik relay checks the frame origin and document without changing the top episode', () => {
  const f = sensor();
  f.episode(1);
  const relays = () => f.sent.filter((message) => message.sourceKind === 'player-message');
  f.relay('https://other.example', 5);
  assert.equal(relays().length, 0);
  f.frame.contentDocument = { URL: 'https://player.example/other' };
  f.relay('https://player.example', 5);
  assert.equal(relays().length, 0);
  f.frame.contentDocument = { URL: f.frame.src };
  f.relay('https://player.example', 5);
  assert.equal(relays().at(-1)?.episode, 5);
  f.navigate(`${base}#chapter`);
  assert.equal(f.last().episode, 1);
});

test('isolated detector preserves valid proof only across fragment navigation', () => {
  const f=sensor(); f.episode(1); assert.equal(f.last().episode,1);
  f.navigate(`${base}#chapter`);
  assert.equal(f.last().episode,1); assert.equal(f.last().documentUrl,`${base}#chapter`);
  assert.equal(f.last().frameUrl,`${base}#chapter`);
  f.setLabel('Серия 2'); f.navigate(`${base}#next`);
  assert.equal(f.last().episode,null, 'changed selected episode cannot reuse the old proof');
});

for (const target of [`${base}?other=1`, 'https://dreamerscast.com/home/release/622-other', 'https://dreamerscast.com/other']) {
  test(`isolated detector latches departure and return: ${target}`, () => {
    const f=sensor(); f.episode(1); f.navigate(target); f.episode(1);
    assert.equal(f.last().episode,null); f.navigate(base);
    f.video.src=f.video.currentSrc='blob:two'; f.setLabel('Серия 2'); f.episode(2);
    assert.equal(f.last().episode,null);
  });
}

function mainObserver(hasNavigation = true) {
  const docEvents=new Map(), nav=new Map(), dashEvents=new Map(), episodes=[];
  const video={tagName:'VIDEO',isConnected:true,readyState:0,src:'',currentSrc:''};
  const label={textContent:''}; let info, manifest, id, notify;
  const active={getIsActive:()=>true,getStreamInfo:()=>info};
  const dash={on:(name,fn)=>dashEvents.set(name,fn),getVideoElement:()=>video,
    getActiveStream:()=>active,getDashAdapter:()=>({getMpd:()=>({manifest})})};
  const window={pjs:{api:name=>({dash,playlist_id:id,playlist_title:label.textContent})[name]},
    addEventListener:(name,fn)=>nav.set(name,fn)};
  if (hasNavigation) window.navigation={addEventListener:(name,fn)=>nav.set(name,fn)};
  const document={documentElement:{},querySelectorAll:selector=>selector==='#player video'?[video]:[label],
    addEventListener:(name,fn)=>docEvents.set(name,fn),dispatchEvent:event=>episodes.push(JSON.parse(event.detail).episode)};
  const context=vm.createContext({URL,window,document,location:new URL(base),
    CustomEvent:class {constructor(type,{detail}) {this.type=type;this.detail=detail;}},
    MutationObserver:class {constructor(fn) {notify=fn;} observe() {}}});
  vm.runInContext(fs.readFileSync(path.join(root,'content/dreamcast-main.js'),'utf8'),context); notify([]);
  const event=type=>docEvents.get(type)({type,isTrusted:true,target:video});
  return {episodes, navigate(url) {context.location=new URL(url);nav.get(hasNavigation ? 'currententrychange' : 'popstate')();},
    activate(episode, ready=true) {
      event('loadstart'); const key=episode===1?'447e7ded-abcd-4173-a2f4-f234567890ab':'cf82a881-7359-43c2-a091-d0f639df926a';
      const loadedTime=new Date(episode); info={manifestInfo:{loadedTime}};
      manifest={loadedTime,url:`https://fixture.invalid/${key}/manifest.mpd`}; id=`playlist_${key}`;
      label.textContent=`Серия ${episode}`; video.src=video.currentSrc=`blob:${key}`;
      dashEvents.get('streamActivated')({streamInfo:info});
      if (ready) {video.readyState=2;event('loadeddata');}
    }, last() {return episodes.at(-1);}};
}

test('MAIN keeps the media proof on fragment and requires a new activation for another episode', () => {
  const f=mainObserver(); f.activate(1); assert.equal(f.last(),1);
  f.navigate(`${base}#chapter`); assert.equal(f.last(),1);
  f.activate(2,false); assert.equal(f.last(),null);
  f.activate(2,true); assert.equal(f.last(),2);
});
for (const target of [`${base}?other=1`, 'https://dreamerscast.com/home/release/622-other']) {
  test(`MAIN latches departure and late activations: ${target}`, () => {
    const f=mainObserver(); f.activate(1); f.navigate(target); assert.equal(f.last(),null);
    f.activate(2); assert.equal(f.last(),null); f.navigate(base); f.activate(2); assert.equal(f.last(),null);
  });
}

test('without Navigation API the original full-URL guard and detector reset remain in effect', () => {
  const main=mainObserver(false), isolated=sensor(false);
  main.activate(1); isolated.episode(1);
  assert.equal(main.last(),1); assert.equal(isolated.last().episode,1);
  main.navigate(`${base}#chapter`); isolated.navigate(`${base}#chapter`);
  assert.equal(main.last(),null); assert.equal(isolated.last().episode,null);
  main.navigate(`${base}?other=1`); isolated.navigate(`${base}?other=1`);
  main.activate(2); assert.equal(main.last(),null); assert.equal(isolated.last().episode,null);
  main.navigate('https://dreamerscast.com/home/release/622-other');
  isolated.navigate('https://dreamerscast.com/home/release/622-other');
  main.activate(2); assert.equal(main.last(),null); assert.equal(isolated.last().episode,null);
  main.navigate(base); isolated.navigate(base);
  main.activate(2); isolated.video.src=isolated.video.currentSrc='blob:two';
  isolated.setLabel('Серия 2'); isolated.episode(2);
  assert.equal(main.last(),2); assert.equal(isolated.last().episode,2);
});

function receiptFixture() {
  const listeners=new Map(), sent=[]; let selected='Серия 1', playerVideos=[];
  function video(src, inside) {
    const handlers=new Map();
    return {tagName:'VIDEO',isConnected:true,src,currentSrc:src,readyState:4,currentTime:100,duration:1000,
      paused:false,ended:false,seeking:false,muted:false,volume:1,playbackRate:1,hidden:false,inside,
      closest(selector) {return selector==='#player' && this.isConnected && this.inside ? {} : null;},
      getBoundingClientRect() {return {width:800,height:450};},
      addEventListener(type,fn) {handlers.set(type,fn);}, emit(type) {assert.ok(handlers.has(type));handlers.get(type)();}};
  }
  const old=video('blob:old',true), next=video('blob:new',false), other=video('blob:other',false); playerVideos=[old];
  const document={documentElement:{},title:'',readyState:'complete',
    addEventListener(type,fn) {const list=listeners.get(type)||[];list.push(fn);listeners.set(type,list);},
    querySelectorAll(selector) {if(selector==='#player video') return playerVideos;
      if(selector==='video') return [old,next,other];
      if(selector==='#player .pjs-player-active-pl') return [{textContent:selected}];return [];},
    querySelector(selector) {return selector==='#player video' ? playerVideos[0] || null : selector==='video' ? old : null;}};
  const window={addEventListener(){},navigation:{addEventListener(){}}};window.top=window;
  const context=vm.createContext({document,window,location:new URL(base),
    chrome:{runtime:{id:'extension',onMessage:{addListener(){}},sendMessage(m){sent.push(m);return Promise.resolve();}}},
    getComputedStyle:()=>({display:'block',visibility:'visible',opacity:'1'}),
    MutationObserver:class {observe(){} disconnect(){}},Element:class{},Node:{ELEMENT_NODE:1},
    setTimeout(){},clearTimeout(){},setInterval(){return 1;},clearInterval(){},queueMicrotask(){},URL});
  for(const file of ['lib/recognition.js','lib/progress.js','content/media-detector.js'])
    vm.runInContext(fs.readFileSync(path.join(root,file),'utf8'),context,{filename:file});
  const source=fs.readFileSync(path.join(root,'service-worker.js'),'utf8');
  const start=source.indexOf('function captureDreamCastReceipt('), end=source.indexOf('chrome.runtime.onMessage.addListener(',start);
  assert.ok(start>=0 && end>start);
  const worker=vm.createContext({URL});
  vm.runInContext("const latestDreamCastReceiptByTab=new Map(),latestTopDocumentByTab=new Map(),stateByTab={}; function isDreamCastReleaseUrl(v){try {const u=new URL(v);return u.hostname==='dreamerscast.com' && /^\\/home\\/release\\/\\d+-[^/]+\\/?$/u.test(u.pathname);}catch{return false;}}\n"+source.slice(start,end),worker);
  const sender={tab:{id:7}}, scope={topFrame:true,documentId:'top',documentToken:null,documentUrl:base};
  let consumed=0;
  return {old,next,other,sent,
    player(videos, label) {playerVideos=videos;selected=label;},
    proof(episode) {for(const fn of listeners.get('anireko-dreamcast-prototype')||[])fn({detail:JSON.stringify({episode})});},
    messages() {return sent.filter(m=>m.type==='player-progress');},
    accept() {const messages=this.messages();for(;consumed<messages.length;consumed++) {const m=messages[consumed];scope.documentToken=m.documentToken;assert.equal(worker.captureDreamCastReceipt(m,sender,scope),true);}return messages.at(-1);},
    current(message) {return worker.dreamCastMessageReceiptCurrent(message,sender,scope);}};
}

test('detached and unrelated video events cannot supersede a valid current receipt', () => {
  const f=receiptFixture();f.proof(1);f.accept();f.old.isConnected=false;f.next.inside=true;
  f.player([f.next],'Серия 2');f.proof(2);const valid=f.accept();assert.equal(valid.episode,2);
  const count=f.messages().length;f.old.emit('pause');f.other.emit('pause');f.accept();
  assert.equal(f.messages().length,count);assert.equal(f.current(valid),true);
  f.next.paused=true;f.next.emit('pause');const paused=f.accept();
  assert.equal(paused.episode,2);assert.equal(paused.paused,true);assert.equal(f.current(valid),false);assert.equal(f.current(paused),true);
});

for(const mode of ['missing','ambiguous','replacement']) {
  test(`lost proof invalidates the previous worker receipt once: ${mode}`, () => {
    const f=receiptFixture();f.proof(1);const valid=f.accept();assert.equal(valid.episode,1);
    if(mode==='missing') {f.old.isConnected=false;f.player([],'Серия 1');}
    if(mode==='ambiguous') {f.next.inside=true;f.player([f.old,f.next],'Серия 1');}
    if(mode==='replacement') {f.old.isConnected=false;f.next.inside=true;f.player([f.next],'Серия 2');}
    f.proof(null);const invalid=f.accept();assert.equal(invalid.episode,null);assert.equal(f.current(valid),false);assert.equal(f.current(invalid),true);
    const count=f.messages().length;f.old.emit('pause');f.accept();assert.equal(f.messages().length,count);
  });
}

test('SPA navigation removes the old account hint before a browser hint can replace it', async () => {
  const f = sensor();
  assert.equal(await f.showHint(true), 1);
  f.navigate(`${base}?episode=2`);
  assert.equal(await f.showHint(), 2);
  assert.equal(f.dismissHint(), 1);
});

test('a late hint for the previous SPA route cannot occupy the new route', async () => {
  const f = sensor();
  const delayed = f.captureHint(true, 18);
  f.navigate(`${base}?episode=2`);
  assert.equal(delayed(), 0);
  assert.equal(await f.showHint(), 1);
});

test('SPA navigation dismisses a browser hint without making it account-revocable', () => {
  const local = sensor();
  assert.equal(local.showHint(), 1);
  assert.equal(local.dismissHint(18), 0);
  local.navigate(`${base}?episode=2`);
  assert.equal(local.dismissHint(18), 1);
  assert.equal(local.showHint(), 2);
});

test('Kodik does not reuse an episode across a same-src reload', () => {
  const accessible = sensor();
  accessible.kodik(6);
  assert.equal(accessible.frameEpisode(), 6);
  accessible.reloadFrame();
  assert.equal(accessible.frameEpisode(), 6, 'a load for the already observed document preserves its signal');
  accessible.frame.contentDocument = { URL: accessible.frame.src };
  accessible.reloadFrame();
  assert.equal(accessible.frameEpisode(), null);
  accessible.kodik(8);
  assert.equal(accessible.frameEpisode(), 8);

  const opaque = sensor();
  opaque.frame.contentDocument = null;
  opaque.kodik(9);
  assert.equal(opaque.frameEpisode(), 9);
  opaque.reloadFrame();
  assert.equal(opaque.frameEpisode(), null, 'two opaque documents cannot be treated as the same document');
  opaque.kodik(10);
  assert.equal(opaque.frameEpisode(), 10);
});

test('Kodik retains an early opaque relay only across a witnessed initial load', () => {
  const f = sensor(true, { initialKodik: true });
  f.frame.contentDocument = null;
  f.kodik(6);
  assert.equal(f.frameEpisode(), 6);
  f.reloadFrame();
  assert.equal(f.frameEpisode(), 6, 'the first load follows an observed initial about:blank');
  f.reloadFrame();
  assert.equal(f.frameEpisode(), null, 'a later same-src reload has no document identity');
  f.kodik(8);
  assert.equal(f.frameEpisode(), 8);
});

test('a parser-observed opaque Kodik frame keeps its first relay and clears it on a later load', () => {
  const f = sensor(true, { parserStartup: true, pageUrl: 'https://anime.example/watch' });
  f.insertOpaqueFrame();
  f.kodik(6);
  f.reloadFrame();
  f.finishParsing();
  assert.equal(f.frameEpisode(), 6);
  f.reloadFrame();
  assert.equal(f.frameEpisode(), null);

  const alreadyLoaded = sensor(true, { parserStartup: true, pageUrl: 'https://anime.example/watch' });
  alreadyLoaded.insertOpaqueFrame();
  alreadyLoaded.reloadFrame();
  alreadyLoaded.kodik(6);
  alreadyLoaded.reloadFrame();
  alreadyLoaded.finishParsing();
  assert.equal(alreadyLoaded.frameEpisode(), null);
});

test('a neutral iframe with an existing child reports its chain at startup without polling', () => {
  const f = sensor(true, { pageUrl: 'https://example.test/wrapper', neutralChild: true });
  const visibility = f.sent.find(message => message.type === 'frame-visibility');
  assert.equal(visibility?.frames[0]?.src, f.frame.src);
  assert.equal(f.intervalStarts, 0);
});
