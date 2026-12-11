"use strict";

const log = require("../../../func/logAdapter");
const { parseAndCheckLogin } = require("../../utils/client");
const { dismissAutomatedBehaviorWarning } = require("../../utils/loginParser/scrapingWarning");

module.exports = function (defaultFuncs, api, ctx) {
  return function dismissScrapingWarning(callback) {
    let resolveFunc = function () {};
    let rejectFunc = function () {};
    const returnPromise = new Promise(function (resolve, reject) {
      resolveFunc = resolve;
      rejectFunc = reject;
    });

    if (!callback) {
      callback = function (err, data) {
        if (err) return rejectFunc(err);
        resolveFunc(data);
      };
    }

    Promise.resolve()
      .then(function () {
        // Shares the token set (fb_dtsg + jazoest + lsd) with the login path;
        // sending fb_dtsg alone made this mutation fail silently. `get` is
        // required too: resolveScrapingTokens fetches the home page to recover
        // missing tokens, and without it that fetch threw "http.get is not a
        // function" so the dismissal never actually ran.
        const http = {
          get: (url, jar, params, options, c) =>
            defaultFuncs.get(url, jar, params, options, c),
          post: (url, jar, form, options, c) =>
            defaultFuncs.post(url, jar, form, options, c).then(parseAndCheckLogin(ctx, defaultFuncs))
        };
        return dismissAutomatedBehaviorWarning(ctx, http, "");
      })
      .then(function (ok) {
        if (!ok) throw new Error("Could not dismiss automated-behavior warning (missing tokens)");
        return callback(null, { success: true });
      })
      .catch(function (err) {
        // Non-fatal: worst case the warning just stays on-screen, same as
        // if a human never tapped Dismiss.
        log.warn("dismissScrapingWarning", err && err.message ? err.message : String(err));
        return callback(err);
      });

    return returnPromise;
  };
};
