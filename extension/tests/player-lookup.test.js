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
function openPage(tree, playerShell = false) {
  const counts = { walks: 0, measured: 0 };
  const closedRoots = new Map();
  function container(items) {
    const elements = items.map(item => {
      const element = { tagName: item.tag || 'DIV', src: '', id: '', hidden: false, style: item.style || {},
        shadowRoot: null, matches: () => false, closest: () => null, getRootNode: () => ({}),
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
  const page = container(tree);
  const document = { documentElement: {}, title: 'Фрирен 5 серия аниме', readyState: 'complete', addEventListener() {},
    querySelectorAll: selector => page.querySelectorAll(selector),
    querySelector: selector => (playerShell && selector.startsWith('#player,') ? {} : null) };
  const window = { addEventListener() {}, removeEventListener() {} };
  window.top = window;
  const sent = [];
  let mutate;
  const context = vm.createContext({ document, window, location: new URL('https://site.example/frieren'), crypto: {}, URL,
    Date: class extends Date { static now() { return 1_000_000; } },
    chrome: { i18n: { getMessage: key => key },
      dom: { openOrClosedShadowRoot: element => closedRoots.get(element) || null },
      runtime: { id: 'extension', onMessage: { addListener() {} }, sendMessage(message) { sent.push(message); return Promise.resolve(); } } },
    getComputedStyle: element => ({ display: 'block', visibility: 'visible', opacity: '1', ...element.style }),
    MutationObserver: class { constructor(callback) { mutate = callback; } observe() {} disconnect() {} },
    Element: class {}, Node: { ELEMENT_NODE: 1 },
    setTimeout() {}, clearTimeout() {}, setInterval: () => 1, clearInterval() {}, requestAnimationFrame() {},
    queueMicrotask(fn) { fn(); } });
  for (const file of ['lib/recognition.js', 'lib/progress.js', 'content/media-detector.js']) {
    vm.runInContext(fs.readFileSync(path.join(root, file), 'utf8'), context, { filename: file });
  }
  return {
    recognized: sent.some(message => message.type === 'recognition'),
    // The clock stands still, so the separate once-a-second shadow scan stays off.
    perMutation() { counts.walks = 0; counts.measured = 0; mutate([]); return { ...counts }; },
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
  assert.equal(openPage([{}, shadow([])], true).perMutation().walks, 0);
});

test('shadow roots are still walked when the document has no visible player', () => {
  assert.ok(openPage([{}, hidden, shadow([media()], 'closed')]).perMutation().walks > 0);
  assert.ok(openPage([{}, media(100, 50)]).perMutation().walks > 0);
});

test('frames in the document are measured once when none of them is a player', () => {
  // A frame that is too small needs one size read and no style check.
  assert.equal(openPage(Array(100).fill(media(100, 50))).perMutation().measured, 100);
});
