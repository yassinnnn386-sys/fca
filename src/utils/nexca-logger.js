"use strict";

const C = {
    reset:    '\x1b[0m',
    bold:     '\x1b[1m',
    dim:      '\x1b[2m',
    black:    '\x1b[30m',
    red:      '\x1b[31m',
    green:    '\x1b[32m',
    yellow:   '\x1b[33m',
    blue:     '\x1b[34m',
    magenta:  '\x1b[35m',
    cyan:     '\x1b[36m',
    white:    '\x1b[37m',
    bBlack:   '\x1b[90m',
    bRed:     '\x1b[91m',
    bGreen:   '\x1b[92m',
    bYellow:  '\x1b[93m',
    bBlue:    '\x1b[94m',
    bMagenta: '\x1b[95m',
    bCyan:    '\x1b[96m',
    bWhite:   '\x1b[97m',
    bgRed:    '\x1b[41m',
    bgGreen:  '\x1b[42m',
    bgYellow: '\x1b[43m',
    bgBlue:   '\x1b[44m',
    bgMagenta:'\x1b[45m',
    bgCyan:   '\x1b[46m',
};

function ts() {
    const d = new Date();
    const hh = String(d.getHours()).padStart(2, '0');
    const mm = String(d.getMinutes()).padStart(2, '0');
    const ss = String(d.getSeconds()).padStart(2, '0');
    return `${C.dim}${hh}:${mm}:${ss}${C.reset}`;
}

// Same `[ OK ]` / `[ ERROR ]` badge style as the host bot console.
function badge(label, color) {
    return `${color}${C.bold}${`[ ${label} ]`.padEnd(9)}${C.reset}`;
}

function tag(label) {
    return `${C.bold}${C.white}${String(label).padEnd(16)}${C.reset}${C.dim}\u2502${C.reset}`;
}

function fmt(msg) {
    if (typeof msg === 'object' && msg !== null) {
        try { return JSON.stringify(msg, null, 2); } catch (_) { return String(msg); }
    }
    return String(msg);
}

function normalize(label, msg, fallback) {
    if (msg === undefined) return { tagLabel: "", text: label, badgeLabel: fallback };
    return { tagLabel: label, text: msg, badgeLabel: fallback };
}

const logger = {
    info(label, msg) {
        const { tagLabel, text, badgeLabel } = normalize(label, msg, 'INFO');
        console.log(`${ts()} ${badge(badgeLabel, C.bCyan)} ${tagLabel ? tag(tagLabel) + " " : ""}${C.white}${fmt(text)}${C.reset}`);
    },
    success(label, msg) {
        const { tagLabel, text, badgeLabel } = normalize(label, msg, 'OK');
        console.log(`${ts()} ${badge(badgeLabel, C.bGreen)} ${tagLabel ? tag(tagLabel) + " " : ""}${C.bWhite}${fmt(text)}${C.reset}`);
    },
    warn(label, msg) {
        const { tagLabel, text, badgeLabel } = normalize(label, msg, 'WARN');
        console.warn(`${ts()} ${badge(badgeLabel, C.bYellow)} ${tagLabel ? tag(tagLabel) + " " : ""}${C.yellow}${fmt(text)}${C.reset}`);
    },
    error(label, msg) {
        const { tagLabel, text, badgeLabel } = normalize(label, msg, 'ERROR');
        const body = text instanceof Error ? text.stack || text.message : fmt(text);
        console.error(`${ts()} ${badge(badgeLabel, C.bRed)} ${tagLabel ? tag(tagLabel) + " " : ""}${C.red}${body}${C.reset}`);
    },
    debug(label, msg) {
        const { tagLabel, text, badgeLabel } = normalize(label, msg, 'DEBUG');
        console.log(`${ts()} ${badge(badgeLabel, C.bBlack)} ${tagLabel ? tag(tagLabel) + " " : ""}${C.dim}${fmt(text)}${C.reset}`);
    },
    event(label, msg) {
        const { tagLabel, text, badgeLabel } = normalize(label, msg, 'EVENT');
        console.log(`${ts()} ${badge(badgeLabel, C.bMagenta)} ${tagLabel ? tag(tagLabel) + " " : ""}${C.magenta}${fmt(text)}${C.reset}`);
    },

    banner(name, version, userID, botName, region, autoReconnect) {
        const W   = 56;
        const bar = (l, r) => `${C.dim}${l}${'─'.repeat(W)}${r}${C.reset}`;
        const mid = `${C.dim}│${C.reset}`;
        const dot = `${C.bold}${C.bCyan}◈${C.reset}`;

        const lbl  = (s) => `${C.bold}${C.white}${s}${C.reset}`;
        const ok   = `${C.bGreen}✔${C.reset}`;
        const warn = `${C.bYellow}⚠${C.reset}`;

        const displayName = botName
            ? `${C.bWhite}${C.bold}${botName}${C.reset}  ${C.dim}${userID}${C.reset}`
            : `${C.bYellow}${userID}${C.reset}`;

        const reconnectStr = autoReconnect
            ? `${ok}  ${C.bGreen}Enabled${C.reset}  ${C.dim}(MQTT + E2EE)${C.reset}`
            : `${warn}  ${C.bYellow}Disabled${C.reset}`;

        const row = (content) => `  ${mid}  ${content}`;

        const rows = [
            '',
            `  ${bar('╭', '')}`,
            `  ${mid}`,
            `  ${mid}  ${C.bold}${C.bCyan}⚡  ${name}${C.reset}  ${C.dim}v${version}${C.reset}`,
            `  ${mid}`,
            `  ${bar('├', '')}`,
            row(`${dot}  ${lbl('Bot            ')}  ${displayName}`),
            row(`${dot}  ${lbl('Region         ')}  ${C.bGreen}${C.bold}${(region || 'AUTO').toUpperCase()}${C.reset}`),
            row(`${dot}  ${lbl('E2EE           ')}  ${ok}  ${C.bGreen}Signal Protocol${C.reset}`),
            row(`${dot}  ${lbl('Transport      ')}  ${C.bCyan}MQTT${C.reset}  ${C.dim}⟶${C.reset}  ${C.bCyan}WebSocket${C.reset}`),
            row(`${dot}  ${lbl('Auto-Reconnect ')}  ${reconnectStr}`),
            `  ${bar('├', '')}`,
            `  ${mid}  ${C.dim}  Developed by ${C.reset}${C.bold}${C.bMagenta}Deku${C.reset}`,
            `  ${bar('╰', '')}`,
            '',
        ];
        rows.forEach(r => console.log(r));
    },

    mqttSpinner: null,

    startSpinner(region) {
        const frames = ['⠋','⠙','⠹','⠸','⠴','⠦','⠧','⠇','⠏'];
        let fi = 0;
        const regionStr = region ? ` ${C.dim}${C.bCyan}[${region.toUpperCase()}]${C.reset}` : '';
        process.stdout.write('\n');
        logger.mqttSpinner = setInterval(() => {
            const f = frames[fi++ % frames.length];
            process.stdout.write(
                `\r  ${C.bold}${C.bCyan}${f}${C.reset}  ${C.cyan}NEXCA${C.reset} ` +
                `${C.dim}connecting to MQTT${C.reset}${regionStr}${C.dim} ...${C.reset}   `
            );
        }, 80);
    },

    stopSpinner() {
        if (logger.mqttSpinner) {
            clearInterval(logger.mqttSpinner);
            logger.mqttSpinner = null;
        }
        process.stdout.write('\r\x1b[2K');
    },
};

module.exports = logger;
module.exports.C = C;
