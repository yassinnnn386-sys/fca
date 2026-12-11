"use strict";

const logger = require("../../../func/logger");

/**
 * Facebook's "We suspect automated behaviour" notice is a dismissible
 * FBScrapingWarningMutation, not a session failure. Dismissing it the way a
 * human tapping "Dismiss" would is what stops it escalating into checkpoint
 * 282 / logout / suspension.
 *
 * The mutation needs a full token set (fb_dtsg + jazoest + lsd). Sending it
 * with only fb_dtsg — as the previous inline dismissal did — fails silently,
 * the warning stays, and every subsequent request keeps tripping it.
 */

function getFrom(str, start, end) {
  if (typeof str !== "string") return "";
  const i = str.indexOf(start);
  if (i === -1) return "";
  const j = str.indexOf(end, i + start.length);
  if (j === -1) return "";
  return str.slice(i + start.length, j);
}

function firstNonEmpty(...values) {
  for (const v of values) {
    if (typeof v === "string" && v) return v;
  }
  return "";
}

/** Pull the tokens the dismissal mutation needs out of a page body. */
function extractScrapingTokens(body) {
  const b = typeof body === "string" ? body : "";
  const fb_dtsg = firstNonEmpty(
    (b.match(/"DTSGInitData"[^\n]{0,200}?token["']?\s*[:=]\s*["']([^"']+)/i) || [])[1],
    getFrom(b, '"DTSGInitData",[],{"token":"', '",'),
    (b.match(/"fb_dtsg"\s*:\s*"([^"]+)"/i) || [])[1],
    (b.match(/name="fb_dtsg"\s+value="([^"]+)"/i) || [])[1]
  );
  const jazoest = firstNonEmpty(
    (b.match(/name="jazoest"\s+value="([^"]+)"/i) || [])[1],
    (b.match(/jazoest["']?\s*[:=]\s*["']?(\d+)/i) || [])[1],
    getFrom(b, 'name="jazoest" value="', '"'),
    getFrom(b, "jazoest=", '",')
  );
  const lsd = firstNonEmpty(
    (b.match(/"LSD"[^\n]{0,160}?token["']?\s*[:=]\s*["']([^"']+)/i) || [])[1],
    (b.match(/name="lsd"\s+value="([^"]+)"/i) || [])[1],
    getFrom(b, '["LSD",[],{"token":"', '"}')
  );
  return { fb_dtsg, jazoest, lsd };
}

/**
 * Fetch the tokens, preferring what the caller already holds in ctx and only
 * falling back to a home-page GET when something is missing.
 */
async function resolveScrapingTokens(ctx, http, body) {
  const fromBody = extractScrapingTokens(body);
  let { fb_dtsg, jazoest, lsd } = {
    fb_dtsg: fromBody.fb_dtsg || ctx.fb_dtsg || "",
    jazoest: fromBody.jazoest || ctx.jazoest || "",
    lsd: fromBody.lsd || ctx.lsd || ""
  };
  if (fb_dtsg && jazoest && lsd) return { fb_dtsg, jazoest, lsd };

  try {
    const home = await http.get("https://www.facebook.com/", ctx.jar, null, ctx.globalOptions, ctx);
    const homeBody = typeof home?.data === "string" ? home.data : String(home?.data ?? "");
    const fromHome = extractScrapingTokens(homeBody);
    fb_dtsg = fb_dtsg || fromHome.fb_dtsg;
    jazoest = jazoest || fromHome.jazoest;
    lsd = lsd || fromHome.lsd;
    if (fb_dtsg) ctx.fb_dtsg = fb_dtsg;
    if (jazoest) ctx.jazoest = jazoest;
    if (lsd) ctx.lsd = lsd;
  } catch (e) {
    logger(`resolveScrapingTokens: home-page token fetch failed: ${e && e.message ? e.message : String(e)}`, "warn");
  }
  return { fb_dtsg, jazoest, lsd };
}

/**
 * Dismiss the automated-behaviour notice. Returns true when the mutation was
 * accepted (or could not be disproved), false when a required token is missing.
 * Never throws — dismissal is best-effort and must not kill the session.
 */
async function dismissAutomatedBehaviorWarning(ctx, http, body) {
  try {
    const { fb_dtsg, jazoest, lsd } = await resolveScrapingTokens(ctx, http, body);
    if (!fb_dtsg || !jazoest) {
      logger("dismissAutomatedBehaviorWarning: missing fb_dtsg/jazoest, cannot dismiss", "warn");
      return false;
    }
    const form = {
      av: ctx.userID,
      __user: ctx.userID,
      fb_dtsg,
      jazoest,
      lsd,
      fb_api_caller_class: "RelayModern",
      fb_api_req_friendly_name: "FBScrapingWarningMutation",
      server_timestamps: "true",
      doc_id: "6339492849481770",
      variables: "{}"
    };
    await http.post("https://www.facebook.com/api/graphql/", ctx.jar, form, ctx.globalOptions, ctx);
    logger("Dismissed automated-behavior warning", "info");
    return true;
  } catch (e) {
    logger(`Dismissing automated-behavior warning failed (non-fatal): ${e && e.message ? e.message : String(e)}`, "warn");
    return false;
  }
}

module.exports = { extractScrapingTokens, resolveScrapingTokens, dismissAutomatedBehaviorWarning };
