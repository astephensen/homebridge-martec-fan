'use strict';

// A pretend household for trying the plugin, its settings page and fanctl
// without touching a real fan, the real Tuya cloud or the real network.
// Run with `npm run rig`, then start Homebridge or fanctl with the settings it prints.
//
//   Tuya cloud          http://127.0.0.1:18080   (keys below)
//   "Lounge Fan"        127.0.0.1:16668          already paired; put it in config.json
//   a fan in hotspot    127.0.0.1:16670          what "Pair a new fan" talks to
//   ...once paired      127.0.0.1:6668           its LAN side, which "Find addresses" finds

const { SimulatedFan, SecureApFan, MockCloud } = require('./sim');

const LOUNGE = { id: 'bfsimlounge00000000001', key: 'loungeKey0123456', uuid: 'simuuidlounge001' };
const NEW_KEYS = ['bedroomKey012345', 'studyKey00123456', 'kitchenKey012345'];

async function main() {
  const cloud = new MockCloud();
  await cloud.start(18080);
  cloud.addDevice({ id: 'bfsimdimmer0000000001', name: 'DimEzy', category: 'tgq' });
  cloud.addDevice({ id: LOUNGE.id, uuid: LOUNGE.uuid, localKey: LOUNGE.key, name: 'Lounge', online: false, activeTime: 1768446130 });

  const lounge = new SimulatedFan({ version: '3.5', key: LOUNGE.key, id: LOUNGE.id });
  await lounge.start(16668);
  lounge.on('control', (dps) => console.log(`[Lounge Fan] received ${JSON.stringify(dps)}`));

  const hotspot = new SecureApFan();
  await hotspot.start(16670);
  let paired = 0;
  hotspot.on('config', (config) => {
    const number = paired++;
    const id = `bfsimpaired000000000${number + 1}`;
    const key = NEW_KEYS[number % NEW_KEYS.length];
    console.log(`[hotspot fan] got Wi-Fi details for "${config.ssid}" (password ${config.passwd.length} characters); activating as ${id} in 3 s`);
    setTimeout(async () => {
      const token = [...cloud.pairingTokens.keys()].find((candidate) => config.token.includes(candidate));
      const fan = new SimulatedFan({ version: '3.5', key, id });
      // Only the first one lands on the standard port; a second shows what
      // "paired, but not found on the network" looks like.
      const port = await fan.start(number === 0 ? 6668 : 0);
      fan.on('control', (dps) => console.log(`[paired fan ${number + 1}] received ${JSON.stringify(dps)}`));
      cloud.addDevice({ id, uuid: `simuuidpaired00${number + 1}`, localKey: key, activatedBy: token, name: 'Fan' });
      console.log(`[hotspot fan] activated; its LAN side is on 127.0.0.1:${port}`);
    }, 3000);
  });

  console.log(`The pretend household is up.

Start Homebridge, or run fanctl, with these in the environment so pairing talks
to the stand-ins and nothing sweeps your real network:

  MARTEC_FAN_AP_ADDRESS=127.0.0.1:16670 MARTEC_FAN_HOST_NETWORKS=127.0.0.1

For fanctl, put this in a fan.ini in an empty folder, then run
"node bin/fanctl.js --dir THAT_FOLDER pair":

  [tuya]
  access_id = ${cloud.accessId}
  access_secret = ${cloud.accessSecret}
  endpoint = ${cloud.endpoint}
  [wifi]
  ssid = pretend wifi
  password = pretend password

In the plugin's settings, the Tuya cloud keys are:

  Data center    Other: ${cloud.endpoint}
  Access ID      ${cloud.accessId}
  Access Secret  ${cloud.accessSecret}

A fan that is already paired, for config.json:

  ${JSON.stringify({ name: 'Lounge Fan', id: LOUNGE.id, key: LOUNGE.key, uuid: LOUNGE.uuid, ip: '127.0.0.1', port: 16668, version: '3.5' })}

Press Ctrl-C to stop.`);
}

main().catch((error) => {
  console.error(error.message);
  process.exit(1);
});
