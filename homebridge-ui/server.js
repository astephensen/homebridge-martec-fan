'use strict';

// The settings page's helper. The Homebridge UI starts this as a child process
// when the plugin's settings are opened, passes the page's requests to it, and
// stops it when the settings are closed.
//
// It speaks the UI's small message protocol directly rather than through the
// @homebridge/plugin-ui-utils package, so the plugin keeps no dependencies:
//   in   { action: 'request', requestId, path, body }
//   out  { action: 'ready',    payload: { server: true } }
//        { action: 'response', payload: { requestId, success, data } }
//        { action: 'stream',   payload: { event, data } }

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { ENDPOINTS } = require('../lib/cloud');
const device = require('../lib/device');
const dpsMap = require('../lib/dps');
const fanctlFiles = require('../lib/fanctl-files');
const lan = require('../lib/lan');
const pairing = require('../lib/pairing');
const storage = require('../lib/storage');

if (!process.send) {
  console.error("This script is the Martec Fan settings helper; the Homebridge UI starts it. It doesn't run by itself.");
  process.exit(1);
}

const files = storage.locate(process.env.HOMEBRIDGE_STORAGE_PATH || path.join(os.homedir(), '.homebridge'));
const handlers = new Map();
const onRequest = (route, handler) => handlers.set(route, handler);
const send = (action, payload) => {
  if (process.connected) process.send({ action, payload });
};
const pushEvent = (event, data) => send('stream', { event, data });

process.on('message', async (message) => {
  if (!message || message.action !== 'request') return;
  const { requestId, body } = message;
  const handler = handlers.get(message.path);
  if (!handler) {
    send('response', { requestId, success: false, data: { message: `The settings helper has no "${message.path}".` } });
    return;
  }
  try {
    send('response', { requestId, success: true, data: await handler(body || {}) });
  } catch (error) {
    send('response', { requestId, success: false, data: { message: error.message, hint: error.hint || null } });
  }
});
// The UI disconnects us when the settings are closed; there is nothing to finish.
process.on('disconnect', () => process.exit(0));

// MARK: saved setup (cloud keys, Wi-Fi details)

const readSetup = () => storage.read(files.setup, {}) || {};

/** What the page may see: never the Access Secret or the Wi-Fi password. */
function publicSetup() {
  const setup = readSetup();
  const cloud = setup.cloud || {};
  const wifi = setup.wifi || {};
  return {
    cloud: {
      endpoint: cloud.endpoint || ENDPOINTS[0].url,
      accessId: cloud.accessId || '',
      hasSecret: Boolean(cloud.accessSecret),
      schema: cloud.schema || '',
      uid: cloud.uid || '',
      countryCode: cloud.countryCode || '61',
      timeZone: cloud.timeZone || pairing.defaultTimeZone(),
    },
    wifi: { ssid: wifi.ssid || '', hasPassword: typeof wifi.password === 'string' && wifi.password !== '' },
    networks: Array.isArray(setup.networks) ? setup.networks : [],
    file: files.setup,
  };
}

/** Merges what the page sent into the saved setup. Blank secrets keep the saved ones. */
function saveSetup({ cloud, wifi, networks }) {
  const setup = readSetup();
  if (cloud) {
    const saved = setup.cloud || {};
    setup.cloud = {
      endpoint: String(cloud.endpoint || saved.endpoint || ENDPOINTS[0].url).trim(),
      accessId: String(cloud.accessId ?? saved.accessId ?? '').trim(),
      accessSecret: cloud.accessSecret ? String(cloud.accessSecret).trim() : (saved.accessSecret || ''),
      schema: String(cloud.schema ?? saved.schema ?? '').trim(),
      uid: String(cloud.uid ?? saved.uid ?? '').trim(),
      countryCode: String(cloud.countryCode ?? saved.countryCode ?? '61').trim(),
      timeZone: String(cloud.timeZone || saved.timeZone || pairing.defaultTimeZone()).trim(),
    };
  }
  if (wifi) {
    const saved = setup.wifi || {};
    setup.wifi = {
      ssid: String(wifi.ssid ?? saved.ssid ?? ''),
      // A different network name means the saved password no longer applies.
      password: typeof wifi.password === 'string' && wifi.password !== ''
        ? wifi.password
        : (wifi.ssid === undefined || wifi.ssid === saved.ssid ? (saved.password || '') : ''),
    };
  }
  if (networks) setup.networks = cleanNetworks(networks);
  storage.writePrivate(files.setup, setup);
  return publicSetup();
}

function cleanNetworks(list) {
  const cleaned = [];
  for (const entry of Array.isArray(list) ? list : String(list).split(/[\s,;]+/)) {
    const text = String(entry).trim();
    if (!text) continue;
    lan.expandNetwork(text); // throws, with a readable message, on nonsense
    if (!cleaned.includes(text)) cleaned.push(text);
  }
  return cleaned;
}

