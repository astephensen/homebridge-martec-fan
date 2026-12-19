'use strict';

// Minimal client for Tuya's cloud OpenAPI. Only used while pairing and when
// fetching a fan's local key; day-to-day control never touches it.

const crypto = require('crypto');
const http = require('http');
const https = require('https');

/** Tuya's data centers, as the developer console names them. */
const ENDPOINTS = [
  { name: 'Central Europe (where Tuya puts Australia)', url: 'https://openapi.tuyaeu.com' },
  { name: 'Western Europe', url: 'https://openapi-weaz.tuyaeu.com' },
  { name: 'Western America', url: 'https://openapi.tuyaus.com' },
  { name: 'Eastern America', url: 'https://openapi-ueaz.tuyaus.com' },
  { name: 'China', url: 'https://openapi.tuyacn.com' },
  { name: 'India', url: 'https://openapi.tuyain.com' },
  { name: 'Singapore', url: 'https://openapi-sg.iotbing.com' },
];

/** Tuya's product categories for fans: "fs" (fan) and "fsd" (fan with light). */
const FAN_CATEGORIES = new Set(['fs', 'fsd']);

class CloudError extends Error {
  constructor(code, message) {
    super(`Tuya cloud error ${code}: ${message}`);
    this.name = 'CloudError';
    this.code = code;
    this.detail = message;
    this.hint = cloudHint(code);
    /** True when the request never got an answer (offline, DNS, timeout). */
    this.offline = code === -2;
  }
}

/** Plain-language next step for the Tuya cloud errors this setup tends to hit. */
function cloudHint(code) {
  switch (code) {
    case 1004:
      return "The Access ID or Access Secret doesn't match the cloud project.";
    case 28841002:
      return 'In the Tuya developer console open your cloud project > Service API, find IoT Core and extend (renew) its free trial.';
    case 28841107:
      return 'The project lives in a different data center. Pick the one shown on the project\'s Overview page.';
    case 1106:
    case 28841101:
    case 28841105:
      return "The cloud project isn't authorised for this API. In the console open the project > Service API and add the missing service (IoT Core, Authorization Token Management, Smart Home Basic Service).";
    case 1108:
    case 1109:
      return "Tuya didn't recognise the request path or a parameter; the app schema is the usual suspect. It must be the App SDK app's schema (channel identifier), and that app must be linked to the cloud project.";
    case -2:
      return "This computer couldn't reach Tuya. Check that it is online (and not still joined to a fan's own Wi-Fi network).";
    default:
      return null;
  }
}

class TuyaCloud {
  constructor({ endpoint, accessId, accessSecret, timeoutMs = 15000 }) {
    if (!endpoint || !accessId || !accessSecret) throw new Error('The Tuya cloud endpoint, Access ID and Access Secret are all needed.');
    this.endpoint = String(endpoint).replace(/\/+$/, '');
    this.accessId = String(accessId).trim();
    this.accessSecret = String(accessSecret).trim();
    this.timeoutMs = timeoutMs;
    this.accessToken = null;
    this.tokenExpiry = 0;
  }

  // MARK: calls used for pairing

  /** Requests a project access token; succeeds only if the Access ID and Secret are right. */
  async authenticate() {
    const result = await this._send('GET', '/v1.0/token', { grant_type: '1' }, null, null);
    if (!result || typeof result.access_token !== 'string') {
      throw new CloudError(-1, 'token response had no access_token');
    }
    const lifetime = Number(result.expire_time) || 3600;
    this.accessToken = result.access_token;
    this.tokenExpiry = Date.now() + Math.max(60, lifetime - 60) * 1000;
  }

  /** Creates (or finds) a user under the linked app and returns its uid. */
  async syncUser({ schema, countryCode, username, passwordMd5 }) {
    const result = await this.request('POST', `/v1.0/apps/${schema}/user`, {}, {
      country_code: countryCode, username, password: passwordMd5, username_type: 3,
    });
    if (!result || typeof result.uid !== 'string') throw new CloudError(-1, 'user sync returned no uid');
    return result.uid;
  }

  /** A token that lets one device in hotspot mode activate into `uid`'s account. */
  async pairingToken(uid, timeZone) {
    // Tuya's docs spell this field both ways depending on the page.
    const result = await this.request('POST', '/v1.0/device/paring/token', {}, {
      uid, paring_type: 'AP', pairing_type: 'AP', time_zone_id: timeZone,
    });
    if (!result || typeof result.region !== 'string' || typeof result.token !== 'string' || typeof result.secret !== 'string') {
      throw new CloudError(-1, 'pairing token response was missing region/token/secret');
    }
    return {
      region: result.region,
      token: result.token,
      secret: result.secret,
      /** Seconds until Tuya stops accepting it. */
      lifetime: Number(result.expire_time) || 300,
      /** What the device is given. */
      deviceToken: result.region + result.token + result.secret,
    };
  }

  /** Devices owned by app accounts that are linked to this cloud project. */
  async linkedDevices() {
    const all = [];
    let lastKey = null;
    for (let page = 0; page < 20; page++) {
      const result = await this.request('GET', '/v1.0/iot-01/associated-users/devices', lastKey ? { last_row_key: lastKey } : {}) || {};
      const devices = Array.isArray(result.devices) ? result.devices : [];
      all.push(...devices);
      if (result.has_more !== true || devices.length === 0 || typeof result.last_row_key !== 'string' || result.last_row_key === lastKey) break;
      lastKey = result.last_row_key;
    }
    return all;
  }

