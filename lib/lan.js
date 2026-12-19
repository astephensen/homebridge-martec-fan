'use strict';

// Finding fans on the local network.
//
// The Metro DC fans were never seen announcing themselves, so besides listening
// for Tuya's announcements this sweeps the given networks for anything that
// answers on TCP 6668 and then asks each one to prove it holds a fan's local
// key (the session handshake). An address is only ever reported for a fan
// whose key it has proved. Nothing here leaves the LAN.

const net = require('net');
const os = require('os');
const { probe } = require('./device');
const { discover } = require('./provisioning');

const MAX_HOSTS_PER_NETWORK = 1024;

function ipToInt(ip) {
  const parts = String(ip).trim().split('.');
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part) || Number(part) > 255) return null;
    value = value * 256 + Number(part);
  }
  return value;
}

function intToIp(value) {
  return [value >>> 24, (value >>> 16) & 255, (value >>> 8) & 255, value & 255].join('.');
}

const isIPv4 = (text) => ipToInt(text) !== null;

/** This computer's own IPv4 addresses (not loopback, not self-assigned). */
function hostAddresses() {
  const found = [];
  for (const [name, addresses] of Object.entries(os.networkInterfaces())) {
    for (const address of addresses || []) {
      const v4 = address.family === 'IPv4' || address.family === 4;
      if (!v4 || address.internal || address.address.startsWith('169.254.')) continue;
      found.push({ interface: name, address: address.address, netmask: address.netmask });
    }
  }
  return found;
}

/** "192.168.1.0/24" for an address; networks wider than /24 are narrowed to the /24 around it. */
function networkOf(address, netmask = '255.255.255.0') {
  const mask = ipToInt(netmask);
  let bits = 0;
  for (let bit = 31; bit >= 0 && mask !== null && (mask >>> bit) & 1; bit--) bits += 1;
  if (bits < 24 || bits > 32) bits = 24;
  const size = 2 ** (32 - bits);
  const base = Math.floor(ipToInt(address) / size) * size;
  return `${intToIp(base)}/${bits}`;
}

/** This computer's name as a person would say it ("homebridge", not "homebridge.local"). */
function hostName() {
  return os.hostname().split('.')[0] || os.hostname();
}

/** The networks this computer is on, as CIDR text. */
function hostNetworks() {
  // For trying things out without touching the real network; see test/rig.js.
  if (process.env.MARTEC_FAN_HOST_NETWORKS) return process.env.MARTEC_FAN_HOST_NETWORKS.split(',').map((text) => text.trim()).filter(Boolean);
  return [...new Set(hostAddresses().map((entry) => networkOf(entry.address, entry.netmask)))];
}

/**
 * Host addresses in a network written as "192.168.1.0/24", "192.168.1.50" or
 * "192.168.1.20-192.168.1.60". Throws on text that is none of those.
 */
function expandNetwork(text) {
  const spec = String(text).trim();
  const range = spec.match(/^([\d.]+)\s*-\s*([\d.]+)$/);
  if (range) {
    const low = ipToInt(range[1]);
    const high = ipToInt(range[2]);
    if (low === null || high === null || high < low) throw new Error(`"${spec}" is not an address range`);
    if (high - low + 1 > MAX_HOSTS_PER_NETWORK) throw new Error(`"${spec}" is more than ${MAX_HOSTS_PER_NETWORK} addresses`);
    return Array.from({ length: high - low + 1 }, (_, i) => intToIp(low + i));
  }
  const [addressText, bitsText] = spec.split('/');
  const address = ipToInt(addressText);
  if (address === null) throw new Error(`"${spec}" is not a network like 192.168.1.0/24`);
  if (bitsText === undefined) return [intToIp(address)];
  const bits = Number(bitsText);
  if (!/^\d{1,2}$/.test(bitsText) || bits > 32) throw new Error(`"${spec}" is not a network like 192.168.1.0/24`);
  const size = 2 ** (32 - bits);
  if (size > MAX_HOSTS_PER_NETWORK) throw new Error(`"${spec}" is more than ${MAX_HOSTS_PER_NETWORK} addresses; use /22 or smaller`);
  const base = Math.floor(address / size) * size;
  if (size <= 2) return Array.from({ length: size }, (_, i) => intToIp(base + i));
  // Leave out the network and broadcast addresses.
  return Array.from({ length: size - 2 }, (_, i) => intToIp(base + 1 + i));
}

function isOpen(host, port, timeoutMs) {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port });
    const finish = (open) => {
      clearTimeout(timer);
      socket.destroy();
      resolve(open);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
  });
}

