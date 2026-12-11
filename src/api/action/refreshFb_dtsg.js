"use strict";

const log = require("../../../func/logAdapter");
const { get } = require("../../utils/request")
const { getType } = require("../../utils/format");
const { extractDtsg, extractRequestTokens } = require("../../utils/loginParser/extractDtsg");
module.exports = function (defaultFuncs, api, ctx) {
  return function refreshFb_dtsg(obj, callback) {
    if (typeof obj === "function") {
      callback = obj;
      obj = {};
    }
    if (!obj) obj = {};
    if (getType(obj) !== "Object") {
      throw new Error("The first parameter must be an object or a callback function");
    }
    let resolveFunc, rejectFunc;
    const returnPromise = new Promise((resolve, reject) => {
      resolveFunc = resolve;
      rejectFunc = reject;
    });
    if (!callback) {
      callback = (err, data) => err ? rejectFunc(err) : resolveFunc(data);
    }
    if (Object.keys(obj).length === 0) {
      get("https://www.facebook.com/", ctx.jar, null, ctx.globalOptions, { noRef: true }).then(({ data }) => {
        const { fb_dtsg, jazoest } = extractDtsg(data);
        if (!fb_dtsg) throw new Error("Could not find fb_dtsg in HTML after requesting Facebook.");
        // Keep the browser bootloader fields in step with the refreshed
        // session: a stale lsd is worse than none.
        const bootTokens = extractRequestTokens(data);
        Object.assign(ctx, { fb_dtsg, jazoest, _bootTokens: bootTokens });
        callback(null, {
          data: { fb_dtsg, jazoest, bootTokens },
          message: "Refreshed fb_dtsg, jazoest and browser request tokens",
        });
      }).catch(err => {
        console.error("refreshFb_dtsg", err);
        callback(err);
      });
    } else {
      Object.assign(ctx, obj);
      callback(null, {
        data: obj,
        message: `Refreshed ${Object.keys(obj).join(", ")}`,
      });
    }
    return returnPromise;
  };
};
