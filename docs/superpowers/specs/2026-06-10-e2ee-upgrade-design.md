# E2EE Upgrade (FME v0.1.12) Design

## Goal
Make E2EE reliable enough for real use by (1) fixing group-chat E2EE and (2) stopping E2EE from worsening session/MQTT stability.

## Context (current state)
- This FCA exposes E2EE via `src/api/socket/e2ee/index.js` (`E2EEBridge`) wrapped around a vendored prebuilt FME bundle (`src/api/socket/e2ee/vendor/fme/dist/index.cjs`) plus a native mautrix-go bridge (`native/nativeMediaBridge.js`).
- Wired in `module/loginHelper.js` (`api.e2ee`, `api.connectE2EE()`, `api.listenE2EE()`; E2EE merged into listen after connect) and routed by `src/api/socket/sendMessage.js` (`api.e2ee.isConnected()/isKnownE2EEGroup()/sendMessage()`).
- Reference source of truth: `E:\Zao2\Zao2.3.1\Zao2.3.5\Zao2.3.5\FB-Messenger-E2EE-main` (`fb-messenger-e2ee` v0.1.12, same lineage as the vendored bundle).
- Observed problems (user-reported, code-confirmed):
  - Group E2EE fails: bridge routes group receive/send to the native engine because the vendored engine's group sender-key decrypt is broken, but the native engine is disabled by default (`FCA_E2EE_NATIVE=0` means disabled in current code comment/logic) because it shares the same device id and kicks the vendored Noise socket.
  - Session/MQTT instability: bridge bootstraps FME with `new FBClient({appState})` + `client.connect()`, which performs an independent fca-unofficial login (extra session churn). E2EE also auto-reconnects on its own timer even when MQTT is disconnected/cycling, so E2EE can stay alive while MQTT is down.

## Non-goals
- No change to the public FCA API shape (`api.e2ee`, `connectE2EE`, `listenE2EE`, event shapes, `sendMessage` routing contract).
- No rewrite of the whole FCA to TypeScript / no new runtime build step for consumers.
- No attempt to solve every possible Facebook-side E2EE edge case beyond the two reported symptoms.

## Approach (chosen: 1)
Upgrade to FME v0.1.12 as the single E2EE engine and rework the bridge/lifecycle around it.

### 1. Vendor refresh (same packaging model)
- Build the reference (`npm install && npm run build` / tsup) to produce `dist/index.cjs` (+ sourcemap) and copy `dist/index.cjs` and `proto/` into `src/api/socket/e2ee/vendor/fme/` (same paths the bridge already loads: `./vendor/fme/dist/index.cjs`, protos at `vendor/fme/proto/`).
- Keep the existing NOTICE/AGPL attribution for vendored FME; record the upgraded version (v0.1.12) in the notice/comment.
- No consumer install-time build; the committed bundle remains plain CJS.

### 2. Single-engine bridge, no second login
- Construct FME with a ready FCA api shim and `listenFca: false` instead of `appState`-only login:
  - pass `fcaApi` exposing the minimal surface FME uses (`getCurrentUserID`, `getAppState`, `getCtx`/cookie access as needed), sourced from the existing logged-in NEXCA api/ctx; `listenFca: false` so FME never starts a second FCA MQTT listener (reference documents this avoids starving one account with two iris sync queues).
- This removes the extra independent login/bootstrap that contributes to session churn. Drop the `ZAO_CAT_DTSG_FIX_V2` inner-api monkey-patch when the shim carries the needed state; keep only a small guarded fallback if required.
- **Decision (my call):** "no second login" is a hard invariant. We will not fall back to the old `appState`+independent-login path; if the shim is missing something, extend the shim (we control it) or fail loudly. Reintroducing a second login would defeat the reported stability goal.
- Keep one device store (existing `.nexca/e2ee_device.json` default) and one Noise socket/device identity.

### 3. Group E2EE fixed by using the upgraded engine
- Use v0.1.12 FME (which includes group sender-key support, fanout/retry/prekey maintenance in source) as the single path for group + DM receive/send and for reactions/unsend/edit/markRead/media (the operations currently split across native/vendor).
- **Decision (my call):** single engine means FME handles all E2EE operations by default (DM + group, message + reaction/unsend/edit/markRead/media). This removes the same-device-id kick loop. The native mautrix-go bridge stays in the tree but is not used by default; it remains available only behind an explicit opt-in env flag as a fallback if a v0.1.12 regression is found (and opting in accepts the device-kick tradeoff). Default = one engine, one socket.
- Preserve message normalization (numeric threadID stripping `@...`, reply/mention mapping, attachment resolution) so downstream handlers stay unchanged.

