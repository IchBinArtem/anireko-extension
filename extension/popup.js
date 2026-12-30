(async function renderPopup() {
  let localWriteRevision = null;
  const requestBackground = (type, input = {}) => chrome.runtime.sendMessage({
    type, ...input, ...(localWriteRevision ? { expectedRevision: localWriteRevision } : {}),
  });
  async function updatePreferences(operation, input = {}) {
    const response = await requestBackground('popup-update-preferences', { operation, ...input });
    if (!response?.ok || !response.payload?.localWriteRevision) throw new Error('write_binding_changed');
    localWriteRevision = response.payload.localWriteRevision;
    return response;
  }
  const t = (key, substitutions) => chrome.i18n.getMessage(key, substitutions) || key;
  const uiLanguage = chrome.i18n.getUILanguage?.() || navigator.language || 'en';
  const siteLocale = /^ru(?:-|$)/iu.test(uiLanguage) ? 'ru' : 'en';
  const dateLocale = siteLocale === 'ru' ? 'ru-RU' : 'en-US';
  const pluralCategory = (value) => {
    if (siteLocale !== 'ru') return value === 1 ? 'One' : 'Many';
    const lastTwo = value % 100;
    if (lastTwo >= 11 && lastTwo <= 14) return 'Many';
    const last = value % 10;
    if (last === 1) return 'One';
    if (last >= 2 && last <= 4) return 'Few';
    return 'Many';
  };
  const countLabel = (base, value) => `${value} ${t(`${base}${pluralCategory(value)}`)}`;

  document.documentElement.lang = siteLocale;
  for (const element of document.querySelectorAll('[data-i18n]')) {
    element.textContent = t(element.dataset.i18n);
  }
  for (const element of document.querySelectorAll('[data-i18n-title]')) {
    element.title = t(element.dataset.i18nTitle);
  }
  for (const element of document.querySelectorAll('[data-i18n-aria-label]')) {
    element.setAttribute('aria-label', t(element.dataset.i18nAriaLabel));
  }
  // View-only layout memory (which panels are open). Never holds account or
  // viewing data, so it lives in this extension page's localStorage and is
  // applied synchronously before any await to avoid a layout flash.
  const LAYOUT_KEY = 'anireko-popup-layout';
  const settingsRefreshKey = 'anireko-settings-player-refresh';
  const settingsRefreshLifetime = 30_000;
  let pendingSettingsRefresh = null;
  try {
    const saved = sessionStorage.getItem(settingsRefreshKey);
    sessionStorage.removeItem(settingsRefreshKey);
    if (saved) pendingSettingsRefresh = JSON.parse(saved);
  } catch { /* settings can still be opened normally */ }
  const layout = (() => {
    try {
      const value = JSON.parse(localStorage.getItem(LAYOUT_KEY) || '{}');
      return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
    } catch { return {}; }
  })();
  function bindDisclosure(toggleIds, containerId, preference, defaultOpen) {
    const toggles = toggleIds.map(id => document.getElementById(id));
    const container = document.getElementById(containerId);
    let open = preference && typeof layout[preference] === 'boolean' ? layout[preference] : defaultOpen;
    let toggled = false;
    const apply = () => {
      if (open) container.classList.remove('collapsed');
      else container.classList.add('collapsed');
      for (const toggle of toggles) toggle.setAttribute('aria-expanded', String(open));
    };
    const setOpen = (value, persist) => {
      open = value;
      apply();
      if (persist && preference) {
        layout[preference] = open;
        try { localStorage.setItem(LAYOUT_KEY, JSON.stringify(layout)); } catch { /* view state only */ }
      }
      if (open) container.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' });
    };
    apply();
    for (const toggle of toggles) toggle.addEventListener('click', () => {
      toggled = true;
      setOpen(!open, true);
    });
    // Reveal without persisting: used when a panel holds something actionable.
    return {
      reveal() { setOpen(true, false); },
      restore() { if (!toggled) { open = true; apply(); } },
      isOpen() { return open; },
    };
  }
  bindDisclosure(['activity-toggle'], 'stats-card', 'activity', false);
  const settingsDisclosure = bindDisclosure(['settings-toggle', 'account-chip'], 'settings-panel', null, false);
  // First popup after sign-in asks once whether to sync; the answer is kept
  // with the layout so the question never comes back on its own.
  // The popup reloads itself whenever the tab's page state changes, and the
  // account check is async. The last shown question is remembered and painted
  // before any await, so a reload never flashes the normal view in between;
  // the account check then confirms it (enabling the button) or clears it.
  const saveLayout = () => {
    try { localStorage.setItem(LAYOUT_KEY, JSON.stringify(layout)); } catch { /* view state only */ }
  };
  if (Object.hasOwn(layout, 'syncPromptDetail')) {
    if (typeof layout.syncPromptDetail === 'string' && layout.syncPromptAnswered !== true) {
      layout.syncPromptPending = true;
    }
    delete layout.syncPromptDetail;
    saveLayout();
  }
  const syncPromptEnable = document.getElementById('sync-prompt-enable');
  let syncPromptAction = null;
  function setSyncPrompt(detail, onEnable = null) {
    const root = document.getElementById('popup-root');
    const prompt = document.getElementById('sync-prompt');
    if (detail) document.getElementById('sync-prompt-detail').textContent = detail;
    prompt.hidden = !detail;
    root.classList[detail ? 'add' : 'remove']('prompt-mode');
    syncPromptAction = onEnable;
    syncPromptEnable.disabled = !onEnable;
    const pending = Boolean(detail);
    if (Boolean(layout.syncPromptPending) !== pending) {
      if (pending) layout.syncPromptPending = true;
      else delete layout.syncPromptPending;
      saveLayout();
    }
  }
  // Pages without a recognised anime never contact the account, so a
  // remembered question is only hidden there, not forgotten.
  function hideSyncPromptView() {
    syncPromptAction = null;
    syncPromptEnable.disabled = true;
    document.getElementById('sync-prompt').hidden = true;
    document.getElementById('popup-root').classList.remove('prompt-mode');
  }
  function rememberSyncPromptAnswered() {
    layout.syncPromptAnswered = true;
    delete layout.syncPromptPending;
    saveLayout();
  }
  syncPromptEnable.addEventListener('click', () => { void syncPromptAction?.(); });
  document.getElementById('sync-prompt-later').addEventListener('click', () => {
    rememberSyncPromptAnswered();
    setSyncPrompt(null);
  });
  if (layout.syncPromptPending === true && layout.syncPromptAnswered !== true) {
    setSyncPrompt(t('syncPromptPendingDetail'));
  }
  const clockTime = (seconds) => {
    const value = Math.max(0, Math.round(seconds));
    const tail = `${String(Math.floor((value % 3600) / 60)).padStart(value >= 3600 ? 2 : 1, '0')}:${String(value % 60).padStart(2, '0')}`;
    return value >= 3600 ? `${Math.floor(value / 3600)}:${tail}` : tail;
  };
  let displayedResume = null;
  let displayedLaunch = null;
  const clearResume = () => {
    displayedResume = null;
    displayedLaunch = null;
    document.getElementById('resume-row').hidden = true;
    document.getElementById('last-launch-row').hidden = true;
    document.getElementById('resume-label').hidden = true;
    const resume = document.getElementById('resume');
    resume.hidden = true;
    resume.textContent = '';
  };
  const playbackReady = (player) => player?.playbackStarted === true && Number.isFinite(player.currentTime)
    && Number.isFinite(player.duration) && player.duration > 0;
  const sameEpisode = (a, b) => (a.episode ?? null) === (b.episode ?? null);
  const voiceKey = (voice) => typeof voice === 'string' ? voice.trim().toLowerCase() : '';
  const sameViewingEntry = (a, b) => sameEpisode(a, b)
    && (!voiceKey(a.voice) || !voiceKey(b.voice) || voiceKey(a.voice) === voiceKey(b.voice));
  const updateResumeVisibility = (player) => {
    const live = playbackReady(player) ? {
      episode: player.episode, currentTime: player.currentTime,
      voice: displayVoice(latestDisplayState) || player.voice,
    } : null;
    const resume = displayedResume;
    const launch = displayedLaunch;
    const showResume = resume && (!live || (!sameViewingEntry(live, resume)
      && !(sameEpisode(live, resume) && Math.abs(resume.position - live.currentTime) <= 60)));
    const fromCurrentTab = launch?.navigationToken && launch.navigationToken === latestDisplayState?.navigationToken;
    document.getElementById('resume-row').hidden = !showResume;
    document.getElementById('last-launch-row').hidden = !launch
      || Boolean(live && (fromCurrentTab || sameViewingEntry(live, launch)))
      || Boolean(showResume && sameViewingEntry(resume, launch));
  };
  const renderPlaybackProgress = (player) => {
    document.getElementById('progress-time').textContent = playbackReady(player)
      ? `${clockTime(player.currentTime)} / ${clockTime(player.duration)}` : '';
    const track = document.getElementById('progress');
    const fill = document.getElementById('progress-fill');
    const progress = Number.isFinite(player?.progress) ? Math.max(0, Math.min(1, player.progress)) * 100 : 0;
    track.setAttribute('aria-valuenow', progress.toFixed(1));
    fill.style.width = `${progress}%`;
    if (player?.watched === true) fill.classList.add('done');
    else fill.classList.remove('done');
    updateResumeVisibility(player);
  };
  // Site deep links. They are listed in api-contract.json "deep_links", which
  // the AniReko site tests, so neither side can drop one silently.
  const DEEP_LINK_SIGN_IN = '/extension#anireko-login';
  const DEEP_LINK_TASTE_DETAILS = '#match-why';
  let siteBase = 'https://anireko.com';
  try {
    const runtimeInfo = await requestBackground('popup-runtime-info');
    if (runtimeInfo?.ok && runtimeInfo.payload?.siteBase) {
      siteBase = runtimeInfo.payload.siteBase;
      localWriteRevision = runtimeInfo.payload.localWriteRevision || null;
    }
  } catch { /* keep the fixed production link if the worker is restarting */ }
  const requestedTabId = Number(new URLSearchParams(location.search).get('tabId'));
  let tab = null;
  if (Number.isInteger(requestedTabId) && requestedTabId > 0) {
    try {
      tab = await chrome.tabs.get(requestedTabId);
    } catch { /* tab may close between opening and rendering the popup */ }
  }
  if (!tab) {
    try {
      tab = (await chrome.tabs.query({ active: true, currentWindow: true }))[0] || null;
    } catch { /* browser window may be closing */ }
  }
  const key = tab?.id ? `tab:${tab.id}` : '';
  const SYNC_ACCOUNT_KEY = 'sync-account';
  const PRIVACY_CONSENT_KEY = 'privacy-consent';
  const PRIVACY_CONSENT_VERSION = 1;
  const START_SCREEN_KEY = 'start-screen';
  const stored = await chrome.storage.local.get([
    'watch-history', 'auto-mark', SYNC_ACCOUNT_KEY,
    PRIVACY_CONSENT_KEY, 'resume-hint', AniRekoListMarks.PREF_KEY, START_SCREEN_KEY,
  ]);
  const set = (id, value) => { document.getElementById(id).textContent = value ?? '—'; };
  const consent = stored[PRIVACY_CONSENT_KEY];
  const consentAccepted = consent?.version === PRIVACY_CONSENT_VERSION
    && Number.isFinite(consent.acceptedAt);
  // People who turned AniReko on before this screen existed see it once. Until
  // they answer, and if they just close it, their old choices stay as they are.
  const showStartOnce = consentAccepted && !stored[START_SCREEN_KEY];
  // Persisted tab state can outlive the detector after an extension update.
  // Check the top document itself, not an arbitrary responding player frame.
  let detectorConnected = false;
  let detectorDocumentToken = null;
  const pageSupported = /^https?:\/\//iu.test(tab?.url || '');
  if (consentAccepted && pageSupported && Number.isInteger(tab?.id)) {
    try {
      const reply = await chrome.tabs.sendMessage(tab.id,
        { type: 'anireko-detector-status' }, { frameId: 0 });
      detectorConnected = reply?.ok === true && reply.documentUrl === tab.url
        && typeof reply.documentToken === 'string' && reply.documentToken.length > 0;
      if (detectorConnected) detectorDocumentToken = reply.documentToken;
    } catch { /* no receiver, revoked access, or an invalidated old context */ }
  }
  let settingsRefreshPage = null;
  if (detectorConnected) {
    try {
      // Scope restoration to the exact SPA route without storing its URL in the popup.
      const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(tab.url));
      settingsRefreshPage = Array.from(new Uint8Array(digest));
    } catch { /* settings can still be opened normally */ }
  }
  const PAGE_REPORTS_KEY = 'page-reports-sent';
  const sessionStored = key ? await chrome.storage.session.get([key, PAGE_REPORTS_KEY]) : {};
  const state = sessionStored[key];
  const settingsRefreshContext = () => settingsRefreshPage && state?.navigationToken === detectorDocumentToken
    && state.pageUrl === tab.url && localWriteRevision
    ? JSON.stringify([tab.id, detectorDocumentToken, localWriteRevision, settingsRefreshPage]) : null;
  // Carry the open panel only to the next load of this popup for the same tab,
  // document and account revision.
  function keepSettingsOpen() {
    try {
      sessionStorage.removeItem(settingsRefreshKey);
      const context = settingsRefreshContext();
      if (context && settingsDisclosure.isOpen()) {
        sessionStorage.setItem(settingsRefreshKey, JSON.stringify({ context, at: Date.now() }));
      }
    } catch { /* leave settings closed on the next load */ }
  }
  const displayPlayer = (value) => value?.displayPlayer || value?.player;
  const displayVoice = (value) => value?.displayPlayer
    ? value.displayPlayer.voice
    : value?.voice || value?.recognition?.voice;
  const displayFingerprint = (value) => {
    const player = value?.player;
    return JSON.stringify([
      Boolean(value),
      Boolean(value?.probe),
      value?.navigationToken || null,
      value?.pageUrl || null,
      value?.recognition?.title || null,
      value?.match || null,
      player ? {
        player: player.player || null,
        playbackStarted: player.playbackStarted === true,
        playing: player.playing === true,
        watched: player.watched === true,
        duration: Number.isFinite(player.duration) ? player.duration : null,
        episode: player.episode ?? null,
        playbackRate: Number.isFinite(player.playbackRate) ? player.playbackRate : 1,
      } : null,
      value?.episode || null,
      value?.voice || null,
      value?.resumeAtOpen?.navigationToken || null,
    ]);
  };
  const initialDisplayFingerprint = displayFingerprint(state);
  let pauseSessionStateReload = false;
  let latestDisplayState = state;
  let playerFieldsReady = false;
  if (key && !showStartOnce) {
    chrome.storage.onChanged.addListener((changes, areaName) => {
      if (areaName !== 'session' || !changes[key]?.newValue) return;
      if (pauseSessionStateReload) return;
      const nextState = changes[key].newValue;
      if (displayFingerprint(nextState) !== initialDisplayFingerprint) {
        // Player changes still refresh the data.
        if (nextState.navigationToken === state?.navigationToken && nextState.pageUrl === state?.pageUrl) keepSettingsOpen();
        location.reload();
        return;
      }
      const hadDisplayFallback = Boolean(latestDisplayState?.displayPlayer);
      latestDisplayState = nextState;
      // Until the player is readable, a press on it also decides about the report button.
      if (hadDisplayFallback || nextState.displayPlayer || !playbackReady(nextState.player)) {
        if (playerFieldsReady) renderPlayerFields(nextState);
        return;
      }
      renderPlaybackProgress(nextState.player);
    });
  }

  const privacyHref = `${siteBase}/${siteLocale}/privacy#browser-extension`;
  document.getElementById('privacy-policy').href = privacyHref;
  document.getElementById('privacy-link').href = privacyHref;
  const disclosure = document.getElementById('privacy-disclosure');
  const showStart = !consentAccepted || showStartOnce;
  disclosure.hidden = !showStart;
  // Until the user answers, the disclosure is the whole popup: the page card
  // would only repeat "sync is off until consent" under the same question.
  document.getElementById('popup-root').classList[showStart ? 'add' : 'remove']('consent-mode');
  if (!consentAccepted) setSyncPrompt(null);
  else if (showStartOnce) hideSyncPromptView();
  const diagnosticsOption = document.getElementById('diagnostics-option');
  const diagnosticsSetting = document.getElementById('diagnostics-setting');
  const diagnosticsError = document.getElementById('diagnostics-setting-error');
  let diagnosticsSaving = false;
  let diagnosticsViewEpoch = 0;
  let diagnosticsSnapshot = null;
  const validDiagnosticsConsent = value => value?.version === PRIVACY_CONSENT_VERSION
    && Number.isFinite(value.acceptedAt) && !Object.hasOwn(value, 'declinedAt');
  const renderDiagnosticsSetting = value => {
    diagnosticsSnapshot = value;
    const accepted = validDiagnosticsConsent(value);
    diagnosticsOption.hidden = !accepted;
    diagnosticsSetting.checked = accepted && value.diagnostics === true;
    diagnosticsSetting.indeterminate = false;
    diagnosticsSetting.disabled = diagnosticsSaving || !accepted;
  };
  async function readDiagnosticsSetting() {
    const epoch = diagnosticsViewEpoch;
    try {
      const fresh = await chrome.storage.local.get(PRIVACY_CONSENT_KEY);
      if (epoch === diagnosticsViewEpoch) renderDiagnosticsSetting(fresh[PRIVACY_CONSENT_KEY]);
    } catch {
      if (epoch !== diagnosticsViewEpoch) return;
      diagnosticsSnapshot = null;
      diagnosticsOption.hidden = !consentAccepted;
      diagnosticsSetting.indeterminate = true;
      diagnosticsSetting.disabled = true;
      diagnosticsError.textContent = t('diagnosticsSaveFailed');
      diagnosticsError.hidden = false;
    }
  }
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local' || !Object.hasOwn(changes, PRIVACY_CONSENT_KEY)) return;
    diagnosticsViewEpoch++;
    renderDiagnosticsSetting(changes[PRIVACY_CONSENT_KEY].newValue);
  });
  diagnosticsSetting.addEventListener('change', async () => {
    const diagnostics = diagnosticsSetting.checked;
    diagnosticsSaving = true;
    diagnosticsSetting.disabled = true;
    diagnosticsError.hidden = true;
    try {
      await updatePreferences('set-diagnostics', { diagnostics });
      keepSettingsOpen();
      location.reload();
    } catch {
      // The local write may have committed before a port failure. Never invent
      // an OFF state or retry the consent write; show authoritative storage.
      await readDiagnosticsSetting();
      diagnosticsError.textContent = t('diagnosticsSaveFailed');
      diagnosticsError.hidden = false;
    } finally {
      diagnosticsSaving = false;
      diagnosticsSetting.disabled = !validDiagnosticsConsent(diagnosticsSnapshot);
    }
  });
  void readDiagnosticsSetting();
  document.getElementById('privacy-accept').addEventListener('click', async () => {
    try {
      await updatePreferences('accept-consent', { diagnostics: true });
      // The page already works for them: keep the video, show the usual popup.
      if (consentAccepted) return void location.reload();
      if (Number.isInteger(tab?.id)) await chrome.tabs.reload(tab.id).catch(() => {});
      window.close();
    } catch { document.getElementById('privacy-accept').textContent = t('actionFailed'); }
  });
  document.getElementById('privacy-decline').addEventListener('click', async () => {
    try {
      await updatePreferences('decline-consent');
      window.close();
    } catch { document.getElementById('privacy-decline').textContent = t('actionFailed'); }
  });
  if (showStartOnce) {
    await updatePreferences('start-screen-shown').catch(() => { /* shown again next time */ });
    return;
  }

  // The in-page «Где остановился» hint is on by default and can be turned off.
  const resumeHintSetting = document.getElementById('resume-hint-setting');
  resumeHintSetting.checked = stored['resume-hint'] !== false;
  resumeHintSetting.disabled = !consentAccepted;
  resumeHintSetting.addEventListener('change', async () => {
    const enabled = resumeHintSetting.checked;
    resumeHintSetting.disabled = true;
    try { await updatePreferences('set-resume-hint', { enabled }); } catch { resumeHintSetting.checked = !enabled; }
    finally { resumeHintSetting.disabled = false; }
  });

  const listMarksSetting = document.getElementById('list-marks-setting');
  listMarksSetting.checked = stored[AniRekoListMarks.PREF_KEY] ?? AniRekoListMarks.DEFAULT_ENABLED;
  listMarksSetting.disabled = !consentAccepted;
  listMarksSetting.addEventListener('change', async () => {
    const enabled = listMarksSetting.checked;
    listMarksSetting.disabled = true;
    try { await updatePreferences('set-list-marks', { enabled }); } catch { listMarksSetting.checked = !enabled; }
    finally { listMarksSetting.disabled = false; }
  });

  const deleteLocalDataButton = document.getElementById('delete-local-data');
  deleteLocalDataButton.addEventListener('click', async () => {
    if (!confirm(t('confirmDeleteLocalData'))) return;
    deleteLocalDataButton.disabled = true;
    try {
      const response = await requestBackground('popup-delete-local-data');
      if (!response?.ok) throw new Error('local_clear_failed');
      localStorage.removeItem(LAYOUT_KEY);
      location.reload();
    } catch {
      deleteLocalDataButton.textContent = t('actionFailed');
      deleteLocalDataButton.disabled = false;
    }
  });
  deleteLocalDataButton.dataset.ready = 'true';
  deleteLocalDataButton.disabled = false;

  // The site cookie is shared with the extension, but sync is additionally
  // pinned to one user id. Logging into a support/demo account replaces the
  // cookie for the whole Chrome profile; without this explicit binding an
  // already-enabled extension would silently change the write target.
  const autoMarkToggle = document.getElementById('auto-mark');
  autoMarkToggle.checked = false;
  document.getElementById('resume-sync').disabled = true;
  let syncAccountActive = false;
  let watchHistoryAuthDenied = false;
  let currentUserId = null;
  let anonymousOwner = null;
  let sessionEpoch = 0;
  chrome.storage.onChanged.addListener((changes, area) => {
    const change = area === 'session' ? changes['popup-session-info-v1'] : null;
    const previousId = change?.oldValue?.user?.id;
    if (!Number.isSafeInteger(previousId) || previousId === change.newValue?.user?.id) return;
    sessionEpoch++;
    if (currentUserId === previousId) void retirePopupResumeAccount().catch(() => {});
  });
  let showSyncDisabled = () => {};

  async function renderAccount() {
    const requestedEpoch = accountActivityEpoch;
    const label = document.getElementById('account-label');
    const login = document.getElementById('account-login');
    const warning = document.getElementById('account-warning');
    const syncButton = document.getElementById('resume-sync');
    const chip = document.getElementById('account-chip');
    const headerLogin = document.getElementById('header-login');
    const syncStatus = document.getElementById('sync-status');
    const syncStatusAction = document.getElementById('sync-status-action');
    const showSyncStatus = (kind, key) => {
      syncStatus.className = `sync-status${kind ? ` ${kind}` : ''}`;
      document.getElementById('sync-status-text').textContent = t(key);
      syncStatusAction.hidden = kind !== 'off';
      syncStatusAction.textContent = t(key === 'watchSaveAccountChanged' ? 'syncStatusSwitchAccount' : 'syncStatusEnable');
      syncStatus.hidden = false;
    };
    showSyncDisabled = () => {
      chip.classList.remove('sync-on');
      chip.title = t('syncStatusOff');
      showSyncStatus('off', 'syncStatusOff');
    };
    // AniReko signs in through a modal; the site opens it for this marker.
    const loginHref = `${siteBase}/${siteLocale}${DEEP_LINK_SIGN_IN}`;
    login.href = loginHref;
    headerLogin.href = loginHref;
    let needsSignIn = false;
    let revisionReceived = false;
    try {
      // Startup detector awaits precede our preference listener. Reconcile the
      // small permission snapshot before account I/O; later changes use epoch.
      const preferences = await chrome.storage.local.get([PRIVACY_CONSENT_KEY, 'auto-mark', SYNC_ACCOUNT_KEY]);
      if (accountActivityEpoch !== requestedEpoch) return;
      const permission = preferences[PRIVACY_CONSENT_KEY];
      if (permission?.version !== PRIVACY_CONSENT_VERSION || !Number.isFinite(permission.acceptedAt)) {
        renderPageUnavailable('consentRequiredTitle', 'syncOffUntilConsent');
        return;
      }
      const readSession = () => chrome.runtime.sendMessage({ type: 'popup-session-info',
        ...(stored['watch-history']?.unbound ? { localHistory: true } : {}) });
      let requestedSessionEpoch = sessionEpoch;
      let response = await readSession();
      if (accountActivityEpoch !== requestedEpoch) return;
      if (sessionEpoch !== requestedSessionEpoch) {
        requestedSessionEpoch = sessionEpoch;
        response = await readSession();
        if (accountActivityEpoch !== requestedEpoch) return;
        if (sessionEpoch !== requestedSessionEpoch) response = null;
      }
      const payload = response?.payload;
      // This background-owned capability also covers local controls for guests;
      // a 401 account response must not strand clear behind the old account epoch.
      if (typeof payload?.localWriteRevision === 'string') {
        revisionReceived = true;
        localWriteRevision = payload.localWriteRevision;
        const context = settingsRefreshContext();
        const age = Date.now() - pendingSettingsRefresh?.at;
        if (context && pendingSettingsRefresh?.context === context && age >= 0 && age < settingsRefreshLifetime
          && (response.status === 401 || (response.ok && payload.success))) {
          settingsDisclosure.restore();
        }
      }
      needsSignIn = response?.status === 401 || (response?.ok && payload && !payload.user);
      anonymousOwner = needsSignIn || response?.status === 403 ? 'guest' : payload?.offlineOwner || null;
      if (response?.ok && payload?.success && payload.user) {
        currentUserId = Number(payload.user.id);
        const bound = preferences[SYNC_ACCOUNT_KEY];
        const boundUserId = Number(bound?.id);
        const sameAccount = Number.isInteger(boundUserId) && boundUserId === currentUserId;
        const switchAccountRequired = Boolean(bound?.id && !sameAccount);
        syncAccountActive = sameAccount && preferences['auto-mark'] === true;
        const profile = document.createElement('a');
        profile.className = 'profile-link';
        profile.href = `${siteBase}/${siteLocale}/profile`;
        profile.target = '_blank';
        profile.rel = 'noopener';
        profile.textContent = payload.user.name || t('profileFallback');
        label.replaceChildren(t('accountOnSite'), profile);
        const displayName = payload.user.name || t('profileFallback');
        document.getElementById('account-avatar').textContent = Array.from(displayName.trim())[0]?.toLocaleUpperCase() || '?';
        document.getElementById('account-chip-name').textContent = displayName;
        if (syncAccountActive) chip.classList.add('sync-on');
        chip.title = t(syncAccountActive ? 'syncStatusOn' : 'syncStatusOff');
        chip.hidden = false;
        showSyncStatus(syncAccountActive ? 'on' : 'off', switchAccountRequired ? 'watchSaveAccountChanged' : syncAccountActive ? 'syncStatusOn' : 'syncStatusOff');
        // Rebinding from another account is spelled out before it happens.
        const switchTarget = bound?.id && !sameAccount
          ? [bound.name || String(bound.id), payload.user.name || String(payload.user.id)] : null;
        let syncWriting = false;
        const syncControls = () => [autoMarkToggle, syncStatusAction,
          document.getElementById('sync-prompt-enable'), document.getElementById('sync-prompt-later')];
        const syncFailedNotice = () => {
          warning.hidden = false;
          warning.textContent = t('syncFailed');
          settingsDisclosure.reveal();
        };
        // One write path for the switch, the status line and the first-run question.
        async function enableSync(confirmed) {
          if (syncWriting) return false;
          if (switchTarget && !confirmed && !confirm(t('confirmSwitchSync', switchTarget))) return false;
          syncWriting = true;
          for (const control of syncControls()) control.disabled = true;
          try {
            await updatePreferences('enable-sync', { expectedUserId: currentUserId });
            rememberSyncPromptAnswered();
            location.reload();
            return true;
          } finally {
            syncWriting = false;
            for (const control of syncControls()) control.disabled = syncToggleUnavailable;
          }
        }
        syncStatusAction.addEventListener('click', async () => {
          try { await enableSync(false); } catch { syncFailedNotice(); }
        });
        if (!switchAccountRequired && !syncAccountActive && layout.syncPromptAnswered !== true) {
          setSyncPrompt(switchTarget ? t('confirmSwitchSync', switchTarget) : t('syncPromptDetail', t('quotedName', displayName)),
            async () => {
              try { await enableSync(true); } catch {
                document.getElementById('sync-prompt-note').textContent = t('syncFailed');
              }
            });
        } else setSyncPrompt(null);
        syncToggleUnavailable = false;
        autoMarkToggle.disabled = false;
        autoMarkToggle.checked = syncAccountActive;
        if (!sameAccount) {
          const boundName = bound?.name ? t('quotedName', bound.name) : t('otherAccount');
          warning.hidden = false;
          warning.textContent = bound?.id
            ? t('syncPausedBoundAccount', [boundName, payload.user.name || t('currentAccount')])
            : t('syncNotBound');
          syncButton.disabled = true;
        }
        autoMarkToggle.addEventListener('change', async () => {
          const previouslyActive = syncAccountActive;
          try {
            if (!autoMarkToggle.checked) {
              autoMarkToggle.disabled = true;
              await updatePreferences('disable-sync');
              syncAccountActive = false;
              syncButton.disabled = true;
              rememberSyncPromptAnswered();
              showSyncDisabled();
              await renderResume(false, true);
              return;
            }
            if (!(await enableSync(false))) autoMarkToggle.checked = false;
          } catch {
            autoMarkToggle.checked = previouslyActive;
            syncFailedNotice();
          } finally { autoMarkToggle.disabled = syncToggleUnavailable; }
        });
        return;
      }
    } catch { /* offline / API error: keep account controls inactive */ }
    finally {
      if (!revisionReceived) {
        const previousRevision = localWriteRevision;
        const runtime = await chrome.runtime.sendMessage({ type: 'popup-runtime-info' }).catch(() => null);
        if (localWriteRevision === previousRevision && typeof runtime?.payload?.localWriteRevision === 'string') {
          localWriteRevision = runtime.payload.localWriteRevision;
        }
      }
    }
    setSyncPrompt(null);
    label.textContent = t('authorizationViaSite');
    login.hidden = !needsSignIn;
    headerLogin.hidden = !needsSignIn;
    if (needsSignIn) showSyncStatus('', 'watchSaveSignIn');
    autoMarkToggle.disabled = true;
    autoMarkToggle.checked = false;
    autoMarkToggle.title = t('loginRequiredTitle');
    syncButton.disabled = true;
    syncButton.title = t('loginRequiredSyncTitle');
  }
  function setCheck(id, kind, icon, title, detail) {
    const card = document.getElementById(id);
    card.classList.remove('pending', 'success', 'waiting');
    card.classList.add(kind);
    card.querySelector('.check-icon').textContent = icon;
    set(`${id}-title`, title);
    set(`${id}-detail`, detail);
  }

  function dateKey(date) {
    const year = date.getFullYear();
    const month = String(date.getMonth() + 1).padStart(2, '0');
    const day = String(date.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
  }

  let selectedActivityDate = null;
  let accountActivityCache = null;
  let accountActivityEpoch = 0;
  let statsInitialized = false;
  function activityTime(seconds) {
    const value = Math.floor(seconds);
    return `${Math.floor(value / 60)}:${String(value % 60).padStart(2, '0')}`;
  }
  function renderStats(history, accountCache = null, accountUserId = null) {
    if (history?.unbound) history = AniRekoActivity.browserDays(history, currentUserId ? 'user:' + currentUserId : anonymousOwner);
    const now = new Date();
    const today = history?.days?.[dateKey(now)];
    set('today-time', typeof today?.watchedSeconds === 'number' && Number.isFinite(today.watchedSeconds) && today.watchedSeconds >= 0
      ? t('minutesShort', String(Math.floor(today.watchedSeconds / 60))) : t('activityUnknown'));
    set('today-episodes', countLabel('episodeCount', Array.isArray(today?.episodeKeys) ? today.episodeKeys.length : 0));
    document.getElementById('today-episodes').title = t('activityEpisodesDetail');
    const accountDays = accountCache ? AniRekoActivity.accountDays(accountCache, accountUserId, now) : {};
    const days = AniRekoActivity.calendar(history, now, 12, accountDays);
    const hasAccountRecords = days.some(day => day.accountCount > 0);
    set('activity-heading', t(hasAccountRecords ? 'activityHeadingAccount' : 'activityHeading'));
    document.getElementById('activity-legend').title = t('activityLegend') + ` ${t('activityAccountLegend')}`;
    const dayLabel = day => `${day.date.toLocaleDateString(dateLocale, { day: 'numeric', month: 'short', year: 'numeric' })} · ${day.seconds === null
      ? t('activityUnknown') : t('minutesShort', String(Math.floor(day.seconds / 60)))}${day.accountCount > 0 ? ` · ${t('activityAccountSaved')}` : ''}`;
    const chart = document.getElementById('week-chart');
    if (!days.some(day => dateKey(day.date) === selectedActivityDate)) selectedActivityDate = dateKey(now);
    const showDay = (day, label) => {
      selectedActivityDate = dateKey(day.date);
      set('activity-detail', label);
      const entries = document.getElementById('activity-entries');
      entries.replaceChildren();
      const storedDay = history?.days?.[selectedActivityDate];
      const localObservations = [];
      if (!Array.isArray(storedDay?.details) && !day.accountRecords?.length) {
        const note = document.createElement('p');
        note.textContent = t('activityDetailsUnavailable');
        entries.append(note);
      } else if (Array.isArray(storedDay?.details)) {
        if (storedDay.detailsPartial) {
          const note = document.createElement('p');
          note.textContent = t('activityDetailsPartial');
          entries.append(note);
        }
        const groups = new Map();
        for (const detail of storedDay.details) {
          if (!detail || typeof detail.title !== 'string'
            || !Number.isFinite(detail.watchedSeconds) || detail.watchedSeconds < 60) continue;
          localObservations.push(detail);
          const groupKey = Number.isSafeInteger(detail.animeId) && detail.animeId > 0
            ? `anime:${detail.animeId}` : detail.animeId === null && typeof detail.titleKey === 'string' && detail.titleKey
              ? `title:${detail.titleKey}` : detail;
          let group = groups.get(groupKey);
          if (!group) {
            const element = document.createElement('div');
            element.className = 'activity-entry';
            const title = document.createElement('strong');
            title.textContent = detail.title;
            element.append(title);
            group = { element, title: detail.title };
            groups.set(groupKey, group);
            entries.append(element);
          }
          const row = document.createElement('div');
          row.className = 'activity-observation';
          const metadata = document.createElement('p');
          const parts = [detail.episode == null ? t('activityFull') : t('episodeLabel', String(detail.episode))];
          if (detail.title !== group.title) parts.unshift(detail.title);
          if (detail.voice) parts.push(detail.voice);
          parts.push(t('activityWatched', String(Math.floor(detail.watchedSeconds / 60))));
          metadata.textContent = parts.join(' · ');
          row.append(metadata);
          if (Number.isFinite(detail.position) && detail.position >= 0) {
            const position = activityTime(detail.position);
            const duration = Number.isFinite(detail.duration) && detail.duration > 0 ? activityTime(detail.duration) : null;
            const positionLine = document.createElement('p');
            positionLine.textContent = duration === null ? t('activityLastPosition', position)
              : t('activityPositionWithDuration', [position, duration]);
            row.append(positionLine);
          }
          group.element.append(row);
        }
      }
      const accountRecords = (day.accountRecords || []).filter(record => !localObservations.some(detail =>
        detail.animeId === record.animeId && (detail.episode ?? null) === (record.episode ?? null)
        && (detail.voice ?? null) === (record.voice ?? null)
        && Number.isFinite(detail.position) && Math.round(detail.position) === record.position
        && (Number.isFinite(detail.duration) ? Math.round(detail.duration) : null) === (record.duration ?? null)
        && Number.isFinite(detail.observedAt)
        && Math.abs(detail.observedAt - Date.parse(record.savedAt)) < 1000));
      if (accountRecords.length) {
        const note = document.createElement('p');
        note.className = 'activity-account-note';
        note.textContent = t('activityAccountNote');
        entries.append(note);
        for (const record of accountRecords) {
          const entry = document.createElement('div');
          entry.className = 'activity-entry activity-account-entry';
          const title = document.createElement('strong');
          title.textContent = (/^ru/iu.test(dateLocale) ? record.title_ru || record.title : record.title || record.title_ru)
            || t('activityAccountAnime', String(record.animeId));
          const metadata = document.createElement('p');
          const parts = [t('activityAccountSaveTime', new Date(record.savedAt).toLocaleTimeString(dateLocale,
            { hour: '2-digit', minute: '2-digit' }))];
          if (record.episode != null) parts.push(t('episodeLabel', String(record.episode)));
          if (record.voice) parts.push(record.voice);
          metadata.textContent = parts.join(' · ');
          const position = document.createElement('p');
          const endpoint = activityTime(record.position);
          position.textContent = record.duration == null ? t('activityAccountPosition', endpoint)
            : t('activityAccountPositionDuration', [endpoint, activityTime(record.duration)]);
          entry.append(title); entry.append(metadata); entry.append(position);
          entries.append(entry);
        }
      }
      if (day.accountPartial) {
        const note = document.createElement('p');
        note.textContent = t('activityDetailsPartial');
        entries.append(note);
      }
      for (const cell of chart.children) cell.setAttribute('aria-pressed', String(cell.activityDate === selectedActivityDate));
    };
    chart.replaceChildren(...days.map((day, index) => {
      const cell = document.createElement('button');
      cell.type = 'button';
      cell.className = `activity-cell level-${day.level ?? 'unknown'}${day.today ? ' today' : ''}${day.accountCount > 0
        ? ` has-account-records${day.seconds === null ? ' account-only' : ''}` : ''}`;
      const label = dayLabel(day);
      cell.title = label;
      cell.setAttribute('aria-label', label);
      cell.activityDate = dateKey(day.date);
      cell.setAttribute('aria-pressed', String(cell.activityDate === selectedActivityDate));
      cell.tabIndex = cell.activityDate === selectedActivityDate ? 0 : -1;
      const showDetail = () => showDay(day, label);
      cell.addEventListener('focus', () => {
        for (const item of chart.children) item.tabIndex = item === cell ? 0 : -1;
        showDetail();
      });
      cell.addEventListener('keydown', (event) => {
        const moves = { ArrowLeft: -7, ArrowRight: 7, ArrowUp: -1, ArrowDown: 1 };
        const target = event.key === 'Home' ? 0 : event.key === 'End' ? days.length - 1
          : Object.hasOwn(moves, event.key) ? Math.max(0, Math.min(days.length - 1, index + moves[event.key])) : null;
        if (target !== null) {
          event.preventDefault();
          chart.children[target].focus();
        }
      });
      cell.addEventListener('click', showDetail);
      return cell;
    }));
    const selected = days.find(day => dateKey(day.date) === selectedActivityDate);
    if (selected) {
      showDay(selected, dayLabel(selected));
    }
    statsInitialized = true;
  }

  let syncToggleUnavailable = true;
  const reportSection = document.getElementById('not-found-report');
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local' || ![SYNC_ACCOUNT_KEY, PRIVACY_CONSENT_KEY, 'auto-mark'].some(key => Object.hasOwn(changes, key))) return;
    accountActivityEpoch++;
    accountActivityCache = null;
    syncAccountActive = false;
    clearResume();
    document.getElementById('watch-cycle-card').hidden = true;
    set('watch-completion', '');
    set('watch-current', '');
    set('watch-feedback', '');
    document.getElementById('watch-actions').replaceChildren();
    document.getElementById('resume-sync').disabled = true;
    document.getElementById('resume-sync').dataset.accountAllowed = '0';
    autoMarkToggle.checked = false;
    if (Object.hasOwn(changes, SYNC_ACCOUNT_KEY)) {
      syncToggleUnavailable ||= Number(changes[SYNC_ACCOUNT_KEY].newValue?.id) !== currentUserId;
    }
    if (Object.hasOwn(changes, PRIVACY_CONSENT_KEY)) {
      const permission = changes[PRIVACY_CONSENT_KEY].newValue;
      syncToggleUnavailable ||= permission?.version !== PRIVACY_CONSENT_VERSION
        || !Number.isFinite(permission.acceptedAt);
    }
    if (syncToggleUnavailable) autoMarkToggle.disabled = true;
    else if (changes['auto-mark']?.newValue === false) {
      showSyncDisabled();
      void renderResume(false, true).catch(() => {});
      const epoch = accountActivityEpoch;
      const revision = localWriteRevision;
      const statusAction = document.getElementById('sync-status-action');
      autoMarkToggle.disabled = statusAction.disabled = true;
      // Another popup can disable sync and rotate the write revision. Use the
      // same read-only handshake as initial popup startup before enabling writes.
      void (async () => {
        const current = () => epoch === accountActivityEpoch && !syncToggleUnavailable;
        // The storage event can arrive before the worker reopens its write barrier.
        for (let attempt = 0; attempt < 20 && current(); attempt++) {
          const response = await chrome.runtime.sendMessage({ type: 'popup-runtime-info' }).catch(() => null);
          if (!current()) return;
          const freshRevision = response?.ok && response.payload?.localWriteRevision;
          if (typeof freshRevision === 'string' && freshRevision) {
            if (revision === localWriteRevision) localWriteRevision = freshRevision;
            autoMarkToggle.disabled = statusAction.disabled = false;
            return;
          }
          await new Promise(resolve => setTimeout(resolve, 100));
        }
        if (current()) location.reload();
      })();
    }
    if (statsInitialized) renderStats(stored['watch-history']);
  });

  async function refreshAccountActivity() {
    if (!syncAccountActive || !Number.isSafeInteger(currentUserId)) return;
    const userId = currentUserId;
    const revision = localWriteRevision;
    const epoch = accountActivityEpoch;
    const current = () => syncAccountActive && currentUserId === userId
      && localWriteRevision === revision && accountActivityEpoch === epoch;
    try {
      const response = await requestBackground('popup-progress-all', { expectedUserId: userId, purpose: 'activity' });
      if (!current()) return;
      if (response?.ok) {
        accountActivityCache = { userId, byAnime: response.payload?.progress_all,
          fetchedAt: response.payload?.fetchedAt || 0 };
        renderStats(stored['watch-history'], accountActivityCache, userId);
      } else {
        accountActivityCache = null;
        renderStats(stored['watch-history']);
      }
    } catch {
      if (!current()) return;
      accountActivityCache = null;
      renderStats(stored['watch-history']);
    }
  }
  const reportButton = document.getElementById('report-anime-miss');
  const reportDetail = document.getElementById('report-anime-miss-detail');
  const animeDetailIds = [
    'player-check', 'stats-card', 'anime-fields', 'hint', 'account',
    'account-warning', 'automark',
  ];

  function renderAnimeNotFound(canReport) {
    hideSyncPromptView();
    setCheck('anime-check', 'pending', '·', t('animeNotFoundTitle'), t('animeNotFoundDetail'));
    for (const id of animeDetailIds) document.getElementById(id).hidden = true;
    reportSection.hidden = reportedUrl === null;
    if (!canReport) reportButton.disabled = true;
    if (!canReport) {
      reportDetail.textContent = t('reloadBeforeReport');
    }
  }

  function renderPageUnavailable(title, detail, canReload = false) {
    // While the page is still loading the popup reloads into the real state
    // soon; keep the remembered question meanwhile so it does not flicker.
    if (title !== 'findingAnimePage') hideSyncPromptView();
    setCheck('anime-check', 'pending', '·', t(title), t(detail));
    for (const id of animeDetailIds) document.getElementById(id).hidden = true;
    reportSection.hidden = true;
    reportButton.disabled = true;
    const recovery = document.getElementById('page-recovery');
    recovery.hidden = !canReload;
    const reloadButton = document.getElementById('reload-page');
    reloadButton.addEventListener('click', async () => {
      if (reloadButton.disabled) return;
      reloadButton.disabled = true;
      try {
        await chrome.tabs.reload(tab.id);
        window.close();
      } catch {
        reloadButton.disabled = false;
        document.getElementById('page-recovery-detail').textContent = t('reloadPageFailed');
      }
    });
  }

  // Null: an address that cannot be reported, such as a local one.
  const reportedUrl = globalThis.AniRekoPageReport?.cleanUrl(state?.pageUrl);
  function bindReport(button, detail, kind) {
    let ownPress = false;
    let confirmed = false;
    const showSent = (sent) => {
      if (!reportedUrl || !sent?.includes(`${kind}:${reportedUrl}`)) return;
      confirmed = true;
      // The reply to a press in this popup tells its own outcome.
      if (!ownPress) showAlreadySent();
    };
    const showAlreadySent = () => {
      button.disabled = true;
      button.textContent = t('reportAlreadySent');
      detail.textContent = '';
      detail.className = '';
    };
    showSent(sessionStored[PAGE_REPORTS_KEY]);
    // A sending started before this popup was opened may finish now.
    chrome.storage.onChanged.addListener((changes, areaName) => {
      if (areaName === 'session') showSent(changes[PAGE_REPORTS_KEY]?.newValue);
    });
    button.addEventListener('click', async () => {
      if (button.disabled || !Number.isInteger(tab?.id)) return;
      ownPress = true;
      button.disabled = true;
      button.textContent = t('sending');
      detail.className = '';
      let failure = 'reportFailedDetail';
      try {
        const response = await requestBackground('popup-report-page',
          { tabId: tab.id, kind, pageUrl: state?.pageUrl, title: state?.recognition?.title || null });
        if (response?.status === 429) failure = 'reportTooManyDetail';
        else if (response?.status === 409) failure = 'reportPageChangedDetail';
        if (!response?.ok) throw new Error('report_failed');
        button.textContent = t(response.payload?.duplicate ? 'reportAlreadySent' : 'reportSent');
        detail.textContent = '';
      } catch {
        ownPress = false;
        if (confirmed) return showAlreadySent();
        button.disabled = false;
        button.textContent = t('retrySend');
        detail.textContent = t(failure);
        detail.className = 'warn';
      }
    });
  }
  bindReport(reportButton, reportDetail, 'anime_missing');
  bindReport(document.getElementById('report-player-miss'),
    document.getElementById('report-player-miss-detail'), 'player_missing');

  if (!consentAccepted) {
    renderPageUnavailable('consentRequiredTitle', 'syncOffUntilConsent');
    return;
  }
  if (!pageSupported) {
    renderPageUnavailable('unsupportedPageTitle', 'unsupportedPageDetail');
    return;
  }
  if (!detectorConnected) {
    renderPageUnavailable('detectorDisconnectedTitle', 'detectorDisconnectedDetail', true);
    return;
  }
  if (!state || state.navigationToken !== detectorDocumentToken || state.pageUrl !== tab.url) {
    renderPageUnavailable('findingAnimePage', 'checkingPageMetadata');
    return;
  }
  const recognition = state.recognition;
  const player = state.player;
  const animeFound = Boolean(recognition?.title);
  if (!animeFound && !state.probe) {
    renderPageUnavailable('findingAnimePage', 'checkingPageMetadata');
    return;
  }
  if (!animeFound) {
    renderAnimeNotFound(Boolean(state.probe && Number.isInteger(tab?.id)));
    return;
  }
  const match = state.match;
  // The page gave a name, but the catalog has no such anime.
  const animeMissing = reportedUrl !== null && match?.status === 'none'
    && AniRekoPageReport.matchesState('anime_missing', state);
  // First the person searches by hand; the report appears after that search.
  reportSection.hidden = true;
  if (animeMissing) reportSection.classList.add('quiet');
  for (const id of animeDetailIds) document.getElementById(id).hidden = false;
  document.getElementById('account-warning').hidden = true;
  if (!stored['watch-history']?.unbound) renderStats(stored['watch-history']);
  const matchConfirmed = match?.status === 'ok' && (match.exact === true || match.manual === true);

  setCheck(
    'anime-check',
    matchConfirmed ? 'success' : animeFound ? 'waiting' : 'pending',
    matchConfirmed ? '✓' : animeFound ? '?' : '·',
    matchConfirmed ? t('animeFoundTitle') : animeFound ? t('catalogMatchRequiredTitle') : t('animeNotConfirmedTitle'),
    animeFound ? recognition.title : t('metadataTitleMissing')
  );
  // Unreadable-player diagnostics are auto-reported by the service worker
  // (KAN-2715) — no user action needed, so no UI for it here.
  set('title', recognition?.title);
  const primaryAction = document.getElementById('anime-primary-action');
  const catalogYear = match?.status === 'ok' && match.slug && Number.isSafeInteger(match.year) && match.year > 0
    ? String(match.year) : '';
  const yearElement = document.getElementById('anime-year');
  yearElement.textContent = catalogYear;
  yearElement.hidden = !catalogYear;
  document.getElementById('anime-year-separator').hidden = !catalogYear;
  if (match?.status === 'ok' && match.slug) {
    primaryAction.href = `${siteBase}/${siteLocale}/anime/${match.slug}-${match.animeId}`;
    primaryAction.hidden = false;
    const sameTitle = typeof match.title === 'string' && typeof recognition.title === 'string'
      && match.title.trim() === recognition.title.trim();
    const catalogNote = sameTitle
      ? (match.manual ? t('manualMatchMark') : '')
      : `${t('catalogPrefix')} ${match.title}${match.manual ? ` · ${t('manualMatchMark')}` : ''}`;
    set('anireko-match', catalogNote);
  } else {
    primaryAction.hidden = true;
    set('anireko-match', match?.status === 'ambiguous'
      ? t('catalogMatchNotConfirmed')
      : match?.status === 'none' ? t('catalogNotFoundForTitle', recognition.title)
        : match?.status === 'error' ? t('searchError') : null);
  }

  const resolution = document.getElementById('match-resolution');
  const resolutionTitle = document.getElementById('match-resolution-title');
  const resolutionDetail = document.getElementById('match-resolution-detail');
  const candidatesElement = document.getElementById('match-candidates');
  const searchForm = document.getElementById('match-search');
  const searchInput = document.getElementById('match-search-query');
  const searchButton = searchForm.querySelector('button');
  const changeButton = document.getElementById('match-change');
  const resetButton = document.getElementById('match-reset');
  const feedback = document.getElementById('match-feedback');
  searchInput.placeholder = t('searchAniRekoPlaceholder');
  searchInput.value = recognition.title;

  function candidateMeta(candidate) {
    return [candidate.year, candidate.type, candidate.subtitle]
      .filter(Boolean)
      .join(' · ');
  }

  async function bindCandidate(candidate, query) {
    for (const button of resolution.querySelectorAll('button')) button.disabled = true;
    feedback.textContent = t('bindingAnime');
    try {
      const response = await requestBackground('popup-bind-anime', {
        tabId: tab?.id,
        animeId: candidate.animeId,
        query,
        title: recognition.title,
        pageUrl: state.pageUrl,
      });
      if (!response?.ok) throw new Error(response?.payload?.error || 'bind_failed');
      feedback.textContent = t('animeBound');
      location.reload();
    } catch {
      feedback.textContent = t('animeBindFailed');
      for (const button of resolution.querySelectorAll('button')) button.disabled = false;
    }
  }

  // Search returns whole franchises (seasons, films, specials). The current
  // pick is already named above, so it is left out; a few are shown at a time.
  const CANDIDATES_SHOWN = 3;
  function renderCandidates(candidates, query) {
    const currentId = matchConfirmed ? Number(match.animeId) : null;
    const items = (candidates || []).filter(candidate => Number(candidate.animeId) !== currentId)
      .map((candidate, index) => {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'match-candidate';
        const copy = document.createElement('span');
        copy.className = 'match-candidate-copy';
        const title = document.createElement('strong');
        title.textContent = candidate.title;
        const meta = document.createElement('span');
        meta.textContent = candidateMeta(candidate);
        meta.title = meta.textContent;
        copy.append(title, meta);
        const action = document.createElement('span');
        action.className = 'match-candidate-action';
        action.textContent = t('chooseThisAnime');
        button.append(copy, action);
        button.addEventListener('click', () => bindCandidate(candidate, query));
        button.hidden = index >= CANDIDATES_SHOWN;
        return button;
      });
    const hiddenCount = Math.max(0, items.length - CANDIDATES_SHOWN);
    if (hiddenCount > 0) {
      const more = document.createElement('button');
      more.type = 'button';
      more.className = 'match-more';
      more.textContent = t('showMoreCandidates', String(hiddenCount));
      more.addEventListener('click', () => {
        for (const item of items) item.hidden = false;
        more.remove();
      });
      items.push(more);
    }
    candidatesElement.replaceChildren(...items);
    return items.length;
  }

  function openCorrection() {
    resolution.hidden = false;
    resolutionTitle.textContent = t('changeAnimeTitle');
    resolutionDetail.textContent = t('changeAnimeDetail', match.title);
    resetButton.hidden = !match.manual;
    searchInput.focus();
  }

  if (matchConfirmed) {
    changeButton.hidden = false;
    changeButton.addEventListener('click', openCorrection);
  } else {
    resolution.hidden = false;
    if (match?.status === 'ambiguous') {
      resolutionTitle.textContent = t('chooseAnimeTitle');
      resolutionDetail.textContent = t('chooseAnimeDetail', recognition.title);
      renderCandidates(match.candidates, match.query || recognition.title);
    } else {
      resolutionTitle.textContent = t('findAnimeManuallyTitle');
      resolutionDetail.textContent = t('findAnimeManuallyDetail', recognition.title);
    }
  }

  searchForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    const query = searchInput.value.trim();
    if (query.length < 2) return;
    searchButton.disabled = true;
    feedback.textContent = t('searchingAniReko');
    try {
      const response = await requestBackground('popup-search-anime', { query });
      if (!response?.ok) throw new Error('search_failed');
      const candidates = response.payload?.candidates || [];
      const shown = renderCandidates(candidates, query);
      feedback.textContent = shown ? '' : t('manualSearchEmpty', query);
      if (animeMissing) reportSection.hidden = false;
    } catch {
      feedback.textContent = t('searchError');
    } finally {
      searchButton.disabled = false;
    }
  });

  resetButton.addEventListener('click', async () => {
    resetButton.disabled = true;
    feedback.textContent = t('resettingManualMatch');
    try {
      const response = await requestBackground('popup-unbind-anime', { tabId: tab?.id });
      if (!response?.ok) throw new Error('unbind_failed');
      location.reload();
    } catch {
      feedback.textContent = t('animeBindFailed');
      resetButton.disabled = false;
    }
  });
  // Compatibility is supporting context here; the anime page is the popup's
  // single primary destination, so we deliberately avoid a competing link.
  // Publish validated local fields before any account/history network wait.
  let playerReportTimer = null;
  function renderPlayerFields(value) {
    const player = displayPlayer(value);
    const playerFound = Boolean(player);
    // Episode is optional for movies and unmarked players.
    const playerReady = playbackReady(player);
    const episode = player?.episode ?? (value.displayPlayer ? null : value.recognition?.episode);
    document.getElementById('player-check').hidden = playerReady;
    // A found player that stays unreadable is a failure only some time after the user pressed it.
    const pressedAt = value.playerInteractionPageUrl === value.pageUrl ? value.playerInteractionAt : null;
    const reportWait = playerFound ? (Number.isFinite(pressedAt) ? pressedAt + 15000 - Date.now() : Infinity) : 0;
    const playerReadable = playerReady
      || Object.values(value.players || {}).some(item => Number.isFinite(item?.duration) && item.duration > 0);
    // One report button at a time: the anime report describes the player too.
    document.getElementById('player-report').hidden = reportedUrl === null || animeMissing || playerReadable || reportWait > 0;
    // An open popup shows the button when the time comes, without a reopening.
    if (playerReportTimer) clearTimeout(playerReportTimer);
    if (!playerReadable && reportWait > 0 && Number.isFinite(reportWait)) {
      playerReportTimer = setTimeout(() => renderPlayerFields(latestDisplayState), reportWait);
    }
    setCheck(
      'player-check',
      playerFound ? 'waiting' : 'pending',
      playerFound ? '▶' : '·',
      playerFound ? t('playerWaitingTitle') : t('playerMissingTitle'),
      playerFound ? t('playToReadTiming') : t('checkingHtml5Frames')
    );
    set('episode', episode != null ? t('episodeLabel', String(episode)) : t('episodeUnknown'));
    set('voice', displayVoice(value));
    // An empty voice is a placeholder dash; as a chip it would read as data.
    document.getElementById('voice').hidden = !displayVoice(value);
    const playerCount = Object.keys(value.players || {}).length || (player?.player === 'iframe-shell' ? 1 : null);
    const technology = player?.player
      ? [player.player, playerCount ? countLabel('playerCount', playerCount) : null].filter(Boolean).join(' · ') : '';
    document.getElementById('player-check').title = technology;
    const liveRow = document.getElementById('playback-row');
    liveRow.hidden = !playerReady;
    liveRow.title = technology;
    if (playerFound && !playerReady && technology) {
      set('player-check-detail', `${t('playToReadTiming')} · ${technology}`);
    }
    if (playerReady) {
      const voice = displayVoice(value);
      const rate = Number.isFinite(player.playbackRate) ? player.playbackRate : 1;
      const icon = document.getElementById('playback-icon');
      icon.textContent = player.watched ? '✓' : player.playing ? '▶' : '❚❚';
      icon.classList.toggle('paused', !player.watched && !player.playing);
      document.getElementById('playback-episode').textContent = episode == null ? '' : `${t('episodeLabel', String(episode))} · `;
      document.getElementById('playback-voice').textContent = voice ? `${voice} · ` : '';
      set('status', t(player.watched ? 'statusWatched' : player.playing ? 'statusWatching' : 'statusPaused'));
      document.getElementById('playback-rate').textContent = rate === 1 ? '' : ` · ×${rate}`;
    }
    renderPlaybackProgress(player);
    const hint = document.getElementById('hint');
    hint.hidden = playerReady || (playerFound && matchConfirmed);
    if (!hint.hidden) set('hint', matchConfirmed ? t('animeFoundPlayVideo') : t('catalogMatchNotConfirmed'));
  }
  playerFieldsReady = true;
  renderPlayerFields(latestDisplayState);

  if (!stored['watch-history']?.unbound) await renderResume(false, true);
  await renderAccount();
  if (stored['watch-history']?.unbound) {
    renderStats(stored['watch-history']);
    await renderResume(false, true);
  }
  void refreshAccountActivity();
  const taste = state.taste;
  const tasteAccountCurrent = Number.isInteger(currentUserId) && currentUserId > 0
    && taste?.userKey === `user:${currentUserId}`
    && Number(taste.animeId) === Number(match?.animeId);
  const tasteElement = document.getElementById('taste-match');
  const showTaste = tasteAccountCurrent && taste.status === 'ok' && Number.isFinite(taste.percent);
  tasteElement.hidden = !showTaste;
  if (showTaste) {
    const verdicts = {
      very_likely: t('verdictVeryLikely'),
      likely: t('verdictLikely'),
      mixed: t('verdictMixed'),
      unlikely: t('verdictUnlikely'),
    };
    const colors = {
      very_likely: '#4ecdc4',
      likely: '#8bc34a',
      mixed: '#ffd93d',
      unlikely: '#ff6b6b',
    };
    const percent = document.createElement('strong');
    percent.style.color = colors[taste.labelKey] || colors.mixed;
    percent.style.setProperty?.('--taste', String(Math.max(0, Math.min(100, taste.percent))));
    percent.textContent = `${taste.percent}%`;
    const verdict = document.createElement('span');
    verdict.className = 'taste-verdict';
    verdict.textContent = verdicts[taste.labelKey] || verdicts.mixed;
    const why = document.createElement('span');
    why.className = 'taste-why';
    // Opens the anime page with the compatibility breakdown already open.
    if (primaryAction.href) {
      tasteElement.href = `${primaryAction.href}${DEEP_LINK_TASTE_DETAILS}`;
      why.textContent = t('tasteWhy');
    }
    tasteElement.replaceChildren(percent, verdict, why);
  } else {
    tasteElement.replaceChildren();
    tasteElement.removeAttribute?.('href');
  }
  // «Где остановился» (KAN-2725): открыл это аниме на любом сайте → сразу видно
  // серию/позицию/озвучку. Источники по приоритету (щадим сервер):
  // 1) resume-bulk кэш (весь прогресс юзера одной картой: bulk-GET `?all=1`
  //    не чаще раза в 30 мин);
  // 2) локальная история браузера (гость/оффлайн).
  // Пока видео активно играет — строка не нужна (инфа живёт в «Прогресс») и
  // сеть не дёргаем вовсе. Кнопка «Синхронизировать» форсит bulk-GET с
  // кулдауном 60с (кейс: только что смотрел с другого устройства).
  const SYNC_COOLDOWN_MS = 60 * 1000;
  // Unknown/adopted history must never borrow a previous cycle's legacy resume.
  let watchProjection = null;
  let watchHistoryOffline = false;
  const watchCard = document.getElementById('watch-cycle-card');
  const watchFeedback = document.getElementById('watch-feedback');
  const watchActions = document.getElementById('watch-actions');
  let watchCycleRenderVersion = 0;
  async function retirePopupResumeAccount() {
    if (!Number.isSafeInteger(currentUserId)) return;
    currentUserId = null;
    syncAccountActive = false;
    watchHistoryAuthDenied = true;
    const epoch = ++accountActivityEpoch;
    accountActivityCache = null;
    watchProjection = null;
    watchHistoryOffline = false;
    watchCard.hidden = true;
    watchActions.replaceChildren();
    set('watch-completion', '');
    set('watch-current', '');
    set('watch-feedback', '');
    const syncButton = document.getElementById('resume-sync');
    syncButton.disabled = true;
    syncButton.dataset.accountAllowed = '0';
    autoMarkToggle.checked = false;
    autoMarkToggle.disabled = true;
    syncToggleUnavailable = true;
    // Keep only the generic pending question for a reload during a session check.
    hideSyncPromptView();
    const chip = document.getElementById('account-chip');
    chip.hidden = true;
    chip.title = '';
    chip.classList.remove('sync-on', 'sync-unsaved');
    set('account-chip-name', '');
    set('account-avatar', '');
    document.getElementById('account-label').replaceChildren(t('authorizationViaSite'));
    document.getElementById('account-login').hidden = false;
    document.getElementById('header-login').hidden = false;
    document.getElementById('account-warning').hidden = true;
    set('account-warning', '');
    const taste = document.getElementById('taste-match');
    taste.hidden = true;
    taste.replaceChildren();
    taste.removeAttribute?.('href');
    const status = document.getElementById('sync-status');
    status.className = 'sync-status';
    status.title = '';
    status.hidden = false;
    set('sync-status-text', t('watchSaveSignIn'));
    document.getElementById('sync-status-action').hidden = true;
    renderStats(stored['watch-history']);
    await renderResume(false, true);
    const runtime = await chrome.runtime.sendMessage({ type: 'popup-runtime-info' }).catch(() => null);
    if (accountActivityEpoch === epoch && typeof runtime?.payload?.localWriteRevision === 'string') {
      localWriteRevision = runtime.payload.localWriteRevision;
    }
  }

  async function renderWatchCycle(refresh = false, historyReadFailed = false) {
    if (!matchConfirmed || !syncAccountActive) return;
    const renderVersion = ++watchCycleRenderVersion;
    const renderEpoch = accountActivityEpoch;
    const renderRevision = localWriteRevision;
    const isCurrentContext = () => syncAccountActive && accountActivityEpoch === renderEpoch
      && localWriteRevision === renderRevision;
    const canPublish = () => renderVersion === watchCycleRenderVersion && isCurrentContext();
    watchProjection = null;
    await renderResume(false, true);
    if (!canPublish()) return;
    watchCard.hidden = false;
    for (const node of watchActions.querySelectorAll('details')) {
      if (node.watchDisclosure) {
        watchActions[node.watchDisclosure] = node.open;
      }
    }
    watchActions.replaceChildren();
    let cachedResumeProgress = null;
    try {
      const response = historyReadFailed ? { status: 503 }
        : await requestBackground('popup-watch-history', { tabId: tab?.id, refresh }).catch(() => ({ status: 0 }));
      if (!canPublish()) return;
      if (response?.payload?.error === 'history_auth_denied' || response?.payload?.error === 'write_binding_changed') {
        await retirePopupResumeAccount();
        return;
      }
      watchHistoryOffline = response?.status === 503 || response?.status === 0;
      if (watchHistoryOffline) cachedResumeProgress = response?.payload?.cachedResumeProgress;
      if (!response?.ok || !response.payload?.snapshot) throw new Error('history_unavailable');
      watchProjection = response.payload;
      const snapshot = watchProjection.snapshot;
      const origins = [...(snapshot.origins || []), ...(snapshot.selected_origin ? [snapshot.selected_origin] : [])];
      const currentOrigin = origins.find((origin) => origin.state?.current?.cycle_id === snapshot.foreground?.cycle_id);
      const count = snapshot.totals?.completed;
      const completed = Number.isSafeInteger(count) && count > 0;
      const watchlistCompleted = snapshot.watchlist_completed ?? snapshot.previously_completed;
      const completion = watchlistCompleted === true || completed ? t('watchPreviouslyCompleted') : '';
      set('watch-completion', completion);
      const current = currentOrigin?.state?.current;
      const parts = [];
      if (snapshot.readiness !== 'ready') {
        if (!watchProjection.pending && watchProjection.actions?.some(action => action.command === 'reconcile')) {
          parts.push(t('watchReconciliation'));
        }
      }
      else if (current) {
        const otherTitle = currentOrigin.anime_id !== snapshot.requested_anime_id;
        if (current.kind === 'rewatching' || otherTitle) {
          if (current.kind === 'rewatching') {
            // Number repeats from recorded completions. A legacy completion
            // marker alone is insufficient to assign a number.
            parts.push(completed && !otherTitle
              ? t('watchRewatchingNumber', String(count + 1))
              : t('watchRewatching'));
          } else {
            parts.push(t('statusWatching'));
          }
          if (otherTitle) parts.push(t('watchOtherTitle'));
        }
      } else {
        const paused = origins.filter((origin) => origin.state?.current?.status === 'paused');
        const seenPaused = new Set();
        for (const origin of paused) {
          const cycle = origin.state.current;
          if (seenPaused.has(cycle.cycle_id)) continue;
          seenPaused.add(cycle.cycle_id);
          parts.push(t('watchPaused'));
        }
      }
      set('watch-current', parts.join(' · '));
      watchFeedback.textContent = '';
      const run = async (type, input) => {
        for (const button of watchActions.querySelectorAll('button')) button.disabled = true;
        pauseSessionStateReload = true;
        watchFeedback.textContent = t('syncUpdating');
        watchProjection = null;
        await renderResume(false);
        let failed = false;
        try {
          const result = await requestBackground(type, input);
          if (!result?.ok) throw new Error('command_unresolved');
          watchFeedback.textContent = '';
        } catch { failed = true; }
        finally {
          await renderWatchCycle();
          await renderResume(false);
          if (failed && isCurrentContext() && !watchProjection?.pending) {
            watchFeedback.textContent = [watchFeedback.textContent, t('watchActionFailed')].filter(Boolean).join(' · ');
            watchCard.hidden = false;
          }
          pauseSessionStateReload = false;
        }
      };
      if (!watchProjection.pending) {
        if (watchProjection.repairComplete === false) watchFeedback.textContent = t('watchChoicesIncomplete');
        for (const action of watchProjection.actions || []) {
          if (action.command !== 'reconcile') continue;
          const selected = new Map();
          const groups = action.groups || [];
          const hint = document.createElement('p');
          hint.className = 'watch-choice-hint';
          hint.textContent = t('watchChoicesHint');
          watchActions.append(hint);
          const apply = document.createElement('button');
          apply.type = 'button';
          apply.textContent = t('watchAction_reconcile');
          apply.disabled = groups.length > 0;
          groups.forEach((group, index) => {
            const fieldset = document.createElement('fieldset');
            fieldset.className = 'watch-choice-group';
            const legend = document.createElement('legend');
            legend.textContent = group.catalog?.title_ru || group.catalog?.title
              || group.catalog?.title_en || t('watchChoiceGroup', String(index + 1));
            fieldset.append(legend);
            for (const [optionIndex, option] of group.options.entries()) {
              const label = document.createElement('label');
              const radio = document.createElement('input');
              radio.type = 'radio';
              radio.name = `watch-choice-${index}`;
              radio.value = option.cycleId;
              radio.checked = false;
              const detail = document.createElement('span');
              detail.textContent = [t(option.kind === 'rewatching' ? 'watchRewatching' : 'statusWatching'),
                t('watchChoiceOption', String(optionIndex + 1)),
                t('watchTrackedCycle', String(option.ordinal)),
                ...(option.episode == null ? [] : [t('episodeLabel', String(option.episode))])].join(' · ');
              radio.addEventListener('change', () => {
                if (!radio.checked) return;
                selected.set(index, option.cycleId);
                apply.disabled = selected.size !== groups.length;
              });
              label.append(radio);
              label.append(detail);
              fieldset.append(label);
              const identity = document.createElement('details');
              identity.watchDisclosure = `choice:${option.cycleId}`;
              identity.open = !!watchActions[identity.watchDisclosure];
              const identitySummary = document.createElement('summary');
              identitySummary.textContent = t('watchChoiceDetails', String(optionIndex + 1));
              const identityText = document.createElement('p');
              identityText.textContent = [t('watchOriginalTarget', String(option.animeId)),
                t('watchHistoryIdentity', String(option.historyId))].join(' · ');
              identity.append(identitySummary); identity.append(identityText);
              fieldset.append(identity);
            }
            watchActions.append(fieldset);
          });
          apply.addEventListener('click', () => {
            if (apply.disabled || selected.size !== groups.length) return;
            return run('popup-watch-command', { capabilityId: action.capabilityId,
              choiceCycleIds: groups.map((_, index) => selected.get(index)) });
          });
          watchActions.append(apply);
        }
      }
      if (!completion && parts.length === 0 && !watchFeedback.textContent && watchActions.children.length === 0) {
        watchCard.hidden = true;
      }
    } catch {
      if (!canPublish()) return;
      watchProjection = cachedResumeProgress ? { cachedResumeProgress } : null;
      clearResume();
      watchCard.hidden = true;
      set('watch-completion', '');
      set('watch-current', '');
      if (watchHistoryOffline) await renderResume(false);
    }
  }
  let syncMarkRenderVersion = 0;
  async function renderSyncMark() {
    const version = ++syncMarkRenderVersion;
    const chip = document.getElementById('account-chip');
    const status = document.getElementById('sync-status');
    const accountEpoch = accountActivityEpoch;
    const result = syncAccountActive && matchConfirmed
      ? await requestBackground('popup-watch-save-status', {
        tabId: tab?.id, animeId: Number(match.animeId), expectedUserId: currentUserId,
      }).catch(() => null) : null;
    if (version !== syncMarkRenderVersion || accountEpoch !== accountActivityEpoch) return;
    const unsaved = syncAccountActive && result?.unsaved === true;
    const tooltip = unsaved ? t('syncSomeViewsUnsaved') : '';
    chip.classList.toggle('sync-unsaved', unsaved);
    if (syncAccountActive) chip.title = tooltip || t('syncStatusOn');
    status.title = tooltip;
    status.classList.toggle('sync-unsaved', unsaved);
  }
  chrome.storage.onChanged.addListener((changes, area) => {
    if ((area === 'local' && (changes['watch-recovery-v1'] || changes['watch-command-pending-v1'] || changes['watch-parked-v1']
      || changes['auto-mark'] || changes['sync-account']))
      || (area === 'session' && changes['popup-session-info-v1'])) {
      renderSyncMark();
    }
    const snapshotChange = changes[`popup-history:${currentUserId}:${match?.animeId}`];
    if (area === 'local' && snapshotChange?.oldValue && snapshotChange.newValue?.snapshot?.readiness === 'ready'
      && Date.now() - snapshotChange.oldValue.fetchedAt >= 24 * 60 * 60_000 && syncAccountActive) {
      renderWatchCycle().then(() => renderResume(false)).catch(() => {});
    }
    if (area === 'local' && changes['watch-command-pending-v1']?.oldValue
      && changes['watch-command-pending-v1'].newValue === undefined && syncAccountActive) {
      renderWatchCycle().then(() => renderResume(false)).catch(() => {});
    }
  });
  renderSyncMark();
  renderWatchCycle().then(() => renderResume(false)).catch(() => {});

  async function loadResumeBulk(force) {
    const empty = () => ({ userId: null, byAnime: {}, fetchedAt: 0 });
    if (!syncAccountActive || !Number.isInteger(currentUserId)) {
      return empty();
    }
    const requestedUserId = currentUserId;
    const requestedRevision = localWriteRevision;
    const requestedEpoch = accountActivityEpoch;
    const stillCurrent = () => syncAccountActive && currentUserId === requestedUserId
      && localWriteRevision === requestedRevision && accountActivityEpoch === requestedEpoch;
    try {
      // The worker owns cache admission and validated offline fallback too.
      const response = await requestBackground('popup-progress-all', {
        expectedUserId: requestedUserId,
        force: force === true,
      });
      if (!stillCurrent()) return empty();
      if (response?.ok) {
        const payload = response.payload;
        const bulk = { userId: requestedUserId, byAnime: payload?.progress_all || {},
          fetchedAt: Number.isFinite(payload?.fetchedAt) ? payload.fetchedAt : Date.now() };
        if (syncAccountActive && bulk.userId === currentUserId) {
          accountActivityCache = bulk;
          renderStats(stored['watch-history'], bulk, currentUserId);
        }
        return bulk;
      }
    } catch { /* A closed worker port is not validated permission to use its old cache. */ }
    if (stillCurrent()) {
      accountActivityCache = null;
      renderStats(stored['watch-history']);
    }
    return empty();
  }

  async function renderResume(force, localOnly = false) {
    clearResume();
    if (!animeFound) return;
    const confirmedAnimeId = match?.status === 'ok'
      ? (typeof match.animeId === 'number' || typeof match.animeId === 'string' ? Number(match.animeId) : NaN)
      : null;
    if (confirmedAnimeId !== null && (!Number.isSafeInteger(confirmedAnimeId) || confirmedAnimeId < 1)) return;
    const fmtWhen = (ts) => {
      if (!Number.isFinite(ts)) return null;
      const startOfDay = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
      const days = Math.round((startOfDay(new Date()) - startOfDay(new Date(ts))) / 86400000);
      if (days <= 0) return t('todayLower');
      if (days === 1) return t('yesterday');
      if (days < 7) return t('daysAgo', String(days));
      return new Date(ts).toLocaleDateString(dateLocale);
    };
    let resume = null;
    let lastLaunch = null;
    let cycleReason = null;
    // While the video plays, preserve where the user stopped before this visit.
    const playing = player?.playing === true;
    const atOpen = state.resumeAtOpen;
    if (playing) {
      if (atOpen && atOpen.navigationToken === state.navigationToken
        && (confirmedAnimeId !== null || atOpen.localOwner)
        && (!atOpen.localOwner || (state.localSourceKey && atOpen.localSourceKey === state.localSourceKey
          && atOpen.localOwner === (currentUserId ? 'user:' + currentUserId : anonymousOwner)))
        && atOpen.animeId === confirmedAnimeId && atOpen.position > 0
        && (atOpen.userId == null || (syncAccountActive && atOpen.userId === currentUserId))) {
        resume = { episode: atOpen.episode, position: atOpen.position, voice: atOpen.voice, at: atOpen.at ?? NaN };
        lastLaunch = atOpen.lastLaunch;
      }
      if (!localOnly && syncAccountActive && !watchHistoryOffline && !watchProjection?.pending
        && watchProjection?.snapshot?.user_id === currentUserId) {
        const completed = AniRekoActivity.completedResume(watchProjection.snapshot, confirmedAnimeId);
        if (completed && completed.at > (resume?.at || 0)) resume = completed;
      }
    }
    if (!playing || ((localOnly || watchHistoryAuthDenied) && !syncAccountActive && !resume)) {
      const projection = !localOnly && syncAccountActive && !watchHistoryOffline ? watchProjection : null;
      let progress = !localOnly && syncAccountActive ? watchProjection?.cachedResumeProgress : null;
      if (confirmedAnimeId !== null && projection?.snapshot?.history_adopted === false) {
        const bulk = await loadResumeBulk(force);
        // A Start/adoption read can finish while the older bulk read awaits.
        if (projection !== watchProjection) return renderResume(false);
        progress = bulk.byAnime?.[confirmedAnimeId];
      }
      ({ point: resume, lastLaunch, cycleReason } = AniRekoActivity.resolveResume({
        projection, userId: currentUserId, animeId: confirmedAnimeId, progress,
        records: AniRekoActivity.resumeRecords(stored['watch-history'], confirmedAnimeId, recognition.title,
          state.localSourceKey, currentUserId ? 'user:' + currentUserId : anonymousOwner),
      }));
    }
    const launchAt = lastLaunch?.lastWatchedAt ?? lastLaunch?.at;
    if (Number.isFinite(launchAt) && (!resume || launchAt > resume.at)) {
      const episode = lastLaunch.episode == null ? null : t('episodeLabel', String(lastLaunch.episode));
      document.getElementById('last-launch-position').textContent = [episode, clockTime(lastLaunch.position)].filter(Boolean).join(' · ');
      document.getElementById('last-launch-meta').textContent = [lastLaunch.voice, fmtWhen(launchAt)].filter(Boolean).join(' · ');
      displayedLaunch = lastLaunch;
    }
    if (!resume) {
      updateResumeVisibility(displayPlayer(latestDisplayState));
      return;
    }
    const parts = [];
    if (resume.episode != null) parts.push(t('episodeLabel', String(resume.episode)));
    parts.push(clockTime(resume.position));
    const metadata = [];
    if (resume.voice) metadata.push(resume.voice);
    const when = fmtWhen(resume.at);
    if (when) metadata.push(resume.cycle ? t('resumeCycleUpdated', when) : when);
    if (!localOnly && resume.source === 'browser' && syncAccountActive
      && (watchHistoryOffline || (cycleReason && watchProjection?.snapshot?.history_adopted !== false))) {
      metadata.push(t('resumeLocalOnly'));
    }
    document.getElementById('resume-label').hidden = false;
    const resumeElement = document.getElementById('resume');
    resumeElement.hidden = false;
    resumeElement.textContent = parts.join(' · ');
    if (metadata.length) {
      const detail = document.createElement('span');
      detail.className = 'resume-meta';
      detail.textContent = metadata.join(' · ');
      resumeElement.append(' ', detail);
    }
    displayedResume = resume;
    updateResumeVisibility(displayPlayer(latestDisplayState));
  }
  if (!syncAccountActive) renderResume(false);

  (async function bindSyncButton() {
    const syncButton = document.getElementById('resume-sync');
    syncButton.dataset.accountAllowed = syncAccountActive ? '1' : '0';
    const cooldownKey = `popup-sync-at:${currentUserId}:${match?.animeId}`;
    const cooldown = await chrome.storage.local.get([cooldownKey, 'resume-sync-at']);
    const lastAt = cooldown[cooldownKey] ?? cooldown['resume-sync-at'] ?? 0;
    const remaining = SYNC_COOLDOWN_MS - (Date.now() - lastAt);
    syncButton.disabled = !syncAccountActive || remaining > 0;
    if (remaining > 0) {
      syncButton.disabled = true;
      syncButton.title = t('syncRecently', String(Math.ceil(remaining / 1000)));
      setTimeout(() => {
        syncButton.disabled = syncButton.dataset.accountAllowed !== '1';
        syncButton.title = '';
      }, remaining);
    }
    syncButton.addEventListener('click', async () => {
      if (syncButton.disabled) return;
      pauseSessionStateReload = true;
      syncButton.disabled = true;
      syncButton.textContent = t('syncUpdating');
      const startedAt = Date.now();
      watchProjection = null;
      await renderResume(false);
      const resumeSessionReload = () => setTimeout(() => { pauseSessionStateReload = false; }, 500);
      let refreshLegacyBulk = false;
      let historyRefreshed = false;
      let historyReadFailed = false;
      let refreshOnly = false;
      try {
        if (matchConfirmed) {
          await updatePreferences('mark-resume-sync', { expectedUserId: currentUserId, animeId: Number(match.animeId) }).catch(() => {});
        }
        let currentResponse = await requestBackground('popup-sync-current', {
          tabId: tab?.id,
          expectedUserId: currentUserId,
        });
        if (currentResponse?.payload?.localWriteRevision) localWriteRevision = currentResponse.payload.localWriteRevision;
        historyRefreshed = currentResponse?.payload?.historyRefreshed === true;
        historyReadFailed = currentResponse?.payload?.historyReadFailed === true;
        const legacyImport = currentResponse?.payload?.legacyImport;
        refreshLegacyBulk = legacyImport?.imported === true;
        if (!currentResponse?.ok) {
          syncButton.textContent = currentResponse?.payload?.error === 'anime_match_required'
            ? t('chooseAnimeBeforeSync')
            : currentResponse?.payload?.error === 'account_changed' ? t('watchSaveAccountChanged')
              : currentResponse?.payload?.error === 'conflict' ? t('watchSaveConflict') : t('syncFailed');
          return;
        }
        if (currentResponse.payload?.confirmationRequired === true) {
          const accepted = confirm(t('confirmLegacyHistorySync', [
            currentResponse.payload.animeTitle || match?.title || recognition?.title || '',
          ]));
          if (!accepted) {
            syncButton.textContent = t(legacyImport?.failed === true ? 'syncFailed' : 'syncButton');
            return;
          }
          currentResponse = await requestBackground('popup-sync-current', {
            tabId: tab?.id,
            expectedUserId: currentUserId,
            confirmLegacyHistory: true,
          });
          if (currentResponse?.payload?.localWriteRevision) localWriteRevision = currentResponse.payload.localWriteRevision;
          historyRefreshed ||= currentResponse?.payload?.historyRefreshed === true;
          historyReadFailed ||= currentResponse?.payload?.historyReadFailed === true;
          if (!currentResponse?.ok) {
            syncButton.textContent = t('syncFailed');
            return;
          }
        }
        const wroteData = legacyImport?.imported === true || currentResponse.payload?.progressSynced === true
          || currentResponse.payload?.statusSynced === true;
        if (legacyImport?.failed === true || currentResponse.payload?.writeFailed === true) {
          syncButton.textContent = t('syncFailed');
          return;
        }
        if (!wroteData) {
          refreshOnly = true;
          syncButton.textContent = t('syncNothingToSend');
          return;
        }
        refreshLegacyBulk = true;
        syncButton.textContent = t('syncUpdated');
      } catch {
        syncButton.textContent = t('syncFailed');
        return;
      } finally {
        try {
          // Every terminal command result needs a fresh fenced projection, including no-op/cancel/error.
          await renderWatchCycle(!historyRefreshed, historyReadFailed);
          if (refreshLegacyBulk && watchProjection?.snapshot?.history_adopted === false) await loadResumeBulk(true);
          await renderResume(false);
          if (refreshOnly) syncButton.textContent = t(watchProjection ? 'syncUpdated' : 'syncFailed');
        } catch { /* Read failures keep resume cleared without changing the command outcome. */ }
        resumeSessionReload();
        setTimeout(() => { syncButton.textContent = t('syncButton'); }, 2500);
        setTimeout(() => {
          syncButton.disabled = syncButton.dataset.accountAllowed !== '1';
        }, Math.max(0, startedAt + SYNC_COOLDOWN_MS - Date.now()));
      }
    });
  })();
})();
