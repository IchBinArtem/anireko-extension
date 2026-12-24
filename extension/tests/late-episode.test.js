'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');
const root = path.join(__dirname, '..');

// An embedded player whose episode button (`button.chip--episode`) can change at any time.
function embeddedPlayer() {
  let now = 1_000_000;
  let label = null;
  const sent = [];
  const handlers = new Map();
  const box = () => ({ width: 800, height: 450 });
  const video = { tagName: 'VIDEO', isConnected: true, id: '', src: 'https://cdn.example/a.mp4',
    currentSrc: 'https://cdn.example/a.mp4', srcObject: null, readyState: 4, currentTime: 0, duration: 1000,
    paused: true, ended: false, seeking: false, muted: false, volume: 1, playbackRate: 1, hidden: false,
    parentNode: null, closest: () => null, getBoundingClientRect: box,
    addEventListener(type, fn) { handlers.set(type, [...(handlers.get(type) || []), fn]); } };
  const document = { documentElement: {}, title: '', readyState: 'complete', hasFocus: () => true,
    addEventListener() {}, removeEventListener() {},
    querySelectorAll(selector) {
      if (selector === 'video') return [video];
      if (selector.startsWith('button.chip--episode')) {
        return label === null ? [] : [{ textContent: label, hidden: false, getBoundingClientRect: box }];
      }
      return [];
    },
    querySelector: selector => (selector === 'video' ? video : null) };
  const windowHandlers = new Map();
  const window = { top: {}, removeEventListener() {},
    addEventListener(type, fn) { windowHandlers.set(type, [...(windowHandlers.get(type) || []), fn]); } };
  class Clock extends Date { static now() { return now; } }
  const context = vm.createContext({ document, window, location: new URL('https://player.example/embed'), crypto: {},
    Date: Clock, performance: { timeOrigin: 0, now: () => now }, URL,
    chrome: { i18n: { getMessage: key => key }, runtime: { id: 'extension', onMessage: { addListener() {} },
      sendMessage(message) { sent.push(message); return Promise.resolve(); } } },
    getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
    MutationObserver: class { observe() {} disconnect() {} }, Element: class {}, Node: { ELEMENT_NODE: 1 },
    setTimeout() {}, clearTimeout() {}, setInterval: () => 1, clearInterval() {}, requestAnimationFrame() {},
    queueMicrotask(fn) { fn(); } });
  for (const file of ['lib/recognition.js', 'lib/progress.js', 'content/media-detector.js']) {
    vm.runInContext(fs.readFileSync(path.join(root, file), 'utf8'), context, { filename: file });
  }
  const emit = type => { for (const fn of handlers.get(type) || []) fn({ isTrusted: true, type }); };
  const player = {
    chip(value) { label = value === null ? null : `Серия ${value}`; },
    // Real players tick about four times a second.
    watch(seconds) {
      for (let tick = 0; tick < seconds * 4; tick += 1) {
        now += 250;
        video.currentTime += 0.25 * video.playbackRate;
        emit('timeupdate');
      }
    },
    rate(value, announce = true) { video.playbackRate = value; if (announce) emit('ratechange'); },
    // Playback whose tick has not been delivered yet.
    drift(seconds) { now += seconds * 1000; video.currentTime += seconds * video.playbackRate; },
    play() { video.paused = false; emit('play'); },
    pause() { video.paused = true; emit('pause'); },
    end() { video.paused = true; video.ended = true; emit('ended'); },
    wait(seconds) { now += seconds * 1000; },
    // Buffering: time passes and ticks may repeat, but the picture stands still.
    stall(seconds) { for (let tick = 0; tick < seconds * 4; tick += 1) { now += 250; emit('timeupdate'); } },
    reload() { emit('emptied'); emit('loadedmetadata'); },
    seek(to, during = () => {}) {
      video.seeking = true; video.currentTime = to; emit('seeking'); during();
      video.seeking = false; emit('seeked');
    },
    leave() { for (const fn of windowHandlers.get('pagehide') || []) fn(); },
    reports: () => sent.filter(message => message.type === 'player-progress'),
    last: () => { const report = player.reports().at(-1); return [report.episode, Math.round(report.currentTime)]; },
    positionsOf: episode => player.reports().filter(report => report.episode === episode).map(report => report.currentTime),
    lastReport: () => player.reports().at(-1),
  };
  return player;
}

function unknownAt20() {
  const player = embeddedPlayer();
  player.play();
  player.watch(20);
  assert.equal(player.last()[0], null);
  return player;
}

test('an episode button that appears during playback is accepted without a seek', () => {
  const player = unknownAt20();
  player.chip(5);
  player.watch(12);
  assert.equal(player.last()[0], 5);
  player.watch(60);
  player.pause();
  assert.deepEqual(player.last(), [5, 92]);
});

