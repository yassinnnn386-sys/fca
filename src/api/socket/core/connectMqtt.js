"use strict";
/**
 * MQTT/WebSocket listener for Facebook Messenger real-time events.
 * Connects to edge-chat.facebook.com, subscribes to topics, parses deltas and typing/presence.
 */
const { formatID } = require("../../../utils/format");
const { getDefaultUserAgent } = require("../../../utils/fingerprint");
const capture = require("../../../utils/request/capture");

const DEFAULT_RECONNECT_DELAY_MS = 2000;
const MAX_RECONNECT_DELAY_MS = 60000;
const T_MS_WAIT_TIMEOUT_MS = 8000;
const SUBACK_WAIT_TIMEOUT_MS = 5000;

module.exports = function createListenMqtt(deps) {
  const { WebSocket, mqtt, HttpsProxyAgent, buildStream, buildProxy,
    topics, parseDelta, getTaskResponseData, logger, emitAuth
  } = deps;

  return function listenMqtt(defaultFuncs, api, ctx, globalCallback) {

    function scheduleReconnect(delayMs) {
      const base = (ctx._mqttOpt && ctx._mqttOpt.reconnectDelayMs) || DEFAULT_RECONNECT_DELAY_MS;
      if (ctx._reconnectTimer) {
        logger("mqtt reconnect already scheduled", "warn");
        return; // debounce
      }
      if (ctx._ending || ctx.loggedIn === false) {
        logger("mqtt reconnect skipped - ending/logged out", "warn");
        return;
      }
      // Exponential backoff (base → 60s) with jitter. A flat 2s retry turns a
      // Facebook-side hiccup into a request storm, which itself raises the
      // account's risk score and can end in a logout.
      ctx._reconnectAttempts = (ctx._reconnectAttempts || 0) + 1;
      const exp = Math.min(base * Math.pow(2, ctx._reconnectAttempts - 1), MAX_RECONNECT_DELAY_MS);
      const jitter = Math.floor(Math.random() * 400);
      const ms = typeof delayMs === "number" ? delayMs : (exp + jitter);
      logger(`mqtt will reconnect in ${ms}ms (attempt ${ctx._reconnectAttempts})`, "warn");
      ctx._reconnectTimer = setTimeout(() => {
        ctx._reconnectTimer = null;
        if (!ctx._ending && ctx.loggedIn !== false) {
          listenMqtt(defaultFuncs, api, ctx, globalCallback);
        }
      }, ms);
    }
    function isEndingLikeError(msg) {
      return /No subscription existed|client disconnecting|socket hang up|ECONNRESET/i.test(msg || "");
    }

    // Default to online unless explicitly disabled — GoatBot's optionsFca
    // has no `online` key, which used to make this undefined (falsy), so the
    // account sat permanently "inactive" while actively sending messages.
    const chatOn = ctx.globalOptions.online !== false;
    const sessionID = Math.floor(Math.random() * Number.MAX_SAFE_INTEGER) + 1;
    const username = {
      u: ctx.userID, s: sessionID, chat_on: chatOn, fg: false, d: ctx.clientId,
      ct: "websocket", aid: 219994525426954, aids: null, mqtt_sid: "",
      cp: 3, ecp: 10, st: [], pm: [], dc: "", no_auto_fg: true, gas: null, pack: [], p: null, php_override: ""
    };

    const cookies = api.getCookies();
    let host;
    if (ctx.mqttEndpoint) host = `${ctx.mqttEndpoint}&sid=${sessionID}&cid=${ctx.clientId}`;
    else if (ctx.region) host = `wss://edge-chat.facebook.com/chat?region=${ctx.region.toLowerCase()}&sid=${sessionID}&cid=${ctx.clientId}`;
    else host = `wss://edge-chat.facebook.com/chat?sid=${sessionID}&cid=${ctx.clientId}`;

    const options = {
      clientId: "mqttwsclient",
      protocolId: "MQIsdp",
      protocolVersion: 3,
      username: JSON.stringify(username),
      clean: true,
      wsOptions: {
        headers: {
          Cookie: cookies,
          Origin: "https://www.facebook.com",
          "User-Agent": ctx.globalOptions.userAgent || getDefaultUserAgent(),
          Referer: "https://www.facebook.com/",
          Host: "edge-chat.facebook.com",
          Connection: "Upgrade",
          Pragma: "no-cache",
          "Cache-Control": "no-cache",
          Upgrade: "websocket",
          "Sec-WebSocket-Version": "13",
          "Accept-Encoding": "gzip, deflate, br",
          // Must match the HTTP layer's Accept-Language (src/utils/headers.js)
          // — a hardcoded different value here made the WS handshake and the
          // HTTP requests disagree about the same "browser".
          "Accept-Language": ctx.globalOptions.acceptLanguage || "en-US,en;q=0.9,vi;q=0.8",
          "Sec-WebSocket-Extensions": "permessage-deflate; client_max_window_bits"
        },
        origin: "https://www.facebook.com",
        protocolVersion: 13,
        binaryType: "arraybuffer"
      },
      keepalive: 30,
      reschedulePings: true,
      reconnectPeriod: 0,
      connectTimeout: 12000
    };
    if (ctx.globalOptions.proxy !== undefined) {
      const agent = new HttpsProxyAgent(ctx.globalOptions.proxy);
      options.wsOptions.agent = agent;
    }

    ctx.mqttClient = new mqtt.Client(
      () => buildStream(options, new WebSocket(host, options.wsOptions), buildProxy()),
      options
    );
    const mqttClient = ctx.mqttClient;

    mqttClient.on("error", function (err) {
      const msg = String(err && err.message ? err.message : err || "");
      // The mqtt.js lib misparses Facebook's PUBACK flags; this is benign and
      // messages still flow, so it is not recorded as an error event.
      const benign = /Invalid header flag bits|must be 0x0 for puback/i.test(msg);
      if (!benign) {
        capture.captureEvent("mqtt_error", { message: msg, ending: !!ctx._ending, cycling: !!ctx._cycling });
      }
      if ((ctx._ending || ctx._cycling) && /No subscription existed|client disconnecting/i.test(msg)) {
        logger(`mqtt expected during shutdown: ${msg}`, "info");
        return;
      }

      if (/Invalid header flag bits|must be 0x0 for puback/i.test(msg)) {
        logger(`mqtt puback ignored: ${msg}`, "debug");
        return;
      }

      if (/Not logged in|Not logged in.|blocked the login|401|403/i.test(msg)) {
        ctx.loggedIn = false;
        try {
          if (mqttClient && mqttClient.connected) {
            mqttClient.end(true);
          }
        } catch (_) { }
        return emitAuth(ctx, api, globalCallback,
          /blocked/i.test(msg) ? "login_blocked" : "not_logged_in",
          msg
        );
      }
      logger(`mqtt error: ${msg}`, "error");
      try {
        if (mqttClient && mqttClient.connected) {
          mqttClient.end(true);
        }
      } catch (_) { }
      if (ctx._ending || ctx._cycling) return;

      if (ctx.globalOptions.autoReconnect && !ctx._ending) {
        logger("mqtt autoReconnect listenMqtt() with backoff", "warn");
        scheduleReconnect();
      } else {
        globalCallback({ type: "stop_listen", error: msg || "Connection refused" }, null);
      }
    });

    mqttClient.on("connect", function () {
      capture.captureEvent("mqtt_connect", { host, attempt: ctx._reconnectAttempts || 0 });
      if (process.env.OnStatus === undefined) {
        logger("fca-unofficial", "debug");
        process.env.OnStatus = true;
      }
      ctx._cycling = false;
      // NB: do NOT reset the reconnect backoff here. A TCP/WS "connect" is not
      // a working session — Facebook accepts the socket and then never sends
      // /t_ms (e.g. while the account is checkpointed), so the listener cycles
      // every T_MS_WAIT_TIMEOUT_MS. Resetting here made the backoff flat (~2s)
      // and turned one bad session into a connect storm, which itself raises
      // the account's risk score. The backoff is reset only when the session
      // is proven usable — i.e. when /t_ms actually arrives (see tmsWait).

      // Publish the sync queue only AFTER Facebook ACKs the subscriptions
      // (SUBACK). Publishing before the subscription existed made Facebook
      // close the socket with "No subscription existed". A safety timeout
      // still publishes if the broker never calls back, so a dropped SUBACK
      // can't wedge the listener.
      let published = false;
      const publishSync = () => {
        if (published || ctx._ending) return;
        published = true;

        const queue = {
          sync_api_version: 11, max_deltas_able_to_process: 100, delta_batch_size: 500,
          encoding: "JSON", entity_fbid: ctx.userID, initial_titan_sequence_id: ctx.lastSeqId, device_params: null
        };
        const topic = ctx.syncToken ? "/messenger_sync_get_diffs" : "/messenger_sync_create_queue";
        if (ctx.syncToken) { queue.last_seq_id = ctx.lastSeqId; queue.sync_token = ctx.syncToken; }
        mqttClient.publish(topic, JSON.stringify(queue), { qos: 1, retain: false });
        mqttClient.publish("/foreground_state", JSON.stringify({ foreground: chatOn }), { qos: 1 });
        mqttClient.publish("/set_client_settings", JSON.stringify({ make_user_available_when_in_foreground: true }), { qos: 1 });
        let rTimeout = setTimeout(function () {
          rTimeout = null;
          if (ctx._ending) {
            logger("mqtt t_ms timeout skipped - ending", "warn");
            return;
          }
          logger("mqtt t_ms timeout, cycling", "warn");
          try {
            if (mqttClient && mqttClient.connected) {
              mqttClient.end(true);
            }
          } catch (_) { }
          scheduleReconnect();
        }, T_MS_WAIT_TIMEOUT_MS);

        // Store timeout reference for cleanup
        ctx._rTimeout = rTimeout;

        ctx.tmsWait = function () {
          if (rTimeout) {
            clearTimeout(rTimeout);
            rTimeout = null;
          }
          if (ctx._rTimeout) {
            delete ctx._rTimeout;
          }
          // /t_ms is the proof the session is actually usable: reset the
          // reconnect backoff only here, so a socket that connects but never
          // delivers keeps backing off instead of storming.
          ctx._reconnectAttempts = 0;
          if (ctx.globalOptions.emitReady) globalCallback({ type: "ready", error: null });
          delete ctx.tmsWait;
        };
      };

      let pending = topics.length;
      const subackTimeout = setTimeout(publishSync, SUBACK_WAIT_TIMEOUT_MS);
      if (subackTimeout.unref) subackTimeout.unref();
      const onSub = () => {
        if (--pending <= 0) {
          clearTimeout(subackTimeout);
          publishSync();
        }
      };
      topics.forEach(t => {
        try {
          mqttClient.subscribe(t, onSub);
        } catch (_) {
          onSub();
        }
      });
      if (topics.length === 0) {
        clearTimeout(subackTimeout);
        publishSync();
      }
    });

    mqttClient.on("message", function (topic, message) {
      if (ctx._ending) return; // Ignore messages if ending
      ctx.lastMqttActivity = Date.now(); // packet-level liveness for the heartbeat
      try {
        let jsonMessage = Buffer.isBuffer(message) ? Buffer.from(message).toString() : message;
        // Stale sync cursor: Facebook returns a plain-text control string instead
        // of JSON. Reset sync state and force a fresh seqID/sync negotiation.
        if (typeof jsonMessage === "string" && jsonMessage.indexOf("IRIS_CURSOR_LIMIT") !== -1) {
          if (ctx._ending || ctx._cycling) return;
          logger("mqtt IRIS_CURSOR_LIMIT received; resetting sync cursor and reconnecting for fresh seqID", "warn");
          ctx.syncToken = undefined;
          ctx.lastSeqId = null;
          ctx.t_mqttCalled = false;
          try { mqttClient.end(true); } catch (_) {}
          if (typeof scheduleReconnect === "function") scheduleReconnect();
          return;
        }
        try {
          jsonMessage = JSON.parse(jsonMessage);
        } catch (parseErr) {
          logger(`mqtt message parse error for topic ${topic}: ${parseErr && parseErr.message ? parseErr.message : String(parseErr)}`, "warn");
          jsonMessage = {};
        }

        if (jsonMessage.type === "jewel_requests_add") {
          globalCallback(null, { type: "friend_request_received", actorFbId: jsonMessage.from.toString(), timestamp: Date.now().toString() });
        } else if (jsonMessage.type === "jewel_requests_remove_old") {
          globalCallback(null, { type: "friend_request_cancel", actorFbId: jsonMessage.from.toString(), timestamp: Date.now().toString() });
        } else if (topic === "/t_ms") {
          if (ctx.tmsWait && typeof ctx.tmsWait == "function") ctx.tmsWait();
          if (jsonMessage.firstDeltaSeqId && jsonMessage.syncToken) {
            ctx.lastSeqId = jsonMessage.firstDeltaSeqId;
            ctx.syncToken = jsonMessage.syncToken;
          }
          if (jsonMessage.lastIssuedSeqId) ctx.lastSeqId = parseInt(jsonMessage.lastIssuedSeqId);
          for (const dlt of (jsonMessage.deltas || [])) {
            parseDelta(defaultFuncs, api, ctx, globalCallback, { delta: dlt });
          }
        } else if (topic === "/thread_typing" || topic === "/orca_typing_notifications") {
          const typ = {
            type: "typ",
            isTyping: !!jsonMessage.state,
            from: jsonMessage.sender_fbid.toString(),
            threadID: formatID((jsonMessage.thread || jsonMessage.sender_fbid).toString())
          };
          globalCallback(null, typ);
        } else if (topic === "/orca_presence") {
          if (!ctx.globalOptions.updatePresence) {
            for (const data of (jsonMessage.list || [])) {
              const presence = { type: "presence", userID: String(data.u), timestamp: data.l * 1000, statuses: data.p };
              globalCallback(null, presence);
            }
          }
        } else if (topic === "/ls_resp") {
          const parsedPayload = JSON.parse(jsonMessage.payload);
          const reqID = jsonMessage.request_id;
          const tasks = ctx.tasks;
          if (tasks && tasks instanceof Map && tasks.has(reqID)) {
            const taskData = tasks.get(reqID);
            const { type: taskType, callback: taskCallback } = taskData;
            const taskRespData = getTaskResponseData(taskType, parsedPayload);
            if (taskRespData == null) taskCallback("error", null);
            else taskCallback(null, Object.assign({ type: taskType, reqID }, taskRespData));
          }
        }
      } catch (ex) {
        const errMsg = ex && ex.message ? ex.message : String(ex || "Unknown error");
        logger(`mqtt message handler error: ${errMsg}`, "error");
        // Don't crash on message parsing errors, just log and continue
      }
    });

    mqttClient.on("close", function () {
      if (ctx._ending || ctx._cycling) {
        logger("mqtt close expected", "info");
        return;
      }
      logger("mqtt connection closed", "warn");
      if (ctx.globalOptions.autoReconnect && !ctx._ending && ctx.loggedIn !== false) {
        scheduleReconnect();
      }
    });

    mqttClient.on("disconnect", () => {
      if (ctx._ending || ctx._cycling) {
        logger("mqtt disconnect expected", "info");
        return;
      }
      logger("mqtt disconnected", "warn");
      if (ctx.globalOptions.autoReconnect && !ctx._ending && ctx.loggedIn !== false) {
        scheduleReconnect();
      }
    });
  };
};
