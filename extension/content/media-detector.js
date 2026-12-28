(function runMediaDetector() {
  if (globalThis.__anirekoMediaDetectorStarted) return;
  globalThis.__anirekoMediaDetectorStarted = true;
  const progressApi = globalThis.AniRekoProgress;
  const recognitionApi = globalThis.AniRekoRecognition;
  const boundVideos = new WeakSet();
  const connectedVideos = new Set();
  const videoIds = new WeakMap();
  const videoRuntime = new WeakMap();
  const observedShadowRoots = new WeakSet();
  let mediaObserver = null;
  let frameVisibilityTimer = null;
  let frameVisibilitySequence = 0;
  let nextVideoId = 1;
  let lastEpisode = null;
  let eventEpisode = null;
  const relayedEpisodes = new WeakMap();
  let lastVoice = '';
  let metadataSignature = '';
  let resumeTitle = '';
  let observedUrl = '';
  let lastShadowScanAt = 0;
  let shadowPlayer = null;
  let lastPlayerWalkAt = -Infinity;
  let changedSincePlayerWalk = false;
  let playerWalkTimer = null;
  let pollingUndecided = false;
  let playerInteractionReported = false;
  let playerDeadline = null;
  let dreamCastProof = null;
  const supportsNavigation = Boolean(window.navigation?.addEventListener);
  const initialDreamCastUrl = location.href.split('#', 1)[0];
  const initialDreamCastDocument = window === window.top
    && recognitionApi.dreamCastRelease(location.hostname, location.pathname);
  let dreamCastNavigatedAway = false;
  let dreamCastSequence = 0;
  let mediaGeneration = 0;
  let dreamCastLastValidVideo = null;
  let extensionContextAlive = true;
  const documentToken = globalThis.__anirekoDocumentToken ||= globalThis.crypto?.randomUUID?.()
    || `${Date.now()}-${Math.random().toString(36).slice(2)}-${Math.random().toString(36).slice(2)}`;

  let resumeRoute = 0;
  let resumeRouteUrl = location.href.split('#', 1)[0];
  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message?.type === 'anireko-refresh-frame-visibility') {
      if (extensionContextAlive && sender.id === chrome.runtime.id) reportFrameVisibility();
      return;
    }
    if (message?.type === 'anireko-refresh-initial-detector') {
      if (extensionContextAlive && sender.id === chrome.runtime.id) {
        reportFrameVisibility();
        for (const video of connectedVideos) {
          if (video.isConnected) reportPlayerState(video, 'initial-state-refresh');
        }
      }
      return;
    }
    if (message?.type === 'anireko-detector-status') {
      if (extensionContextAlive) {
        refreshResumeRoute();
        sendResponse({ ok: true, documentUrl: location.href, documentToken, resumeRoute });
      }
      return;
    }
    if (message?.type === 'anireko-dismiss-resume-hint') {
      if (extensionContextAlive && window.top === window && message.documentToken === documentToken) {
        refreshResumeRoute();
        if (message.pageRoute !== undefined) {
          if (message.pageRoute !== resumeRouteUrl) return;
          resumeHintShown = true;
          revokeResumeHint?.(undefined, true);
        } else revokeResumeHint?.(message.userId);
      }
      return;
    }
    if (message?.type === 'anireko-resume-hint') {
      if (extensionContextAlive && window.top === window && message.documentToken === documentToken) {
        refreshResumeRoute();
        if (message.resumeRoute === resumeRoute) showResumeHint(message);
      }
      return;
    }
    if (message?.type === 'anireko-await-player') {
      if (extensionContextAlive && window.top === window && message.documentToken === documentToken) awaitPlayer(message.until);
      return;
    }
    if (message?.type !== 'anireko-disable-detector') return;
    extensionContextAlive = false;
    clearTimeout(playerDeadline);
    revokeResumeHint?.(undefined, true);
    mediaObserver?.disconnect();
    if (frameVisibilityTimer) clearInterval(frameVisibilityTimer);
  });

  // «Где остановился» hint: small, once per page load, gone on its own, on
  // the close button or as soon as a video starts. Closed shadow DOM keeps the
  // site's styles out; every value is set as text, never as HTML.
  let resumeHintShown = false;
  let revokeResumeHint = null;
  if (window.top === window) document.addEventListener('play', (event) => {
    refreshResumeRoute();
    // A short silent preview or ad is not the episode: it leaves the hint alone.
    if (event.target?.muted && !(event.target.duration >= 300)) return;
    resumeHintShown = true;
    revokeResumeHint?.(undefined, true);
  }, true);
  function refreshResumeRoute() {
    const route = location.href.split('#', 1)[0];
    if (route === resumeRouteUrl) return;
    resumeRouteUrl = route;
    resumeRoute++;
    revokeResumeHint?.(undefined, true);
    resumeHintShown = false;
  }
  function showResumeHint(hint) {
    if (resumeHintShown || !document.documentElement) return;
    resumeHintShown = true;
    const t = (key, substitutions) => chrome.i18n.getMessage(key, substitutions) || '';
    const clock = (seconds) => {
      const value = Math.max(0, Math.round(Number(seconds) || 0));
      const minutes = String(Math.floor((value % 3600) / 60)).padStart(value >= 3600 ? 2 : 1, '0');
      const tail = `${minutes}:${String(value % 60).padStart(2, '0')}`;
      return value >= 3600 ? `${Math.floor(value / 3600)}:${tail}` : tail;
    };
    const host = document.createElement('div');
    host.setAttribute('data-anireko-resume-hint', '');
    const root = host.attachShadow({ mode: 'closed' });
    const style = document.createElement('style');
    style.textContent = `
      :host { all: initial; position: fixed; right: 20px; bottom: 20px; z-index: 2147483647; }
      .card { box-sizing: border-box; display: grid; grid-template-columns: 30px minmax(0, 1fr) auto; gap: 2px 10px;
        align-items: center; width: min(300px, calc(100vw - 40px)); padding: 10px 10px 11px 12px; border-radius: 14px;
        border: 1px solid rgba(148, 163, 184, .18); background: rgba(17, 24, 39, .96); color: #e8edf5;
        font: 13px/1.35 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; box-shadow: 0 12px 32px rgba(0, 0, 0, .35);
        opacity: 0; transform: translateY(8px); transition: opacity .2s ease, transform .2s ease; cursor: pointer; }
      .card.shown { opacity: 1; transform: none; }
      .icon { grid-row: 1 / span 3; align-self: start; width: 30px; height: 30px; border-radius: 9px; background: rgba(124, 196, 255, .14);
        display: grid; place-items: center; color: #7cc4ff; font-size: 12px; }
      .card.watched .icon { background: rgba(78, 205, 196, .14); color: #4ecdc4; }
      .card.finished { border-color: rgba(52, 211, 153, .5);
        background: linear-gradient(rgba(52, 211, 153, .12), rgba(52, 211, 153, .12)), rgba(17, 24, 39, .96);
        box-shadow: inset 4px 0 #34d399, 0 12px 32px rgba(0, 0, 0, .35); padding-left: 16px; }
      .finish { grid-column: 2 / span 2; margin-top: 3px; color: #34d399; font-size: 12.5px; font-weight: 700; }
      .label { color: #8b95a7; font-size: 11px; }
      .main { grid-column: 2; font-weight: 700; font-size: 13.5px; font-variant-numeric: tabular-nums; }
      .badge { margin-left: 8px; padding: 1px 7px; border-radius: 999px; background: rgba(78, 205, 196, .14); color: #4ecdc4;
        font-size: 11px; font-weight: 600; vertical-align: 1px; }
      .meta { grid-column: 2; color: #aab3c2; font-size: 12px; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
      .launch { white-space: normal; overflow-wrap: anywhere; }
      button { grid-column: 3; grid-row: 1; align-self: start; width: 22px; height: 22px; padding: 0; border: 0; border-radius: 6px;
        background: transparent; color: #8b95a7; font: 16px/1 system-ui, sans-serif; cursor: pointer; }
      button:hover { background: rgba(148, 163, 184, .16); color: #e8edf5; }
      @media (prefers-reduced-motion: reduce) { .card { transition: none; } }`;
    const card = document.createElement('div');
    card.className = `card${hint.watched ? ' watched' : ''}${hint.finished ? ' finished' : ''}`;
    card.setAttribute('role', 'status');
    const icon = document.createElement('span');
    icon.className = 'icon';
    icon.textContent = hint.watched ? '✓' : '▶';
    const label = document.createElement('span');
    label.className = 'label';
    label.textContent = `${t('resumeLabel')} · AniReko`;
    const close = document.createElement('button');
    close.type = 'button';
    close.textContent = '×';
    close.title = t('resumeHintClose');
    close.setAttribute('aria-label', t('resumeHintClose'));
    const main = document.createElement('span');
    main.className = 'main';
    const episode = Number.isInteger(hint.episode) ? t('episodeLabel', String(hint.episode)) : '';
    main.textContent = [episode, clock(hint.position)].filter(Boolean).join(' · ');
    if (hint.watched) {
      const badge = document.createElement('span');
      badge.className = 'badge';
      badge.textContent = t('resumeHintWatched');
      main.append(badge);
    }
    // Same wording as the popup's resume line: voice, then when it was watched.
    const formatDate = (at) => {
      if (!Number.isFinite(at)) return '';
      const startOfDay = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
      const days = Math.round((startOfDay(new Date()) - startOfDay(new Date(at))) / 86400000);
      if (days <= 0) return t('todayLower');
      if (days === 1) return t('yesterday');
      if (days < 7) return t('daysAgo', String(days));
      return new Date(at).toLocaleDateString(chrome.i18n.getUILanguage?.() || undefined);
    };
    const meta = document.createElement('span');
    meta.className = 'meta';
    meta.textContent = [hint.voice, formatDate(hint.at)].filter(value => typeof value === 'string' && value).join(' · ');
    card.append(icon, label, close, main);
    if (meta.textContent) card.append(meta);
    if (hint.lastLaunch) {
      const launch = document.createElement('span');
      launch.className = 'meta launch';
      const episode = hint.lastLaunch.episode == null ? '' : t('episodeLabel', String(hint.lastLaunch.episode));
      launch.textContent = t('resumeLastLaunch', [episode, clock(hint.lastLaunch.position),
        formatDate(hint.lastLaunch.at)].filter(Boolean).join(' · '));
      card.append(launch);
    }
    if (hint.finished) {
      const { rewatch } = hint.finished;
      const finish = document.createElement('span');
      finish.className = 'finish';
      finish.textContent = `${rewatch ? '↻' : '✓'} ${Number.isInteger(rewatch) ? t('watchRewatchingNumber', String(rewatch))
        : t(rewatch ? 'watchRewatching' : 'watchPreviouslyCompleted')}`;
      card.append(finish);
    }
    root.append(style, card);
    let timer = null;
    let remaining = 8000;
    let startedAt = 0;
    let mounted = false;
    const pause = () => {
      if (timer === null) return;
      clearTimeout(timer);
      timer = null;
      remaining -= performance.now() - startedAt;
    };
    const remove = () => {
      host.remove();
      if (revokeResumeHint === revoke) revokeResumeHint = null;
    };
    const dismiss = (animate = false) => {
      pause();
      document.removeEventListener('visibilitychange', updateVisibility);
      window.removeEventListener('focus', updateVisibility);
      window.removeEventListener('blur', updateVisibility);
      card.removeEventListener('mouseleave', schedule);
      if (animate && mounted) {
        card.classList.remove('shown');
        setTimeout(remove, 220);
      } else remove();
      mounted = false;
    };
    const revoke = (userId, navigation = false) => {
      if (navigation || (hint.accountBacked === true && (userId === undefined || userId === hint.userId))) dismiss();
    };
    revokeResumeHint = revoke;
    const schedule = () => {
      if (!mounted || timer !== null) return;
      if (remaining <= 0) return dismiss();
      startedAt = performance.now();
      timer = setTimeout(() => dismiss(true), remaining);
    };
    const updateVisibility = () => {
      refreshResumeRoute();
      if (revokeResumeHint !== revoke) return;
      if (remaining <= 0) return dismiss();
      const active = !document.hidden && document.hasFocus();
      if (active === mounted) return;
      mounted = active;
      if (!active) {
        pause();
        host.remove();
        return;
      }
      document.documentElement.append(host);
      requestAnimationFrame(() => {
        if (mounted) card.classList.add('shown');
      });
      schedule();
    };
    // Clicking anywhere on the card dismisses it; the × stays as the visible hint.
    card.addEventListener('click', () => dismiss(true));
    card.addEventListener('mouseenter', pause);
    card.addEventListener('mouseleave', schedule);
    document.addEventListener('visibilitychange', updateVisibility);
    window.addEventListener('focus', updateVisibility);
    window.addEventListener('blur', updateVisibility);
    updateVisibility();
  }

  // Reloading an unpacked extension invalidates the content-script context in
  // every already-open tab. Page observers and timers survive there until the
  // tab is refreshed, so a raw chrome.runtime.sendMessage() would keep throwing
  // "Extension context invalidated" on unrelated pages. Fail closed once and
  // make all subsequent reports no-ops; a refreshed tab receives a fresh script.
  function safeSendMessage(message) {
    if (!extensionContextAlive) return Promise.resolve(null);
    try {
      const runtime = globalThis.chrome?.runtime;
      if (!runtime?.id || typeof runtime.sendMessage !== 'function') {
        extensionContextAlive = false;
        return Promise.resolve(null);
      }
      const envelope = {
        ...message,
        documentToken,
        documentUrl: location.href,
      };
      return Promise.resolve(runtime.sendMessage(envelope)).catch((error) => {
        if (/extension context invalidated/iu.test(String(error?.message || error))) {
          extensionContextAlive = false;
        }
        return null;
      });
    } catch (error) {
      extensionContextAlive = false;
      return Promise.resolve(null);
    }
  }

  // Web-component players may hide their iframe inside an open shadow root —
  // plain document queries and a MutationObserver
  // on the document see nothing there. We deep-scan shadow roots and attach
  // the same observer to each one, so late-added <video>/<iframe> inside
  // shadow DOM are caught like regular ones. chrome.dom.openOrClosedShadowRoot
  // is the only way for a content script to reach CLOSED roots too.
  function shadowRootOf(element) {
    if (element.shadowRoot) return element.shadowRoot;
    try {
      return chrome.dom?.openOrClosedShadowRoot?.(element) || null;
    } catch {
      return null;
    }
  }

  function forEachShadowRoot(callback) {
    const queue = [document];
    let scanned = 0;
    while (queue.length) {
      const root = queue.shift();
      for (const element of root.querySelectorAll('*')) {
        if (++scanned > 4000) return; // perf cap on huge pages
        const shadow = shadowRootOf(element);
        if (shadow) {
          callback(shadow);
          queue.push(shadow);
        }
      }
    }
  }

  function deepQueryAll(selector) {
    const out = Array.from(document.querySelectorAll(selector));
    forEachShadowRoot((root) => out.push(...root.querySelectorAll(selector)));
    return out;
  }

  function deepScanForMedia(force = false) {
    const now = Date.now();
    if (!force && now - lastShadowScanAt < 1000) return;
    lastShadowScanAt = now;
    forEachShadowRoot((root) => {
      if (mediaObserver && !observedShadowRoots.has(root)) {
        observedShadowRoots.add(root);
        mediaObserver.observe(root, { childList: true, subtree: true });
      }
      root.querySelectorAll('video').forEach(bindVideo);
    });
  }

  function resetPlayerWalk() {
    clearTimeout(playerWalkTimer);
    playerWalkTimer = null;
    shadowPlayer = null;
    lastPlayerWalkAt = -Infinity;
    pollingUndecided = false;
  }

  // A change arrived during the pause, so look once more when it ends.
  function schedulePlayerWalk(delay) {
    playerWalkTimer ??= setTimeout(() => {
      playerWalkTimer = null;
      // After a navigation the new page is evaluated by its own change.
      if (location.href !== observedUrl) return;
      reportTopMetadata(true);
      if (pollingUndecided) updateFrameVisibilityPolling(true);
    }, delay);
  }

  function hasShadowPlayer(isPlayer, onPageChange) {
    // A player moved into a frame stays connected, but to another document.
    if (shadowPlayer?.isConnected && shadowPlayer.ownerDocument === document && isPlayer(shadowPlayer)) return true;
    shadowPlayer = null;
    const now = Date.now();
    const elapsed = now - lastPlayerWalkAt;
    // Page changes can come on every frame. Clicks, navigation and timers
    // are rare and always get a fresh answer.
    if (onPageChange) {
      if (!changedSincePlayerWalk) return false;
      if (elapsed >= 0 && elapsed < 1000) {
        schedulePlayerWalk(1000 - elapsed);
        return false;
      }
    }
    lastPlayerWalkAt = now;
    changedSincePlayerWalk = false;
    const inShadow = [];
    forEachShadowRoot((root) => inShadow.push(...root.querySelectorAll('video, iframe')));
    shadowPlayer = inShadow.find(isPlayer) || null;
    // A waiting timer stays: it may still have to decide about frame polling.
    // It does not walk again unless the page changes after this walk.
    return Boolean(shadowPlayer);
  }

  function hasPlayerElement(onPageChange = false) {
    // Player containers count too: animevost-style pages ship empty
    // `<div id="player">` shells and build the actual video/iframe with JS
    // much later (or on click) — recognition must not wait for that.
    if (document.querySelector('#player, #player_kodik, #main-player:not(iframe), .video-js, .plyr, .jwplayer')) return true;
    const isPlayer = (element) => {
      const { width, height } = element.getBoundingClientRect();
      return width >= 240 && height >= 135 && isLocallyVisible(element);
    };
    // This runs on every page change. The shadow walk visits thousands of
    // elements, so do it only when the document itself shows no player, and
    // at most once per second while the page keeps changing.
    if (Array.from(document.querySelectorAll('video, iframe')).some(isPlayer)) return true;
    return hasShadowPlayer(isPlayer, onPageChange);
  }

  function isPlayerInteractionTarget(target) {
    const element = target instanceof Element ? target : target?.parentElement;
    if (!element) return false;
    if (element.closest(
      'video, iframe, [id*="player" i], [class*="player" i]'
    )) return true;
    // Inside a cross-origin player frame, the clickable control may have a
    // provider-specific name while its document still exposes a player shell.
    return window !== window.top && hasPlayerElement();
  }

  function reportPlayerInteraction(event) {
    if (playerInteractionReported || event.isTrusted !== true) return;
    if (event.type === 'keydown' && !['Enter', ' ', 'Spacebar'].includes(event.key)) return;
    if (!isPlayerInteractionTarget(event.target)) return;
    playerInteractionReported = true;
    safeSendMessage({
      type: 'player-interaction',
      interactionKind: event.type === 'keydown' ? 'keyboard' : 'pointer',
      frameUrl: location.href,
      observedAt: Date.now()
    }).catch(() => {});
  }

  // The page itself waits after a press on the player: Chrome may stop the worker meanwhile.
  function awaitPlayer(until) {
    clearTimeout(playerDeadline);
    const url = location.href;
    playerDeadline = setTimeout(() => {
      if (!extensionContextAlive || location.href !== url) return;
      safeSendMessage({ type: 'player-deadline', url, probe: collectDomProbe(), observedAt: Date.now() }).catch(() => {});
    }, Math.min(15000, Math.max(0, until - Date.now())));
  }

  // Diagnostic DOM probe (KAN-2714): a compact structural summary of the top
  // page so the "anime recognized but player unreadable" popup state can
  // export a useful report. Stays local — the user shares it manually.
  function collectDomProbe() {
    const customTags = new Set();
    let shadowHosts = 0;
    let scanned = 0;
    for (const element of document.querySelectorAll('*')) {
      if (++scanned > 4000) break;
      if (element.tagName.includes('-')) customTags.add(element.tagName.toLowerCase());
      if (shadowRootOf(element)) shadowHosts += 1;
    }
    const frames = deepQueryAll('iframe').slice(0, 100).map((frame) => {
      const { width, height } = frame.getBoundingClientRect();
      const visible = isLocallyVisible(frame);
      return { src: (frame.src || '').slice(0, 1000), visible, large: visible && width >= 240 && height >= 135 };
    });
    // Players first: ads and sign-in frames often stand before them.
    frames.sort((a, b) => (b.large - a.large) || (b.visible - a.visible));
    return {
      videos: deepQueryAll('video').length,
      iframes: frames.slice(0, 10).map(({ src, visible }) => ({ src, visible })),
      shadowHosts,
      customTags: [...customTags].slice(0, 10),
      selectSamples: Array.from(document.querySelectorAll('select')).slice(0, 5)
        .map((select) => select.selectedOptions?.[0]?.textContent?.trim().slice(0, 60) || ''),
      episodeAttrElements: deepQueryAll('[episode], [data-episode]').length,
      episodeParsed: readEpisode(),
      readyState: document.readyState
    };
  }

  // Memoized (2s TTL): this runs a deep shadow-DOM walk and is on the
  // timeupdate path via readEpisode(). Attribute mutations invalidate the
  // cache immediately (invalidateEpisodeAttrCache in the observer).
  let episodeAttrCache = { value: null, at: 0 };

  function invalidateEpisodeAttrCache() {
    episodeAttrCache = { value: null, at: 0 };
  }

  function episodeFromPlayerAttributes() {
    const now = Date.now();
    if (now - episodeAttrCache.at < 2000) return episodeAttrCache.value;
    const candidates = deepQueryAll('[episode], [data-episode]');
    let value = null;
    if (candidates.length) {
      // Prefer the active playlist item, then player-looking elements
      // (custom tags / *player*) — a bare list of data-episode items would
      // otherwise always yield episode 1.
      const picked = candidates.find((el) => el.matches('.active, .selected, [aria-current]'))
        || candidates.find((el) => el.tagName.includes('-')
          || /player/iu.test(`${el.tagName} ${el.id} ${String(el.className)}`));
      if (picked) {
        const raw = picked.getAttribute('episode') ?? picked.getAttribute('data-episode');
        const parsed = Number.parseInt(raw, 10);
        if (Number.isFinite(parsed) && parsed > 0 && parsed <= 5000) value = parsed;
      }
    }
    episodeAttrCache = { value, at: now };
    return value;
  }

  function readEpisode(allowPlayerUrl = false) {
    // Some web-component players keep the host's `episode` attribute at the
    // initial value forever, but emit a composed episodeChange event whenever
    // the user switches the episode. Once observed, that live signal is more
    // authoritative than stale DOM attributes.
    if (isDreamCastRelease() || (initialDreamCastDocument && dreamCastNavigatedAway)) {
      const videos = [...document.querySelectorAll('#player video')];
      const labels = [...document.querySelectorAll('#player .pjs-player-active-pl')].map(node => node.textContent || '');
      const video = videos.length === 1 ? videos[0] : null;
      return !dreamCastNavigatedAway && dreamCastProof && dreamCastProof.url === (supportsNavigation ? location.href.split('#', 1)[0] : location.href) && dreamCastProof.video === video
        && video?.isConnected && video.src === dreamCastProof.src && video.currentSrc === dreamCastProof.src
        && recognitionApi.uniqueSelectedEpisode(labels) === dreamCastProof.episode
        ? dreamCastProof.episode : null;
    }
    if (eventEpisode !== null) return eventEpisode;
    const attrEpisode = episodeFromPlayerAttributes();
    if (attrEpisode !== null) return attrEpisode;
    const selects = Array.from(document.querySelectorAll('select'));
    for (const select of selects) {
      const selected = select.selectedOptions?.[0]?.textContent || '';
      const episode = recognitionApi.parseEpisode([selected]);
      if (episode !== null) return episode;
    }
    const selectedLabels = document.querySelectorAll(
      '[class*="series"] .selected, [class*="episode"] .selected, ' +
      '[class*="series"] [class*="select-button"], [class*="episode"] [class*="select-button"]'
    );
    for (const label of selectedLabels) {
      const episode = recognitionApi.parseEpisode([label.textContent]);
      if (episode !== null) return episode;
    }
    // Some cross-origin HTML5 players expose the selected episode only in
    // their own document URL. This fallback is enabled exclusively while an
    // actual <video> is reporting state; top-page query strings never count.
    if (allowPlayerUrl) return recognitionApi.episodeFromPlayerUrl(location.href);
    return null;
  }

  function playerKind() {
    if (document.querySelector('.serial-panel, [class*="serial-series"]')) return 'serial-html5';
    return 'html5';
  }

  const TRANSLATION_UI = '.b-translators__list, [data-this-translator], [class*="translation"], [class*="translator"], '
    + 'select[name*="translation"]';
  // Generic controls may hold a voice, but also a search box or a quality list.
  const VOICE_UI = TRANSLATION_UI + ', [class*="singleValue"], [class*="single-value" i], [role="combobox"]';

  // A checked option has no layout box of its own, and a collapsed list hides
  // its selected item, so check the control that holds the choice.
  function voiceControlVisible(node, allowTransparent = false) {
    const control = node.tagName === 'OPTION' ? node.closest('select')
      : node.parentElement?.closest('.b-translators__list, [class*="translation"], [class*="translator"]') || node;
    return control && control.checkVisibility?.(allowTransparent ? {}
      : { visibilityProperty: true, opacityProperty: true }) !== false;
  }

  // With a known voice, look only for that choice in controls that faded out.
  function readVoiceLabel(known = '') {
    // Providers can keep an active translation in each inactive panel.
    const visible = node => voiceControlVisible(node, Boolean(known));
    const selectors = [
      '.b-translators__list .active',
      '[data-this-translator].active',
      '[class*="translation"] .selected',
      '[class*="translator"] .selected',
      'select[name*="translation"] option:checked',
      'select[class*="translation"] option:checked'
    ];
    // Several providers can share one translation block. A choice shown on the
    // page wins over one hidden in a collapsed list or an inactive panel.
    const shown = node => (node.tagName === 'OPTION' ? node.closest('select') : node)
      ?.checkVisibility?.({ visibilityProperty: true, opacityProperty: true }) !== false;
    for (const accepts of [node => visible(node) && shown(node), visible]) {
      for (const selector of selectors) {
        for (const node of document.querySelectorAll(selector)) {
          if (!accepts(node)) continue;
          const value = recognitionApi.normalizeVoiceLabel(node.textContent || '');
          if (value && (!known || value === known)) return value;
        }
      }
      // React Select and similar controls keep the chosen value next to a
      // role=combobox input. Accept it only when the text explicitly says that
      // it is a voice/dub/translation label, so unrelated selectors are ignored.
      for (const node of document.querySelectorAll('[class*="singleValue"], [class*="single-value" i]')) {
        if (!accepts(node)) continue;
        const value = recognitionApi.normalizeVoiceLabel(node.textContent || '', true);
        if (value && (!known || value === known)) return value;
      }
    }
    // The text around a combobox can include hidden choices, so it comes last.
    for (const input of document.querySelectorAll('[role="combobox"]')) {
      if (!visible(input)) continue;
      let container = input.parentElement;
      for (let depth = 0; container && depth < 4; depth += 1, container = container.parentElement) {
        const value = recognitionApi.normalizeVoiceLabel(container.textContent || '', true);
        if (value && (!known || value === known)) return value;
      }
    }
    return '';
  }

  function reportVoiceIfChanged() {
    handleUrlChangeIfAny();
    const voice = readVoiceLabel();
    if (voice === lastVoice) return;
    // Player controls fade out while the video plays. The audio is still the
    // same unless their panel left the layout or another control replaced it.
    if (!voice && readVoiceLabel(lastVoice)
      && !Array.from(document.querySelectorAll(TRANSLATION_UI)).some(node => voiceControlVisible(node))) return;
    lastVoice = voice;
    safeSendMessage({
      type: 'voice-change',
      voice: voice || null,
      frameUrl: location.href,
      observedAt: Date.now()
    }).catch(() => {});
  }

  function receiptTime() {
    const clock = globalThis.performance;
    return clock ? clock.timeOrigin + clock.now() : Date.now();
  }

  function videoId(video) {
    if (!videoIds.has(video)) videoIds.set(video, `video-${nextVideoId++}`);
    return videoIds.get(video);
  }

  function isLocallyVisible(element) {
    const style = getComputedStyle(element);
    const rect = element.getBoundingClientRect();
    return !element.hidden
      && style.display !== 'none'
      && style.visibility !== 'hidden'
      && Number(style.opacity || 1) > 0
      && rect.width >= 16
      && rect.height >= 16;
  }

  function selectedEmbeddedEpisode() {
    if (window === window.top) return null;
    const buttons = Array.from(document.querySelectorAll('button.chip--episode[aria-expanded]')).filter(isLocallyVisible);
    return buttons.length === 1 ? recognitionApi.uniqueSelectedEpisode([buttons[0].textContent.trim()]) : null;
  }

  function hasReplacementMedia(video, previous) {
    return video.readyState >= 1 && (video.srcObject
      ? video.srcObject !== previous.object
      : video.currentSrc && video.currentSrc !== previous.source && (!video.src || video.src === video.currentSrc));
  }

  const frameMediaSlots = new WeakMap();
  const maxFrameMediaSlots = 20;
  const maxPendingSources = 32;

  const nativeSourceUrls = new Map();
  const nativeSourceObjects = new WeakMap();
  let nextNativeSourceId = 0;

  function nativeSourceId(video) {
    const source = video.srcObject || video.currentSrc;
    if (!source || video.readyState === 0) return undefined;
    const records = video.srcObject ? nativeSourceObjects : nativeSourceUrls;
    if (!records.has(source)) {
      // Preserve stable IDs for earlier URLs. After the cap, new URLs
      // simply cannot prove a cross-slot media change in this document.
      if (records === nativeSourceUrls && nativeSourceUrls.size >= 128) return undefined;
      records.set(source, ++nextNativeSourceId);
    }
    return records.get(source);
  }

  function frameRouteState(video, runtime, observedAt) {
    if (window === window.top) return null;
    if (runtime.frameRoute) return runtime.frameRoute;
    const parent = video.parentNode;
    const slots = parent && frameMediaSlots.get(parent);
    const slot = slots && Array.from(slots).find(candidate => candidate.owner.id === video.id);
    // Only a replacement in the same slot may keep the route binding. A
    // different player (including another still-mounted video) starts fresh.
    const sameNamedSlot = video.id && slot?.owner.id === video.id;
    const anonymousReplacement = !video.id && slot && !slot.owner.id && slot.media && !slot.owner.isConnected
      && Array.from(parent.children).every(child => child === video || child.tagName !== 'VIDEO');
    const source = video.src || video.currentSrc;
    // A <source> child or a delayed assignment may not yet have a URL.
    // Wait for concrete media before either adopting or replacing the slot.
    if (anonymousReplacement && !video.srcObject && !source) return null;
    if (slot && !slot.owner.isConnected && (sameNamedSlot || anonymousReplacement)) {
      slot.owner = video;
      slot.mount += 1;
      slot.replaces = null;
      return runtime.frameRoute = slot;
    }
    const route = runtime.frameRoute = {
      owner: video, id: videoId(video), mount: 1, media: null, pending: null, selection: null,
      nativeMedia: null, mediaVersion: 0, mountParent: parent, firstSeenAt: observedAt,
    };
    if (parent && (!slot || !slot.owner.isConnected)) {
      const parentSlots = slots || new Set();
      if (slot) parentSlots.delete(slot);
      if (parentSlots.size >= maxFrameMediaSlots) {
        const disconnected = Array.from(parentSlots).find(candidate => !candidate.owner.isConnected);
        if (!disconnected) return route;
        parentSlots.delete(disconnected);
      }
      parentSlots.add(route);
      frameMediaSlots.set(parent, parentSlots);
    }
    return route;
  }

  function framePlaybackRoute(video, state, selection) {
    if (!state) return null;
    const url = location.href.split('#', 1)[0];
    const episode = recognitionApi.episodeFromPlayerUrl(url);
    const previous = state.media;
    if (!state.pending && previous && previous.url !== url && episode != null && episode !== previous.episode) {
      state.pending = { sourceOwners: new Map(), objectOwners: new WeakMap() };
    }
    const pending = state.pending;
    if (!pending) {
      const bound = state.selection;
      if (bound?.url !== url) {
        state.selection = null;
        return null;
      }
      const replacement = previous && hasReplacementMedia(video, previous);
      if (!replacement && selection === bound.episode) bound.confirmedSelection = true;
      if (previous && video.readyState === 0) return { episode: bound.episode, pending: true };
      if (replacement) {
        // A playback sample cannot establish which episode a new source owns.
        // Keep the old source as the anchor until the episode UI confirms the replacement.
        const sourceEpisode = video.srcObject ? null : recognitionApi.episodeFromPlayerUrl(video.currentSrc);
        if (selection != null && selection !== bound.episode
          && (bound.confirmedSelection || selection !== bound.stale)) {
          if ((sourceEpisode != null && sourceEpisode !== selection) || video.seeking || !(video.currentTime > 0)) {
            return { episode: bound.episode, pending: true };
          }
          state.selection = null;
          return null;
        }
        const confirmedBySource = sourceEpisode === bound.episode;
        if (!confirmedBySource || video.seeking || !(video.currentTime > 0)) {
          return { episode: bound.episode, pending: true };
        }
      }
      return bound;
    }

    const requested = video.src || video.currentSrc;
    if (video.srcObject) {
      if (video.srcObject !== previous.object && !pending.objectOwners.has(video.srcObject)) {
        pending.objectOwners.set(video.srcObject, url);
      }
    } else if (requested && requested !== previous.source && !pending.sourceOwners.has(requested)
      && pending.sourceOwners.size < maxPendingSources) {
      pending.sourceOwners.set(requested, url);
    }
    // A request belongs to the route where it was first observed. A return
    // can admit that route's request without accepting it on an intervening route.
    const sourceOwner = video.srcObject
      ? pending.objectOwners.get(video.srcObject) : pending.sourceOwners.get(video.currentSrc);
    const returned = url === previous.url && video.currentSrc === previous.source
      && video.srcObject === previous.object && video.src === previous.requestedSource;
    const replaced = sourceOwner === url && hasReplacementMedia(video, previous);
    if (!returned && !replaced) return { episode, pending: true };

    state.pending = null;
    const resolved = returned ? previous.episode : episode;
    state.selection = resolved == null ? null : { url, episode: resolved,
      stale: selection, previousEpisode: previous.episode, confirmedSelection: selection === resolved };
    return state.selection;
  }
  function reportPlayerState(video, reason, seek = null, seekEpisode = null) {
    handleUrlChangeIfAny();
    const now = Date.now();
    const observationTime = receiptTime();
    const runtime = videoRuntime.get(video) || { lastReportAt: 0, watchedEpisode: null };
    const dreamCast = isDreamCastRelease() || (initialDreamCastDocument && dreamCastNavigatedAway);
    if (dreamCast && !video.closest('#player') && !videoIds.has(video)) return;
    const rawWatched = progressApi.isWatched(video.currentTime, video.duration);
    if (!dreamCast && reason === 'timeupdate' && !rawWatched && !runtime.deferredSeek && now - runtime.lastReportAt < 5000) return;
    // The embedded player updates its selected episode button while the
    // outer web component can retain the episode it was initialized with.
    const selection = selectedEmbeddedEpisode();
    const routeState = frameRouteState(video, runtime, observationTime);
    if (window !== window.top && (!routeState || routeState.owner !== video)) return;
    let route = framePlaybackRoute(video, routeState, selection);
    if (route && !route.pending && selection != null && selection !== route.stale
      && selection !== route.previousEpisode && selection !== route.episode) {
      routeState.selection = route = null;
    }
    const selectedEpisode = route ? null : selection;
    const sameSource = runtime.reportedSource === video.currentSrc && runtime.reportedObject === video.srcObject;
    const retainedSelection = sameSource ? runtime.reportedSelection : null;
    const episode = route ? route.episode : selectedEpisode ?? retainedSelection ?? readEpisode(true);
    const changedOnSameSource = selectedEpisode !== null && sameSource && runtime.reportedEpisode !== episode;
    // Both orders of a chip change and currentTime assignment in one task
    // deliver seeking after the label has changed. Never export that jump.
    if (!sameSource || runtime.deferredSeek?.source !== video.srcObject) {
      runtime.deferredSeek = null;
    }
    // The first number can arrive after playback has started. It may also
    // announce a switch that has not moved this video yet, so trust it only
    // after steady playback. Reports wait until then: without a number the
    // page's own episode would receive this position.
    const lateEpisode = changedOnSameSource && runtime.reportedEpisode === null && retainedSelection == null
      && video.currentTime > 1;
    const seekActive = ['seeking', 'seeked'].includes(reason) || video.seeking || runtime.seekFrom != null;
    let lateConfirmed = false;
    if (!lateEpisode) {
      runtime.lateEpisode = null;
    } else {
      const late = runtime.lateEpisode;
      if (late?.episode !== selectedEpisode || seekActive || video.paused || ['play', 'ratechange'].includes(reason)
        || video.playbackRate !== late.rate || video.currentTime < late.position) {
        runtime.lateEpisode = { episode: selectedEpisode, from: video.currentTime, position: video.currentTime,
          rate: video.playbackRate, at: now, played: 0 };
      } else if (reason === 'timeupdate') {
        // Count played time, not buffering: never more than the playhead moved.
        const moved = (video.currentTime - late.position) * 1000 / (late.rate || 1);
        late.played += Math.max(0, Math.min(now - late.at, moved));
        late.position = video.currentTime;
        late.at = now;
        // The tolerance absorbs rounding between the two clocks.
        lateConfirmed = late.played >= 4950 && video.currentTime > late.from + 1;
      }
      if (lateConfirmed) {
        runtime.lateEpisode = null;
        runtime.deferredSeek = null;
        runtime.lastReportAt = 0;
      }
    }
    if (sameSource && (selectedEpisode !== null || retainedSelection != null) && video.currentTime > 1
      && (reason === 'seeking' || runtime.seekFrom != null || video.seeking)) {
      // The label may first change in the player's own seeking listener.
      if (changedOnSameSource || runtime.deferredSeek) {
        runtime.deferredSeek = { episode: null, position: video.currentTime, source: video.srcObject };
      }
      return;
    }
    if (!route && !lateConfirmed && (changedOnSameSource || runtime.deferredSeek) && video.currentTime > 1) {
      if (reason === 'seeked' && seek) {
        // A no-op seek can be ahead of the last playing timeupdate.
        const delta = seek.to - seek.from;
        const moved = delta < -0.05 || delta > runtime.seekDrift + 0.05;
        runtime.deferredSeek = {
          episode: moved && seekEpisode === selectedEpisode ? selectedEpisode : null,
          position: video.currentTime,
          source: video.srcObject
        };
      }
      // Playback may already be running. Only a tick beyond the latest
      // completed seek can establish progress, never the destination tick.
      const pending = runtime.deferredSeek;
      if (reason !== 'timeupdate' || !pending || selectedEpisode === null || video.paused || video.seeking
        || (selectedEpisode !== pending.episode && selectedEpisode !== runtime.reportedEpisode)
        || runtime.seekFrom != null || video.currentTime <= runtime.deferredSeek.position + 0.05) return;
      runtime.lastReportAt = 0;
    }
    runtime.deferredSeek = null;
    if (!sameSource) runtime.pendingEpisodePlayback = null;
    if (changedOnSameSource) runtime.pendingEpisodePlayback = lateConfirmed ? null : { position: video.currentTime };
    if (runtime.pendingEpisodePlayback && reason === 'seeked') {
      runtime.pendingEpisodePlayback.position = video.currentTime;
    }
    if (runtime.pendingEpisodePlayback && reason === 'timeupdate' && !video.paused && !video.seeking
      && runtime.seekFrom == null && video.currentTime > runtime.pendingEpisodePlayback.position + 0.05) {
      runtime.pendingEpisodePlayback = null;
    }
    if (dreamCast) {
      const videos = [...document.querySelectorAll('#player video')];
      const current = videos.length === 1 && videos[0].isConnected ? videos[0] : null;
      // A previous player may invalidate its last receipt once if proof is
      // lost, but must not supersede an already valid replacement.
      if (video !== current && (video !== dreamCastLastValidVideo || episode !== null)) return;
    }
    const sourceChanged = runtime.currentSrc !== video.currentSrc || runtime.srcObject !== video.srcObject;
    const mediaChanged = window === window.top
      ? runtime.src !== video.src || sourceChanged
      : video.readyState >= 1 && (sourceChanged || runtime.nativeReloadReady);
    // An identical source surviving a DOM remount is still the old media.
    // A native reload on the same element, or a new loaded source, advances
    // the logical media independently of the mount number.
    if (routeState && video.readyState >= 1 && (video.currentSrc || video.srcObject)) {
      const previousMedia = routeState.nativeMedia;
      if (!previousMedia || previousMedia.url !== video.currentSrc || previousMedia.object !== video.srcObject
        || (previousMedia.video === video && runtime.nativeReloadReady)) routeState.mediaVersion += 1;
      routeState.nativeMedia = { video, url: video.currentSrc, object: video.srcObject };
    }
    if (!runtime.mediaGeneration || mediaChanged) {
      runtime.nativeReloadReady = false;
      runtime.src = video.src;
      runtime.currentSrc = video.currentSrc;
      runtime.srcObject = video.srcObject;
      runtime.mediaGeneration = ++mediaGeneration;
      runtime.mediaStartedAt = observationTime;
      runtime.watchedEpisode = null;
    }
    const unavailable = route?.pending === true || runtime.nativeMediaEmptied === true
      || (dreamCast && (episode === null || video !== dreamCastProof?.video));
    const reportedEpisode = route?.pending ? episode : unavailable ? null : episode;
    const watched = !unavailable && !runtime.pendingEpisodePlayback && rawWatched;
    // Cheap pre-throttle BEFORE the episode scan: readEpisode() walks the DOM
    // (incl. shadow roots) and must not run on every discarded tick.
    if (!route?.pending && !changedOnSameSource && reason === 'timeupdate' && !watched && now - runtime.lastReportAt < 5000
      && !(unavailable && runtime.dreamCastUnavailable !== true)) return;
    const episodeKey = reportedEpisode === null ? 'unknown' : String(reportedEpisode);
    // The 80% transition is reported immediately; everything else (including
    // post-80% progress) keeps flowing under the regular 5s throttle.
    const watchedTransition = watched && runtime.watchedEpisode !== episodeKey;
    if (!route?.pending && !changedOnSameSource && reason === 'timeupdate' && !watchedTransition && now - runtime.lastReportAt < 5000
      && !(unavailable && runtime.dreamCastUnavailable !== true)) return;
    runtime.lastReportAt = now;
    if (!route?.pending) {
      runtime.reportedSource = video.currentSrc;
      runtime.reportedObject = video.srcObject;
      runtime.reportedEpisode = reportedEpisode;
      runtime.reportedSelection = route?.episode ?? selectedEpisode ?? retainedSelection;
      if (routeState && video.readyState >= 1 && (video.currentSrc || video.srcObject)) {
        routeState.media = { url: location.href.split('#', 1)[0], episode: reportedEpisode,
          source: video.currentSrc, requestedSource: video.src, object: video.srcObject };
      }
    }
    runtime.dreamCastUnavailable = unavailable;
    if (dreamCast) dreamCastLastValidVideo = unavailable ? null : video;
    if (watched) runtime.watchedEpisode = episodeKey;
    videoRuntime.set(video, runtime);
    safeSendMessage({
      type: 'player-progress',
      playerInstanceId: videoId(video),
      player: playerKind(),
      frameUrl: location.href,
      episode: reportedEpisode,
      frameMediaSlot: routeState ? {
        id: routeState.id, mount: routeState.mount, mediaVersion: routeState.mediaVersion || undefined,
        firstSeenAt: routeState.firstSeenAt,
        sourceId: nativeSourceId(video),
        replacesSlotId: routeState.replaces?.id, replacesMount: routeState.replaces?.mount,
      } : undefined,
      frameRouteRevision: window !== window.top ? resumeRoute : undefined,
      frameRouteEpisode: route ? true : undefined,
      frameRoutePending: route?.pending === true ? true : undefined,
      playerSequence: dreamCast ? ++dreamCastSequence : undefined,
      mediaGeneration: runtime.mediaGeneration,
      mediaStartedAt: window !== window.top ? runtime.mediaStartedAt : undefined,
      episodeAuthoritative: dreamCast ? true : undefined,
      currentTime: !unavailable && Number.isFinite(video.currentTime) ? video.currentTime : null,
      duration: !unavailable && Number.isFinite(video.duration) ? video.duration : null,
      progress: unavailable ? null : progressApi.calculateProgress(video.currentTime, video.duration),
      watched,
      playbackStarted: !unavailable && (video.currentTime > 0 || !video.paused),
      playing: !unavailable && !video.paused && !video.ended,
      paused: unavailable || video.paused,
      ended: !unavailable && video.ended,
      seeking: !unavailable && video.seeking,
      muted: video.muted,
      volume: video.volume,
      playbackRate: Number.isFinite(video.playbackRate) ? video.playbackRate : 1,
      readyState: video.readyState,
      locallyVisible: isLocallyVisible(video),
      seek: unavailable ? null : seek,
      reason,
      observedAt: observationTime
    }).catch(() => {});
  }

  function videoRuntimeOf(video) {
    let runtime = videoRuntime.get(video);
    if (!runtime) {
      runtime = { lastReportAt: 0, watchedEpisode: null, lastMediaTime: null, seekFrom: null };
      videoRuntime.set(video, runtime);
    }
    return runtime;
  }

  window.addEventListener('pagehide', () => {
    for (const video of connectedVideos) reportPlayerState(video, 'pagehide');
  }, { passive: true });

  function bindVideo(video) {
    connectedVideos.add(video);
    if (boundVideos.has(video)) return;
    boundVideos.add(video);
    video.addEventListener('loadstart', () => {
      const frameRoute = videoRuntime.get(video)?.frameRoute;
      if (frameRoute?.pending || (frameRoute?.media && frameRoute.media.url !== location.href.split('#', 1)[0])) {
        reportPlayerState(video, 'loadstart');
      }
    }, { passive: true });
    video.addEventListener('emptied', (event) => {
      const runtime = videoRuntimeOf(video);
      if (window !== window.top && event?.isTrusted) runtime.nativeMediaEmptied = true;
      runtime.seekFrom = null;
      runtime.seekEpisode = null;
      runtime.deferredSeek = null;
      runtime.lateEpisode = null;
      runtime.lastMediaTime = null;
    }, { passive: true });
    const sampleClock = () => {
      const runtime = videoRuntimeOf(video);
      runtime.lastMediaTime = video.currentTime;
      runtime.sampleAt = Date.now();
      runtime.sampleRate = video.paused ? 0 : video.playbackRate;
    };
    for (const event of ['loadedmetadata', 'durationchange', 'play', 'pause', 'ended', 'ratechange']) {
      video.addEventListener(event, (mediaEvent) => {
        if (window !== window.top && event === 'loadedmetadata' && mediaEvent?.isTrusted) {
          const runtime = videoRuntimeOf(video);
          runtime.nativeReloadReady = runtime.nativeMediaEmptied === true;
          runtime.nativeMediaEmptied = false;
        }
        if (['play', 'pause', 'ratechange'].includes(event) && !video.seeking && videoRuntimeOf(video).seekFrom == null) sampleClock();
        reportPlayerState(video, event);
      }, { passive: true });
    }
    // Seek tracking: remember where playback was BEFORE the jump so the
    // background can log the skipped segment (from → to).
    video.addEventListener('seeking', () => {
      const runtime = videoRuntimeOf(video);
      if (runtime.seekFrom == null) {
        runtime.seekFrom = runtime.lastMediaTime ?? 0;
        const rate = Math.max(0, runtime.sampleRate, video.paused ? 0 : video.playbackRate);
        runtime.seekDrift = runtime.lastMediaTime == null ? Infinity
          : Math.max(0, Date.now() - runtime.sampleAt) / 1000 * rate;
        runtime.seekEpisode = selectedEmbeddedEpisode();
      }
      reportPlayerState(video, 'seeking');
    }, { passive: true });
    video.addEventListener('seeked', () => {
      const runtime = videoRuntimeOf(video);
      const from = Number.isFinite(runtime.seekFrom) ? runtime.seekFrom : null;
      const seekEpisode = runtime.seekEpisode ?? null;
      runtime.seekFrom = null;
      runtime.seekEpisode = null;
      sampleClock();
      reportPlayerState(video, 'seeked', from === null ? null : { from, to: video.currentTime }, seekEpisode);
    }, { passive: true });
    video.addEventListener('timeupdate', () => {
      if (!video.seeking && videoRuntimeOf(video).seekFrom == null) sampleClock();
      reportPlayerState(video, 'timeupdate');
    }, { passive: true });
    reportPlayerState(video, 'discovered');
  }

  const MEDIA_SELECTOR = 'video, iframe';
  const EPISODE_UI_SELECTOR = 'select, [class*="series"], [class*="episode"], [episode], [data-episode]';

  function isCustomPlayerTag(node) {
    return node.tagName.includes('-') && /player|video/iu.test(node.tagName);
  }

  function inspectAddedNode(node) {
    if (!(node instanceof Element)) return { media: false, episodeUi: false };
    if (node.matches('video')) bindVideo(node);
    // Leaf fast-path: most mutations on busy pages append childless nodes —
    // don't run subtree selectors over them.
    if (!node.firstElementChild && !node.shadowRoot) {
      return {
        media: node.matches(MEDIA_SELECTOR) || isCustomPlayerTag(node),
        episodeUi: node.matches(EPISODE_UI_SELECTOR)
      };
    }
    node.querySelectorAll('video').forEach(bindVideo);
    return {
      media: node.matches(MEDIA_SELECTOR) || isCustomPlayerTag(node)
        || Boolean(node.querySelector(MEDIA_SELECTOR)),
      episodeUi: node.matches(EPISODE_UI_SELECTOR)
        || Boolean(node.querySelector(EPISODE_UI_SELECTOR))
    };
  }

  function reportEpisodeIfChanged(
    authoritative = false,
    sourceKind = window === window.top ? 'top-dom' : 'player-dom'
  ) {
    if (isDreamCastRelease() || (initialDreamCastDocument && dreamCastNavigatedAway)) {
      const video = document.querySelector('#player video');
      if (video) reportPlayerState(video, 'episode-change');
      return;
    }
    const frameVideo = window !== window.top ? [...connectedVideos].find(video => video.isConnected) : null;
    const frameRuntime = frameVideo && videoRuntime.get(frameVideo);
    if (frameRuntime?.frameRoute?.pending || frameRuntime?.frameRoute?.selection) {
      reportPlayerState(frameVideo, 'episode-change');
      return;
    }
    const episode = readEpisode();
    if (episode === null || (episode === lastEpisode && !authoritative)) return;
    lastEpisode = episode;
    const video = frameVideo ?? document.querySelector('video');
    if (!video) {
      // Shadow-DOM/web-component players: the actual <video> lives in a
      // cross-origin frame that does not know the episode number. The top
      // page does (playlist / player attributes) — ship it separately so the
      // background can backfill players reporting episode=null.
      if (window === window.top) {
        safeSendMessage({
          type: 'episode-observed',
          episode,
          authoritative,
          sourceKind,
          url: location.href,
          observedAt: Date.now()
        }).catch(() => {});
      }
      return;
    }
    const runtime = videoRuntime.get(video) || { lastReportAt: 0, watchedEpisode: null };
    runtime.watchedEpisode = null;
    videoRuntime.set(video, runtime);
    safeSendMessage({
      type: 'player-progress',
      playerInstanceId: videoId(video),
      player: playerKind(),
      frameUrl: location.href,
      episode,
      currentTime: null,
      duration: null,
      progress: null,
      watched: false,
      playbackStarted: false,
      playing: false,
      paused: true,
      ended: false,
      muted: video.muted,
      volume: video.volume,
      playbackRate: Number.isFinite(video.playbackRate) ? video.playbackRate : 1,
      readyState: video.readyState,
      locallyVisible: isLocallyVisible(video),
      reason: 'episode-change',
      frameRouteRevision: window !== window.top ? resumeRoute : undefined,
      episodeAuthoritative: authoritative,
      observedAt: Date.now()
    }).catch(() => {});
  }

  function reportEpisodeEvent(event) {
    handleUrlChangeIfAny();
    const episode = recognitionApi.episodeFromEventDetail(event?.detail);
    if (episode === null) return;
    eventEpisode = episode;
    invalidateEpisodeAttrCache();
    reportEpisodeIfChanged(true, 'document-event');
  }

  const kodikFrameEpisodes = new WeakMap();
  const kodikRelayIds = new WeakMap();
  let nextKodikRelayId = 0;
  const observedKodikFrames = new WeakSet();
  const completedFrameLoads = new WeakSet();
  // Light DOM frame loads are observable from before the first iframe exists.
  // If injected later or across a shadow boundary, require initial-document proof.
  const tracksInitialFrameLoads = document.readyState === 'loading' && !document.querySelector('iframe');
  if (tracksInitialFrameLoads) {
    document.addEventListener('load', event => {
      if (event.target?.tagName === 'IFRAME') completedFrameLoads.add(event.target);
    }, { capture: true, passive: true });
  }
  function observeKodikFrame(frame) {
    if (observedKodikFrames.has(frame)) return;
    observedKodikFrames.add(frame);
    // An accessible initial about:blank followed by the declared load gives
    // us evidence an opaque relay belongs to the first real document.
    const initialDocument = frame.contentDocument?.URL === 'about:blank';
    const awaitingFirstLoad = tracksInitialFrameLoads && frame.getRootNode() === document
      && !completedFrameLoads.has(frame);
    let initialSrc = initialDocument || awaitingFirstLoad ? frame.src : null;
    const sourceObserver = initialSrc ? new MutationObserver(() => {
      initialSrc = null;
      kodikFrameEpisodes.delete(frame);
      if (started) reportFrameVisibility();
    }) : null;
    sourceObserver?.observe(frame, { attributes: true, attributeFilter: ['src', 'srcdoc'] });
    frame.addEventListener('load', () => {
      sourceObserver?.disconnect();
      const known = kodikFrameEpisodes.get(frame);
      const sameSource = known?.src === frame.src;
      const sameDocument = known?.document && known.document === frame.contentDocument;
      const firstOpaqueLoad = sameSource && initialSrc === frame.src
        && known.document === null && frame.contentDocument === null;
      initialSrc = null;
      if (!known || (sameSource && (sameDocument || firstOpaqueLoad))) return;
      kodikFrameEpisodes.delete(frame);
      reportFrameVisibility();
    });
  }

  function reportEpisodeMessage(event) {
    if (!event?.source) return;
    let payload = event.data;
    if (typeof payload === 'string') {
      try {
        payload = JSON.parse(payload);
      } catch {
        return;
      }
    }
    const eventType = String(payload?.eventType || payload?.type || payload?.event || '').toLowerCase();
    const kodikEpisode = payload?.key === 'kodik_player_current_episode';
    if (!started && !kodikEpisode) return;
    if (!kodikEpisode && (window !== window.top || ![
      'selectepisode', 'episodechangedinfullscreen', 'episodechange',
      'nextepisode', 'prevepisode'
    ].includes(eventType))) return;
    // Accept the protocol only from an iframe that belongs to the detected
    // player tree. A same-page script must not be able to forge episode state
    // with window.postMessage().
    const fromPlayerFrame = deepQueryAll('iframe')
      .find((frame) => frame.contentWindow === event.source);
    if (!fromPlayerFrame) return;
    if (kodikEpisode) {
      const src = fromPlayerFrame.src;
      if (!URL.canParse(src) || event.origin !== new URL(src).origin
        || !fromPlayerFrame.closest('#player_kodik')) return;
      const episode = recognitionApi.episodeFromEventDetail(payload.value?.episode ?? payload.value);
      if (episode === null) return;
      observeKodikFrame(fromPlayerFrame);
      if (!kodikRelayIds.has(fromPlayerFrame)) kodikRelayIds.set(fromPlayerFrame, ++nextKodikRelayId);
      kodikFrameEpisodes.set(fromPlayerFrame, {
        src, document: fromPlayerFrame.contentDocument, episode, receivedAt: receiptTime(),
        id: kodikRelayIds.get(fromPlayerFrame),
      });
      if (started) reportFrameVisibility();
      return;
    }
    const src = fromPlayerFrame.src;
    if (!URL.canParse(src)) return;
    const declaredUrl = new URL(src);
    if (!['http:', 'https:'].includes(declaredUrl.protocol) || event.origin !== declaredUrl.origin) return;
    const sourceDocument = fromPlayerFrame.contentDocument;
    if (sourceDocument && sourceDocument.URL.split('#', 1)[0] !== declaredUrl.href.split('#', 1)[0]) return;
    // Opaque frames can report an explicit episode. Relative messages need
    // a baseline tied to a document we can identify across messages.
    const currentEpisode = sourceDocument
      ? relayedEpisodes.get(sourceDocument) ?? recognitionApi.episodeFromPlayerUrl(sourceDocument.URL)
      : null;
    const episode = recognitionApi.episodeFromPlayerMessage(payload, currentEpisode);
    if (episode === null) return;
    if (sourceDocument) relayedEpisodes.set(sourceDocument, episode);
    safeSendMessage({
      type: 'episode-observed',
      episode,
      authoritative: true,
      sourceKind: 'player-message',
      sourceFrameUrl: src,
      url: location.href,
      observedAt: Date.now()
    }).catch(() => {});
  }

  function isDreamCastRelease() {
    return window === window.top && recognitionApi.dreamCastRelease(location.hostname, location.pathname);
  }

  document.addEventListener('anireko-dreamcast-prototype', event => {
    if (!isDreamCastRelease()) return;
    if (supportsNavigation && location.href.split('#', 1)[0] !== initialDreamCastUrl) dreamCastNavigatedAway = true;
    const oldVideo = dreamCastProof?.video;
    const videos = [...document.querySelectorAll('#player video')];
    const video = videos.length === 1 ? videos[0] : null;
    let detail = null;
    try { if (typeof event.detail === 'string' && event.detail.length <= 80) detail = JSON.parse(event.detail); } catch {}
    const labels = [...document.querySelectorAll('#player .pjs-player-active-pl')].map(node => node.textContent || '');
    const valid = !dreamCastNavigatedAway && video && video.isConnected && detail && typeof detail === 'object'
      && !Array.isArray(detail) && Object.keys(detail).length === 1 && Number.isInteger(detail?.episode)
      && detail.episode > 0 && detail.episode <= 5000
      && recognitionApi.uniqueSelectedEpisode(labels) === detail.episode
      && video.readyState >= 2 && video.src && video.src === video.currentSrc;
    dreamCastProof = valid ? {video, episode:detail.episode, src:video.currentSrc, url:supportsNavigation ? initialDreamCastUrl : location.href} : null;
    if (oldVideo && oldVideo !== video) reportPlayerState(oldVideo, 'episode-change');
    if (video) reportPlayerState(video, 'episode-change');
  }, true);

  function likelyAnimePage(title, onPageChange = false) {
    // location.href в haystack: SPA-сайты (anilibria) не пишут «аниме» в
    // метаданные, но путь содержит /anime/ — лукараунды матчат по границе '/'.
    const haystack = [
      title,
      document.title,
      location.href,
      document.querySelector('meta[name="description"]')?.content || '',
      document.querySelector('meta[name="keywords"]')?.content || '',
      document.querySelector('meta[property="og:site_name"]')?.content || '',
      document.querySelector('meta[property="og:type"]')?.content || ''
    ].join(' ');
    const hasAnimeSignal = /(?<![a-zа-яё])(?:аниме|anime)(?![a-zа-яё])/iu.test(haystack)
      || recognitionApi.hasEpisodeMarker(title + ' ' + document.title);
    return (hasAnimeSignal || isDreamCastRelease()) && hasPlayerElement(onPageChange);
  }

  function topPageTitle() {
    const primaryHeadings = [...document.querySelectorAll('main h1, article h1')]
      .map((element) => element.textContent || '');
    const ogTitle = document.querySelector('meta[property="og:title"]')?.content || '';
    return recognitionApi.choosePageTitle({
      primaryHeadings,
      ogTitle,
      documentTitle: document.title
    });
  }

  function reportTopMetadata(onPageChange = false) {
    if (window !== window.top) return;
    const title = topPageTitle();
    if (!title || !likelyAnimePage(title, onPageChange)) return;
    const alternativeTitles = recognitionApi.currentTitleAlternatives(document, title);
    const signature = JSON.stringify([location.href, title, alternativeTitles]);
    if (metadataSignature === signature) return;
    const nextTitle = recognitionApi.normalizeTitle(title);
    if (resumeTitle && resumeTitle !== nextTitle) {
      resumeRoute++;
      revokeResumeHint?.(undefined, true);
      resumeHintShown = false;
    }
    resumeTitle = nextTitle;
    metadataSignature = signature;
    safeSendMessage({
      type: 'recognition',
      site: location.hostname,
      url: location.href,
      title,
      alternativeTitles,
      episode: readEpisode(),
      confidence: 'candidate',
      voice: readVoiceLabel() || null,
      observedAt: Date.now()
    }).catch(() => {});
  }

  const nativeFrameSlots = new WeakMap();
  const replacedFrameSlots = new WeakMap();
  let hadFrameFork = false;
  const measuredChildFrames = new Set();
  const childFrameResizeObserver = window !== window.top && typeof ResizeObserver === 'function'
    ? new ResizeObserver(() => reportFrameVisibility()) : null;
  const namedFrameSlots = new Map();
  let nextNativeFrameSlot = 0;

  function nativeFrameSlotId(frame) {
    if (nativeFrameSlots.has(frame)) return nativeFrameSlots.get(frame);
    const previous = frame.id && namedFrameSlots.get(frame.id);
    const reused = previous && !previous.element.isConnected && previous.parent === frame.parentNode;
    const id = reused ? previous.id : ++nextNativeFrameSlot;
    nativeFrameSlots.set(frame, id);
    if (frame.id && (reused || (!previous && namedFrameSlots.size < 128))) {
      namedFrameSlots.set(frame.id, { id, element: frame, parent: frame.parentNode });
    }
    return id;
  }

  function rememberFrameReplacement(record) {
    const removed = Array.from(record.removedNodes).filter((node) => node.tagName === 'IFRAME');
    if (removed.length !== 1) return;
    const [previous] = removed;
    const previousSlot = nativeFrameSlots.get(previous);
    if (!previousSlot || previous.isConnected) return;
    const added = Array.from(record.addedNodes).filter((node) => node.tagName === 'IFRAME');
    const candidates = added.length || !previous.id ? added : Array.from(record.target.children || [])
      .filter((node) => node.tagName === 'IFRAME' && node.id === previous.id);
    if (candidates.length !== 1) return;
    const [replacement] = candidates;
    if (replacement.parentNode !== record.target || !replacement.isConnected) return;
    if (nativeFrameSlotId(replacement) !== previousSlot) replacedFrameSlots.set(replacement, previousSlot);
  }

  function updateFrameVisibilityPolling(onPageChange) {
    const shouldPoll = window === window.top ? likelyAnimePage(topPageTitle(), onPageChange)
      : Boolean(document.querySelector('video')) || deepQueryAll('video').length > 0;
    // The answer is not known until the postponed walk, so keep things as they are.
    pollingUndecided = !shouldPoll && changedSincePlayerWalk && playerWalkTimer !== null;
    if (pollingUndecided) return;
    if (!frameVisibilityTimer && shouldPoll) {
      frameVisibilityTimer = setInterval(reportFrameVisibility, 5000);
    } else if (frameVisibilityTimer && !shouldPoll) {
      clearInterval(frameVisibilityTimer);
      frameVisibilityTimer = null;
    }
  }

  // Also used as an event listener, so only an explicit true means a page change.
  function reportFrameVisibility(onPageChange) {
    const childFrames = deepQueryAll('iframe')
      .filter((frame) => /^https?:/iu.test(frame.src || '') && frame.src.length <= 2000)
      .slice(0, 50);
    // Later reports may arrive before the first report of the fork.
    hadFrameFork ||= childFrames.length > 1;
    if (childFrameResizeObserver) {
      for (const frame of measuredChildFrames) {
        if (childFrames.includes(frame)) continue;
        childFrameResizeObserver.unobserve(frame);
        measuredChildFrames.delete(frame);
      }
      for (const frame of childFrames) {
        if (measuredChildFrames.has(frame)) continue;
        measuredChildFrames.add(frame);
        childFrameResizeObserver.observe(frame);
      }
    }
    const frames = childFrames.map((frame) => {
        const kodikRelay = kodikRelayForFrame(frame);
        return {
          src: frame.src,
          frameSlotId: nativeFrameSlotId(frame),
          replacesFrameSlotId: replacedFrameSlots.get(frame),
          visible: isLocallyVisible(frame),
          kodik: frame.closest('#player_kodik') ? true : undefined,
          kodikRelayAt: kodikRelay?.receivedAt,
          kodikRelayId: kodikRelay?.id,
          episode: kodikRelay?.episode
            ?? recognitionApi.episodeFromPlayerUrl(frame.src || '') ?? episodeFromFrameHost(frame),
          rect: {
            width: Math.round(frame.getBoundingClientRect().width),
            height: Math.round(frame.getBoundingClientRect().height)
          }
        };
      });
    updateFrameVisibilityPolling(onPageChange === true);
    safeSendMessage({
      type: 'frame-visibility',
      visibilitySequence: ++frameVisibilitySequence,
      hadFrameFork: hadFrameFork || undefined,
      documentStartedAt: globalThis.performance?.timeOrigin,
      pageUrl: location.href,
      frames,
      observedAt: receiptTime()
    }).catch(() => {});
  }

  function kodikRelayForFrame(frame) {
    if (!frame.closest('#player_kodik')) return null;
    observeKodikFrame(frame);
    const known = kodikFrameEpisodes.get(frame);
    return known?.src === frame.src && known.document === frame.contentDocument ? known : null;
  }

  function episodeFromFrameHost(frame) {
    const host = frame.getRootNode()?.host;
    if (!host?.tagName?.includes('-')) return null;
    const raw = host.getAttribute('episode') ?? host.getAttribute('data-episode');
    if (!/^\d+$/u.test(raw ?? '')) return null;
    const episode = Number(raw);
    return episode > 0 && episode <= 5000 ? episode : null;
  }

  function reportPageObserved() {
    if (window !== window.top) return;
    observedUrl = location.href;
    safeSendMessage({
      type: 'page-observed',
      url: location.href,
      probe: collectDomProbe(),
      observedAt: Date.now()
    }).catch(() => {});
  }

  // Settled rescans: the document_start snapshot is nearly empty. SPA
  // frontends (anilibria) render title/h1 late WITHOUT media mutations, so
  // the mutation-driven retry never fires — re-evaluate everything on a
  // couple of timers and refresh the diagnostic probe.
  function scheduleSettledRescans() {
    if (window !== window.top) return;
    for (const delay of [4000, 10000]) {
      setTimeout(() => {
        reportTopMetadata();
        reportEpisodeIfChanged();
        reportVoiceIfChanged();
        reportFrameVisibility();
        safeSendMessage({
          type: 'probe-update',
          url: location.href,
          probe: collectDomProbe(),
          observedAt: Date.now()
        }).catch(() => {});
      }, delay);
    }
  }

  // SPA navigation: content scripts don't reload on pushState, so re-evaluate
  // recognition whenever the top URL changed since the last report.
  function handleUrlChangeIfAny() {
    if (supportsNavigation && location.href.split('#', 1)[0] !== initialDreamCastUrl) dreamCastNavigatedAway = true;
    if (location.href === observedUrl) return;
    refreshResumeRoute();
    resetPlayerWalk();
    if (!supportsNavigation || dreamCastNavigatedAway) dreamCastProof = null;
    lastEpisode = null;
    eventEpisode = null;
    lastVoice = '';
    playerInteractionReported = false;
    clearTimeout(playerDeadline);
    observedUrl = location.href;
    if (window === window.top) {
      reportPageObserved();
      reportTopMetadata();
      reportEpisodeIfChanged();
      reportVoiceIfChanged();
      reportFrameVisibility();
      return;
    }
    for (const video of connectedVideos) {
      if (video.isConnected) reportPlayerState(video, 'frame-navigation');
    }
    reportEpisodeIfChanged();
    reportVoiceIfChanged();
  }

  function markNamedVideoReplacement(video) {
    const predecessor = videoRuntime.get(video)?.frameRoute;
    if (!video.id || !predecessor?.mountParent) return;
    const candidates = Array.from(predecessor.mountParent.children)
      .filter(candidate => candidate.tagName === 'VIDEO' && candidate.isConnected && candidate.id === video.id);
    if (candidates.length !== 1) return;
    const successor = videoRuntime.get(candidates[0])?.frameRoute;
    if (successor && successor !== predecessor && successor.owner === candidates[0]) {
      successor.replaces = { id: predecessor.id, mount: predecessor.mount };
    }
  }

  function activateObserver(isTop) {
    if (mediaObserver) return;
    mediaObserver = new MutationObserver((records) => {
      changedSincePlayerWalk = true;
      handleUrlChangeIfAny();
      for (const video of connectedVideos) {
        if (video.isConnected) continue;
        markNamedVideoReplacement(video);
        reportPlayerState(video, 'player-close');
        connectedVideos.delete(video);
      }
      const route = location.href.split('#', 1)[0];
      const routedVideos = isTop ? [] : [...connectedVideos].filter(video => {
        const state = videoRuntime.get(video)?.frameRoute;
        return state?.owner === video && state.selection?.url === route;
      });
      let chipChanged = false;
      let mediaAdded = false;
      let episodeUiAdded = false;
      let voiceUiChanged = false;
      let visibilityChanged = false;
      for (const record of records) {
        // A provider switch can change only the wrapper, without a click
        // or a new active class on the translation itself.
        const target = record.type === 'characterData' ? record.target.parentElement : record.target;
        if (!voiceUiChanged) {
          voiceUiChanged = Boolean(target?.closest?.(VOICE_UI)
            || (record.type === 'attributes' && (
              ['role', 'name', 'data-this-translator'].includes(record.attributeName)
              || (record.attributeName === 'class' && /translat(?:or|ion)|single-?value/i.test(record.oldValue || ''))))
            || (record.type === 'attributes' && ['class', 'style', 'hidden'].includes(record.attributeName)
              && target?.querySelector?.(VOICE_UI)));
        }
        if (routedVideos.length && !chipChanged && record.type !== 'attributes') {
          chipChanged = Boolean(target?.closest?.('button.chip--episode'));
        }
        if (record.type === 'attributes') {
          if (isDreamCastRelease() && record.target?.closest?.('#player')
            && ['class','src'].includes(record.attributeName)) episodeUiAdded = true;
          if (['episode', 'data-episode'].includes(record.attributeName)) {
            invalidateEpisodeAttrCache();
            episodeUiAdded = true;
          }
          if (record.target?.tagName === 'IFRAME') visibilityChanged = true;
          continue;
        }
        rememberFrameReplacement(record);
        for (const node of record.removedNodes) {
          if (!voiceUiChanged && node.nodeType === Node.ELEMENT_NODE) {
            voiceUiChanged = node.matches(VOICE_UI) || Boolean(node.querySelector(VOICE_UI));
          }
          if (node.nodeType === Node.ELEMENT_NODE
            && (node.matches?.('iframe') || node.querySelector?.('iframe'))) {
            visibilityChanged = true;
          }
        }
        for (const node of record.addedNodes) {
          if (!voiceUiChanged && node.nodeType === Node.ELEMENT_NODE) {
            voiceUiChanged = node.matches(VOICE_UI) || Boolean(node.firstElementChild && node.querySelector(VOICE_UI));
          }
          if (routedVideos.length && !chipChanged) {
            chipChanged = Boolean(node.matches?.('button.chip--episode') || node.querySelector?.('button.chip--episode'));
          }
          const result = inspectAddedNode(node);
          mediaAdded ||= result.media;
          episodeUiAdded ||= result.episodeUi;
        }
      }
      if (chipChanged) {
        // Record the chip independently of the playback report throttle.
        const selection = selectedEmbeddedEpisode();
        for (const video of routedVideos) {
          const state = videoRuntime.get(video).frameRoute;
          const bound = state.selection;
          if (!state.media || !hasReplacementMedia(video, state.media)) {
            if (selection === bound.episode) bound.confirmedSelection = true;
          } else if (selection != null && selection !== bound.episode) {
            reportPlayerState(video, 'episode-selection');
          }
        }
      }
      // Shadow hosts may have been attached by any mutation batch — rescan
      // (throttled to 1/s) and hook the observer onto new shadow roots.
      deepScanForMedia();
      // Добавленный узел с [episode]-атрибутом (web-component плеер) обязан
      // сбрасывать мемоизацию так же, как мутация атрибута.
      if (episodeUiAdded) invalidateEpisodeAttrCache();
      if (episodeUiAdded) reportEpisodeIfChanged();
      if (episodeUiAdded || voiceUiChanged) reportVoiceIfChanged();
      // Metadata can hydrate or disappear independently of player mutations.
      // The signature suppresses unchanged rescans and repeated network work.
      if (isTop) reportTopMetadata(true);
      if (mediaAdded || episodeUiAdded || visibilityChanged) {
        if (isTop) reportTopMetadata(true);
        reportFrameVisibility(true);
      }
    });
    mediaObserver.observe(document.documentElement, {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
      attributeOldValue: true,
      attributeFilter: ['episode', 'data-episode', 'class', 'style', 'hidden', 'src', 'role', 'name', 'data-this-translator']
    });
  }

  document.addEventListener('pointerdown', reportPlayerInteraction, {
    capture: true,
    passive: true,
  });
  document.addEventListener('keydown', reportPlayerInteraction, true);

  window.navigation?.addEventListener('currententrychange', event => {
    if (!event.isTrusted || location.hostname !== 'dreamerscast.com') return;
    if (location.href !== observedUrl) handleUrlChangeIfAny();
  });

  function start() {
    const isTop = window === window.top;
    const looksLikePlayerDocument = Boolean(document.querySelector(
      'video, .serial-panel, [class*="player"], [class*="episode"], [class*="series"]'
    )) || /(?:player|embed|video|stream|serial)/iu.test(`${location.hostname}${location.pathname}`);

    observedUrl = location.href;
    document.querySelectorAll('video').forEach(bindVideo);
    if (isTop) {
      reportPageObserved();
      scheduleSettledRescans();
    }
    if (isTop || looksLikePlayerDocument) reportEpisodeIfChanged();
    reportVoiceIfChanged();
    reportTopMetadata();
    if (isTop || looksLikePlayerDocument) reportFrameVisibility();
    if (!isTop && !looksLikePlayerDocument) {
      // Neutral-named frames (widgets or player mirrors without "player" in URL):
      // observer на каждый из десятков таких фреймов — дорого. Вместо этого
      // два отложенных чека: появился <video> (в т.ч. в shadow DOM) — значит
      // это всё-таки плеер, включаем полный детект.
      let neutralActivationObserver = null;
      const activateNeutralFrame = (includeShadowRoots) => {
        if (mediaObserver) return true;
        const hasVideo = Boolean(document.querySelector('video'))
          || (includeShadowRoots && deepQueryAll('video').length > 0);
        const hasNestedFrame = Boolean(document.querySelector('iframe'))
          || (includeShadowRoots && deepQueryAll('iframe').length > 0);
        if (!hasVideo && !hasNestedFrame) return false;
        neutralActivationObserver?.disconnect();
        activateObserver(false);
        document.querySelectorAll('video').forEach(bindVideo);
        deepScanForMedia(true);
        reportFrameVisibility();
        // The parent may commit its navigation after this wrapper starts.
        if (hasNestedFrame && !hasVideo) setTimeout(reportFrameVisibility, 1000);
        return true;
      };
      // A child parsed before startup will not appear in a later mutation.
      if (activateNeutralFrame(false)) return;
      neutralActivationObserver = new MutationObserver((records) => {
        const addedMedia = records.some((record) => [...record.addedNodes].some((node) => (
          node.nodeType === Node.ELEMENT_NODE
          && (node.matches?.('video, iframe') || node.querySelector?.('video, iframe'))
        )));
        if (addedMedia) activateNeutralFrame(false);
      });
      neutralActivationObserver.observe(document.documentElement, { childList: true, subtree: true });
      for (const delay of [3000, 9000]) {
        setTimeout(() => {
          activateNeutralFrame(true);
        }, delay);
      }
      return;
    }

    activateObserver(isTop);
    deepScanForMedia(true);
    if (isTop || looksLikePlayerDocument) {
      // The custom player may be mounted after document_start, so top pages
      // must listen before the initial DOM already looks player-like.
      document.addEventListener('episodeChange', reportEpisodeEvent, { capture: true, passive: true });
      document.addEventListener('episodechange', reportEpisodeEvent, { capture: true, passive: true });
    }
    if (looksLikePlayerDocument) {
      document.addEventListener('change', () => {
        handleUrlChangeIfAny();
        reportEpisodeIfChanged();
      }, { capture: true, passive: true });
      document.addEventListener('click', () => queueMicrotask(() => {
        handleUrlChangeIfAny();
        reportEpisodeIfChanged();
      }), {
        capture: true,
        passive: true
      });
    }
    if (isTop || looksLikePlayerDocument) {
      document.addEventListener('change', reportVoiceIfChanged, { capture: true, passive: true });
      document.addEventListener('click', () => queueMicrotask(reportVoiceIfChanged), {
        capture: true,
        passive: true
      });
    }
    window.addEventListener('popstate', () => queueMicrotask(handleUrlChangeIfAny), { passive: true });
    window.addEventListener('hashchange', () => queueMicrotask(handleUrlChangeIfAny), { passive: true });
    if (isTop) {
      document.addEventListener('click', () => queueMicrotask(() => {
        handleUrlChangeIfAny();
        reportFrameVisibility();
      }), { capture: true, passive: true });
      document.addEventListener('change', reportFrameVisibility, { capture: true, passive: true });
      window.addEventListener('resize', reportFrameVisibility, { passive: true });
    }
  }

  // The script runs at document_start, but its visibility checks force style and
  // layout. Doing that while the page is still parsing makes Chrome fetch the
  // page's preloaded images from the extension world and log "A preload ... is
  // not used because it is a cross-world-for-csp resource mismatch". Start once
  // the page has parsed and rendered on its own; the timeout covers background
  // tabs, where animation frames do not run.
  // Dedicated Kodik relays can arrive before a neutral wrapper starts its
  // observer. Generic episode messages still require the top frame.
  let started = false;
  window.addEventListener('message', reportEpisodeMessage, { capture: true, passive: true });
  const startOnce = () => {
    if (started) return;
    started = true;
    start();
  };
  const startAfterFirstRender = () => {
    requestAnimationFrame(() => setTimeout(startOnce, 0));
    setTimeout(startOnce, 500);
  };
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', startAfterFirstRender, { once: true });
  } else {
    startOnce();
  }
})();
