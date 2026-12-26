// Usage statistics for the separate AniReko collector: counters of launches and
// days, daily totals, and a short history of our own events. Contract: draft 4 in
// the Metrika repository, protocol/extension/README.md. Nothing here takes page
// content; the only name of a site is the host of a page whose player was missing.
(function initUsageStats(global) {
  'use strict';

  const PROJECT = 'anireko_extension';
  const CONSENT_KEY = 'privacy-consent';
  const START_KEY = 'start-screen';
  const STATE_KEY = 'usage-stats'; // chrome.storage.local
  const RUN_KEY = 'usage-history'; // chrome.storage.session
  const MINUTE = 60_000;
  const DAY = 24 * 60 * MINUTE;
  const PLAYER_WAIT_MS = 15_000;
  const SESSION_MS = 4 * 60 * MINUTE;
  const SESSION_IDLE_MS = 30 * MINUTE;
  const UPLOAD_EVERY_MS = 10 * MINUTE;
  const POLICY_MS = 7 * DAY;
  const PAGES_A_DAY = 500;
  const MAX_EVENTS = 200;
  const MAX_EVENT_BYTES = 24 * 1024;
  const MAX_UPLOADS = 8;
  const MAX_ATTEMPTS = 3;
  const MAX_HOSTS = 5;
  const PAGE_RESULTS = ['recognized', 'ambiguous', 'not_found'];
  const HOST = /^(?!.*\.(?:[0-9]+|0x[0-9a-f]*)$)(?!(?:.*\.)?(?:local|internal|localhost|test|lan|home\.arpa)$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.){1,2}[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

  function siteHost(value) {
    const full = String(value || '').toLowerCase().replace(/:\d+$/, '');
    if (full.length > 253) return null;
    const host = full.replace(/^www\./, '').split('.').slice(-3).join('.').replace(/^www\./, '');
    return HOST.test(host) ? host : null;
  }

  function sampled(session, bps) {
    return Number.parseInt(session.slice(0, 8), 16) % 10_000 < bps;
  }

  function foundGroup(ms) {
    if (!(ms >= 0) || ms > PLAYER_WAIT_MS) return null;
    return ms < 1000 ? 0 : ms < 3000 ? 1 : ms < 10_000 ? 2 : 3;
  }

  const dayOf = time => new Date(time).toISOString().slice(0, 10);
  const round = (value, max) => Math.min(max, Math.max(0, Math.round(value / 100) * 100));
  const small = value => Math.min(99, Math.max(0, Math.trunc(Number(value) || 0)));
  const isTrigger = event => !['page', 'player'].includes(event.n) || !['recognized', 'found'].includes(event.result);

  function validPolicy(value) {
    return typeof value?.history === 'boolean' && Number.isInteger(value.sample_bps)
      && value.sample_bps >= 0 && value.sample_bps <= 10_000;
  }

  function create({ storage, fetchImpl, now = Date.now, randomUUID, build, baseUrl }) {
    const base = baseUrl && /^\d{1,5}(\.\d{1,5}){1,3}$/.test(build) ? String(baseUrl).replace(/\/+$/, '') : null;
    let queue = Promise.resolve();
    // Changes with every answer about statistics and with a deletion. What started
    // before it, a lookup or a request, changes nothing after it.
    let epoch = 0;
    // The storage failed right after a change: details from before it may still be there.
    let unsettled = false;
    let checkedDay = '';
    let checkedAt = 0;
    const requests = new Set();
    let posted = 0;
    let policyFrom = 0;

    // One owner of the state: operations run one by one and never wait for the network.
    function run(operation) {
      const result = queue.then(operation);
      queue = result.catch(() => {});
      return result;
    }

    function newGeneration() {
      epoch += 1;
      for (const controller of requests) controller.abort();
    }

    async function load() {
      const [local, session] = await Promise.all([
        storage.local.get([CONSENT_KEY, START_KEY, STATE_KEY]), storage.session.get(RUN_KEY),
      ]);
      const consent = local[CONSENT_KEY];
      const start = local[START_KEY];
      const counted = consent?.version === 1 && Number.isFinite(consent.acceptedAt)
        && !Object.hasOwn(consent, 'declinedAt');
      // Launches and days are counted for everyone who uses AniReko. An answer given
      // before the start screen existed does not cover the detailed statistics.
      const stats = counted && consent.diagnostics === true && Number.isFinite(start?.acceptedAt);
      const data = { counted, stats, fresh: start?.fresh === true,
        state: local[STATE_KEY] || { gen: 0 }, run: session[RUN_KEY] || {} };
      data.stored = [JSON.stringify(data.state), JSON.stringify(data.run)];
      // The stored switch decides, also when it changed while no worker was running.
      if (Boolean(data.state.on) !== stats || (unsettled && data.state.on)) {
        data.state = { ...data.state, on: stats, gen: data.state.gen + 1, record: null };
        data.run = { ...data.run, pages: {}, history: null };
        newGeneration();
        await save(data);
      }
      unsettled = false;
      return data;
    }

    async function save(data) {
      const next = [JSON.stringify(data.state), JSON.stringify(data.run)];
      await Promise.all([
        next[0] !== data.stored[0] && storage.local.set({ [STATE_KEY]: data.state }),
        next[1] !== data.stored[1] && storage.session.set({ [RUN_KEY]: data.run }),
      ]);
      data.stored = next;
    }

    // Runs a change of the stored choice, or a deletion of all data, between other
    // operations. Trouble with the statistics never stops it.
    function change(operation) {
      if (!base) return Promise.resolve().then(operation);
      return run(async () => {
        try {
          return await operation();
        } finally {
          newGeneration();
          checkedDay = '';
          await load().catch(() => { unsettled = true; });
        }
      });
    }

    // Starts a request at once. Call it inside an operation, right after the last check.
    function post(path, body) {
      const controller = new AbortController();
      requests.add(controller);
      const timer = setTimeout(() => controller.abort(), 10_000);
      const response = (async () => {
        try {
          const reply = await fetchImpl(`${base}${path}`, {
            method: 'POST', body, headers: { 'Content-Type': 'application/json' },
            credentials: 'omit', referrerPolicy: 'no-referrer', cache: 'no-store', redirect: 'error',
            signal: controller.signal,
          });
          return { status: reply.status, retryAfter: Number(reply.headers?.get?.('Retry-After')) || 0,
            payload: await reply.json().catch(() => null) };
        } catch {
          return { status: 0, payload: null };
        } finally {
          clearTimeout(timer);
          requests.delete(controller);
        }
      })();
      return { response, order: posted += 1 };
    }

    // Marks the launch and the day before anything is sent: a lost request is not repeated.
    function openDay(data) {
      const today = dayOf(now());
      const counters = [];
      if (!data.run.launched) {
        data.run.launched = true;
        counters.push({ event: 'launch' });
      }
      if (!data.state.day || data.state.day < today) {
        const counter = { event: data.state.day || !data.fresh ? 'day_returning' : 'day_new' };
        const record = data.state.record;
        if (data.stats && record && record.day < today && Date.parse(today) - Date.parse(record.day) <= 30 * DAY) {
          counter.totals = record;
        }
        data.state.record = null;
        data.state.day = today;
        counters.push(counter);
      }
      return counters.map(counter => ({ gen: data.state.gen, ...counter }));
    }

    async function sendCounter({ gen, event, totals }) {
      const sent = await run(async () => {
        const data = await load();
        if (!data.counted) return null;
        const same = data.state.gen === gen;
        return { epoch, ...post('/ext/1/basic', JSON.stringify({ v: 1, project: PROJECT, build, event,
          stats: data.stats, ...(same && data.stats && totals ? { totals } : {}) })) };
      });
      const reply = await sent?.response;
      if (reply?.status !== 200 || !validPolicy(reply.payload)) return;
      await run(async () => {
        const data = await load();
        if (epoch !== sent.epoch) return;
        applyPolicy(data, reply.payload, sent.order);
        await save(data);
      });
    }

    // A late answer to an earlier request does not replace a newer one.
    function applyPolicy(data, { history, sample_bps }, order) {
      if (order < policyFrom) return;
      policyFrom = order;
      data.state.policy = { history, sample_bps, at: now() };
      if (!history) data.run.history = null;
    }

    function historyAllowed(data) {
      const policy = data.state.policy;
      if (data.stats && policy?.history && Math.abs(now() - policy.at) < POLICY_MS) return true;
      data.run.history = null;
      return false;
    }

    function pageEntry(data, key) {
      const pages = data.run.pages ||= {};
      if (!pages[key]) {
        pages[key] = {};
        for (const old of Object.keys(pages).slice(0, -100)) delete pages[old];
      }
      return pages[key];
    }

    function addEvent(data, key, fields) {
      if (!historyAllowed(data)) return;
      const time = now();
      let history = data.run.history;
      if (!history || history.gen !== data.state.gen || time - history.lastAt > SESSION_IDLE_MS
        || time - history.startedAt >= SESSION_MS) {
        const id = randomUUID();
        history = data.run.history = { id, gen: data.state.gen, startedAt: time, lastAt: time, t: 0, pages: 0,
          sampled: sampled(id, data.state.policy.sample_bps), hosts: [], events: [], seq: 0, gap: false, upload: null };
      }
      history.lastAt = time;
      history.t = Math.max(history.t, round(time - history.startedAt, SESSION_MS));
      const event = { t: history.t, ...fields };
      if (key) {
        const page = pageEntry(data, key);
        if (page.session !== history.id) {
          if (history.pages >= 999) {
            history.gap = true;
            return;
          }
          page.session = history.id;
          page.pg = history.pages += 1;
        }
        event.pg = page.pg;
      }
      if (event.host && !history.hosts.includes(event.host)) {
        if (history.hosts.length < MAX_HOSTS) history.hosts.push(event.host);
        else delete event.host;
      }
      history.events.push(event);
      while (history.events.length > MAX_EVENTS || JSON.stringify(history.events).length > MAX_EVENT_BYTES) {
        history.events.shift();
        history.gap = true;
      }
    }

    // Changes the state, then sends what is due.
    async function record(operation, { wait = true } = {}) {
      const counters = await run(async () => {
        const data = await load();
        if (!data.counted) return null;
        const opened = openDay(data);
        operation?.(data);
        await save(data);
        return opened;
      });
      if (!counters) return;
      const sending = Promise.all([...counters.map(sendCounter), sendHistory()]);
      if (wait) await sending;
      else sending.catch(() => {});
    }

    async function sendHistory() {
      const sent = await run(async () => {
        const data = await load();
        const history = data.run.history;
        if (!history) return null;
        if (!historyAllowed(data)) {
          await save(data);
          return null;
        }
        const time = now();
        let upload = history.upload;
        if (upload && time < upload.nextAt) return null;
        if (upload?.attempts >= MAX_ATTEMPTS) {
          upload = history.upload = null;
          history.gap = true;
        }
        if (!upload) {
          const oldest = history.events[0];
          const due = oldest && history.seq < MAX_UPLOADS
            && !(Math.abs(time - data.run.uploadedAt) < UPLOAD_EVERY_MS)
            && (history.events.some(isTrigger) || (history.sampled
              && (history.events.length >= 20 || time - history.startedAt - oldest.t >= UPLOAD_EVERY_MS)));
          if (!due) {
            await save(data);
            return null;
          }
          history.seq += 1;
          upload = history.upload = { id: randomUUID(), attempts: 0 };
          upload.body = JSON.stringify({ v: 1, project: PROJECT, build, session: history.id, id: upload.id,
            seq: history.seq, gap: history.gap, events: history.events });
          history.events = [];
          history.gap = false;
          data.run.uploadedAt = time;
        }
        upload.attempts += 1;
        upload.nextAt = time + MINUTE;
        await save(data);
        return { id: upload.id, epoch, ...post('/ext/1/history', upload.body) };
      });
      if (!sent) return;
      const reply = await sent.response;
      await run(async () => {
        const data = await load();
        const history = data.run.history;
        if (epoch !== sent.epoch || history?.upload?.id !== sent.id) return;
        if ([202, 400, 403, 413, 415].includes(reply.status)) {
          history.upload = null;
          if (reply.status !== 202) history.gap = true;
          if (reply.status === 403 && validPolicy(reply.payload)) applyPolicy(data, reply.payload, sent.order);
        } else {
          history.upload.nextAt = now() + Math.max(MINUTE, Math.min(reply.retryAfter * 1000 || 0, DAY));
        }
        await save(data);
      });
    }

    // Called for every message to the worker, so it must stay cheap: storage is
    // read once a minute at most.
    function activity() {
      if (!base) return Promise.resolve();
      const time = now();
      const today = dayOf(time);
      if (checkedDay === today && Math.abs(time - checkedAt) < MINUTE) return Promise.resolve();
      checkedDay = today;
      checkedAt = time;
      return record();
    }

    function page({ key, epoch: started, result, ms }) {
      if (!base || !PAGE_RESULTS.includes(result)) return Promise.resolve();
      return record((data) => {
        if (started !== epoch || !data.stats) return;
        const entry = pageEntry(data, key);
        if (entry.result) return;
        entry.result = result;
        const today = dayOf(now());
        if (data.state.day === today) {
          let totals = data.state.record;
          if (totals?.day !== today || totals.build !== build) {
            totals = data.state.record = { day: today, build, recognized: 0, ambiguous: 0, not_found: 0,
              found_ms: [0, 0, 0, 0], missing: 0 };
          }
          if (totals.recognized + totals.ambiguous + totals.not_found < PAGES_A_DAY) {
            totals[result] += 1;
            entry.day = today;
          }
        }
        addEvent(data, key, { n: 'page', result, ms: round(ms, 600_000) });
      });
    }

    // The first press on a player of a recognised page. Answers whether to wait for a result.
    async function press({ key, at }) {
      if (!base) return false;
      let started = false;
      await record((data) => {
        const entry = data.run.pages?.[key];
        if (!data.stats || entry?.result !== 'recognized' || entry.press) return;
        entry.press = { at };
        started = true;
      }, { wait: false });
      return started;
    }

    // `probe` comes with the end of the wait. Without it only a readable player counts.
    function player({ key, readable, at, probe, host }) {
      if (!base) return Promise.resolve();
      return record((data) => {
        const entry = data.run.pages?.[key];
        if (!data.stats || !entry?.press || entry.press.done) return;
        // The end of another wait. A timer may fire a moment early, but not a second.
        if (probe && at - entry.press.at < PLAYER_WAIT_MS - 1000) return;
        // The timer of the page can be late. A player that started after the wait is still missing.
        if (entry.press.late) readable = false;
        let ms = Math.max(0, at - entry.press.at);
        if (probe && readable) ms = Math.min(ms, PLAYER_WAIT_MS);
        const group = readable ? foundGroup(ms) : null;
        if (group === null && !probe) {
          entry.press.late = true;
          return;
        }
        entry.press.done = true;
        const signal = probe && (probe.videos > 0 || probe.iframes?.length > 0 || probe.shadowHosts > 0
          || probe.customTags?.length > 0);
        if (group === null && !signal) return;
        const totals = data.state.record;
        const open = totals && totals.day === entry.day && totals.build === build;
        if (group !== null) {
          if (open) totals.found_ms[group] += 1;
          addEvent(data, key, { n: 'player', result: 'found', ms: round(ms, PLAYER_WAIT_MS) });
          return;
        }
        if (open) totals.missing += 1;
        const name = siteHost(host);
        addEvent(data, key, { n: 'player', result: 'missing', ms: round(ms, 600_000), videos: small(probe.videos),
          frames: small(probe.iframes?.length), shadow: small(probe.shadowHosts), ...(name ? { host: name } : {}) });
      });
    }

    function event(key, fields, started = epoch) {
      return base ? record((data) => { if (started === epoch) addEvent(data, key, fields); }) : Promise.resolve();
    }

    return Object.freeze({
      enabled: Boolean(base), activity, change, page, press, player,
      epoch: () => epoch,
      apiError: (op, status, started) => event(null,
        { n: 'api_error', op, status: status >= 100 && status <= 599 ? status : 0 }, started),
      choice: key => event(key, { n: 'choice' }),
      reject: key => event(key, { n: 'reject' }),
      report: (key, kind) => event(key, { n: 'report', kind }),
    });
  }

  global.AniRekoUsageStats = Object.freeze({ create, siteHost, sampled, foundGroup });
})(typeof globalThis !== 'undefined' ? globalThis : self);
