'use strict';

// Pairing a fan without the vendor app, and fetching fans' keys from Tuya.
// Used by `fanctl pair` and `fanctl refresh` (bin/fanctl.js) and by the
// settings page in the Homebridge UI.

const { execFile } = require('child_process');
const { TuyaCloud, FAN_CATEGORIES } = require('./cloud');
const { md5 } = require('./frames');
const { sendSecureApConfig, secureApConfigFrame } = require('./provisioning');
const lan = require('./lan');
const dpsMap = require('./dps');

/** The cloud user fans get registered to when an app schema is used. */
const CLOUD_USERNAME = 'martec-fans';

/** Networks Tuya modules use for their pairing hotspot. */
const HOTSPOT_PREFIXES = ['192.168.175.', '192.168.176.'];

const STEPS = [
  ['token', 'Get a pairing token from Tuya'],
  ['join', "Join the fan's own Wi-Fi network"],
  ['send', 'Hand the fan your Wi-Fi details'],
  ['online', 'Get back online'],
  ['activate', 'Fan joins your Wi-Fi and activates'],
  ['locate', 'Find the fan on your network'],
];

class PairingError extends Error {
  constructor(message, hint) {
    super(message);
    this.name = 'PairingError';
    this.hint = hint || null;
  }
}

class Cancelled extends Error {
  constructor() {
    super('Pairing was cancelled.');
    this.name = 'Cancelled';
  }
}

function cloudFrom(settings) {
  return new TuyaCloud({ endpoint: settings.endpoint, accessId: settings.accessId, accessSecret: settings.accessSecret });
}

/**
 * The Tuya user new fans get registered to. In order of preference: a uid given
 * outright, a user made under your own app schema, or the app account already
 * linked to the cloud project.
 */
async function pairingUser(cloud, settings) {
  if (settings.uid) return { uid: settings.uid, source: 'the uid you entered' };
  if (settings.schema) {
    const uid = await cloud.syncUser({
      schema: settings.schema,
      countryCode: settings.countryCode || '61',
      username: CLOUD_USERNAME,
      passwordMd5: md5(Buffer.from(settings.accessSecret + CLOUD_USERNAME)).toString('hex'),
    });
    return { uid, source: 'a user under your app schema' };
  }
  const uid = (await cloud.linkedDevices()).map((device) => device.uid).find((value) => typeof value === 'string' && value);
  if (uid) return { uid, source: 'the app account linked to your cloud project' };
  throw new PairingError(
    'No Tuya user to pair with: the cloud project has no linked app account with a device in it, and no app schema or uid is set.',
    'In the Tuya developer console open the project > Devices > Link App Account, or fill in the app schema under Advanced.');
}

/** Checks the cloud keys the way `fanctl check` does. */
async function checkCloud(settings) {
  const cloud = cloudFrom(settings);
  await cloud.authenticate();
  const user = await pairingUser(cloud, settings);
  const token = await cloud.pairingToken(user.uid, settings.timeZone || defaultTimeZone());
  return {
    endpoint: cloud.endpoint,
    user: user.source,
    uidEnding: user.uid.slice(-4),
    region: token.region,
    tokenMinutes: Math.max(1, Math.round(token.lifetime / 60)),
  };
}

function defaultTimeZone() {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'Australia/Sydney';
  } catch (error) {
    return 'Australia/Sydney';
  }
}

/** Reads one device's record (local key, product, data points) into a fan entry. */
async function fetchFan(cloud, id, name) {
  const record = await cloud.device(id);
  if (typeof record.local_key !== 'string' || !record.local_key) {
    throw new PairingError(`Tuya returned no local key for device ${id}.`);
  }
  let described = null;
  try {
    const model = await cloud.dataModel(id);
    if (model.length) described = dpsMap.describeModel(model);
  } catch (error) { /* fall through to the simpler listing */ }
  if (!described) {
    try {
      const codes = await cloud.dataPointCodes(id);
      if (Object.keys(codes).length) described = { dataPoints: codes };
    } catch (error) { /* the defaults will have to do */ }
  }
  const dps = described ? dpsMap.mapFromModel(described) : {};
  const fan = {
    name: name || record.name || 'Ceiling Fan',
    id,
    key: record.local_key,
    ip: '',
    version: '3.5',
  };
  // The module's own serial: unlike `id` it survives re-pairing.
  if (typeof record.uuid === 'string' && record.uuid) fan.uuid = record.uuid;
  if (Object.keys(dps).length) fan.dps = dps;
  return {
    fan,
    info: {
      cloudName: record.name || '',
      product: record.product_name || '',
      productId: record.product_id || '',
      category: record.category || '',
      online: record.online === true,
      activeTime: Number(record.active_time) || 0,
    },
    /** Tuya's description of the data points: { dataPoints, ranges, options }. */
    model: described || {},
  };
}

