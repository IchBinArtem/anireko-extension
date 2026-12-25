'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');
const root = path.join(__dirname, '..');

const media = (width = 800, height = 450, style = {}, tag = 'IFRAME') => ({ tag, width, height, style });
const video = () => media(800, 450, {}, 'VIDEO');
const shadow = (children, mode = 'open') => ({ shadow: children, mode });

// A top page with an anime title. Its recognition is reported only when a player is found.
function openPage(tree, { playerShell = false, top = true } = {}) {
  let now = 1_000_000;
  let nextTimer = 0;
  let movedToFrame = false;
  const timers = new Map();
  const listeners = {};
  const counts = { walks: 0, measured: 0 };
  const closedRoots = new Map();
  function container(items) {
    const elements = items.map(item => {
      const element = { tagName: item.tag || 'DIV', src: '', id: '', hidden: false, style: item.style || {},
        shadowRoot: null, matches: () => false, closest: () => null, getRootNode: () => ({}), querySelector: () => null,
        nodeType: 1, get isConnected() { return movedToFrame || isAttached(element); },
        get ownerDocument() { return movedToFrame ? {} : document; },
        getBoundingClientRect() { counts.measured += 1; return { width: item.width || 0, height: item.height || 0 }; } };
      if (item.shadow) {
        const inner = container(item.shadow);
        if (item.mode === 'closed') closedRoots.set(element, inner);
        else element.shadowRoot = inner;
      }
      return element;
    });
    return { elements, querySelectorAll(selector) {
      if (selector === '*') { counts.walks += 1; return elements; }
      // Playback binding asks for 'video' alone; it is outside this test.
      const tags = selector === 'video' ? [] : selector.toUpperCase().split(', ');
      return elements.filter(element => tags.includes(element.tagName));
    } };
  }
  let page = container(tree);
  const innerRoot = element => closedRoots.get(element) || element.shadowRoot;
  const isAttached = (element, root = page) => root.elements.some(item => item === element
    || (innerRoot(item) && isAttached(element, innerRoot(item))));
  const document = { documentElement: {}, title: 'Фрирен 5 серия аниме', readyState: 'complete',
    addEventListener(type, listener) { (listeners[type] ||= []).push(listener); },
    querySelectorAll: selector => page.querySelectorAll(selector),
    querySelector: selector => (playerShell && selector.startsWith('#player,') ? {} : null) };
  const window = { addEventListener() {}, removeEventListener() {} };
  window.top = top ? window : {};
  const sent = [];
  let mutate;
  const location = new URL('https://site.example/frieren');
  const context = vm.createContext({ document, window, location, crypto: {}, URL,
    Date: class extends Date { static now() { return now; } },
    chrome: { i18n: { getMessage: key => key },
      dom: { openOrClosedShadowRoot: element => closedRoots.get(element) || null },
      runtime: { id: 'extension', onMessage: { addListener() {} }, sendMessage(message) { sent.push(message); return Promise.resolve(); } } },
    getComputedStyle: element => ({ display: 'block', visibility: 'visible', opacity: '1', ...element.style }),
    MutationObserver: class { constructor(callback) { mutate = callback; } observe() {} disconnect() {} },
    Element: Object, Node: { ELEMENT_NODE: 1 },
    setTimeout(run, delay) { timers.set(++nextTimer, { run, at: now + delay }); return nextTimer; },
    clearTimeout(id) { timers.delete(id); },
    setInterval(run, every) { timers.set(++nextTimer, { run, at: now + every, every }); return nextTimer; },
    clearInterval(id) { timers.delete(id); }, requestAnimationFrame() {},
    queueMicrotask(fn) { fn(); } });
  for (const file of ['lib/recognition.js', 'lib/progress.js', 'content/media-detector.js']) {
    vm.runInContext(fs.readFileSync(path.join(root, file), 'utf8'), context, { filename: file });
  }
  const recognitions = () => sent.filter(message => message.type === 'recognition').length;
  const counted = run => { counts.walks = 0; counts.measured = 0; run(); return { ...counts }; };
  return {
    get recognized() { return recognitions() > 0; },
    recognitions,
    document,
    location,
    polls: () => [...timers.values()].some(timer => timer.every),
    interactions: () => sent.filter(message => message.type === 'player-interaction').length,
    click: () => listeners.pointerdown.forEach(run => run({ type: 'pointerdown', isTrusted: true, target: { closest: () => null } })),
    input: type => counted(() => listeners[type].forEach(run => run({ type, isTrusted: true, target: null }))),
    setClock(ms) { now += ms; },
    moveToFrame() { movedToFrame = true; page = container([{}]); },
    perMutation: () => counted(() => mutate([])),
    change(next, records = []) { if (next) page = container(next); return counted(() => mutate(records)); },
    // Runs due timers in order, like a browser with a controlled clock.
    advance(ms) {
      return counted(() => {
        const end = now + ms;
        for (;;) {
          const due = [...timers].filter(([, timer]) => timer.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
          if (!due) break;
          const [id, timer] = due;
          now = Math.max(now, timer.at);
          if (timer.every) timer.at += timer.every; else timers.delete(id);
          timer.run();
        }
        now = Math.max(now, end);
      });
    },
  };
}

const hidden = media(800, 450, { display: 'none' });
const cases = [
  ['a player in the document', [{}, media()], true],
  ['a video in the document', [{}, video()], true],
  ['a video in a shadow root', [shadow([video()])], true],
  ['a small frame before the player', [media(100, 50), media()], true],
  ['the smallest accepted player', [media(240, 135)], true],
  ['a frame just below the accepted size', [media(239, 135), media(240, 134)], false],
  ['a hidden frame', [hidden], false],
  ['no media at all', [{}, {}], false],
  ['an empty page', [], false],
  ['a player in an open shadow root', [shadow([media()])], true],
  ['a player in a closed shadow root', [shadow([media()], 'closed')], true],
  ['a player in nested shadow roots', [shadow([shadow([media()], 'closed')])], true],
  ['a hidden frame in the document and a player in a shadow root', [hidden, media(100, 50), shadow([media()])], true],
  ['a shadow player among the first 4000 elements', [...Array(3999).fill({}), shadow([media()])], true],
  ['a shadow player after the first 4000 elements', [...Array(4000).fill({}), shadow([media()])], false],
  ['a document player after the first 4000 elements', [...Array(4000).fill({}), media()], true],
  ['only small and hidden frames everywhere', [media(100, 50), shadow([hidden, media(100, 50)])], false],
];

for (const [name, tree, expected] of cases) {
  test(`player lookup: ${name}`, () => {
    assert.equal(openPage(tree).recognized, expected);
  });
}

test('a visible player in the document is found without walking shadow roots', () => {
  assert.equal(openPage([{}, shadow([]), media()]).perMutation().walks, 0);
  assert.equal(openPage([{}, shadow([]), video()]).perMutation().walks, 0);
  assert.equal(openPage([{}, shadow([])], { playerShell: true }).perMutation().walks, 0);
});

// Settled rescans at 4 and 10 s look on their own; start after them.
function quietPage(tree, options) {
  const page = openPage(tree, options);
  page.advance(11_000);
  return page;
}
const frameRecord = { type: 'childList', target: {}, removedNodes: [], addedNodes: [
  { nodeType: 1, tagName: 'IFRAME', matches: selector => selector.includes('iframe'),
    querySelector: () => null, querySelectorAll: () => [] }] };

test('a changing page without a player is walked at most once per second', () => {
  const page = quietPage([{}, media(100, 50)]);
  let walks = page.change().walks;
  assert.equal(walks, 2); // one for the player, one for the separate media scan
  walks = 0;
  for (let i = 0; i < 1000; i += 1) { walks += page.advance(10).walks; walks += page.change().walks; }
  assert.ok(walks >= 18 && walks <= 20, `${walks} walks in ten seconds`);
});

test('an unchanged page is not walked by a timer', () => {
  const page = quietPage([{}]);
  assert.equal(page.advance(60_000).walks, 0);
  page.change();
  assert.equal(page.advance(60_000).walks, 0);
  page.change();
  page.advance(100);
  page.change();
  assert.equal(page.advance(60_000).walks, 1);
});

for (const [name, wrap] of [
  ['open', player => shadow([player])],
  ['closed', player => shadow([player], 'closed')],
  ['nested', player => shadow([shadow([player], 'closed')])],
]) {
  test(`a late player in ${name} shadow roots is found by the postponed walk`, () => {
    const page = quietPage([{}]);
    page.change();
    page.advance(300);
    page.change([wrap(media())]);
    page.advance(699);
    assert.equal(page.recognitions(), 0);
    page.advance(1);
    assert.equal(page.recognitions(), 1);
  });

  test(`a known player in ${name} shadow roots needs no more player walks`, () => {
    const page = quietPage([wrap(media())]);
    page.change();
    assert.equal(page.perMutation().walks, 0);
  });
}

test('a late player in the document is found at once during the pause', () => {
  const page = quietPage([{}]);
  page.change();
  page.change([{}, media()]);
  assert.equal(page.recognitions(), 1);
});

test('a removed shadow player is not trusted and its replacement is found', () => {
  const page = quietPage([shadow([media()])]);
  page.change([{}]);
  page.document.title = 'Наруто 6 серия аниме';
  page.change();
  page.advance(5000);
  assert.equal(page.recognitions(), 1);
  page.change([shadow([media()], 'closed')]);
  page.advance(1000);
  assert.equal(page.recognitions(), 2);
});

test('navigation inside the page looks for the player at once', () => {
  const page = quietPage([{}]);
  page.change();
  page.location.href = 'https://site.example/frieren-2';
  page.change([shadow([media()])]);
  assert.equal(page.recognitions(), 1);
});

test('a postponed walk does not report a page that was already left', () => {
  const page = quietPage([{}]);
  page.change();
  page.change([shadow([media()])]);
  page.location.href = 'https://site.example/frieren-2';
  page.advance(1000);
  assert.equal(page.recognitions(), 0);
  page.change();
  assert.equal(page.recognitions(), 1);
});

test('frame polling survives a player swap during the pause and stops without a player', () => {
  const page = quietPage([shadow([media()])]);
  assert.equal(page.polls(), true);
  page.change([{}]); // starts the pause
  page.change([{}], [frameRecord]);
  assert.equal(page.polls(), true);
  page.change([shadow([media()])], [frameRecord]);
  page.advance(1000);
  assert.equal(page.polls(), true);
  page.advance(1000);
  page.change([{}]);
  page.change([{}], [frameRecord]);
  page.advance(1000);
  assert.equal(page.polls(), false);
});

test('a player moved into a frame no longer belongs to this page', () => {
  const page = quietPage([shadow([media()])]);
  page.moveToFrame();
  page.document.title = 'Наруто 6 серия аниме';
  page.change();
  page.advance(5000);
  assert.equal(page.recognitions(), 1);
  assert.equal(page.polls(), false);
});

test('a change just before a late timer does not lose the polling decision', () => {
  const page = quietPage([shadow([media()])]);
  page.change([{}]);
  page.change([{}], [frameRecord]);
  page.setClock(1001); // the timer is due but has not run yet
  page.change();
  assert.equal(page.advance(1).walks, 0);
  assert.equal(page.polls(), false);
});

test('a postponed walk is skipped when another walk already saw the change', () => {
  const page = quietPage([{}]);
  page.change();
  page.change();
  assert.ok(page.input('change').walks > 0); // the user changed a form field
  assert.equal(page.advance(60_000).walks, 0);
});

test('a fresh walk without a player stops frame polling at once', () => {
  const page = quietPage([shadow([media()])]);
  page.change([{}]);
  page.change([{}], [frameRecord]);
  assert.equal(page.polls(), true); // postponed, not decided yet
  page.input('change');
  assert.equal(page.polls(), false);
});

test('a clock set back does not stop the search', () => {
  const page = quietPage([{}]);
  page.change();
  page.setClock(-3_600_000);
  page.change([shadow([media()])]);
  assert.equal(page.recognitions(), 1);
});

test('a click inside a player frame is checked at once', () => {
  const page = openPage([video(), {}], { top: false });
  page.click();
  assert.equal(page.interactions(), 1);
  const late = openPage([{}], { top: false });
  late.click(); // walks and finds nothing
  assert.equal(late.interactions(), 0);
  late.change([shadow([media()])]);
  late.click();
  assert.equal(late.interactions(), 1);
});

test('frames in the document are measured once when none of them is a player', () => {
  // A frame that is too small needs one size read and no style check.
  assert.equal(openPage(Array(100).fill(media(100, 50))).perMutation().measured, 100);
});
