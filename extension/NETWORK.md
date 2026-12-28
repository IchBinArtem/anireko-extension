# Network boundary

Production requests to the site are built by `lib/api-client.js` from the immutable `https://anireko.com` base and an action allowlist. Usage statistics go to `https://metrics.ponomarevapps.com` from `lib/usage-stats.js`. Content scripts and the popup have no direct `fetch` egress. User-writable storage cannot redirect the API.

Popup renders the validated current document's local title/player/progress and
browser activity before waiting for account/history reads. Popup reads reuse a
successful session check for up to ten minutes, including across worker suspension.
Only the account ID and display name are saved in browser session storage.
Playback and its journal share a session check for up to 60 seconds. Explicit Sync
and rebind refresh it. The API still checks the bound user on every write.
A rejected account or conflict response expires cached authorization.
The account/title history snapshot is kept in local storage
for popup rendering. Missing snapshots load asynchronously, and snapshots at
least 24 hours old refresh in the background. The journal's authoritative history
read after a write also updates the saved popup snapshot. Playback can reuse
that same snapshot for up to 24 hours within the existing account and document
guards. With account sync on, a confirmed title without a fresh snapshot causes one
history GET per opened page, and one more if the account or extension settings change there. It decides whether the toolbar icon and the page
hint show the green "finished" state, and fills the same
snapshot that the popup and playback reuse. A sign-out made outside the extension is
noticed at the next session check. The command receipt is historical, so it cannot replace the readback.
Account, history and resume render in order. When a navigation interrupts the
refresh after an acknowledged progress POST, the popup can finish the
account-bound history GET described below. Unknown adopted history still suppresses resume.
Adopted resume reads the existing account/anime-bound current-cycle projection:
the exact active foreground, or one paused origin after a complete, count-consistent
origin enumeration. Conflicts, pending commands and unknown history hide it.
The optional exact matching historical row provides cycle update time, explicitly
labelled as such; missing historical pagination does not hide current position.
Cycle actions and every terminal manual Sync result (including no-op, cancellation
and error) refresh the same history projection; failed reads keep resume cleared.
the old projection is cleared before a command or read. No startup POST or
cross-extension-ID migration is introduced.

| Action | Data sent | Condition |
|---|---|---|
| Catalog match | Cleaned current anime title, up to four adjacent alternative titles, or a manual catalog-search query | After first-run disclosure, when Chrome allows AniReko on a page that looks like anime; manual search requires an explicit popup action |
| Taste match | AniReko anime ID | Signed-in user on a recognized title |
| Account check | AniReko session cookie | Popup on a recognized anime page / account-bound sync and progress-read checks |
| Finished-title check on the icon | Anime ID, expected bound user ID | Account sync on + confirmed title without a saved snapshot from the last 24 hours |
| List marks | Expected bound user ID and AniReko session cookie | Accepted consent, account sync and list marks enabled, a matching AniReko session, and an open third-party page requesting marks |
| Status sync | Anime ID, status, expected bound user ID | Explicit account sync + trusted top origin |
| Progress sync | Anime ID, episode, position, duration, voice, expected bound user ID | Explicit account sync + trusted top origin |
| Unsupported-player diagnostic | Hostname and compact structural probe, sent to the AniReko site | Detailed statistics on, including a choice made in an earlier version |
| Launch and day counters | Event (launch, new or returning day), extension version, whether detailed statistics are on | AniReko is turned on, including in an earlier version. They continue when detailed statistics are off |
| Detailed statistics | Totals of recognized pages and started players for an earlier day; a short list of the extension's own events with a random session ID; the site name when its player was not found | Detailed statistics turned on with “Включить AniReko” on the new start screen or in settings. The event list also needs the permission of the collector |
| Problem report | Page address and title, recognized title, episode and catalog ID, player frame addresses, structural probe, extension and browser version | Explicit click on “Сообщить: аниме не найдено” or “Сообщить: плеер не найден” |

