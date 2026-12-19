'use strict';

// The two files `fanctl` keeps in its folder, in the formats it has always used:
//   fan.ini       Tuya cloud keys and Wi-Fi details (written by hand; only ever read here)
//   devices.json  the paired fans and their local keys
// Used by the command-line tool (bin/fanctl.js) and by the settings page's
// "Import from fanctl".

const fs = require('fs');
const path = require('path');
const dpsMap = require('./dps');
const lan = require('./lan');

/** fan.ini: `[section]` headers and `key = value` lines; `#` or `;` starts a comment line. */
function parseIni(text) {
  const sections = {};
  let section = '';
  for (const line of String(text).split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith(';')) continue;
    const header = trimmed.match(/^\[(.+)\]$/);
    if (header) {
      section = header[1].trim();
      continue;
    }
    const equals = trimmed.indexOf('=');
    if (equals < 0) continue;
    let value = trimmed.slice(equals + 1).trim();
    // Quotes let a value keep leading or trailing spaces.
    if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1);
    (sections[section] = sections[section] || {})[trimmed.slice(0, equals).trim()] = value;
  }
  return sections;
}

/**
 * The settings in fan.ini, shaped the way lib/pairing.js takes them.
 * `cloud` is null when the keys aren't filled in; `wifi` is null without a name.
 */
function settingsFromIni(sections) {
  const tuya = sections.tuya || {};
  const wifi = sections.wifi || {};
  const local = sections.lan || {};
  return {
    cloud: tuya.access_id && tuya.access_secret ? {
      endpoint: tuya.endpoint || '',
      accessId: tuya.access_id,
      accessSecret: tuya.access_secret,
      schema: tuya.schema || '',
      uid: tuya.uid || '',
      countryCode: tuya.country_code || '61',
      timeZone: tuya.time_zone || '',
    } : null,
    wifi: wifi.ssid ? { ssid: wifi.ssid, password: wifi.password || '' } : null,
    /** Extra networks to look for fans on, e.g. the fans' VLAN. */
    networks: String(local.networks || '').split(/[,\s]+/).filter(Boolean),
  };
}

/** Reads `<folder>/fan.ini`. Throws a message a person can act on if it isn't there. */
function readSettings(folder) {
  const file = path.join(folder, 'fan.ini');
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    const example = path.join(__dirname, '..', 'fan.example.ini');
    throw new Error(`${file} not found. Copy ${example} there as fan.ini and fill it in.`);
  }
  return { file, ...settingsFromIni(parseIni(text)) };
}

const sortKeys = (value) => {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.keys(value).sort().map((key) => [key, sortKeys(value[key])]));
};

/**
 * devices.json: everything needed to control the fans without the cloud.
 * Each entry: name, id, localKey, and where known ip, version, port, uuid,
 * productID, productName, category, dataPoints, ranges, options.
 */