/** Addresses out of `hosts` that accept a TCP connection on `port`. */
async function sweep(hosts, port, { timeoutMs = 900, concurrency = 96, signal, onProgress } = {}) {
  const open = [];
  let next = 0;
  let done = 0;
  const worker = async () => {
    while (next < hosts.length && !(signal && signal.aborted)) {
      const host = hosts[next++];
      if (await isOpen(host, port, timeoutMs)) open.push(host);
      done += 1;
      if (onProgress && (done % 32 === 0 || done === hosts.length)) onProgress(done, hosts.length);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, hosts.length) }, worker));
  return open.sort((a, b) => ipToInt(a) - ipToInt(b));
}

/**
 * Finds the address and protocol version of each fan in `fans`
 * ([{ id, key, ip?, version? }]).
 *
 * Resolves with {
 *   found:    { [id]: { ip, version, dps } }   only fans whose key was proved
 *   networks: the networks that were searched
 *   strangers: addresses answering on 6668 that fit none of the fans' keys
 * }
 */
async function findFans({ fans, networks = [], port = 6668, signal, log = () => {}, onProgress = () => {} }) {
  const found = {};
  const wanted = () => fans.filter((fan) => !found[fan.id]);
  const aborted = () => Boolean(signal && signal.aborted);
  const versionsFor = (fan) => [...new Set([fan.version, '3.5', '3.4'].filter(Boolean))];
  // Addresses already spoken for on the port being searched: one address, one fan.
  const claimed = () => new Set(Object.values(found).filter((entry) => entry.port === port).map((entry) => entry.ip));

  const tryAt = async (ip, candidates, atPort = port) => {
    for (const fan of candidates) {
      if (found[fan.id] || aborted()) continue;
      try {
        const result = await probe({ id: fan.id, key: fan.key, ip, port: atPort, versions: versionsFor(fan) });
        found[fan.id] = { ip, port: atPort, version: result.version, dps: result.dps };
        log(`${ip} is ${fan.name || fan.id} (protocol ${result.version})`);
        return true;
      } catch (error) {
        if (error.kind === 'network') return false; // nothing there at all
      }
    }
    return false;
  };

  // 1. The addresses already on record.
  onProgress({ stage: 'known' });
  await Promise.all(fans.filter((fan) => isIPv4(fan.ip)).map((fan) => tryAt(fan.ip, [fan], fan.port || port)));

  // 2. Announcements, for firmware that makes them (and while the sweep runs).
  const listening = wanted().length && !aborted()
    ? discover(3000, { signal }).catch(() => [])
    : Promise.resolve([]);

  // 3. Sweep the networks for anything answering on the control port.
  const hosts = [];
  const searched = [];
  for (const network of [...new Set(networks)]) {
    try {
      hosts.push(...expandNetwork(network));
      searched.push(network);
    } catch (error) {
      log(`skipping ${network}: ${error.message}`);
    }
  }
  const unique = [...new Set(hosts)].filter((host) => !claimed().has(host));
  let open = [];
  if (wanted().length && unique.length && !aborted()) {
    onProgress({ stage: 'sweep', done: 0, total: unique.length });
    open = await sweep(unique, port, { signal, onProgress: (done, total) => onProgress({ stage: 'sweep', done, total }) });
    log(`${open.length} of ${unique.length} addresses answer on TCP ${port}`);
  }

  for (const beacon of await listening) {
    const fan = wanted().find((candidate) => candidate.id === beacon.deviceId);
    if (fan && isIPv4(beacon.ip)) await tryAt(beacon.ip, [{ ...fan, version: VERSIONS_SEEN.has(beacon.version) ? beacon.version : fan.version }]);
  }

  // 4. Ask each open address which fan it is. One address at a time per fan
  //    key would be slow, so addresses are tried side by side.
  const strangers = [];
  const pending = open.filter((host) => !claimed().has(host));
  onProgress({ stage: 'identify', done: 0, total: pending.length });
  let identified = 0;
  await Promise.all(pending.map(async (host) => {
    if (!(await tryAt(host, wanted())) && !claimed().has(host)) strangers.push(host);
    identified += 1;
    onProgress({ stage: 'identify', done: identified, total: pending.length });
  }));

  return { found, networks: searched, strangers: strangers.filter((host) => !claimed().has(host)) };
}

const VERSIONS_SEEN = new Set(['3.3', '3.4', '3.5']);

module.exports = { findFans, sweep, expandNetwork, hostAddresses, hostNetworks, hostName, networkOf, isIPv4, ipToInt, intToIp };