Outside a problem report, third-party URLs, paths, queries and iframe URLs are not sent to AniReko. Full page text and video content are never sent.
List titles are matched by exact normalized key inside the extension. Every alias in a slash-separated title must match the same anime. The local setting check does not access the network. Only eligible list cards near the viewport can trigger a session or marks request. The service worker replies with marks for submitted candidates only. A positive snapshot expires 30 minutes after the original marks request started. Cached replies keep that absolute deadline. The page clears expired marks even while revalidation is pending and checks the deadline again when it becomes visible. The marks endpoint receives the expected account ID and session cookie. A denial clears the marks independently of the popup's account state. A 404 pauses requests for 24 hours, after which an eligible visible list can retry. For an unchanged list the minute revalidation sends one candidate to the worker. The remaining candidates are looked up again when the worker's snapshot changes. Marks are positioned over free space alongside rendered titles in one closed, document-anchored shadow overlay. The page can detect the overlay, while individual marks, their labels and episode numbers stay inside it. A mark is omitted if that row has no verified free space or the page has a transformed root.
`lib/page-report.js` builds the report from trusted tab state. It removes the fragment, the login and the values of query keys that look like secrets; the site repeats this. A page is reported once per kind in a browser session. Catalog search sends only the bounded current-title strings above. Search and diagnostic requests omit credentials; account-scoped actions use the AniReko cookie.
Alternative titles come only from the plain direct LI text of the list immediately
adjacent to a unique current H1 in its title block. Linked/nested items, comments
and recommendations are excluded. Only an unresolved primary title triggers this
bounded fallback; manual bindings and exact primary matches need no alias requests.
All planned responses must complete and exact evidence must converge to one catalog
ID, preserving the original numeric/season restrictions. The query tuple is cached
and deduplicated, including Unicode; unchanged rescans/media ticks do not search.
Late insertion, removal or ambiguous title blocks replace the same-document tuple.
The local watch-history candidate wires the service worker and popup to fixed
`history-read`, `history-initialize`, `history-command`, `history-select` and
`history-settle` actions; local source wiring does not prove installed/Store/public
server availability. Reads carry strict integer
anime/account IDs; writes additionally carry immutable command/history/cycle identities
and exact state expectations. POST uses JSON and `X-Anireko-Watch-History: 1`, not a
client-supplied credential. Inputs reject unknown fields/coercion; POST bodies are bounded
at 64 KiB without truncating selection choices. GET cannot initialize a history.
`lib/usage-stats.js` counts launches and days and keeps the extension's own recent events in
browser-session storage. It sends them after a failure, a manual choice or a report, or for a random share of sessions.
There is no permanent ID, page address, title, text or account in them. Turning statistics off clears
the stored events and totals and aborts a request in progress. The code is part of the package; the
collector's answer only turns the history on or off and sets the random share. The address is
`statsBase` in `lib/runtime-config.js`; without it nothing is collected or sent.
Automatic diagnostics contain no anime ID or title; the backend also discards those legacy fields from older clients.
The `watch-command-journal` stores at most one unresolved immutable
history command globally (70,000 UTF-8 bytes maximum), without source URLs or cookies.
Admission uses the actual wire validator synchronously; persistence precedes delivery.
Retry preserves UUID/body/CAS and runs on later playback or popup events with persisted backoff.
New Complete admission retains strict, separately domain-separated SHA-256 proofs
of its original native media and top document/navigation context in
the immutable local journal binding. The hash is not a wire field, request hash,
credential, or playback sample. Original Retry may restore only that saved binding;
missing legacy provenance is not backfilled from the current/replacement player.
An acknowledged historical receipt does not release the slot until a fresh authorized
history read succeeds. A popup for the same account and title can finish acknowledged
playback progress after a reload via GET alone, using the command's persisted backoff
and honoring Retry-After. Explicit settlement sends the original immutable intent with
`operation=settle`; a separate `X-Anireko-Watch-Expected-User` header binds the current
authenticated account, without rewriting the original owner expectation. Only an exact
typed outcome/hash proof is persisted before the fresh original-root GET can release
pending. Another login alone receives no old title/intent descriptor; transferred
ownership is checked server-side. Unknown/corrupt receipts remain unresolved. Settlement
and Retry never start automatically on restart or login change.
With account sync enabled, two current natural non-seeking native media observations
may initialize/start tracking, or resume the sole matching paused origin after play.
They must share account/mapping/document/player scope; complete origin pagination and
an empty foreground are required. The existing durable command journal and server
state expectations remain authoritative. A Start never increments completed totals.
A local terminal barrier (`watch-terminal-barriers-v1`, at most 500 account/title
scopes) is persisted before Complete delivery, including retry. It stores
episode/duration and a SHA-256 native-media lineage, not source URLs. Backward seek
cannot unlock the barrier; a series opening on an earlier episode or an opening
after the original native terminal media ended is required. For movies/single episodes,
a known different top document/navigation context may also qualify, but only jointly
with fresh scoped native Play and two naturally advancing non-seeking opening observations.
Opening/reloading alone, Play without advance, and replacement media in the same
top context cannot qualify. Actual playback (including autoplay) means Started,
not deliberate intent or Completed; previous completion totals remain unchanged.
Legacy context is unknown and is never backfilled from current media. Ambiguous restart/end
evidence fails closed. Neither local barrier data nor lineage hashes are uploaded.
For multi-episode finished TV, the same final episode ending is not a whole-anime
restart: a strictly earlier episode is required. Existing unique paused cycles
resume without the new-Start opening gate. At full barrier capacity,
an unrecorded title cannot automatically initialize/start, including after restart;
no entry is evicted and existing cycle controls remain available.
An explicit Cancel suppresses a new automatic cycle in the same live document
until a newly observed play action; continued timeupdates do not undo Cancel.
The stop is written to trusted session storage before Cancel POST, surviving
service-worker restart, scoped to account/title/tab and native document. Closing
a tab removes only its own stops. A retry lacking the original live document conservatively
requires a new play for that account/title. This guard is local, never uploaded.
Original retry/settlement revokes pre-command cycle capabilities; its receipt is
not publication of current-document state, which requires an explicit fresh read.
Ordinary playback checkpoints update local watch history without posting a playhead
on a timer. Crossing the watched threshold, pause, native media end, page exit,
player replacement and tab close can flush a verified position. If the cycle
binding is unavailable at the watched transition, the next verified observation
of the same player and episode can flush it after the binding is ready.
Consecutive boundaries at the same saved position share
one upload. Automatic start, resume and completion retain their own evidence checks.
The resume point requires a positive rounded position and either 60 seconds
of observed playback or 60 seconds of forward movement within one native
episode/media session. Short launches still update browser history and activity.
The popup and page hint can show that launch below the established resume point.
An AniSSS Kodik episode relay contributes episode metadata only to its matching
iframe chain. Video detection and playback evidence still come from the media
detector in the visible frame.
Pending commands retry their exact original UUID/body/CAS on eligible playback or popup
events after a persisted delay, with exponential backoff from five minutes to six hours
and the server's longer Retry-After. A fresh authorized matching account is required; unknown outcomes remain
in the journal. While a progress command is pending, the latest verified position in its
document and cycle replaces the deferred position on disk. Recovery confirms the
predecessor and checks the current cycle version before sending the deferred position.
A 400 or 403 stops automatic retries of that command. A verified episode change
in its original document, or an explicit retry or Sync for that account and title,
can try the immutable command again.
A completion waiting for recovery keeps priority. Previously acknowledged results
use a fresh read, not another command.
Day detail snapshots remain in local
watch-history storage only: up to 32 observed identity/episode/voice tuples per day,
with bounded title/voice, same accepted watched delta and latest observed endpoint.
Legacy and overflow days remain explicitly incomplete; no URL or day details are sent.
After general consent, the optional player-diagnostics flag can also be changed
directly below account synchronization. The first screen turns it on together with
recognition; people from earlier versions see that screen once and keep their old choice
until they answer. It does not require an account. The existing guarded local-control writer changes only diagnostics in
the existing consent object, retaining acceptedAt/version and sync/history data;
it refuses missing/declined/unsupported general consent. It never silently accepts
general consent. A successful edit reloads the popup only, not the media page, and
does not itself submit or replay a report. Deferred sends recheck the live consent
and write binding immediately before network admission; disabled/stale callbacks
do not reschedule. A request already dispatched before withdrawal may finish.
RPC errors read authoritative local state without a write retry or invented OFF
state; unknown reads are disabled/indeterminate. No new endpoint/data type/permission.

