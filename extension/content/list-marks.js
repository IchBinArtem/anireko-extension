(() => {
  if (window !== window.top || /(?:^|\.)anireko\.com$/u.test(location.hostname)) return;

  const { titleKeys, MAX_KEYS } = AniRekoListMarks;
  const TITLE = 'h2,h3,h4,a,.title,.name,[class$="-title"],[class*="-title "],[class$="_title"],[class$="-name"]';
  const RANKING_ROW = 'tr.ranking-list';
  const RANKING_TITLE = 'td.title .detail .di-ib h3 > a[href]';
  const EXCLUDED = 'nav,header,footer,form,h1,textarea,input,[contenteditable]:not([contenteditable="false"]),'
    + '[role="navigation"],[role="banner"],[role="contentinfo"],[role="form"],[role="textbox"],'
    + '.comments,.comment,#comments,[class*="comment-"],[class*="-comment"]';
  const records = new Map();
  const dirty = new Set();
  const reread = new Set();
  const layout = new Set();
  const viewportSlots = new Map();
  const near = new Set();
  const removed = new Set();
  const roots = new Set();
  const changedTargets = new Map();
  const candidateByContainer = new WeakMap();
  const candidateCards = new WeakMap();
  let walk;
  let layoutRoots = new Set();
  let ancestorPass;
  let scrollPass;
  let refreshAll = false;
  let observer;
  let viewport;
  let paintViewport;
  let sizes;
  let layoutShifts;
  let layer;
  let overlay;
  let markCount = 0;
  let scanTimer;
  let probeTimer;
  let probeDue = Infinity;
  let expiryTimer;
  let pending = false;
  let active = false;
  let epoch = 0;
  let route = location.href;
  let snapshot;
  let expiresAt = 0;
  let retryAt = 0;
  let revalidate = false;
  let resumeCheck = false;
  let visibilityVersion = 0;
  let expiredLookupUsed = false;

  const WIDTH = 28;
  const HEIGHT = 16;
  const GAP = 6;
  const POSTER_INSET = 6;
  const OCCUPIED = 'img,picture,video,canvas,svg,iframe,object,embed,input,button,select,textarea,a,[role="button"],[role="img"]';
  const IMAGE = /(?:url|image(?:-set)?|element|paint|cross-fade)\(/iu;
  const MOVING = /^(?:transform|translate|rotate|scale|offset-?(?:path|distance|position|rotate|anchor))$/iu;
  const animated = new WeakSet();

  function moving(element) {
    const movingNow = element.getAnimations().some(animation =>
      (animation.pending || animation.playState === 'running')
      && animation.effect?.getKeyframes().some(frame => Object.keys(frame).some(key => MOVING.test(key))));
    if (movingNow) animated.add(element);
    return movingNow;
  }

  function unsafeRoot() {
    const root = getComputedStyle(document.documentElement);
    return [root.transform, root.translate, root.rotate, root.scale, root.perspective].some(value => value !== 'none');
  }

  function documentPositioned(card, view) {
    const parents = [];
    for (let node = card; node; node = node.parentElement) {
      if (view.flow.has(node)) {
        const allowed = view.flow.get(node);
        for (const parent of parents) view.flow.set(parent, allowed);
        return allowed;
      }
      parents.push(node);
      const style = getComputedStyle(node);
      if (['fixed', 'sticky'].includes(style.position)
        || ((style.animationName !== 'none' || style.transitionDuration !== '0s') && moving(node))) {
        for (const parent of parents) view.flow.set(parent, false);
        return false;
      }
    }
    for (const parent of parents) view.flow.set(parent, true);
    return true;
  }

  function fits(x, y, bounds) {
    return x >= bounds.left && y >= bounds.top && x + WIDTH <= bounds.right && y + HEIGHT <= bounds.bottom;
  }

  function intersects(x, y, rect, verticalGap = 0) {
    return x < rect.right && x + WIDTH > rect.left && y - verticalGap < rect.bottom && y + HEIGHT + verticalGap > rect.top;
  }

  function slotInView(record, x, y, viewportBounds) {
    const inView = fits(x, y, viewportBounds);
    if (!viewportSlots.has(record)) viewportSlots.set(record, []);
    viewportSlots.get(record).push({ x: x + window.scrollX, y: y + window.scrollY, inView });
    return inView;
  }

  function ownsPosterHit(element, poster) {
    return element === poster || element.tagName === 'PICTURE' && element.contains(poster)
      || element.tagName === 'A' && element.contains(poster);
  }

  function clearHitPoints(x, y, title, card, poster) {
    const points = [[1, 1], [WIDTH - 1, 1], [WIDTH / 2, HEIGHT / 2], [1, HEIGHT - 1], [WIDTH - 1, HEIGHT - 1]];
    const checked = new Set();
    return points.every(([dx, dy]) => {
      const hit = document.elementFromPoint(x + dx, y + dy);
      if (!hit || !card.contains(hit) || poster && !hit.contains(poster)) return false;
      const target = hit.closest(OCCUPIED);
      if (target && (poster ? !ownsPosterHit(target, poster) : !target.contains(title))) return false;
      for (let node = hit; node && card.contains(node); node = node.parentElement) {
        if (checked.has(node)) break;
        checked.add(node);
        if (node !== poster && IMAGE.test(getComputedStyle(node).backgroundImage)) return false;
      }
      return true;
    });
  }

  function pixels(value) {
    return /^-?(?:\d*\.)?\d+px$/u.test(value) ? Number.parseFloat(value) : NaN;
  }

  function posterClipsClear(poster, card, x, y, styles) {
    for (let element = poster; element && card.contains(element); element = element.parentElement) {
      const owner = styles.get(element);
      if (owner.opacity === '0' || owner.clipPath !== 'none' || owner.maskImage !== 'none') return false;
      if (element !== poster && (owner.overflowX !== 'visible' || owner.overflowY !== 'visible')) {
        const bounds = element.getBoundingClientRect();
        if (owner.overflowX !== 'visible' && (x < bounds.left + pixels(owner.borderLeftWidth)
          || x + WIDTH > bounds.right - pixels(owner.borderRightWidth))) return false;
        if (owner.overflowY !== 'visible' && (y < bounds.top + pixels(owner.borderTopWidth)
          || y + HEIGHT > bounds.bottom - pixels(owner.borderBottomWidth))) return false;
      }
    }
    return true;
  }

  function transformed(style) {
    return [style.transform, style.translate, style.rotate, style.scale, style.perspective, style.offsetPath, style.filter,
      style.backdropFilter].some(value => value !== 'none') || style.zoom !== '1';
  }

  function scoreShadowClear(element, style, styles, shadowFlow) {
    if (!shadowFlow || style.content !== '"\uf005"'
      || !element.matches('i.icon-score-star.fa-solid.fa-star')
      || !element.closest('td.score,td.your-score')
      || !/^rgba?\(\d{1,3}, \d{1,3}, \d{1,3}(?:, (?:0(?:\.\d+)?|1))?\) 0px 0px 2px$/u.test(style.textShadow)) return false;
    const ancestors = [];
    let allowed = false;
    for (let node = element; node && ancestors.length < 24; node = node.parentElement) {
      if (shadowFlow.has(node)) { allowed = shadowFlow.get(node); break; }
      ancestors.push(node);
      const owner = styles.get(node) ?? getComputedStyle(node);
      if (transformed(owner)) break;
      if (!node.parentElement) allowed = true;
    }
    if (allowed) for (const ancestor of ancestors) shadowFlow.set(ancestor, true);
    return allowed;
  }

  function pseudoClear(element, style, styles, x, y, insideRankingRow = false, beforeScore = null) {
    if (!style.content || style.content === 'none' || style.content === 'normal'
      || style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') return true;
    if (transformed(style) || style.animationName !== 'none' || style.transitionDuration !== '0s'
      || style.boxShadow !== 'none' || style.outlineStyle !== 'none'
      || style.textIndent !== '0px' || !/^"[^"]*"$/u.test(style.content)) return false;
    const hasShadow = style.textShadow !== 'none';
    const glyphs = [...style.content.slice(1, -1)].length;
    if (!hasShadow && !glyphs && style.backgroundImage === 'none' && style.borderImageSource === 'none'
      && style.backgroundColor === 'rgba(0, 0, 0, 0)'
      && [style.borderTopWidth, style.borderRightWidth, style.borderBottomWidth, style.borderLeftWidth]
        .every(value => value === '0px')) return true;
    if (glyphs > 1) return false;
    const ink = glyphs ? 2 * pixels(style.fontSize) : 0;
    if (insideRankingRow && style.position === 'static' && style.display === 'inline' && glyphs === 1
      && !transformed(styles.get(element))
      && [style.marginLeft, style.marginRight, style.marginTop, style.marginBottom].every(value => value === '0px')) {
      if (hasShadow && !scoreShadowClear(element, style, styles, beforeScore)) return false;
      // Allow the full glyph envelope plus three times the observed 2px blur.
      const extent = ink + (hasShadow ? 6 : 0);
      const rect = element.getBoundingClientRect();
      return Number.isFinite(extent) && rect.width > 0 && rect.height > 0 && !intersects(x, y, {
        left: rect.left - extent, right: rect.right + extent, top: rect.top - extent, bottom: rect.bottom + extent,
      });
    }
    if (hasShadow || style.position !== 'absolute') return false;

    let anchor = element;
    for (; styles.has(anchor); anchor = anchor.parentElement) {
      const owner = styles.get(anchor);
      if (transformed(owner) || owner.contain !== 'none' || owner.containerType !== 'normal'
        || owner.willChange !== 'auto' || owner.contentVisibility !== 'visible') return false;
      if (owner.position !== 'static') break;
    }
    const owner = styles.get(anchor);
    if (!owner || !['relative', 'absolute'].includes(owner.position) || owner.display.startsWith('inline')
      || anchor.getClientRects().length !== 1) return false;
    for (let parent = anchor.parentElement; parent; parent = parent.parentElement) {
      if (transformed(styles.get(parent) ?? getComputedStyle(parent))) return false;
    }
    const rect = anchor.getBoundingClientRect();
    // Use both resolved insets when exposed. An unresolved opposite inset
    // contributes no estimate, and two conflicting finite estimates must both be safe.
    const separated = (start, end, size, low, high, slotStart, slotSize) => {
      const endSize = pixels(style[size]) + (style.boxSizing === 'border-box' ? 0 :
        pixels(style['padding' + start]) + pixels(style['padding' + end])
        + pixels(style['border' + start + 'Width']) + pixels(style['border' + end + 'Width']));
      const fromStart = low + pixels(owner['border' + start + 'Width'])
        + pixels(style[start.toLowerCase()]) + pixels(style['margin' + start]);
      const fromEnd = high - pixels(owner['border' + end + 'Width'])
        - pixels(style[end.toLowerCase()]) - pixels(style['margin' + end]) - endSize;
      const estimates = [fromStart, fromEnd].filter(Number.isFinite);
      return estimates.length > 0 && (estimates.every(origin => origin - ink >= slotStart + slotSize)
        || Number.isFinite(endSize) && estimates.every(origin => origin + endSize + ink <= slotStart));
    };
    return separated('Left', 'Right', 'width', rect.left, rect.right, x, WIDTH)
      || separated('Top', 'Bottom', 'height', rect.top, rect.bottom, y, HEIGHT);
  }

  function rankingSlotClear(styles, area, x, y, view) {
    for (const [element, style] of styles) {
      if (area.contains(element) || style.display === 'none') continue;
      if (!element.contains(area) && style.visibility === 'visible' && style.opacity !== '0'
        && (style.position !== 'static' || style.backgroundImage !== 'none' || style.backgroundColor !== 'rgba(0, 0, 0, 0)')
        && intersects(x, y, element.getBoundingClientRect())) return false;
      for (const pseudo of ['::before', '::after']) {
        if (!pseudoClear(element, getComputedStyle(element, pseudo), styles, x, y, true,
          pseudo === '::before' ? (view.scoreShadowFlow ??= new WeakMap()) : null)) return false;
      }
    }
    return true;
  }

  function positionFor(record, view) {
    const { title, card } = record;
    const area = card.matches(RANKING_ROW) ? title.closest('td.title') : card;
    if (!title.isConnected || !area || !card.contains(title) || !documentPositioned(title, view)) return null;
    const style = getComputedStyle(title);
    if (style.visibility !== 'visible') return null;
    const rtl = style.direction === 'rtl';
    const bounds = title.getBoundingClientRect();
    const container = area.getBoundingClientRect();
    const tree = document.createTreeWalker(card, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT);
    const range = document.createRange();
    const occupied = [];
    const elements = [card];
    const hoverCards = [];
    let poster;
    let multipleImages = false;
    let line;
    let lastTitleBottom = -Infinity;
    for (let node = tree.nextNode(), count = 0; node; node = tree.nextNode()) {
      // Large but ordinary title cards can still be verified. An exhausted
      // inspection budget leaves unknown space unpainted.
      if (++count > 160) return null;
      if (node.nodeType === Node.ELEMENT_NODE) {
        elements.push(node);
        if (card !== area && node.classList.contains('hoverinfo')) hoverCards.push(node);
        const blocker = node !== title && !node.contains(title) && node.matches(OCCUPIED);
        if (node.tagName === 'IMG' || blocker) {
          const rect = node.getBoundingClientRect();
          if (blocker) occupied.push({ rect, owner: node });
          if (node.tagName === 'IMG' && rect.width > 0 && rect.height > 0
            && getComputedStyle(node).visibility === 'visible') {
            if (poster) multipleImages = true;
            else poster = { node, rect };
          }
        }
        continue;
      }
      if (node.length > 512) return null;
      if (!node.data.trim()) continue;
      range.selectNodeContents(node);
      for (const text of range.getClientRects()) {
        if (!text.width || !text.height) continue;
        const inTitle = title.contains(node);
        const clipped = inTitle && style.overflowX !== 'visible';
        const rect = {
          left: clipped ? Math.max(bounds.left, text.left) : text.left,
          right: clipped ? Math.min(bounds.right, text.right) : text.right,
          top: text.top, bottom: text.bottom,
        };
        if (rect.right <= rect.left) continue;
        occupied.push({ rect });
        if (!inTitle) continue;
        if (card !== area && (style.overflowY === 'visible' || rect.top < bounds.bottom && rect.bottom > bounds.top)) {
          lastTitleBottom = Math.max(lastTitleBottom, style.overflowY === 'visible' ? rect.bottom : Math.min(rect.bottom, bounds.bottom));
        }
        if (!line) line = { ...rect };
        else if (rect.top < line.bottom && rect.bottom > line.top) {
          line.left = Math.min(line.left, rect.left);
          line.right = Math.max(line.right, rect.right);
        }
      }
    }
    if (!line) return null;
    const viewportBounds = { left: 0, top: 0, right: view.width, bottom: view.height };
    const y = (line.top + line.bottom - HEIGHT) / 2;
    const leading = line.left - GAP - WIDTH;
    const trailing = line.right + GAP;
    let styles;
    if (record.titlePaintable) {
      for (const x of rtl ? [trailing, leading] : [leading, trailing]) {
        if (!fits(x, y, container) || !fits(x, y, viewportBounds)
          || occupied.some(({ rect }) => intersects(x, y, rect))) continue;
        if (!clearHitPoints(x, y, title, area)) continue;
        if (card !== area) {
          styles ??= new Map(elements.map(element => [element, getComputedStyle(element)]));
          if (!rankingSlotClear(styles, area, x, y, view)) continue;
        }
        return { x, y };
      }
      if (card !== area && Number.isFinite(lastTitleBottom)) {
        const x = rtl ? bounds.right - WIDTH : bounds.left;
        const y = lastTitleBottom + 4;
        if (fits(x, y, container) && slotInView(record, x, y, viewportBounds)
          && !occupied.some(({ rect }) => intersects(x, y, rect, 2))
          && !hoverCards.some(node => {
            const rect = node.getBoundingClientRect();
            if (!rect.width || !rect.height || !intersects(x, y, rect, 2)) return false;
            const style = getComputedStyle(node);
            return style.visibility === 'visible' && style.opacity !== '0';
          }) && clearHitPoints(x, y, title, area)) {
          styles ??= new Map(elements.map(element => [element, getComputedStyle(element)]));
          if (rankingSlotClear(styles, area, x, y, view)) return { x, y };
        }
      }
    }
    if (!poster || multipleImages || !area.contains(poster.node)) return null;
    const { node, rect } = poster;
    record.poster = node;
    if (!node.complete || !node.naturalWidth || rect.width < 96 || rect.height < 128 || rect.height <= rect.width
      || rect.bottom > line.top + 2 || rect.right <= line.left || rect.left >= line.right
      || !documentPositioned(node, view)) return null;

    const x = rect.left + POSTER_INSET;
    const top = rect.top + POSTER_INSET;
    if (!fits(x, top, rect) || !fits(x, top, container)
      || occupied.some(({ rect: box, owner }) => intersects(x, top, box) && (!owner || !ownsPosterHit(owner, node)))) return null;
    const inView = slotInView(record, x, top, viewportBounds);
    if (!inView || !clearHitPoints(x, top, title, area, node)) return null;
    styles ??= new Map(elements.map(element => [element, getComputedStyle(element)]));
    if (!posterClipsClear(node, area, x, top, styles)) return null;
    // Generated content can extend outside its host and be pointer-transparent.
    for (const [element, owner] of styles) {
      if (owner.display === 'none') continue;
      for (const pseudo of ['::before', '::after']) {
        if (!pseudoClear(element, getComputedStyle(element, pseudo), styles, x, top)) return null;
      }
    }
    // Pointer-transparent positioned overlays may be absent from hit tests.
    if (elements.some(element => {
      if (element.contains(node) || node.contains(element) || !intersects(x, top, element.getBoundingClientRect())) return false;
      const style = styles.get(element);
      return style.visibility === 'visible' && style.opacity !== '0' && (style.position !== 'static'
        || style.backgroundImage !== 'none' || style.backgroundColor !== 'rgba(0, 0, 0, 0)');
    })) return null;
    return { x, y: top };
  }

  function drawMark(mark) {
    if (!overlay) {
      layer = document.createElement('div');
      layer.style.cssText = 'all:initial!important;position:absolute!important;top:0!important;left:0!important;'
        + 'width:0!important;height:0!important;pointer-events:none!important;z-index:2147483647!important;'
        + 'contain:layout style!important';
      if (resumeCheck) layer.style.setProperty('visibility', 'hidden', 'important');
      overlay = layer.attachShadow({ mode: 'closed' });
      document.documentElement.append(layer);
    }
    const completed = mark.status === 'completed';
    const host = document.createElement('span');
    host.setAttribute('data-anireko-list-mark', '');
    const ru = chrome.i18n.getUILanguage().startsWith('ru');
    // The page can measure the host, so its box is the same for every state.
    host.style.cssText = 'position:absolute;display:block;width:28px;height:16px;pointer-events:none';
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
    overlay.append(host);
    return host;
  }

  function placeBatch(deadline) {
    const drawable = !document.hidden && deadlineCurrent();
    const measured = [];
    let view;
    for (const record of layout) {
      if (measured.length >= 16 || performance.now() >= deadline) break;
      layout.delete(record);
      viewportSlots.delete(record);
      const oldPoster = record.poster;
      record.poster = null;
      let point = null;
      if (drawable && near.has(record) && record.mark && record.paintable && record.titlePaintable !== undefined) {
        view ??= { width: document.documentElement.clientWidth, height: window.innerHeight, unsafe: unsafeRoot(), flow: new Map() };
        if (!view.unsafe) point = positionFor(record, view);
      }
      if (record.poster !== oldPoster) {
        if (oldPoster) { sizes.unobserve(oldPoster); paintViewport.unobserve(oldPoster); }
        record.posterPaintable = undefined;
        if (record.poster) { sizes.observe(record.poster); paintViewport.observe(record.poster); }
      }
      measured.push({ record, point });
    }
    let origin = layer?.getBoundingClientRect();
    for (const { record, point } of measured) {
      if (!point) { erase(record); continue; }
      if (record.host && (record.painted.status !== record.mark.status || record.painted.episode !== record.mark.episode)) {
        erase(record);
      }
      if (!record.host && markCount < 500) {
        record.host = drawMark(record.mark);
        record.painted = record.mark;
        markCount++;
      }
      if (!record.host) continue;
      origin ??= layer.getBoundingClientRect();
      const transform = `translate(${point.x - origin.left}px,${point.y - origin.top}px)`;
      if (record.host.style.transform !== transform) record.host.style.transform = transform;
    }
  }

  function deadlineCurrent() {
    const now = Date.now();
    return snapshot !== undefined && now >= snapshot && now < expiresAt;
  }

  function clearExpired() {
    if (!expiresAt || deadlineCurrent()) return;
    expiresAt = 0;
    clearTimeout(expiryTimer);
    expiryTimer = null;
    viewportSlots.clear();
    for (const record of near) {
      erase(record);
      record.mark = undefined;
    }
    revalidate = true;
    schedule(0);
  }

  function expireAt(deadline) {
    if (deadline === expiresAt && expiryTimer) return;
    clearTimeout(expiryTimer);
    expiresAt = deadline;
    expiryTimer = setTimeout(() => {
      expiryTimer = null;
      if (deadlineCurrent()) expireAt(deadline);
      else clearExpired();
    }, Math.max(0, deadline - Date.now()));
  }

  function similarCard(left, right) {
    return right && left.localName === right.localName
      && (!left.classList.length || [...left.classList].some(name => right.classList.contains(name)));
  }

  function repeated(card, selector) {
    let matches = 1;
    for (const direction of ['previousElementSibling', 'nextElementSibling']) {
      let sibling = card[direction];
      for (let i = 0; sibling && i < 8; i++, sibling = sibling[direction]) {
        if ((!selector || sibling.matches(selector)) && similarCard(card, sibling) && ++matches >= 3) return true;
      }
    }
    return false;
  }

  function cardFor(title, remember = false) {
    if (!title.matches(TITLE) || title.closest(EXCLUDED)
      || title.children.length > 4) return null;
    const descendants = document.createTreeWalker(title, NodeFilter.SHOW_ELEMENT);
    let imageLink = false;
    for (let child = descendants.nextNode(), count = 0; child; child = descendants.nextNode()) {
      if (++count > 32 || child.matches(TITLE)) return null;
      if (child.tagName === 'IMG' && title.tagName === 'A') imageLink = true;
    }
    // An image-only poster link must not claim the repeated card before its title.
    if (imageLink && !boundedText(title, null, 360).trim()) return null;
    const row = title.closest('tr');
    if (row?.matches(RANKING_ROW)) {
      if (!title.matches(RANKING_TITLE) || title.closest('td.title')?.parentElement !== row
        || !row.parentElement?.matches('tbody') || !repeated(row, RANKING_ROW)) return null;
      if (remember) candidateByContainer.set(row, title);
      return row;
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
    if (record.candidate?.raw === raw) return record.candidate;
    const keys = titleKeys(raw);
    return keys.length && keys.length <= MAX_KEYS ? { raw, keys } : null;
  }

  function erase(record) {
    if (!record.host) return;
    record.host.remove();
    record.host = null;
    record.painted = null;
    markCount--;
  }

  function forget(record) {
    erase(record);
    records.delete(record.card);
    dirty.delete(record);
    reread.delete(record);
    layout.delete(record);
    near.delete(record);
    viewportSlots.delete(record);
    viewport.unobserve(record.card);
    paintViewport.unobserve(record.card);
    paintViewport.unobserve(record.title);
    sizes.unobserve(record.card);
    sizes.unobserve(record.title);
    if (record.poster) { sizes.unobserve(record.poster); paintViewport.unobserve(record.poster); }
  }

  function register(title) {
    if (!title.matches(TITLE)) return;
    if (records.get(candidateCards.get(title))?.title === title) return;
    const card = cardFor(title, true);
    if (!card) return;
    const existing = records.get(card);
    if (existing?.title.isConnected && card.contains(existing.title)) return;
    if (existing) forget(existing);
    candidateCards.set(title, card);
    records.set(card, { card, title, revision: 0, host: null, candidate: null, mark: undefined, checked: false });
    viewport.observe(card);
  }

  function invalidateAround(element) {
    for (let node = element, depth = 0; node && depth < 8; node = node.parentElement, depth++) {
      const record = records.get(node);
      if (!record) continue;
      if (near.has(record)) reread.add(record);
      else record.checked = false;
      return record;
    }
    return null;
  }

  function schedule(delay = 45) {
    if (!active || scanTimer) return;
    scanTimer = setTimeout(scan, delay);
  }

  function scan() {
    scanTimer = null;
    if (changeRoute() || !active) return;
    clearExpired();
    const deadline = performance.now() + 5;
    for (let count = 0; count < 200 && performance.now() < deadline; count++) {
      const change = changedTargets.entries().next().value;
      if (change) {
        const [target, descendantsChanged] = change;
        changedTargets.delete(target);
        if (!target.isConnected) continue;
        if (!invalidateAround(target)) {
          if (descendantsChanged) layoutRoots.add(target);
          const title = target.closest(TITLE);
          if (title) register(title);
        }
        continue;
      }
      if (!ancestorPass && layoutRoots.size) {
        ancestorPass = { roots: layoutRoots, cards: near.values() };
        layoutRoots = new Set();
      }
      if (ancestorPass) {
        const card = ancestorPass.cards.next().value;
        if (!card) ancestorPass = null;
        else {
          for (let element = card.card; element; element = element.parentElement) {
            if (!ancestorPass.roots.has(element)) continue;
            reread.add(card);
            break;
          }
        }
        continue;
      }
      if (refreshAll && !scrollPass) {
        refreshAll = false;
        scrollPass = near.values();
      }
      if (scrollPass) {
        const card = scrollPass.next().value;
        if (!card) scrollPass = null;
        else if (card.mark) layout.add(card);
        continue;
      }
      const record = reread.values().next().value;
      if (record) {
        reread.delete(record);
        if (!record.title.isConnected || !record.card.contains(record.title)) { forget(record); continue; }
        const next = readCandidate(record);
        record.checked = true;
        if (next?.raw !== record.candidate?.raw) {
          record.revision++;
          record.mark = undefined;
          if (next) dirty.add(record);
          else dirty.delete(record);
        } else if (next && record.mark === undefined) dirty.add(record);
        record.candidate = next;
        layout.add(record);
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
    // Do not interleave placement with candidate parsing or discovery.
    if (layout.size && !changedTargets.size && !reread.size && !ancestorPass) placeBatch(deadline);
    if (layer && !document.hidden && !resumeCheck && !layout.size && !scrollPass && !refreshAll && !ancestorPass
      && !layoutRoots.size && !changedTargets.size && !reread.size) layer.style.removeProperty('visibility');
    if (!document.hidden && !pending && (dirty.size || revalidate) && Date.now() >= retryAt
      && !changedTargets.size && !reread.size) void matchVisible();
    if (walk || roots.size || removed.size || changedTargets.size || reread.size || layout.size
      || layoutRoots.size || ancestorPass || scrollPass || refreshAll
      || (!document.hidden && !pending && (dirty.size || revalidate) && Date.now() >= retryAt)) schedule(0);
  }

  async function matchVisible() {
    const candidates = [];
    let keyCount = 0;
    const deadline = performance.now() + 5;
    for (const record of dirty) {
      if (performance.now() >= deadline || candidates.length >= 24) break;
      const candidate = record.candidate;
      if (candidate && keyCount + candidate.keys.length > MAX_KEYS) break;
      dirty.delete(record);
      if (!candidate) continue;
      keyCount += candidate.keys.length;
      candidates.push({ record, candidate, revision: record.revision });
    }
    // Reuse one current candidate for the worker's existing minute session
    // check. The reply version determines whether the other matches expired.
    if (revalidate && !candidates.length) {
      for (const record of near) {
        if (!record.candidate) continue;
        candidates.push({ record, candidate: record.candidate, revision: record.revision });
        break;
      }
    }
    revalidate = false;
    if (!candidates.length) return;
    const captured = epoch;
    const visibleVersion = visibilityVersion;
    pending = true;
    const reply = await query(candidates.map(({ candidate }) => candidate.keys));
    if (captured !== epoch || changeRoute()) return;
    pending = false;
    const now = Date.now();
    const retry = Number.isSafeInteger(reply?.retryAt) && reply.retryAt > now ? reply.retryAt : 0;
    if (visibleVersion !== visibilityVersion) {
      // A worker backoff stays binding across visibility changes.
      retryAt = Math.max(retryAt, retry);
      for (const { record } of candidates) {
        if (near.has(record) && record.candidate && record.mark === undefined) dirty.add(record);
      }
      revalidate = true;
      refreshVisible(0);
      schedule(0);
      return;
    }
    const hasWindow = reply?.available && Number.isSafeInteger(reply.snapshot) && Number.isSafeInteger(reply.expiresAt);
    if (!hasWindow || now < reply.snapshot || now >= reply.expiresAt) {
      for (const record of near) { record.mark = undefined; layout.add(record); }
      clearTimeout(expiryTimer);
      expiryTimer = null;
      expiresAt = 0;
      // A result can age out in transit. Try once promptly and retain the
      // ordinary cooldown if the fresh lookup also returns an expired result.
      const expiredInTransit = hasWindow && now >= reply.expiresAt;
      const quick = expiredInTransit && !retry && !expiredLookupUsed;
      if (expiredInTransit) expiredLookupUsed = true;
      retryAt = retry || now + (quick ? 75 : 60_000);
      refreshVisible(retryAt - now);
      schedule(0);
      return;
    }
    if (retryAt || (snapshot !== undefined && snapshot !== reply.snapshot)) {
      for (const record of near) {
        record.mark = undefined;
        layout.add(record);
        if (record.candidate) dirty.add(record);
      }
    }
    retryAt = 0;
    resumeCheck = expiredLookupUsed = false;
    snapshot = reply.snapshot;
    expireAt(reply.expiresAt);
    for (const [i, { record, candidate, revision }] of candidates.entries()) {
      if (record.revision !== revision || record.candidate?.raw !== candidate.raw || !near.has(record)) continue;
      const mark = reply.matches[i];
      if (record.painted?.status !== mark?.status || record.painted?.episode !== mark?.episode) layout.add(record);
      record.mark = mark;
      record.matchedSnapshot = snapshot;
      dirty.delete(record);
    }
    refreshVisible(60_000);
    schedule(0);
  }

  function changed(mutations) {
    if (changeRoute()) return;
    for (const mutation of mutations) {
      const target = mutation.target.nodeType === Node.ELEMENT_NODE ? mutation.target : mutation.target.parentElement;
      if (mutation.type === 'attributes' && /^(?:src|srcset|sizes)$/u.test(mutation.attributeName)) {
        queueImageLayout(target);
        continue;
      }
      let changed = mutation.type !== 'childList';
      for (const node of mutation.addedNodes) {
        changed = true;
        if (node.nodeType === Node.ELEMENT_NODE) roots.add(node);
      }
      for (const node of mutation.removedNodes) {
        changed = true;
        if (node.nodeType === Node.ELEMENT_NODE && records.size) removed.add(node);
      }
      if (changed && target) {
        const descendantsChanged = mutation.type === 'attributes' && mutation.attributeName !== 'title';
        changedTargets.set(target, descendantsChanged || changedTargets.get(target));
        if (descendantsChanged && target === document.documentElement && layer) {
          layer.style.setProperty('visibility', 'hidden', 'important');
        }
      }
    }
    if (roots.size || removed.size || changedTargets.size) schedule();
  }

  function start() {
    if (active) return;
    active = true;
    paintViewport = new IntersectionObserver(entries => {
      for (const entry of entries) {
        const record = records.get(entry.target) || records.get(candidateCards.get(entry.target)) || enclosingRecord(entry.target);
        if (!record || !near.has(record)) continue;
        if (entry.target === record.poster) {
          if (record.mark && record.posterPaintable !== undefined && record.posterPaintable !== entry.isIntersecting) {
            layout.add(record);
          }
          record.posterPaintable = entry.isIntersecting;
          continue;
        }
        if (entry.target !== record.title && entry.target !== record.card) continue;
        const field = entry.target === record.title ? 'titlePaintable' : 'paintable';
        const changed = record[field] !== entry.isIntersecting;
        record[field] = entry.isIntersecting;
        if (record.card === record.title) record.paintable = entry.isIntersecting;
        if (record.mark && (changed || entry.target === record.title && entry.isIntersecting
          && (!record.host || viewportSlots.has(record)))) layout.add(record);
      }
      if (layout.size) schedule(0);
    }, { threshold: [0, 0.5, 1] });
    layoutShifts = new PerformanceObserver(entries => {
      if (entries.getEntries().some(entry => entry.sources?.some(source => source.node !== layer))) refreshGeometry();
    });
    layoutShifts.observe({ type: 'layout-shift' });
    sizes = new ResizeObserver(entries => {
      for (const { target } of entries) {
        if (target === document.body) { refreshGeometry(); continue; }
        const card = records.get(target) || records.get(candidateCards.get(target)) || enclosingRecord(target);
        if (near.has(card) && [card.card, card.title, card.poster].includes(target)) layout.add(card);
      }
      if (layout.size) schedule(0);
    });
    sizes.observe(document.body);
    viewport = new IntersectionObserver(entries => {
      for (const entry of entries) {
        const record = records.get(entry.target);
        if (!record) continue;
        if (entry.isIntersecting) {
          near.add(record);
          paintViewport.observe(record.card);
          paintViewport.observe(record.title);
          sizes.observe(record.card);
          sizes.observe(record.title);
          if (!record.checked) reread.add(record);
          else if (record.candidate) {
            if (record.mark === undefined || record.matchedSnapshot !== snapshot) {
              record.mark = undefined;
              dirty.add(record);
            }
            layout.add(record);
          }
        } else {
          near.delete(record);
          dirty.delete(record);
          reread.delete(record);
          layout.delete(record);
          viewportSlots.delete(record);
          record.paintable = false;
          record.titlePaintable = undefined;
          paintViewport.unobserve(record.card);
          paintViewport.unobserve(record.title);
          sizes.unobserve(record.card);
          sizes.unobserve(record.title);
          if (record.poster) {
            sizes.unobserve(record.poster);
            paintViewport.unobserve(record.poster);
            record.poster = null;
          }
          erase(record);
        }
      }
      if (reread.size || layout.size || dirty.size) schedule(0);
    }, { rootMargin: '300px' });
    observer = new MutationObserver(changed);
    observer.observe(document.body, { subtree: true, childList: true, characterData: true,
      attributes: true, attributeFilter: ['title', 'class', 'style', 'dir', 'hidden', 'src', 'srcset', 'sizes'] });
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['class', 'style', 'dir'] });
    roots.add(document.body);
    schedule();
  }

  function stop() {
    epoch++;
    active = pending = false;
    revalidate = false;
    resumeCheck = expiredLookupUsed = false;
    refreshAll = false;
    ancestorPass = scrollPass = null;
    snapshot = undefined;
    retryAt = 0;
    clearTimeout(scanTimer);
    clearTimeout(probeTimer);
    clearTimeout(expiryTimer);
    expiresAt = 0;
    expiryTimer = null;
    probeTimer = null;
    probeDue = Infinity;
    scanTimer = null;
    walk = null;
    observer?.disconnect();
    viewport?.disconnect();
    paintViewport?.disconnect();
    sizes?.disconnect();
    layoutShifts?.disconnect();
    for (const record of records.values()) erase(record);
    records.clear();
    dirty.clear();
    near.clear();
    removed.clear();
    roots.clear();
    changedTargets.clear();
    layoutRoots.clear();
    reread.clear();
    layout.clear();
    viewportSlots.clear();
    layer?.remove();
    overlay = layer = null;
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
    probeDue = Infinity;
    if (document.visibilityState === 'hidden' && !active) return;
    const captured = epoch;
    const reply = await query([]);
    if (captured !== epoch || changeRoute()) return;
    if (reply?.enabled) start();
    else stop();
  }

  function refreshVisible(delay) {
    const now = Date.now();
    const wait = Math.max(0, delay, retryAt - now);
    const due = now + wait;
    if (probeTimer && probeDue <= due) return;
    clearTimeout(probeTimer);
    probeDue = due;
    probeTimer = setTimeout(() => {
      probeTimer = null;
      probeDue = Infinity;
      if (document.hidden) return;
      if (Date.now() < retryAt) { refreshVisible(retryAt - Date.now()); return; }
      revalidate = near.size > 0;
      if (revalidate) schedule(0);
    }, wait);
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
  function refreshGeometry() {
    if (!active || !near.size) return;
    refreshAll = true;
    schedule(0);
  }
  function enclosingRecord(element) {
    for (let node = element, depth = 0; node && depth < 12; node = node.parentElement, depth++) {
      const record = records.get(node);
      if (record) return record;
    }
    return null;
  }
  function queueImageLayout(element) {
    if (!active || !['IMG', 'SOURCE'].includes(element?.tagName)) return;
    const record = enclosingRecord(element);
    if (!near.has(record) || !record.mark) return;
    layout.add(record);
    schedule(0);
  }
  document.addEventListener('load', event => queueImageLayout(event.target), true);
  function refreshSlotInteraction(event) {
    if (!viewportSlots.size || !(event.target instanceof Element)) return;
    const record = enclosingRecord(event.target);
    if (!viewportSlots.has(record)) return;
    // Pointerout already queues this row when the matching pointerover stays inside it.
    if (event.type === 'pointerover' && event.relatedTarget instanceof Element
      && enclosingRecord(event.relatedTarget) === record) return;
    layout.add(record);
    schedule(0);
  }
  for (const event of ['pointerover', 'pointerout', 'focusin', 'focusout']) {
    document.addEventListener(event, refreshSlotInteraction, true);
  }
  function refreshAnimated(event) {
    if (!active || !(event.target instanceof Element)) return;
    const element = event.target;
    if (event.pseudoElement) {
      const record = enclosingRecord(element);
      if (viewportSlots.has(record)) { layout.add(record); schedule(0); }
      return;
    }
    if (!moving(element) && !animated.delete(element)) return;
    const record = records.get(candidateCards.get(element)) || enclosingRecord(element);
    if (near.has(record)) layout.add(record);
    else layoutRoots.add(element);
    schedule(0);
  }
  for (const event of ['animationstart', 'animationend', 'animationcancel', 'transitionrun', 'transitionend', 'transitioncancel']) {
    document.addEventListener(event, refreshAnimated, true);
  }
  window.addEventListener('resize', refreshGeometry);
  window.addEventListener('scroll', event => {
    // The document-anchored layer scrolls with the page. Recheck only
    // remembered slots that cross a viewport edge, without reading cards.
    if (event.target !== document && event.target !== window) { refreshGeometry(); return; }
    if (!viewportSlots.size) return;
    const left = window.scrollX;
    const top = window.scrollY;
    const viewportBounds = { left, top, right: left + document.documentElement.clientWidth, bottom: top + window.innerHeight };
    for (const [record, slots] of viewportSlots) {
      for (const slot of slots) {
        const inView = fits(slot.x, slot.y, viewportBounds);
        if (inView === slot.inView) continue;
        slot.inView = inView;
        layout.add(record);
      }
    }
    if (layout.size) schedule(0);
  }, { capture: true, passive: true });
  window.addEventListener('pageshow', event => { if (event.persisted) void probe(); });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      layer?.style.setProperty('visibility', 'hidden', 'important');
      return;
    }
    clearExpired();
    if (!active) void probe();
    else {
      visibilityVersion++;
      resumeCheck = near.size > 0;
      if (resumeCheck) layer?.style.setProperty('visibility', 'hidden', 'important');
      refreshGeometry();
      refreshVisible(0);
    }
  });
  void probe();
})();