### 4. Independent lifecycles (both stay alive; neither kills the other)
- **Decision (user-set):** MQTT and E2EE are independent. E2EE going down must not take MQTT down; MQTT going down/cycling must not take E2EE down. Both keep their own reconnects so they can recover on their own.
- The real fix for "E2EE makes sessions die faster" is not coupling shutdowns; it is removing the harms E2EE causes to the session: no second login, no extra FCA MQTT listener (`listenFca:false`), one engine/one device id (no device-kick ping-pong). Those are hard rules (sections 2-3).
- E2EE reconnect stays serialized with capped backoff and only when `!ctx._ending` (not intentionally shut down). It does NOT depend on MQTT being healthy, and it must never perform a second login.
- MQTT reconnect remains independent (existing autoReconnect/backoff). E2EE does not block or trigger MQTT reconnect.
- On intentional shutdown (`ctx._ending`), both disconnect cleanly.

### 5. MQTT hardening (using provided references)
- Use the local reference (`C:\Users\Yassin\Downloads\fca-unofficial-master\fca-unofficial-master\src\actions\listenMqtt.js`) and the fca-v2 package as reference for MQTT resilience.
- Concrete hardening targets in `connectMqtt.js` / `listenMqtt.js` (scoped, no protocol rewrite):
  - Handle stale/bad sync cursor (`IRIS_CURSOR_LIMIT` / non-JSON sync control responses) by resetting sync state and forcing a fresh seqID/sync-token negotiation instead of looping forever.
  - Keep backoff reset only on proven-usable `/t_ms` (already done) and ensure reconnect uses jittered exponential backoff with a cap (no tight loops).
  - Ensure reconnect/cleanup paths do not leak listeners/timers and do not hammer when session is dead/logged out (respect sessionGuard/not-logged-in signals).
  - Keep one stable MQTT client identity per session where appropriate; avoid reconnect patterns that look like a new device every attempt.
- Goal is "both alive, recover cleanly" - not "one dies so the other survives".

### 6. Integration points (minimal, explicit)
- `src/api/socket/e2ee/index.js`: main rework (constructor/connect/reconnect/send/receive wiring to v0.1.12 API, independent reconnect, single-engine routing).
- `src/api/socket/e2ee/vendor/fme/dist/index.cjs` + `vendor/fme/proto/*`: replaced with v0.1.12 build.
- `module/loginHelper.js`: keep `api.e2ee`/`connectE2EE`/`listenE2EE` surface; pass through any needed ctx/api shim; no behavior change except safer connect.
- `src/api/socket/core/connectMqtt.js` and `src/api/socket/listenMqtt.js`: MQTT hardening (stale-cursor recovery, jittered backoff/cleanup, no hammering on dead session) with no protocol change.
- `src/api/socket/sendMessage.js`: no contract change; continues to route based on `e2ee.isConnected()/isKnownE2EEGroup()`.
- `src/api/socket/e2ee/native/*`: left in place, default not used.

## Risks / mitigations
- **AGPL-3.0 (FME) vs MIT (this repo):** already vendored today; keep NOTICE/attribution and version note. No new license claim over FME.
- **FME v0.1.12 API drift vs old vendored build:** confirm method/event names against v0.1.12 source during implementation; adapt bridge (not callers).
- **Group sender-key fix unconfirmed at runtime here:** verify with a group E2EE send/receive smoke; keep native fallback behind an env flag only if needed.
- **`fcaApi` shim compatibility:** implement minimal shim (we control it) to satisfy the no-second-login invariant; do not fall back to second login.
- **Session stability is multi-causal:** removing second login + device-kick + MQTT hardening are concrete fixes; we will not claim all disconnects eliminated.

## Verification
- Build vendor bundle from reference and confirm bridge loads it.
- Smoke: login/connectE2EE, DM E2EE send/receive, group E2EE send/receive, reaction/unsend/edit in group.
- Lifecycle: force MQTT disconnect/reconnect and confirm MQTT recovers while E2EE stays alive/reconnects on its own; force E2EE failure and confirm MQTT stays alive. No device-kick loop.
- Confirm no second FCA login/listener is started for E2EE bootstrap (`listenFca:false` path).
