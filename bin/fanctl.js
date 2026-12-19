#!/usr/bin/env node
'use strict';

// fanctl: app-free pairing and LAN-only control for Tuya-based Martec fans,
// from the command line. It keeps its two files (fan.ini, devices.json) in one
// folder, and uses the same library as the Homebridge plugin it ships with.

const fs = require('fs');
const path = require('path');
const readline = require('readline');
const { spawnSync } = require('child_process');
const { TuyaCloud } = require('../lib/cloud');
const device = require('../lib/device');
const dpsMap = require('../lib/dps');
const files = require('../lib/fanctl-files');
const lan = require('../lib/lan');
const pairing = require('../lib/pairing');
const provisioning = require('../lib/provisioning');

const USAGE = `fanctl: app-free pairing and LAN-only control for Tuya-based Martec fans

Setting up
  fanctl check                    verify the Tuya cloud keys in fan.ini
  fanctl pair [--name NAME]       pair a fan that is in hotspot (AP) mode
  fanctl refresh                  re-fetch fans and their local keys from Tuya
  fanctl find [NETWORK ...]       find saved fans' addresses, e.g. find 192.168.1.0/24
  fanctl address FAN IP [VER]     set a fan's address by hand
  fanctl list [--keys]            show saved fans
  fanctl forget FAN [--yes]       remove a saved fan and its key
  fanctl homebridge               print the Homebridge config for saved fans

Day to day (LAN only; nothing here contacts Tuya)
  fanctl status FAN               read every data point
  fanctl set FAN DP=VALUE ...     write data points, e.g. 1=true 3=4
  fanctl monitor FAN              print changes as they happen
  fanctl blink FAN                flash a fan's light to tell which one it is

Other
  fanctl discover [SECONDS]       list Tuya devices announcing on this network
  fanctl api METHOD PATH [JSON]   raw signed request to the Tuya cloud
  fanctl selftest                 check the crypto and protocol code

Options
  --dir PATH    folder holding fan.ini and devices.json (default: current folder)
`;

class Failure extends Error {}
class Cancelled extends Error {
  constructor() {
    super('Cancelled.');
  }
}

const interactive = () => Boolean(process.stdin.isTTY && process.stdout.isTTY);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// MARK: output

/**
 * Prints to the terminal and appends to logs/fanctl.log, so a pairing run can
 * be reviewed afterwards. Secrets are never passed to it.
 */
const Log = {
  file: null,
  open(folder) {
    try {
      fs.mkdirSync(path.join(folder, 'logs'), { recursive: true });
      this.file = path.join(folder, 'logs', 'fanctl.log');
    } catch (error) {
      this.file = null;
    }
  },
  /** To the log file only: for detail nobody wants on screen. */
  detail(text) {
    if (!this.file) return;
    const now = new Date();
    const pad = (number) => String(number).padStart(2, '0');
    const stamp = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
    try {
      fs.appendFileSync(this.file, `${stamp}  ${text}\n`);
    } catch (error) { /* a log that can't be written must not stop the work */ }
  },
  say(text) {
    console.log(text);
    this.detail(text);
  },
};

/** The library words its hints for the settings page; this is the same advice for a terminal. */
function forTerminal(text) {
  return String(text || '')
    .replace(/use "Fetch from Tuya" to pick it up/gi, 'run `fanctl refresh` to pick it up')
    .replace(/"Fetch from Tuya" will pick it up/g, '`fanctl refresh` will pick it up')
    .replace('fill in the app schema under Advanced', "set 'schema' in fan.ini")
    .replace('the uid you entered', 'the uid in fan.ini')
    .replace('Look up its address in your router and enter it by hand.', 'Look up its address in your router, then run `fanctl address`.')
    .replace("Pick the one shown on the project's Overview page.", "Change 'endpoint' in fan.ini to the one shown on the project's Overview page (fan.example.ini lists them).")
    .replace("doesn't match the cloud project.", "in fan.ini doesn't match the cloud project.");
}

/** "  1 (switch) = true", one line per data point, in numeric order. */
function describe(dps, names) {
  const order = (key) => (/^\d+$/.test(key) ? Number(key) : Number.MAX_SAFE_INTEGER);
  return Object.keys(dps)
    .sort((a, b) => order(a) - order(b) || a.localeCompare(b))
    .map((key) => `  ${key}${names && names[key] ? ` (${names[key]})` : ''} = ${JSON.stringify(dps[key])}`)
    .join('\n');
}

