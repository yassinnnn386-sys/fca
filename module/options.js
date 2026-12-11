const { getType } = require("../src/utils/format");
const { setProxy } = require("../src/utils/request");
const logger = require("../func/logger");
const { getDefaultUserAgent } = require("../src/utils/fingerprint");
const Boolean_Option = [
  "online",
  "selfListen",
  "listenEvents",
  "updatePresence",
  "forceLogin",
  "autoMarkRead",
  "listenTyping",
  "autoReconnect",
  "emitReady",
  "selfListenEvent"
];
function setOptions(globalOptions, options) {
  for (const key of Object.keys(options || {})) {
    if (Boolean_Option.includes(key)) {
      globalOptions[key] = Boolean(options[key]);
      continue;
    }
    switch (key) {
      case "userAgent": {
        globalOptions.userAgent = options.userAgent || getDefaultUserAgent();
        break;
      }
      case "humanize": {
        globalOptions.humanize = options.humanize;
        break;
      }
      case "logLevel": {
        // Controls the FCA logger verbosity (silent | error | warn | info | debug).
        if (!logger.setLogLevel(options.logLevel))
          logger(`Invalid logLevel "${options.logLevel}", keeping the current level`, "warn");
        globalOptions.logLevel = options.logLevel;
        break;
      }
      case "proxy": {
        if (typeof options.proxy !== "string") {
          delete globalOptions.proxy;
          setProxy();
        } else {
          globalOptions.proxy = options.proxy;
          setProxy(globalOptions.proxy);
        }
        break;
      }
      // Documented GoatBot keys that this build has no use for. Accepting them
      // silently keeps a valid bot config from producing warning spam.
      case "notes":
      case "autoMarkDelivery": {
        globalOptions[key] = options[key];
        break;
      }
      default: {
        logger("setOptions Unrecognized option given to setOptions: " + key, "warn");
        break;
      }
    }
  }
}
module.exports = { setOptions, Boolean_Option };
