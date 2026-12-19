'use strict';

// Homebridge platform that exposes Tuya-based Martec ceiling fans (fan + light)
// to HomeKit, talking to each fan directly over the LAN. It never contacts the
// internet; pairing and key retrieval live in the settings UI (homebridge-ui/).

const { TuyaFan } = require('./lib/device');
const dpsMap = require('./lib/dps');
const { isIPv4 } = require('./lib/lan');

const PLUGIN_NAME = 'homebridge-martec-fan';
const PLATFORM_NAME = 'MartecFan';

module.exports = (api) => {
  api.registerPlatform(PLUGIN_NAME, PLATFORM_NAME, MartecFanPlatform);
};

class MartecFanPlatform {
  constructor(log, config, api) {
    this.log = log;
    this.config = config || {};
    this.api = api;
    this.cached = new Map();
    this.fans = [];
    api.on('didFinishLaunching', () => this.setup());
    api.on('shutdown', () => {
      for (const fan of this.fans) fan.stop();
    });
  }

  // Homebridge hands back accessories it remembered from the last run.
  configureAccessory(accessory) {
    this.cached.set(accessory.UUID, accessory);
  }

  setup() {
    const wanted = new Set();
    for (const fan of Array.isArray(this.config.fans) ? this.config.fans : []) {
      const name = fan.name || 'Ceiling Fan';
      const problem = MartecFanPlatform.problemWith(fan);
      if (problem) {
        this.log.warn(`Skipping "${name}": ${problem} Open the plugin's settings to fix it.`);
        continue;
      }
      let accessory = this.remembered(fan);
      if (accessory && wanted.has(accessory.UUID)) {
        this.log.warn(`Skipping "${name}": the same fan is listed twice.`);
        continue;
      }
      if (!accessory) {
        const uuid = this.api.hap.uuid.generate(`martec-fan:${fan.uuid || fan.id}`);
        accessory = new this.api.platformAccessory(name, uuid, this.api.hap.Categories.FAN);
        this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
        this.cached.set(uuid, accessory);
      }
      wanted.add(accessory.UUID);
      // Noted on the accessory so the same fan is recognised next time; see remembered().
      const context = { deviceId: fan.id, moduleUuid: fan.uuid || accessory.context.moduleUuid || null };
      if (accessory.context.deviceId !== context.deviceId || accessory.context.moduleUuid !== context.moduleUuid) {
        Object.assign(accessory.context, context);
        this.api.updatePlatformAccessories([accessory]);
      }
      try {
        this.fans.push(new FanAccessory(this, accessory, fan));
      } catch (error) {
        this.log.error(`"${name}": ${error.message}`);
      }
    }
    for (const [uuid, accessory] of this.cached) {
      if (wanted.has(uuid)) continue;
      this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
      this.cached.delete(uuid);
    }
    if (this.fans.length === 0) {
      this.log.info("No fans set up yet. Open this plugin's settings to pair or add one.");
    }
  }

  /**
   * The accessory HomeKit already knows this fan as, if any.
   *
   * A fan keeps its place in HomeKit (room, scenes, automations) only while it
   * stays the same accessory, so it is matched on whatever still fits: the
   * module's serial (uuid), which survives pairing the fan again, or the
   * device ID, which doesn't but is all there is for a fan added by hand.
   */
  remembered(fan) {
    const all = [...this.cached.values()];
    const { generate } = this.api.hap.uuid;
    return (fan.uuid && all.find((accessory) => accessory.context && accessory.context.moduleUuid === fan.uuid))
      || all.find((accessory) => accessory.context && accessory.context.deviceId === fan.id)
      || (fan.uuid && this.cached.get(generate(`martec-fan:${fan.uuid}`)))
      || this.cached.get(generate(`martec-fan:${fan.id}`))
      || null;
  }

  static problemWith(fan) {
    if (!fan.id) return 'it has no device ID.';
    if (!fan.key || Buffer.byteLength(String(fan.key)) !== 16) return 'its local key should be 16 characters.';
    if (!fan.ip) return "its address isn't known yet.";
    if (!isIPv4(fan.ip)) return `"${fan.ip}" is not an IPv4 address.`;
    return null;
  }
}

const clamp = (value, low, high) => Math.min(high, Math.max(low, value));

