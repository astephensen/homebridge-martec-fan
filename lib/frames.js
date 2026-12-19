'use strict';

// Tuya LAN framing.
//
//   55AA  prefix | seq | cmd | len | [retcode] payload | crc32 or hmac | suffix
//         protocol 3.1-3.4 (3.4 replaces the CRC with HMAC-SHA256)
//   6699  prefix | 0000 | seq | cmd | len | iv(12) | ciphertext | tag(16) | suffix
//         protocol 3.5 (AES-GCM; the header after the prefix is the AAD)

const crypto = require('crypto');

const PREFIX_55AA = Buffer.from('000055aa', 'hex');
const SUFFIX_55AA = Buffer.from('0000aa55', 'hex');
const PREFIX_6699 = Buffer.from('00006699', 'hex');
const SUFFIX_6699 = Buffer.from('00009966', 'hex');
const MAX_FRAME = 8192;

const CMD = {
  AP_CONFIG: 0x01,
  SESSION_START: 0x03,
  SESSION_RESPONSE: 0x04,
  SESSION_FINISH: 0x05,
  CONTROL: 0x07,
  STATUS: 0x08,
  HEARTBEAT: 0x09,
  QUERY: 0x0a,
  CONTROL_NEW: 0x0d,
  QUERY_NEW: 0x10,
  UPDATE_DPS: 0x12,
  // Secure (TLS-PSK) hotspot pairing: the Wi-Fi details sent inside the TLS tunnel.
  SECURE_AP_CONFIG: 0x14,
  DISCOVERY_REQUEST: 0x25,
};

