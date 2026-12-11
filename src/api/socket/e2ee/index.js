"use strict";

/**
 * NEXCA E2EE Bridge — Signal Protocol + Noise WebSocket
 *
 * Wraps the vendored fb-messenger-e2ee (FME) engine (v0.1.12) and exposes it
 * through NEXCA's api.e2ee / connectE2EE / listenE2EE surface.
 *
 * Hard invariants:
 *  - No second login/bootstrap: connects FME with a shimmed fcaApi (listenFca:false).
 *  - One engine, one Noise socket, one device id by default (no native split).
 *  - MQTT and E2EE lifecycles are independent (neither kills the other).
 */

const path = require("path");
const logger = require("../../../utils/nexca-logger");
const nativeMediaBridge = require("./native/nativeMediaBridge");
const { decodeIncomingMedia } = require("./mediaDecode");
const localMediaServer = require("./localMediaServer");

function _nativeFallbackEnabled() {
    // Default OFF. Opt-in only: using native alongside FME shares the same
    // device id and can cause server-side device kicks / socket ping-pong.
    return process.env.FCA_E2EE_NATIVE_FALLBACK === "1";
}

// Simple FIFO-bounded Map.set — evicts the oldest entry once maxSize is
// exceeded, so long-lived per-message caches can't grow unbounded.
function boundedSet(map, key, value, maxSize) {
    if (map.size >= maxSize && !map.has(key)) {
        const oldestKey = map.keys().next().value;
        map.delete(oldestKey);
    }
    map.set(key, value);
    return map;
}

function loadFBClient() {
    try {
        return require("./vendor/fme/dist/index.cjs").FBClient;
    } catch (err) {
        throw new Error(
            "E2EE engine (vendor/fme) failed to load.\n" +
            "  Make sure these are installed: @noble/curves, @noble/hashes,\n" +
            "  @signalapp/libsignal-client, protobufjs, ws, fca-unofficial\n" +
            "  Cause: " + err.message
        );
    }
}

function buildFcaApiShim(api, ctx) {
    if (!api || typeof api !== "object") {
        throw new Error("E2EE fcaApi shim missing required method: getCurrentUserID");
    }
    const required = ["getCurrentUserID", "getAppState"];
    for (const name of required) {
        if (typeof api[name] !== "function") {
            throw new Error("E2EE fcaApi shim missing required method: " + name);
        }
    }
    // httpGet/httpPost are used by FME gateway for ICDC; surface a clear error if missing.
    for (const name of ["httpGet", "httpPost"]) {
        if (typeof api[name] !== "function") {
            throw new Error("E2EE fcaApi shim missing required method: " + name);
        }
    }
    const shim = Object.create(api);
    shim.getCurrentUserID = () => {
        try { return api.getCurrentUserID(); } catch (_) { return ctx && ctx.userID; }
    };
    shim.getAppState = () => api.getAppState();
    shim.getCtx = () => (typeof api.getCtx === "function" ? api.getCtx() : ctx);
    shim.setOptions = (opts) => (typeof api.setOptions === "function" ? api.setOptions(opts) : undefined);
    shim.listenMqtt = (...args) => (typeof api.listenMqtt === "function" ? api.listenMqtt(...args) : undefined);
    shim.stopListenMqtt = (...args) => (typeof api.stopListenMqtt === "function" ? api.stopListenMqtt(...args) : undefined);
    shim.onAppStateChange = (...args) => (typeof api.onAppStateChange === "function" ? api.onAppStateChange(...args) : undefined);
    // Non-E2EE message methods may be called by gateway helpers; delegate when present.
    for (const name of ["sendMessage", "sendTypingIndicator", "markAsRead", "setMessageReaction", "unsendMessage"]) {
        if (typeof api[name] === "function") shim[name] = api[name].bind(api);
    }
    return shim;
}

class E2EEBridge {
    constructor(ctx, api, defaultFuncs) {
        this.ctx = ctx;
        this.api = api;
        this.defaultFuncs = defaultFuncs || null;
        this.client = null;
        this.connected = false;
        this._messageCallback = null;
        this._connectPromise = null;
    }

    // ─── Setup ───────────────────────────────────────────────────────────

