const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

let sessionUser = null;
const fixturePort = Number(process.env.ANIREKO_EXTENSION_FIXTURE_PORT || 4187);
if (!Number.isInteger(fixturePort) || fixturePort < 1024 || fixturePort > 65535) {
  throw new Error('invalid_extension_fixture_port');
}
let watchStatus = null;
let sessionInfoRequests = 0;
let searchRequests = 0;
const searchQueries = [];
const statusPosts = [];
const diagnosticPosts = [];
const progressPosts = [];
const progressSavedAt = new WeakMap();
let progressReadCount = 0;
let progressPostsInFlight = 0;
let maxProgressPostsInFlight = 0;
let resetGeneration = 0;
let failProgressPosts = false;
let holdTasteResponses = false;
const pendingTasteResponses = [];
const popupReadGates = Object.fromEntries(['session', 'history', 'taste'].map(kind =>
  [kind, { held: false, status: 200, pending: [], reads: 0 }]));
function finishPopupRead(kind, response, finish) {
  const gate = popupReadGates[kind];
  if (gate.held) {
    gate.pending.push(() => finishPopupRead(kind, response, finish));
    return;
  }
  if (response.destroyed) return;
  if (gate.status === 0) {
    response.writeHead(200, { 'content-type': 'application/json', 'content-length': 100 });
    response.write('{');
    setImmediate(() => response.destroy());
    return;
  }
  if (gate.status !== 200) {
    response.writeHead(gate.status, { 'content-type': 'application/json' });
    response.end('{}');
    return;
  }
  finish();
}
function releasePopupReads(kind) {
  const gate = popupReadGates[kind];
  gate.held = false;
  for (const finish of gate.pending.splice(0)) finish();
}
let cycleHistoryEnabled = false;
let cycleImportEmpty = false;
let failCycleWrites = false;
let rejectCycleWrites = false;
let rejectedCyclePosts = 0;
let cycleMovie = false;
let cycleCompleted = 1;
let lastCycleCompletion = null;
let finalPositionReceipt = null;
let cycleRepairEnabled = false;
let cycleLoseNextAck = false;
let cycleLoseSettlementAck = false;
const cycleSettlementPosts = [];
let cycleCurrent = null;
let cycleCompletedResume = null;
let cycleUpdatedAt = null;
let cycleOmitDate = false;
let cycleVersion = 0;
let cycleGeneration = 0;
const cyclePosts = [];
const cycleHistoryId = '22222222-2222-4222-8222-222222222222';
const cycleId = '33333333-3333-4333-8333-333333333333';
function cycleSnapshot(animeId, page = null) {
  const state = { anime_id: animeId, version: cycleVersion, current: cycleCurrent,
    previously_completed: !cycleImportEmpty, history_before_tracking_unknown: false,
    lifetime_completed_count: cycleCompleted, tracked_completed_count: cycleCompleted, completed_count_lower_bound: cycleCompleted };
  const snapshot = { user_id: sessionUser.id, requested_anime_id: animeId, effective_anime_id: animeId,
    history_adopted: cycleHistoryEnabled && !cycleImportEmpty, readiness: 'ready',
    foreground: { anime_id: animeId, generation: cycleGeneration, cycle_id: cycleCurrent?.status === 'active' ? cycleId : null },
    ...(cycleHistoryEnabled ? { primary_history_id: cycleHistoryId, start_anime_id: animeId,
      start_state: state, previously_completed: !cycleImportEmpty, reconciliation_token: 'a'.repeat(64),
      origins: cycleCurrent ? [{ history_id: cycleHistoryId, anime_id: animeId, state }] : [],
      totals: { started: cycleCurrent ? 2 : 1, completed: cycleCompleted, cancelled: 0, open: cycleCurrent ? 1 : 0 },
      page: { has_more: false, next: null, origins_total: cycleCurrent ? 1 : 0 } } : {}) };
  if (cycleHistoryEnabled && cycleCurrent && !cycleOmitDate) {
    snapshot.cycles = [{ history_id: cycleHistoryId, cycle: { ...cycleCurrent, anime_id: animeId,
      started_at: '2026-10-04T12:00:00Z', updated_at: cycleUpdatedAt, ended_at: null } }];
  }
  if (cycleHistoryEnabled && cycleCompletedResume && !cycleCurrent) {
    snapshot.cycles = [{ history_id: cycleHistoryId, cycle: { ...cycleCompletedResume, anime_id: animeId } }];
  }
  if (cycleRepairEnabled) {
    const related = animeId + 1000;
    const rows = [animeId, related].flatMap((group, index) => [1, 2].map(number => ({
      effective_anime_id: group, anime_id: group + number - 1, history_id: cycleHistoryId,
      cycle_id: `33333333-3333-4333-8333-${String(index * 2 + number).padStart(12, '0')}`,
      competing: true, tracked_start_ordinal: number, episode: index * 4 + number,
      kind: 'rewatching', catalog: { anime_id: group, title: index ? 'Связанный тайтл' : 'Текущий тайтл',
        title_ru: null, title_en: null, season: null, season_year: null },
    })));
    const continuation = page?.after_choice != null;
    const last = rows[1];
    snapshot.readiness = 'reconciliation_required';
    snapshot.component_choices = continuation ? rows.slice(2) : rows.slice(0, 2);
    snapshot.page = { choices_has_more: !continuation, choices_next: continuation ? null : {
      after_choice: { effective_anime_id: last.effective_anime_id, anime_id: last.anime_id,
        history_id: last.history_id, cycle_id: last.cycle_id }, snapshot_token: snapshot.reconciliation_token,
    } };
  }
  return snapshot;
}

function releaseTasteResponses() {
  holdTasteResponses = false;
  for (const finish of pendingTasteResponses.splice(0)) finish();
}

