"use strict";

const axios = require("axios");
const { CookieJar } = require("tough-cookie");
const { wrapper } = require("axios-cookiejar-support");

const jar = new CookieJar();

// Facebook clears `c_user`/`xs` with a Set-Cookie on a real logout, but it also
// does so on any request that lands on the login page — a redirect, or a call
// made while its MQTT endpoint is refusing connections. axios-cookiejar-support
// applies every Set-Cookie straight to the jar, so one such response empties the
// in-memory session while account.txt on disk is still valid. Every later
// request then looks logged out: getSeqID returns 1357001, fca reports
// login_blocked, and the bot stops listening for good — even though restarting
// it (which re-reads account.txt) works. Refuse to clear a session cookie we
// currently hold in valid form. A genuinely dead session still fails the next
// authenticated request, so the caller's recovery path is unaffected.
const SESSION_COOKIES = new Set(["c_user", "xs"]);

function clearsSessionCookie(header) {
  const eq = String(header).indexOf("=");
  if (eq <= 0) return false;
  if (!SESSION_COOKIES.has(String(header).slice(0, eq).trim())) return false;
  const value = String(header).slice(eq + 1).split(";")[0].trim();
  const expired = /expires\s*=\s*[^;]*1970/i.test(header) || /max-age\s*=\s*0\b/i.test(header);
  return value === "" || value.toLowerCase() === "deleted" || expired;
}

function hasLiveSession(jarRef) {
  try {
    const cookies = jarRef.getCookiesSync("https://www.facebook.com") || [];
    const valueOf = name => {
      const c = cookies.find(x => (x.key || x.name) === name);
      return c ? String(c.value) : null;
    };
    const cUser = valueOf("c_user");
    const xs = valueOf("xs");
    return Boolean(cUser && /^\d+$/.test(cUser) && xs && xs !== "deleted");
  } catch {
    return false;
  }
}

const setCookie = jar.setCookie.bind(jar);
const setCookieSync = jar.setCookieSync.bind(jar);
const guard = cookie => clearsSessionCookie(cookie) && hasLiveSession(jar);

jar.setCookie = (cookie, url, options, cb) => {
  if (guard(cookie)) {
    if (typeof options === "function") return Promise.resolve(cookie);
    if (typeof cb === "function") return cb(null, cookie);
    return Promise.resolve(cookie);
  }
  return setCookie(cookie, url, options, cb);
};
jar.setCookieSync = (cookie, url, options) => {
  if (guard(cookie)) return cookie;
  return setCookieSync(cookie, url, options);
};

const client = wrapper(
  axios.create({
    jar,
    withCredentials: true,
    timeout: 60000,
    validateStatus: (s) => s >= 200 && s < 600,
    maxRedirects: 5,
    maxContentLength: Infinity,
    maxBodyLength: Infinity,
  })
);

const delay = (ms) => new Promise((r) => setTimeout(r, ms));

module.exports = {
  jar,
  client,
  delay,
};
