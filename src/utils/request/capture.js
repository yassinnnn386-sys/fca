"use strict";

// Real-time request/response capture.
//
// Every outbound request and every response is written as one JSON line to
// FCA_CAPTURE_FILE (default ./fca-capture.log). The point is evidence: when a
// session is logged out or checkpointed, the exact request that preceded it —
// which browser bootloader tokens it carried, what Facebook answered — is on
// disk instead of lost in a console ring buffer.
//
// The file is size-capped and rotated to <file>.1 so a long-running bot cannot
// fill the disk. Set FCA_CAPTURE_FULL=1 to also dump request bodies and a
// response snippet (off by default: message bodies are user data).

const fs = require("fs");
const path = require("path");

const FILE = process.env.FCA_CAPTURE_FILE || path.join(process.cwd(), "fca-capture.log");
const MAX_BYTES = Number(process.env.FCA_CAPTURE_MAX_BYTES || 8 * 1024 * 1024);
const FULL = process.env.FCA_CAPTURE_FULL === "1";
const ENABLED = process.env.FCA_CAPTURE !== "0";
// Mirror a compact one-line summary to stdout so the control panel's live log
// stream (which tails the bot's stdout) shows capture activity in real time.
const STREAM = process.env.FCA_CAPTURE_STREAM !== "0";

// The fields a real Facebook web client sends on every ajax/GraphQL call. If
// one is missing from a request, that request is a bot tell — so the capture
// records presence per request, which is the fastest way to spot a regression.
const BOOT_FIELDS = [
  "lsd",
  "__spin_r",
  "__spin_t",
  "__rev",
  "__hsi",
  "__dyn",
  "__csr",
  "__s",
  "__comet_req",
  "__ccg",
];

// Response markers that mean Facebook is unhappy with this session, in rough
// order of severity. Patterns are deliberately specific: a normal logged-in
// homepage is several MB of JS bundles that contain words like "consent" and
// "twofactor" in unrelated code, so a loose substring test would flag every
// healthy page. A real checkpoint/consent/login page is small and has a
// distinctive shape (a redirect, a form id, an error code).
//
// Checkpoint paths need special care: in a GraphQL body the path arrives
// escaped (`\/checkpoint\/1501092823525282\/`), so the separator is matched as
// `[\\/]`, and a bare `/checkpoint/<id>` in a huge JS bundle is NOT a
// checkpoint — it only counts when it is a redirect target or on a small page.
const SMALL_PAGE_BYTES = 100 * 1024;
const CHECKPOINT_PATH = /[\\/]*checkpoint[\\/]+(\d+)/i;
const CHECKPOINT_DIRECTIVE = /redirectPageTo|ServerRedirect|"location"\s*:\s*"[^"]*checkpoint/i;
const KNOWN_CHECKPOINTS = {
  "1501092823525282": "checkpoint_282",
  "828281030927956": "checkpoint_956",
};
const MARKERS = [
  [/XCheckpointFBScrapingWarningController|checkpoint_scraping_warning/i, "scraping_warning"],
  [/"error"\s*:\s*1357001|1357001/i, "error_1357001"],
  [/blocked the login|login_blocked/i, "login_blocked"],
  [/name="login_form"|id="login_form"/i, "login_form"],
  [/Not logged in/i, "not_logged_in"],
  [/consent_page|consentDialog|consent_dialog|"consent_page"/i, "consent"],
  [/approvals_code|two-factor authentication|twofactor_required/i, "two_factor"],
  [/account_inactive|"account_inactive"/i, "account_inactive"],
];

// Only the first chunk of a body is scanned. Checkpoint/consent/login pages
// are small; a multi-megabyte homepage is not one, and scanning all of it is
// pure overhead.
const SCAN_BYTES = 300 * 1024;

let stream = null;
let written = 0;
let seq = 0;

function open() {
  if (stream) return stream;
  try {
    written = fs.existsSync(FILE) ? fs.statSync(FILE).size : 0;
    stream = fs.createWriteStream(FILE, { flags: "a" });
    stream.on("error", () => { stream = null; });
  } catch {
    stream = null;
  }
  return stream;
}

function rotate() {
  if (written < MAX_BYTES) return;
  try { if (stream) stream.end(); } catch {}
  stream = null;
  try { fs.renameSync(FILE, `${FILE}.1`); } catch {}
  written = 0;
}

function write(rec) {
  if (!ENABLED) return;
  rotate();
  const s = open();
  if (!s) return;
  let line;
  try {
    line = JSON.stringify(rec) + "\n";
  } catch {
    return;
  }
  written += Buffer.byteLength(line);
  try { s.write(line); } catch {}
}