function cloudSettings() {
  const cloud = readSetup().cloud || {};
  if (!cloud.accessId || !cloud.accessSecret) {
    const error = new Error('The Tuya cloud keys are not filled in yet.');
    error.hint = 'Enter the Access ID and Access Secret of your Tuya cloud project first.';
    throw error;
  }
  return cloud;
}

onRequest('/state', async () => ({
  setup: publicSetup(),
  endpoints: ENDPOINTS,
  host: {
    name: lan.hostName(),
    networks: lan.hostNetworks(),
    wifi: await pairing.hasWifi(),
  },
  pairing: readPairing(),
  defaults: { dps: dpsMap.MARTEC_METRO_DC },
}));

onRequest('/setup/save', (body) => saveSetup(body));

onRequest('/setup/forget', () => {
  storage.remove(files.setup);
  return publicSetup();
});

// MARK: Tuya cloud (only ever on request)

onRequest('/cloud/check', () => pairing.checkCloud(cloudSettings()));

onRequest('/cloud/fans', async () => {
  const listed = await pairing.listCloudFans(cloudSettings());
  return { fans: listed.fans, skipped: listed.skipped, superseded: listed.superseded };
});

// MARK: the LAN

function target(fan) {
  if (!fan || !fan.id || !fan.key) throw new Error('That fan has no device ID or local key.');
  return { id: fan.id, key: fan.key, ip: fan.ip, version: fan.version || '3.5', port: Number(fan.port) || 6668 };
}

/** Reads a fan's state directly, to show whether its address and key are right. */
onRequest('/fan/status', async ({ fan }) => {
  const wanted = target(fan);
  if (!lan.isIPv4(wanted.ip)) return { reachable: false, reason: 'No address yet.' };
  try {
    const result = await device.probe({ ...wanted, versions: [...new Set([wanted.version, '3.5', '3.4', '3.3'])] });
    return { reachable: true, version: result.version, dps: result.dps };
  } catch (error) {
    return { reachable: false, reason: error.message, kind: error.kind || null };
  }
});

onRequest('/fan/blink', async ({ fan }) => {
  const light = dpsMap.resolve(fan.dps).light;
  if (light === undefined) throw new Error('This fan has no light data point set.');
  await device.blink(target(fan), light);
  return { done: true };
});

let searching = null;
onRequest('/lan/find', async ({ fans, networks }) => {
  if (searching) searching.abort();
  const controller = new AbortController();
  searching = controller;
  const extra = cleanNetworks(networks || []);
  // Remember networks beyond this computer's own, so the next search (and the
  // step after pairing) looks there too.
  const own = lan.hostNetworks();
  saveSetup({ networks: extra.filter((network) => !own.includes(network)) });
  try {
    const result = await lan.findFans({
      fans: (fans || []).map((fan) => ({ ...target(fan), name: fan.name })),
      networks: [...new Set([...own, ...extra])],
      signal: controller.signal,
      onProgress: (progress) => pushEvent('find-progress', progress),
    });
    const found = {};
    for (const [id, hit] of Object.entries(result.found)) found[id] = { ip: hit.ip, version: hit.version };
    return { found, networks: result.networks, strangers: result.strangers };
  } finally {
    if (searching === controller) searching = null;
  }
});

// MARK: pairing (runs in pair-worker.js so it survives this process)

const isAlive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
};

function readPairing() {
  const state = storage.read(files.pairing, null);
  if (!state) return null;
  // The worker gives up by itself after 15 minutes, so anything older is not running.
  const stale = Date.now() - (state.startedAt || 0) > 16 * 60 * 1000;
  if (state.status === 'running' && (stale || !(state.pid && isAlive(state.pid)))) {
    state.status = 'failed';
    state.error = {
      message: 'The pairing helper stopped before it finished.',
      hint: 'If the fan dropped its own Wi-Fi network it has probably paired: use "Fetch from Tuya" to pick it up. Otherwise start again.',
    };
    for (const step of state.steps || []) if (step.state === 'active') step.state = 'failed';
    storage.writePrivate(files.pairing, state);
  }
  // Counted here because this computer's clock and the browser's may differ.
  if (state.status === 'running' && state.tokenExpiresAt) {
    state.tokenSecondsLeft = Math.round((state.tokenExpiresAt - Date.now()) / 1000);
  }
  return state;
}

let watcher = null;
let lastPushed = 0;
function watchPairing() {
  if (watcher) return;
  watcher = setInterval(() => {
    const state = readPairing();
    if (!state) {
      clearInterval(watcher);
      watcher = null;
      return;
    }
    if (state.updatedAt !== lastPushed) {
      lastPushed = state.updatedAt;
      pushEvent('pair-state', state);
    }
    if (state.status !== 'running') {
      clearInterval(watcher);
      watcher = null;
    }
  }, 400);
}

