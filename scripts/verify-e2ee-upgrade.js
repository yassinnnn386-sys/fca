const fs = require('fs');
const path = require('path');

function read(p) { return fs.readFileSync(path.resolve(p), 'utf8'); }
function ok(cond, msg) { if (!cond) { console.error('FAIL:', msg); process.exit(1); } console.log('OK:', msg); }

const idx = read('src/api/socket/e2ee/index.js');
ok(idx.includes('listenFca: false'), 'bridge sets listenFca: false');
ok(idx.includes('fcaApi'), 'bridge uses fcaApi');
ok(!/new FBClient\(\{[\s\S]{0,40}appState/.test(idx), 'bridge does not use appState FBClient bootstrap');
ok(idx.includes('E2EE fcaApi shim missing required method:'), 'bridge has shim missing-method guard');
ok(!idx.includes("nativeMediaBridge.sendGroupMessage("), 'no default native group send path');
ok(!idx.includes('ctx.mqttHealthy'), 'no MQTT-coupled e2ee gating (independent lifecycle)');
ok(idx.includes('module.exports = { E2EEBridge }') || idx.includes('module.exports = {E2EEBridge}'), 'E2EEBridge export present');

const mqtt = read('src/api/socket/core/connectMqtt.js') + '\n' + read('src/api/socket/listenMqtt.js');
ok(mqtt.includes('IRIS_CURSOR_LIMIT'), 'MQTT handles IRIS_CURSOR_LIMIT');
ok(/ctx\.syncToken\s*=\s*(undefined|null)|delete\s+ctx\.syncToken/.test(mqtt), 'MQTT resets syncToken on stale cursor');

console.log('ALL OK');
