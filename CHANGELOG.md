# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html) where applicable.

---

## [Unreleased]

### Fixed

- **MQTT reconnect backoff was reset on every TCP/WS connect, so a session
  Facebook accepts but never delivers on (e.g. a checkpointed account) turned
  into a connect storm** (`src/api/socket/core/connectMqtt.js`): the `connect`
  handler cleared `ctx._reconnectAttempts`, so the exponential backoff never
  grew past its base (~2 s + jitter) and the listener cycled every
  `T_MS_WAIT_TIMEOUT_MS`. A real log showed 22 reconnects in 4 minutes, each one
  a fresh WebSocket handshake from an already-flagged account — exactly the
  signal that deepens a block. The counter is now reset only when the session
  is proven usable, i.e. when `/t_ms` actually arrives (`tmsWait`), so a
  connect-only session keeps backing off up to 60 s.

### Added

- **Real-time request/response capture** (`src/utils/request/capture.js`, wired
  into `src/utils/request/methods.js`, `src/utils/nexca-utils.js`,
  `src/api/socket/core/connectMqtt.js`, `src/api/socket/core/getSeqID.js`): every
  outbound request and every response is written as one JSON line to
  `fca-capture.log` (size-capped, rotates to `.1`). Each request line records
  which browser bootloader fields it carried (`lsd`, `__spin_r`, `__spin_t`,
  `__rev`, `__hsi`, `__dyn`, `__csr`, `__s`, `__comet_req`, `__ccg`), so a
  regression that drops them is visible immediately instead of inferred later.
  Response lines record checkpoint/login/consent/two-factor markers and any
  `checkpoint` redirect, and MQTT connect/error and definitive auth-failure
  events are recorded too — the exact request that preceded a logout is on disk
  rather than lost in a console ring buffer. Cookie values are never logged
  (names only). A compact `[ CAPTURE ]` line is mirrored to stdout so a control
  panel tailing stdout shows it live. Environment: `FCA_CAPTURE=0` disables,
  `FCA_CAPTURE_FULL=1` also dumps bodies and a response snippet,
  `FCA_CAPTURE_FILE` / `FCA_CAPTURE_MAX_BYTES` / `FCA_CAPTURE_STREAM` tune it.

## [1.3.4] - 2026-11-14

### Fixed

- **The "We suspect automated behaviour" dismissal was a no-op, so the warning
  was never actually cleared and escalated into checkpoint 282 / suspension**
  (`src/utils/loginParser/scrapingWarning.js`, used by
  `src/utils/loginParser/parseAndCheckLogin.js` and
  `src/api/action/dismissScrapingWarning.js`): the `FBScrapingWarningMutation`
  was sent with `fb_dtsg` only, but the mutation requires the full token set —
  `fb_dtsg` **and** `jazoest` **and** `lsd`. With tokens missing the mutation
  was rejected, the warning stayed on the account, and every later request
  tripped it again until Facebook raised a real checkpoint. The dismissal now
  resolves all three tokens (from the response body, from `ctx`, or by fetching
  the home page) and only sends the mutation once they are available, matching
  the token set the login path already uses.

- **Checkpoint 282 / 956 were retried in a tight loop, hammering Facebook and
  deepening the block** (`src/api/socket/core/getSeqID.js`): the "definitive
  session invalidation" check only matched `checkpoint/block`, so a real
  checkpoint (`checkpoint_282`, `checkpoint_956`) fell through to the
  "transient, will retry via reconnect" branch. The MQTT `autoReconnect`
  wrapper then re-ran `getSeqID` every `reconnectDelayMs`, producing hundreds of
  `getSeqID` requests against an already-flagged account — the exact traffic
  pattern that turns a verification checkpoint into a suspension. Any
  `checkpoint`-shaped error (other than the soft, dismissible
  `checkpoint_scraping_warning`) is now treated as terminal: the listener stops
  cleanly and surfaces `checkpoint` to the host instead of retrying. The host is
  expected to stop rather than restart until the account is verified.

- **Every request was missing the fields a real Facebook web client always
  sends, which is what lets Facebook fingerprint the session as a bot and force
  a logout** (`src/utils/request/defaults.js`, `src/utils/nexca-utils.js`): the
  request builder sent only `av`, `__user`, `__req`, `__rev`, `__a`, `fb_dtsg`
  and `jazoest`. A browser's bootloader also sends `lsd`, `__spin_r`, `__spin_t`,
  `__hsi`, `__dyn`, `__csr`, `__s`, `__comet_req` and `__ccg` on every GraphQL /
  ajax call. A request without them is a stable, trivially detectable tell.
  `src/utils/loginParser/extractDtsg.js` now extracts those fields (raw and
  JSON-escaped shapes) from the page HTML already loaded at login, and both
  request builders echo them on every call. Values on `ctx._bootTokens` take
  precedence so a session refresh can rotate them; per-call values still win.

