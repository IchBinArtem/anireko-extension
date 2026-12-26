(() => {
  if (window !== window.top || /(?:^|\.)anireko\.com$/u.test(location.hostname)) return;

  const { titleKeys, MAX_KEYS } = AniRekoListMarks;
  const TITLE = 'h2,h3,h4,a,.title,.name,[class$="-title"],[class*="-title "],[class$="_title"],[class$="-name"]';
  const EXCLUDED = 'nav,header,footer,form,h1,textarea,input,[contenteditable]:not([contenteditable="false"]),'
    + '[role="navigation"],[role="banner"],[role="contentinfo"],[role="form"],[role="textbox"],'
    + '.comments,.comment,#comments,[class*="comment-"],[class*="-comment"]';
  const MARK = '[data-anireko-list-mark]';
  const records = new Map();
  const dirty = new Set();
  const near = new Set();
  const removed = new Set();
  const roots = new Set();
  const candidateByContainer = new WeakMap();
  let walk;
  let observer;
  let viewport;
  let markCount = 0;
  let scanTimer;
  let probeTimer;
  let pending = false;
  let active = false;
  let epoch = 0;
  let route = location.href;
  let snapshot;

  function drawMark(title, mark) {
    const completed = mark.status === 'completed';
    const host = document.createElement('span');
    host.setAttribute('data-anireko-list-mark', '');
    const ru = chrome.i18n.getUILanguage().startsWith('ru');
    // The page can measure the host, so its box is the same for every state.
    host.style.cssText = 'all:initial!important;display:inline-block!important;width:28px!important;'
      + 'height:16px!important;margin-inline-end:6px!important;vertical-align:middle!important;pointer-events:none!important';
    const label = document.createElement('span');
    label.setAttribute('role', 'img');
    label.setAttribute('aria-label', completed ? (ru ? 'Просмотрено' : 'Completed')
      : (ru ? `Серия ${mark.episode}` : `Episode ${mark.episode}`));
    // Solid colors stay readable on both light and dark sites.
    label.style.cssText = 'display:flex;align-items:center;justify-content:center;width:28px;height:16px;'
      + 'border-radius:8px;color:#fff;font:700 11px/1 system-ui,sans-serif;font-variant-numeric:tabular-nums;'
      + `background:${completed ? '#15803d' : '#4f46e5'}`;
    if (completed) {
      const icon = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      icon.setAttribute('viewBox', '0 0 12 12');
      icon.style.cssText = 'width:12px;height:12px;fill:none;stroke:#fff;stroke-width:2.2;stroke-linecap:round;stroke-linejoin:round';
      const check = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      check.setAttribute('d', 'M2 6.4 4.8 9 10 3.2');
      icon.append(check);
      label.append(icon);
    } else label.textContent = String(mark.episode);
    host.attachShadow({ mode: 'closed' }).append(label);
    // In front of the text: a clipped long title must not hide or wrap the mark.
    title.prepend(host);
    return host;
  }

  function similarCard(left, right) {
    return right && left.localName === right.localName
      && (!left.classList.length || [...left.classList].some(name => right.classList.contains(name)));
  }

  function repeated(card) {
    let matches = 1;
    for (const direction of ['previousElementSibling', 'nextElementSibling']) {
      let sibling = card[direction];
      for (let i = 0; sibling && i < 8; i++, sibling = sibling[direction]) {
        if (similarCard(card, sibling) && ++matches >= 3) return true;
      }
    }
    return false;
  }

  function cardFor(title, remember = false) {
    if (!title.matches(TITLE) || title.closest(EXCLUDED)
      || title.querySelector(TITLE) || title.children.length > 4) return null;
    for (let card = title, depth = 0; card && depth < 6; card = card.parentElement, depth++) {
      if (card.matches('main,body,html,h1')) return null;
      // A card is a repeated container or a link, rather than repeated fields
      // inside one card (for example several headings in one list item).
      if (!card.matches('article,li,div,section,a,[role="listitem"]')) continue;
      if (remember) candidateByContainer.set(card, title);
      if (repeated(card)) return card;
    }
    return null;
  }

  function titleText(title) {
    const text = title.textContent.replace(/\s+/gu, ' ').trim();
    if (!/(?:…|\.{3})$/u.test(text)) return text;
    const full = title.getAttribute('title')?.replace(/\s+/gu, ' ').trim();
    const prefix = text.replace(/(?:…|\.{3})$/u, '').trimEnd();
    return prefix.length >= 3 && full?.startsWith(prefix) && full.length > text.length ? full : '';
  }

  function contradictsTitle(title, card, raw) {
    // Ignore the title itself. Read the card only when it is near the viewport.
    const rest = card === title ? '' : card.textContent.replace(title.textContent, ' ').slice(0, 1000);
    const years = text => [...text.matchAll(/\b(?:19|20)\d{2}\b/gu)].map(match => match[0]);
    const seasons = text => [...text.matchAll(/(?:сезон|season|тв|tv)\s*[-:#]?\s*(\d+)|(\d+)(?:st|nd|rd|th)?\s*(?:сезон|season)/giu)]
      .map(match => Number(match[1] || match[2]));
    return [years, seasons].some(extract => {
      const inTitle = extract(raw);
      return inTitle.length && extract(rest).some(value => !inTitle.includes(value));
    });
  }

  function readCandidate(record) {
    if (!record.title.isConnected || cardFor(record.title) !== record.card) return null;
    const raw = titleText(record.title);
    if (raw.length < 3 || raw.length > 180 || contradictsTitle(record.title, record.card, raw)) return null;
    const keys = titleKeys(raw);
    return keys.length && keys.length <= MAX_KEYS ? { raw, keys } : null;
  }

  function erase(record) {
    if (!record.host) return;
    record.host.remove();
    record.host = null;
    markCount--;
  }

  function forget(record) {
    erase(record);
    records.delete(record.card);
    dirty.delete(record);
    near.delete(record);
    viewport.unobserve(record.card);
  }

  function register(title) {
    if (!title.matches(TITLE)) return;
    const card = cardFor(title, true);
    if (!card) return;
    const existing = records.get(card);
    if (existing?.title.isConnected && card.contains(existing.title)) return;
    if (existing) forget(existing);
    records.set(card, { card, title, revision: 0, host: null, raw: null });
    viewport.observe(card);
  }

  function invalidateAround(element) {
    for (let node = element, depth = 0; node && depth < 8; node = node.parentElement, depth++) {
      const record = records.get(node);
      if (!record) continue;
      const candidate = readCandidate(record);
      if (record.raw === (candidate?.raw ?? null)) return;
      record.raw = candidate?.raw ?? null;
      record.revision++;
      erase(record);
      if (near.has(record)) dirty.add(record);
      return;
    }
  }

  function schedule() {
    if (!active || scanTimer) return;
    scanTimer = setTimeout(scan, 45);
  }

  function scan() {
    scanTimer = null;
    if (changeRoute() || !active) return;
    const deadline = performance.now() + 5;
    for (let count = 0; count < 200 && performance.now() < deadline; count++) {
      if (!walk) {
        const queue = removed.size ? removed : roots;
        const root = queue.values().next().value;
        if (!root) break;
        const removing = queue === removed;
        queue.delete(root);
        if (removing === root.isConnected) continue;
        walk = { root, removing, current: root, nodes: document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT) };
      }
      const node = walk.current;
      if (walk.removing) {
        const record = records.get(node);
        if (record && !node.isConnected) forget(record);
      } else if (node.isConnected) register(node);
      walk.current = walk.nodes.nextNode();
      if (!walk.current) walk = null;
    }
    if (!pending && dirty.size) void matchVisible();
    if (walk || roots.size || removed.size || (!pending && dirty.size)) schedule();
  }

  async function matchVisible() {
    const candidates = [];
    let keyCount = 0;
    const deadline = performance.now() + 5;
    for (const record of dirty) {
      if (performance.now() >= deadline || candidates.length >= 24 || markCount >= 500) break;
      const candidate = readCandidate(record);
      if (candidate && keyCount + candidate.keys.length > MAX_KEYS) break;
      dirty.delete(record);
      record.raw = candidate?.raw ?? null;
      if (!candidate) continue;
      keyCount += candidate.keys.length;
      candidates.push({ record, candidate, revision: record.revision });
    }
    if (markCount >= 500) dirty.clear();
    if (!candidates.length) return;
    const captured = epoch;
    pending = true;
    const reply = await query(candidates.map(({ candidate }) => candidate.keys));
    if (captured !== epoch || changeRoute()) return;
    pending = false;
    if (!reply?.available) { stop(); return; }
    if (snapshot !== reply.snapshot) {
      stop();
      snapshot = reply.snapshot;
      start();
      probeTimer = setTimeout(probe, 60_000);
      return;
    }
    for (const [i, { record, candidate, revision }] of candidates.entries()) {
      if (markCount >= 500) break;
      const mark = reply.matches[i];
      if (mark && records.get(record.card) === record && !record.host && record.revision === revision
        && near.has(record) && readCandidate(record)?.raw === candidate.raw) {
        record.host = drawMark(record.title, mark);
        markCount++;
      }
    }
    if (dirty.size) schedule();
  }

  function changed(mutations) {
    if (changeRoute()) return;
    for (const mutation of mutations) {
      const target = mutation.target.nodeType === Node.ELEMENT_NODE ? mutation.target : mutation.target.parentElement;
      const added = [...mutation.addedNodes].filter(node => !node.matches?.(MARK));
      const gone = [...mutation.removedNodes].filter(node => !node.matches?.(MARK));
      if (mutation.type === 'childList' && !added.length && !gone.length) continue;
      invalidateAround(target);
      const title = target?.closest(TITLE);
      if (title && !title.closest(EXCLUDED)) register(title);
      for (const node of added) if (node.nodeType === Node.ELEMENT_NODE) roots.add(node);
      for (const node of gone) if (node.nodeType === Node.ELEMENT_NODE && records.size) removed.add(node);
      for (const node of added) {
        if (node.nodeType !== Node.ELEMENT_NODE) continue;
        // A third sibling can qualify an already visited title without walking
        // the neighboring subtree again.
        for (const sibling of [node.previousElementSibling, node.previousElementSibling?.previousElementSibling,
          node.nextElementSibling, node.nextElementSibling?.nextElementSibling]) {
          const candidate = candidateByContainer.get(sibling);
          if (candidate?.isConnected) register(candidate);
        }
      }
    }
    if (roots.size || removed.size || dirty.size) schedule();
  }

  function start() {
    if (active) return;
    active = true;
    viewport = new IntersectionObserver(entries => {
      for (const entry of entries) {
        const record = records.get(entry.target);
        if (!record) continue;
        if (entry.isIntersecting) {
          near.add(record);
          if (!record.host) dirty.add(record);
        } else {
          near.delete(record);
          dirty.delete(record);
        }
      }
      if (dirty.size) schedule();
    }, { rootMargin: '300px' });
    observer = new MutationObserver(changed);
    observer.observe(document.body, { subtree: true, childList: true, characterData: true,
      attributes: true, attributeFilter: ['title'] });
    roots.add(document.body);
    schedule();
  }

  function stop() {
    epoch++;
    active = pending = false;
    snapshot = null;
    clearTimeout(scanTimer);
    clearTimeout(probeTimer);
    scanTimer = null;
    walk = null;
    observer?.disconnect();
    viewport?.disconnect();
    for (const record of records.values()) erase(record);
    records.clear();
    dirty.clear();
    near.clear();
    removed.clear();
    roots.clear();
  }

  function changeRoute() {
    if (route === location.href) return false;
    route = location.href;
    stop();
    void probe();
    return true;
  }

  async function query(keys) {
    try { return await chrome.runtime.sendMessage({ type: 'list-marks', keys }); }
    catch { return null; }
  }

  async function probe() {
    clearTimeout(probeTimer);
    if (document.visibilityState === 'hidden' && !active) return;
    const captured = epoch;
    const reply = await query([]);
    if (captured !== epoch || changeRoute()) return;
    if (!reply?.available) { stop(); return; }
    if (snapshot !== null && snapshot !== undefined && snapshot !== reply.snapshot) stop();
    snapshot = reply.snapshot;
    start();
    probeTimer = setTimeout(probe, 60_000);
  }

  chrome.runtime.onMessage.addListener(message => {
    if (message?.type !== 'anireko-list-marks-reset') return;
    stop();
    if (message.refresh) probeTimer = setTimeout(probe, 75);
  });
  window.navigation?.addEventListener('currententrychange', changeRoute);
  window.addEventListener('popstate', changeRoute);
  window.addEventListener('hashchange', changeRoute);
  window.addEventListener('pagehide', stop);
  window.addEventListener('pageshow', event => { if (event.persisted) void probe(); });
  document.addEventListener('visibilitychange', () => { if (!document.hidden) void probe(); });
  void probe();
})();
