"use strict";

const constMod = require("../constants");
const getFrom = constMod.getFrom || constMod;
const { get, post, postFormData } = require("./methods");
const { extractRequestTokens } = require("../loginParser/extractDtsg");

function makeDefaults(html, userID, ctx) {
  let reqCounter = 1;
  const revision =
    getFrom(html || "", 'revision":', ",") ||
    getFrom(html || "", '"client_revision":', ",") ||
    "";
  // Browser bootloader fields, extracted once from the page HTML we already
  // loaded. Without these, every GraphQL / ajax request is missing the fields a
  // real web client always sends — a stable bot fingerprint Facebook acts on.
  const bootTokens = extractRequestTokens(html);
  function mergeWithDefaults(obj) {
    const base = {
      av: userID,
      __user: userID,
      __req: (reqCounter++).toString(36),
      __rev: revision,
      __a: 1,
    };
    if (ctx?.fb_dtsg) base.fb_dtsg = ctx.fb_dtsg;
    if (ctx?.jazoest) base.jazoest = ctx.jazoest;
    // Browser bootloader fields, extracted once from the page HTML we already
    // loaded. Without these every GraphQL / ajax request is missing the fields a
    // real web client always sends — a stable bot fingerprint Facebook acts on.
    for (const key of Object.keys(bootTokens)) {
      if (base[key] === undefined || base[key] === "") base[key] = bootTokens[key];
    }
    // Prefer the live copy on ctx: a session refresh rewrites these (lsd in
    // particular must match the current session, and a stale one is worse than
    // none), so read ctx first and fall back to the values captured at login.
    const live = ctx && ctx._bootTokens;
    if (live) {
      for (const key of Object.keys(live)) {
        if (live[key]) base[key] = live[key];
      }
    }
    // Per-call values always win — the caller knows what it needs for this
    // specific request (e.g. a freshly fetched lsd for an upload).
    if (obj) {
      for (const k of Object.keys(obj)) {
        if (obj[k] !== undefined) base[k] = obj[k];
      }
    }
    return base;
  }
  return {
    get: (url, j, qs, ctxx, customHeader = {}) =>
      get(url, j, mergeWithDefaults(qs), ctx?.globalOptions, ctxx || ctx, customHeader),
    post: (url, j, form, ctxx, customHeader = {}) =>
      post(url, j, mergeWithDefaults(form), ctx?.globalOptions, ctxx || ctx, customHeader),
    postFormData: (url, j, form, qs, ctxx) =>
      postFormData(
        url,
        j,
        mergeWithDefaults(form),
        mergeWithDefaults(qs),
        ctx?.globalOptions,
        ctxx || ctx
      ),
  };
}

module.exports = {
  makeDefaults,
};
