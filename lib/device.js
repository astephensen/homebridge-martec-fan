'use strict';

// LAN-only client for one Tuya device (TCP 6668), protocols 3.3, 3.4 and 3.5.
// Uses Node built-ins only. It never contacts the internet.

const net = require('net');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const {
  CMD, WITHOUT_VERSION_HEADER, PREFIX_6699,
  hmacSha256, equal, ecbEncrypt, ecbDecrypt, gcmSeal,
  pack55AA, unpack55AA, pack6699, unpack6699, splitFrames,
} = require('./frames');

const VERSIONS = ['3.3', '3.4', '3.5'];
const json = (object) => Buffer.from(JSON.stringify(object));
const quietLog = { debug() {}, info() {}, warn() {} };

/**
 * Keeps one connection to a fan open, reconnecting as needed.
 *
 * Events:
 *   'connected'             the session is up
 *   'dps' (changed)         data points the fan reported (all of them right after connecting)
 *   'disconnected'          an established session was lost
 *   'unreachable' (reason)  a connection attempt failed
 *
 * `dps` holds the last known value of every data point.
 */
class TuyaFan extends EventEmitter {
  constructor({ id, key, ip, version = '3.5', port = 6668, log, reconnect = true, label }) {
    super();
    this.version = String(version);
    if (!VERSIONS.includes(this.version)) {
      throw new Error(`protocol version ${version} is not supported (3.3, 3.4 and 3.5 are)`);
    }
    if (Buffer.byteLength(String(key)) !== 16) throw new Error('local key must be 16 characters');
    if (!ip) throw new Error('no address');
    this.id = id;
    this.ip = ip;
    this.port = port;
    this.label = label || id;
    this.localKey = Buffer.from(String(key));
    this.sessionKey = this.localKey;
    this.log = log || quietLog;
    this.reconnect = reconnect;

    this.dps = {};
    this.connected = false;
    this.stopped = true;
    this.socket = null;

    // Writes made close together go out as one command, and only one command is
    // in flight at a time: a dragged slider becomes a couple of writes, not dozens.
    this.coalesceMs = 80;
    this.ackTimeoutMs = 3000;
    this.outbox = {};
    this.waiters = [];
    this.inFlight = null;
    this.flushTimer = null;

    this.handshakeTimeoutMs = 5000;
    this.heartbeatMs = 8000;
    this.silenceLimitMs = 20000;
    this.retryMinMs = 2000;
    this.retryMaxMs = 15000;
    this.retryDelay = this.retryMinMs;
    this.failures = 0;
  }

  start() {
    this.stopped = false;
    this._connect();
  }

  stop() {
    this.stopped = true;
    this._teardown('stopped');
  }

  /**
   * Writes data points, e.g. {"1": true, "3": 4}. Resolves when the fan
   * acknowledges the command that carried them.
   */
  set(dps) {
    if (!this.connected) return Promise.reject(new Error('fan is not connected'));
    Object.assign(this.outbox, dps);
    return new Promise((resolve, reject) => {
      this.waiters.push({ resolve, reject });
      this._schedule();
    });
  }

  /** Asks the fan to report every data point again. */
  query() {
    if (!this.connected) return;
    if (this.version === '3.3') {
      const t = String(Math.floor(Date.now() / 1000));
      this._send(CMD.QUERY, json({ gwId: this.id, devId: this.id, uid: this.id, t }));
    } else {
      this._send(CMD.QUERY_NEW, json({}));
    }
  }

  // MARK: writes

  _schedule() {
    if (this.inFlight || this.flushTimer || this.waiters.length === 0) return;
    this.flushTimer = setTimeout(() => this._flush(), this.coalesceMs);
  }

  _flush() {
    this.flushTimer = null;
    const dps = this.outbox;
    const waiters = this.waiters;
    this.outbox = {};
    this.waiters = [];
    if (!this.connected) {
      for (const waiter of waiters) waiter.reject(new Error('fan is not connected'));
      return;
    }
    const now = Math.floor(Date.now() / 1000);
    if (this.version === '3.3') {
      this._send(CMD.CONTROL, json({ devId: this.id, uid: this.id, t: String(now), dps }));
    } else {
      this._send(CMD.CONTROL_NEW, json({ protocol: 5, t: now, data: { dps } }));
    }
    const entry = { waiters };
    entry.timer = setTimeout(() => {
      if (this.inFlight !== entry) return;
      this.inFlight = null;
      for (const waiter of waiters) waiter.reject(new Error('fan did not acknowledge the command'));
      // A fan that stops answering is usually one that lost power; find out now
      // rather than at the next heartbeat.
      this._fail('lost', 'the fan stopped answering');
      if (this.socket) this.socket.destroy();
    }, this.ackTimeoutMs);
    this.inFlight = entry;
  }

