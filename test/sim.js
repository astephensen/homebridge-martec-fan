'use strict';

// Stand-ins for the self-test and for trying the plugin without real hardware:
// a fan on the LAN, a fan in hotspot pairing mode, and Tuya's cloud.
//
// They are written from the same protocol notes as the real code, so they prove
// the two halves agree with each other, not that a real fan agrees with them.
// The checks against real captures and outside references are in selftest.js.

const crypto = require('crypto');
const http = require('http');
const net = require('net');
const { EventEmitter } = require('events');
const {
  CMD, hmacSha256, ecbEncrypt, ecbDecrypt, gcmSeal,
  pack55AA, unpack55AA, pack6699, unpack6699, splitFrames,
} = require('../lib/frames');
const { TlsPskChannel } = require('../lib/tls-psk');
const { SECURE_AP } = require('../lib/provisioning');
const { TuyaCloud } = require('../lib/cloud');

const json = (object) => Buffer.from(JSON.stringify(object));

function listen(server, port = 0, host = '127.0.0.1') {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => resolve(server.address().port));
  });
}

/** The data points of a Martec Metro DC, as a real one reported them. */
const METRO_DC_DPS = () => ({
  1: false, 2: 'custom', 3: 1, 8: 'forward', 15: false, 16: 1, 17: 20,
  21: 0, 22: 'cancel', 24: 0, 101: 4087, 102: 3, 103: 2,
});

/**
 * A fan on the LAN: the device side of protocol 3.3, 3.4 or 3.5.
 * Events: 'control' (dps) for every write it receives.
 */
class SimulatedFan extends EventEmitter {
  constructor({ version = '3.5', key = '0123456789abcdef', id = 'simulated', dps = METRO_DC_DPS() } = {}) {
    super();
    this.version = version;
    this.key = Buffer.from(key);
    this.id = id;
    this.dps = dps;
    this.commands = 0;
    this.clients = new Set();
    this.server = net.createServer((socket) => this._serve(socket));
  }

  async start(port = 0, host = '127.0.0.1') {
    this.port = await listen(this.server, port, host);
    return this.port;
  }

  stop() {
    for (const socket of this.clients) socket.destroy();
    return new Promise((resolve) => this.server.close(() => resolve()));
  }

  /** A change made at the fan itself (the remote): pushed to every client. */
  change(dps) {
    Object.assign(this.dps, dps);
    for (const socket of this.clients) if (socket.pushDps) socket.pushDps(dps);
  }

  _serve(socket) {
    this.clients.add(socket);
    socket.on('close', () => this.clients.delete(socket));
    socket.on('error', () => {});
    let session = this.key;
    let clientNonce = null;
    let deviceNonce = null;
    let sequence = 0;
    let buffer = Buffer.alloc(0);
    const versionHeader = Buffer.concat([Buffer.from(this.version), Buffer.alloc(12)]);

    const reply = (command, content, { header = false, key = session } = {}) => {
      const body = header ? Buffer.concat([versionHeader, content]) : content;
      sequence += 1;
      if (this.version === '3.5') {
        socket.write(pack6699(sequence, command, body, key, { retcode: 0 }));
      } else if (this.version === '3.4') {
        socket.write(pack55AA(sequence, command, ecbEncrypt(key, body), { hmacKey: key, retcode: 0 }));
      } else {
        const encrypted = content.length ? ecbEncrypt(key, content) : Buffer.alloc(0);
        socket.write(pack55AA(sequence, command, header ? Buffer.concat([versionHeader, encrypted]) : encrypted, { retcode: 0 }));
      }
    };
    const plaintext = (frame) => {
      let data = frame.payload;
      const header = Buffer.from(this.version);
      if (this.version === '3.4') data = ecbDecrypt(session, data);
      if (this.version === '3.3') {
        if (data.subarray(0, 3).equals(header)) data = data.subarray(15);
        return ecbDecrypt(session, data);
      }
      if (data.subarray(0, 3).equals(header)) data = data.subarray(15);
      return data;
    };
    // (Not "push": that name belongs to the socket itself.)
    socket.pushDps = (dps) => {
      const now = Math.floor(Date.now() / 1000);
      const update = this.version === '3.3' ? { dps, t: now } : { protocol: 4, t: now, data: { dps } };
      reply(CMD.STATUS, json(update), { header: true });
    };

    socket.on('data', (chunk) => {
      const [frames, rest] = splitFrames(Buffer.concat([buffer, chunk]));
      buffer = rest;
      for (const raw of frames) {
        let frame;
        try {
          frame = this.version === '3.5'
            ? unpack6699(raw, session, { fromDevice: false })
            : unpack55AA(raw, { hmacKey: this.version === '3.4' ? session : null, fromDevice: false });
        } catch (error) {
          // A real fan hangs up about a second after a handshake it can't read.
          setTimeout(() => socket.destroy(), 150);
          return;
        }
        switch (frame.cmd) {
          case CMD.SESSION_START:
            clientNonce = plaintext(frame);
            deviceNonce = crypto.randomBytes(16);
            reply(CMD.SESSION_RESPONSE, Buffer.concat([deviceNonce, hmacSha256(this.key, clientNonce)]), { key: this.key });
            break;
          case CMD.SESSION_FINISH: {
            if (!plaintext(frame).equals(hmacSha256(this.key, deviceNonce))) return socket.destroy();
            const mixed = Buffer.alloc(16);
            for (let i = 0; i < 16; i++) mixed[i] = clientNonce[i] ^ deviceNonce[i];
            session = this.version === '3.5'
              ? gcmSeal(this.key, clientNonce.subarray(0, 12), mixed).ciphertext.subarray(0, 16)
              : ecbEncrypt(this.key, mixed, false);
            break;
          }
          case CMD.QUERY:
          case CMD.QUERY_NEW:
            reply(frame.cmd, json({ dps: this.dps }));
            break;
          case CMD.CONTROL:
          case CMD.CONTROL_NEW: {
            const request = JSON.parse(plaintext(frame).toString('utf8'));
            const wanted = request.dps || (request.data && request.data.dps) || {};
            Object.assign(this.dps, wanted);
            this.commands += 1;
            this.emit('control', wanted);
            reply(frame.cmd, Buffer.alloc(0));
            for (const client of this.clients) if (client.pushDps) client.pushDps(wanted);
            break;
          }
          case CMD.HEARTBEAT:
            reply(frame.cmd, Buffer.alloc(0));
            break;
          default:
            break;
        }
      }
    });
  }
}