const pages = {
  '/title-alternatives-decoy.html': ['text/html; charset=utf-8', `<!doctype html><html lang="ru"><head>
    <meta charset="utf-8"><meta name="description" content="Смотреть аниме онлайн">
    <title>Водное поло на грани фола</title></head><body>
    <main><h1>Водное поло на грани фола</h1></main>
    <aside class="recommendations"><div class="titles"><h1>Водное поло на грани фола</h1>
    <ul class="alt-names-list"><li>Hantsu x Trash</li></ul></div></aside>
    <iframe src="http://localhost:${fixturePort}/player.html" width="640" height="360"></iframe>
    </body></html>`],
  '/title-alternatives.html': ['text/html; charset=utf-8', `<!doctype html><html lang="ru"><head>
    <meta charset="utf-8"><meta name="description" content="Смотреть аниме онлайн">
    <meta property="og:title" content="Водное поло на грани фола — смотреть аниме онлайн">
    <title>Водное поло на грани фола</title></head><body>
    <div class="content-page"><div class="titles"><h1>Водное поло на грани фола</h1>
    <ul class="alt-names-list"></ul></div></div>
    <aside><h1>Рекомендации</h1><ul class="alt-names-list"><li>Other recommendation</li></ul></aside>
    <iframe src="http://localhost:${fixturePort}/player.html" width="640" height="360"></iframe>
    </body></html>`],
  '/health': ['text/plain', 'ok'],
  '/resume-missing-anime.html': ['text/html; charset=utf-8', `<!doctype html>
    <title>Волшебник ледяного клинка правит миром 2 — аниме</title>
    <main><h1>Волшебник ледяного клинка правит миром 2</h1></main>
    <iframe src="http://localhost:4187/empty-player.html" width="800" height="450"></iframe>`],
  '/anime.html': ['text/html; charset=utf-8', `<!doctype html>
    <html lang="ru"><head>
      <meta charset="utf-8">
      <meta name="description" content="Смотреть аниме онлайн, 2 серия">
      <meta property="og:title" content="Расхититель гробниц — смотреть аниме онлайн">
      <title>Расхититель гробниц — аниме</title>
    </head><body>
      <main><h1>Расхититель гробниц аниме</h1></main>
      <ul class="b-translators__list"><li class="b-translator__item active">AniTime Voice</li></ul>
      <iframe id="main-player" src="http://localhost:4187/player.html" width="800" height="450"></iframe>
      <iframe id="hidden-player" src="http://localhost:4187/hidden-player.html" style="display:none"></iframe>
    </body></html>`],
  '/ambiguous-anime.html': ['text/html; charset=utf-8', `<!doctype html>
    <html lang="ru"><head>
      <meta charset="utf-8">
      <meta name="description" content="Смотреть аниме онлайн, 2 серия">
      <meta property="og:title" content="3000 лет практики ци — смотреть аниме онлайн">
      <title>3000 лет практики ци — аниме</title>
    </head><body>
      <main><h1>3000 лет практики ци аниме</h1></main>
      <ul class="b-translators__list"><li class="b-translator__item active">АниСтар</li></ul>
      <iframe id="main-player" src="http://localhost:4187/player.html" width="800" height="450"></iframe>
    </body></html>`],
  '/missing-catalog-anime.html': ['text/html; charset=utf-8', `<!doctype html>
    <html lang="ru"><head>
      <meta charset="utf-8">
      <meta property="og:title" content="Совсем неизвестное аниме — смотреть онлайн">
      <title>Совсем неизвестное аниме</title>
    </head><body>
      <main><h1>Совсем неизвестное аниме</h1></main>
      <iframe id="main-player" src="http://localhost:4187/player.html" width="800" height="450"></iframe>
    </body></html>`],
  '/player.html': ['text/html; charset=utf-8', `<!doctype html>
    <html><body>
      <div class="serial-panel"><select><option>1 сезон</option></select><select id="episode-select"><option>1 серия</option><option selected>2 серия</option><option>3 серия</option><option>11 серия</option><option>12 серия</option></select></div>
      <video id="main-video" src="/episode.mp4" muted style="display:block;width:800px;height:450px"></video>
    </body></html>`],
  '/hidden-player.html': ['text/html; charset=utf-8', `<!doctype html>
    <html><body>
      <select aria-label="Voice"><option selected>FakeDub</option></select>
      <video id="hidden-video" src="/ad.mp4" muted style="display:block;width:640px;height:360px"></video>
    </body></html>`],
  // Generic media page: several real HTML5 players, but no anime metadata.
  // The popup must not present those players as a successful anime result.
  '/generic-video.html': ['text/html; charset=utf-8', `<!doctype html>
    <html><head><meta charset="utf-8"><title>Kimi WebBridge product page</title></head><body>
      <main><h1>Browse the web with a local agent</h1></main>
      <video src="/ad.mp4" muted></video><video src="/ad.mp4" muted></video>
      <video src="/ad.mp4" muted></video><video src="/ad.mp4" muted></video>
    </body></html>`],
  // Mimics VK VideoHub on animesss.com: web component with an open shadow
  // root hiding the player iframe; episode is only an attribute on the host.
  '/shadow-anime.html': ['text/html; charset=utf-8', `<!doctype html>
    <html lang="ru"><head>
      <meta charset="utf-8">
      <meta property="og:title" content="Расхититель гробниц — смотреть аниме онлайн">
      <title>Расхититель гробниц — аниме</title>
    </head><body>
      <main><h1>Расхититель гробниц аниме</h1></main>
      <div id="mount"></div>
      <script>
        class FakePlayer extends HTMLElement {
          connectedCallback() {
            const root = this.attachShadow({ mode: 'open' });
            const frame = document.createElement('iframe');
            frame.src = 'http://localhost:4187/shadow-player.html';
            frame.width = 800; frame.height = 450;
            root.appendChild(frame);
          }
        }
        customElements.define('fake-player', FakePlayer);
        const player = document.createElement('fake-player');
        player.setAttribute('episode', '3');
        player.setAttribute('season', '1');
        document.getElementById('mount').appendChild(player);
      </script>
    </body></html>`],
  '/shadow-player.html': ['text/html; charset=utf-8', `<!doctype html>
    <html><body>
      <video id="shadow-video" src="/episode.mp4" muted style="display:block;width:800px;height:450px"></video>
    </body></html>`],
  // Recognized anime but the player iframe never yields a <video> —
  // the popup must offer the diagnostic report (KAN-2714).
  '/broken-anime.html': ['text/html; charset=utf-8', `<!doctype html>
    <html lang="ru"><head>
      <meta charset="utf-8">
      <meta property="og:title" content="Расхититель гробниц — смотреть аниме онлайн">
      <title>Расхититель гробниц — аниме</title>
    </head><body>
      <main><h1>Расхититель гробниц аниме</h1></main>
      <button class="display-flex" id="unrelated-action">Показать описание</button>
      <iframe id="opaque-player" src="http://localhost:4187/empty-player.html" width="800" height="450"></iframe>
    </body></html>`],
  '/empty-player.html': ['text/html; charset=utf-8', `<!doctype html>
    <html><body><div id="proprietary-player">
      <button id="start-player">Play</button>
      <span>no html5 video here</span>
    </div></body></html>`],
  '/click-to-play-anime.html': ['text/html; charset=utf-8', `<!doctype html>
    <html lang="ru"><head>
      <meta charset="utf-8">
      <meta property="og:title" content="Расхититель гробниц — смотреть аниме онлайн">
      <title>Расхититель гробниц — аниме</title>
    </head><body>
      <main><h1>Расхититель гробниц аниме</h1></main>
      <iframe id="click-player" src="http://localhost:4187/click-player.html" width="800" height="450"></iframe>
    </body></html>`],
  '/click-player.html': ['text/html; charset=utf-8', `<!doctype html>
    <html><body><div id="provider-player">
      <button id="start-player">Play</button>
    </div><script>
      document.getElementById('start-player').addEventListener('click', () => {
        const video = document.createElement('video');
        video.id = 'started-video';
        video.src = '/episode.mp4';
        video.muted = true;
        video.style.cssText = 'display:block;width:800px;height:450px';
        document.getElementById('provider-player').appendChild(video);
        video.play();
      });
    </script></body></html>`],
  '/missing-catalog-broken-anime.html': ['text/html; charset=utf-8', `<!doctype html>
    <html lang="ru"><head>
      <meta charset="utf-8">
      <meta property="og:title" content="Совсем неизвестное аниме — смотреть онлайн">
      <title>Совсем неизвестное аниме</title>
    </head><body>
      <main><h1>Совсем неизвестное аниме</h1></main>
      <iframe id="opaque-player" src="http://localhost:4187/empty-player.html" width="800" height="450"></iframe>
    </body></html>`],
  '/shell-player.html?episode=6&translations=false': ['text/html; charset=utf-8', `<!doctype html>
    <html><body><div id="proprietary-player">video starts only after user interaction</div></body></html>`],
  // Movie page: full-length video, no episode markup anywhere (KAN-2714).
  '/movie-anime.html': ['text/html; charset=utf-8', `<!doctype html>
    <html lang="ru"><head>
      <meta charset="utf-8">
      <meta property="og:title" content="Расхититель гробниц — смотреть аниме онлайн">
      <title>Расхититель гробниц — аниме</title>
    </head><body>
      <main><h1>Расхититель гробниц аниме</h1></main>
      <iframe id="movie-player" src="http://localhost:4187/movie-player.html" width="800" height="450"></iframe>
    </body></html>`],
  '/movie-player.html': ['text/html; charset=utf-8', `<!doctype html>
    <html><body>
      <video id="movie-video" src="/episode.mp4" muted style="display:block;width:800px;height:450px"></video>
    </body></html>`],
  '/url-player.html?episode=8&translations=false': ['text/html; charset=utf-8', `<!doctype html>
    <html><body>
      <video id="url-video" src="/episode.mp4" muted style="display:block;width:800px;height:450px"></video>
    </body></html>`],
  '/url-player.html?episode=9&translations=false': ['text/html; charset=utf-8', `<!doctype html>
    <html><body>
      <video id="url-video" src="/episode.mp4" muted style="display:block;width:800px;height:450px"></video>
    </body></html>`],
};