test('an episode button that appears on pause is accepted after playback continues', () => {
  const player = unknownAt20();
  player.pause();
  player.chip(5);
  player.wait(60);
  player.play();
  assert.deepEqual(player.last(), [null, 20]);
  player.watch(12);
  player.pause();
  assert.deepEqual(player.last(), [5, 32]);
});

test('nothing is reported until the late episode is confirmed by steady playback', () => {
  const player = unknownAt20();
  const before = player.reports().length;
  player.chip(5);
  player.watch(3);
  player.pause();
  player.wait(60);
  player.play();
  player.watch(3);
  player.leave();
  assert.equal(player.reports().length, before, 'time spent on pause is not playback');
  player.watch(4);
  assert.deepEqual(player.last(), [5, 28]);
});

test('buffering and a late pause event do not count as playback', () => {
  for (const wait of ['stall', 'wait']) {
    const player = unknownAt20();
    player.watch(780);
    player.chip(5);
    player.watch(3);
    player[wait](20);
    player.leave();
    player.pause();
    assert.deepEqual(player.positionsOf(5), [], wait);
    player.play();
    player.watch(6);
    assert.equal(player.last()[0], 5, wait);
  }
});

test('short bursts between stalls count only for the time they play', () => {
  const player = unknownAt20();
  player.watch(765);
  player.chip(5);
  player.watch(5);
  for (let burst = 0; burst < 12; burst += 1) {
    player.wait(3);
    player.watch(0.25);
  }
  assert.deepEqual(player.positionsOf(5), []);
  player.watch(6);
  assert.equal(player.last()[0], 5);
});

test('very slow playback must also move by more than a second', () => {
  const player = unknownAt20();
  player.rate(0.125);
  player.chip(5);
  player.watch(12);
  assert.deepEqual(player.positionsOf(5), []);
  player.watch(4);
  assert.equal(player.last()[0], 5);
});

test('a speed change restarts the count, whichever event arrives first', () => {
  for (const announce of [true, false]) {
    const player = unknownAt20();
    player.watch(765);
    player.rate(2);
    player.chip(5);
    player.watch(9);
    player.wait(5);
    player.drift(0.25);
    player.rate(0.25, announce);
    player.watch(0.25);
    assert.deepEqual(player.positionsOf(5), [], String(announce));
    player.watch(6);
    assert.equal(player.last()[0], 5);
  }
});

test('reloading the same media restarts the confirmation', () => {
  const player = unknownAt20();
  player.chip(5);
  player.watch(8);
  player.reload();
  player.watch(4);
  assert.deepEqual(player.positionsOf(5), []);
  player.watch(3);
  assert.equal(player.last()[0], 5);
});

test('a late episode is confirmed at any playback speed', () => {
  for (const rate of [0.25, 1, 2]) {
    const player = unknownAt20();
    player.rate(rate);
    player.chip(5);
    player.watch(12);
    assert.equal(player.last()[0], 5, String(rate));
  }
});

test('a late episode confirmed near the end can be completed', () => {
  const player = unknownAt20();
  player.watch(765);
  player.chip(5);
  player.watch(30);
  assert.equal(player.lastReport().episode, 5);
  assert.equal(player.lastReport().watched, true);
  player.end();
  assert.equal(player.lastReport().ended, true);
  assert.equal(player.lastReport().watched, true);
});

test('switching from an unknown episode never gives its position to the new one', () => {
  for (const [name, target] of [['to the start', 0], ['to a saved position', 120]]) {
    const player = unknownAt20();
    player.watch(400);
    player.chip(5);
    player.watch(2);
    player.seek(target);
    player.watch(12);
    assert.equal(player.last()[0], 5, name);
    assert.ok(player.positionsOf(5).every(position => position < 200), name);
  }
});

test('a number that appears during a seek recovers after steady playback', () => {
  const player = unknownAt20();
  player.seek(300, () => player.chip(5));
  player.watch(12);
  assert.equal(player.last()[0], 5);
});

test('a number that keeps changing or disappears is not accepted', () => {
  const player = unknownAt20();
  for (const chip of [5, 6, 7, null, 8, null]) {
    player.chip(chip);
    player.watch(4);
  }
  assert.ok(player.reports().every(report => report.episode === null));
  const before = player.lastReport().currentTime;
  player.watch(6);
  assert.ok(player.lastReport().currentTime > before, 'reports continue once the number is gone');
});

test('a known episode still needs a seek before its button change is trusted', () => {
  const player = embeddedPlayer();
  player.chip(3);
  player.play();
  player.watch(20);
  assert.equal(player.last()[0], 3);
  player.chip(5);
  player.watch(30);
  player.pause();
  assert.deepEqual(player.positionsOf(5), []);
  player.seek(0);
  player.play();
  player.watch(12);
  assert.equal(player.last()[0], 5);
});