/**
 * A fan in hotspot pairing mode. It mirrors the real roles: the fan is the TCP
 * server on 6668 and the TLS *client*; the pairing code dials in and acts as
 * the TLS server. It decrypts the Wi-Fi details and acknowledges them the way a
 * real Metro DC does.
 * Events: 'config' ({ ssid, passwd, token }), 'error' is never emitted; see `lastError`.
 */
class SecureApFan extends EventEmitter {
  constructor({ psk = SECURE_AP.psk, payloadKey = SECURE_AP.payloadKey } = {}) {
    super();
    this.psk = psk;
    this.payloadKey = payloadKey;
    this.received = null;
    this.lastError = null;
    this.server = net.createServer((socket) => this._serve(socket));
  }

  async start(port = 0, host = '127.0.0.1') {
    this.port = await listen(this.server, port, host);
    return this.port;
  }

  stop() {
    return new Promise((resolve) => this.server.close(() => resolve()));
  }

  async _serve(socket) {
    socket.on('error', () => {});
    const tls = new TlsPskChannel(socket, this.psk, SECURE_AP.identity);
    try {
      await tls.handshakeAsClient(5000);
      const frame = unpack6699(await tls.receive(5000), this.payloadKey, { fromDevice: false });
      this.received = JSON.parse(frame.payload.toString('utf8'));
      const ack = { reqType: 'netcfg_stat_rpt', data: { stage: 0, status: 0, type: 0 } };
      tls.send(pack6699(0, CMD.SECURE_AP_CONFIG, json(ack), this.payloadKey));
      this.emit('config', this.received);
      setTimeout(() => socket.destroy(), 200);
    } catch (error) {
      this.lastError = error;
      socket.destroy();
    }
  }
}

/**
 * Enough of Tuya's cloud OpenAPI for pairing: tokens, pairing results, device
 * records and models. It checks every request's signature.
 */
class MockCloud {
  constructor({ accessId = 'test-access-id', accessSecret = 'test-access-secret', uid = 'eu1111111111111uid1' } = {}) {
    this.accessId = accessId;
    this.accessSecret = accessSecret;
    this.uid = uid;
    this.accessToken = 'mock-access-token';
    /** id -> device record; `activatedBy` (a pairing token) marks one as paired with it. */
    this.devices = new Map();
    this.pairingTokens = new Map();
    this.requests = [];
    this.server = http.createServer((request, response) => this._handle(request, response));
  }

  async start(port = 0) {
    this.port = await listen(this.server, port);
    this.endpoint = `http://127.0.0.1:${this.port}`;
    return this.endpoint;
  }

  stop() {
    this.server.closeAllConnections?.();
    return new Promise((resolve) => this.server.close(() => resolve()));
  }

  /** Adds a device as Tuya would list it. */
  addDevice({ id, uuid = `uuid-${id}`, name = 'Fan', localKey = crypto.randomBytes(8).toString('hex'), category = 'fs', online = true, activeTime = Math.floor(Date.now() / 1000), activatedBy = null }) {
    this.devices.set(id, {
      id, uuid, name, local_key: localKey, category, online, uid: this.uid,
      product_id: 'lb9da3os0ihifq7u', product_name: 'Fan', active_time: activeTime, activatedBy,
    });
    return this.devices.get(id);
  }