- **The browser request tokens went stale after a session refresh**
  (`src/api/action/refreshFb_dtsg.js`): the daily `refreshFb_dtsg` refreshed
  `fb_dtsg`/`jazoest` but not the bootloader fields, so `lsd` could drift out of
  step with the session. It now refreshes `ctx._bootTokens` in the same pass.

## [1.3.3] - 2026-11-14

### Fixed

- **"We suspect automated behaviour" warning was treated as a login failure,
  causing logouts / suspensions** (`src/utils/loginParser/parseAndCheckLogin.js`):
  when a response carried the `XCheckpointFBScrapingWarningController` (or
  checkpoint `601051028565049`) marker, the code dismissed the warning and then
  called `maybeAutoLogin()`. With auto-login disabled (the default) that throws
  a hard `"Not logged in."`, which tears the listener down and forces the bot to
  re-authenticate. That warning is a *soft, dismissible* notice shown to
  logged-in users too — not a session failure — and the resulting burst of
  failed re-logins is exactly what escalates it into a real checkpoint, logout,
  or account suspension. The warning is now dismissed, the original request is
  retried once for the real payload, and if it still cannot be fetched a
  *transient* `checkpoint_scraping_warning` is surfaced (so the listener backs
  off and retries) instead of a fake "not logged in" that kills the session.

## [1.3.2] - 2026-11-14

### Fixed

- **Humanizer cooldown dropped back-to-back *different* commands**
  (`src/utils/humanizer.js`): the cooldown was tracked per thread only, so a
  single accepted command put the whole thread on a `cooldownMs` timer and
  every following command inside that window was dropped — sending `/pp`
  then `/uid` in quick succession ran only `/pp`. The cooldown is now keyed
  per command name (`perCommand`, default `true`), so a burst of *different*
  commands all get through while the *same* command repeated inside the
  window is still dropped. The command name is the first token after any
  known prefix (or the first token for prefix-less events such as no-prefix
  admin commands, `onChat` triggers and numeric `onReply` replies). Set
  `humanize: { perCommand: false }` to restore the old per-thread behavior.
  `reset(threadID)` now clears every command slot for that thread, and
  `stats()` entries expose the composite `key` alongside `threadID`.

## [Unreleased]

### Fixed

- **E2EE native engine failed to load: missing `undici` dependency**
  (`src/api/socket/e2ee/native/lib/index.mjs`): the vendored E2EE bundle does
  `import { fetch } from "undici"`, but `undici` was never declared in
  `dependencies` — it only reached the tree transitively as a *peer* of
  `http-cookie-agent`, so npm nested it under that package and the bare
  `undici` specifier did not resolve. Every startup logged
  `[native-group] failed to attach native message listener (non-fatal, DM
  unaffected): Cannot find package 'undici'`, silently disabling E2EE group
  message handling and native media. `undici@^6.29.1` is now a direct
  dependency.
- **AppState round-trip dropped path-scoped cookies** (`src/utils/cookies.js`): the
  exported appstate used `getCookiesSync(url)`, which only returns cookies whose
  path matches `/`. A real browser export also carries path-scoped cookies such as
  the `/login/device-based/` `dbln` cookie, so every saved appstate silently lost
  them and re-importing it degraded the session over time (eventually a logout).
  `getAppState` now reads with `{ allPaths: true }`. The DB restore path
  (`hydrateJarFromDB`) was also flattening cookies to `path=/`; it now reuses
  `setJarCookies` so each cookie keeps its exact domain/path.
- **`enableAutoSaveAppState` never saved anything**: it checked `appState.appState`
  but `getAppState()` returns the cookie array directly, so the guard was always
  falsy. It now validates the array and refuses to overwrite a good appstate with a
  session-less export (`c_user`/`xs` missing or `deleted`). `sessionGuard` and the
  DB backup writer gained the same guard.
- **`sessionGuard` on-send save was dead**: it wrapped `api.sendMessage`, but the
  NEXCA `sendMessage` override replaced that function immediately afterwards. The
  guard is now installed after all `sendMessage` overrides, so the auto-save on a
  successful send actually runs.