onRequest('/pair/start', async ({ name, ssid, password }) => {
  const running = readPairing();
  if (running && running.status === 'running') throw new Error('A pairing run is already in progress.');
  const cloud = cloudSettings();
  saveSetup({ wifi: { ssid, password } });
  const wifi = readSetup().wifi;
  if (!wifi.ssid) throw new Error('Enter the name of the Wi-Fi network the fan should join.');
  const job = {
    jobId: crypto.randomBytes(6).toString('hex'),
    stateFile: files.pairing,
    name: String(name || '').trim() || 'Ceiling Fan',
    ssid: wifi.ssid,
    password: wifi.password || '',
    cloud,
    networks: readSetup().networks || [],
  };
  const worker = spawn(process.execPath, [path.join(__dirname, 'pair-worker.js')], {
    detached: true,
    stdio: ['pipe', 'ignore', 'ignore'],
    env: process.env,
  });
  worker.on('error', () => {});
  // Seed the file so the page has something to show before the worker's first write.
  const seeded = {
    status: 'running', jobId: job.jobId, pid: worker.pid, name: job.name, ssid: job.ssid, host: lan.hostName(),
    startedAt: Date.now(), updatedAt: Date.now(), log: [], fans: [], error: null, tokenExpiresAt: null,
    steps: pairing.STEPS.map(([key, title]) => ({ key, title, state: 'pending', detail: '' })),
  };
  storage.writePrivate(files.pairing, seeded);
  worker.stdin.end(JSON.stringify(job));
  worker.unref();
  lastPushed = 0;
  watchPairing();
  return seeded;
});

onRequest('/pair/state', () => {
  const state = readPairing();
  if (state && state.status === 'running') watchPairing();
  return state;
});

onRequest('/pair/cancel', () => {
  const state = readPairing();
  if (state && state.status === 'running' && state.pid) {
    try {
      process.kill(state.pid, 'SIGTERM');
    } catch (error) { /* already gone */ }
  }
  return { cancelled: true };
});

/** Forgets the finished run (its result, local key included, is in the config by now). */
onRequest('/pair/clear', () => {
  const state = readPairing();
  if (state && state.status === 'running') throw new Error('The pairing run is still going.');
  storage.remove(files.pairing);
  return { cleared: true };
});

// MARK: moving over from fanctl

onRequest('/import/fanctl', async ({ text, folder }) => {
  let source = text;
  let importedSetup = false;
  if (!source && folder) {
    const base = String(folder).trim().replace(/^~(?=$|\/)/, os.homedir());
    const devicesFile = base.endsWith('.json') ? base : path.join(base, 'devices.json');
    try {
      source = fs.readFileSync(devicesFile, 'utf8');
    } catch (error) {
      throw new Error(`Couldn't read ${devicesFile} on ${lan.hostName()}: ${error.code === 'ENOENT' ? 'no such file' : error.message}.`);
    }
    try {
      const ini = fanctlFiles.readSettings(path.dirname(devicesFile));
      const update = {};
      if (ini.cloud) update.cloud = ini.cloud;
      if (ini.wifi) update.wifi = ini.wifi;
      if (ini.networks.length) update.networks = [...new Set([...(readSetup().networks || []), ...ini.networks])];
      if (Object.keys(update).length) {
        saveSetup(update);
        importedSetup = true;
      }
    } catch (error) { /* no fan.ini beside it: the fans are still worth importing */ }
  }
  let saved;
  try {
    saved = JSON.parse(source || '');
  } catch (error) {
    throw new Error("That isn't the contents of fanctl's devices.json (it should start with [ and be JSON).");
  }
  if (!Array.isArray(saved)) throw new Error("That isn't fanctl's devices.json: it should be a list of fans.");
  const entries = [];
  for (const item of saved) {
    if (!item || typeof item.id !== 'string' || typeof item.localKey !== 'string') continue;
    const fan = fanctlFiles.toPluginFan(item);
    entries.push({ fan, info: { product: item.productName || '', productId: item.productID || '' } });
  }
  await Promise.all(entries.map(async (entry) => {
    if (!lan.isIPv4(entry.fan.ip)) {
      entry.check = { reachable: false, reason: 'No address saved.' };
      return;
    }
    try {
      const result = await device.probe(target(entry.fan));
      entry.fan.version = result.version;
      entry.check = { reachable: true };
    } catch (error) {
      entry.check = { reachable: false, reason: error.message, kind: error.kind || null };
    }
  }));
  return { fans: entries, setup: importedSetup ? publicSetup() : null };
});

send('ready', { server: true });