    async connect(deviceStorePath, userId) {
        // Guard against concurrent/duplicate connect() calls.
        if (this.ctx && (this.ctx._ending || this.ctx.loggedIn === false)) {
            throw new Error("E2EE connect skipped: session is ending or logged out.");
        }
        if (this._connectPromise) return this._connectPromise;
        if (this.connected) return Promise.resolve({ userId: this.ctx.userID });

        this._connectPromise = this._doConnect(deviceStorePath, userId)
            .catch((err) => {
                this._connectPromise = null;
                throw err;
            });
        return this._connectPromise;
    }

    async _doConnect(deviceStorePath, userId) {
        const fs = require("fs");

        userId = userId || this.ctx.userID;

        // Default to .nexca/e2ee_device.json in the user's project directory
        if (!deviceStorePath) {
            deviceStorePath = path.join(process.cwd(), ".nexca", "e2ee_device.json");
        }

        // Auto-create parent directory
        try {
            fs.mkdirSync(path.dirname(deviceStorePath), { recursive: true });
        } catch (_) {}

        logger.info("E2EE", "Device store: " + deviceStorePath);

        const FBClient = loadFBClient();
        const shim = buildFcaApiShim(this.api, this.ctx);

        this.client = new FBClient({
            fcaApi: shim,
            listenFca: false, // hard rule: never start a second FCA MQTT listener
            platform: "facebook",
        });

        logger.info("E2EE", "Bootstrapping E2EE via existing FCA session (no second login)...");
        const connectResult = await this.client.connect();
        const resolvedUserId = (connectResult && connectResult.userId) || userId;

        logger.info("E2EE", "Opening Noise WebSocket (Signal Protocol)...");
        const _e2eeDevicePath = deviceStorePath;
        const _e2eeUserId = resolvedUserId || userId;
        await this.client.connectE2EE(_e2eeDevicePath, _e2eeUserId);

        // Independent auto-reconnect (serialized, capped backoff). Never couples to
        // MQTT and never performs a second login.
        const _self = this;
        this._zaoReconnectTimer = null;
        this._zaoReconnectAttempt = 0;
        this._zaoReconnectInFlight = false;
        this._zaoReconnectGeneration = 0;

        const scheduleReconnect = (delay) => {
            if (!_self.connected || _self._zaoReconnectTimer || _self._zaoReconnectInFlight) return;
            if (_self.ctx && (_self.ctx._ending || _self.ctx.loggedIn === false)) return;
            _self._zaoReconnectTimer = setTimeout(async () => {
                _self._zaoReconnectTimer = null;
                if (!_self.connected || _self._zaoReconnectInFlight) return;
                if (_self.ctx && (_self.ctx._ending || _self.ctx.loggedIn === false)) {
                    _self.connected = false;
                    return;
                }
                _self._zaoReconnectInFlight = true;
                const attemptGeneration = _self._zaoReconnectGeneration;
                try {
                    await _self.client.connectE2EE(_e2eeDevicePath, _e2eeUserId);
                    if (attemptGeneration !== _self._zaoReconnectGeneration || !_self.connected) {
                        try { await _self.client.disconnect(); } catch (_) {}
                        return;
                    }
                    _self._zaoReconnectAttempt = 0;
                    if (_self._zaoReconnectTimer) clearTimeout(_self._zaoReconnectTimer);
                    _self._zaoReconnectTimer = null;
                    logger.success("E2EE", "E2EE WebSocket reconnected.");
                } catch (err) {
                    _self._zaoReconnectAttempt += 1;
                    const exponent = Math.min(_self._zaoReconnectAttempt - 1, 8);
                    const base = Math.min(5 * 60 * 1000, 5000 * (2 ** exponent));
                    const retryDelay = Math.round(base * (0.9 + Math.random() * 0.2));
                    logger.error("E2EE", "Reconnect attempt " + _self._zaoReconnectAttempt + " failed: " + (err && err.message ? err.message : String(err)) + "; retrying in " + Math.round(retryDelay / 1000) + "s");
                    _self._zaoReconnectNextDelay = retryDelay;
                } finally {
                    _self._zaoReconnectInFlight = false;
                    if (_self._zaoReconnectNextDelay) {
                        const nextDelay = _self._zaoReconnectNextDelay;
                        _self._zaoReconnectNextDelay = null;
                        scheduleReconnect(nextDelay);
                    }
                }
            }, Math.max(250, delay));
            _self._zaoReconnectTimer.unref && _self._zaoReconnectTimer.unref();
        };

        this.client.onEvent("disconnected", function _onE2EEDisconnected() {
            if (!_self.connected) return; // intentional disconnect
            if (_self.ctx && (_self.ctx._ending || _self.ctx.loggedIn === false)) return;
            logger.warn("E2EE", "Noise WebSocket disconnected; scheduling automatic recovery.");
            scheduleReconnect(5000);
        });

        // Forward incoming E2EE messages to the registered callback.
        this.client.onEvent("e2ee_message", async (msg) => {
            this._senderJidMap = this._senderJidMap || new Map();
            this._mediaCache = this._mediaCache || new Map();
            this._msgThreadMap = this._msgThreadMap || new Map();
            this._msgTextCache = this._msgTextCache || new Map();
            if (msg.id) boundedSet(this._senderJidMap, String(msg.id), msg.senderJid || null, 500);
            if (msg.id && msg.text) boundedSet(this._msgTextCache, String(msg.id), String(msg.text), 500);

            if (msg.kind && msg.kind !== "text" && msg.media) {
                try {
                    const meta = decodeIncomingMedia(msg.kind, msg.media);
                    if (meta) boundedSet(this._mediaCache, String(msg.id), meta, 50);
                } catch (err) {
                    logger.error("E2EE", "[media-decode] failed to decode incoming " + msg.kind + ": " +
                        (err && err.message ? err.message : String(err)));
                }
            }

            if (!this._messageCallback) return;

            const senderID =
                msg.senderId ||
                (typeof msg.senderJid === "string" ? msg.senderJid.split(".")[0] : "");

            function normalizeThreadId(id) {
                if (typeof id !== "string") return id;
                var at = id.indexOf("@");
                return at === -1 ? id : id.slice(0, at);
            }
            const normalizedThreadId = normalizeThreadId(msg.threadId);
            this._knownE2EEThreads = this._knownE2EEThreads || new Set();
            this._knownE2EEGroups = this._knownE2EEGroups || new Set();
            this._knownE2EEThreads.add(normalizedThreadId);
            if (msg.isGroup || String(msg.threadId || "").endsWith("@g.us")) this._knownE2EEGroups.add(normalizedThreadId);
            if (msg.id) boundedSet(this._msgThreadMap, String(msg.id), normalizedThreadId, 500);
            if (msg.replyTo && msg.replyTo.messageId) boundedSet(this._msgThreadMap, String(msg.replyTo.messageId), normalizedThreadId, 500);

            var mentions = {};
            if (Array.isArray(msg.mentions)) {
                msg.mentions.forEach(function(m) {
                    if (m && m.id) mentions[m.id] = m.text || "@" + m.id;
                });
            } else if (msg.mentions && typeof msg.mentions === "object") {
                mentions = msg.mentions;
            }

            const isReply = !!(msg.replyTo && msg.replyTo.messageId);
            if (msg.kind === "reaction") {
                this._messageCallback(null, {
                    type: "message_reaction",
                    threadID: normalizedThreadId,
                    messageID: msg.targetId,
                    reaction: msg.reaction,
                    senderID: msg.senderId || senderID,
                    userID: msg.senderId || senderID,
                    isE2EE: true
                });
                return;
            }

            const event = {
                type:        isReply ? "message_reply" : "message",
                senderID,
                threadID:    normalizedThreadId,
                body:        msg.text || "",
                isE2EE:      true,
                isGroup:     !!msg.isGroup,
                timestamp:   msg.timestampMs || Date.now(),
                messageID:   msg.id || "",
                attachments: [],
                mentions,
                args:        (msg.text || "").trim().split(/\s+/).filter(Boolean),
            };

            if (!event.isGroup && normalizedThreadId) {
                this.ctx.threadTypes = this.ctx.threadTypes || {};
                this.ctx.threadTypes[String(normalizedThreadId)] = 'dm';
            }

            const ownMeta = this._mediaCache.get(String(msg.id));
            if (ownMeta) {
                try {
                    const url = await this.resolveAttachment(ownMeta);
                    event.attachments = [{
                        type: ownMeta.kind === "image" ? "photo" : ownMeta.kind === "video" ? "video" : ownMeta.kind === "audio" ? "audio" : "file",
                        ID: event.messageID,
                        url,
                        isE2EE: true,
                        filename: ownMeta.fileName,
                        width: ownMeta.width,
                        height: ownMeta.height
                    }];
                } catch (err) {
                    logger.error("E2EE", "[media-resolve] failed to resolve own attachment: " + (err && err.message ? err.message : String(err)));
                }
            }

            if (isReply) {
                const replyText = msg.replyTo.text || this._msgTextCache.get(String(msg.replyTo.messageId)) || "";
                event.messageReply = {
                    messageID: msg.replyTo.messageId,
                    senderID:  msg.replyTo.senderId || "",
                    threadID:  normalizedThreadId,
                    body:      replyText,
                    args:      replyText.trim().split(/\s+/).filter(Boolean),
                    isE2EE:    true,
                    isGroup:   !!msg.isGroup,
                    mentions:  {},
                    attachments: []
                };

                const repliedMeta = this._mediaCache.get(String(msg.replyTo.messageId));
                if (repliedMeta) {
                    try {
                        const url = await this.resolveAttachment(repliedMeta);
                        event.messageReply.attachments = [{
                            type: repliedMeta.kind === "image" ? "photo" : repliedMeta.kind === "video" ? "video" : repliedMeta.kind === "audio" ? "audio" : "file",
                            ID: msg.replyTo.messageId,
                            url,
                            isE2EE: true,
                            filename: repliedMeta.fileName,
                            width: repliedMeta.width,
                            height: repliedMeta.height
                        }];
                    } catch (err) {
                        logger.error("E2EE", "[media-resolve] failed to resolve replied attachment: " + (err && err.message ? err.message : String(err)));
                    }
                }
            }

            this._messageCallback(null, event);
        });

        this.client.onEvent("e2ee_reaction", (r) => {
            if (!this._messageCallback) return;
            const threadID = r.chatJid ? String(r.chatJid).split("@")[0].split(".")[0] : "";
            const senderID = r.senderId || (r.senderJid ? String(r.senderJid).split(".")[0] : "");
            this._messageCallback(null, {
                type: "message_reaction",
                threadID,
                messageID: r.messageId,
                reaction: r.reaction,
                senderID,
                userID: senderID,
                isE2EE: true
            });
        });

        this.client.onEvent("error", (err) => {
            if (err && (err.code === 1 || (err.message && err.message.includes("old counter")))) return;
            logger.error("E2EE", "E2EE error: " + (err && err.message ? err.message : String(err)));
        });

        this.connected = true;
        logger.success("E2EE", "E2EE active — single-engine (FME v0.1.12), no second login");
        return { userId: resolvedUserId || userId };
    }