  _acknowledge(error) {
    const entry = this.inFlight;
    if (!entry) return;
    this.inFlight = null;
    clearTimeout(entry.timer);
    for (const waiter of entry.waiters) {
      if (error) waiter.reject(error);
      else waiter.resolve();
    }
    this._schedule();
  }

  // MARK: connection

  _connect() {
    this._teardown('reconnecting');
    this.buffer = Buffer.alloc(0);
    this.seq = 0;
    this.sessionKey = this.localKey;
    this.stage = this.version === '3.3' ? 'ready' : 'handshake';
    const socket = net.connect({ host: this.ip, port: this.port });
    this.socket = socket;
    this.failure = null;
    socket.setNoDelay(true);
    this.connectTimer = setTimeout(() => {
      this._fail('network', 'no answer');
      socket.destroy();
    }, 5000);
    this.reached = false;
    socket.on('connect', () => {
      clearTimeout(this.connectTimer);
      this.reached = true;
      if (this.stage === 'handshake') this._startHandshake();
      else this._ready();
    });
    socket.on('data', (chunk) => this._onData(chunk));
    socket.on('error', (error) => this._fail(this.connected ? 'lost' : 'network', describeSocketError(error)));
    socket.on('close', () => {
      if (this.socket === socket) this._onClose();
    });
  }

  _teardown(reason) {
    clearInterval(this.heartbeatTimer);
    clearTimeout(this.handshakeTimer);
    clearTimeout(this.connectTimer);
    clearTimeout(this.retryTimer);
    clearTimeout(this.flushTimer);
    this.flushTimer = null;
    this.connected = false;
    const error = new Error(reason === 'stopped' ? 'fan connection closed' : 'fan disconnected');
    if (this.inFlight) {
      clearTimeout(this.inFlight.timer);
      for (const waiter of this.inFlight.waiters) waiter.reject(error);
      this.inFlight = null;
    }
    for (const waiter of this.waiters) waiter.reject(error);
    this.waiters = [];
    this.outbox = {};
    if (this.socket) {
      const socket = this.socket;
      this.socket = null;
      socket.destroy();
    }
  }

  /** Records why the connection is about to end; the first reason wins. */
  _fail(kind, text) {
    if (!this.failure) this.failure = { kind, text };
  }

  _onClose() {
    const wasConnected = this.connected;
    let failure = this.failure;
    if (!failure) {
      if (wasConnected) failure = { kind: 'lost', text: 'connection closed' };
      // A real fan hangs up after about a second when it can't make sense of
      // the handshake, which is what a wrong key or version looks like.
      else if (this.reached) failure = { kind: 'handshake', text: 'the fan hung up during the session handshake (wrong local key or protocol version?)' };
      else failure = { kind: 'network', text: 'connection closed' };
    }
    this._teardown('closed');
    if (wasConnected) {
      this.failures = 0;
      this.emit('disconnected', failure.text);
    } else {
      this.failures += 1;
      this.emit('unreachable', failure.text, failure.kind);
    }
    if (!this.stopped && this.reconnect) {
      this.retryTimer = setTimeout(() => this._connect(), this.retryDelay);
      this.retryDelay = Math.min(this.retryDelay * 2, this.retryMaxMs);
    }
  }

  // 3.4 and 3.5 derive a per-connection key from two exchanged nonces.
  _startHandshake() {
    this.localNonce = crypto.randomBytes(16);
    this._send(CMD.SESSION_START, this.localNonce, this.localKey);
    this.handshakeTimer = setTimeout(() => {
      this._fail('handshake', 'no reply to the session handshake (wrong local key or protocol version?)');
      if (this.socket) this.socket.destroy();
    }, this.handshakeTimeoutMs);
  }