class FanAccessory {
  constructor(platform, accessory, config) {
    const { Service, Characteristic } = platform.api.hap;
    this.hap = platform.api.hap;
    this.log = platform.log;
    this.name = config.name || 'Ceiling Fan';
    this.ip = config.ip;
    this.map = dpsMap.resolve(config.dps);
    this.bindings = [];
    this.reachable = null;
    this.device = new TuyaFan({
      id: config.id, key: config.key, ip: config.ip, version: config.version || '3.5',
      port: Number(config.port) || 6668, label: this.name, log: platform.log,
    });

    accessory.getService(Service.AccessoryInformation)
      .setCharacteristic(Characteristic.Manufacturer, 'Martec')
      .setCharacteristic(Characteristic.Model, config.model || 'Metro DC')
      .setCharacteristic(Characteristic.SerialNumber, config.uuid || config.id);
    accessory.on('identify', () => this.identify());

    const service = (type, name, wanted) => {
      const existing = accessory.getService(type);
      if (!wanted) {
        if (existing) accessory.removeService(existing);
        return null;
      }
      if (existing) return existing;
      const created = accessory.addService(type, name);
      // The Home app shows this name for a service inside a grouped accessory.
      created.addOptionalCharacteristic(Characteristic.ConfiguredName);
      created.setCharacteristic(Characteristic.ConfiguredName, name);
      return created;
    };

    const fan = service(Service.Fanv2, this.name, this.map.power !== undefined);
    if (fan) {
      fan.setPrimaryService(true);
      this.bind(fan, Characteristic.Active, this.map.power, 'fan', {
        toHome: (value) => (value ? 1 : 0),
        toFan: (value) => value === 1 || value === true,
        describe: (value) => (value ? 'on' : 'off'),
      });
      if (this.map.speed !== undefined) {
        // HomeKit's speed is a percentage; the fan has a few fixed speeds. The
        // slider moves freely and then settles on the nearest real speed.
        const steps = Math.max(1, Number(this.map.speedMax) || 6);
        this.bind(fan, Characteristic.RotationSpeed, this.map.speed, 'speed', {
          toHome: (value) => clamp(Math.round((Number(value) / steps) * 100), 0, 100),
          // HomeKit sends 0 just before switching the fan off; keep the last speed then.
          toFan: (value) => (value <= 0 ? undefined : clamp(Math.round((value / 100) * steps), 1, steps)),
          describe: (value) => `${value} of ${steps}`,
        });
      } else if (fan.testCharacteristic(Characteristic.RotationSpeed)) {
        fan.removeCharacteristic(fan.getCharacteristic(Characteristic.RotationSpeed));
      }
      if (this.map.direction !== undefined) {
        // "Forward" is the summer direction: anticlockwise seen from below.
        const { forward, reverse } = this.map;
        const { CLOCKWISE, COUNTER_CLOCKWISE } = Characteristic.RotationDirection;
        this.bind(fan, Characteristic.RotationDirection, this.map.direction, 'direction', {
          toHome: (value) => (value === reverse ? CLOCKWISE : COUNTER_CLOCKWISE),
          toFan: (value) => (value === CLOCKWISE ? reverse : forward),
          describe: (value) => String(value),
        });
      } else if (fan.testCharacteristic(Characteristic.RotationDirection)) {
        fan.removeCharacteristic(fan.getCharacteristic(Characteristic.RotationDirection));
      }
    }

    const light = service(Service.Lightbulb, `${this.name} Light`, this.map.light !== undefined);
    if (light) {
      this.bind(light, Characteristic.On, this.map.light, 'light', {
        toHome: (value) => Boolean(value),
        toFan: (value) => Boolean(value),
        describe: (value) => (value ? 'on' : 'off'),
      });
      if (this.map.brightness !== undefined) {
        const low = Number(this.map.brightnessMin);
        const high = Number(this.map.brightnessMax);
        const span = Math.max(1, high - low);
        this.bind(light, Characteristic.Brightness, this.map.brightness, 'brightness', {
          toHome: (value) => clamp(Math.round(((Number(value) - low) / span) * 99) + 1, 1, 100),
          toFan: (value) => (value <= 0 ? undefined : Math.round(low + ((value - 1) / 99) * span)),
          describe: (value) => String(value),
        });
      } else if (light.testCharacteristic(Characteristic.Brightness)) {
        light.removeCharacteristic(light.getCharacteristic(Characteristic.Brightness));
      }
      if (this.map.colorTemp !== undefined) {
        // HomeKit uses mireds (140 cool .. 500 warm); Tuya's low end is warm unless reversed.
        const low = Number(this.map.colorTempMin);
        const high = Number(this.map.colorTempMax);
        const span = Math.max(1, high - low);
        const reversed = Boolean(this.map.colorTempReversed);
        this.bind(light, Characteristic.ColorTemperature, this.map.colorTemp, 'colour temperature', {
          toHome: (value) => {
            let warmth = 1 - (Number(value) - low) / span;
            if (reversed) warmth = 1 - warmth;
            return clamp(Math.round(140 + warmth * 360), 140, 500);
          },
          toFan: (value) => {
            let warmth = (value - 140) / 360;
            if (reversed) warmth = 1 - warmth;
            return clamp(Math.round(low + (1 - warmth) * span), low, high);
          },
          describe: (value) => String(value),
        });
      } else if (light.testCharacteristic(Characteristic.ColorTemperature)) {
        light.removeCharacteristic(light.getCharacteristic(Characteristic.ColorTemperature));
      }
    }

    this.device.on('connected', () => {
      this.log.info(`"${this.name}" connected at ${this.ip} (protocol ${this.device.version}).`);
      this.reachable = true;
    });
    this.device.on('dps', (changed) => this.push(changed));
    this.device.on('disconnected', (reason) => this.lost(reason));
    this.device.on('unreachable', (reason) => this.lost(reason));
    this.device.start();
  }