  /** The device's data point definitions, including ranges. */
  async dataModel(id) {
    const result = await this.request('GET', `/v2.0/cloud/thing/${id}/model`) || {};
    // The model arrives as JSON text inside the JSON response.
    let model = result.model;
    if (typeof model === 'string') {
      try { model = JSON.parse(model); } catch (error) { model = null; }
    }
    if (!model || typeof model !== 'object') model = result;
    const points = [];
    for (const service of Array.isArray(model.services) ? model.services : []) {
      for (const property of Array.isArray(service.properties) ? service.properties : []) {
        if (property.abilityId === undefined || typeof property.code !== 'string') continue;
        const spec = property.typeSpec || {};
        points.push({
          id: String(property.abilityId),
          code: property.code,
          type: typeof spec.type === 'string' ? spec.type : '',
          writable: String(property.accessMode || '').includes('w'),
          min: Number.isFinite(spec.min) ? spec.min : null,
          max: Number.isFinite(spec.max) ? spec.max : null,
          options: Array.isArray(spec.range) ? spec.range : [],
        });
      }
    }
    return points;
  }

  /** Devices that have activated with `token` so far, and any that failed. */
  async pairingResult(token) {
    const result = await this.request('GET', `/v1.0/device/paring/tokens/${token}`) || {};
    const list = (...keys) => {
      for (const key of keys) if (Array.isArray(result[key])) return result[key];
      return [];
    };
    return { succeeded: list('success_devices', 'successDevices'), failed: list('error_devices', 'errorDevices') };
  }

  /** Full device record, including `local_key`. */
  async device(id) {
    return await this.request('GET', `/v1.0/devices/${id}`) || {};
  }

  async devicesOfUser(uid) {
    const result = await this.request('GET', `/v1.0/users/${uid}/devices`);
    return Array.isArray(result) ? result : [];
  }

  /** Data point ids mapped to Tuya's names for them, e.g. "1" -> "switch". */
  async dataPointCodes(id) {
    const result = await this.request('GET', `/v2.0/cloud/thing/${id}/shadow/properties`) || {};
    const codes = {};
    for (const property of Array.isArray(result.properties) ? result.properties : []) {
      if (property.dp_id !== undefined && typeof property.code === 'string') codes[String(property.dp_id)] = property.code;
    }
    return codes;
  }

  // MARK: transport

  /** Signed request; resolves with the `result` member of Tuya's response envelope. */
  async request(method, path, query = {}, body = null) {
    if (!this.accessToken || Date.now() >= this.tokenExpiry) await this.authenticate();
    return this._send(method, path, query, body, this.accessToken);
  }

  /** The headers that sign one request. Exposed for the self-test. */
  static sign({ accessId, accessSecret, token, method, pathAndQuery, body, time, nonce }) {
    const summary = [method, crypto.createHash('sha256').update(body).digest('hex'), '', pathAndQuery].join('\n');
    const signed = accessId + (token || '') + time + nonce + summary;
    return crypto.createHmac('sha256', accessSecret).update(signed).digest('hex').toUpperCase();
  }

  _send(method, path, query, body, token) {
    const bodyData = body ? Buffer.from(JSON.stringify(body)) : Buffer.alloc(0);
    const queryText = Object.keys(query).sort().map((key) => `${key}=${query[key]}`).join('&');
    const pathAndQuery = path + (queryText ? `?${queryText}` : '');
    let url;
    try {
      url = new URL(this.endpoint + pathAndQuery);
    } catch (error) {
      return Promise.reject(new CloudError(-1, `could not build a URL from ${this.endpoint}`));
    }

    // Signature: HMAC-SHA256 over id + [token] + time + nonce + request summary.
    const time = String(Date.now());
    const nonce = crypto.randomUUID().replace(/-/g, '');
    const headers = {
      client_id: this.accessId,
      sign: TuyaCloud.sign({ accessId: this.accessId, accessSecret: this.accessSecret, token, method, pathAndQuery, body: bodyData, time, nonce }),
      t: time,
      nonce,
      sign_method: 'HMAC-SHA256',
    };
    if (token) headers.access_token = token;
    if (bodyData.length) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = String(bodyData.length);
    }

    return new Promise((resolve, reject) => {
      const transport = url.protocol === 'http:' ? http : https;
      const request = transport.request(url, { method, headers, timeout: this.timeoutMs }, (response) => {
        const chunks = [];
        response.on('data', (chunk) => chunks.push(chunk));
        response.on('error', (error) => reject(new CloudError(-2, `network: ${error.message}`)));
        response.on('end', () => {
          let envelope;
          try {
            envelope = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          } catch (error) {
            return reject(new CloudError(-1, `response was not JSON (HTTP ${response.statusCode})`));
          }
          if (!envelope || envelope.success !== true) {
            return reject(new CloudError(Number(envelope && envelope.code) || -1, (envelope && envelope.msg) || 'request failed'));
          }
          resolve(envelope.result === undefined ? {} : envelope.result);
        });
      });
      request.on('timeout', () => request.destroy(new Error('timed out')));
      request.on('error', (error) => reject(new CloudError(-2, `network: ${error.message}`)));
      if (bodyData.length) request.write(bodyData);
      request.end();
    });
  }
}

module.exports = { TuyaCloud, CloudError, cloudHint, ENDPOINTS, FAN_CATEGORIES };