- **CI publish guard checked the wrong package**: `.github/workflows/npm-publish.yml`
  looked up `fca-eryxenx` (an unrelated package) instead of `@eryxenx/fca`, so the
  "already published" check never matched and every push attempted a publish.
- **`refreshFb_dtsg` threw `ReferenceError: CustomError is not defined`** for a
  non-object argument; it now throws a real `Error`.
- **Install blocked by a git dependency**: `fca-unofficial` was pinned to
  `github:VangBanLaNhat/fca-unofficial`, which npm refuses to fetch under the
  default `allow-git=none`. It now resolves from the npm registry
  (`fca-unofficial@^1.3.10`, same code).
- Removed a dead `typeof client` block at the bottom of `listenMqtt.js` that
  referenced a variable that does not exist.

### Changed (MQTT stability — logout safety)

- **Exponential reconnect backoff with jitter** (base → 60s) in `connectMqtt.js`
  instead of a flat 2s retry, so a Facebook-side hiccup can no longer become a
  request storm that raises the account's risk score.
- **`connectTimeout` 5000ms → 12000ms** and **t_ms wait 5000ms → 8000ms** so a slow
  network no longer triggers a premature reconnect cycle.
- **Publish the sync queue only after SUBACK** — the connect handler now waits for
  the subscription acknowledgement (with a 5s safety timeout) before publishing, so
  Facebook no longer closes the socket with "No subscription existed".

---

## [1.1.10] - 2026-10-23

### Fixed

- **Logger**: `logLevel` was accepted by `setOptions` and then ignored — there was no
  level filtering at all. Added `silent | error | warn | info | debug` and honour it.
  Internal MQTT chatter is downgraded from `info` to `debug`.
- **Logger output**: replaced the random-gradient `[ FCA-UNO ]` tags with the
  `[ OK ]` / `[ WARN ]` / `[ ERROR ]` badge format, and dropped the leading CR that
  rewrote the previous console line.
- **Options**: `notes` and `autoMarkDelivery` (both set by GoatBot's shipped
  `config.json`) fell through to the "Unrecognized option" warning on every startup.
  They are now accepted.
- **Update check**: queried `fca-eryxenx`, an unrelated package, instead of
  `@eryxenx/fca` — so every install falsely reported itself as outdated.
- **CI**: the publish workflow's "already published" guard checked `fca-eryxenx`
  (at 39.2.8), so it never matched and every push attempted a publish. It now checks
  `@eryxenx/fca`.

## [4.0.0] - 2026-06-10

### Major — NEXCA Engine Integration

- **MQTT**: nexca v1.4.11 এর `listenMqtt.js` দিয়ে replace — better stability, autoReconnect, jitter
- **E2EE**: Signal Protocol encrypted conversations support (`api.connectE2EE()`, `api.listenE2EE()`, `api.e2ee.*`)
- **sessionGuard**: appstate auto-save every 3min, corruption guard, auto-backup (`api.sessionGuard()`)
- **sendBroadcast**: rate-limited multi-thread broadcast (`api.sendBroadcast(msg, threadIDs, opts)`)
- **sendMessage**: nexca version (MQTT-first + HTTP fallback, better attachment handling)
- **OldMessage**: nexca HTTP-only send, `sendMessageDM` shorthand
- All fca-eryxenx API files preserved (GoatBot compatible signatures)
- Copyright: fca-eryxenx v4.0.0 by EryXenX

---

## [3.1.0] - 2026-06-09

### Fixed (MQTT stability — account safety)

- **`connectMqtt.js`: `isActiveClient()` guard added** — stale/previous MQTT client এর events আর process হবে না। Multiple reconnect race condition বন্ধ।
- **`connectMqtt.js`: Subscribe → wait SUBACK → then publish** — আগে `topics.forEach(subscribe)` করে immediately publish হতো। Facebook এটাকে invalid sequence ধরে "Connection refused: No subscription existed" দিয়ে socket বন্ধ করত। এখন callback-based subscribe দিয়ে SUBACK পাওয়ার পরেই publish।
- **`connectMqtt.js`: `connectTimeout` 5000ms → 12000ms** — slow network এ premature timeout থেকে logout বন্ধ।
- **`connectMqtt.js`: `T_MS_WAIT_TIMEOUT_MS` 5000ms → 8000ms** — slow server response এ needless reconnect cycle বন্ধ।
- **`connectMqtt.js`: `close`/`disconnect` handlers এ `autoReconnect` যোগ** — আগে close/disconnect এ reconnect হতো না। বট offline হয়ে যেত।
- **`connectMqtt.js`: Previous client cleanup before new connection** — stale client memory leak বন্ধ।
- **`connectMqtt.js`: Reconnect jitter (±400ms)** — একসাথে অনেক reconnect storm কমাবে।

