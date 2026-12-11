"use strict";

const logger = require("../../../func/logger");
const { makeParsable } = require("./textUtils");
const { delay, createEmit, headerOf, buildUrl, formatCookie } = require("./helpers");
const { createMaybeAutoLogin } = require("./autoLogin");
const { dismissAutomatedBehaviorWarning } = require("./scrapingWarning");
const { globalAntiSuspension } = require("../antiSuspension");

/**
 * Trả về hàm async (res) => parsed | throw.
 * Xử lý: retry 5xx, parse JSON, redirect, cookie/DTSG, checkpoint và auto login.
 */
function parseAndCheckLogin(ctx, http, retryCount = 0) {
  const emit = createEmit(ctx);
  const helpers = { buildUrl, headerOf, formatCookie };
  const maybeAutoLogin = createMaybeAutoLogin(ctx, http, helpers, emit, parseAndCheckLogin);

  return async function handleResponse(res) {
    const status = res?.status ?? 0;

    // Retry khi 5xx
    if (status >= 500 && status < 600) {
      if (retryCount >= 5) {
        const err = new Error(
          "Request retry failed. Check the `res` and `statusCode` property on this error."
        );
        err.statusCode = status;
        err.res = res?.data;
        err.error =
          "Request retry failed. Check the `res` and `statusCode` property on this error.";
        logger(`parseAndCheckLogin: Max retries (5) reached for status ${status}`, "error");
        throw err;
      }
      const baseDelay = retryCount === 0 ? 1500 : 1000 * Math.pow(2, retryCount);
      const jitter = Math.floor(Math.random() * 200);
      const retryTime = Math.min(baseDelay + jitter, 10000);
      const method = String(res?.config?.method || "GET").toUpperCase();
      const url = buildUrl(res?.config);
      logger(
        `parseAndCheckLogin: [${method}] ${url || "(no url)"} -> Retrying request (attempt ${
          retryCount + 1
        }/5) after ${retryTime}ms for status ${status}`,
        "warn"
      );
      await delay(retryTime);
      const ctype = String(
        headerOf(res?.config?.headers, "content-type") || ""
      ).toLowerCase();
      const isMultipart = ctype.includes("multipart/form-data");
      const payload = res?.config?.data;
      const params = res?.config?.params;
      const nextRetry = retryCount + 1;
      try {
        if (method === "GET") {
          const newData = await http.get(url, ctx.jar, params || null, ctx.globalOptions, ctx);
          return await parseAndCheckLogin(ctx, http, nextRetry)(newData);
        }
        if (isMultipart) {
          const newData = await http.postFormData(
            url,
            ctx.jar,
            payload,
            params,
            ctx.globalOptions,
            ctx
          );
          return await parseAndCheckLogin(ctx, http, nextRetry)(newData);
        }
        const newData = await http.post(url, ctx.jar, payload, ctx.globalOptions, ctx);
        return await parseAndCheckLogin(ctx, http, nextRetry)(newData);
      } catch (retryErr) {
        if (
          retryErr?.code === "ERR_INVALID_CHAR" ||
          (retryErr?.message && retryErr.message.includes("Invalid character in header"))
        ) {
          logger(
            `parseAndCheckLogin: Invalid header detected, aborting retry. Error: ${retryErr.message}`,
            "error"
          );
          const err = new Error(
            "Invalid header content detected. Request aborted to prevent crash."
          );
          err.error = "Invalid header content";
          err.statusCode = status;
          err.res = res?.data;
          err.originalError = retryErr;
          throw err;
        }
        if (nextRetry >= 5) {
          logger(
            `parseAndCheckLogin: Max retries reached, returning error instead of crashing`,
            "error"
          );
          const err = new Error(
            "Request retry failed after 5 attempts. Check the `res` and `statusCode` property on this error."
          );
          err.statusCode = status;
          err.res = res?.data;
          err.error = "Request retry failed after 5 attempts";
          err.originalError = retryErr;
          throw err;
        }
        return await parseAndCheckLogin(ctx, http, nextRetry)(res);
      }
    }

    if (status === 404) return;
    if (status !== 200) {
      const err = new Error(
        "parseAndCheckLogin got status code: " +
          status +
          ". Bailing out of trying to parse response."
      );
      err.statusCode = status;
      err.res = res?.data;
      throw err;
    }

    const resBodyRaw = res?.data;
    const body = typeof resBodyRaw === "string" ? makeParsable(resBodyRaw) : resBodyRaw;
    let parsed;
    try {
      parsed = typeof body === "object" && body !== null ? body : JSON.parse(body);
    } catch (e) {
      const err = new Error("JSON.parse error. Check the `detail` property on this error.");
      err.error = "JSON.parse error. Check the `detail` property on this error.";
      err.detail = e;
      err.res = resBodyRaw;
      throw err;
    }

    const method = String(res?.config?.method || "GET").toUpperCase();
    if (parsed?.redirect && method === "GET") {
      const redirectRes = await http.get(parsed.redirect, ctx.jar, null, ctx.globalOptions, ctx);
      return await parseAndCheckLogin(ctx, http)(redirectRes);
    }

    // Cookie từ jsmods
    if (
      parsed?.jsmods &&
      parsed.jsmods.require &&
      Array.isArray(parsed.jsmods.require[0]) &&
      parsed.jsmods.require[0][0] === "Cookie"
    ) {
      parsed.jsmods.require[0][3][0] = String(parsed.jsmods.require[0][3][0] || "").replace(
        "_js_",
        ""
      );
      const requireCookie = parsed.jsmods.require[0][3];
      await ctx.jar.setCookie(
        formatCookie(requireCookie, "facebook"),
        "https://www.facebook.com"
      );
      await ctx.jar.setCookie(
        formatCookie(requireCookie, "messenger"),
        "https://www.messenger.com"
      );
    }

    // DTSG token
    if (parsed?.jsmods && Array.isArray(parsed.jsmods.require)) {
      for (const item of parsed.jsmods.require) {
        if (item[0] === "DTSG" && item[1] === "setToken") {
          ctx.fb_dtsg = item[3][0];
          ctx.ttstamp = "2";
          for (let j = 0; j < ctx.fb_dtsg.length; j++) ctx.ttstamp += ctx.fb_dtsg.charCodeAt(j);
          break;
        }
      }
    }

    if (parsed?.error === 1357001) {
      const err = new Error("Facebook blocked the login");
      err.error = "login_blocked";
      err.res = parsed;
      emit("loginBlocked", { res: parsed });
      throw err;
    }

    const resData = parsed;
    const resStr = JSON.stringify(resData);

    if (
      resStr.includes("XCheckpointFBScrapingWarningController") ||
      resStr.includes("601051028565049")
    ) {
      globalAntiSuspension.detectSuspensionSignal("automated behavior checkpoint scraping warning");
      emit("checkpoint", { type: "scraping_warning", res: resData });

      // "We suspect automated behaviour" is a soft, dismissible notice — it is
      // shown to logged-in users too and is NOT a login failure. Dismiss it the
      // way a human tapping "Dismiss" would, then retry the same request for the
      // real payload. Routing this through auto-login (as this used to) threw a
      // hard "Not logged in." that killed the listener and forced repeated
      // re-logins — the very traffic pattern that escalates the warning into a
      // real checkpoint / logout / suspension.
      await dismissAutomatedBehaviorWarning(ctx, http, resStr);

      // One retry, now that the warning is cleared, to fetch the real payload.
      if (retryCount < 1 && res?.config) {
        await delay(1000 + Math.floor(Math.random() * 1000));
        try {
          const cfg = res.config;
          const method = String(cfg.method || "GET").toUpperCase();
          const url = buildUrl(cfg);
          const ctype = String(headerOf(cfg.headers, "content-type") || "").toLowerCase();
          let newData;
          if (method === "GET") {
            newData = await http.get(url, ctx.jar, cfg.params || null, ctx.globalOptions, ctx);
          } else if (ctype.includes("multipart/form-data")) {
            newData = await http.postFormData(url, ctx.jar, cfg.data, cfg.params, ctx.globalOptions, ctx);
          } else {
            newData = await http.post(url, ctx.jar, cfg.data, ctx.globalOptions, ctx);
          }
          return await parseAndCheckLogin(ctx, http, retryCount + 1)(newData);
        } catch (retryErr) {
          logger(`Scraping-warning retry failed: ${retryErr && retryErr.message ? retryErr.message : String(retryErr)}`, "warn");
        }
      }

      // Could not fetch the real payload. Surface a *checkpoint* error, not a
      // fake "not logged in", so the listener backs off and retries instead of
      // tearing the session down and re-authenticating.
      const cpErr = new Error("Checkpoint scraping warning (dismissed, retry failed)");
      cpErr.error = "checkpoint_scraping_warning";
      cpErr.res = resData;
      throw cpErr;
    }
    if (
      resStr.includes("https://www.facebook.com/login.php?") ||
      String(parsed?.redirect || "").includes("login.php?")
    ) {
      return await maybeAutoLogin(resData, res?.config);
    }
    if (resStr.includes("1501092823525282")) {
      globalAntiSuspension.detectSuspensionSignal("checkpoint 282");
      logger("Bot checkpoint 282 detected, please check the account!", "error");
      const err = new Error("Checkpoint 282 detected");
      err.error = "checkpoint_282";
      err.res = resData;
      emit("checkpoint", { type: "282", res: resData });
      emit("checkpoint_282", { res: resData });
      throw err;
    }
    if (resStr.includes("828281030927956")) {
      globalAntiSuspension.detectSuspensionSignal("checkpoint 956");
      logger("Bot checkpoint 956 detected, please check the account!", "error");
      const err = new Error("Checkpoint 956 detected");
      err.error = "checkpoint_956";
      err.res = resData;
      emit("checkpoint", { type: "956", res: resData });
      emit("checkpoint_956", { res: resData });
      throw err;
    }

    return parsed;
  };
}

module.exports = {
  parseAndCheckLogin
};