// Generic fallback fixture: no episode DOM inside the player. The episode is
// an explicit query parameter on the document that owns the real <video>, and
// the voice is the selected value of a regular combobox on the anime page.
pages['/url-metadata-anime.html'] = [
  pages['/anime.html'][0],
  pages['/anime.html'][1]
    .replace(
      /<ul class="b-translators__list">.*?<\/ul>/u,
      '<div class="selectors"><div class="select-control"><div class="css-singleValue">Озвучка AniDUB (10 эп.)</div><input role="combobox" aria-expanded="false"></div></div>'
    )
    .replace(
      'src="http://localhost:4187/player.html"',
      'src="http://localhost:4187/url-player.html?episode=8&amp;translations=false"'
    ),
];

pages['/shell-anime.html'] = [
  pages['/anime.html'][0],
  pages['/anime.html'][1]
    .replace(
      'src="http://localhost:4187/player.html"',
      'src="http://localhost:4187/shell-player.html?episode=6&amp;translations=false"'
    ),
];

pages['/shell-terminal-anime.html'] = [
  pages['/anime.html'][0],
  pages['/anime.html'][1]
    .replace(
      'src="http://localhost:4187/player.html"',
      'src="http://localhost:4187/shell-player.html?episode=12&amp;translations=false"'
    ),
];

// Keep the original numeric-title fixture: the detector sees digits while the
// catalog uses Russian number words. It must resolve to 3000, never 100000.
pages['/numeric-title-anime.html'] = [...pages['/ambiguous-anime.html']];

// A real ambiguous title with two lexically exact catalog rows still requires
// an explicit choice after numeric equivalence became exact.
pages['/ambiguous-anime.html'] = [
  'text/html; charset=utf-8',
  `<!doctype html>
    <html lang="ru"><head>
      <meta charset="utf-8">
      <meta name="description" content="Смотреть аниме онлайн, 2 серия">
      <meta property="og:title" content="Одинаковое имя — смотреть аниме онлайн">
      <title>Одинаковое имя — аниме</title>
    </head><body>
      <main><h1>Одинаковое имя аниме</h1></main>
      <iframe id="main-player" src="http://localhost:4187/player.html" width="800" height="450"></iframe>
    </body></html>`,
];

pages['/hyphen-title-anime.html'] = [
  'text/html; charset=utf-8',
  `<!doctype html>
    <html lang="ru"><head>
      <meta charset="utf-8">
      <meta name="description" content="Смотреть аниме онлайн, 1 серия">
      <meta property="og:title" content="Мое анти-божественное оружие — смотреть аниме онлайн">
      <title>Мое анти-божественное оружие — аниме</title>
    </head><body>
      <main><h1>Мое анти-божественное оружие</h1></main>
      <iframe id="main-player" src="http://localhost:4187/player.html" width="800" height="450"></iframe>
    </body></html>`,
];

pages['/bookworm-season-4.html'] = [
  'text/html; charset=utf-8',
  `<!doctype html>
    <html lang="ru"><head>
      <meta charset="utf-8">
      <meta name="description" content="Смотреть аниме онлайн, 15 серия">
      <meta property="og:title" content="Власть книжного червя 4 сезон — смотреть аниме онлайн">
      <title>Власть книжного червя 4 сезон — аниме</title>
    </head><body>
      <main><h1>Власть книжного червя 4 сезон</h1></main>
      <iframe id="main-player" src="http://localhost:4187/player.html" width="800" height="450"></iframe>
    </body></html>`,
];

// Hentaimama shape: duplicated site-brand H1 precedes the actual episode H1.
pages['/site-brand-before-episode.html'] = [
  'text/html; charset=utf-8',
  `<!doctype html>
    <html><head>
      <meta charset="utf-8">
      <meta name="description" content="Watch anime episode online">
      <meta property="og:title" content="Saimin Jutsu 2 Episode 1">
      <title>Stream Saimin Jutsu 2 Episode 1 with English subs – Hentaimama</title>
    </head><body>
      <header><h1>Hentaimama</h1><h1>Hentaimama</h1></header>
      <div id="info"><h1 class="epih1">Saimin Jutsu 2 - Episode 1</h1></div>
      <iframe id="main-player" src="http://localhost:4187/player.html" width="800" height="450"></iframe>
    </body></html>`,
];

// A recommendation H1 with an episode marker must not outrank the trusted
// main title/metadata and silently bind the neighboring anime.
pages['/primary-title-with-decoy-episode.html'] = [
  'text/html; charset=utf-8',
  `<!doctype html>
    <html><head>
      <meta charset="utf-8">
      <meta name="description" content="Watch anime online">
      <meta property="og:title" content="Saimin Jutsu The Animation">
      <title>Saimin Jutsu The Animation</title>
    </head><body>
      <main><h1>Saimin Jutsu The Animation</h1></main>
      <aside><h1>Jitaku Keibiin 2 - Episode 3</h1></aside>
      <iframe id="main-player" src="http://localhost:4187/player.html" width="800" height="450"></iframe>
    </body></html>`,
];

pages['/secondary-episode-only.html'] = [
  'text/html; charset=utf-8',
  `<!doctype html>
    <html><head>
      <meta charset="utf-8">
      <meta name="description" content="Watch anime online">
    </head><body>
      <aside><h1>Jitaku Keibiin 2 - Episode 3</h1></aside>
      <iframe id="main-player" src="http://localhost:4187/player.html" width="800" height="450"></iframe>
    </body></html>`,
];

// old.yummyani-style player topology: the anime page embeds a neutral wrapper,
// and only that wrapper embeds the cross-origin document that owns <video>.
pages['/nested-anime.html'] = [
  pages['/anime.html'][0],
  pages['/anime.html'][1]
    .replace(
      'src="http://localhost:4187/player.html"',
      'src="http://localhost:4187/iframeCVH.html?episode=2"'
    )
    .replace('id="main-player"', 'id="outer-player"')
    .replace(/\s*<iframe id="hidden-player"[\s\S]*?<\/iframe>/u, ''),
];
pages['/iframeCVH.html?episode=2'] = ['text/html; charset=utf-8', `<!doctype html>
  <html><body>
    <iframe id="nested-video-frame" src="http://127.0.0.1:4187/nested-video.html" width="800" height="450"></iframe>
  </body></html>`];
pages['/nested-video.html'] = ['text/html; charset=utf-8', `<!doctype html>
  <html><body>
    <video id="nested-video" src="/episode.mp4" muted style="display:block;width:800px;height:450px"></video>
  </body></html>`];
