const chalk = require("chalk");

// Levels ordered by increasing verbosity. `logLevel` (set through
// login()'s options) selects the most verbose level that is still printed.
const LEVELS = { silent: 0, error: 1, warn: 2, info: 3, debug: 4 };
let currentLevel = LEVELS.info;

function setLogLevel(level) {
  const key = String(level || "").toLowerCase();
  if (Object.prototype.hasOwnProperty.call(LEVELS, key)) {
    currentLevel = LEVELS[key];
    return true;
  }
  return false;
}

function shouldLog(type) {
  const s = String(type || "info").toLowerCase();
  const level = s === "warn" ? LEVELS.warn
    : s === "error" ? LEVELS.error
      : s === "debug" ? LEVELS.debug
        : LEVELS.info;
  return level <= currentLevel;
}

// `[ OK ]` / `[ ERROR ]` badges, matching the GoatBot console format.
const badge = (label, color) => chalk.bold.hex(color)(`[ ${label} ]`.padEnd(9));

module.exports = (text, type) => {
  const s = String(type || "info").toLowerCase();
  if (!shouldLog(s)) return;
  if (s === "warn") {
    process.stderr.write(`${badge("WARN", "#ffc107")} ${text}\n`);
    return;
  }
  if (s === "error") {
    process.stderr.write(`${badge("ERROR", "#ff3b30")} ${text}\n`);
    return;
  }
  if (s === "info") {
    process.stderr.write(`${badge("INFO", "#00bcd4")} ${text}\n`);
    return;
  }
  if (s === "debug") {
    process.stderr.write(`${badge("DEBUG", "#8b949e")} ${text}\n`);
    return;
  }
  process.stderr.write(`${badge(s.toUpperCase(), "#8b949e")} ${text}\n`);
};

module.exports.setLogLevel = setLogLevel;
module.exports.LEVELS = LEVELS;
