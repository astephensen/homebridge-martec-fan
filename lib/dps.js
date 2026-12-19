'use strict';

// Which of a fan's Tuya data points drive which HomeKit control.

/** Tuya's usual names for the data points the plugin can drive, most specific first. */
const KNOWN_CODES = [
  ['power', ['fan_switch', 'switch_fan', 'switch']],
  ['speed', ['fan_speed', 'fan_speed_percent', 'fan_speed_enum']],
  ['direction', ['fan_direction']],
  ['light', ['light', 'switch_led']],
  ['brightness', ['bright_value', 'bright_value_v2']],
  ['colorTemp', ['temp_value', 'temp_value_v2']],
];

/**
 * The Martec Metro DC ("Ceiling Fan Light", product lb9da3os0ihifq7u), as read
 * from a real fan. Used when a fan's config has no "dps" of its own.
 */
const MARTEC_METRO_DC = Object.freeze({
  power: '1',
  speed: '3',
  speedMax: 6,
  direction: '8',
  forward: 'forward',
  reverse: 'reverse',
  light: '15',
  brightness: '16',
  brightnessMin: 1,
  brightnessMax: 100,
  colorTemp: '17',
  colorTempMin: 0,
  colorTempMax: 100,
});

const RANGE_DEFAULTS = Object.freeze({
  speedMax: 6,
  forward: 'forward',
  reverse: 'reverse',
  brightnessMin: 1,
  brightnessMax: 100,
  colorTempMin: 0,
  colorTempMax: 100,
  colorTempReversed: false,
});

/**
 * Builds a "dps" block from Tuya's description of a device.
 * @param dataPoints data point id -> Tuya's name for it
 * @param ranges     data point id -> [min, max]
 * @param options    data point id -> allowed values
 * Only data points whose name is recognised are filled in.
 */
function mapFromModel({ dataPoints = {}, ranges = {}, options = {} } = {}) {
  const dps = {};
  for (const [setting, codes] of KNOWN_CODES) {
    let id = null;
    for (const code of codes) {
      id = Object.keys(dataPoints).find((key) => dataPoints[key] === code) || null;
      if (id) break;
    }
    if (!id) continue;
    dps[setting] = id;
    const range = ranges[id];
    if (setting === 'speed' && range) dps.speedMax = range[1];
    if (setting === 'brightness' && range) [dps.brightnessMin, dps.brightnessMax] = range;
    if (setting === 'colorTemp' && range) [dps.colorTempMin, dps.colorTempMax] = range;
    if (setting === 'direction' && Array.isArray(options[id]) && options[id].length === 2) {
      [dps.forward, dps.reverse] = options[id];
    }
  }
  return dps;
}

/** Turns cloud.dataModel() output into the three maps mapFromModel() takes. */
function describeModel(points) {
  const dataPoints = {};
  const ranges = {};
  const options = {};
  for (const point of points) {
    if (dataPoints[point.id] !== undefined) continue;
    dataPoints[point.id] = point.code;
    if (point.min !== null && point.max !== null) ranges[point.id] = [point.min, point.max];
    if (point.options.length) options[point.id] = point.options;
  }
  return { dataPoints, ranges, options };
}

/** The data point map to use for a fan: its own "dps", or the Metro DC's. */
function resolve(configured) {
  const own = configured && typeof configured === 'object' ? configured : {};
  const hasAny = KNOWN_CODES.some(([setting]) => own[setting] !== undefined && own[setting] !== '');
  const dps = { ...RANGE_DEFAULTS, ...(hasAny ? {} : MARTEC_METRO_DC) };
  for (const [key, value] of Object.entries(own)) {
    if (value !== undefined && value !== '' && value !== null) dps[key] = value;
  }
  for (const [setting] of KNOWN_CODES) {
    if (dps[setting] !== undefined) dps[setting] = String(dps[setting]);
  }
  return dps;
}

/** Whether a "dps" block says nothing the built-in Metro DC map doesn't. */
function isMetroDc(dps) {
  const keys = Object.keys(dps || {});
  return keys.length > 0 && keys.every((key) => String(dps[key]) === String(MARTEC_METRO_DC[key]));
}

module.exports = { KNOWN_CODES, MARTEC_METRO_DC, mapFromModel, describeModel, resolve, isMetroDc };
