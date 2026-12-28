(() => {
  if (window !== window.top || /(?:^|\.)anireko\.com$/u.test(location.hostname)) return;

  const { titleKeys, MAX_KEYS } = AniRekoListMarks;
  const TITLE = 'h2,h3,h4,a,.title,.name,[class$="-title"],[class*="-title "],[class$="_title"],[class$="-name"]';
  const EXCLUDED = 'nav,header,footer,form,h1,textarea,input,[contenteditable]:not([contenteditable="false"]),'
    + '[role="navigation"],[role="banner"],[role="contentinfo"],[role="form"],[role="textbox"],'
    + '.comments,.comment,#comments,[class*="comment-"],[class*="-comment"]';
  const records = new Map();
  const dirty = new Set();
  const near = new Set();
  const removed = new Set();
  const roots = new Set();
  const changedTargets = new Set();
  const ownMarks = new WeakSet();
  const ready = new Map();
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
  let retryAt = 0;

  function drawMark(title, card, mark) {
    const style = getComputedStyle(title);
    const rtl = style.direction === 'rtl';
    const bounds = title.getBoundingClientRect();
    const container = card.getBoundingClientRect();
    // Use only existing space in the card. A mark must not displace the
    // title, obscure a neighboring card, or get clipped by an ellipsis box.
    const inset = parseFloat(rtl ? style.paddingRight : style.paddingLeft) || 0;
    const gap = style.overflowX === 'visible'
      ? (rtl ? container.right - bounds.right : bounds.left - container.left) + inset : inset;
    if (gap < 34 || bounds.height < 16) return null;
    const completed = mark.status === 'completed';
    const host = document.createElement('span');
    ownMarks.add(host);
    host.setAttribute('data-anireko-list-mark', '');
    const ru = chrome.i18n.getUILanguage().startsWith('ru');
    // The page can measure the host, so its box is the same for every state.
    host.style.cssText = 'all:initial!important;position:absolute!important;display:block!important;width:28px!important;'
      + 'height:16px!important;pointer-events:none!important;'
      + `transform:translateX(${rtl ? 34 : -34}px)!important`;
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
      || title.children.length - Number(ownMarks.has(title.firstElementChild)) > 4) return null;
    const descendants = document.createTreeWalker(title, NodeFilter.SHOW_ELEMENT);
    for (let child = descendants.nextNode(), count = 0; child; child = descendants.nextNode()) {
      if (++count > 32 || child.matches(TITLE)) return null;
    }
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
    const text = boundedText(title, null, 360).replace(/\s+/gu, ' ').trim();
    if (!/(?:…|\.{3})$/u.test(text)) return text;
    const full = title.getAttribute('title')?.slice(0, 361).replace(/\s+/gu, ' ').trim();
    const prefix = text.replace(/(?:…|\.{3})$/u, '').trimEnd();
    return prefix.length >= 3 && full?.startsWith(prefix) && full.length > text.length ? full : '';
  }

  function boundedText(root, excluded, limit) {
    const nodes = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
      acceptNode: node => node === excluded ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT,
    });
    let value = '';
    for (let node = nodes.nextNode(), count = 0; node && value.length <= limit; node = nodes.nextNode()) {
      if (count++ >= 64) return value + '…';
      if (node.nodeType === Node.TEXT_NODE) value += node.data.slice(0, limit + 1 - value.length);
    }
    return value;
  }

  function contradictsTitle(title, card, raw) {
    // Ignore the title itself. Read the card only when it is near the viewport.
    const rest = card === title ? '' : boundedText(card, title, 1000);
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
    ready.delete(record);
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
      record.revision++;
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
      const target = changedTargets.values().next().value;
      if (target) {
        changedTargets.delete(target);
        invalidateAround(target);
        const title = target.closest(TITLE);
        if (title) register(title);
        continue;
      }
      const result = ready.values().next().value;
      if (result) {
        const { record, mark, raw, revision } = result;
        ready.delete(record);
        if (records.get(record.card) !== record || record.revision !== revision || !near.has(record)
          || readCandidate(record)?.raw !== raw) continue;
        if (!mark) erase(record);
        else if (!record.host && markCount < 500) {
          record.host = drawMark(record.title, record.card, mark);
          if (record.host) markCount++;
        }
        continue;
      }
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
      } else if (node.isConnected) {
        register(node);
        if (node === walk.root) {
          for (const sibling of [node.previousElementSibling, node.previousElementSibling?.previousElementSibling,
            node.nextElementSibling, node.nextElementSibling?.nextElementSibling]) {
            const title = candidateByContainer.get(sibling);
            if (title?.isConnected) register(title);
          }
        }
      }
      walk.current = walk.nodes.nextNode();
      if (!walk.current) walk = null;
    }
    if (!pending && dirty.size && Date.now() >= retryAt) void matchVisible();
    if (walk || roots.size || removed.size || changedTargets.size || ready.size
      || (!pending && dirty.size && Date.now() >= retryAt)) schedule();
  }

  async function matchVisible() {
    const candidates = [];
    let keyCount = 0;
    const deadline = performance.now() + 5;
    for (const record of dirty) {
      if (performance.now() >= deadline || candidates.length >= 24) break;
      const candidate = readCandidate(record);
      if (candidate && keyCount + candidate.keys.length > MAX_KEYS) break;
      dirty.delete(record);
      if (record.raw !== (candidate?.raw ?? null) || (record.host && record.host.parentNode !== record.title)) {
        erase(record);
      }
      record.raw = candidate?.raw ?? null;
      if (!candidate) continue;
      keyCount += candidate.keys.length;
      candidates.push({ record, candidate, revision: record.revision });
    }
    if (!candidates.length) return;
    const captured = epoch;
    pending = true;
    const reply = await query(candidates.map(({ candidate }) => candidate.keys));
    if (captured !== epoch || changeRoute()) return;
    pending = false;
    if (!reply?.available) {
      ready.clear();
      for (const record of near) { erase(record); dirty.add(record); }
      retryAt = reply?.retryAt || Date.now() + 60_000;
      refreshVisible(retryAt - Date.now());
      return;
    }
    if (snapshot !== undefined && snapshot !== reply.snapshot) {
      ready.clear();
      for (const record of near) { erase(record); dirty.add(record); }
    }
    snapshot = reply.snapshot;
    for (const [i, { record, candidate, revision }] of candidates.entries()) {
      ready.set(record, { record, raw: candidate.raw, revision, mark: reply.matches[i] });
    }
    refreshVisible(60_000);
    schedule();
  }

  function changed(mutations) {
    if (changeRoute()) return;
    for (const mutation of mutations) {
      const target = mutation.target.nodeType === Node.ELEMENT_NODE ? mutation.target : mutation.target.parentElement;
      let changed = mutation.type !== 'childList';
      for (const node of mutation.addedNodes) {
        if (ownMarks.has(node)) continue;
        changed = true;
        if (node.nodeType === Node.ELEMENT_NODE) roots.add(node);
      }
      for (const node of mutation.removedNodes) {
        if (ownMarks.has(node)) continue;
        changed = true;
        if (node.nodeType === Node.ELEMENT_NODE && records.size) removed.add(node);
      }
      if (changed && target) changedTargets.add(target);
    }
    if (roots.size || removed.size || changedTargets.size) schedule();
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
          erase(record);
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
    snapshot = undefined;
    retryAt = 0;
    clearTimeout(scanTimer);
    clearTimeout(probeTimer);
    probeTimer = null;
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
    changedTargets.clear();
    ready.clear();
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
    probeTimer = null;
    if (document.visibilityState === 'hidden' && !active) return;
    const captured = epoch;
    const reply = await query([]);
    if (captured !== epoch || changeRoute()) return;
    if (reply?.enabled) start();
    else stop();
  }

  function refreshVisible(delay) {
    if (probeTimer) return;
    probeTimer = setTimeout(() => {
      probeTimer = null;
      if (document.hidden) return;
      if (Date.now() < retryAt) { refreshVisible(retryAt - Date.now()); return; }
      for (const record of near) dirty.add(record);
      if (dirty.size) schedule();
    }, Math.max(0, delay));
  }

  chrome.runtime.onMessage.addListener(message => {
    if (message?.type !== 'anireko-list-marks-reset') return;
    stop();
    if (message.refresh || message.retryAt) {
      probeTimer = setTimeout(probe, message.retryAt ? Math.max(75, message.retryAt - Date.now()) : 75);
    }
  });
  window.navigation?.addEventListener('currententrychange', changeRoute);
  window.addEventListener('popstate', changeRoute);
  window.addEventListener('hashchange', changeRoute);
  window.addEventListener('pagehide', stop);
  window.addEventListener('pageshow', event => { if (event.persisted) void probe(); });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) return;
    if (!active) void probe();
    else refreshVisible(0);
  });
  void probe();
})();