---

## [3.0.29] - 2026-02-22

- Maintenance release (hotfix / version bump).

## [3.0.30] - 2026-02-26

- **Security & supply chain**
  - Removed legacy/self-dependency and old HTTP stack (`request`, `sqlite3`, `npmlog`), pinned `axios` to a secure version, and cleaned up `npm audit` findings (no Critical/High CVEs in runtime deps).
  - Added `SECURITY.md`, restricted the published files via `package.json.files` (no Horizon refs, no bundled node_modules) and wired `npm publish --provenance` into CI for verifiable builds.
- **Event-driven core**
  - Promoted the `api` object to an `EventEmitter` with lifecycle events: `sessionExpired`, `autoLoginSuccess`, `autoLoginFailed`, `checkpoint`/`checkpoint_282`/`checkpoint_956`, `loginBlocked`, `rateLimit`, `networkError`.
  - Hooked these into `loginParser` and the HTTP layer so consumers can react to login, checkpoint, and network conditions without brittle error-string matching.
- **Thread/User info & DB-backed anti-get-info**
  - Refactored `getThreadInfo` and `getUserInfo` to use GraphQL batch calls with optional SQLite caching (via Sequelize models), reducing repeated Facebook requests and aligning with Horizon-style anti-get-info behavior.
  - Added configuration toggles in `fca-config.json` (`antiGetInfo.AntiGetThreadInfo`, `antiGetInfo.AntiGetUserInfo`) to switch between DB-backed and legacy behaviors when needed.
- **Remote control & analytics**
  - Introduced a lightweight WebSocket **remote control client** (`src/remote/remoteClient.js`) driven by `remoteControl` config, emitting `remoteConnected`, `remoteDisconnected`, `remoteStop`, `remoteBroadcast`, and `remoteMessage` events for integration with external dashboards.
  - Taught the MQTT layer to update per-thread statistics in SQLite via an atomic `Thread.increment("messageCount")` on each message, enabling future analytics (e.g. “most active threads”) without impacting message latency.
- **Docs & utilities**
  - Updated `README.md`, `DOCS.md`, and `docs/ARCHITECTURE.md` to document the new event system, DB caching behavior, remote control, proxy configuration, and the optional `broadcast` helper.

## [3.0.28] - 2026-02-22

- Maintenance release (hotfix / version bump).

## [3.0.27] - 2026-02-22

- Maintenance release (hotfix / version bump).

## [3.0.25] - 2026-02-05

- Maintenance release (hotfix / version bump).

## [3.0.23] - 2026-01-30

- Maintenance release (hotfix / version bump).

## [3.0.22] - 2026-01-07

- Maintenance release (hotfix / version bump).

## [3.0.21] - 2025-12-31

- Maintenance release (hotfix / version bump).

## [3.0.20] - 2025-12-31

- Maintenance release (hotfix / version bump).

## [3.0.19] - 2025-12-31

- Maintenance release (hotfix / version bump).

## [3.0.17] - 2025-12-16

- Maintenance release (hotfix / version bump).

## [3.0.15] - 2025-12-12

- Maintenance release (hotfix / version bump).

## [3.0.12] - 2025-12-05

- Maintenance release (hotfix / version bump).

## [3.0.11] - 2025-12-05

- Maintenance release (hotfix / version bump).

## [3.0.10] - 2025-12-05

- Maintenance release (hotfix / version bump).

## [3.0.9] - 2025-12-05

- Maintenance release (hotfix / version bump).

## [3.0.8] - 2025-11-27

- Maintenance release (hotfix / version bump).

## [3.0.7] - 2025-11-27

- Maintenance release (hotfix / version bump).

## [3.0.6] - 2025-11-27

- Maintenance release (hotfix / version bump).

## [3.0.5] - 2025-11-27

- Maintenance release (hotfix / version bump).

## [3.0.4] - 2025-11-27

- Maintenance release (hotfix / version bump).

## [3.0.3] - 2025-11-27

- Maintenance release (hotfix / version bump).

## [3.0.2] - 2025-11-27