/**
 * "true"/"false" become booleans, whole numbers become integers, anything
 * else stays text. Prefix with `s:` to force text (e.g. `s:5`).
 */
function parseValue(text) {
  if (text.startsWith('s:')) return text.slice(2);
  if (text === 'true') return true;
  if (text === 'false') return false;
  if (/^-?\d+$/.test(text)) return Number(text);
  return text;
}

// MARK: asking in the terminal

function ask(question) {
  return new Promise((resolve, reject) => {
    const prompt = readline.createInterface({ input: process.stdin, output: process.stdout });
    let answered = false;
    prompt.on('SIGINT', () => {
      answered = true;
      prompt.close();
      process.stdout.write('\n');
      reject(new Cancelled());
    });
    prompt.on('close', () => {
      if (!answered) resolve('');
    });
    prompt.question(question, (answer) => {
      answered = true;
      prompt.close();
      resolve(answer.trim());
    });
  });
}

/** Reads a line without showing it, so a password never has to be written down. */
function askHidden(question) {
  return new Promise((resolve, reject) => {
    const input = process.stdin;
    let text = '';
    const finish = (error) => {
      input.removeListener('data', onData);
      input.setRawMode(false);
      input.pause();
      process.stdout.write('\n');
      if (error) return reject(error);
      // A paste can carry the terminal's bracketed-paste markers.
      resolve(text.replace(/\u001b\[20[01]~/g, '').replace(/\u001b\[[0-9;]*[A-Za-z~]/g, ''));
    };
    const onData = (chunk) => {
      for (const character of chunk.toString('utf8')) {
        if (character === '\r' || character === '\n' || character === '\u0004') return finish();
        if (character === '\u0003') return finish(new Cancelled());
        if (character === '\u007f' || character === '\b') text = text.slice(0, -1);
        else text += character;
      }
      return undefined;
    };
    process.stdout.write(question);
    input.setRawMode(true);
    input.resume();
    input.on('data', onData);
  });
}

// MARK: shared steps

/** Networks worth searching for fans: this computer's, the saved fans', and any named. */
function searchNetworks(store, settings, extra = []) {
  return [...new Set([...lan.hostNetworks(), ...files.networksOfSaved(store.devices), ...(settings ? settings.networks : []), ...extra])];
}

function optionalSettings(folder) {
  try {
    return files.readSettings(folder);
  } catch (error) {
    return null;
  }
}

function cloudSettings(settings) {
  if (!settings.cloud) throw new Failure(`${settings.file} is missing 'access_id' or 'access_secret' in [tuya].`);
  if (!settings.cloud.endpoint) throw new Failure(`${settings.file} is missing 'endpoint' in [tuya].`);
  return settings.cloud;
}

/** Looks for `devices` on the network and records where each one answers. Returns the ones found. */
async function locate(store, devices, networks, { quiet = false } = {}) {
  const showProgress = !quiet && process.stdout.isTTY;
  const result = await lan.findFans({
    fans: devices.map(files.target),
    networks,
    log: (text) => Log.detail(`find: ${text}`),
    onProgress: (progress) => {
      if (showProgress && progress.stage === 'sweep' && progress.total) {
        process.stdout.write(`\r  checked ${progress.done} of ${progress.total} addresses`);
      }
    },
  });
  if (showProgress) process.stdout.write('\r\u001b[K');
  const found = [];
  const cleared = [];
  let changed = false;
  for (const saved of devices) {
    const hit = result.found[saved.id];
    if (!hit) {
      // One address, one fan: if another fan has just proved it lives at this
      // fan's saved address, that address is certainly out of date.
      const owner = devices.find((other) => other !== saved && result.found[other.id]
        && result.found[other.id].ip === saved.ip && result.found[other.id].port === (Number(saved.port) || 6668));
      if (owner) {
        cleared.push({ saved, was: saved.ip, owner });
        delete saved.ip;
        delete saved.port;
        changed = true;
      }
      continue;
    }
    found.push(saved);
    if (saved.ip !== hit.ip || saved.version !== hit.version) {
      saved.ip = hit.ip;
      saved.version = hit.version;
      changed = true;
    }
  }
  if (changed) store.save();
  return { found, cleared, strangers: result.strangers, networks: result.networks };
}

/**
 * The saved fan called `query`, ready to talk to: its address looked up if it
 * isn't known yet, and its protocol version worked out if that isn't.
 */
async function resolveFan(store, query, folder) {
  const saved = store.find(query);
  if (!lan.isIPv4(saved.ip)) {
    const networks = searchNetworks(store, optionalSettings(folder));
    console.log(`Looking for '${saved.name}' on ${networks.join(', ')} ...`);
    await locate(store, [saved], networks);
    if (!lan.isIPv4(saved.ip)) {
      throw new Failure(`Don't know '${saved.name}'s address, and it wasn't found on ${networks.join(', ')}. `
        + `Look it up in your router, then: fanctl address ${saved.name} IP`);
    }
  }
  if (!saved.version) {
    try {
      saved.version = (await device.probe(files.target(saved))).version;
    } catch (error) {
      throw unreachable(saved, error);
    }
    store.save();
  }
  return saved;
}

/** Why a fan couldn't be reached, as a sentence. */
function unreachable(saved, error) {
  if (error.kind === 'handshake') {
    return new Failure(`Something answers at ${saved.ip}, but not to '${saved.name}'s key (${error.message}). `
      + 'Either the address now belongs to another device, or the fan was paired again and has a new key: run `fanctl refresh`.');
  }
  return new Failure(`'${saved.name}' is not reachable at ${saved.ip}: ${error.message}.`);
}

async function readFan(saved) {
  try {
    return await device.readStatus(files.target(saved));
  } catch (error) {
    throw unreachable(saved, error);
  }
}

// MARK: commands

const commands = {};

commands.check = async ({ folder }) => {
  const settings = files.readSettings(folder);
  const result = await pairing.checkCloud(cloudSettings(settings));
  Log.say(`Cloud keys accepted by ${result.endpoint}.`);
  Log.say(`Pairing will use ${forTerminal(result.user)} (uid ends …${result.uidEnding}).`);
  Log.say(`Pairing token issued for region ${result.region}, valid for ${result.tokenMinutes} minutes.`);
  Log.say(settings.wifi ? 'Ready to pair.' : 'Ready to pair. fan.ini has no Wi-Fi details, so pair will ask for them.');
};

/** The network the fan should join: from fan.ini, or asked for (the password without echo). */
async function wifiDetails(settings) {
  if (settings.wifi) return settings.wifi;
  if (!interactive()) throw new Failure("fan.ini has no Wi-Fi name under [wifi], and there's no terminal to ask in.");
  const ssid = await ask('Name of the 2.4 GHz Wi-Fi network the fan should join: ');
  if (!ssid) throw new Failure('No Wi-Fi name given.');
  const password = await askHidden('Its password (hidden as you type): ');
  console.log(`  (got ${password.length} characters)`);
  return { ssid, password };
}

commands.pair = async ({ folder, store, options }) => {
  const settings = files.readSettings(folder);
  const cloud = cloudSettings(settings);
  const wifi = await wifiDetails(settings);

  let name = options.name;
  if (!name && interactive()) {
    const fallback = store.freeName(`fan-${store.devices.length + 1}`);
    name = (await ask(`What should this fan be called, e.g. bedroom? [${fallback}] `)) || fallback;
  }
  name = String(name || `fan-${store.devices.length + 1}`).trim().toLowerCase().replace(/\s+/g, '-');

  const job = pairing.applyRigSettings({
    name, ssid: wifi.ssid, password: wifi.password, cloud,
    networks: [...files.networksOfSaved(store.devices), ...settings.networks],
  });
  if (!job.apAddress && lan.hostAddresses().length === 0) {
    throw new Failure('This computer has no network address; join your normal network first.');
  }

  Log.say("Put the fan into pairing mode: switch it on at the wall, then within 20 seconds hold the");
  Log.say("light-bulb button on the remote until the fan beeps. Its own open Wi-Fi network (usually");
  Log.say("SmartLife-XXXX) should then show in this computer's Wi-Fi menu. Don't join it yet.");
  if (interactive()) await ask('Press Return when you can see it ... ');

  // Ctrl-C stops cleanly: nothing more is sent, and the run says where it got to.
  const controller = new AbortController();
  const onInterrupt = () => controller.abort();
  process.on('SIGINT', onInterrupt);

  const titled = new Set();
  const lastDetail = {};
  let logged = 0;
  const report = (state) => {
    for (const entry of state.log.slice(logged)) {
      // The handshake's blow-by-blow goes to the log file only.
      if (/^secure AP:|not open yet/.test(entry.text)) Log.detail(entry.text);
      else Log.say(`  ${entry.text}`);
    }
    logged = state.log.length;
    state.steps.forEach((step, index) => {
      if (step.state === 'pending') return;
      if (!titled.has(step.key)) {
        titled.add(step.key);
        Log.say(`Step ${index + 1} of ${state.steps.length}: ${step.title}`);
        if (step.key === 'join') Log.say("  Join the fan's network from the Wi-Fi menu now.");
      }
      const failed = step.state === 'failed' || step.state === 'cancelled';
      if (step.detail && !failed && step.detail !== lastDetail[step.key]) {
        lastDetail[step.key] = step.detail;
        Log.say(`  ${forTerminal(step.detail)}`);
      }
    });
  };
  const state = await pairing.runPairing(job, { report, signal: controller.signal });
  process.removeListener('SIGINT', onInterrupt);

  if (state.status === 'cancelled') throw new Cancelled();
  if (state.status !== 'done') {
    const failure = new Failure(state.error ? state.error.message : 'Pairing did not finish.');
    failure.hint = state.error && state.error.hint;
    failure.note = 'logs/fanctl.log has the details of this run.';
    throw failure;
  }

  for (const fan of state.fans) {
    const details = state.details[fan.id] || {};
    if (fan.ip && job.lanPort) fan.port = job.lanPort;
    const outcome = store.adopt({ fan, info: details.info, model: details.model }, { name: fan.name });
    store.save();
    const saved = outcome.device;
    Log.say(`Paired '${saved.name}' (${saved.productName || 'unknown product'}), id ${saved.id}. Local key saved to devices.json.`);
    if (outcome.replacedId) Log.say(`  This fan was saved before as ${outcome.replacedId}; that entry now has its new id and key.`);
    if (!saved.ip) {
      Log.say(`  Once you know its address: fanctl address ${saved.name} IP`);
      continue;
    }
    try {
      const dps = await device.readStatus(files.target(saved));
      Log.say(`Local control works for '${saved.name}' at ${saved.ip}. Its data points:\n${describe(dps, saved.dataPoints)}`);
    } catch (error) {
      Log.say(`  Paired, but the first local read failed: ${error.message}`);
    }
  }
  Log.say('Next: give the fan a fixed address in your router and block its internet access.');
  Log.say('To bring it into Homebridge, use "Import from fanctl" in the plugin\'s settings, or `fanctl homebridge`.');
};

commands.refresh = async ({ folder, store }) => {
  const settings = files.readSettings(folder);
  const result = await pairing.listCloudFans(cloudSettings(settings));
  // An entry saved before module serials were recorded is matched to the
  // fan's newer registration through what Tuya says replaced it.
  for (const { id, replacedBy } of result.superseded) {
    const old = store.devices.find((saved) => saved.id === id);
    if (!old) continue;
    const newer = store.devices.find((saved) => saved.id === replacedBy);
    if (newer) {
      Log.say(`'${old.name}' is an earlier pairing of '${newer.name}' and no longer works. Remove it with: fanctl forget ${old.name}`);
    } else {
      old.id = replacedBy;
      Log.say(`'${old.name}' was paired again since it was saved; picking up its new id and key.`);
    }
  }
  for (const entry of result.fans) {
    const outcome = store.adopt(entry);
    const saved = outcome.device;
    Log.say(`${outcome.added ? 'Added' : 'Updated'} '${saved.name}' (${saved.productName || '?'}, id ${saved.id}); `
      + `Tuya shows it ${entry.info.online ? 'online' : 'offline'}.`);
    if (outcome.replacedId) Log.say(`  It was paired again since it was saved (it was ${outcome.replacedId}); it has a new key.`);
  }
  if (result.fans.length === 0) Log.say('Tuya lists no fans for this project.');
  if (result.skipped.length) Log.say(`Left alone (not fans): ${result.skipped.join(', ')}.`);
  store.save();
  if (store.devices.length === 0) return;
  const networks = searchNetworks(store, settings);
  const { found, cleared } = await locate(store, store.devices, networks);
  for (const entry of cleared) Log.say(`'${entry.saved.name}'s saved address ${entry.was} turned out to be '${entry.owner.name}'s, so it was cleared.`);
  Log.say(found.length ? `Answering on the network now: ${found.map((saved) => `${saved.name} (${saved.ip})`).join(', ')}.`
    : `None of the saved fans answers on ${networks.join(', ')} right now.`);
};

commands.find = async ({ folder, store, rest }) => {
  if (store.devices.length === 0) throw new Failure('No fans saved yet. Pair one with: fanctl pair');
  for (const network of rest) lan.expandNetwork(network);
  const networks = searchNetworks(store, optionalSettings(folder), rest);
  const count = store.devices.length;
  Log.say(`Looking for ${count === 1 ? 'the saved fan' : `${count} saved fans`} on ${networks.join(', ')} ...`);
  const { found, cleared, strangers } = await locate(store, store.devices, networks);
  const width = Math.max(...store.devices.map((saved) => saved.name.length));
  for (const saved of store.devices) {
    const stale = cleared.find((entry) => entry.saved === saved);
    let line = 'not found: nothing there answers to its key';
    if (found.includes(saved)) line = `${saved.ip}${saved.port ? `:${saved.port}` : ''}  protocol ${saved.version}`;
    else if (stale) line = `not found; its saved address ${stale.was} turned out to be '${stale.owner.name}'s, so it was cleared`;
    Log.say(`  ${saved.name.padEnd(width)}  ${line}`);
  }
  if (strangers.length) {
    Log.say(`${strangers.length === 1 ? 'One other address answers' : `${strangers.length} other addresses answer`} `
      + `on TCP 6668 but to none of the saved keys: ${strangers.join(', ')}.`);
  }
  if (found.length < count) {
    Log.say('A fan that is missing is switched off, on a network not searched (name it: fanctl find 192.168.2.0/24), '
      + 'or was paired again and has a new key (fanctl refresh).');
  }
};

commands.discover = async ({ store, rest }) => {
  const seconds = Number(rest[0]) > 0 ? Number(rest[0]) : 12;
  Log.say(`Listening for Tuya devices for ${seconds} seconds ...`);
  const beacons = await provisioning.discover(seconds * 1000);
  if (beacons.length === 0) {
    Log.say("None heard. Not every fan announces itself (the Metro DC doesn't); `fanctl find` looks for them instead.");
    return;
  }
  let changed = false;
  for (const beacon of beacons) {
    const saved = store.devices.find((candidate) => candidate.id === beacon.deviceId);
    Log.say(`${beacon.ip}  id ${beacon.deviceId}${saved ? ` ('${saved.name}')` : ' (not saved)'}  product ${beacon.productKey}  protocol ${beacon.version}`);
    if (saved && lan.isIPv4(beacon.ip) && (saved.ip !== beacon.ip || saved.version !== beacon.version)) {
      saved.ip = beacon.ip;
      if (device.VERSIONS.includes(beacon.version)) saved.version = beacon.version;
      changed = true;
    }
  }
  if (changed) store.save();
};

commands.address = async ({ store, rest }) => {
  needs(rest, 2, 'address FAN IP [VERSION]');
  const saved = store.find(rest[0]);
  const [ip, port] = rest[1].split(':');
  if (!lan.isIPv4(ip)) throw new Failure(`'${ip}' is not an IPv4 address.`);
  if (port !== undefined && !(Number(port) > 0 && Number(port) < 65536)) throw new Failure(`'${port}' is not a port.`);
  if (rest[2] !== undefined) {
    if (!device.VERSIONS.includes(rest[2])) throw new Failure('Protocol version must be 3.3, 3.4 or 3.5.');
    saved.version = rest[2];
  }
  saved.ip = ip;
  if (port !== undefined && Number(port) !== 6668) saved.port = Number(port);
  else delete saved.port;
  store.save();
  console.log(`'${saved.name}' is now at ${rest[1]}, protocol ${saved.version || 'unknown (it will be worked out on first use)'}.`);
};

commands.list = async ({ store, options }) => {
  if (store.devices.length === 0) {
    console.log('No fans saved yet. Pair one with: fanctl pair --name bedroom');
    return;
  }
  for (const saved of store.devices) {
    console.log(saved.name);
    console.log(`  id        ${saved.id}`);
    console.log(`  local key ${options.keys ? saved.localKey : '(hidden; use --keys to show)'}`);
    console.log(`  address   ${saved.ip ? saved.ip + (saved.port ? `:${saved.port}` : '') : 'unknown; run fanctl find'}`);
    console.log(`  protocol  ${saved.version || 'unknown'}`);
    console.log(`  product   ${saved.productName || '?'} [${saved.productID || '?'}]`);
    if (saved.uuid) console.log(`  serial    ${saved.uuid}`);
  }
};

commands.forget = async ({ store, rest, options }) => {
  needs(rest, 1, 'forget FAN');
  const saved = store.find(rest[0]);
  const warning = `This removes '${saved.name}' (id ${saved.id}) and its local key from devices.json. `
    + 'The key can only be fetched again while the Tuya account still has the fan.';
  if (!options.yes) {
    if (!interactive()) throw new Failure(`${warning} Add --yes to go ahead.`);
    console.log(warning);
    if (!/^y(es)?$/i.test(await ask('Remove it? [y/N] '))) {
      console.log('Left as it is.');
      return;
    }
  }
  store.remove(saved);
  store.save();
  console.log(`Removed '${saved.name}'.`);
};

commands.status = async ({ folder, store, rest }) => {
  needs(rest, 1, 'status FAN');
  const saved = await resolveFan(store, rest[0], folder);
  console.log(describe(await readFan(saved), saved.dataPoints));
};

commands.set = async ({ folder, store, rest }) => {
  needs(rest, 2, 'set FAN DP=VALUE ...');
  const values = {};
  for (const assignment of rest.slice(1)) {
    const equals = assignment.indexOf('=');
    if (equals < 1) throw new Failure(`'${assignment}' should look like 1=true or 3=4.`);
    values[assignment.slice(0, equals)] = parseValue(assignment.slice(equals + 1));
  }
  const saved = await resolveFan(store, rest[0], folder);
  let reported;
  try {
    reported = await device.withFan(files.target(saved), async (fan) => {
      const changes = {};
      fan.on('dps', (dps) => Object.assign(changes, dps));
      await fan.set(values);
      // The fan reports what changed just after it acknowledges.
      await sleep(400);
      return changes;
    });
  } catch (error) {
    if (/acknowledge/.test(error.message)) throw new Failure(`'${saved.name}' did not acknowledge the command.`);
    throw unreachable(saved, error);
  }
  console.log(Object.keys(reported).length ? `Accepted. The fan now reports:\n${describe(reported, saved.dataPoints)}`
    : 'Accepted (the fan reported no change).');
};

commands.monitor = async ({ folder, store, rest }) => {
  needs(rest, 1, 'monitor FAN');
  const saved = await resolveFan(store, rest[0], folder);
  const fan = new device.TuyaFan({ ...files.target(saved), reconnect: true });
  const clock = () => new Date().toTimeString().slice(0, 8);
  let fresh = false;
  let complained = false;
  fan.on('connected', () => {
    fresh = true;
    complained = false;
  });
  fan.on('dps', (dps) => {
    if (fresh) {
      console.log(`Current state:\n${describe(dps, saved.dataPoints)}`);
      console.log('Watching for changes (use the remote; Ctrl-C to stop) ...');
      fresh = false;
    } else {
      console.log(`${clock()}\n${describe(dps, saved.dataPoints)}`);
    }
  });
  fan.on('disconnected', (reason) => console.log(`${clock()}  lost the fan (${reason}); trying again ...`));
  fan.on('unreachable', (reason) => {
    if (!complained) console.log(`${clock()}  can't reach the fan at ${saved.ip} (${reason}); still trying ...`);
    complained = true;
  });
  fan.start();
  await new Promise((resolve) => process.once('SIGINT', resolve));
  fan.stop();
};

commands.blink = async ({ folder, store, rest }) => {
  needs(rest, 1, 'blink FAN');
  const saved = await resolveFan(store, rest[0], folder);
  const light = dpsMap.resolve(files.toPluginFan(saved).dps).light;
  if (!light) throw new Failure(`Don't know which data point is '${saved.name}'s light.`);
  try {
    await device.blink(files.target(saved), light);
  } catch (error) {
    throw unreachable(saved, error);
  }
  console.log(`Flashed '${saved.name}'s light twice and left it as it was.`);
};

commands.homebridge = async ({ store }) => {
  if (store.devices.length === 0) throw new Failure('No fans saved yet. Pair one with: fanctl pair');
  const notes = [];
  const fans = store.devices.map((saved) => {
    const fan = files.toPluginFan(saved);
    if (!fan.ip) notes.push(`'${saved.name}': address unknown; run \`fanctl find\` first.`);
    if (!saved.dataPoints) notes.push(`'${saved.name}': Tuya's description of it isn't saved, so it is treated as a Metro DC.`);
    return fan;
  });
  console.log(JSON.stringify({ platform: 'MartecFan', name: 'Martec Fans', fans }, null, 2));
  notes.push('This holds the fans\' local keys. "Import from fanctl" in the plugin\'s settings page does the same job without copying and pasting.');
  process.stderr.write(`\n${notes.map((note) => `note: ${note}`).join('\n')}\n`);
};

commands.api = async ({ folder, rest }) => {
  needs(rest, 2, 'api METHOD PATH [JSON]');
  const settings = cloudSettings(files.readSettings(folder));
  let body = null;
  if (rest[2] !== undefined) {
    try {
      body = JSON.parse(rest[2]);
    } catch (error) {
      body = null;
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Failure('The body is not a JSON object.');
  }
  const [pathOnly, queryText = ''] = rest[1].split('?');
  const query = {};
  for (const pair of queryText.split('&').filter(Boolean)) {
    const equals = pair.indexOf('=');
    query[equals < 0 ? pair : pair.slice(0, equals)] = equals < 0 ? '' : pair.slice(equals + 1);
  }
  const cloud = new TuyaCloud({ endpoint: settings.endpoint, accessId: settings.accessId, accessSecret: settings.accessSecret });
  console.log(JSON.stringify(await cloud.request(rest[0].toUpperCase(), pathOnly, query, body), null, 2));
};

commands.selftest = async () => {
  const run = spawnSync(process.execPath, [path.join(__dirname, '..', 'test', 'selftest.js')], { stdio: 'inherit' });
  if (run.status !== 0) {
    const failure = new Failure('The self-test did not pass.');
    failure.quiet = true;
    throw failure;
  }
};

// MARK: the command line

function needs(rest, count, example) {
  if (rest.length < count) throw new Failure(`Usage: fanctl ${example}`);
}

/** Commands whose progress is worth keeping in logs/fanctl.log. */
const LOGGED = new Set(['check', 'pair', 'refresh', 'find', 'discover']);

async function main(argv) {
  const args = [...argv];
  const take = (name) => {
    const index = args.indexOf(name);
    if (index < 0) return undefined;
    if (index + 1 >= args.length) throw new Failure(`${name} needs a value.`);
    return args.splice(index, 2)[1];
  };
  const flag = (name) => {
    const index = args.indexOf(name);
    if (index < 0) return false;
    args.splice(index, 1);
    return true;
  };
  const folder = path.resolve(take('--dir') || process.env.FANCTL_DIR || process.cwd());
  const options = { name: take('--name'), keys: flag('--keys'), yes: flag('--yes') };
  const [command, ...rest] = args;

  if (!command) {
    console.log(USAGE);
    return 64;
  }
  if (['help', '--help', '-h'].includes(command)) {
    console.log(USAGE);
    return 0;
  }
  if (!commands[command]) throw new Failure(`Unknown command '${command}'.\n\n${USAGE}`);
  if (LOGGED.has(command)) Log.open(folder);
  const store = command === 'selftest' ? null : new files.DeviceStore(path.join(folder, 'devices.json'));
  await commands[command]({ folder, store, rest, options });
  return 0;
}

function finish(code) {
  // Let what was printed reach a pipe before leaving.
  process.stdout.write('', () => process.stderr.write('', () => process.exit(code)));
}

/** Runs the command line and exits with its result. */
function run(argv = process.argv.slice(2)) {
  main(argv).then(finish, (error) => {
    if (error instanceof Cancelled || error instanceof pairing.Cancelled) {
      process.stderr.write('Cancelled.\n');
      return finish(130);
    }
    if (!error.quiet) {
      let message = `error: ${forTerminal(error.message)}\n`;
      if (error.hint) message += `what to do: ${forTerminal(error.hint)}\n`;
      if (error.note) message += `${error.note}\n`;
      process.stderr.write(message);
      Log.detail(message.trim());
    }
    return finish(1);
  });
}

if (require.main === module) run();

module.exports = { run, main, parseValue, describe, forTerminal };