function presentFields(obj) {
  const seen = {};
  const missing = [];
  if (obj && typeof obj === "object") {
    for (const key of BOOT_FIELDS) {
      const v = obj[key];
      seen[key] = v !== undefined && v !== null && v !== "";
      if (!seen[key]) missing.push(key);
    }
  } else {
    for (const key of BOOT_FIELDS) missing.push(key);
  }
  return { missing, present: seen };
}

function detectMarkers(text) {
  if (!text) return [];
  const full = typeof text === "string" ? text : String(text);
  let s = full;
  if (s.length > SCAN_BYTES) s = s.slice(0, SCAN_BYTES);
  const found = [];
  for (const [re, name] of MARKERS) {
    if (re.test(s)) found.push(name);
  }

  // Checkpoint detection is special-cased: a `[\\/]checkpoint[\\/]<id>` path in
  // a GraphQL body is a redirect target (a real checkpoint), but the same
  // literal appears in ordinary multi-MB JS bundles. Only treat it as a
  // checkpoint when the body is a redirect directive or a small page.
  const cpMatch = CHECKPOINT_PATH.exec(s);
  if (cpMatch) {
    const id = cpMatch[1];
    const isDirective = CHECKPOINT_DIRECTIVE.test(s);
    const isSmall = full.length <= SMALL_PAGE_BYTES;
    if (isDirective || isSmall) {
      found.push(KNOWN_CHECKPOINTS[id] || `checkpoint_${id}`);
    }
  }
  return found;
}

// Collapse a cookie header to just the names — never log cookie values.
function cookieNames(cookieHeader) {
  if (!cookieHeader || typeof cookieHeader !== "string") return [];
  return cookieHeader
    .split(";")
    .map((p) => p.split("=")[0].trim())
    .filter(Boolean);
}

function captureRequest({ phase, method, url, headers, body }) {
  const { missing } = presentFields(body);
  const rec = {
    t: new Date().toISOString(),
    seq: ++seq,
    kind: "request",
    phase,
    method,
    url,
    missingBootFields: missing,
    cookieNames: cookieNames(headers && (headers.Cookie || headers.cookie)),
    hasXfbLsd: !!(headers && (headers["x-fb-lsd"] || headers["X-FB-LSD"])),
    hasXasbd: !!(headers && (headers["x-asbd-id"] || headers["X-ASBD-ID"])),
    ua: headers && (headers["User-Agent"] || headers["user-agent"]),
    body: FULL && body && typeof body === "object" ? body : undefined,
  };
  write(rec);
  if (STREAM) {
    const flag = missing.length ? `missing=[${missing.join(",")}]` : "boot=full";
    streamLine(`CAPTURE req#${rec.seq} ${method} ${shortUrl(url)} ${flag}`);
  }
}

function captureResponse({ phase, method, url, status, headers, data }) {
  let text = "";
  if (typeof data === "string") text = data;
  else if (data && typeof data === "object") {
    try { text = JSON.stringify(data); } catch { text = ""; }
  }
  const markers = detectMarkers(text);
  const location = headers && (headers.location || headers.Location);
  if (location) {
    const lm = detectMarkers(String(location));
    for (const m of lm) if (!markers.includes(m)) markers.push(m);
  }
  const rec = {
    t: new Date().toISOString(),
    seq: ++seq,
    kind: "response",
    phase,
    method,
    url,
    status,
    markers,
    location,
    len: text.length,
    body: FULL && text ? text.slice(0, 4000) : undefined,
  };
  write(rec);
  if (STREAM && (markers.length || (status && status >= 400))) {
    streamLine(`CAPTURE res#${rec.seq} ${status} ${shortUrl(url)} markers=[${markers.join(",")}]`);
  }
}

function captureEvent(kind, detail) {
  const rec = { t: new Date().toISOString(), seq: ++seq, kind, ...(detail || {}) };
  write(rec);
  if (STREAM) streamLine(`CAPTURE ${kind} ${JSON.stringify(detail || {})}`);
}

function shortUrl(u) {
  try {
    const s = String(u);
    return s.length > 90 ? s.slice(0, 87) + "..." : s;
  } catch { return String(u); }
}

// stdout marker the operator can grep for; kept on stderr-free stdout so it
// rides the same pipe the panel already captures.
function streamLine(text) {
  try { process.stdout.write(`\x1b[90m[ CAPTURE ]\x1b[0m ${text}\n`); } catch {}
}

module.exports = {
  captureRequest,
  captureResponse,
  captureEvent,
  detectMarkers,
  presentFields,
  FILE,
  ENABLED,
};