    ensureConnected() {
        if (!this.connected || !this.client) {
            throw new Error("E2EE not connected. Call api.connectE2EE() first.");
        }
    }

    isConnected() {
        return this.connected;
    }

    // ─── Send API ────────────────────────────────────────────────────────

    async sendMessage(threadId, msg, replyToMessageId) {
        this.ensureConnected();

        const text = typeof msg === "string" ? msg : (msg && msg.body != null ? String(msg.body) : "");
        const attachment = (msg && typeof msg === "object") ? (msg.attachment || null) : null;

        this._msgThreadMap = this._msgThreadMap || new Map();
        this._msgTextCache = this._msgTextCache || new Map();
        this._knownE2EEGroups = this._knownE2EEGroups || new Set();

        if (!attachment) {
            const result = await this.client.sendMessage({ threadId, text, replyToMessageId });
            if (result && result.messageId) {
                boundedSet(this._msgThreadMap, String(result.messageId), threadId, 500);
                if (text) boundedSet(this._msgTextCache, String(result.messageId), text, 500);
            }
            return result;
        }

        const path = require("path");
        let mime;
        try { mime = require("mime"); } catch (_) {}

        const list = Array.isArray(attachment) ? attachment : [attachment];
        const results = [];

        for (const stream of list) {
            const data = await _streamToBuffer(stream, MAX_E2EE_ATTACHMENT_BYTES);
            let fileName = (stream.path ? path.basename(String(stream.path)) : null);
            let mimeType = fileName ? ((mime && mime.getType(fileName)) || _guessMime(fileName)) : null;

            if (!fileName || !mimeType || mimeType === "application/octet-stream") {
                const sniffed = _sniffMime(data);
                if (sniffed) {
                    mimeType = sniffed.mimeType;
                    if (!fileName) fileName = "file." + sniffed.ext;
                } else {
                    fileName = fileName || "file.bin";
                    mimeType = mimeType || "application/octet-stream";
                }
            } else if (mimeType.startsWith("image/") || mimeType.startsWith("video/") || mimeType.startsWith("audio/")) {
                const sniffed = _sniffMime(data);
                if (sniffed && sniffed.mimeType !== mimeType) {
                    logger.error("E2EE", "[media-mismatch] filename says " + mimeType + " but content is actually " + sniffed.mimeType + " (" + fileName + ") — using real content type");
                    mimeType = sniffed.mimeType;
                }
            }

            const dims = mimeType.startsWith("image/") ? _getImageDimensions(data, mimeType) : null;

            let mediaType;
            if (mimeType.startsWith("image/")) mediaType = "image";
            else if (mimeType.startsWith("video/")) mediaType = "video";
            else if (mimeType.startsWith("audio/")) mediaType = "audio";
            else mediaType = "document";

            const input = { threadId, data, fileName, mimeType, caption: text || undefined, replyToMessageId,
                width: dims ? dims.width : undefined, height: dims ? dims.height : undefined };

            let result;
            try {
                if (mediaType === "image") result = await this.client.sendImage(input);
                else if (mediaType === "video") result = await this.client.sendVideo(input);
                else if (mediaType === "audio") result = await this.client.sendAudio(input);
                else result = await this.client.sendFile(input);
            } catch (err) {
                if (_nativeFallbackEnabled()) {
                    logger.error("E2EE", "[native-fallback] FME media send failed, trying native fallback (device-kick risk): " + (err && err.message ? err.message : String(err)));
                    const appState = this.api.getAppState();
                    const isGroupAttachment = this._knownE2EEGroups.has(String(threadId));
                    result = await nativeMediaBridge.sendMedia(appState, threadId, mediaType, data, mimeType, {
                        caption: text || undefined,
                        width: dims ? dims.width : undefined,
                        height: dims ? dims.height : undefined,
                        fileName,
                        replyToId: replyToMessageId,
                        isGroup: isGroupAttachment
                    });
                } else {
                    throw err;
                }
            }
            if (result && result.messageId) {
                boundedSet(this._msgThreadMap, String(result.messageId), threadId, 500);
                this._mediaCache = this._mediaCache || new Map();
                boundedSet(this._mediaCache, String(result.messageId), {
                    kind: mediaType,
                    localBuffer: data,
                    mimeType,
                    fileName,
                    width: dims ? dims.width : undefined,
                    height: dims ? dims.height : undefined
                }, 50);
            }
            results.push(result);
        }

        return results.length === 1 ? results[0] : results;
    }

