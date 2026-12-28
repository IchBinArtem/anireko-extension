(function initActivity(global) {
  function dateKey(date) {
    return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
  }

  function plain(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const prototype = Object.getPrototypeOf(value);
    return prototype === null || (Object.getPrototypeOf(prototype) === null &&
      Object.getOwnPropertyDescriptor(prototype, 'constructor')?.value?.name === 'Object');
  }

  function ownValue(object, key) {
    const descriptor = Object.getOwnPropertyDescriptor(object, key);
    return descriptor && 'value' in descriptor ? descriptor.value : undefined;
  }

  function timestamp(value) {
    if (typeof value !== 'string' || value.length > 40) return false;
    const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/.exec(value);
    if (!match) return false;
    const [, year, month, day, hour, minute, second, zone] = match;
    const days = new Date(Date.UTC(Number(year), Number(month), 0)).getUTCDate();
    if (+month < 1 || +month > 12 || +day < 1 || +day > days || +hour > 23 ||
        +minute > 59 || +second > 59 || (zone !== 'Z' &&
        (+zone.slice(1, 3) > 23 || +zone.slice(4, 6) > 59))) return false;
    const time = Date.parse(value);
    return Number.isFinite(time);
  }

  // A bad or incomplete snapshot must never replace a known-good cache.
  function normalizeProgressMap(input) {
    try {
      if (!plain(input)) return null;
      const result = {};
      let count = 0;
      for (const key in input) {
        if (!Object.prototype.hasOwnProperty.call(input, key)) continue;
        if (++count > 500 || !/^[1-9]\d*$/.test(key) || !Number.isSafeInteger(Number(key))) return null;
        const row = ownValue(input, key);
        if (!plain(row)) return null;
        const episode = ownValue(row, 'episode');
        const position = ownValue(row, 'position_sec');
        const duration = ownValue(row, 'duration_sec');
        const voice = ownValue(row, 'voice');
        const watchedAt = ownValue(row, 'watched_at');
        if (!(episode === null || (Number.isInteger(episode) && episode >= 1 && episode <= 5000)) ||
            !(typeof position === 'number' && Number.isFinite(position) && position >= 0 && position <= 259200) ||
            !(duration === null || (typeof duration === 'number' && Number.isFinite(duration) && duration >= 1 && duration <= 259200)) ||
            !(voice === null || (typeof voice === 'string' && voice.length <= 200 && Array.from(voice).length <= 100)) ||
            !timestamp(watchedAt)) return null;
        const normalized = { episode, position_sec: position, duration_sec: duration, voice, watched_at: watchedAt };
        for (const field of ['title', 'title_ru']) {
          const descriptor = Object.getOwnPropertyDescriptor(row, field);
          if (descriptor) {
            if (!('value' in descriptor) || typeof descriptor.value !== 'string' || descriptor.value.length > 600 || Array.from(descriptor.value).length > 300) return null;
            normalized[field] = descriptor.value;
          }
        }
        result[key] = normalized;
      }
      return result;
    } catch (_) { return null; }
  }

  function accountDays(cache, expectedUserId, now = new Date(), locale = 'ru') {
    void locale;
    try {
      if (!plain(cache) || expectedUserId == null || ownValue(cache, 'userId') !== expectedUserId ||
          !(now instanceof Date) || !Number.isFinite(now.getTime())) return {};
      if (ownValue(cache, 'authRejectedUserId') === expectedUserId &&
          [401, 409].includes(ownValue(cache, 'authRejectedStatus'))) return {};
      const progress = normalizeProgressMap(ownValue(cache, 'byAnime'));
      if (!progress) return {};
      const today = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 12);
      const first = new Date(today);
      first.setDate(today.getDate() - 83);
      const firstKey = dateKey(first);
      const todayKey = dateKey(today);
      const days = {};
      for (const [id, row] of Object.entries(progress)) {
        if (Date.parse(row.watched_at) > now.getTime()) continue;
        const key = dateKey(new Date(row.watched_at));
        if (key < firstKey || key > todayKey) continue;
        const bucket = days[key] || (days[key] = { records: [], count: 0, partial: false });
        bucket.count++;
        if (bucket.records.length < 32) bucket.records.push({
          animeId: Number(id), savedAt: row.watched_at, episode: row.episode,
          position: row.position_sec, duration: row.duration_sec, voice: row.voice,
          ...(row.title === undefined ? {} : { title: row.title }),
          ...(row.title_ru === undefined ? {} : { title_ru: row.title_ru }),
        });
        else bucket.partial = true;
      }
      return days;
    } catch (_) { return {}; }
  }

  // Missing browser observations are unknown, not proof of inactivity.
  function calendar(history, now = new Date(), weeks = 12, accountDays = {}) {
    const length = Math.max(1, Math.min(12, Math.trunc(weeks) || 12)) * 7;
    const today = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 12);
    return Array.from({ length }, (_, index) => {
      const date = new Date(today);
      date.setDate(today.getDate() - length + 1 + index);
      const key = dateKey(date);
      const raw = history?.days?.[key]?.watchedSeconds;
      const seconds = typeof raw === 'number' && Number.isFinite(raw) && raw >= 0 ? raw : null;
      const bucket = accountDays?.[key];
      return {
        key, date, seconds, today: index === length - 1,
        accountRecords: Array.isArray(bucket?.records) ? bucket.records : [],
        accountCount: Number.isSafeInteger(bucket?.count) && bucket.count >= 0 ? bucket.count : 0,
        accountPartial: bucket?.partial === true,
        level: seconds === null ? null : seconds === 0 ? 0
          : seconds < 900 ? 1 : seconds < 1800 ? 2 : seconds < 3600 ? 3 : 4,
      };
    });
  }

  function resumePoint(record) {
    if (!record || typeof record !== 'object' || Array.isArray(record)) return null;
    if (Object.hasOwn(record, 'resumePoint')) return record.resumePoint;
    // Older builds stored one endpoint per episode.
    return record.completed || record.watchedSeconds == null || record.watchedSeconds >= 60
      ? record : null;
  }

  function completedResume(snapshot, animeId) {
    if (snapshot?.history_adopted !== true || snapshot.readiness !== 'ready'
      || snapshot.requested_anime_id !== animeId || snapshot.foreground?.cycle_id !== null
      || snapshot.page?.cycles_has_more === true) return null;
    const historyIds = new Set((Array.isArray(snapshot.origins) ? snapshot.origins : [])
      .filter(origin => origin.anime_id === animeId).map(origin => origin.history_id));
    if (snapshot.start_anime_id === animeId) historyIds.add(snapshot.primary_history_id);
    let latest = null;
    for (const row of Array.isArray(snapshot.cycles) ? snapshot.cycles : []) {
      const { history_id: historyId, cycle } = row || {};
      if (!historyId || !historyIds.has(historyId) || cycle?.anime_id !== animeId || cycle.status !== 'completed'
        || !Number.isSafeInteger(cycle.position_sec) || cycle.position_sec < 1 || cycle.position_sec > 259200
        || (cycle.episode !== null && (!Number.isSafeInteger(cycle.episode) || cycle.episode < 1 || cycle.episode > 5000))
        || (cycle.voice !== null && (typeof cycle.voice !== 'string' || Array.from(cycle.voice).length > 100))
        || typeof cycle.ended_at !== 'string' || cycle.ended_at !== cycle.updated_at) continue;
      const at = Date.parse(cycle.ended_at);
      if (!Number.isFinite(at) || latest?.at >= at) continue;
      latest = { episode: cycle.episode, position: cycle.position_sec, voice: cycle.voice, at, cycle: true };
    }
    return latest;
  }

  function cycleResume(projection, userId, animeId) {
    const unavailable = reason => ({ point: null, reason });
    const snapshot = projection?.snapshot;
    if (snapshot?.history_adopted !== true) return unavailable('history-not-adopted');
    if (!Number.isSafeInteger(animeId) || animeId < 1 || !Number.isSafeInteger(userId) || userId < 1
      || snapshot.user_id !== userId || snapshot.requested_anime_id !== animeId) return unavailable('identity-mismatch');
    if (projection.pending) return unavailable('pending');
    if (snapshot.readiness !== 'ready') return unavailable('not-ready');
    if (!Array.isArray(snapshot.origins)) return unavailable('invalid-origins');
    let resume = null;
    const uuid = (value) => typeof value === 'string'
      && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
    const origins = new Map();
    for (const origin of [...snapshot.origins, ...(snapshot.selected_origin ? [snapshot.selected_origin] : [])]) {
      if (!uuid(origin?.history_id) || !Number.isSafeInteger(origin.anime_id) || origin.anime_id < 1
        || origin.state?.anime_id !== origin.anime_id || !Number.isSafeInteger(origin.state.version)
        || origin.state.version < 0) return unavailable('invalid-origin');
      const current = origin.state.current;
      if (current !== null && (!current || !uuid(current.cycle_id)
        || !['active', 'paused'].includes(current.status)
        || !['watching', 'rewatching'].includes(current.kind)
        || !Number.isSafeInteger(current.position_sec) || current.position_sec < 0 || current.position_sec > 259200
        || (current.episode !== null && (!Number.isSafeInteger(current.episode) || current.episode < 1 || current.episode > 5000))
        || (current.voice !== null && (typeof current.voice !== 'string' || Array.from(current.voice).length > 100)))) return unavailable('invalid-current');
      const key = origin.history_id + ':' + origin.anime_id;
      const signature = JSON.stringify([origin.state.version, current && [
        current.cycle_id, current.status, current.kind, current.tracked_start_ordinal,
        current.episode, current.position_sec, current.duration_sec, current.voice]]);
      if (origins.has(key) && origins.get(key).signature !== signature) return unavailable('conflicting-origin');
      origins.set(key, { origin, signature });
    }
    const open = [...origins.values()].map(({ origin }) => origin).filter(origin => origin.state.current);
    const foreground = snapshot.foreground?.cycle_id;
    let selected = null;
    if (uuid(foreground)) {
      const matches = open.filter(origin => origin.anime_id === animeId
        && origin.state.current.status === 'active' && origin.state.current.cycle_id === foreground);
      if (matches.length !== 1) return unavailable('foreground-mismatch');
      selected = matches[0];
    } else if (foreground === null) {
      const page = snapshot.page;
      if (page?.has_more !== false || page.next !== null || !Number.isSafeInteger(page.origins_total)
        || page.origins_total !== origins.size) return unavailable('incomplete-origins');
      if (open.length === 0) resume = completedResume(snapshot, animeId);
      else if (open.length === 1 && open[0].anime_id === animeId
        && open[0].state.current.status === 'paused') selected = open[0];
      else return unavailable('ambiguous-open-cycle');
    } else return unavailable('invalid-foreground');
    if (selected) {
      const current = selected.state.current;
      resume = { episode: current.episode, position: current.position_sec, duration: current.duration_sec, voice: current.voice,
        at: NaN, cycle: true };
      // Historical pagination can omit this row. Its update time is not watch time.
      const rows = (Array.isArray(snapshot.cycles) ? snapshot.cycles : []).filter(row =>
        row?.history_id === selected.history_id && row.cycle?.anime_id === selected.anime_id
        && row.cycle.cycle_id === current.cycle_id && row.cycle.status === current.status
        && ['episode', 'position_sec', 'duration_sec', 'voice'].every(field => row.cycle[field] === current[field]));
      const updatedAt = rows.length === 1 ? rows[0].cycle.updated_at : null;
      if (typeof updatedAt === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(updatedAt)) {
        const timestamp = Date.parse(updatedAt);
        if (Number.isFinite(timestamp) && new Date(timestamp).toISOString().replace('.000Z', 'Z') === updatedAt) {
          resume.at = timestamp;
        }
      }
      if (current.position_sec <= 0) resume = null;
    }
    return resume ? { point: resume, reason: null }
      : unavailable(selected ? 'zero-position' : 'no-completed-point');
  }

  function dayDetails(base, extra) {
    const rows = new Map();
    for (const item of [...(Array.isArray(base) ? base : []), ...(Array.isArray(extra) ? extra : [])]) {
      if (!item || !Number.isFinite(item.watchedSeconds) || item.watchedSeconds < 0) continue;
      const key = JSON.stringify([item.animeId, item.animeId == null ? item.titleKey : null, item.episode, item.voice]);
      const old = rows.get(key);
      rows.set(key, old ? { ...(old.observedAt > item.observedAt ? old : item),
        watchedSeconds: Math.round((old.watchedSeconds + item.watchedSeconds) * 10) / 10 } : item);
    }
    return [...rows.values()];
  }

  function dayEpisodeKeys(base, extra) {
    const keys = new Set(Array.isArray(base?.episodeKeys) ? base.episodeKeys : []);
    for (const detail of Array.isArray(base?.details) ? base.details : []) {
      if (!Number.isSafeInteger(detail?.animeId) || detail.animeId <= 0) continue;
      const suffix = '::' + (detail.episode ?? 'full');
      keys.delete(String(detail.title).toLocaleLowerCase().replace(/\s+/gu, ' ').trim() + suffix);
      keys.add('anime:' + detail.animeId + suffix);
    }
    for (const key of Array.isArray(extra.episodeKeys) ? extra.episodeKeys : []) {
      if (typeof key !== 'string') continue;
      const [source, episode] = key.split('::');
      const id = extra.bindings?.[source];
      keys.add(Number.isSafeInteger(id) ? 'anime:' + id + '::' + episode : key);
    }
    return [...keys];
  }

  function browserDays(history, owner) {
    const local = history?.unbound?.[owner];
    if (!owner || !local?.days) return history;
    const days = { ...history.days };
    for (const [date, extra] of Object.entries(local.days)) {
      if (!Number.isFinite(extra?.watchedSeconds) || extra.watchedSeconds < 0) continue;
      const base = days[date];
      days[date] = {
        watchedSeconds: (base?.watchedSeconds || 0) + extra.watchedSeconds,
        episodeKeys: dayEpisodeKeys(base, extra),
        details: dayDetails(base?.details, Array.isArray(extra.details) ? extra.details.map(item => {
          const id = extra.bindings?.[item?.titleKey];
          return Number.isSafeInteger(id) ? { ...item, animeId: id, titleKey: null } : item;
        }) : []),
        detailsPartial: !Array.isArray(extra.details) || extra.detailsPartial || base?.detailsPartial || Boolean(base && !base.details),
      };
    }
    return { days };
  }

  function resumeRecords(history, animeId, title, sourceKey, owner) {
    const titleKey = String(title).toLocaleLowerCase().replace(/\s+/gu, ' ').trim();
    const scoped = sourceKey && owner ? Object.entries(history?.unbound?.[owner]?.records || {})
      .filter(([key, record]) => record && typeof record === 'object' && !Array.isArray(record)
        && key.startsWith(sourceKey + '::') && (!record.boundId || record.boundId === animeId))
      .map(([, record]) => record) : [];
    // Legacy title-only positions have no source proof. Keep the guest popup fallback,
    // never send them as page hints or substitute them for scoped observations.
    if (animeId === null && sourceKey && (sourceKey.startsWith('visit:') || scoped.length || owner !== 'guest' || !title)) return scoped;
    return scoped.concat(Object.entries(history?.records || {}).filter(([, record]) =>
      record && typeof record === 'object' && !Array.isArray(record)).filter(([key, record]) => animeId !== null
      ? (typeof record?.animeId === 'number' || typeof record?.animeId === 'string') && Number(record.animeId) === animeId
      : key.startsWith(`${titleKey}::`) && record?.animeId == null).map(([, record]) => record));
  }

  function cachedResumeProgress(bulk, userId, animeId) {
    if (!Number.isSafeInteger(userId) || userId < 1 || bulk?.userId !== userId
      || bulk.authRejectedUserId === userId) return null;
    return normalizeProgressMap(bulk.byAnime)?.[animeId] ?? null;
  }

  function resolveResume({ projection, userId, animeId, records, progress }) {
    const cycle = cycleResume(projection, userId, animeId);
    let point = cycle.point;
    if (!point && progress?.position_sec > 0) {
      point = { episode: progress.episode, position: progress.position_sec, duration: progress.duration_sec,
        voice: progress.voice || null, at: Date.parse(progress.watched_at), source: 'account' };
    }
    if (!point || Number.isFinite(point.at) || !point.cycle) {
      for (const record of records) {
        const local = resumePoint(record);
        if (!Number.isFinite(local?.position) || local.position <= 0) continue;
        const at = Number(local.lastWatchedAt) || 0;
        const sameObservation = point && local.episode === point.episode
          && Math.round(local.position) === point.position && (local.voice || null) === point.voice
          && Math.floor(at / 1000) * 1000 === point.at;
        if (!point || (!sameObservation && at > (Number.isFinite(point.at) ? point.at : 0))) {
          point = { episode: local.episode ?? null, position: local.position, duration: local.duration,
            voice: local.voice || null, at, completed: local.completed === true, source: 'browser',
            ...(record.localOwner ? { localOwner: record.localOwner } : {}) };
        }
      }
    }
    const lastLaunch = records.map(record => record?.lastLaunch).filter(Boolean)
      .sort((a, b) => b.lastWatchedAt - a.lastWatchedAt)[0];
    return { point, lastLaunch, cycleReason: cycle.reason };
  }

  global.AniRekoActivity = Object.freeze({ browserDays, calendar, dateKey, normalizeProgressMap, accountDays, resumePoint, completedResume, resumeRecords, cachedResumeProgress, resolveResume });
})(typeof globalThis !== 'undefined' ? globalThis : window);
