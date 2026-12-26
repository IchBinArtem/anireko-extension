// The report a user sends with one click from the popup. It is the only request
// that carries a page address, so everything that goes into it is built here.
(function initPageReport(global) {
  'use strict';

  const URL_MAX = 2000;
  const KINDS = ['anime_missing', 'player_missing'];
  // The site applies the same rules again (anirekoReportSecretPair).
  // api_key, api_key[], api_key[0] and user[api_key] are the same secret; keyword and author are not.
  const SECRET_KEY = /token|session|sess_?id|(^|[^a-z])sid($|[^a-z])|auth(?!or)|(^|[^a-z])sign|signature|(^|[^a-z])sig($|[^a-z])|key($|[^a-z])|(^|[^a-z])code($|[^a-z])|(^|[^a-z])ticket($|[^a-z])|passw|pwd|secret|e-?mail|jwt/;
  const SECRET_VALUE = /[^ \t\r\n\f\v@]+@[^ \t\r\n\f\v@]+\.[^ \t\r\n\f\v@]+|\/\/[^/?#]*@|(^|[^\w-])eyJ[\w-]+\.[\w-]+\./;

  // Byte by byte, as the site does: decodeURIComponent gives up on addresses in older encodings.
  function decoded(value) {
    return value.replace(/\+/g, ' ').replace(/%([\da-f]{2})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
  }

  function secretKey(key) {
    return SECRET_KEY.test(decoded(key).toLowerCase());
  }

  function secretPair(key, raw) {
    if (secretKey(key)) return true;
    // A value can be another address, escaped once or twice. With a secret anywhere in it, all of it goes.
    let value = raw;
    for (let i = 0; i < 3; i += 1) {
      value = decoded(value);
      if (SECRET_VALUE.test(value)) return true;
      for (const [, inner] of value.matchAll(/([^=?&;#]+)=/g)) if (secretKey(inner)) return true;
    }
    return false;
  }

  // Some sites separate parameters with a semicolon. In a path only the semicolon does.
  const QUERY_SEPARATOR = /(&|;(?=[^&;=]+=(?!=?(?:[&;]|$))))/;
  const PATH_SEPARATOR = /(;(?=[^;=]+=(?!=?(?:;|$))))/;

  function cleanPairs(query, separator) {
    return query.split(separator).map((pair) => {
      const at = pair.indexOf('=');
      if (at < 0 || at === pair.length - 1) return pair;
      const key = pair.slice(0, at);
      return secretPair(key, pair.slice(at + 1)) ? `${key}=removed` : pair;
    }).join('');
  }

  function cleanUrl(value, max = URL_MAX) {
    let url;
    try {
      url = new URL(value);
    } catch {
      return null;
    }
    if (!['http:', 'https:'].includes(url.protocol) || !url.hostname.includes('.')) return null;
    const base = `${url.protocol}//${url.host}${url.pathname.replace(/;[^/]+/g, part => cleanPairs(part, PATH_SEPARATOR))}`;
    if (base.length > max) return null;
    if (url.search.length < 2) return base;
    const full = `${base}?${cleanPairs(url.search.slice(1), QUERY_SEPARATOR)}`;
    return full.length <= max ? full : base;
  }

  function text(value, max) {
    return typeof value === 'string' ? value.replace(/\s+/gu, ' ').trim().slice(0, max) : '';
  }

  function browserLabel(brands, userAgent) {
    // Chromium adds a deliberately odd brand such as "Not_A Brand" to the list.
    const real = (Array.isArray(brands) ? brands : []).filter(item => !/not.?a.?brand/iu.test(item.brand));
    const best = real.find(item => item.brand !== 'Chromium') || real[0];
    if (best) return text(`${best.brand} ${best.version}`, 64);
    return text(/(?:Edg|OPR|YaBrowser|Chrome)\/[\d.]+/u.exec(userAgent || '')?.[0], 64);
  }

  function hasReadablePlayer(state) {
    return Object.values(state?.players || {})
      .some(player => Number.isFinite(player?.duration) && player.duration > 0);
  }

  // The page may have changed between opening the popup and the click.
  function matchesState(kind, state) {
    if (!state?.probe) return false;
    // A name taken from the page that the catalog does not know is a miss as well.
    return kind === 'anime_missing' ? !state.recognition?.title || state.match?.status === 'none'
      : Boolean(state.recognition?.title) && !hasReadablePlayer(state);
  }

  function build({ kind, state, pageTitle, extVersion, browser }) {
    const pageUrl = cleanUrl(state?.pageUrl);
    if (!KINDS.includes(kind) || !pageUrl || !matchesState(kind, state)) return null;
    const probe = state.probe;
    const recognition = state.recognition;
    // Hidden frames are ads and counters. Use them only when nothing else is there.
    const frames = (probe.iframes || []).map(frame => ({ url: cleanUrl(frame.src, 1000), visible: frame.visible !== false }))
      .filter(frame => frame.url);
    const shown = frames.filter(frame => frame.visible);
    const frameUrls = [...new Set((shown.length ? shown : frames).map(frame => frame.url))].slice(0, 10);
    return {
      report_kind: kind,
      page_url: pageUrl,
      page_title: text(pageTitle, 300),
      title: text(recognition?.title, 300),
      episode: Number.isInteger(recognition?.episode) ? recognition.episode : null,
      anime_id: state.match?.status === 'ok' && Number.isInteger(Number(state.match.animeId)) ? Number(state.match.animeId) : null,
      ext_version: text(extVersion, 32),
      browser: text(browser, 64),
      frame_urls: frameUrls,
      probe: {
        videos: probe.videos ?? 0,
        shadowHosts: probe.shadowHosts ?? 0,
        episodeAttrElements: probe.episodeAttrElements ?? 0,
        episodeParsed: probe.episodeParsed ?? null,
        readyState: probe.readyState ?? '',
        customTags: (probe.customTags ?? []).slice(0, 10),
      },
    };
  }

  global.AniRekoPageReport = Object.freeze({ KINDS, cleanUrl, browserLabel, matchesState, build });
})(typeof globalThis !== 'undefined' ? globalThis : self);