    /**
     * Downloads + decrypts an incoming E2EE media attachment and returns a
     * short-lived local HTTP URL for it.
     */
    async resolveAttachment(meta) {
        if (!meta) throw new Error("Invalid E2EE attachment metadata");

        if (meta.localBuffer) {
            return localMediaServer.serveBuffer(meta.localBuffer, meta.mimeType);
        }

        if (!meta.directPath || !meta.mediaKey) throw new Error("Invalid E2EE attachment metadata");

        const host = process.env.FB_E2EE_MEDIA_DOWNLOAD_HOST || "rupload.facebook.com";
        const fullUrl = meta.directPath.startsWith("http") ? meta.directPath : "https://" + host + meta.directPath;

        const result = await this.client.downloadMedia({
            directPath: fullUrl,
            mediaKey: Buffer.from(meta.mediaKey).toString("base64"),
            mediaSha256: meta.fileSHA256 ? Buffer.from(meta.fileSHA256).toString("base64") : undefined,
            mediaEncSha256: meta.fileEncSHA256 ? Buffer.from(meta.fileEncSHA256).toString("base64") : undefined,
            mediaType: meta.kind,
            mimeType: meta.mimeType
        });

        const buffer = Buffer.isBuffer(result) ? result : (result && result.data ? result.data : null);
        if (!buffer) throw new Error("downloadMedia returned no data");

        return localMediaServer.serveBuffer(buffer, meta.mimeType);
    }

