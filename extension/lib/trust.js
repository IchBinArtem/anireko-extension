(function initTrust(global) {
  const TOP_ONLY = new Set([
    'page-observed', 'probe-update', 'recognition', 'player-deadline',
  ]);
  const ALLOWED_TYPES = new Set([
    ...TOP_ONLY, 'voice-change', 'episode-observed', 'player-progress',
    'player-interaction',
    'frame-visibility',
  ]);

  function httpOrigin(value) {
    try {
      const url = new URL(value);
      return ['http:', 'https:'].includes(url.protocol) ? url.origin : null;
    } catch {
      return null;
    }
  }

  function permissionPattern(origin) {
    const normalized = httpOrigin(origin);
    return normalized ? `${normalized}/*` : null;
  }

  function normalizedFrameUrl(value) {
    try {
      const url = new URL(value);
      url.hash = '';
      return url.href;
    } catch {
      return '';
    }
  }

  function looseFrameUrl(value) {
    try {
      const url = new URL(value);
      return `${url.origin}${url.pathname}`.replace(/\/$/u, '');
    } catch {
      return normalizedFrameUrl(value);
    }
  }

  function uniqueUrlMatch(items, targetUrl, urlOf) {
    const exactTarget = normalizedFrameUrl(targetUrl);
    const exact = items.filter((item) => normalizedFrameUrl(urlOf(item)) === exactTarget);
    if (exact.length === 1) return exact[0];
    if (exact.length > 1) return null;
    const looseTarget = looseFrameUrl(targetUrl);
    const loose = items.filter((item) => looseFrameUrl(urlOf(item)) === looseTarget);
    return loose.length === 1 ? loose[0] : null;
  }

  function uniqueEpisode(values) {
    const episodes = [...new Set(values.filter((value) => Number.isInteger(value)))];
    return episodes.length === 1 ? episodes[0] : null;
  }

  // A real video may live several cross-origin iframes below the anime page
  // (site -> wrapper -> player). Resolve the one fresh document-bound path so
  // visibility and an explicit episode carried by any iframe URL stay joined.
  // URL/document duplicates remain ambiguous instead of authorizing a guess.
  function findFramePath(frameReports, topDocumentId, targetUrl, targetDocumentId, maxAge, includeHidden = false) {
    if (!frameReports || !topDocumentId || !targetDocumentId || !httpOrigin(targetUrl)) return null;
    const now = Date.now();
    const reports = Object.entries(frameReports)
      .filter(([, report]) => report && httpOrigin(report.documentUrl) && Array.isArray(report.frames)
        && Number.isFinite(report.observedAt)
        && report.observedAt >= now - maxAge && report.observedAt < now + 60_000)
      .map(([documentId, report]) => ({ documentId, ...report }));
    if (reports.length > 200) return null;
    const root = reports.find((report) => report.documentId === topDocumentId);
    if (!root) return null;
    const targetDocument = uniqueUrlMatch(reports, targetUrl, (report) => report.documentUrl);
    if (targetDocument?.documentId !== targetDocumentId) return null;

    const queue = [{ report: root, episodes: [], kodik: false, visible: true, path: new Set([root.documentId]) }];
    const results = [];
    let traversed = 0;
    while (queue.length) {
      const current = queue.shift();
      const report = current?.report;
      traversed += 1;
      if (!report || traversed > 1000) return null;

      for (const frame of report.frames) {
        const child = uniqueUrlMatch(
          reports.filter((candidate) => !current.path.has(candidate.documentId)),
          frame.src,
          (candidate) => candidate.documentUrl
        );
        if (!child) continue;
        const episodes = Number.isInteger(frame.episode)
          ? [...current.episodes, frame.episode]
          : current.episodes;
        const relayHere = frame.kodikRelayAt > (current.kodikRelayAt || 0);
        const kodikRelayAt = relayHere ? frame.kodikRelayAt : current.kodikRelayAt;
        const kodikRelayOrigin = relayHere && frame.kodikRelayId ? `${report.documentId}:${frame.kodikRelayId}`
          : relayHere ? null : current.kodikRelayOrigin;
        const kodikRelayDocumentId = relayHere ? child.documentId : current.kodikRelayDocumentId;
        // A replaced ancestor identifies the leaf only along an unbranched
        // suffix. A former fork still cannot identify the original leaf.
        const ancestorFrameSlots = report.frames.length === 1 && !report.hadFrameFork
          ? current.ancestorFrameSlots : undefined;
        if (child.documentId === targetDocumentId) {
          results.push({ path: [...current.path], visible: current.visible && frame.visible, episode: uniqueEpisode(episodes),
            ...(current.kodik || frame.kodik === true ? { kodik: true } : {}),
            ...(kodikRelayAt > 0 ? { kodikRelayAt } : {}),
            ...(kodikRelayOrigin ? { kodikRelayOrigin, kodikRelayDocumentId } : {}),
            ...((current.kodik || frame.kodik === true) && ancestorFrameSlots?.length ? { ancestorFrameSlots } : {}),
            ...(frame.frameSlotId ? { targetFrameSlot: `${report.documentId}:${frame.frameSlotId}` } : {}),
            ...(frame.replacesFrameSlotId ? { replacesTargetFrameSlot: `${report.documentId}:${frame.replacesFrameSlotId}` } : {}) });
          if (results.length > 1) return null;
          continue;
        }
        if (frame.visible === true || includeHidden) {
          if (queue.length + traversed >= 1000) return null;
          queue.push({
            report: child,
            episodes,
            kodik: current.kodik || frame.kodik === true,
            kodikRelayAt,
            kodikRelayOrigin,
            kodikRelayDocumentId,
            ancestorFrameSlots: frame.frameSlotId
              ? [...(ancestorFrameSlots || []), {
                slot: `${report.documentId}:${frame.frameSlotId}`,
                child: child.documentId,
                ...(frame.replacesFrameSlotId ? { replaces: `${report.documentId}:${frame.replacesFrameSlotId}` } : {}),
              }] : undefined,
            visible: current.visible && frame.visible,
            path: new Set([...current.path, child.documentId]),
          });
        }
      }
    }
    return results.length === 1 ? results[0] : null;
  }

  function resolveFrameContext(frameReports, topDocumentId, targetUrl, targetDocumentId) {
    const result = findFramePath(frameReports, topDocumentId, targetUrl, targetDocumentId, 20_000);
    if (!result) return null;
    const { path, ...context } = result;
    return context;
  }

  // This observation can correlate a relay with media loaded in a hidden
  // frame. It never authorizes rendering or saving progress.
  function observeKodikRelay(frameReports, topDocumentId, targetUrl, targetDocumentId) {
    const path = findFramePath(frameReports, topDocumentId, targetUrl, targetDocumentId, 20_000, true);
    return path?.kodik && Number.isInteger(path.episode) && Number.isFinite(path.kodikRelayAt)
      ? { episode: path.episode, receivedAt: path.kodikRelayAt } : null;
  }

  function frameVisibilityRefreshTargets(frameReports, topDocumentId, targetUrl, targetDocumentId) {
    // Older visibility can identify whom to ask for a new report. It cannot
    // authorize playing or saving progress through that path.
    const result = findFramePath(frameReports, topDocumentId, targetUrl, targetDocumentId, Infinity);
    return result?.visible === true ? result.path : [];
  }

  function hiddenKodikWrapperToRefresh(frameReports, topDocumentId, targetUrl, targetDocumentId) {
    const result = findFramePath(frameReports, topDocumentId, targetUrl, targetDocumentId, Infinity);
    // Only the last hop is hidden. Every ancestor above its wrapper is visible,
    // so the wrapper can remeasure without authorizing the cached observation.
    return result?.kodik && !result.visible && result.path.length > 1 ? result.path.at(-1) : null;
  }

  function resolveFrameVisibility(frameReports, topDocumentId, targetUrl, targetDocumentId) {
    return resolveFrameContext(frameReports, topDocumentId, targetUrl, targetDocumentId)?.visible ?? null;
  }

  function resolvePlayerEpisode(messageEpisode, messageAuthoritative, previous, frameEpisode, frameNavigated) {
    const previousAuthoritative = !frameNavigated && previous?.episodeAuthoritative === true;
    if (messageAuthoritative) {
      return { episode: messageEpisode, authoritative: true, signalKind: 'player-report' };
    }
    if (previousAuthoritative) {
      return {
        episode: previous.episode,
        authoritative: true,
        signalKind: previous.episodeSignalKind || 'player-report',
      };
    }
    if (messageEpisode != null) {
      return { episode: messageEpisode, authoritative: false, signalKind: 'player-report' };
    }
    if (!frameNavigated && previous?.episode != null
      && previous.episodeSignalKind !== 'iframe-chain') {
      return {
        episode: previous.episode,
        authoritative: false,
        signalKind: previous.episodeSignalKind || 'player-report',
      };
    }
    if (Number.isInteger(frameEpisode)) {
      return { episode: frameEpisode, authoritative: false, signalKind: 'iframe-chain' };
    }
    return { episode: null, authoritative: false, signalKind: null };
  }

  function validObservedAt(value) {
    const number = Number(value);
    const now = Date.now();
    return Number.isFinite(number) && number >= now - 5 * 60_000 && number < now + 60_000;
  }

  function validListMarksMessage(message, sender, runtimeId) {
    if (message?.type !== 'list-marks' || sender?.id !== runtimeId || sender.frameId !== 0
      || !Number.isInteger(sender.tab?.id) || !sender.documentId
      || (sender.documentLifecycle && sender.documentLifecycle !== 'active')) return false;
    const origin = httpOrigin(sender.url);
    if (!origin || httpOrigin(sender.tab.url) !== origin) return false;
    const host = new URL(origin).hostname;
    if (host === 'anireko.com' || host.endsWith('.anireko.com')) return false;
    const { MAX_KEYS, validKey } = global.AniRekoListMarks;
    if (!Array.isArray(message.keys) || message.keys.length > MAX_KEYS) return false;
    let count = 0;
    return message.keys.every(group => Array.isArray(group) && group.length > 0
      && (count += group.length) <= MAX_KEYS && group.every(validKey));
  }

  function validateSensorMessage(message, sender, runtimeId) {
    if (!message || typeof message !== 'object' || !ALLOWED_TYPES.has(message.type)) {
      return { ok: false, reason: 'payload_invalid' };
    }
    if (!sender?.tab?.id || sender.id !== runtimeId) {
      return { ok: false, reason: 'sender_invalid' };
    }
    // Chromium can retain the initial about:blank sender URL for a committed
    // same-origin wrapper. Its active native document and origin still bind a
    // visibility report to the normal origin and frame-chain checks below.
    const committedFrameVisibility = message.type === 'frame-visibility'
      && sender.url === 'about:blank' && Number(sender.frameId) > 0
      && sender.documentLifecycle === 'active' && Boolean(sender.documentId);
    const senderOrigin = httpOrigin(committedFrameVisibility ? sender.origin : sender.url || sender.origin);
    const topOrigin = httpOrigin(sender.tab.url);
    const documentOrigin = httpOrigin(message.documentUrl);
    if (!senderOrigin || !topOrigin || senderOrigin !== documentOrigin) {
      return { ok: false, reason: 'sender_origin_mismatch' };
    }
    if (typeof message.documentToken !== 'string'
      || message.documentToken.length < 16 || message.documentToken.length > 128
      || !validObservedAt(message.observedAt)) {
      return { ok: false, reason: 'payload_invalid' };
    }
    if (TOP_ONLY.has(message.type) && Number(sender.frameId || 0) !== 0) {
      return { ok: false, reason: 'top_frame_required' };
    }
    if (message.type === 'recognition'
      && (typeof message.title !== 'string' || message.title.length < 2 || message.title.length > 180)) {
      return { ok: false, reason: 'payload_invalid' };
    }
    if (message.type === 'recognition' && message.alternativeTitles != null
      && (!Array.isArray(message.alternativeTitles) || message.alternativeTitles.length > 4
        || message.alternativeTitles.some((title) => typeof title !== 'string'
          || title.length < 2 || title.length > 180))) {
      return { ok: false, reason: 'payload_invalid' };
    }
    const boundary = message.type === 'frame-visibility' ? message.documentStartedAt
      : message.type === 'player-progress' ? message.mediaStartedAt : null;
    if (boundary != null && (!Number.isFinite(boundary) || boundary <= 0 || boundary > message.observedAt + 1)) {
      return { ok: false, reason: 'payload_invalid' };
    }
    if ((message.type === 'frame-visibility' || (message.type === 'player-progress' && message.reason === 'initial-state-refresh'))
      && sender.documentLifecycle && sender.documentLifecycle !== 'active') {
      return { ok: false, reason: 'stale_navigation' };
    }
    if (message.type === 'frame-visibility'
      && ((message.visibilitySequence != null
        && (!Number.isSafeInteger(message.visibilitySequence) || message.visibilitySequence < 1))
        || (message.hadFrameFork != null && typeof message.hadFrameFork !== 'boolean')
        || !Array.isArray(message.frames) || message.frames.length > 50
        || message.frames.some((frame) => !frame || !httpOrigin(frame.src) || frame.src.length > 2000
          || typeof frame.visible !== 'boolean'
          || (frame.kodik != null && typeof frame.kodik !== 'boolean')
          || (frame.kodikRelayAt != null && (frame.kodik !== true || !Number.isInteger(frame.episode)
            || !Number.isFinite(frame.kodikRelayAt) || frame.kodikRelayAt <= 0 || frame.kodikRelayAt > message.observedAt + 1))
          || (frame.frameSlotId != null && (!Number.isSafeInteger(frame.frameSlotId) || frame.frameSlotId < 1))
          || (frame.replacesFrameSlotId != null && (!frame.frameSlotId
            || !Number.isSafeInteger(frame.replacesFrameSlotId) || frame.replacesFrameSlotId < 1
            || frame.replacesFrameSlotId === frame.frameSlotId))
          || (frame.kodikRelayId != null && (!Number.isSafeInteger(frame.kodikRelayId) || frame.kodikRelayId < 1
            || !Number.isFinite(frame.kodikRelayAt)))
          || !Number.isFinite(frame.rect?.width) || frame.rect.width < 0 || frame.rect.width > 10000
          || !Number.isFinite(frame.rect?.height) || frame.rect.height < 0 || frame.rect.height > 10000
          || (frame.episode != null
            && (!Number.isInteger(frame.episode) || frame.episode < 1 || frame.episode > 5000))))) {
      return { ok: false, reason: 'payload_invalid' };
    }
    if (message.type === 'player-progress') {
      const duration = message.duration;
      const current = message.currentTime;
      const slot = message.frameMediaSlot;
      if ((slot != null && (Number(sender.frameId || 0) === 0 || typeof slot.id !== 'string' || !/^video-\d{1,12}$/u.test(slot.id)
          || !Number.isSafeInteger(slot.mount) || slot.mount < 1
          || (slot.mediaVersion != null && (!Number.isSafeInteger(slot.mediaVersion) || slot.mediaVersion < 1))
          || (slot.sourceId != null && (!Number.isSafeInteger(slot.sourceId) || slot.sourceId < 1))
          || (slot.firstSeenAt != null && (!Number.isFinite(slot.firstSeenAt)
            || slot.firstSeenAt <= 0 || slot.firstSeenAt > message.observedAt))
          || ((slot.replacesSlotId != null || slot.replacesMount != null)
            && (typeof slot.replacesSlotId !== 'string' || !/^video-\d{1,12}$/u.test(slot.replacesSlotId)
              || slot.replacesSlotId === slot.id || !Number.isSafeInteger(slot.replacesMount) || slot.replacesMount < 1))))
        || (duration != null && (!Number.isFinite(duration) || duration < 0 || duration > 86400))
        || (current != null && (!Number.isFinite(current) || current < 0 || current > 86400))
        || (message.episode != null
          && (!Number.isInteger(message.episode) || message.episode < 1 || message.episode > 5000))
        || (message.episodeAuthoritative != null
          && typeof message.episodeAuthoritative !== 'boolean')) {
        return { ok: false, reason: 'payload_invalid' };
      }
    }
    if (message.type === 'episode-observed') {
      const sourceKinds = new Set(['top-dom', 'player-dom', 'document-event', 'player-message']);
      if (!Number.isInteger(message.episode) || message.episode < 1 || message.episode > 5000
        || typeof message.authoritative !== 'boolean'
        || !sourceKinds.has(message.sourceKind)
        || (message.sourceKind === 'player-message'
          && (!httpOrigin(message.sourceFrameUrl) || String(message.sourceFrameUrl).length > 2000))) {
        return { ok: false, reason: 'payload_invalid' };
      }
      if (message.sourceKind === 'player-message' && Number(sender.frameId || 0) !== 0) {
        return { ok: false, reason: 'top_frame_required' };
      }
    }
    if (message.type === 'voice-change' && message.voice !== null
      && (typeof message.voice !== 'string' || message.voice.length < 1 || message.voice.length > 100)) {
      return { ok: false, reason: 'payload_invalid' };
    }
    if (message.type === 'player-interaction'
      && !['pointer', 'keyboard'].includes(message.interactionKind)) {
      return { ok: false, reason: 'payload_invalid' };
    }
    return {
      ok: true,
      tabId: sender.tab.id,
      origin: senderOrigin,
      topOrigin,
      documentId: sender.documentId || `frame-${sender.frameId || 0}`,
      documentUrl: message.documentUrl,
      documentToken: message.documentToken,
      frameId: Number(sender.frameId || 0),
      topFrame: Number(sender.frameId || 0) === 0,
    };
  }

  // Top-document videos are directly observable by their content script.
  // Child-frame videos need a matching top-frame visibility report; treating
  // an unknown iframe as visible would leave a short hidden-player race.
  function playerVisibilityConfirmed(player) {
    if (!player || player.locallyVisible === false) return false;
    return Number(player.frameId || 0) === 0 || player.frameVisible === true;
  }

  global.AniRekoTrust = {
    validListMarksMessage,
    httpOrigin,
    looseFrameUrl,
    permissionPattern,
    playerVisibilityConfirmed,
    resolveFrameContext,
    resolveFrameVisibility,
    frameVisibilityRefreshTargets,
    observeKodikRelay,
    hiddenKodikWrapperToRefresh,
    resolvePlayerEpisode,
    validateSensorMessage,
  };
})(typeof globalThis !== 'undefined' ? globalThis : self);