pages['/player-wrapper-anime.html'] = [
  pages['/nested-anime.html'][0],
  pages['/nested-anime.html'][1].replace('/iframeCVH.html?episode=2', '/player-wrapper.html?episode=2'),
];
pages['/player-wrapper.html?episode=2'] = pages['/iframeCVH.html?episode=2'];
pages['/nested-video.html?replacement=1'] = pages['/nested-video.html'];
pages['/nested-replacement.html'] = pages['/nested-video.html'];
pages['/kodik-anime.html'] = [
  pages['/nested-anime.html'][0],
  pages['/nested-anime.html'][1].replace(
    '<iframe id="outer-player" src="http://localhost:4187/iframeCVH.html?episode=2" width="800" height="450"></iframe>',
    '<div id="player_kodik"><iframe id="outer-player" src="/kodik-wrapper.html" width="800" height="450"></iframe></div>'
  ),
];
pages['/earlier-episode.html'] = [
  pages['/anime.html'][0],
  pages['/anime.html'][1].replace('2 серия', '1 серия'),
];
pages['/kodik-wrapper.html'] = ['text/html; charset=utf-8', `<!doctype html>
  <html><body>
    <main id="replacement"></main>
    <script>
      const fixtureMode = sessionStorage.getItem('kodik-wrapper-fixture');
      const mount = document.querySelector('main');
      if (fixtureMode === 'early') {
        parent.postMessage({ key: 'kodik_player_current_episode', value: { episode: 8 } }, location.origin);
      }
      if (fixtureMode !== 'held' && fixtureMode !== 'early') {
        if (fixtureMode === 'direct') mount.id = 'player_kodik';
        mount.innerHTML = '<iframe id="nested-video-frame" src="http://127.0.0.1:4187/kodik-video.html" width="800" height="450"></iframe>';
      }
      if (!fixtureMode) {
        window.addEventListener('message', (event) => {
          if (event.source === document.querySelector('iframe').contentWindow) {
            parent.postMessage(event.data, location.origin);
          }
        });
      }
    </script>
  </body></html>`];
pages['/kodik-branch.html'] = ['text/html; charset=utf-8', `<!doctype html>
  <iframe id="leaf" src="http://127.0.0.1:4187/kodik-video.html" width="780" height="420"></iframe>`];
pages['/kodik-video.html'] = [
  pages['/nested-video.html'][0],
  pages['/nested-video.html'][1].replace('</body>', `<script>
    const video = document.querySelector('video');
    video.addEventListener('playing', () => {
      if (video.dataset.kodikManualRelay === 'true') return;
      parent.postMessage({ key: 'kodik_player_current_episode', value: { episode: 7 } }, 'http://127.0.0.2:4187');
    });
  </script></body>`),
];
pages['/kodik-preview.html'] = pages['/kodik-video.html'];
pages['/lazy-nested-anime.html'] = [
  pages['/nested-anime.html'][0],
  pages['/nested-anime.html'][1].replace(
    'src="http://localhost:4187/iframeCVH.html?episode=2"',
    'src="http://localhost:4187/lazy-iframeCVH.html?episode=2"'
  ),
];
pages['/lazy-iframeCVH.html?episode=2'] = ['text/html; charset=utf-8', `<!doctype html>
  <html><body>
    <div id="mount"></div>
    <script>
      setTimeout(() => {
        const frame = document.createElement('iframe');
        frame.id = 'nested-video-frame';
        frame.src = 'http://127.0.0.1:4187/nested-video.html';
        frame.width = 800; frame.height = 450;
        document.getElementById('mount').appendChild(frame);
      }, 10500);
    </script>
  </body></html>`];

const compactTitle = 'Очень длинное название аниме, которое должно полностью помещаться без обрезки и освобождать место для основной кнопки';
pages['/shadow-player.html?episode=5'] = pages['/shadow-player.html'];
pages['/shadow-route-anime.html'] = [pages['/shadow-anime.html'][0],
  pages['/shadow-anime.html'][1].replace('/shadow-player.html', '/shadow-player.html?episode=5')];

pages['/compact-anime.html'] = [
  pages['/anime.html'][0],
  pages['/anime.html'][1].replace(/Расхититель гробниц(?: — смотреть аниме онлайн| — аниме| аниме)?/gu, compactTitle),
];

const longWatching = 'Watching Title With A Very Long Subtitle About The Adventurers And Their Journey Across The World';
const longCompleted = 'Completed Title With A Very Long Subtitle About The Adventures And Their Journey Across The World';

function listMarksResponse(user, expected, missing = false) {
  const status = !user ? 401 : expected !== user ? 409 : missing ? 404 : 200;
  const items = user === 18 ? [
    { anime_id: 1, status: 'completed', episode: null, keys: ['completed title', 'alt completed', longCompleted.toLowerCase()] },
    { anime_id: 2, status: 'watching', episode: 12, keys: ['watching title', 'title tv 2', longWatching.toLowerCase()] },
    { anime_id: 3, status: 'watching', episode: null, keys: ['unknown episode'] },
    { anime_id: 4, status: 'completed', episode: null, keys: ['historic title 2011'] },
    { anime_id: 6, status: 'watching', episode: 9999, keys: ['four digit title'] },
    { anime_id: 7, status: 'watching', episode: 1099, keys: ['long episode title'] },
  ] : [{ anime_id: 5, status: 'completed', episode: null, keys: ['other account title'] }];
  return { status, payload: missing ? {} : { version: 1, user_id: user, truncated: false, items } };
}