  static model() {
    const property = (abilityId, code, typeSpec, accessMode = 'rw') => ({ abilityId, code, accessMode, typeSpec });
    return {
      modelId: 'mock',
      services: [{
        properties: [
          property(1, 'switch', { type: 'bool' }),
          property(2, 'mode', { type: 'enum', range: ['nature', 'sleep', 'fresh', 'smart', 'custom'] }),
          property(3, 'fan_speed', { type: 'value', min: 1, max: 6, step: 1 }),
          property(8, 'fan_direction', { type: 'enum', range: ['forward', 'reverse'] }),
          property(15, 'light', { type: 'bool' }),
          property(16, 'bright_value', { type: 'value', min: 1, max: 100, step: 1 }),
          property(17, 'temp_value', { type: 'value', min: 0, max: 100, step: 1 }),
          property(19, 'work_mode', { type: 'enum', range: ['white', 'warm', 'cold', 'night'] }),
          property(21, 'temp_current', { type: 'value', min: -30, max: 50, step: 1 }, 'ro'),
          property(22, 'countdown_set', { type: 'enum', range: ['cancel', '1h', '2h'] }),
        ],
      }],
    };
  }

  _handle(request, response) {
    const chunks = [];
    request.on('data', (chunk) => chunks.push(chunk));
    request.on('end', () => {
      const body = Buffer.concat(chunks);
      const send = (result) => {
        response.setHeader('Content-Type', 'application/json');
        response.end(JSON.stringify({ success: true, result, t: Date.now() }));
      };
      const fail = (code, msg) => {
        response.setHeader('Content-Type', 'application/json');
        response.end(JSON.stringify({ success: false, code, msg, t: Date.now() }));
      };
      const url = new URL(request.url, 'http://mock');
      const path = url.pathname;
      this.requests.push(`${request.method} ${path}`);

      const isTokenRequest = path === '/v1.0/token';
      const expected = TuyaCloud.sign({
        accessId: this.accessId, accessSecret: this.accessSecret,
        token: isTokenRequest ? null : this.accessToken,
        method: request.method, pathAndQuery: request.url, body,
        time: request.headers.t, nonce: request.headers.nonce,
      });
      if (request.headers.client_id !== this.accessId || request.headers.sign !== expected) return fail(1004, 'sign invalid');
      if (!isTokenRequest && request.headers.access_token !== this.accessToken) return fail(1010, 'token invalid');

      if (isTokenRequest) return send({ access_token: this.accessToken, expire_time: 7200, refresh_token: 'r', uid: 'project' });
      if (request.method === 'POST' && path === '/v1.0/device/paring/token') {
        const token = crypto.randomBytes(4).toString('hex');
        this.pairingTokens.set(token, JSON.parse(body.toString('utf8')));
        return send({ region: 'EU', token, secret: crypto.randomBytes(2).toString('hex'), expire_time: 300 });
      }
      let match = path.match(/^\/v1\.0\/device\/paring\/tokens\/(\w+)$/);
      if (match) {
        const succeeded = [...this.devices.values()].filter((device) => device.activatedBy === match[1]).map((device) => ({ id: device.id, name: device.name }));
        return send({ success_devices: succeeded, error_devices: [] });
      }
      if (path === '/v1.0/iot-01/associated-users/devices') {
        return send({ devices: [...this.devices.values()].map(({ activatedBy, ...device }) => device), has_more: false, last_row_key: '' });
      }
      match = path.match(/^\/v1\.0\/devices\/(\w+)$/);
      if (match) {
        const device = this.devices.get(match[1]);
        if (!device) return fail(2009, 'not support this device');
        const { activatedBy, ...record } = device;
        return send(record);
      }
      match = path.match(/^\/v2\.0\/cloud\/thing\/(\w+)\/model$/);
      if (match) return send({ model: JSON.stringify(MockCloud.model()) });
      return fail(1108, 'uri path invalid');
    });
  }
}

/**
 * A whole pretend household for trying pairing end to end: the cloud, a fan in
 * hotspot mode, and that fan's LAN side, which (like the real thing) only
 * starts answering once it has "activated".
 */
async function startPairingWorld({ deviceId = 'bfsimulated0000000001', localKey = 'k3yk3yk3yk3yk3y!', activateAfterMs = 300, lanPort = 0 } = {}) {
  const cloud = new MockCloud();
  await cloud.start();
  // An app account is linked to the project and already holds something that
  // is not a fan; pairing registers new fans to that account.
  cloud.addDevice({ id: 'bfdimmer00000000000001', name: 'DimEzy', category: 'tgq' });
  const hotspot = new SecureApFan();
  await hotspot.start();
  const lanFan = new SimulatedFan({ version: '3.5', key: localKey, id: deviceId });
  hotspot.on('config', (config) => {
    setTimeout(async () => {
      // The device token is region + token + secret; the cloud knows the token part.
      const token = [...cloud.pairingTokens.keys()].find((candidate) => config.token.includes(candidate));
      await lanFan.start(lanPort);
      cloud.addDevice({ id: deviceId, localKey, activatedBy: token, name: 'Fan' });
    }, activateAfterMs);
  });
  return {
    cloud, hotspot, lanFan, deviceId, localKey,
    stop: async () => {
      await Promise.all([cloud.stop(), hotspot.stop(), lanFan.server.listening ? lanFan.stop() : null]);
    },
  };
}

module.exports = { SimulatedFan, SecureApFan, MockCloud, startPairingWorld, METRO_DC_DPS, listen };
