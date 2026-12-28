(function initListMarks(global) {
  const PREF_KEY = 'list-marks';
  const DEFAULT_ENABLED = true;
  const MAX_KEYS = 80;
  const MAX_KEY_LENGTH = 540;

  function keyFor(title) {
    const key = title.normalize('NFKC').toLowerCase().replace(/ё/gu, 'е')
      .replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ').trim();
    return [...key].length >= 3 ? key : '';
  }

  function titleKeys(title) {
    const clean = title.normalize('NFKC').replace(/\[\s*\d+\s*[-–]\s*\d+\s+(?:из|of)\s+\d+\s*\]/giu, '');
    const parts = clean.trim().split(/\s+\/\s+/u).map(keyFor);
    return parts.every(key => key && key.length <= MAX_KEY_LENGTH) ? [...new Set(parts)] : [];
  }

  function validKey(key) {
    return typeof key === 'string' && key.length <= MAX_KEY_LENGTH && key !== '' && keyFor(key) === key;
  }

  function buildIndex(payload, userId) {
    if (payload?.version !== 1 || payload.user_id !== userId || typeof payload.truncated !== 'boolean'
      || !Array.isArray(payload.items) || payload.items.length > 3000) return null;
    const index = new Map();
    const conflicts = new Set();
    for (const item of payload.items) {
      if (!Number.isSafeInteger(item?.anime_id) || item.anime_id < 1
        || !['completed', 'watching'].includes(item.status) || !Array.isArray(item.keys)
        || item.keys.length < 1 || item.keys.length > 6
        || item.keys.some(key => !validKey(key))
        || (item.episode !== null && (item.status !== 'watching'
          || !Number.isSafeInteger(item.episode) || item.episode < 1))) return null;
      const mark = { animeId: item.anime_id, status: item.status, episode: item.episode };
      for (const key of item.keys) {
        if (index.has(key)) conflicts.add(key);
        else index.set(key, mark);
      }
    }
    for (const key of conflicts) index.delete(key);
    return index;
  }

  function resolveMark(keys, index) {
    const found = keys.map(key => index.get(key));
    if (!found.length || !found[0] || found.some(mark => mark?.animeId !== found[0].animeId)) return null;
    const { status, episode } = found[0];
    return status === 'completed' || episode !== null ? { status, episode } : null;
  }

  global.AniRekoListMarks = Object.freeze({
    PREF_KEY, DEFAULT_ENABLED, MAX_KEYS, keyFor, titleKeys, validKey, buildIndex, resolveMark,
  });
})(globalThis);