/**
 * Every fan Tuya knows about for this project, with its local key.
 * Other kinds of device on the account are left alone and only named.
 * A fan that was re-paired shows up twice at Tuya (old and new id); only the
 * newest registration of each physical fan is returned.
 */
async function listCloudFans(settings) {
  const cloud = cloudFrom(settings);
  let records = await cloud.linkedDevices();
  if (settings.schema || settings.uid) {
    try {
      const user = await pairingUser(cloud, settings);
      records = records.concat(await cloud.devicesOfUser(user.uid));
    } catch (error) { /* the linked devices are still worth returning */ }
  }
  const seen = new Set();
  const entries = [];
  const skipped = [];
  for (const record of records) {
    if (typeof record.id !== 'string' || seen.has(record.id)) continue;
    seen.add(record.id);
    if (!FAN_CATEGORIES.has(record.category || '')) {
      skipped.push(record.name || record.id);
      continue;
    }
    entries.push(await fetchFan(cloud, record.id, record.name));
  }
  // Newest registration first, so the first of each uuid is the live one.
  entries.sort((a, b) => (Number(b.info.online) - Number(a.info.online)) || (b.info.activeTime - a.info.activeTime));
  const fans = [];
  const superseded = [];
  for (const entry of entries) {
    const twin = entry.fan.uuid && fans.find((kept) => kept.fan.uuid === entry.fan.uuid);
    if (twin) superseded.push({ id: entry.fan.id, replacedBy: twin.fan.id });
    else fans.push(entry);
  }
  return { fans, skipped, superseded };
}

// MARK: finding the hotspot

function run(tool, args) {
  return new Promise((resolve) => {
    execFile(tool, args, { timeout: 1500 }, (error, stdout) => resolve(error ? '' : String(stdout).trim()));
  });
}

/** The router address DHCP handed out on `interfaceName`, if the system will say. */
async function routerOf(interfaceName) {
  if (process.platform === 'darwin') {
    return run('/usr/sbin/ipconfig', ['getoption', interfaceName, 'router']);
  }
  if (process.platform === 'linux') {
    const match = (await run('ip', ['-4', 'route', 'show', 'default', 'dev', interfaceName])).match(/via\s+([\d.]+)/);
    return match ? match[1] : '';
  }
  return '';
}

const prefixOf = (address) => address.split('.').slice(0, 3).join('.');

/** Whether this computer seems to have a Wi-Fi interface at all (null = can't tell). */
async function hasWifi() {
  if (process.platform === 'darwin') {
    const ports = await run('/usr/sbin/networksetup', ['-listallhardwareports']);
    return ports ? /Hardware Port:\s*(Wi-Fi|AirPort)/i.test(ports) : null;
  }
  if (process.platform === 'linux') {
    const fs = require('fs');
    try {
      return fs.readdirSync('/sys/class/net').some((name) => fs.existsSync(`/sys/class/net/${name}/wireless`));
    } catch (error) {
      return null;
    }
  }
  return null;
}

/**
 * Addresses where a fan's hotspot may be: the router of any network this
 * computer has joined since `before`, or of a network Tuya hotspots use.
 */
async function hotspotCandidates(before) {
  const candidates = [];
  for (const entry of lan.hostAddresses()) {
    const fresh = !before.has(entry.address);
    const tuya = HOTSPOT_PREFIXES.some((prefix) => entry.address.startsWith(prefix));
    if (!fresh && !tuya) continue;
    const prefix = prefixOf(entry.address);
    const router = await routerOf(entry.interface);
    const hosts = [];
    if (router && prefixOf(router) === prefix) hosts.push(router);
    if (!hosts.includes(`${prefix}.1`)) hosts.push(`${prefix}.1`);
    for (const host of hosts) candidates.push({ host, local: entry.address });
  }
  return candidates;
}

