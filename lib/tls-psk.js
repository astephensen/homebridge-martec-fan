'use strict';

// A minimal TLS 1.2 pre-shared-key endpoint, enough to talk to a Tuya device
// during hotspot pairing.
//
// The Smart Life app opens the TCP connection to the fan but runs the TLS
// handshake as the *server* (the fan is the TLS client), using a fixed PSK.
// Only the one cipher suite the fan needs is implemented:
// TLS_PSK_WITH_AES_128_CBC_SHA256 (0x00AE), which needs no certificates and no
// asymmetric crypto.
//
// Node's own `tls` module is deliberately not used for the server role: this
// hand-rolled one answers the fan the way the phone app does (no extensions
// in ServerHello). The self-test checks it against Node's OpenSSL instead.
//
// The client role exists so the self-test and the simulated fan can drive a
// full handshake against the server role.

const crypto = require('crypto');
const { hmacSha256, sha256, equal } = require('./frames');

const CIPHER_SUITE = 0x00ae;
const VERSION = Buffer.from([0x03, 0x03]);
const MAC_LEN = 32;
const KEY_LEN = 16;
const BLOCK_LEN = 16;

const RECORD = { CHANGE_CIPHER_SPEC: 20, ALERT: 21, HANDSHAKE: 22, APPLICATION_DATA: 23 };
const HANDSHAKE = { CLIENT_HELLO: 1, SERVER_HELLO: 2, SERVER_HELLO_DONE: 14, CLIENT_KEY_EXCHANGE: 16, FINISHED: 20 };

class TlsError extends Error {
  constructor(message, code) {
    super(message);
    this.name = 'TlsError';
    this.code = code;
  }
}