The calendar reuses the existing progress-all download and account-bound resume-bulk
cache. At most500 latest mutable bookmarks are accepted, with a2MiB streamed JSON
limit and bounded optional catalog titles. Neutral account markers mean only that
progress was saved at the returned timestamp, not that the user watched on that day.
They never add local watched seconds/episode totals or overwrite local day snapshots;
successive snapshots replace markers rather than accumulating invented history.
Calendar demand freshness is24h, ordinary resume remains30min, and all manual/automatic
bulk readers share a60s dispatch floor, single-flight and persisted pre-network
admission. Failed/malformed responses wait at least15min; longer bounded Retry-After
is honored. No background timer/alarm, receipt scan, per-title download or new upload
is introduced. Own accepted writes update this same cache and fence late bulk reads.
401/409 never publish cached account records. Opt-out/account/consent/clear changes
hide remote data; explicit delete-all removes the cache and its attempt metadata.
Client cooldown is not server abuse protection: the local backend candidate enforces
the existing progress GET class and fail-closes limiter errors independently of global
off/shadow modes, before DB work. Source tests are not an installed/live enforcement claim.

History caches and asynchronous controller publication are generation-fenced.
After an accepted mutation and fresh receipt read, every pre-command snapshot is
retired, including a GET started while the command was reserved.
Scoped play evidence survives metadata/rate events until natural advance, but is
revoked by pause, seek, ended, account/mapping or native document/player change.
Account/navigation invalidation fences callbacks; the service worker fences legacy
status/progress writers while the history namespace owns the mutation. Complete related
cycle choices require explicit selection without defaults; incomplete pagination cannot
authorize POST. Local Chromium reload/lost-ACK fixtures are evidence only for their
loopback environment, not installed or real browser-to-backend acceptance.
When automatic catalog matching is not unique, the selected catalog ID and metadata are stored locally against the normalized recognized title. The binding contains no source URL or hostname and is revalidated through catalog search before it can authorize sync.
An explicit season with an empty initial result may use one base-title search, followed by one catalog-alias search. Automatic selection requires a unique exact alias for the requested season that is also present among the base-title candidates; the first season is never selected merely because its base title matches.
Recognition arrivals are fenced before asynchronous consent reads by the native top-document ID, detector token and exact page URL. A fresh page-observed receipt permits navigation even when its consent read finishes later; an old native document cannot revoke the new mapping. Popup/session recovery and publication cannot admit a tuple already superseded by a live recognition receipt. Same-native-document SPA changes remain supported. These receipts are volatile/local and are cleared with their tab; no new endpoint, timer or upload is introduced.

### Older local progress

The existing Sync button also backfills eligible local resume positions for the
bound account. The extension checks freshness with the API and applies eligible
rows in the same action. After a completed pass, it records which titles were
checked locally so subsequent clicks do not repeat the backfill. Server-side
freshness and status protections still apply. This path requires migration 163.
