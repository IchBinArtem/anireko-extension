const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');

function load(relativePath, exportedName) {
  const context = vm.createContext({ console, URL });
  const source = fs.readFileSync(path.join(__dirname, '..', relativePath), 'utf8');
  vm.runInContext(source, context);
  return context[exportedName];
}

const recognition = load('lib/recognition.js', 'AniRekoRecognition');
const progress = load('lib/progress.js', 'AniRekoProgress');

test('long bilingual titles retain a bounded primary name', () => {
  const primary='Русское название '.repeat(8).trim(), secondary='English title '.repeat(8).trim();
  assert.ok((primary+' / '+secondary).length>180);
  assert.equal(recognition.chooseTitle([`${primary} / ${secondary}`]),primary);
  assert.equal(recognition.chooseTitle(['K / K Project']),'K / K Project');
  assert.equal(recognition.chooseTitle(['x'.repeat(181)]),'');
});

test('Dream Cast release and selected episode are narrow and unambiguous', () => {
  assert.equal(recognition.dreamCastRelease('dreamerscast.com','/home/release/621-test'),true);
  assert.equal(recognition.dreamCastRelease('notdreamerscast.com','/home/release/621-test'),false);
  assert.equal(recognition.dreamCastRelease('dreamerscast.com','/'),false);
  assert.equal(recognition.uniqueSelectedEpisode(['Серия 2','Серия 2']),2);
  assert.equal(recognition.uniqueSelectedEpisode(['Серия 1','Серия 2']),null);
  assert.equal(recognition.uniqueSelectedEpisode(['Серия 1-2']),null);
  assert.equal(recognition.uniqueSelectedEpisode([]),null);
});

test('alternatives are bounded, Unicode preserving, deduplicated and contain no URL or markup', () => {
  assert.deepEqual(Array.from(recognition.normalizeAlternativeTitles([
    ' Primary ', 'Hantsu x Trash', 'HANTSU X TRASH', '…', '<b>Other</b>',
    'https://example.test', 'ハンツー×トラッシュ', 'Third', 'Fourth', 'Fifth',
  ], 'Primary')), ['Hantsu x Trash', 'ハンツー×トラッシュ', 'Third', 'Fourth']);
});

test('parses episode numbers from common label shapes', () => {
  assert.equal(recognition.parseEpisode(['Эпизод №7']), 7);
  assert.equal(recognition.parseEpisode(['2 серия']), 2);
  assert.equal(recognition.parseEpisode(['Серия 12 (1080p)']), 12);
  assert.equal(recognition.parseEpisode(['Episode 3']), 3);
  assert.equal(recognition.parseEpisode(['ep. 5']), 5);
});

test('episode labels skip out-of-range values and preserve later valid evidence', () => {
  assert.equal(recognition.parseEpisode(['Серия 0', '5001 серия', 'Episode 9999']), null);
  assert.equal(recognition.parseEpisode(['Серия 0', '5001 серия', 'Episode 1']), 1);
  assert.equal(recognition.parseEpisode(['Episode 9999 / Episode 8']), 8);
  assert.equal(recognition.parseEpisode(['5000 серия']), 5000);
  assert.equal(recognition.parseEpisode(['Серия 3', 'Серия 4']), 3);
  assert.equal(recognition.episodeFromPlayerMessage({ type: 'episodeChange', data: {
    episodeNumber: 'Episode 9999', episode: 5000,
  } }), 5000);
});

test('parses live episode signals from player custom events', () => {
  assert.equal(recognition.episodeFromEventDetail({ episodeNumber: 8 }), 8);
  assert.equal(recognition.episodeFromEventDetail({ episode: { name: '12' } }), 12);
  assert.equal(recognition.episodeFromEventDetail({ episode_number: '5' }), 5);
  assert.equal(recognition.episodeFromEventDetail({ episodeNumber: 'Episode 7' }), null);
  assert.equal(recognition.episodeFromEventDetail({ episodeNumber: 0 }), null);
});

