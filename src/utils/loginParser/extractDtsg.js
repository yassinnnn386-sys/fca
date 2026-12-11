"use strict";

// Multi-pattern fb_dtsg / jazoest extractor.
// Facebook serves the token in different shapes depending on surface, A/B
// bucket and login state (DTSGInitialData / DTSGInitData blobs, escaped JSON
// inside <script>, plain hidden inputs, async_get_token, ...). Matching only
// one shape is why refreshes intermittently fail with "Could not find
// fb_dtsg in HTML". Pattern order is first-match-wins.

const DTSG_PATTERNS = [
  /\["DTSGInitialData",\[\],\{"token":"([^"]+)"\}\]/,
  /\["DTSGInitData",\[\],\{"token":"([^"]+)"/,
  /"DTSGInitData",\[\],\{"token":"([^"]+)"/,
  /"dtsg":\{"token":"([^"]+)"/,
  /\{\\"token\\":\\"([^\\]+)\\"/,
  /,\{"token":"([^"]+)"\},\d+\]/,
  /"async_get_token":"([^"]+)"/,
  /name="fb_dtsg"\s+value="([^"]+)"/,
];

const JAZOEST_PATTERNS = [
  /name="jazoest"\s+value="([^"]+)"/,
  /jazoest=(\d+)/,
  /"jazoest":"?(\d+)"?/,
];

function firstMatch(html, patterns) {
  for (const pattern of patterns) {
    const m = html.match(pattern);
    if (m && m[1]) return m[1];
  }
  return null;
}

function extractDtsg(html) {
  if (!html) return { fb_dtsg: null, jazoest: null };
  const raw = String(html);
  return {
    fb_dtsg: firstMatch(raw, DTSG_PATTERNS),
    jazoest: firstMatch(raw, JAZOEST_PATTERNS),
  };
}

// Facebook's web client sends a fingerprint of "bootloader" fields on every
// GraphQL / ajax request (lsd, __spin_r, __spin_t, __rev, __hsi, __dyn, __csr,
// __s, __comet_req, __ccg). A real browser always includes them; a request that
// carries only av/__user/__req/fb_dtsg is a well-known bot tell. We extract the
// same fields from the page HTML we already load at login and echo them back.
const REQUEST_TOKEN_PATTERNS = {
  lsd: [/\["LSD",\[\],\{"token":"([^"]+)"/, /name="lsd"\s+value="([^"]+)"/],
  __spin_r: [/"__spin_r":(\d+)/],
  __spin_t: [/"__spin_t":(\d+)/],
  __rev: [/"__rev":(\d+)/, /"client_revision":(\d+)/, /revision":(\d+)/],
  __hsi: [/"__hsi":"?(\d+)/],
  __dyn: [/"__dyn":"([^"]+)"/],
  __csr: [/"__csr":"([^"]*)"/],
  __s: [/"__s":"([^"]+)"/],
  __comet_req: [/"__comet_req":(\d+)/],
  __ccg: [/"__ccg":"([^"]+)"/],
};

function extractRequestTokens(html) {
  const raw = html ? String(html) : "";
  // Facebook embeds the bootloader payload inside a JSON string, so the field
  // names appear escaped (\"__spin_r\":...). Match both the raw and the
  // de-escaped copy so the extractor works whichever shape the page uses.
  const variants = [raw, raw.replace(/\\"/g, '"')];
  const out = {};
  for (const key of Object.keys(REQUEST_TOKEN_PATTERNS)) {
    for (const variant of variants) {
      const m = firstMatch(variant, REQUEST_TOKEN_PATTERNS[key]);
      if (m) { out[key] = m; break; }
    }
  }
  return out;
}

module.exports = { extractDtsg, extractRequestTokens, DTSG_PATTERNS, JAZOEST_PATTERNS, REQUEST_TOKEN_PATTERNS };
