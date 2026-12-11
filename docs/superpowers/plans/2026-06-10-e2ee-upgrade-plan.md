# E2EE Upgrade (FME v0.1.12) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Upgrade the FCA E2EE to FME v0.1.12 (single engine, no second login) so group E2EE works and E2EE/MQTT stop destabilizing each other while both stay independently alive.

**Architecture:** Replace the vendored FME bundle with a fresh v0.1.12 build, then rework `E2EEBridge` to bootstrap FME via a shimmed `fcaApi` (`listenFca:false`, no independent login) and route all E2EE ops through that one engine. Keep MQTT and E2EE lifecycles independent (each reconnects on its own); harden MQTT reconnect/cursor handling so it recovers cleanly instead of looping.

**Tech Stack:** Node.js (CommonJS), existing FCA codebase, fb-messenger-e2ee v0.1.12 (TS source built with tsup to CJS bundle), mqtt/ws stack already in repo.

**Spec:** `docs/superpowers/specs/2026-06-10-e2ee-upgrade-design.md`

## Global Constraints

- No second login/bootstrap for E2EE. Never call/allow the old `appState`-only independent fca-unofficial login path; pass a shimmed `fcaApi` with `listenFca:false` (extend shim or fail loudly).
- One engine for everything by default (DM+group, messages+reactions/unsend/edit/markRead/media) via v0.1.12 FME; one socket, one device id. Native mautrix-go bridge remains in tree but OFF by default.
- MQTT and E2EE are independent: neither kills the other; both keep their own reconnects. No "MQTT down => disconnect E2EE" coupling.
- Keep public FCA API/behavior surface unchanged (`api.e2ee`, `api.connectE2EE()`, `api.listenE2EE()`, listen/send routing contracts, event shapes).
- Vendored CJS model preserved (no consumer TS build). Keep FME AGPL-3.0 NOTICE/attribution when refreshing vendor bundle.
- Do not commit secrets or `appstate.json` / device-store contents.

## Review Focus

- `connectE2EE()` called before MQTT is ready, or while MQTT is reconnecting: must not create a second login and must not break MQTT; E2EE may connect/retry independently but safely.
- Group E2EE message/reaction/unsend/edit on a thread whose id is numeric or `@g.us`-normalized: must route through the single FME engine (no native default path, no device-kick loop).
- MQTT receives `IRIS_CURSOR_LIMIT` / non-JSON sync control on `/t_ms` or bad cursor state: must reset sync state and recover (fresh seqID/sync) instead of tight reconnect loop.
- E2EE bridge receives an `fcaApi` shim missing a required method: must throw a clear error (naming the missing method), not silently fall back to appState second login.
- MQTT disconnect/reconnect storm with session dead/not-logged-in signal: must stop hammering (surface auth/not-logged-in path) rather than infinite reconnect.

## File Structure

- Modify: `src/api/socket/e2ee/index.js` — E2EE bridge: FME bootstrap (fcaApi shim), single-engine routing, independent serialized reconnect, no second login.
- Modify: `src/api/socket/e2ee/vendor/fme/dist/index.cjs` — refreshed vendored FME v0.1.12 build (generated from reference, committed as plain CJS).
- Modify/refresh: `src/api/socket/e2ee/vendor/fme/proto/*` — proto files shipped with the v0.1.12 bundle (if build copies/changes them).
- Modify: `module/loginHelper.js` — keep connectE2EE+listenE2EE wiring; no second-login path.
- Modify: `src/api/socket/core/connectMqtt.js` — MQTT hardening: stale-cursor/IRIS handling hooks, safe reconnect cleanup, no hammer on dead session.
- Modify: `src/api/socket/listenMqtt.js` — MQTT hardening around seqID/sync reset and reconnect scheduling (scoped).
- Create: `scripts/verify-e2ee-upgrade.js` — static/runtime smoke checks (module load, surface, no-second-login guard, single-engine defaults).

Reference (read-only, outside repo): `E:\Zao2\Zao2.3.1\Zao2.3.5\Zao2.3.5\FB-Messenger-E2EE-main` (`fb-messenger-e2ee` v0.1.12).

---

### Task 1: Build and vendor FME v0.1.12

**Files:**
- Modify: `src/api/socket/e2ee/vendor/fme/dist/index.cjs`
- Modify: `src/api/socket/e2ee/vendor/fme/proto/*` (refresh from build output)
- Modify: `src/api/socket/e2ee/vendor/fme/NOTICE.md` (or existing notice file)

**Interfaces:**
- Produces: `require("./vendor/fme/dist/index.cjs").FBClient` loadable by Node (CJS).

- [ ] **Step 1: Confirm reference version/build inputs**

Run: `Get-Content E:\Zao2\Zao2.3.1\Zao2.3.5\Zao2.3.5\FB-Messenger-E2EE-main\package.json | Select-String '"version"|"build"'`
Expected: version `0.1.12`, build script `tsup`.

- [ ] **Step 2: Build the reference bundle**

Run in `E:\Zao2\Zao2.3.1\Zao2.3.5\Zao2.3.5\FB-Messenger-E2EE-main`: `npm install` then `npm run build`
Expected: `dist/index.cjs` (and proto copy) produced without error.