// Commands whose payload is sent without the "3.x" version header.
const WITHOUT_VERSION_HEADER = new Set([
  CMD.SESSION_START, CMD.SESSION_RESPONSE, CMD.SESSION_FINISH,
  CMD.HEARTBEAT, CMD.QUERY, CMD.QUERY_NEW, CMD.UPDATE_DPS,
]);

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buffer) {
  let c = 0xffffffff;
  for (const byte of buffer) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function u32(value) {
  const out = Buffer.alloc(4);
  out.writeUInt32BE(value >>> 0);
  return out;
}

function hmacSha256(key, data) {
  return crypto.createHmac('sha256', key).update(data).digest();
}

function sha256(data) {
  return crypto.createHash('sha256').update(data).digest();
}

function md5(data) {
  return crypto.createHash('md5').update(data).digest();
}

/** Comparison that doesn't stop at the first differing byte. */
function equal(a, b) {
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function ecbEncrypt(key, data, padding = true) {
  const cipher = crypto.createCipheriv('aes-128-ecb', key, null);
  cipher.setAutoPadding(padding);
  return Buffer.concat([cipher.update(data), cipher.final()]);
}

function ecbDecrypt(key, data, padding = true) {
  const decipher = crypto.createDecipheriv('aes-128-ecb', key, null);
  decipher.setAutoPadding(padding);
  return Buffer.concat([decipher.update(data), decipher.final()]);
}

function gcmSeal(key, iv, data, aad) {
  const cipher = crypto.createCipheriv('aes-128-gcm', key, iv);
  if (aad && aad.length) cipher.setAAD(aad);
  const ciphertext = Buffer.concat([cipher.update(data), cipher.final()]);
  return { ciphertext, tag: cipher.getAuthTag() };
}

function gcmOpen(key, iv, ciphertext, tag, aad) {
  const decipher = crypto.createDecipheriv('aes-128-gcm', key, iv);
  if (aad && aad.length) decipher.setAAD(aad);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

// Devices prefix replies with a 4-byte return code. It is always small, so
// three leading zero bytes identify it.
function splitRetcode(payload, fromDevice) {
  if (fromDevice && payload.length >= 4 && payload[0] === 0 && payload[1] === 0 && payload[2] === 0) {
    return { retcode: payload[3], payload: payload.subarray(4) };
  }
  return { retcode: null, payload };
}

function pack55AA(seq, cmd, payload, { hmacKey = null, retcode = null } = {}) {
  const content = retcode === null ? payload : Buffer.concat([u32(retcode), payload]);
  const tail = hmacKey ? 36 : 8;
  const body = Buffer.concat([PREFIX_55AA, u32(seq), u32(cmd), u32(content.length + tail), content]);
  const check = hmacKey ? hmacSha256(hmacKey, body) : u32(crc32(body));
  return Buffer.concat([body, check, SUFFIX_55AA]);
}

function unpack55AA(raw, { hmacKey = null, fromDevice = true, verify = true } = {}) {
  if (raw.length < 24 || !raw.subarray(0, 4).equals(PREFIX_55AA)) throw new Error('malformed frame: not a 55AA frame');
  const tail = hmacKey ? 36 : 8;
  const length = raw.readUInt32BE(12);
  if (raw.length !== 16 + length || length < tail) throw new Error('malformed frame: 55AA length mismatch');
  const end = raw.length - tail;
  if (verify) {
    const expected = hmacKey ? hmacSha256(hmacKey, raw.subarray(0, end)) : u32(crc32(raw.subarray(0, end)));
    if (!equal(raw.subarray(end, raw.length - 4), expected)) {
      throw new Error(hmacKey ? 'frame check failed: HMAC mismatch (wrong local key?)' : 'frame check failed: CRC mismatch');
    }
  }
  return { seq: raw.readUInt32BE(4), cmd: raw.readUInt32BE(8), ...splitRetcode(raw.subarray(16, end), fromDevice) };
}

function pack6699(seq, cmd, plaintext, key, { retcode = null, iv = null } = {}) {
  const content = retcode === null ? plaintext : Buffer.concat([u32(retcode), plaintext]);
  const nonce = iv || crypto.randomBytes(12);
  const header = Buffer.concat([Buffer.alloc(2), u32(seq), u32(cmd), u32(12 + content.length + 16)]);
  const sealed = gcmSeal(key, nonce, content, header);
  return Buffer.concat([PREFIX_6699, header, nonce, sealed.ciphertext, sealed.tag, SUFFIX_6699]);
}

function unpack6699(raw, key, { fromDevice = true } = {}) {
  if (raw.length < 18 + 28 + 4 || !raw.subarray(0, 4).equals(PREFIX_6699)) throw new Error('malformed frame: not a 6699 frame');
  const length = raw.readUInt32BE(14);
  if (raw.length !== 18 + length + 4 || length < 28) throw new Error('malformed frame: 6699 length mismatch');
  let plaintext;
  try {
    plaintext = gcmOpen(key, raw.subarray(18, 30), raw.subarray(30, raw.length - 20),
      raw.subarray(raw.length - 20, raw.length - 4), raw.subarray(4, 18));
  } catch (error) {
    throw new Error('frame check failed: GCM tag mismatch (wrong local key?)');
  }
  return { seq: raw.readUInt32BE(6), cmd: raw.readUInt32BE(10), ...splitRetcode(plaintext, fromDevice) };
}

/** Splits a byte stream into complete raw frames. Returns [frames, leftover bytes]. */
function splitFrames(buffer) {
  const frames = [];
  for (;;) {
    const starts = [buffer.indexOf(PREFIX_55AA), buffer.indexOf(PREFIX_6699)].filter((i) => i >= 0);
    if (starts.length === 0) {
      // Keep a possible partial prefix that straddles two reads.
      return [frames, buffer.subarray(Math.max(0, buffer.length - 3))];
    }
    buffer = buffer.subarray(Math.min(...starts));
    let total;
    if (buffer.subarray(0, 4).equals(PREFIX_55AA)) {
      if (buffer.length < 16) break;
      total = 16 + buffer.readUInt32BE(12);
    } else {
      if (buffer.length < 18) break;
      total = 18 + buffer.readUInt32BE(14) + 4;
    }
    if (total > MAX_FRAME) {
      buffer = buffer.subarray(4); // not a real frame; resynchronise
      continue;
    }
    if (buffer.length < total) break;
    frames.push(buffer.subarray(0, total));
    buffer = buffer.subarray(total);
  }
  return [frames, buffer];
}

module.exports = {
  CMD, WITHOUT_VERSION_HEADER, PREFIX_55AA, PREFIX_6699,
  crc32, u32, hmacSha256, sha256, md5, equal,
  ecbEncrypt, ecbDecrypt, gcmSeal, gcmOpen,
  pack55AA, unpack55AA, pack6699, unpack6699, splitFrames,
};