  stop() {
    this.device.stop();
  }

  // Ties one HomeKit characteristic to one Tuya data point.
  bind(service, characteristic, dp, label, { toHome, toFan, describe }) {
    const key = String(dp);
    const target = service.getCharacteristic(characteristic);
    target.onGet(() => {
      if (!this.device.connected || this.device.dps[key] === undefined) throw this.noResponse();
      return toHome(this.device.dps[key]);
    });
    target.onSet(async (value) => {
      let wanted = toFan(value);
      if (wanted === undefined) return;
      // Some fans report numbers as text; answer in the same form they use.
      if (typeof this.device.dps[key] === 'string' && typeof wanted === 'number') wanted = String(wanted);
      try {
        await this.device.set({ [key]: wanted });
      } catch (error) {
        this.log.warn(`"${this.name}": couldn't set ${label}: ${error.message}`);
        throw this.noResponse();
      }
      this.log.info(`"${this.name}": ${label} ${describe(wanted)}`);
      // Settle the control on what the fan can actually do (speed 3 of 6 is 50%, not 47%).
      const settled = toHome(wanted);
      if (settled !== value) setImmediate(() => target.updateValue(settled));
    });
    this.bindings.push({ key, target, toHome });
  }

  noResponse() {
    return new this.hap.HapStatusError(this.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
  }

  // Reflects changes made elsewhere (remote control, wall switch) in HomeKit.
  push(changed) {
    for (const { key, target, toHome } of this.bindings) {
      if (changed[key] !== undefined) target.updateValue(toHome(changed[key]));
    }
  }

  // Shows "No Response" in the Home app while the fan can't be reached.
  // Said once in the log, not on every retry: a fan switched off at the wall
  // can stay that way for months.
  lost(reason) {
    if (this.reachable !== false) {
      this.log.warn(`"${this.name}" is not reachable at ${this.ip}: ${reason}. Still trying; nothing more will be logged until it is back.`);
    }
    this.reachable = false;
    for (const { target } of this.bindings) target.updateValue(this.noResponse());
  }

  // The Home app's "Identify" button: flash the light twice.
  async identify() {
    const key = this.map.light;
    if (key === undefined || !this.device.connected) return;
    const original = Boolean(this.device.dps[key]);
    try {
      for (let i = 0; i < 4; i++) {
        await this.device.set({ [key]: i % 2 === 0 ? !original : original });
        await new Promise((resolve) => setTimeout(resolve, 700));
      }
    } catch (error) {
      this.log.warn(`"${this.name}": couldn't flash the light: ${error.message}`);
    }
  }
}

module.exports.PLUGIN_NAME = PLUGIN_NAME;
module.exports.PLATFORM_NAME = PLATFORM_NAME;