test('parses generic iframe episode messages and rejects unrelated messages', () => {
  assert.equal(recognition.episodeFromPlayerMessage({ eventType: 'selectEpisode', data: '8' }, 1), 8);
  assert.equal(recognition.episodeFromPlayerMessage({
    eventType: 'episodeChangedInFullscreen',
    data: { episodeName: '12' },
  }, 1), 12);
  assert.equal(recognition.episodeFromPlayerMessage({ eventType: 'nextEpisode' }, 8), 9);
  assert.equal(recognition.episodeFromPlayerMessage({ eventType: 'prevEpisode' }, 8), 7);
  assert.equal(recognition.episodeFromPlayerMessage({ eventType: 'timeupdate', data: 77 }, 8), null);
  assert.equal(recognition.episodeFromPlayerMessage({ eventType: 'selectEpisode', data: 'Episode 7' }, 1), null);
});

test('parses an unambiguous episode from a player URL only', () => {
  assert.equal(recognition.episodeFromPlayerUrl('https://player.example/season/2?episode=8'), 8);
  assert.equal(recognition.episodeFromPlayerUrl('https://player.example/watch?EPISODE-NUMBER=12'), 12);
  assert.equal(recognition.episodeFromPlayerUrl('https://player.example/watch?ep=5&episode=5'), 5);
  assert.equal(recognition.episodeFromPlayerUrl('https://player.example/watch?seria=3'), 3);
  assert.equal(recognition.episodeFromPlayerUrl('https://player.example/watch?episode=5&episode=6'), null);
  assert.equal(recognition.episodeFromPlayerUrl('https://player.example/watch?only_episode=true'), null);
  assert.equal(recognition.episodeFromPlayerUrl('https://player.example/watch?id=8&season=2&time=170'), null);
  assert.equal(recognition.episodeFromPlayerUrl('https://player.example/watch#episode=8'), null);
  assert.equal(recognition.episodeFromPlayerUrl('https://player.example/watch?episode=0'), null);
  assert.equal(recognition.episodeFromPlayerUrl('https://player.example/watch?episode=99999'), null);
  assert.equal(recognition.episodeFromPlayerUrl('https://player.example/watch?episode=8.5'), null);
  assert.equal(recognition.episodeFromPlayerUrl('not a URL'), null);
});

test('reads the episode from the path of a player that has no episode parameter', () => {
  const read = recognition.episodeFromPlayerUrl;
  assert.equal(read('https://yummyplayer.me/player/26356/3?default_audio=491&hide=audioSelector%2CepisodeSelector&parent_origin=*&skip_button=%5Bopening%5D16-80'), 3);
  assert.equal(read('https://yummyplayer.me/player/26356/12/'), 12);
  assert.equal(read('https://yummyplayer.me/player/26356/12?episode=12'), 12);
  assert.equal(read('https://yummyplayer.me/player/26356/12?episode=11'), null);
  assert.equal(read('https://yummyplayer.me/player/26356'), null);
  assert.equal(read('https://yummyplayer.me/player/26356/0'), null);
  assert.equal(read('https://yummyplayer.me/player/26356/9999'), null);
  assert.equal(read('https://yummyplayer.me/player/26356/3/extra'), null);
  assert.equal(read('https://player.example/player/26356/3'), null);
  assert.equal(read('https://yummyplayer.me.player.example/player/26356/3'), null);
});

test('normalizes explicitly labeled voice controls and rejects selector noise', () => {
  assert.equal(recognition.normalizeVoiceLabel('Озвучка AniDUB (10 эп.)', true), 'AniDUB');
  assert.equal(recognition.normalizeVoiceLabel('Translation: AniTime Voice', true), 'AniTime Voice');
  assert.equal(recognition.normalizeVoiceLabel('AniLibria'), 'AniLibria');
  assert.equal(recognition.normalizeVoiceLabel('Плеер Kodik (10 эп.)', true), '');
  assert.equal(recognition.normalizeVoiceLabel('translations: false', true), '');
  assert.equal(recognition.normalizeVoiceLabel('720', true), '');
});