// MARK: the pairing job

/**
 * Pairs one fan that is in hotspot (AP) pairing mode.
 *
 * job = {
 *   name, ssid, password,
 *   cloud: { endpoint, accessId, accessSecret, schema?, uid?, countryCode?, timeZone? },
 *   networks: [...]        extra networks to look for the fan on afterwards
 *   apAddress: 'host:port' skip hotspot detection (tests)
 *   timings: {...}         shorter waits (tests)
 * }
 * `report(state)` is called with the whole state after every change.
 * Resolves with the final state; never rejects.
 */
async function runPairing(job, { report = () => {}, signal } = {}) {
  const timings = { joinPollMs: 500, goneMs: 25000, onlineMs: 360000, activateMs: 180000, pollMs: 2000, locateTries: 6, locatePauseMs: 5000, ...(job.timings || {}) };
  const state = {
    status: 'running',
    name: job.name,
    ssid: job.ssid,
    host: lan.hostName(),
    startedAt: Date.now(),
    steps: STEPS.map(([key, title]) => ({ key, title, state: 'pending', detail: '' })),
    log: [],
    tokenExpiresAt: null,
    error: null,
    fans: [],
    /** Per device id: what Tuya says about the product and its data points. */
    details: {},
  };
  const publish = () => {
    state.updatedAt = Date.now();
    try { report(JSON.parse(JSON.stringify(state))); } catch (error) { /* reporting must not stop the job */ }
  };
  const log = (text) => {
    state.log.push({ at: Date.now(), text });
    if (state.log.length > 200) state.log.shift();
    publish();
  };
  const step = (key, stepState, detail) => {
    const entry = state.steps.find((candidate) => candidate.key === key);
    entry.state = stepState;
    if (detail !== undefined) entry.detail = detail;
    publish();
  };
  const check = () => {
    if (signal && signal.aborted) throw new Cancelled();
  };
  const pause = async (ms) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      check();
      await new Promise((resolve) => setTimeout(resolve, Math.min(200, end - Date.now())));
    }
    check();
  };

  let current = 'token';
  try {
    if (!job.ssid) throw new PairingError('No Wi-Fi name given.');
    const before = new Set(lan.hostAddresses().map((entry) => entry.address));

    // 1. The token only lasts a few minutes, so everything else is ready first.
    step('token', 'active');
    const cloud = cloudFrom(job.cloud);
    const user = await pairingUser(cloud, job.cloud);
    const token = await cloud.pairingToken(user.uid, job.cloud.timeZone || defaultTimeZone());
    // Fails here, before anything is sent, if the details are too long for the fan.
    secureApConfigFrame(job.ssid, job.password || '', token.deviceToken);
    state.tokenExpiresAt = Date.now() + token.lifetime * 1000;
    step('token', 'done', `Issued for ${user.source}; valid for ${Math.max(1, Math.round(token.lifetime / 60))} minutes.`);
    check();

    // 2. Wait for this computer to be on the fan's hotspot, then
    // 3. run the TLS-PSK handshake and send the Wi-Fi details inside the tunnel.
    // Nothing is sent to anything that doesn't complete the handshake, so a
    // network that turns out not to be a fan just means waiting on.
    current = 'join';
    step('join', 'active', `Waiting for ${state.host} to join the fan's network…`);
    const joinDeadline = state.tokenExpiresAt - 45000;
    let fixed = null;
    if (job.apAddress) {
      const [host, port] = String(job.apAddress).split(':');
      fixed = [{ host, port: Number(port) || 6668, local: null }];
    }
    const lastTried = new Map();
    let lastFailure = null;
    let sent = null;
    let target = null;
    while (!sent) {
      check();
      if (Date.now() > joinDeadline) {
        if (lastFailure) {
          throw new PairingError(`No fan completed the secure pairing handshake before the token ran out (last attempt: ${lastFailure}).`,
            "Put the fan back into hotspot pairing mode and start again. If it keeps happening, this fan's firmware may pair differently from the Metro DC this was built on.");
        }
        throw new PairingError(`${state.host} didn't join a fan's Wi-Fi network before the token ran out. Nothing was sent.`,
          "Check the fan is in hotspot pairing mode (its own open Wi-Fi network is visible), then start again.");
      }
      const candidates = (fixed || await hotspotCandidates(before))
        .filter((candidate) => Date.now() - (lastTried.get(candidate.host) || 0) > 4000);
      if (candidates.length === 0) {
        await pause(timings.joinPollMs);
        continue;
      }
      for (const candidate of candidates) {
        lastTried.set(candidate.host, Date.now());
        step('join', 'done', candidate.local ? `Joined as ${candidate.local}; fan at ${candidate.host}.` : `Fan at ${candidate.host}.`);
        current = 'send';
        step('send', 'active', `Talking to the fan at ${candidate.host}…`);
        const attempt = await sendSecureApConfig({
          host: candidate.host, port: candidate.port || 6668, ssid: job.ssid, password: job.password || '',
          token: token.deviceToken, attempts: 3, log, signal,
        });
        check();
        if (attempt.delivered) {
          sent = attempt;
          target = candidate;
          break;
        }
        lastFailure = `${candidate.host}: ${attempt.error ? attempt.error.message : 'no connection'}`;
        log(`nothing at ${candidate.host} completed the pairing handshake; still waiting for a fan`);
        current = 'join';
        step('send', 'pending', '');
        step('join', 'active', `Nothing at ${candidate.host} answered as a fan. Still waiting for ${state.host} to join the fan's network…`);
      }
    }
    if (sent.reply && !sent.reply.accepted) {
      throw new PairingError(`The fan answered with ${sent.reply.text}.`,
        "It didn't accept the Wi-Fi details, so it will stay in pairing mode. This fan's firmware may use a different pairing key from the Metro DC this was built on.");
    }
    step('send', 'done', sent.reply ? `The fan acknowledged: ${sent.reply.text}` : 'Sent (the fan gave no reply).');

    // The fan drops its hotspot to join the real network: that is what success looks like.
    const local = target.local || (job.apAddress ? null : sent.localAddress);
    current = 'online';
    step('online', 'active', "Waiting for the fan to drop its own network…");
    if (local && !job.apAddress) {
      const goneBy = Date.now() + timings.goneMs;
      while (Date.now() < goneBy && lan.hostAddresses().some((entry) => entry.address === local)) await pause(500);
      const gone = !lan.hostAddresses().some((entry) => entry.address === local);
      log(gone ? "the fan's hotspot went away, which is what success looks like"
        : "the fan's hotspot is still up; carrying on in case it worked");
    }

    // 4. Back to the normal network (macOS does this by itself once the hotspot is gone).
    step('online', 'active', `Waiting for ${state.host} to be back online. Rejoin your normal Wi-Fi if it doesn't happen by itself.`);
    const onlineBy = Date.now() + timings.onlineMs;
    for (;;) {
      check();
      try {
        await cloud.authenticate();
        break;
      } catch (error) {
        if (!error.offline) throw error;
        if (Date.now() > onlineBy) {
          throw new PairingError(`${state.host} is still offline.`,
            'The fan may well have paired. Once this computer is back online, use "Fetch from Tuya" to pick it up.');
        }
        await pause(timings.pollMs);
      }
    }
    step('online', 'done', 'Online.');

    // 5. The fan joins the Wi-Fi and activates with Tuya, once.
    current = 'activate';
    step('activate', 'active', `Waiting for the fan to join "${job.ssid}" and activate with Tuya…`);
    let activated = [];
    const activateBy = Date.now() + timings.activateMs;
    let reportedFailure = false;
    while (activated.length === 0) {
      check();
      let result = { succeeded: [], failed: [] };
      try {
        result = await cloud.pairingResult(token.token);
      } catch (error) {
        if (!error.offline) throw error;
      }
      if (result.failed.length && !reportedFailure) {
        reportedFailure = true;
        log(`Tuya reports a failed attempt: ${JSON.stringify(result.failed)}`);
      }
      activated = result.succeeded;
      if (activated.length) break;
      if (Date.now() > activateBy) {
        throw new PairingError('The fan did not activate within 3 minutes.',
          'Usual causes: the Wi-Fi name or password is wrong, the network is not 2.4 GHz, or the fan cannot reach the internet for this one-time step. '
          + 'If it does turn up later, "Fetch from Tuya" will pick it up.');
      }
      await pause(timings.pollMs);
    }

    const ids = activated.map((entry) => entry.id || entry.device_id || entry.devId).filter((id) => typeof id === 'string');
    for (const [index, id] of ids.entries()) {
      const name = ids.length === 1 ? job.name : `${job.name || 'Fan'} ${index + 1}`;
      const fetched = await fetchFan(cloud, id, name);
      state.fans.push(fetched.fan);
      state.details[id] = { info: fetched.info, model: fetched.model };
      log(`paired ${fetched.info.product || 'a fan'}, id ${id}; local key received`);
    }
    if (state.fans.length === 0) throw new PairingError('Tuya reported success but named no device.', 'Use "Fetch from Tuya" to pick it up.');
    step('activate', 'done', `Activated: ${state.fans.map((fan) => fan.id).join(', ')}.`);

    // 6. Find it on the LAN. The fan needs a moment before it answers.
    current = 'locate';
    step('locate', 'active', 'Looking for the fan on your network…');
    const networks = job.networksOnly
      ? [...(job.networks || [])]
      : [...new Set([...lan.hostNetworks(), ...(job.networks || [])])];
    for (let attempt = 1; attempt <= timings.locateTries; attempt++) {
      check();
      const missing = state.fans.filter((fan) => !fan.ip);
      if (missing.length === 0) break;
      const result = await lan.findFans({ fans: missing, networks, signal, port: job.lanPort || 6668 });
      for (const fan of missing) {
        const hit = result.found[fan.id];
        if (hit) {
          fan.ip = hit.ip;
          fan.version = hit.version;
        }
      }
      publish();
      if (state.fans.every((fan) => fan.ip)) break;
      if (attempt < timings.locateTries) await pause(timings.locatePauseMs);
    }
    const lost = state.fans.filter((fan) => !fan.ip);
    if (lost.length === 0) {
      step('locate', 'done', `Found at ${state.fans.map((fan) => fan.ip).join(', ')}; local control works.`);
    } else {
      step('locate', 'warning', `Paired, but not found on ${networks.join(', ') || 'this network'}. Look up its address in your router and enter it by hand.`);
    }
    state.status = 'done';
  } catch (error) {
    const cancelled = error instanceof Cancelled;
    state.status = cancelled ? 'cancelled' : 'failed';
    state.error = { message: error.message, hint: error.hint || null };
    const entry = state.steps.find((candidate) => candidate.key === current);
    if (entry && entry.state !== 'done') {
      entry.state = cancelled ? 'cancelled' : 'failed';
      entry.detail = error.message;
    }
  }
  state.finishedAt = Date.now();
  publish();
  return state;
}

/**
 * For trying the flow without a real fan (test/rig.js, test/selftest.js):
 * where the "hotspot" is, which port the paired fan answers on, shorter waits.
 */
function applyRigSettings(job, env = process.env) {
  if (env.MARTEC_FAN_AP_ADDRESS) job.apAddress = env.MARTEC_FAN_AP_ADDRESS;
  if (Number(env.MARTEC_FAN_LAN_PORT)) job.lanPort = Number(env.MARTEC_FAN_LAN_PORT);
  if (env.MARTEC_FAN_TIMINGS) {
    try {
      job.timings = { ...JSON.parse(env.MARTEC_FAN_TIMINGS), ...(job.timings || {}) };
    } catch (error) { /* not JSON: keep the normal waits */ }
  }
  return job;
}

module.exports = {
  STEPS, PairingError, Cancelled, CLOUD_USERNAME,
  runPairing, checkCloud, listCloudFans, fetchFan, pairingUser, cloudFrom, applyRigSettings,
  defaultTimeZone, hasWifi, hotspotCandidates,
};