function createListMarksFixture() {
  const fixture = { user: 18, missing: false, hold: false, pending: [], sessionRequests: 0,
    requests: [], statistics: [] };
  fixture.server = http.createServer((request, response) => {
    const pathname = request.url.split('?')[0];
    const json = (status, payload) => {
      response.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      response.end(payload === null ? '' : JSON.stringify(payload));
    };
    if (pathname === '/api/auth/session-info.php') {
      fixture.sessionRequests++;
      json(fixture.user ? 200 : 401, fixture.user ? { success: true, user: { id: fixture.user, name: 'TestUser' } } : {});
      return;
    }
    if (pathname.startsWith('/ext/1/')) {
      let body = '';
      request.setEncoding('utf8').on('data', chunk => { body += chunk; });
      request.on('end', () => {
        fixture.statistics.push({ pathname, payload: JSON.parse(body) });
        if (pathname === '/ext/1/history') json(202, null);
        else json(200, { history: true, sample_bps: 0 });
      });
      return;
    }
    if (pathname === '/api/extension/list-marks.php') {
      fixture.requests.push(request.url);
      const expected = Number(new URL(request.url, 'http://localhost').searchParams.get('expected_user_id'));
      const { status, payload } = listMarksResponse(fixture.user, expected, fixture.missing);
      const send = () => json(status, payload);
      if (fixture.hold) fixture.pending.push(send);
      else send();
      return;
    }
    if (pathname === '/irrelevant.html') {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      response.end('<!doctype html><title>Single title</title><main><h1>Completed Title</h1><h2>Only one heading</h2></main>');
      return;
    }
    if (pathname === '/list-marks.html') {
      const titles = [
        '<h2>Completed Title</h2>', '<h2>Watching Title [1-14 из 24]</h2>', '<h2>Unknown Episode</h2>',
        '<h2>Completed Title / Unlisted Alias</h2>', '<h2>Completed Title / Watching Title</h2>',
        '<h2 title="Completed Title">Completed Ti…</h2>', '<h2>Other Account Title</h2>',
        '<h2>Historic Title (2011)</h2><time>2020</time>', '<h2>Title [ТВ-2]</h2><span>ТВ-1</span>',
      ];
      const params = new URL(request.url, 'http://localhost').searchParams;
      const representative = params.has('representative');
      const posters = params.has('posters');
      if (params.has('ranking')) {
        const underTitle = params.has('under-title');
        const rows = (ranking, titleCell, ids) => ids.map((id, index) =>
          `<tr class="card ${ranking ? 'ranking-list' : ''}" id="card-${id}">
            <td class="rank">${index + 1}</td><td class="${titleCell ? 'title' : 'description'}">
              <a href="#thumbnail"><img width="50" height="70" alt=""></a>
              <div class="detail"><div class="${underTitle ? 'hoverinfo' : 'tooltip'}"></div><div class="di-ib"><h3>
                <a href="#title">${['Completed Title', 'Watching Title', underTitle ? 'Long Episode Title' : 'Four Digit Title'][index]}</a>
              </h3><div class="icon-watch"><a href="#watch" aria-label="Watch">▷</a></div></div>
              <div class="information">2020${underTitle ? ' <a href="#store">Store</a>' : ''}</div></div>
            </td><td class="score"><button>Rate</button>${underTitle ? '<i class="icon-score-star fa-solid fa-star" aria-hidden="true"></i>' : ''}</td><td class="status"><button>Add to list</button></td>
          </tr>`).join('');
        response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        response.end(`<!doctype html><meta charset="utf-8"><title>Ranking rows</title>
          <style>table{border-collapse:collapse;margin-bottom:16px}
          td{border:1px solid #aaa;vertical-align:top;padding:8px}
          td.title,td.description{width:330px}
          td > a{float:left;margin-right:8px}.detail{margin-left:58px}
          .score{position:relative}
          .with-score-decoration .score::before{content:"";position:absolute;left:var(--badge-x);top:var(--badge-y);
            width:28px;height:16px;background:#d65137;pointer-events:none}
          h3{font:16px system-ui;margin:0}.icon-watch{margin-top:8px}
          ${underTitle ? `
          body.dark{background:#18202b;color:white}body.dark a{color:#c2dcff}
          .detail{position:relative}.di-ib{padding-inline:34px}
          h3{line-height:20px}.information{margin-top:26px}
          .icon-watch{position:absolute;top:0;margin:0}.lane-block{position:absolute;width:28px;height:16px}
          .hoverinfo{display:none;position:absolute;top:18px;inset-inline:30px;height:55px;background:#884e4e;pointer-events:none}
          .detail:has(h3 a:hover) .hoverinfo{display:block}
          .no-gap .information{margin-top:0}
          .icon-score-star{display:inline-block;color:#fc0;text-shadow:0 0 2px #c40}
          .icon-score-star::before{content:"\\f005"}
          .crossing-shadow .icon-score-star{position:absolute;left:var(--star-x);top:var(--star-y);pointer-events:none}
          .unsupported-shadow .icon-score-star{text-shadow:0 0 2px #c40,0 0 1px #000}
          #card-1 h3{width:82px;direction:rtl}` : ''}</style>
          <table><tbody>${rows(true, true, [0, 1, 2])}</tbody></table>
          <table><tbody>${rows(false, true, [3, 4, 5])}</tbody></table>
          <table><tbody>${rows(true, false, [6, 7, 8])}</tbody></table>`);
        return;
      }
      if (representative) {
        titles[0] = '<button class="thumb" aria-label="Thumbnail"></button><h2>Completed Title</h2><button class="action">More</button>';
        titles[1] = `<h2 class="clip" title="${longWatching}">${longWatching}</h2>`;
        titles[5] = `<h2 dir="rtl" class="clip" title="${longCompleted}">${longCompleted}</h2>`;
      }
      if (posters) {
        const art = color => 'data:image/svg+xml,' + encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="128" height="180"><path fill="${color}" d="M0 0h128v180H0z"/></svg>`);
        const image = (color, state) => `<span class="poster ${state}"><img src="${art(color)}" alt=""></span>`;
        titles[0] = `<a href="#poster">${image('coral', 'completed')}</a><h2>Completed Title</h2><span class="sibling-badge"></span>`;
        titles[1] = `<a href="#poster">${image('teal', 'watching')}<h2>Watching Title</h2></a>`;
      }
      const large = params.has('large');
      if (large) while (titles.length < 1000) titles.push('<h2>Completed Title</h2>');
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      response.end(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Anime list</title>
        <style>body {font:16px system-ui} #cards {display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:10px}
        .card {border:1px solid #ccc;padding:6px;min-height:50px} h2 {font-size:16px;margin:0;padding-inline-start:34px}
        h2[title] {width:80px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
        .representative h2 {padding:0}
        .representative #card-0 {display:flex;align-items:flex-start;gap:6px}
        .representative .thumb {flex:0 0 60px;height:32px;background:#ddd}
        .representative .clip {max-width:100%}
        .representative [dir=rtl] {margin-left:auto}
        .representative #card-0 .action {display:none}
        .representative #card-0.blocked .action {display:block;flex:1}
        .representative #card-0.blocked {max-width:224px}
        .posters {padding:20px 0 810px}
        .posters .card {position:relative;width:128px;min-width:0;padding:0;background:linear-gradient(white,#ddd)}
        .posters .card > a {display:block}
        .posters h2 {padding:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
        .posters .poster {display:block;position:relative;width:128px;height:180px}
        .posters .poster img {width:128px;height:180px;display:block}
        .posters .poster::before {content:"";position:absolute;top:4px;right:4px;width:28px;height:24px;border:2px solid #777}
        .posters .poster::after {content:"✓";position:absolute;top:4px;right:4px;width:32px;text-align:center;font-size:17px}
        .posters .watching::after {content:"▶"}
        .posters .uncertain .poster::after {right:auto;left:6px;transform:rotate(2deg)}
        .posters .covered .poster::before {right:auto;left:6px}
        .posters .sibling .sibling-badge::before {content:"";position:absolute;top:6px;left:6px;width:28px;height:16px;background:red;pointer-events:none}
        .posters .clipped .poster {height:18px;overflow:hidden}
        .posters .side > a {float:left}
        .posters .side h2 {width:85px}
        .posters .side {width:215px}
        .posters .title-space {width:calc(128px + 36px)}
        .posters .title-space h2 {padding-inline-start:36px}
        @media(max-width:600px) {
          #cards {grid-template-columns:minmax(0,1fr)}
          .representative .clip {width:100%}
        }</style>
        <nav><a>Completed Title</a></nav><main class="${representative ? 'representative' : posters ? 'posters' : ''}"><h1>Completed Title</h1>
        <div id="cards">${titles.map((title, i) => `<article class="card" id="card-${i}">${title}</article>`).join('')}</div>
        <div id="noise"></div></main>`);
      return;
    }
    json(404, {});
  });
  return fixture;
}

const server = http.createServer((request, response) => {
  if (request.url.split('?')[0] === '/api/extension/list-marks.php') {
    const expected = Number(new URL(request.url, 'http://localhost').searchParams.get('expected_user_id'));
    const { status, payload } = listMarksResponse(sessionUser?.id, expected);
    setTimeout(() => {
      response.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      response.end(JSON.stringify(payload));
    }, 0);
    return;
  }
  if (request.url.startsWith('/__test/cycle-history')) {
    cycleHistoryEnabled = true;
    const settings = new URL(request.url, 'http://localhost').searchParams;
    if (settings.has('empty')) cycleImportEmpty = true;
    if (settings.get('adopt') === '1') cycleImportEmpty = false;
    if (settings.get('legacyResume') === '1') {
      const progress = { anime_id: 4242, episode: 7, position_sec: 1423, duration_sec: 1500, voice: 'AnimeVost' };
      progressPosts.push(progress);
      progressSavedAt.set(progress, '2026-11-08T12:00:00Z');
    }
    if (settings.has('fail')) failCycleWrites = true;
    if (settings.has('reject')) rejectCycleWrites = settings.get('reject') === '1';
    if (['active', 'paused'].includes(settings.get('resume'))) {
      cycleCurrent = { cycle_id: cycleId, status: settings.get('resume'), kind: settings.has('firstWatch') ? 'watching' : 'rewatching',
        tracked_start_ordinal: 2, episode: settings.has('episode') ? Number(settings.get('episode')) : 1,
        position_sec: 1371, duration_sec: 1500, voice: 'Dream Cast' };
      cycleVersion++; cycleGeneration++;
      cycleUpdatedAt = settings.get('updatedAt') || '2026-10-05T12:00:00Z';
      cycleOmitDate = settings.get('noDate') === '1';
    }
    if (settings.get('resume') === 'completed') {
      cycleCurrent = null;
      cycleVersion++; cycleGeneration++;
      cycleCompletedResume = { cycle_id: cycleId, status: 'completed', kind: 'watching',
        tracked_start_ordinal: 1, episode: Number(settings.get('episode')), position_sec: 1500,
        duration_sec: 1500, voice: 'AnimeVost', started_at: '2026-11-08T12:00:00Z',
        updated_at: '2026-11-29T12:00:00Z', ended_at: '2026-11-29T12:00:00Z' };
    }
    if (settings.get('movie') === '1') cycleMovie = true;
    if (settings.get('repair') === '1') cycleRepairEnabled = true;
    if (settings.get('lostAck') === '1') { cycleLoseNextAck = true; cycleLoseSettlementAck = true; }
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ current: cycleCurrent, posts: cyclePosts, settlementPosts: cycleSettlementPosts,
      rejectedPosts: rejectedCyclePosts }));
    return;
  }
  if (request.url.startsWith('/api/extension/history.php')) {
    const query = new URL(request.url, 'http://localhost').searchParams;
    if (request.method === 'GET') {
      popupReadGates.history.reads++;
      finishPopupRead('history', response, () => {
      if (!sessionUser || Number(query.get('expected_user_id')) !== sessionUser.id) {
        response.writeHead(409, { 'content-type': 'application/json' }); response.end('{}'); return;
      }
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify(cycleSnapshot(Number(query.get('anime_id')), query.has('page') ? JSON.parse(query.get('page')) : null)));
      });
      return;
    }
    let body = '';
    request.on('data', (chunk) => { body += chunk; });
    request.on('end', () => {
      const payload = JSON.parse(body);
      if (payload.operation === 'settle') {
        const original = cyclePosts[0];
        const currentUser = Number(request.headers['x-anireko-watch-expected-user']);
        // A transport fixture, not the PostgreSQL settlement implementation.
        if (!original || !sessionUser || currentUser !== sessionUser.id
          || JSON.stringify(payload) !== JSON.stringify({ ...original, operation: 'settle' })) {
          response.writeHead(409); response.end('{}'); return;
        }
        cycleSettlementPosts.push({ payload, currentUser });
        const canonical = { history_id: original.history_id, anime_id: original.anime_id,
          expected_effective_anime_id: original.expected_effective_anime_id,
          expected_foreground_generation: original.expected_foreground_generation,
          command: { command: 'start', command_id: original.command_id, expected_version: original.expected_version } };
        const requestHash = crypto.createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
        if (cycleLoseSettlementAck) {
          cycleLoseSettlementAck = false; response.writeHead(500); response.end('{}'); return;
        }
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ settlement_version: 1, outcome: 'accepted', current_user_id: currentUser,
          history_id: original.history_id, anime_id: original.anime_id, command_id: original.command_id,
          original_operation: 'command', command_kind: 'start', request_hash: requestHash }));
        return;
      }
      if (payload.operation === 'select' && cycleRepairEnabled) {
        const valid = sessionUser && payload.expected_user_id === sessionUser.id
          && payload.history_id === cycleHistoryId && payload.cycle_id === null
          && payload.reconciliation_token === 'a'.repeat(64) && payload.choices?.length === 2
          && payload.choices[0].cycle_id === '33333333-3333-4333-8333-000000000002'
          && payload.choices[1].cycle_id === '33333333-3333-4333-8333-000000000003';
        if (!valid) { response.writeHead(409); response.end('{}'); return; }
        cyclePosts.push(payload); cycleRepairEnabled = false;
        const snapshot = cycleSnapshot(payload.anime_id);
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ history_id: cycleHistoryId, anime_id: payload.anime_id,
          foreground: snapshot.foreground, snapshot }));
        return;
      }
      if (sessionUser?.id === payload.expected_user_id
        && finalPositionReceipt && JSON.stringify(payload) === finalPositionReceipt.request) {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(finalPositionReceipt.result);
        return;
      }
      if (!sessionUser || payload.expected_user_id !== sessionUser.id || !cycleHistoryEnabled
        || payload.history_id !== cycleHistoryId || payload.expected_version !== cycleVersion
        || payload.expected_foreground_generation !== cycleGeneration) {
        response.writeHead(409, { 'content-type': 'application/json' }); response.end('{}'); return;
      }
      if (rejectCycleWrites) {
        rejectedCyclePosts++;
        response.writeHead(403, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ error: 'history_csrf_rejected' }));
        return;
      }
      if (failCycleWrites) {
        response.writeHead(503, { 'content-type': 'application/json' });
        response.end('{}');
        return;
      }
      cyclePosts.push(payload);
      const finalPosition = payload.command === 'progress' && cycleCurrent === null;
      if (payload.command === 'start' && cycleCurrent === null) {
        lastCycleCompletion = null;
        cycleImportEmpty = false;
        cycleCurrent = { cycle_id: cycleId, status: 'active', kind: 'rewatching', tracked_start_ordinal: 2,
          episode: payload.episode ?? null, position_sec: payload.position_sec ?? 0,
          duration_sec: payload.duration_sec ?? null, voice: payload.voice ?? null };
        if (payload.finish === true) {
          cycleCurrent = null;
          cycleCompleted++;
        }
        cycleGeneration++;
      } else if (payload.command === 'pause' && cycleCurrent?.status === 'active') {
        cycleCurrent = { ...cycleCurrent, status: 'paused' }; cycleGeneration++;
      } else if (payload.command === 'cancel' && cycleCurrent !== null) {
        cycleCurrent = null; cycleGeneration++;
      } else if (payload.command === 'complete' && cycleCurrent?.status === 'active') {
        lastCycleCompletion = payload;
        cycleCurrent = null; cycleGeneration++; cycleCompleted++;
      } else if (payload.command === 'resume' && cycleCurrent?.status === 'paused') {
        cycleCurrent = { ...cycleCurrent, status: 'active' }; cycleGeneration++;
      } else if (payload.command === 'progress' && cycleCurrent?.status === 'active') {
        cycleCurrent = { ...cycleCurrent, episode: payload.episode, position_sec: payload.position_sec,
          duration_sec: payload.duration_sec, voice: payload.voice };
      } else if (payload.command === 'progress' && cycleCurrent === null && lastCycleCompletion
        && payload.cycle_id === lastCycleCompletion.cycle_id && payload.episode === lastCycleCompletion.episode
        && payload.duration_sec === lastCycleCompletion.duration_sec && payload.position_sec === payload.duration_sec
        && payload.position_sec > lastCycleCompletion.position_sec) {
        lastCycleCompletion = payload;
      } else {
        response.writeHead(409, { 'content-type': 'application/json' }); response.end('{}'); return;
      }
      cycleVersion++;
      cycleUpdatedAt = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
      const snapshot = cycleSnapshot(payload.anime_id);
      const result = JSON.stringify({ history_id: cycleHistoryId, anime_id: payload.anime_id,
        foreground: snapshot.foreground, state: snapshot.start_state });
      if (finalPosition) finalPositionReceipt = { request: JSON.stringify(payload), result };
      if (cycleLoseNextAck) {
        cycleLoseNextAck = false; response.writeHead(500); response.end('{}'); return;
      }
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(result);
    });
    return;
  }
  if (request.url.startsWith('/api/search')) {
    searchRequests += 1;
    const query = new URL(request.url, 'http://localhost').searchParams.get('q') || '';
    searchQueries.push(query);
    const bookwormFourth = {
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
    const data = /^очень длинное название аниме/iu.test(query)
      ? [{ id: 4242, title: compactTitle, slug: 'tomb-raider', year: 2024,
        type: 'TV', episodes: 12, release_status: 'FINISHED', exact_alias_match: true }]
      : ['Hantsu x Torasshu', 'Hantsu x Trash', 'ハンツー×トラッシュ'].includes(query)
      ? [{ id: 11758, title: 'Охотник и корзина', subtitle: 'Hantsu x Trash', slug: 'hantsu-x-trash',
        type: 'OVA', episodes: 3, release_status: 'FINISHED', exact_alias_match: true }]
      : cycleMovie && /расхититель гробниц/iu.test(query)
      ? [{ id: 4242, title: 'Расхититель гробниц', type: 'MOVIE', episodes: 1,
        release_status: 'FINISHED', exact_alias_match: true }]
      : /Honzuki no Gekokujou:.*4th Season$/iu.test(query)
      ? [bookwormFourth]
      : /власть книжного червя/iu.test(query)
        ? [
          { id: 13126, title: 'Власть книжного червя 3', subtitle: 'Honzuki no Gekokujou 3rd Season', year: 2022, type: 'TV' },
          { id: 13123, title: 'Власть книжного червя', subtitle: 'Honzuki no Gekokujou: Shisho ni Naru Tame ni wa Shudan wo Erandeiraremasen', year: 2019, type: 'TV' },
          { id: 13125, title: 'Власть книжного червя 2', subtitle: 'Honzuki no Gekokujou 2nd Season', year: 2020, type: 'TV' },
          { id: 13127, title: 'Власть книжного червя OVA', year: 2020, type: 'OVA' },
          { id: 13128, title: 'Власть книжного червя: Рекапы', year: 2022, type: 'SPECIAL' },
          { ...bookwormFourth, exact_alias_match: false },
        ]
        : /анти-божественное оружие/iu.test(query)
          ? [{
            id: 37259,
            title: 'Моё антибожественное оружие',
            subtitle: 'Wo De Ni Tian Shen Qi',
            slug: 'wo-de-ni-tian-shen-qi',
            year: 2024,
            type: 'ONA',
            episodes: 16,
            release_status: 'FINISHED',
          }]
        : /волшебник ледяного клинка/iu.test(query)
        ? [{ id: 4242, title: 'Волшебник ледяного клинка правит миром 2', type: 'TV', episodes: 12, exact_alias_match: true }]
        : /расхититель/iu.test(query)
      ? [{
        id: 4242,
        title: 'Расхититель гробниц',
        subtitle: 'Tomb Raider',
        slug: 'tomb-raider',
        year: 2024,
        type: 'TV',
        episodes: 12,
        release_status: 'FINISHED',
      }]
        : /одинаковое имя/iu.test(query)
        ? [
          {
            id: 19119,
            title: 'Одинаковое имя',
            subtitle: 'Same Name A',
            slug: 'same-name-a',
            year: 2022,
            type: 'ONA',
            episodes: 16,
            release_status: 'FINISHED',
          },
          {
            id: 19120,
            title: 'Одинаковое имя',
            subtitle: 'Same Name B',
            slug: 'same-name-b',
            year: 2024,
            type: 'TV',
            episodes: 12,
            release_status: 'FINISHED',
          },
        ]
        : /(?:3000|три тысячи)/iu.test(query)
          ? [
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
          ]
          : /saimin jutsu 2/iu.test(query)
            ? [{
              id: 23001,
              title: 'Saimin Jutsu 2',
              subtitle: 'Saimin Jutsu The Animation 2nd',
              slug: 'saimin-jutsu-2',
              year: 2014,
              type: 'OVA',
              episodes: 2,
              release_status: 'FINISHED',
            }]
            : /jitaku keibiin 2/iu.test(query)
              ? [{
                id: 23002,
                title: 'Jitaku Keibiin 2',
                subtitle: 'Jitaku Keibiin 2',
                slug: 'jitaku-keibiin-2',
                year: 2018,
                type: 'OVA',
                episodes: 4,
                release_status: 'FINISHED',
              }]
            : [];
    response.writeHead(200, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    });
    response.end(JSON.stringify({ success: true, data }));
    return;
  }
  if (request.url.startsWith('/api/auth/session-info.php')) {
    sessionInfoRequests += 1;
    finishPopupRead('session', response, () => {
    response.writeHead(200, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    });
    response.end(JSON.stringify(sessionUser
      ? { success: true, user: { ...sessionUser, avatar: '', provider: 'test', nsfw_show: false } }
      : { success: false, error: 'No session' }));
    });
    return;
  }
  if (/^\/api\/anime\/\d+\/match/u.test(request.url)) {
    popupReadGates.taste.reads++;
    if (holdTasteResponses) {
      pendingTasteResponses.push(() => {
        if (response.destroyed) return;
        response.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
        response.end(JSON.stringify({ success: true, data: { has_profile: false, reason: 'guest' } }));
      });
      return;
    }
    response.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
    response.end(JSON.stringify(sessionUser
      ? {
        success: true,
        data: {
          has_profile: true,
          match_percent: sessionUser.id === 953 ? 12 : 87,
          label_key: sessionUser.id === 953 ? 'unlikely' : 'very_likely',
          confidence_label_key: 'high',
        },
      }
      : { success: true, data: { has_profile: false, reason: 'guest' } }));
    return;
  }
  if (request.url.startsWith('/api/anime/status.php')) {
    if (request.method === 'POST') {
      let body = '';
      request.on('data', (chunk) => { body += chunk; });
      request.on('end', () => {
        let payload;
        try { payload = JSON.parse(body); } catch { payload = { raw: body }; }
        if (!sessionUser || payload.expected_user_id !== sessionUser.id) {
          response.writeHead(409, { 'content-type': 'application/json; charset=utf-8' });
          response.end(JSON.stringify({ success: false, error: 'sync_account_changed' }));
          return;
        }
        statusPosts.push(payload);
        watchStatus = payload.status;
        response.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
        response.end(JSON.stringify({ success: true, data: { status: watchStatus } }));
      });
      return;
    }
    response.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
    response.end(JSON.stringify({ success: true, data: { status: watchStatus } }));
    return;
  }
  if (['/api/extension/diagnostic.php', '/api/extension/page-report.php'].includes(request.url)) {
    let body = '';
    request.on('data', (chunk) => { body += chunk; });
    request.on('end', () => {
      try { diagnosticPosts.push(JSON.parse(body)); } catch { diagnosticPosts.push({ raw: body }); }
      response.writeHead(204);
      response.end();
    });
    return;
  }
  if (request.url.startsWith('/__test/diagnostics')) {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify(diagnosticPosts));
    return;
  }
  if (request.url === '/api/extension/progress-import.php' && request.method === 'POST') {
    let body = '';
    request.on('data', chunk => { body += chunk; });
    request.on('end', () => {
      const { expected_user_id, operation, positions } = JSON.parse(body);
      if (expected_user_id !== sessionUser?.id) {
        response.writeHead(409).end();
        return;
      }
      const results = positions.map(row => {
        const newer = progressPosts.some(post => post.anime_id === row.anime_id
          && Date.parse(progressSavedAt.get(post)) >= row.observed_at_ms);
        if (newer) return { anime_id: row.anime_id, result: 'server_newer' };
        if (operation === 'preview') return { anime_id: row.anime_id, result: 'ready' };
        progressPosts.push(row);
        progressSavedAt.set(row, new Date(row.observed_at_ms).toISOString());
        return { anime_id: row.anime_id, result: 'imported' };
      });
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ user_id: expected_user_id, positions: results }));
    });
    return;
  }
  if (request.url.startsWith('/api/extension/progress.php')) {
    if (request.method === 'GET') {
      progressReadCount++;
      const query = new URL(request.url, 'http://localhost').searchParams;
      if (!sessionUser || Number(query.get('expected_user_id')) !== sessionUser.id) {
        response.writeHead(409, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ error: 'sync_account_changed' }));
        return;
      }
      const shape = (p) => ({
        episode: p.episode ?? null,
        position_sec: p.position_sec,
        duration_sec: p.duration_sec ?? null,
        voice: p.voice || '',
        watched_at: progressSavedAt.get(p),
        ...(p.anime_id === 4343 ? { title: 'Account-only anime', title_ru: 'Аниме из аккаунта' } : {}),
      });
      response.writeHead(200, { 'content-type': 'application/json' });
      if (query.get('all')) {
        const map = {};
        for (const p of progressPosts) map[String(p.anime_id)] = shape(p);
        response.end(JSON.stringify({ progress_all: map }));
        return;
      }
      const animeId = Number(query.get('anime_id'));
      const last = [...progressPosts].reverse().find((p) => p.anime_id === animeId);
      response.end(JSON.stringify({ progress: last ? shape(last) : null }));
      return;
    }
    let body = '';
    request.on('data', (chunk) => { body += chunk; });
    request.on('end', () => {
      let payload;
      try { payload = JSON.parse(body); } catch { payload = { raw: body }; }
      if (!sessionUser || payload.expected_user_id !== sessionUser.id) {
        response.writeHead(409, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ error: 'sync_account_changed' }));
        return;
      }
      if (failProgressPosts) {
        response.writeHead(500, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ error: 'temporary_test_failure' }));
        return;
      }
      progressPostsInFlight += 1;
      maxProgressPostsInFlight = Math.max(maxProgressPostsInFlight, progressPostsInFlight);
      const generation = resetGeneration;
      setTimeout(() => {
        if (generation === resetGeneration) {
          progressPosts.push(payload);
          progressSavedAt.set(payload, new Date().toISOString());
          progressPostsInFlight -= 1;
        }
        response.writeHead(204);
        response.end();
      }, 250);
    });
    return;
  }
  if (request.url.startsWith('/__test/progress-read-count')) {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ reads: progressReadCount }));
    return;
  }
  if (request.url.startsWith('/__test/progress')) {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify(progressPosts));
    return;
  }
  // Test-only control endpoints for the e2e spec.
  if (request.url.startsWith('/__test/popup-read-gate')) {
    const query = new URL(request.url, 'http://localhost').searchParams;
    const kind = query.get('kind');
    const gate = popupReadGates[kind];
    if (!gate) { response.writeHead(400); response.end('{}'); return; }
    if (query.has('status')) gate.status = Number(query.get('status'));
    if (query.get('hold') === '1') gate.held = true;
    if (query.get('hold') === '0') releasePopupReads(kind);
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ held: gate.held, pending: gate.pending.length, status: gate.status,
      reads: kind === 'session' ? sessionInfoRequests : gate.reads }));
    return;
  }
  if (request.url.startsWith('/__test/session')) {
    const query = new URL(request.url, 'http://localhost').searchParams;
    const on = query.get('on') === '1';
    const userId = Number(query.get('user') || 18);
    sessionUser = on ? { id: userId, name: query.get('name') || (userId === 953 ? 'Demo YooKassa' : 'TestUser') } : null;
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ ok: true, sessionUser }));
    return;
  }
  if (request.url.startsWith('/__test/fail-progress-writes')) {
    failProgressPosts = new URL(request.url, 'http://localhost').searchParams.get('on') === '1';
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ ok: true, failProgressPosts }));
    return;
  }
  if (request.url.startsWith('/__test/taste-hold')) {
    const on = new URL(request.url, 'http://localhost').searchParams.get('on');
    if (on === '1') holdTasteResponses = true;
    if (on === '0') releaseTasteResponses();
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ pending: pendingTasteResponses.length }));
    return;
  }
  if (request.url.startsWith('/__test/reset')) {
    for (const kind of Object.keys(popupReadGates)) {
      popupReadGates[kind].reads = 0;
      popupReadGates[kind].status = 503;
      releasePopupReads(kind);
      popupReadGates[kind].status = 200;
    }
    cycleHistoryEnabled = false; cycleMovie = false; cycleCompleted = 1; cycleCompletedResume = null;
    cycleImportEmpty = false;
    failCycleWrites = false;
    rejectCycleWrites = false;
    rejectedCyclePosts = 0;
    lastCycleCompletion = null;
    finalPositionReceipt = null;
    cycleRepairEnabled = false; cycleCurrent = null; cycleVersion = 0; cycleGeneration = 0; cyclePosts.length = 0;
    cycleUpdatedAt = null; cycleOmitDate = false;
    cycleLoseNextAck = false; cycleLoseSettlementAck = false; cycleSettlementPosts.length = 0;
    releaseTasteResponses();
    sessionUser = null;
    watchStatus = null;
    sessionInfoRequests = 0;
    searchRequests = 0;
    searchQueries.length = 0;
    statusPosts.length = 0;
    diagnosticPosts.length = 0;
    progressPosts.length = 0;
    progressReadCount = 0;
    resetGeneration += 1;
    progressPostsInFlight = 0;
    maxProgressPostsInFlight = 0;
    failProgressPosts = false;
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ ok: true }));
    return;
  }
  if (request.url.startsWith('/__test/status-posts')) {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify(statusPosts));
    return;
  }
  if (request.url.startsWith('/__test/watch-status')) {
    const value = new URL(request.url, 'http://localhost').searchParams.get('value');
    watchStatus = value === 'null' ? null : value;
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ ok: true, watchStatus }));
    return;
  }
  if (request.url.startsWith('/__test/request-counts')) {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({
      search: searchRequests,
      searchQueries,
      sessionInfo: sessionInfoRequests,
      statusPosts: statusPosts.length,
      diagnostics: diagnosticPosts.length,
      maxProgressPostsInFlight,
    }));
    return;
  }
  const mediaPath = request.url.split('?')[0];
  if (mediaPath === '/episode.mp4' || mediaPath === '/ad.mp4') {
    const file = path.join(__dirname, mediaPath.slice(1));
    const size = fs.statSync(file).size;
    const range = request.headers.range;
    if (range) {
      const match = range.match(/bytes=(\d+)-(\d*)/u);
      const start = Number(match?.[1] || 0);
      const end = match?.[2] ? Number(match[2]) : size - 1;
      response.writeHead(206, {
        'content-type': 'video/mp4',
        'accept-ranges': 'bytes',
        'content-range': `bytes ${start}-${end}/${size}`,
        'content-length': end - start + 1,
        'cache-control': 'no-store',
      });
      fs.createReadStream(file, { start, end }).pipe(response);
      return;
    }
    response.writeHead(200, {
      'content-type': 'video/mp4',
      'accept-ranges': 'bytes',
      'content-length': size,
      'cache-control': 'no-store',
    });
    fs.createReadStream(file).pipe(response);
    return;
  }
  const found = pages[request.url] || pages[mediaPath];
  const [contentType, body] = found || ['text/plain', 'not found'];
  response.writeHead(found ? 200 : 404, {
    'content-type': contentType,
    'cache-control': 'no-store',
  });
  response.end(typeof body === 'string' ? body.replaceAll(':4187', `:${fixturePort}`) : body);
});

// The page, its player and a site nobody has seen yet live on different loopback
// addresses. Listening only there keeps the pages off the network and Windows
// from asking about it.
const listeners = ['127.0.0.1', '127.0.0.2', '127.0.0.3'].map((host, index) =>
  [index ? http.createServer(server.listeners('request')[0]) : server, host]);

async function startFixtureServer() {
  try {
    for (const [listener, host] of listeners) {
      if (listener.listening) continue;
      await new Promise((resolve, reject) => {
        listener.once('error', reject);
        listener.listen(fixturePort, host, () => {
          listener.off('error', reject);
          resolve();
        });
      });
    }
  } catch (error) {
    await stopFixtureServer();
    throw error;
  }
}

async function stopFixtureServer() {
  await Promise.all(listeners.filter(([listener]) => listener.listening).map(([listener]) => new Promise((resolve) => {
    listener.close(resolve);
    listener.closeAllConnections();
  })));
}

if (require.main === module) {
  void startFixtureServer().catch((error) => {
    console.error(error);
    process.exit(1);
  });

  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.on(signal, () => void stopFixtureServer().then(() => process.exit(0)));
  }
}

module.exports = { startFixtureServer, stopFixtureServer, createListMarksFixture };