const u16 = (n) => Buffer.from([(n >> 8) & 0xff, n & 0xff]);
const u24 = (n) => Buffer.from([(n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff]);
const handshakeMessage = (type, body) => Buffer.concat([Buffer.from([type]), u24(body.length), body]);

/** The TLS 1.2 PRF (P_SHA256). */
function prf(secret, label, seed, length) {
  const labelSeed = Buffer.concat([Buffer.from(label, 'ascii'), seed]);
  const blocks = [];
  let a = labelSeed;
  for (let size = 0; size < length; size += 32) {
    a = hmacSha256(secret, a);
    blocks.push(hmacSha256(secret, Buffer.concat([a, labelSeed])));
  }
  return Buffer.concat(blocks).subarray(0, length);
}

/** pre_master_secret for a pure-PSK cipher suite (RFC 4279 section 2). */
function pskPremaster(psk) {
  const length = u16(psk.length);
  return Buffer.concat([length, Buffer.alloc(psk.length), length, psk]);
}

/** The cipher suites a ClientHello body offers, or null if it can't be read. */
function offeredCipherSuites(clientHelloBody) {
  const sessionIdLength = clientHelloBody[34];
  const at = 35 + sessionIdLength;
  if (sessionIdLength === undefined || clientHelloBody.length < at + 2) return null;
  const size = clientHelloBody.readUInt16BE(at);
  if (size % 2 !== 0 || clientHelloBody.length < at + 2 + size) return null;
  const suites = [];
  for (let i = 0; i < size; i += 2) suites.push(clientHelloBody.readUInt16BE(at + 2 + i));
  return suites;
}

class TlsPskChannel {
  /**
   * @param {import('net').Socket} socket an already connected TCP socket
   * @param {Buffer} psk
   * @param {string} identity sent by the client role in ClientKeyExchange
   */
  constructor(socket, psk, identity = 'psk_identity') {
    this.socket = socket;
    this.psk = Buffer.from(psk);
    this.identity = identity;
    this.onLog = null;

    this.buffer = Buffer.alloc(0);
    this.handshakeLeftover = Buffer.alloc(0);
    this.transcript = [];
    this.isServer = true;
    this.writeEncrypted = false;
    this.readEncrypted = false;
    this.writeSeq = 0;
    this.readSeq = 0;

    this._failure = null;
    this._closed = false;
    this._wake = null;
    socket.on('data', (chunk) => {
      this.buffer = Buffer.concat([this.buffer, chunk]);
      this._notify();
    });
    socket.on('error', (error) => {
      this._failure = this._failure || error;
      this._notify();
    });
    socket.on('close', () => {
      this._closed = true;
      this._notify();
    });
  }

  close() {
    this.socket.destroy();
  }

  _log(text) {
    if (this.onLog) this.onLog(text);
  }

  _notify() {
    if (this._wake) this._wake();
  }

  // MARK: record layer

  async _fill(needed, deadline, what) {
    while (this.buffer.length < needed) {
      if (this._failure) throw new TlsError(`connection failed: ${this._failure.message}`, 'socket');
      if (this._closed) throw new TlsError('connection closed by the other side', 'closed');
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new TlsError(`${what} timed out`, 'timeout');
      await new Promise((resolve) => {
        const done = () => {
          clearTimeout(timer);
          this._wake = null;
          resolve();
        };
        const timer = setTimeout(done, remaining);
        this._wake = done;
      });
    }
  }

  _recordMac(macKey, seq, type, content) {
    const header = Buffer.alloc(13);
    header.writeBigUInt64BE(BigInt(seq), 0);
    header[8] = type;
    VERSION.copy(header, 9);
    header.writeUInt16BE(content.length, 11);
    return hmacSha256(macKey, Buffer.concat([header, content]));
  }

  _ourKeys() {
    return this.isServer ? this.serverWrite : this.clientWrite;
  }

  _peerKeys() {
    return this.isServer ? this.clientWrite : this.serverWrite;
  }

  _protect(type, content) {
    const keys = this._ourKeys();
    const mac = this._recordMac(keys.mac, this.writeSeq, type, content);
    const pad = (BLOCK_LEN - ((content.length + mac.length + 1) % BLOCK_LEN)) % BLOCK_LEN;
    const iv = crypto.randomBytes(BLOCK_LEN);
    const cipher = crypto.createCipheriv('aes-128-cbc', keys.enc, iv);
    cipher.setAutoPadding(false);
    const ciphertext = Buffer.concat([cipher.update(content), cipher.update(mac),
      cipher.update(Buffer.alloc(pad + 1, pad)), cipher.final()]);
    this.writeSeq += 1;
    return Buffer.concat([iv, ciphertext]);
  }

  _unprotect(type, fragment) {
    if (fragment.length < BLOCK_LEN * 2 || (fragment.length - BLOCK_LEN) % BLOCK_LEN !== 0) {
      throw new TlsError('bad TLS record: short ciphertext', 'record');
    }
    const keys = this._peerKeys();
    const decipher = crypto.createDecipheriv('aes-128-cbc', keys.enc, fragment.subarray(0, BLOCK_LEN));
    decipher.setAutoPadding(false);
    const plain = Buffer.concat([decipher.update(fragment.subarray(BLOCK_LEN)), decipher.final()]);
    const pad = plain[plain.length - 1];
    const macStart = plain.length - (pad + 1) - MAC_LEN;
    if (macStart < 0) throw new TlsError('bad TLS record: padding/MAC underflow (wrong PSK?)', 'record');
    const content = plain.subarray(0, macStart);
    const expected = this._recordMac(keys.mac, this.readSeq, type, content);
    if (!equal(plain.subarray(macStart, macStart + MAC_LEN), expected)) {
      throw new TlsError('bad TLS record: record MAC mismatch (wrong PSK?)', 'record');
    }
    this.readSeq += 1;
    return content;
  }

  _sendRecord(type, fragment) {
    const payload = this.writeEncrypted ? this._protect(type, fragment) : fragment;
    this.socket.write(Buffer.concat([Buffer.from([type]), VERSION, u16(payload.length), payload]));
  }

  async _readRecord(deadline, what) {
    await this._fill(5, deadline, what);
    const type = this.buffer[0];
    const length = this.buffer.readUInt16BE(3);
    await this._fill(5 + length, deadline, what);
    let fragment = this.buffer.subarray(5, 5 + length);
    this.buffer = this.buffer.subarray(5 + length);
    if (this.readEncrypted) fragment = this._unprotect(type, fragment);
    return { type, fragment };
  }

  static _alert(fragment) {
    const level = fragment.length >= 1 ? fragment[0] : 0;
    const description = fragment.length >= 2 ? fragment[1] : 0;
    return new TlsError(`TLS alert received (level ${level}, description ${description})`, 'alert');
  }

  /** The next handshake message or ChangeCipherSpec. */
  async _nextMessage(deadline) {
    for (;;) {
      if (this.handshakeLeftover.length >= 4) {
        const length = this.handshakeLeftover.readUIntBE(1, 3);
        if (this.handshakeLeftover.length >= 4 + length) {
          const raw = this.handshakeLeftover.subarray(0, 4 + length);
          this.handshakeLeftover = this.handshakeLeftover.subarray(4 + length);
          return { type: raw[0], body: raw.subarray(4), raw };
        }
      }
      const { type, fragment } = await this._readRecord(deadline, 'TLS handshake');
      if (type === RECORD.HANDSHAKE) this.handshakeLeftover = Buffer.concat([this.handshakeLeftover, fragment]);
      else if (type === RECORD.CHANGE_CIPHER_SPEC) return { changeCipherSpec: true };
      else if (type === RECORD.ALERT) throw TlsPskChannel._alert(fragment);
      else throw new TlsError(`unexpected TLS message: record type ${type} during handshake`, 'unexpected');
    }
  }

  async _expectHandshake(wanted, deadline) {
    const message = await this._nextMessage(deadline);
    if (message.changeCipherSpec) {
      throw new TlsError(`unexpected TLS message: expected handshake ${wanted}, got ChangeCipherSpec`, 'unexpected');
    }
    if (message.type !== wanted) {
      throw new TlsError(`unexpected TLS message: handshake type ${message.type}, wanted ${wanted}`, 'unexpected');
    }
    return message;
  }

  async _expectChangeCipherSpec(deadline) {
    const message = await this._nextMessage(deadline);
    if (!message.changeCipherSpec) throw new TlsError('unexpected TLS message: expected ChangeCipherSpec', 'unexpected');
  }

  _deriveKeys() {
    this.master = prf(pskPremaster(this.psk), 'master secret',
      Buffer.concat([this.clientRandom, this.serverRandom]), 48);
    const block = prf(this.master, 'key expansion',
      Buffer.concat([this.serverRandom, this.clientRandom]), 2 * MAC_LEN + 2 * KEY_LEN);
    this.clientWrite = { mac: block.subarray(0, 32), enc: block.subarray(64, 80) };
    this.serverWrite = { mac: block.subarray(32, 64), enc: block.subarray(80, 96) };
  }

  _finished(label) {
    return prf(this.master, label, sha256(Buffer.concat(this.transcript)), 12);
  }

  // MARK: handshakes

  async handshakeAsServer(timeoutMs = 10000) {
    this.isServer = true;
    const deadline = Date.now() + timeoutMs;

    const clientHello = await this._expectHandshake(HANDSHAKE.CLIENT_HELLO, deadline);
    if (clientHello.body.length < 34) throw new TlsError('bad TLS record: short ClientHello', 'record');
    this.clientRandom = Buffer.from(clientHello.body.subarray(2, 34));
    this.transcript.push(clientHello.raw);
    const offered = offeredCipherSuites(clientHello.body);
    this._log(`server: got ClientHello${offered ? ` offering ${offered.map((s) => s.toString(16).padStart(4, '0')).join(' ')}` : ''}`);
    if (offered && !offered.includes(CIPHER_SUITE)) {
      throw new TlsError('the device did not offer TLS_PSK_WITH_AES_128_CBC_SHA256 (00ae); it offered '
        + offered.map((s) => s.toString(16).padStart(4, '0')).join(' '), 'suite');
    }

    this.serverRandom = crypto.randomBytes(32);
    const serverHello = handshakeMessage(HANDSHAKE.SERVER_HELLO,
      Buffer.concat([VERSION, this.serverRandom, Buffer.from([0]), u16(CIPHER_SUITE), Buffer.from([0])]));
    const serverHelloDone = handshakeMessage(HANDSHAKE.SERVER_HELLO_DONE, Buffer.alloc(0));
    this.transcript.push(serverHello, serverHelloDone);
    this._sendRecord(RECORD.HANDSHAKE, Buffer.concat([serverHello, serverHelloDone]));
    this._deriveKeys();
    this._log('server: sent ServerHello + ServerHelloDone');

    const keyExchange = await this._expectHandshake(HANDSHAKE.CLIENT_KEY_EXCHANGE, deadline);
    this.transcript.push(keyExchange.raw);
    this._log('server: got ClientKeyExchange');

    await this._expectChangeCipherSpec(deadline);
    this.readEncrypted = true;
    this.readSeq = 0;

    const finished = await this._expectHandshake(HANDSHAKE.FINISHED, deadline);
    if (!equal(finished.body, this._finished('client finished'))) {
      throw new TlsError('TLS Finished verify_data mismatch (wrong PSK?)', 'finished');
    }
    this.transcript.push(finished.raw);
    this._log('server: client Finished verified');

    this._sendRecord(RECORD.CHANGE_CIPHER_SPEC, Buffer.from([0x01]));
    this.writeEncrypted = true;
    this.writeSeq = 0;
    const ours = handshakeMessage(HANDSHAKE.FINISHED, this._finished('server finished'));
    this.transcript.push(ours);
    this._sendRecord(RECORD.HANDSHAKE, ours);
    this._log('server: handshake complete');
  }

  async handshakeAsClient(timeoutMs = 10000) {
    this.isServer = false;
    const deadline = Date.now() + timeoutMs;

    this.clientRandom = crypto.randomBytes(32);
    const clientHello = handshakeMessage(HANDSHAKE.CLIENT_HELLO,
      Buffer.concat([VERSION, this.clientRandom, Buffer.from([0]), u16(2), u16(CIPHER_SUITE), Buffer.from([1, 0])]));
    this.transcript.push(clientHello);
    this._sendRecord(RECORD.HANDSHAKE, clientHello);

    const serverHello = await this._expectHandshake(HANDSHAKE.SERVER_HELLO, deadline);
    if (serverHello.body.length < 34) throw new TlsError('bad TLS record: short ServerHello', 'record');
    this.serverRandom = Buffer.from(serverHello.body.subarray(2, 34));
    this.transcript.push(serverHello.raw);
    const serverHelloDone = await this._expectHandshake(HANDSHAKE.SERVER_HELLO_DONE, deadline);
    this.transcript.push(serverHelloDone.raw);
    this._deriveKeys();

    const identity = Buffer.from(this.identity, 'utf8');
    const keyExchange = handshakeMessage(HANDSHAKE.CLIENT_KEY_EXCHANGE, Buffer.concat([u16(identity.length), identity]));
    this.transcript.push(keyExchange);
    this._sendRecord(RECORD.HANDSHAKE, keyExchange);

    this._sendRecord(RECORD.CHANGE_CIPHER_SPEC, Buffer.from([0x01]));
    this.writeEncrypted = true;
    this.writeSeq = 0;
    const ours = handshakeMessage(HANDSHAKE.FINISHED, this._finished('client finished'));
    this.transcript.push(ours);
    this._sendRecord(RECORD.HANDSHAKE, ours);

    await this._expectChangeCipherSpec(deadline);
    this.readEncrypted = true;
    this.readSeq = 0;
    const finished = await this._expectHandshake(HANDSHAKE.FINISHED, deadline);
    if (!equal(finished.body, this._finished('server finished'))) {
      throw new TlsError('TLS Finished verify_data mismatch (wrong PSK?)', 'finished');
    }
    this.transcript.push(finished.raw);
  }

  // MARK: application data

  send(data) {
    this._sendRecord(RECORD.APPLICATION_DATA, data);
  }

  /** The next application-data record. */
  async receive(timeoutMs = 10000) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const { type, fragment } = await this._readRecord(deadline, 'waiting for a reply');
      if (type === RECORD.APPLICATION_DATA) return Buffer.from(fragment);
      if (type === RECORD.ALERT) throw TlsPskChannel._alert(fragment);
    }
  }
}

module.exports = { TlsPskChannel, TlsError, prf, pskPremaster, offeredCipherSuites, CIPHER_SUITE };
