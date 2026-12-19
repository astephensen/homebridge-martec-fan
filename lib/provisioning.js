'use strict';

// Hotspot ("secure AP") pairing and LAN announcements.

const dgram = require('dgram');
const net = require('net');
const { CMD, PREFIX_55AA, PREFIX_6699, md5, ecbDecrypt, pack6699, unpack6699, unpack55AA } = require('./frames');
const { TlsPskChannel } = require('./tls-psk');

/**
 * Constants recovered from the Smart Life app's native pairing library for the
 * TLS-PSK ("secure AP") hotspot pairing the Metro DC fans use. All of them are
 * fixed: no cloud secret is involved.
 */
const SECURE_AP = Object.freeze({
  /** TLS 1.2 pre-shared key and identity used on TCP 6668. */
  psk: Buffer.from('123456', 'ascii'),
  identity: 'psk_identity',
  /**
   * AES-128-GCM key for the Wi-Fi details sent inside the TLS tunnel. Confirmed
   * against a real fan's reply (the self-test pins it to that capture).
   */
  payloadKey: Buffer.from('c6f23aef1cafb170b8d812d7509c8e6d', 'hex'),
  /** TCP port the fan listens on in hotspot mode (it is the TLS client). */
  port: 6668,
});

/** Fixed key Tuya devices use to encrypt their LAN announcements. */
const DISCOVERY_KEY = md5(Buffer.from('yGAdlopoPVldABfn', 'ascii'));

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * The Wi-Fi details frame for secure-AP pairing: a protocol-3.5 (6699)
 * AES-128-GCM frame, command 0x14, under the fixed payload key. It is sent as
 * application data over the TLS session.
 */
function secureApConfigFrame(ssid, password, token, { iv = null } = {}) {
  // Field order matches what the phone app sends.
  const json = `{"ssid":${JSON.stringify(ssid)},"passwd":${JSON.stringify(password)},"token":${JSON.stringify(token)}}`;
  const size = Buffer.byteLength(json);
  if (size > 256) {
    throw new Error(`Wi-Fi name + password + token is ${size} bytes; the fan accepts at most 256`);
  }
  return pack6699(0, CMD.SECURE_AP_CONFIG, Buffer.from(json), SECURE_AP.payloadKey, { iv });
}

/**
 * Reads the fan's answer to the Wi-Fi details frame.
 * A fan that could read the details answers
 *   {"reqType":"netcfg_stat_rpt","data":{"stage":0,"status":0,"type":0}}
 * and one that couldn't answers four raw bytes (009dffff on the Metro DC).
 */
function readSecureApReply(raw) {
  let payload;
  try {
    payload = unpack6699(raw, SECURE_AP.payloadKey).payload;
  } catch (error) {
    return { accepted: false, text: `a ${raw.length}-byte reply this plugin can't decrypt` };
  }
  let fields;
  try {
    fields = JSON.parse(payload.toString('utf8'));
  } catch (error) {
    return { accepted: false, text: `status bytes ${payload.toString('hex')} (it could not read the Wi-Fi details)` };
  }
  const status = fields && fields.data ? fields.data.status : undefined;
  return { accepted: status === 0 || status === undefined, fields, text: JSON.stringify(fields) };
}

function connect(host, port, timeoutMs) {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host, port });
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error(`connect to ${host}:${port} timed out`));
    }, timeoutMs);
    socket.once('connect', () => {
      clearTimeout(timer);
      socket.setNoDelay(true);
      resolve(socket);
    });
    socket.once('error', (error) => {
      clearTimeout(timer);
      socket.destroy();
      reject(error);
    });
  });
}

/**
 * Hands the Wi-Fi details to a fan in hotspot mode. The fan listens on TCP 6668
 * and is the TLS *client*, so this connects out, runs the TLS 1.2 PSK handshake
 * as the server, then sends the frame inside the tunnel.
 *
 * Resolves with { delivered, reply, localAddress } once the frame has been sent
 * over a good handshake, or { delivered: false, error } after `attempts` tries.
 */