    isKnownE2EEGroup(threadId) {
        return !!(this._knownE2EEGroups && this._knownE2EEGroups.has(String(threadId)));
    }

    getKnownThreads() {
        return this._knownE2EEThreads ? Array.from(this._knownE2EEThreads) : [];
    }

    async markRead(threadId, watermarkTs) {
        this.ensureConnected();
        if (typeof this.client.markAsRead === "function") {
            return this.client.markAsRead({ threadId, watermarkTs });
        }
        // FME v0.1.12 may not expose markRead; no-op rather than invoking native.
        return undefined;
    }

    getThreadIdForMessage(messageId) {
        return (this._msgThreadMap && this._msgThreadMap.get(String(messageId))) || undefined;
    }

    getSenderJid(messageId) {
        return (this._senderJidMap && this._senderJidMap.get(String(messageId))) || undefined;
    }

    async sendReaction(threadId, messageId, reaction, senderJid) {
        this.ensureConnected();
        if (!senderJid) senderJid = this.getSenderJid(messageId);
        try {
            return await this.client.sendReaction({ threadId, messageId, reaction, senderJid });
        } catch (err) {
            if (_nativeFallbackEnabled()) {
                logger.error("E2EE", "[native-fallback] reaction failed, trying native (device-kick risk): " + (err && err.message ? err.message : String(err)));
                const isGroup = this._knownE2EEGroups && this._knownE2EEGroups.has(String(threadId));
                return nativeMediaBridge.sendReaction(this.api.getAppState(), threadId, messageId, senderJid, reaction, isGroup);
            }
            throw err;
        }
    }