  _onHandshakeFrame(raw) {
    let reply;
    if (this.version === '3.5') {
      reply = unpack6699(raw, this.localKey, { fromDevice: false }).payload;
      if (reply.length === 52) reply = reply.subarray(4); // leading return code
    } else {
      reply = ecbDecrypt(this.localKey, unpack55AA(raw, { hmacKey: this.localKey }).payload);
    }
    if (reply.length < 48) throw new Error(`session handshake failed: short reply (${reply.length} bytes)`);
    const remoteNonce = reply.subarray(0, 16);
    if (!equal(reply.subarray(16, 48), hmacSha256(this.localKey, this.localNonce))) {
      throw new Error("session handshake failed: the fan's proof did not verify (wrong local key?)");
    }
    this._send(CMD.SESSION_FINISH, hmacSha256(this.localKey, remoteNonce), this.localKey);
    const mixed = Buffer.alloc(16);
    for (let i = 0; i < 16; i++) mixed[i] = this.localNonce[i] ^ remoteNonce[i];
    if (this.version === '3.5') {
      this.sessionKey = gcmSeal(this.localKey, this.localNonce.subarray(0, 12), mixed).ciphertext.subarray(0, 16);
    } else {
      this.sessionKey = ecbEncrypt(this.localKey, mixed, false);
    }
    clearTimeout(this.handshakeTimer);
    this._ready();
  }

  _ready() {
    this.stage = 'ready';
    this.connected = true;
    this.retryDelay = this.retryMinMs;
    this.failures = 0;
    this.lastSeen = Date.now();
    this.emit('connected');
    this.query();
    this.heartbeatTimer = setInterval(() => {
      if (Date.now() - this.lastSeen > this.silenceLimitMs) {
        this._fail('lost', 'the fan stopped answering');
        if (this.socket) this.socket.destroy();
        return;
      }
      this._send(CMD.HEARTBEAT, json({ gwId: this.id, devId: this.id }));
    }, this.heartbeatMs);
  }

  // MARK: wire format

  _onData(chunk) {
    this.lastSeen = Date.now();
    const [frames, rest] = splitFrames(Buffer.concat([this.buffer, chunk]));
    this.buffer = rest;
    for (const raw of frames) {
      try {
        if (this.stage === 'handshake') this._onHandshakeFrame(raw);
        else this._onFrame(raw);
      } catch (error) {
        if (this.stage === 'handshake') {
          this._fail('handshake', error.message);
          if (this.socket) this.socket.destroy();
          return;
        }
        this.log.debug(`${this.label}: ignoring a frame: ${error.message}`);
      }
    }
  }

  _onFrame(raw) {
    const frame = raw.subarray(0, 4).equals(PREFIX_6699)
      ? unpack6699(raw, this.sessionKey)
      : unpack55AA(raw, { hmacKey: this.version === '3.4' ? this.sessionKey : null });
    const object = this._object(frame);
    if (frame.cmd === CMD.CONTROL || frame.cmd === CMD.CONTROL_NEW) {
      this._acknowledge(frame.retcode
        ? new Error(`the fan rejected the command: ${(object && object.error) || `return code ${frame.retcode}`}`)
        : null);
    }
    if (object && object.dps && typeof object.dps === 'object') {
      Object.assign(this.dps, object.dps);
      this.emit('dps', object.dps);
    }
  }

  // Decrypts a frame's payload to JSON. Non-JSON text (the fan's error
  // messages) comes back as {error: text}; an empty payload as null.
  _object(frame) {
    let data = frame.payload;
    if (data.length === 0) return null;
    const header = Buffer.from(this.version);
    const stripHeader = () => {
      if (data.subarray(0, 3).equals(header)) data = data.subarray(15);
    };
    if (this.version === '3.5') {
      stripHeader();
    } else if (this.version === '3.4') {
      data = ecbDecrypt(this.sessionKey, data);
      stripHeader();
    } else {
      stripHeader();
      // Errors arrive as plain text rather than ciphertext.
      if (data.length % 16 === 0) {
        try {
          data = ecbDecrypt(this.sessionKey, data);
        } catch (error) { /* plain text */ }
      }
    }
    if (data.length === 0) return null;
    let object;
    try {
      object = JSON.parse(data.toString('utf8'));
    } catch (error) {
      return { error: data.toString('utf8') };
    }
    if (!object || typeof object !== 'object') return null;
    // 3.4+ wraps pushed updates as {"protocol":4,"data":{"dps":{...}}}.
    if (object.dps === undefined && object.data && object.data.dps) object.dps = object.data.dps;
    return object;
  }