- [ ] **Step 3: Copy bundle + proto into vendor**

Copy `dist/index.cjs` (and `dist/index.cjs.map` if present) to `src/api/socket/e2ee/vendor/fme/dist/`. Copy built `proto/` to `src/api/socket/e2ee/vendor/fme/proto/` (preserve existing layout). Keep/refresh NOTICE to record `fb-messenger-e2ee v0.1.12` source/AGPL attribution.

- [ ] **Step 4: Verify the vendored bundle loads**

Run: `node -e "const {FBClient}=require('./src/api/socket/e2ee/vendor/fme/dist/index.cjs'); console.log(typeof FBClient)"`
Expected: `function`

- [ ] **Step 5: Commit**

```bash
git add src/api/socket/e2ee/vendor/fme
git commit -m "chore(e2ee): vendor fb-messenger-e2ee v0.1.12 bundle"
```

### Task 2: Rework E2EE bridge to single-engine, no-second-login, independent lifecycle

**Files:**
- Modify: `src/api/socket/e2ee/index.js`
- Modify: `module/loginHelper.js`
- Test: `scripts/verify-e2ee-upgrade.js`

**Interfaces:**
- Consumes: vendored `FBClient` (Task 1) supporting `new FBClient({ fcaApi, listenFca:false, platform })`, `connect()`, `connectE2EE(deviceStorePath, userId)`, `onEvent(...)`, `sendMessage/sendImage/sendVideo/sendAudio/sendFile/sendReaction/sendTyping/unsendMessage/editMessage/downloadMedia/disconnect()`.
- Produces (unchanged): `class E2EEBridge` with `connect(deviceStorePath,userId)`, `isConnected()`, `onMessage(cb)`, `sendMessage(threadId,msg,replyToMessageId)`, `sendReaction(...)`, `sendTyping(...)`, `unsendMessage(...)`, `editMessage(...)`, `markRead(...)`, `isKnownE2EEGroup(threadId)`, `getKnownThreads()`, `getThreadIdForMessage()`, `getSenderJid()`, `resolveAttachment()`, `disconnect()`. `api.e2ee`, `api.connectE2EE`, `api.listenE2EE` still registered.

- [ ] **Step 1: Write the failing verification script**

Create `scripts/verify-e2ee-upgrade.js` that asserts by reading source:
- `src/api/socket/e2ee/index.js` contains `listenFca: false` and `fcaApi` and does NOT contain `new FBClient({ appState` or `FBClient({\n            appState`.
- `index.js` does NOT contain `nativeMediaBridge.sendGroupMessage(` as the default group path (no default native group routing) and does NOT contain the reconnect gate tied to `ctx.mqttHealthy` (we chose independent lifecycles).
- `index.js` contains a clear missing-method shim error string `E2EE fcaApi shim missing required method:`.
- exports/surface: `require('./src/api/socket/e2ee').E2EEBridge` is a function.
Run: `node scripts/verify-e2ee-upgrade.js`
Expected: FAIL on the new invariants before refactor.

- [ ] **Step 2: Run to verify it fails**

Run: `node scripts/verify-e2ee-upgrade.js`
Expected: FAIL (current code still uses appState login / native group split / no shim guard).

- [ ] **Step 3: Implement the bridge refactor in `src/api/socket/e2ee/index.js`**

Implementation decisions (exact):
- Add `buildFcaApiShim(api, ctx)` returning an object delegating to `api`/`ctx` for at minimum: `getCurrentUserID()`, `getAppState()`, `getCtx()`, `setOptions()`, `listenMqtt()`, `stopListenMqtt()`, `httpGet()`, `httpPost()`, `sendMessage()`, `sendTypingIndicator()`, `markAsRead()`, `setMessageReaction()`, `unsendMessage()`, `onAppStateChange()`. For each required method (`getCurrentUserID`,`getAppState`,`httpPost`,`httpGet`) throw `Error("E2EE fcaApi shim missing required method: <name>")` if the underlying api cannot provide it. Do NOT fall back to appState login.
- In `_doConnect`, construct `new FBClient({ fcaApi: shim, listenFca: false, platform: "facebook" })`; call `this.client.connect()` then `this.client.connectE2EE(deviceStorePath, resolvedUserId)`. Remove the old `appState` FBClient construction and the `ZAO_CAT_DTSG_FIX_V2` inner-api patch (shim uses the real api). Keep device-store default `.nexca/e2ee_device.json`.
- Reconnect: serialized (`_zaoReconnectInFlight`/timer) with capped backoff; only gated on `this.connected && !ctx._ending` (independent of MQTT). No `ctx.mqttHealthy` gating. On intentional disconnect set `this.connected=false` and clear timers.
- Single engine default: route send/receive/reaction/unsend/edit/markRead/media/group through FME client. Remove default native group receive/send split and the `FCA_E2EE_NATIVE` default-off group block. Keep native bridge file untouched; only use it behind an explicit opt-in env `FCA_E2EE_NATIVE_FALLBACK=1` for a specific operation if FME throws (and log loudly that it risks device-kick) — default path never calls native.
- Preserve existing normalization/caches (`normalizeThreadId`, `_msgThreadMap/_msgTextCache/_senderJidMap/_knownE2EEThreads/_knownE2EEGroups`, attachment resolve, reply mapping).