    async sendTyping(threadId, isTyping) {
        this.ensureConnected();
        return this.client.sendTyping({ threadId, isTyping: isTyping !== false });
    }

    async unsendMessage(messageId, threadId) {
        this.ensureConnected();
        try {
            return await this.client.unsendMessage({ messageId, threadId });
        } catch (err) {
            if (_nativeFallbackEnabled()) {
                logger.error("E2EE", "[native-fallback] unsend failed, trying native (device-kick risk): " + (err && err.message ? err.message : String(err)));
                const isGroup = this._knownE2EEGroups && this._knownE2EEGroups.has(String(threadId));
                return nativeMediaBridge.unsendMessage(this.api.getAppState(), threadId, messageId, isGroup);
            }
            throw err;
        }
    }

    async editMessage(threadId, messageId, newText) {
        this.ensureConnected();
        try {
            return await this.client.editMessage({ threadId, messageId, newText });
        } catch (err) {
            if (_nativeFallbackEnabled()) {
                logger.error("E2EE", "[native-fallback] edit failed, trying native (device-kick risk): " + (err && err.message ? err.message : String(err)));
                return nativeMediaBridge.editMessage(this.api.getAppState(), messageId, newText);
            }
            throw err;
        }
    }

    // ─── Receive API ─────────────────────────────────────────────────────

    onMessage(callback) {
        this._messageCallback = callback;
    }

    // ─── Info / lifecycle ────────────────────────────────────────────────

    getPublicKeys() {
        return {
            info: "Keys managed by vendored FME engine (Signal Protocol / Noise handshake).",
            note: "Identity + device keys are stored in the device-store file. Do NOT delete it.",
        };
    }

    async disconnect() {
        if (this._zaoReconnectTimer) { clearTimeout(this._zaoReconnectTimer); this._zaoReconnectTimer = null; }
        if (this._zaoReconnectGeneration != null) { this._zaoReconnectGeneration += 1; }
        this.connected = false; // set first so the disconnect handler won't queue a reconnect
        this._connectPromise = null;
        if (this.client) {
            try { await this.client.disconnect(); } catch (_) {}
        }
        logger.info("E2EE", "E2EE disconnected.");
    }
}

module.exports = { E2EEBridge };

// ─────────────────────────────────────────────────────────────────────────────
// Private helpers
// ─────────────────────────────────────────────────────────────────────────────

const MAX_E2EE_ATTACHMENT_BYTES = 20 * 1024 * 1024; // 20MB hard ceiling

function _streamToBuffer(stream, maxBytes) {
    return new Promise(function (resolve, reject) {
        var chunks = [];
        var total = 0;
        var aborted = false;
        stream.on("data", function (c) {
            if (aborted) return;
            total += c.length;
            if (maxBytes && total > maxBytes) {
                aborted = true;
                if (typeof stream.destroy === "function") stream.destroy();
                reject(new Error("Attachment too large (>" + (maxBytes / 1024 / 1024).toFixed(0) + "MB) — refusing to buffer it in memory for E2EE send."));
                return;
            }
            chunks.push(c);
        });
        stream.on("end", function () { if (!aborted) resolve(Buffer.concat(chunks)); });
        stream.on("error", function (err) { if (!aborted) reject(err); });
    });
}