- Maintenance release (hotfix / version bump).

## [2.0.32] - 2025-10-30

- Maintenance release (hotfix / version bump).

## [2.0.31] - 2025-10-27

- Maintenance release (hotfix / version bump).

## [2.0.30] - 2025-10-19

- Maintenance release (hotfix / version bump).

## [2.0.29] - 2025-10-19

- Maintenance release (hotfix / version bump).

## [2.0.28] - 2025-10-18

- Maintenance release (hotfix / version bump).

## [2.0.27] - 2025-10-18

- Maintenance release (hotfix / version bump).

## [2.0.26] - 2025-10-16

- Maintenance release (hotfix / version bump).

## [2.0.25] - 2025-10-12

- Maintenance release (hotfix / version bump).

## [2.0.24] - 2025-10-11

- Maintenance release (hotfix / version bump).

## [2.0.23] - 2025-10-11

- Maintenance release (hotfix / version bump).

## [2.0.22] - 2025-10-09

- Maintenance release (hotfix / version bump).

## [2.0.21] - 2025-10-08

- Maintenance release (hotfix / version bump).

## [2.0.20] - 2025-10-08

- **Added:** Config option to enable/disable `autoLogin`.
- **Added:** Auto-update feature (configurable).

## [2.0.19] - 2025-10-07

- Maintenance release (hotfix / version bump).

## [2.0.18] - 2025-10-07

- Maintenance release (hotfix / version bump).

## [2.0.17] - 2025-10-07

- Maintenance release (hotfix / version bump).

## [2.0.16] - 2025-10-07

- Maintenance release (hotfix / version bump).

## [2.0.15] - 2025-10-07

- Maintenance release (hotfix / version bump).

## [2.0.14] - 2025-10-07

- Maintenance release (hotfix / version bump).

## [2.0.13] - 2025-10-07

- Maintenance release (hotfix / version bump).

## [2.0.12] - 2025-10-07

- Maintenance release (hotfix / version bump).

## [2.0.11] - 2025-10-07

- Maintenance release (hotfix / version bump).

## [2.0.10] - 2025-10-07

- Maintenance release (hotfix / version bump).

## [2.0.9] - 2025-10-07

- Maintenance release (hotfix / version bump).

## [2.0.8] - 2025-10-07

- Maintenance release (hotfix / version bump).

## [2.0.7] - 2025-10-06

- Maintenance release (hotfix / version bump).

## [2.0.6-beta] - 2025-10-06

- Beta release (hotfix / version bump).

## [2.0.5] - 2025-10-06

- **Added:** Toggle for `autoLogin` in config.
- **Added:** Auto-update feature.

## [2.0.4] - 2025-10-05

- Maintenance release (hotfix / version bump).

## [2.0.3] - 2025-10-05

- Maintenance release (hotfix / version bump).

## [2.0.2] - 2025-10-05

- Maintenance release (hotfix / version bump).

## [2.0.1] - 2025-10-05

- Maintenance release (hotfix / version bump).

## [2.0.0] - 2025-10-05

- Major version bump (hotfix / version bump).

## [1.0.19] - 2025-05-23

- Maintenance release (hotfix / version bump).

## [1.0.18] - 2025-05-22

- Maintenance release (hotfix / version bump).

## [1.0.17] - 2025-05-07

- Maintenance release (hotfix / version bump).

## [1.0.16] - 2025-05-07

- Maintenance release (hotfix / version bump).

## [1.0.15] - 2025-05-03

- Maintenance release (hotfix / version bump).

## [1.0.14] - 2025-04-28

- Maintenance release (hotfix / version bump).

## [1.0.13] - 2025-04-28

- Maintenance release (hotfix / version bump).

## [1.0.12] - 2025-04-28

- Maintenance release (hotfix / version bump).

## [1.0.11] - 2025-04-24

- Maintenance release (hotfix / version bump).

## [1.0.10] - 2025-04-24

- Maintenance release (hotfix / version bump).

---

[3.0.29]: https://github.com/Donix-VN/fca-unofficial/compare/v3.0.28...v3.0.29
[3.0.28]: https://github.com/Donix-VN/fca-unofficial/compare/v3.0.27...v3.0.28
[3.0.27]: https://github.com/Donix-VN/fca-unofficial/compare/v3.0.25...v3.0.27
[1.0.10]: https://github.com/Donix-VN/fca-unofficial/releases/tag/v1.0.10

## v3.0.30 - 2026-03-07
- Hotfix / auto bump