- [ ] **Step 4: Update `module/loginHelper.js` wiring (minimal)**

Keep `api.e2ee`/`api.connectE2EE`/`api.listenE2EE`/`_connectE2EEAndMerge` behavior and messages. Ensure no code path triggers a second login; no new appState-login fallback.

- [ ] **Step 5: Run verification**

Run: `node scripts/verify-e2ee-upgrade.js`
Expected: PASS.

Run: `node --check src/api/socket/e2ee/index.js && node --check module/loginHelper.js`
Expected: exit 0.

- [ ] **Step 6: Commit**

```bash
git add src/api/socket/e2ee/index.js module/loginHelper.js scripts/verify-e2ee-upgrade.js
git commit -m "fix(e2ee): single-engine v0.1.12 bridge with no second login"
```

### Task 3: MQTT hardening (independent, recoverable)

**Files:**
- Modify: `src/api/socket/core/connectMqtt.js`
- Modify: `src/api/socket/listenMqtt.js`
- Test: `scripts/verify-e2ee-upgrade.js` (extend)

**Interfaces:**
- Produces: same listenMqtt/connectMqtt behavior, but recovers from stale sync cursor and avoids tight reconnect loops / listener leaks.

- [ ] **Step 1: Extend failing verification for MQTT invariants**

Add assertions in `scripts/verify-e2ee-upgrade.js` that `src/api/socket/core/connectMqtt.js` or `listenMqtt.js` handles `IRIS_CURSOR_LIMIT` (string present) by resetting sync state (`ctx.syncToken`/`ctx.lastSeqId` cleared or fresh seqID path) and that reconnect scheduling uses bounded backoff (existing cap) without hammering when `ctx._ending` is true. Run it.
Expected: FAIL until implemented (IRIS_CURSOR_LIMIT handling likely absent in this codebase's mqtt core).

- [ ] **Step 2: Run to verify it fails**

Run: `node scripts/verify-e2ee-upgrade.js`
Expected: FAIL on the new MQTT assertions.

- [ ] **Step 3: Implement minimal MQTT hardening**

- In `connectMqtt.js` message handling / reconnect logic: detect stale-cursor/non-recoverable sync signal equivalent to `IRIS_CURSOR_LIMIT` (plain-text control / known cursor-limit error) and force a fresh sync by clearing `ctx.syncToken` and `ctx.lastSeqId` then triggering a clean reconnect/seqID refetch (not an immediate tight loop). Keep backoff reset only on proven `/t_ms` (already present).
- Ensure close/disconnect/error handlers clean up timers/listeners and schedule reconnect with existing jittered/backoff cap; do nothing when `ctx._ending`/logged-out-not-logged-in terminal state is surfaced.
- Do not couple MQTT to E2EE (no E2EE disconnect on MQTT down).

- [ ] **Step 4: Run verification**

Run: `node scripts/verify-e2ee-upgrade.js`
Expected: PASS.

Run: `node --check src/api/socket/core/connectMqtt.js && node --check src/api/socket/listenMqtt.js`
Expected: exit 0.

- [ ] **Step 5: Commit**

```bash
git add src/api/socket/core/connectMqtt.js src/api/socket/listenMqtt.js scripts/verify-e2ee-upgrade.js
git commit -m "fix(mqtt): harden reconnect and recover from stale sync cursor"
```

### Task 4: Final verification and handoff notes

**Files:**
- Modify: `docs/superpowers/specs/2026-06-10-e2ee-upgrade-design.md` (only if implementation reality requires a noted deviation) 
- Test: `scripts/verify-e2ee-upgrade.js`

**Interfaces:**
- Produces: verified codebase + recorded manual smoke checklist.

- [ ] **Step 1: Run full static verification**

Run: `node --check src/api/socket/e2ee/index.js && node --check module/loginHelper.js && node --check src/api/socket/core/connectMqtt.js && node --check src/api/socket/listenMqtt.js && node scripts/verify-e2ee-upgrade.js`
Expected: all exit 0 / PASS.

- [ ] **Step 2: Run vendor load smoke**

Run: `node -e "const e=require('./src/api/socket/e2ee'); console.log(typeof e.E2EEBridge)"`
Expected: `function`

- [ ] **Step 3: Manual smoke checklist (report to user)**

Confirm in a real run (needs real account, not automated here):
- Login once; logs show one main login and no second fca-unofficial login for E2EE (and no second MQTT listener).
- DM E2EE send/receive works.
- Group E2EE send/receive works (and no device-kick reconnect loop).
- Force MQTT disconnect; MQTT recovers and E2EE stays alive/reconnects independently. Force E2EE error; MQTT stays alive.

- [ ] **Step 4: Commit**

```bash
git add -A
git commit -m "chore: finalize e2ee upgrade verification"
```
(Only if there are remaining intended changes; never include secrets/appstate.)