async function sendSecureApConfig({ host, port = SECURE_AP.port, ssid, password, token, attempts = 8, log = () => {}, signal }) {
  const frame = secureApConfigFrame(ssid, password, token);
  let lastError = null;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    if (signal && signal.aborted) break;
    let socket;
    try {
      socket = await connect(host, port, 2000);
    } catch (error) {
      lastError = error;
      log(`TCP ${host}:${port} not open yet (attempt ${attempt}): ${error.message}`);
      await sleep(1000);
      continue;
    }
    const localAddress = socket.localAddress;
    const tls = new TlsPskChannel(socket, SECURE_AP.psk, SECURE_AP.identity);
    tls.onLog = (text) => log(`secure AP: ${text}`);
    try {
      await tls.handshakeAsServer(6000);
      log(`TLS-PSK handshake with the fan succeeded (attempt ${attempt}); sending Wi-Fi details`);
      tls.send(frame);
      let reply = null;
      try {
        reply = readSecureApReply(await tls.receive(4000));
      } catch (error) {
        log(`no reply to the Wi-Fi details: ${error.message}`);
      }
      tls.close();
      return { delivered: true, reply, localAddress };
    } catch (error) {
      lastError = error;
      log(`TLS attempt ${attempt} didn't complete: ${error.message}`);
      tls.close();
      await sleep(1000);
    }
  }
  return { delivered: false, error: lastError };
}

/** Decodes a LAN announcement (UDP 6666 plain, 6667 AES-ECB, or 3.5's AES-GCM form). */
function decodeBeacon(datagram, host) {
  let text;
  try {
    if (datagram.subarray(0, 4).equals(PREFIX_6699)) {
      text = unpack6699(datagram, DISCOVERY_KEY).payload;
    } else if (datagram.subarray(0, 4).equals(PREFIX_55AA)) {
      const payload = unpack55AA(datagram, { verify: false }).payload;
      try {
        text = ecbDecrypt(DISCOVERY_KEY, payload);
      } catch (error) {
        text = payload;
      }
    } else {
      return null;
    }
    const fields = JSON.parse(text.toString('utf8'));
    if (!fields || typeof fields.gwId !== 'string') return null;
    return {
      ip: typeof fields.ip === 'string' ? fields.ip : host,
      deviceId: fields.gwId,
      productKey: typeof fields.productKey === 'string' ? fields.productKey : '',
      version: fields.version === undefined ? '?' : String(fields.version),
      fields,
    };
  } catch (error) {
    return null;
  }
}

/**
 * Listens for device announcements for `ms`. 3.3/3.4 devices announce by
 * themselves every few seconds; 3.5 devices answer a request on port 7000.
 * (The Metro DC fans were never seen announcing; `lan.js` scans for them.)
 */
function discover(ms, { signal } = {}) {
  return new Promise((resolve) => {
    const found = new Map();
    const sockets = [];
    let probeTimer = null;
    const finish = () => {
      clearInterval(probeTimer);
      clearTimeout(endTimer);
      for (const socket of sockets) {
        try { socket.close(); } catch (error) { /* already closed */ }
      }
      resolve([...found.values()]);
    };
    const endTimer = setTimeout(finish, ms);
    if (signal) signal.addEventListener('abort', finish, { once: true });
    for (const port of [6666, 6667, 7000]) {
      const socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });
      socket.on('error', () => { /* port busy or no permission: skip it */ });
      socket.on('message', (message, remote) => {
        const beacon = decodeBeacon(message, remote.address);
        if (beacon) found.set(beacon.deviceId, beacon);
      });
      socket.bind(port, () => {
        try { socket.setBroadcast(true); } catch (error) { /* not fatal */ }
        if (port === 7000) {
          const probe = () => {
            const body = Buffer.from(JSON.stringify({ from: 'app', ip: '0.0.0.0' }));
            const frame = pack6699(0, CMD.DISCOVERY_REQUEST, body, DISCOVERY_KEY);
            socket.send(frame, 7000, '255.255.255.255', () => { /* best effort */ });
          };
          probe();
          probeTimer = setInterval(probe, 3000);
        }
      });
      sockets.push(socket);
    }
  });
}

module.exports = {
  SECURE_AP, DISCOVERY_KEY,
  secureApConfigFrame, readSecureApReply, sendSecureApConfig,
  decodeBeacon, discover, connect, sleep,
};