  _send(cmd, data, key) {
    if (!this.socket) return;
    key = key || this.sessionKey;
    const header = Buffer.concat([Buffer.from(this.version), Buffer.alloc(12)]);
    const bare = WITHOUT_VERSION_HEADER.has(cmd);
    this.seq += 1;
    let raw;
    if (this.version === '3.5') {
      raw = pack6699(this.seq, cmd, bare ? data : Buffer.concat([header, data]), key);
    } else if (this.version === '3.4') {
      raw = pack55AA(this.seq, cmd, ecbEncrypt(key, bare ? data : Buffer.concat([header, data])), { hmacKey: key });
    } else {
      const encrypted = ecbEncrypt(key, data);
      raw = pack55AA(this.seq, cmd, bare ? encrypted : Buffer.concat([header, encrypted]));
    }
    this.socket.write(raw);
  }
}

function describeSocketError(error) {
  switch (error && error.code) {
    case 'ECONNREFUSED': return 'connection refused (the fan only opens this port once it has activated with Tuya)';
    case 'EHOSTUNREACH':
    case 'ENETUNREACH':
    case 'EHOSTDOWN': return 'no route to that address (fan powered off, or a different network?)';
    case 'ETIMEDOUT': return 'no answer';
    default: return (error && error.message) || 'connection error';
  }
}

/**
 * One-shot: connects, reads every data point, optionally writes some, and
 * disconnects. Resolves with { dps } or rejects with the reason.
 */
function withFan({ id, key, ip, version, port = 6668, timeoutMs = 6000, handshakeTimeoutMs }, action) {
  return new Promise((resolve, reject) => {
    let fan;
    try {
      fan = new TuyaFan({ id, key, ip, version, port, reconnect: false });
    } catch (error) {
      reject(error);
      return;
    }
    if (handshakeTimeoutMs) fan.handshakeTimeoutMs = handshakeTimeoutMs;
    let settled = false;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fan.stop();
      if (error) reject(error);
      else resolve(value);
    };
    const timer = setTimeout(() => finish(Object.assign(new Error('no answer from the fan'), { kind: 'timeout' })), timeoutMs);
    fan.once('unreachable', (reason, kind) => finish(Object.assign(new Error(reason), { kind })));
    fan.once('disconnected', (reason) => finish(new Error(reason)));
    fan.once('dps', async (dps) => {
      try {
        finish(null, action ? await action(fan, dps) : { dps });
      } catch (error) {
        finish(error);
      }
    });
    fan.start();
  });
}

/** Reads every data point over the LAN. */
function readStatus(target) {
  return withFan(target).then((result) => result.dps);
}

/**
 * Finds out which protocol version a fan at `ip` speaks by trying each with
 * its key. Resolves with { version, dps } or rejects with the last reason.
 */
async function probe({ id, key, ip, port = 6668, versions = ['3.5', '3.4', '3.3'], timeoutMs = 3500, handshakeTimeoutMs = 2000 }) {
  // Of the failures, the one worth reporting: "the key doesn't fit" says more
  // than whatever the last version tried happened to end with.
  let telling = null;
  for (const version of versions) {
    try {
      const dps = await readStatus({ id, key, ip, version, port, timeoutMs, handshakeTimeoutMs });
      return { version, dps };
    } catch (error) {
      // Nothing listening there: no point trying the other versions.
      if (error.kind === 'network') throw error;
      if (!telling || (error.kind === 'handshake' && telling.kind !== 'handshake')) telling = error;
    }
  }
  throw telling || new Error('no protocol version worked');
}

/** Flashes the fan's light a couple of times so you can tell which fan it is. */
function blink(target, lightDp, { times = 2, pauseMs = 700 } = {}) {
  return withFan({ ...target, timeoutMs: 12000 }, async (fan, dps) => {
    const original = Boolean(dps[String(lightDp)]);
    for (let i = 0; i < times * 2; i++) {
      await fan.set({ [String(lightDp)]: i % 2 === 0 ? !original : original });
      await new Promise((resolve) => setTimeout(resolve, pauseMs));
    }
    return { restored: original };
  });
}

module.exports = { TuyaFan, VERSIONS, withFan, readStatus, probe, blink, describeSocketError };