test('does not misparse episode from unrelated words', () => {
  assert.equal(recognition.parseEpisode(['сериал 1080']), null);
  assert.equal(recognition.parseEpisode(['deep 5 dive']), null);
  assert.equal(recognition.parseEpisode(['september 12']), null);
  assert.equal(recognition.parseEpisode(['смотреть в 720p']), null);
});

test('detects episode markers with word boundaries', () => {
  assert.equal(recognition.hasEpisodeMarker('2 серия'), true);
  assert.equal(recognition.hasEpisodeMarker('Эпизоды'), true);
  assert.equal(recognition.hasEpisodeMarker('сериал'), false);
  assert.equal(recognition.hasEpisodeMarker('deep dive'), false);
  assert.equal(recognition.hasEpisodeMarker('September'), false);
});

test('normalizes titles: episode fragments, prefixes and suffixes', () => {
  assert.equal(recognition.normalizeTitle('Магическая битва 7 серия'), 'Магическая битва');
  assert.equal(recognition.normalizeTitle('Атака титанов — смотреть аниме онлайн'), 'Атака титанов');
  assert.equal(recognition.normalizeTitle('Чёрная кошка и класс ведьм аниме'), 'Чёрная кошка и класс ведьм');
  assert.equal(recognition.normalizeTitle('аниме Наруто'), 'Наруто');
});

test('chooseTitle picks the first meaningful candidate', () => {
  assert.equal(
    recognition.chooseTitle(['', 'Расхититель гробниц аниме', 'fallback']),
    'Расхититель гробниц'
  );
});

test('page title selection skips a repeated site-brand H1 for an episode heading', () => {
  assert.equal(
    recognition.choosePageTitle({
      headings: ['Hentaimama', 'Hentaimama', 'Saimin Jutsu 2 - Episode 1'],
      ogTitle: 'Saimin Jutsu 2 Episode 1',
      documentTitle: 'Stream Saimin Jutsu 2 Episode 1 with English subs – Hentaimama',
    }),
    'Saimin Jutsu 2',
  );
});

test('page title selection does not promote an episode heading from recommendations', () => {
  assert.equal(
    recognition.choosePageTitle({
      primaryHeadings: ['Saimin Jutsu The Animation'],
      headings: [
        'Saimin Jutsu The Animation',
        'Jitaku Keibiin 2 - Episode 3',
      ],
      ogTitle: 'Saimin Jutsu The Animation',
      documentTitle: 'Saimin Jutsu The Animation',
    }),
    'Saimin Jutsu The Animation',
  );
});

test('page title selection fails closed when only a secondary episode heading exists', () => {
  assert.equal(
    recognition.choosePageTitle({
      headings: ['Jitaku Keibiin 2 - Episode 3'],
    }),
    '',
  );
});

test('handles aggregator dual-title with progress block (animevost style)', () => {
  assert.equal(
    recognition.chooseTitle(['Игра лжецов / Liar Game [1-14 из 24+]']),
    'Игра лжецов'
  );
  assert.equal(recognition.normalizeTitle('Наруто [ТВ-1]'), 'Наруто');
  assert.equal(
    recognition.normalizeTitle('Компания «Маги-Люмьер» 2 | AniLiberty'),
    'Компания «Маги-Люмьер» 2'
  );
  // Оба хвоста сразу: pipe снимается первым, потом bracket ($-anchored).
  assert.equal(recognition.normalizeTitle('Наруто [ТВ-1] | AniLiberty'), 'Наруто');
  // Одиночный тайтл без слэша не режется.
  assert.equal(recognition.chooseTitle(['Стальной алхимик']), 'Стальной алхимик');
});

test('calculates progress and the 80 percent threshold', () => {
  assert.equal(progress.calculateProgress(80, 100), 0.8);
  assert.equal(progress.isWatched(79.9, 100), false);
  assert.equal(progress.isWatched(80, 100), true);
  assert.equal(progress.calculateProgress(1, 0), null);
});