function _guessMime(fileName) {
    var ext = (fileName || "").split(".").pop().toLowerCase();
    var map = {
        jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", gif: "image/gif",
        webp: "image/webp", mp4: "video/mp4", mov: "video/quicktime",
        avi: "video/x-msvideo", mkv: "video/x-matroska",
        mp3: "audio/mpeg", ogg: "audio/ogg", wav: "audio/wav",
        m4a: "audio/mp4", aac: "audio/aac", opus: "audio/ogg; codecs=opus",
        pdf: "application/pdf", zip: "application/zip"
    };
    return map[ext] || "application/octet-stream";
}

function _sniffMime(buf) {
    if (!buf || buf.length < 12) return null;
    if (buf[0] === 0x49 && buf[1] === 0x44 && buf[2] === 0x33) return { mimeType: "audio/mpeg", ext: "mp3" };
    if (buf[0] === 0xFF && (buf[1] & 0xE0) === 0xE0) return { mimeType: "audio/mpeg", ext: "mp3" };
    if (buf.slice(0, 4).toString("ascii") === "RIFF" && buf.slice(8, 12).toString("ascii") === "WAVE")
        return { mimeType: "audio/wav", ext: "wav" };
    if (buf.slice(0, 4).toString("ascii") === "OggS") return { mimeType: "audio/ogg", ext: "ogg" };
    if (buf.slice(4, 8).toString("ascii") === "ftyp") {
        var brand = buf.slice(8, 12).toString("ascii");
        if (brand.indexOf("M4A") !== -1) return { mimeType: "audio/mp4", ext: "m4a" };
        var hasVideoTrack = false, hasAudioTrack = false;
        var idx = 0;
        while ((idx = buf.indexOf("hdlr", idx, "ascii")) !== -1) {
            var handlerType = buf.slice(idx + 8, idx + 12).toString("ascii");
            if (handlerType === "vide") hasVideoTrack = true;
            if (handlerType === "soun") hasAudioTrack = true;
            idx += 4;
        }
        if (hasVideoTrack) return { mimeType: "video/mp4", ext: "mp4" };
        if (hasAudioTrack) return { mimeType: "audio/mp4", ext: "m4a" };
        return { mimeType: "video/mp4", ext: "mp4" };
    }
    if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4E && buf[3] === 0x47)
        return { mimeType: "image/png", ext: "png" };
    if (buf[0] === 0xFF && buf[1] === 0xD8 && buf[2] === 0xFF) return { mimeType: "image/jpeg", ext: "jpg" };
    if (buf.slice(0, 3).toString("ascii") === "GIF") return { mimeType: "image/gif", ext: "gif" };
    if (buf.slice(0, 4).toString("ascii") === "RIFF" && buf.slice(8, 12).toString("ascii") === "WEBP")
        return { mimeType: "image/webp", ext: "webp" };
    if (buf.slice(0, 4).toString("ascii") === "%PDF") return { mimeType: "application/pdf", ext: "pdf" };
    return null;
}

function _getImageDimensions(buf, mimeType) {
    try {
        if (mimeType === "image/png" && buf.length >= 24) {
            return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
        }
        if (mimeType === "image/gif" && buf.length >= 10) {
            return { width: buf.readUInt16LE(6), height: buf.readUInt16LE(8) };
        }
        if (mimeType === "image/jpeg") {
            let offset = 2;
            while (offset < buf.length) {
                if (buf[offset] !== 0xFF) break;
                const marker = buf[offset + 1];
                if (marker === 0xD8 || marker === 0x01 || (marker >= 0xD0 && marker <= 0xD9)) {
                    offset += 2;
                    continue;
                }
                const segLength = buf.readUInt16BE(offset + 2);
                if (marker >= 0xC0 && marker <= 0xCF && marker !== 0xC4 && marker !== 0xC8 && marker !== 0xCC) {
                    return { height: buf.readUInt16BE(offset + 5), width: buf.readUInt16BE(offset + 7) };
                }
                offset += 2 + segLength;
            }
        }
    } catch (_) {}
    return null;
}