class DeviceStore {
  constructor(file) {
    this.file = file;
    this.devices = [];
    let saved;
    try {
      saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (error) {
      if (error.code !== 'ENOENT') throw new Error(`${file} can't be read (${error.message}). It was left as it is.`);
      return;
    }
    if (!Array.isArray(saved)) throw new Error(`${file} isn't a list of fans. It was left as it is.`);
    this.devices = saved.filter((item) => item && typeof item.id === 'string' && typeof item.localKey === 'string'
      && typeof item.name === 'string');
  }

  /** Replaces the file in one step. Local keys are secrets: owner-only. */
  save() {
    const temporary = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(temporary, `${JSON.stringify(sortKeys(this.devices), null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(temporary, this.file);
    fs.chmodSync(this.file, 0o600);
  }

  /** The saved fan matching a name or id, or a unique beginning of one. */
  find(query) {
    const wanted = String(query).toLowerCase();
    const exact = this.devices.filter((device) => device.name.toLowerCase() === wanted || device.id === query);
    const matches = exact.length ? exact
      : this.devices.filter((device) => device.name.toLowerCase().startsWith(wanted) || device.id.startsWith(query));
    if (matches.length === 0) {
      const known = this.devices.map((device) => device.name).join(', ');
      throw new Error(`No saved fan matches '${query}'. Saved fans: ${known || 'none yet'}.`);
    }
    if (matches.length > 1) throw new Error(`'${query}' matches more than one saved fan.`);
    return matches[0];
  }

  /** A name nothing else in the store has, starting from `wanted`. */
  freeName(wanted) {
    const base = String(wanted || 'fan').trim().toLowerCase().replace(/\s+/g, '-') || 'fan';
    const taken = new Set(this.devices.map((device) => device.name.toLowerCase()));
    if (!taken.has(base)) return base;
    for (let number = 2; ; number++) {
      if (!taken.has(`${base}-${number}`)) return `${base}-${number}`;
    }
  }

  /**
   * Saves what Tuya says about a fan (the result of pairing.fetchFan).
   *
   * A fan that was paired again comes back with a new id and key but the same
   * module serial (`uuid`), so it takes over its old entry: same name, same
   * address. Returns { device, added, replacedId }.
   */
  adopt(fetched, { name } = {}) {
    const { fan, info = {}, model = {} } = fetched;
    let existing = this.devices.find((device) => device.id === fan.id);
    let replacedId = null;
    if (!existing && fan.uuid) {
      existing = this.devices.find((device) => device.uuid === fan.uuid);
      if (existing) replacedId = existing.id;
    }
    const device = existing || { name: this.freeName(name || info.cloudName || 'fan') };
    device.id = fan.id;
    device.localKey = fan.key;
    if (fan.uuid) device.uuid = fan.uuid;
    // The protocol version is only recorded once the fan has been heard using it.
    if (fan.ip) {
      device.ip = fan.ip;
      if (fan.version) device.version = fan.version;
    }
    if (fan.port && fan.port !== 6668) device.port = fan.port;
    if (info.productId) device.productID = info.productId;
    if (info.product) device.productName = info.product;
    if (info.category) device.category = info.category;
    for (const part of ['dataPoints', 'ranges', 'options']) {
      if (model[part] && Object.keys(model[part]).length) device[part] = model[part];
    }
    if (!existing) this.devices.push(device);
    return { device, added: !existing, replacedId };
  }

  remove(device) {
    this.devices = this.devices.filter((candidate) => candidate !== device);
  }
}

/** A saved fan as the Homebridge plugin's config wants it. */
function toPluginFan(item) {
  const fan = { name: item.name || 'Ceiling Fan', id: item.id, key: item.localKey, ip: item.ip || '', version: item.version || '3.5' };
  if (typeof item.uuid === 'string' && item.uuid) fan.uuid = item.uuid;
  if (Number(item.port) && Number(item.port) !== 6668) fan.port = Number(item.port);
  const dps = dpsMap.mapFromModel({ dataPoints: item.dataPoints || {}, ranges: item.ranges || {}, options: item.options || {} });
  // A Metro DC needs no map of its own: it is the plugin's default.
  if (Object.keys(dps).length && !dpsMap.isMetroDc(dps)) fan.dps = dps;
  return fan;
}

/** What the LAN code needs to reach a saved fan. */
function target(item) {
  const reach = { id: item.id, key: item.localKey, ip: item.ip, port: Number(item.port) || 6668, name: item.name };
  if (item.version) reach.version = item.version;
  return reach;
}

/** The /24 around each saved fan's address: where a newly paired fan is likely to turn up. */
function networksOfSaved(devices) {
  return [...new Set(devices
    .filter((device) => lan.isIPv4(device.ip) && !String(device.ip).startsWith('127.'))
    .map((device) => lan.networkOf(device.ip)))];
}

module.exports = { parseIni, settingsFromIni, readSettings, DeviceStore, toPluginFan, target, networksOfSaved };
