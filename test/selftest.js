'use strict';

// Checks the crypto, the protocol code and the command-line tool.
// Run with `npm test` or `fanctl selftest`.
// Everything stays on this computer: no fan, no cloud, no LAN traffic.

const crypto = require('crypto');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const tls = require('tls');
const frames = require('../lib/frames');
const { TlsPskChannel, prf, pskPremaster, offeredCipherSuites } = require('../lib/tls-psk');
const provisioning = require('../lib/provisioning');
const { TuyaFan, readStatus, probe } = require('../lib/device');
const { TuyaCloud } = require('../lib/cloud');
const dpsMap = require('../lib/dps');
const lan = require('../lib/lan');
const pairing = require('../lib/pairing');
const fanctlFiles = require('../lib/fanctl-files');
const { SimulatedFan, SecureApFan, MockCloud, startPairingWorld } = require('./sim');

const hex = (text) => Buffer.from(text.replace(/\s+/g, ''), 'hex');
const key = '0123456789abcdef';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let failures = 0;
async function check(name, test) {
  let passed = false;
  let note = '';
  try {
    passed = (await test()) === true;
  } catch (error) {
    note = ` (${error.message})`;
  }
  console.log(`${passed ? 'PASS' : 'FAIL'}  ${name}${note}`);
  if (!passed) failures += 1;
}

function dial(port) {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: '127.0.0.1', port }, () => resolve(socket));
    socket.once('error', reject);
  });
}

function once(emitter, event, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no '${event}' within ${timeoutMs} ms`)), timeoutMs);
    emitter.once(event, (...args) => {
      clearTimeout(timer);
      resolve(args.length > 1 ? args : args[0]);
    });
  });
}

/** A port nothing is listening on right now. */
function freePort() {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

/** Runs the fanctl command line in `folder` and collects what it prints. */
function fanctl(folder, args, env = {}) {
  return new Promise((resolve) => {
    const settings = { ...process.env, ...env };
    delete settings.FANCTL_DIR;
    const child = spawn(process.execPath, [path.join(__dirname, '..', 'bin', 'fanctl.js'), '--dir', folder, ...args],
      { env: settings, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.on('data', (chunk) => { out += chunk; });
    child.stderr.on('data', (chunk) => { err += chunk; });
    child.on('close', (code) => resolve({ code, out, err }));
  });
}

async function main() {
  // Published test vectors: these check the code against outside references.
  await check('AES-128-ECB matches FIPS-197', () =>
    frames.ecbEncrypt(hex('000102030405060708090a0b0c0d0e0f'), hex('00112233445566778899aabbccddeeff'), false)
      .equals(hex('69c4e0d86a7b0430d8cdb78070b4c55a')));
  await check('AES-128-GCM matches the NIST reference vector', () => {
    const sealed = frames.gcmSeal(hex('feffe9928665731c6d6a8f9467308308'), hex('cafebabefacedbaddecaf888'),
      hex('d9313225f88406e5a55909c5aff5269a86a7a9531534f7da2e4c303d8a318a721c3c0c95956809532fcf0e2449a6b525b16aedf5aa0de657ba637b39'),
      hex('feedfacedeadbeeffeedfacedeadbeefabaddad2'));
    return sealed.ciphertext.equals(hex('42831ec2217774244b7221b784d0d49ce3aa212f2c02a4e035c17e2329aca12e21d514b25466931c7d8f6a5aac84aa051ba30b396a0aac973d58e091'))
      && sealed.tag.equals(hex('5bc94fbc3221a5db94fae95ae7121a47'));
  });
  await check('AES-128-GCM rejects a tampered message', () => {
    const iv = crypto.randomBytes(12);
    const sealed = frames.gcmSeal(Buffer.from(key), iv, Buffer.from('hello'));
    sealed.ciphertext[0] ^= 1;
    try {
      frames.gcmOpen(Buffer.from(key), iv, sealed.ciphertext, sealed.tag);
      return false;
    } catch (error) {
      return true;
    }
  });
  await check('CRC-32 matches the standard check value', () => frames.crc32(Buffer.from('123456789')) === 0xcbf43926);
  await check('HMAC-SHA256 matches RFC 4231 case 2', () =>
    frames.hmacSha256(Buffer.from('Jefe'), Buffer.from('what do ya want for nothing?')).toString('hex')
      === '5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843');
  await check('TLS 1.2 PRF (P_SHA256) matches the canonical test vector', () =>
    prf(hex('9bbe436ba940f017b17652849a71db35'), 'test label', hex('a0ba9f936cda311827a6f796ffd5198c'), 100).toString('hex')
      === 'e3f229ba727be17b8d122620557cd453c2aab21d07c3d495329b52d4e61edb5a6b301791e90d35c9'
        + 'c9a46b4e14baf9af0fa022f7077def17abfd3797c0564bab4fbc91666e9def9b97fce34f796789ba'
        + 'a48082d122ee42c5a72e5a5110fff70187347b66');
  await check('PSK pre-master secret has the RFC 4279 layout', () =>
    pskPremaster(Buffer.from('123456')).toString('hex') === '00060000000000000006313233343536');

  // Captures from a real Martec Metro DC fan.
  await check('Recovered pairing key decrypts a real fan\'s reply', () => {
    // A 0x14 reply captured from a real Metro DC during pairing.
    const reply = hex('00006699000000000000000000140000002038f8e3be67bf52eae57495ca'
      + '6cd7c051c6a9b35f1462dd88efc2f7636099d53700009966');
    const frame = frames.unpack6699(reply, provisioning.SECURE_AP.payloadKey, { fromDevice: false });
    return frame.cmd === frames.CMD.SECURE_AP_CONFIG && frame.payload.toString('hex') === '009dffff'
      && provisioning.readSecureApReply(reply).accepted === false;
  });
  await check('Cipher suites are read correctly from a real fan\'s ClientHello', () => {
    // The first 64 bytes a real fan sent on TCP 6668 in hotspot mode: a TLS
    // record header (5 bytes), a handshake header (4), then the ClientHello body.
    const capture = hex('16030300500100004c0303d4c1500b71ebbec43cf60232753385abf371244c81098783846f9fd761b65cbd00000800a800aec03700ff0100001b000a00040002');
    const suites = offeredCipherSuites(capture.subarray(9));
    return JSON.stringify(suites) === JSON.stringify([0x00a8, 0x00ae, 0xc037, 0x00ff]);
  });

  // Round trips: these check the code against itself.
  await check('55AA frame round trip (CRC)', () => {
    const frame = frames.unpack55AA(frames.pack55AA(7, 8, Buffer.from([1, 2, 3]), { retcode: 0 }));
    return frame.seq === 7 && frame.cmd === 8 && frame.retcode === 0 && frame.payload.equals(Buffer.from([1, 2, 3]));
  });
  await check('55AA frame rejects a wrong HMAC key', () => {
    const raw = frames.pack55AA(1, 8, Buffer.from([9]), { hmacKey: Buffer.from(key) });
    try {
      frames.unpack55AA(raw, { hmacKey: Buffer.from('fedcba9876543210') });
      return false;
    } catch (error) {
      return true;
    }
  });
  await check('6699 frame round trip', () => {
    const raw = frames.pack6699(3, 16, Buffer.from('{}'), Buffer.from(key), { retcode: 0 });
    const frame = frames.unpack6699(raw, Buffer.from(key));
    return frame.seq === 3 && frame.cmd === 16 && frame.retcode === 0 && frame.payload.toString() === '{}';
  });
  await check('Stream splitting copes with noise and partial frames', () => {
    const a = frames.pack55AA(1, 9, Buffer.alloc(0));
    const b = frames.pack6699(2, 9, Buffer.from([1]), Buffer.from(key));
    const [found, rest] = frames.splitFrames(Buffer.concat([Buffer.from([0xde, 0xad]), a, b, a.subarray(0, 10)]));
    return found.length === 2 && found[0].equals(a) && found[1].equals(b) && rest.equals(a.subarray(0, 10));
  });
  await check('LAN announcement decodes (3.3/3.4 form)', () => {
    const body = Buffer.from(JSON.stringify({ gwId: 'abc', ip: '192.168.0.9', productKey: 'pk', version: '3.4' }));
    const raw = frames.pack55AA(0, 0x13, frames.ecbEncrypt(provisioning.DISCOVERY_KEY, body), { retcode: 0 });
    const beacon = provisioning.decodeBeacon(raw, '1.2.3.4');
    return beacon.deviceId === 'abc' && beacon.ip === '192.168.0.9' && beacon.version === '3.4';
  });
  await check('LAN announcement decodes (3.5 form)', () => {
    const body = Buffer.from(JSON.stringify({ gwId: 'xyz', ip: '192.168.0.8', productKey: 'pk', version: '3.5' }));
    const raw = frames.pack6699(0, 0x13, body, provisioning.DISCOVERY_KEY, { retcode: 0 });
    return provisioning.decodeBeacon(raw, '1.2.3.4').version === '3.5';
  });
  await check('Wi-Fi details frame has the layout the fan expects', () => {
    const raw = provisioning.secureApConfigFrame('home iot', 'p"a\\ss', 'EUabcdef0123', { iv: Buffer.alloc(12, 7) });
    const frame = frames.unpack6699(raw, provisioning.SECURE_AP.payloadKey, { fromDevice: false });
    return raw.subarray(0, 18).toString('hex') === `00006699${'0000'}${'00000000'}${'00000014'}${(12 + frame.payload.length + 16).toString(16).padStart(8, '0')}`
      && raw.subarray(18, 30).equals(Buffer.alloc(12, 7))
      && frame.payload.toString() === '{"ssid":"home iot","passwd":"p\\"a\\\\ss","token":"EUabcdef0123"}';
  });
  await check('Wi-Fi details that are too long are refused before sending', () => {
    try {
      provisioning.secureApConfigFrame('x'.repeat(200), 'y'.repeat(60), 'token');
      return false;
    } catch (error) {
      return /at most 256/.test(error.message);
    }
  });

  // TLS 1.2 PSK pairing.
  await check('TLS-PSK handshake + Wi-Fi details against the simulated hotspot fan', async () => {
    const fan = new SecureApFan();
    await fan.start();
    const result = await provisioning.sendSecureApConfig({ host: '127.0.0.1', port: fan.port, ssid: 'home iot', password: 's3cret', token: 'abcdef0123456789' });
    await fan.stop();
    return result.delivered && result.reply.accepted && result.reply.fields.reqType === 'netcfg_stat_rpt'
      && fan.received.ssid === 'home iot' && fan.received.passwd === 's3cret' && fan.received.token === 'abcdef0123456789';
  });
  await check('TLS-PSK handshake refuses a wrong PSK', async () => {
    const fan = new SecureApFan({ psk: Buffer.from('999999') });
    await fan.start();
    const channel = new TlsPskChannel(await dial(fan.port), provisioning.SECURE_AP.psk);
    let refused = false;
    try {
      await channel.handshakeAsServer(3000);
    } catch (error) {
      refused = true;
    }
    channel.close();
    await fan.stop();
    return refused && fan.received === null;
  });
  await check("Our TLS server role interoperates with OpenSSL's TLS client (Node's tls)", async () => {
    // As in real pairing: "the fan" accepts the TCP connection and is the TLS
    // client; here that client is OpenSSL rather than this plugin's own code.
    const got = {};
    const server = net.createServer((raw) => {
      const client = tls.connect({
        socket: raw,
        ciphers: 'PSK-AES128-CBC-SHA256',
        minVersion: 'TLSv1.2',
        maxVersion: 'TLSv1.2',
        checkServerIdentity: () => undefined,
        pskCallback: () => ({ psk: provisioning.SECURE_AP.psk, identity: provisioning.SECURE_AP.identity }),
        // Our ServerHello carries no extensions (that is what a real fan was
        // paired with), so OpenSSL 3 has to be told that a server without the
        // renegotiation extension is acceptable.
        secureOptions: crypto.constants.SSL_OP_LEGACY_SERVER_CONNECT,
      });
      client.on('error', (error) => { got.error = error; });
      client.on('secureConnect', () => { got.cipher = client.getCipher().name; got.protocol = client.getProtocol(); });
      client.on('data', (data) => {
        got.fromUs = data.toString();
        client.write('pong from openssl');
      });
    });
    const port = await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
    const channel = new TlsPskChannel(await dial(port), provisioning.SECURE_AP.psk);
    await channel.handshakeAsServer(4000);
    channel.send(Buffer.from('ping from martec'));
    const answer = (await channel.receive(4000)).toString();
    channel.close();
    server.close();
    if (got.error) throw got.error;
    return got.fromUs === 'ping from martec' && answer === 'pong from openssl'
      && got.cipher === 'PSK-AES128-CBC-SHA256' && got.protocol === 'TLSv1.2';
  });
  await check("Our TLS client role (the simulated fan) interoperates with OpenSSL's TLS server", async () => {
    const got = {};
    const server = net.createServer(async (raw) => {
      const channel = new TlsPskChannel(raw, provisioning.SECURE_AP.psk, provisioning.SECURE_AP.identity);
      try {
        await channel.handshakeAsClient(4000);
        channel.send(Buffer.from('hello from the fan side'));
        got.answer = (await channel.receive(4000)).toString();
      } catch (error) {
        got.error = error;
      }
      got.done = true;
    });
    const port = await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
    const raw = await dial(port);
    const secure = new tls.TLSSocket(raw, {
      isServer: true,
      secureContext: tls.createSecureContext({ ciphers: 'PSK-AES128-CBC-SHA256', minVersion: 'TLSv1.2', maxVersion: 'TLSv1.2' }),
      pskCallback: (socket, identity) => {
        got.identity = identity;
        return provisioning.SECURE_AP.psk;
      },
    });
    secure.on('error', (error) => { got.tlsError = error; });
    secure.on('data', (data) => {
      got.fromFan = data.toString();
      secure.write('hello from openssl');
    });
    for (let i = 0; i < 80 && !got.done; i++) await sleep(50);
    secure.destroy();
    server.close();
    if (got.error) throw got.error;
    if (got.tlsError) throw got.tlsError;
    return got.identity === 'psk_identity' && got.fromFan === 'hello from the fan side' && got.answer === 'hello from openssl';
  });

  // LAN control against the simulated fan.
  for (const version of ['3.3', '3.4', '3.5']) {
    await check(`Protocol ${version}: status, set and push against the simulated fan`, async () => {
      const sim = new SimulatedFan({ version, key, dps: { 1: false, 3: 2, 8: 'forward' } });
      const port = await sim.start();
      const fan = new TuyaFan({ id: 'simulated', key, ip: '127.0.0.1', version, port });
      fan.start();
      const before = { ...(await once(fan, 'dps')) };
      await fan.set({ 1: true, 3: 5 });
      await sleep(50);
      const afterSet = { ...fan.dps };
      const pushed = once(fan, 'dps');
      sim.change({ 8: 'reverse' });
      const push = await pushed;
      fan.stop();
      await sim.stop();
      return before['1'] === false && before['3'] === 2
        && afterSet['1'] === true && afterSet['3'] === 5 && afterSet['8'] === 'forward'
        && push['8'] === 'reverse' && sim.dps[1] === true && sim.dps[3] === 5;
    });
  }
  await check('Protocol 3.4: a wrong local key is refused', async () => {
    const sim = new SimulatedFan({ version: '3.4', key });
    const port = await sim.start();
    let reason = null;
    try {
      await readStatus({ id: 'simulated', key: 'fedcba9876543210', ip: '127.0.0.1', version: '3.4', port, timeoutMs: 3000 });
    } catch (error) {
      reason = error;
    }
    await sim.stop();
    return reason !== null && reason.kind === 'handshake';
  });
  await check('A key that does not fit is reported as that, whichever versions are tried', async () => {
    const fan = new SimulatedFan({ version: '3.5', key: 'rightKey01234567' });
    const port = await fan.start();
    try {
      await probe({ id: 'x', key: 'wrongKey01234567', ip: '127.0.0.1', port });
      return false;
    } catch (error) {
      return error.kind === 'handshake';
    } finally {
      await fan.stop();
    }
  });
  await check('The protocol version is worked out by trying each', async () => {
    const sim = new SimulatedFan({ version: '3.4', key });
    const port = await sim.start();
    const result = await probe({ id: 'simulated', key, ip: '127.0.0.1', port });
    await sim.stop();
    return result.version === '3.4' && result.dps['3'] === 1;
  });
  await check('Writes made together go out as one command', async () => {
    const sim = new SimulatedFan({ version: '3.5', key });
    const port = await sim.start();
    const fan = new TuyaFan({ id: 'simulated', key, ip: '127.0.0.1', version: '3.5', port });
    fan.start();
    await once(fan, 'dps');
    // What HomeKit does when a slider is dragged from off: power, then a run of speeds.
    await Promise.all([fan.set({ 1: true }), fan.set({ 3: 2 }), fan.set({ 3: 3 }), fan.set({ 3: 4 }), fan.set({ 15: true, 16: 60 })]);
    const first = sim.commands;
    await Promise.all([fan.set({ 3: 5 }), fan.set({ 3: 6 })]);
    fan.stop();
    await sim.stop();
    return first === 1 && sim.commands === 2 && sim.dps[1] === true && sim.dps[3] === 6 && sim.dps[16] === 60;
  });
  await check('A fan that goes away is noticed, and found again when it returns', async () => {
    const sim = new SimulatedFan({ version: '3.5', key });
    const port = await sim.start();
    const fan = new TuyaFan({ id: 'simulated', key, ip: '127.0.0.1', version: '3.5', port });
    fan.retryMinMs = 100;
    fan.retryDelay = 100;
    fan.start();
    await once(fan, 'dps');
    const lost = once(fan, 'disconnected');
    await sim.stop();
    await lost;
    let refused = false;
    try {
      await fan.set({ 1: true });
    } catch (error) {
      refused = true;
    }
    const back = new SimulatedFan({ version: '3.5', key, dps: { 1: true } });
    await back.start(port);
    const dps = await once(fan, 'dps', 6000);
    fan.stop();
    await back.stop();
    return refused && dps['1'] === true;
  });

  // Finding fans and mapping their data points.
  await check('Network ranges expand as written', () => {
    const whole = lan.expandNetwork('192.168.1.0/24');
    let tooBig = false;
    try {
      lan.expandNetwork('192.168.0.0/16');
    } catch (error) {
      tooBig = true;
    }
    return whole.length === 254 && whole[0] === '192.168.1.1' && whole[253] === '192.168.1.254'
      && JSON.stringify(lan.expandNetwork('192.168.1.50')) === '["192.168.1.50"]'
      && lan.expandNetwork('192.168.1.20-192.168.1.22').length === 3
      && lan.networkOf('192.168.0.235', '255.255.255.0') === '192.168.0.0/24'
      && lan.networkOf('172.16.9.7', '255.255.0.0') === '172.16.9.0/24'
      && tooBig;
  });
  await check('A fan is matched to its address by proving its key, whatever order the keys are tried in', async () => {
    const sim = new SimulatedFan({ version: '3.5', key });
    const port = await sim.start();
    const result = await lan.findFans({
      fans: [{ id: 'other', key: 'fedcba9876543210' }, { id: 'simulated', key }],
      networks: ['127.0.0.1'],
      port,
    });
    await sim.stop();
    return result.found.simulated && result.found.simulated.ip === '127.0.0.1' && result.found.simulated.version === '3.5'
      && result.found.other === undefined && result.strangers.length === 0;
  });
  await check("Tuya's model of the Metro DC maps to the built-in data points", () => {
    const described = dpsMap.describeModel(MockCloud.model().services[0].properties.map((property) => ({
      id: String(property.abilityId), code: property.code,
      min: property.typeSpec.min ?? null, max: property.typeSpec.max ?? null, options: property.typeSpec.range || [],
    })));
    const mapped = dpsMap.mapFromModel(described);
    return JSON.stringify(mapped, Object.keys(mapped).sort()) === JSON.stringify(dpsMap.MARTEC_METRO_DC, Object.keys(dpsMap.MARTEC_METRO_DC).sort())
      && dpsMap.resolve(undefined).speed === '3' && dpsMap.resolve({ power: 20 }).speed === undefined && dpsMap.resolve({ power: 20 }).power === '20';
  });

  // The cloud client and the whole pairing job, against the stand-ins.
  await check('Cloud requests are signed the way the cloud checks them', async () => {
    const cloud = new MockCloud();
    await cloud.start();
    cloud.addDevice({ id: 'bfold', uuid: 'same-module', online: false, activeTime: 100 });
    cloud.addDevice({ id: 'bfnew', uuid: 'same-module', online: true, activeTime: 200 });
    cloud.addDevice({ id: 'dimmer', category: 'tgq', name: 'DimEzy' });
    const settings = { endpoint: cloud.endpoint, accessId: cloud.accessId, accessSecret: cloud.accessSecret };
    const checked = await pairing.checkCloud(settings);
    const listed = await pairing.listCloudFans(settings);
    let wrongSecret = null;
    try {
      await new TuyaCloud({ ...settings, accessSecret: 'nope' }).authenticate();
    } catch (error) {
      wrongSecret = error;
    }
    await cloud.stop();
    return checked.region === 'EU' && checked.tokenMinutes === 5
      && listed.fans.length === 1 && listed.fans[0].fan.id === 'bfnew' && listed.fans[0].fan.dps.speedMax === 6
      && listed.superseded.length === 1 && listed.superseded[0].id === 'bfold'
      && JSON.stringify(listed.skipped) === '["DimEzy"]'
      && wrongSecret !== null && wrongSecret.code === 1004 && Boolean(wrongSecret.hint);
  });
  await check('Pairing runs end to end: token, hotspot, activation, key, address', async () => {
    const world = await startPairingWorld();
    const seen = [];
    const state = await pairing.runPairing({
      name: 'Bedroom Fan',
      ssid: 'home iot',
      password: 'correct horse',
      cloud: { endpoint: world.cloud.endpoint, accessId: world.cloud.accessId, accessSecret: world.cloud.accessSecret },
      apAddress: `127.0.0.1:${world.hotspot.port}`,
      networks: ['127.0.0.1'],
      networksOnly: true,
      get lanPort() { return world.lanFan.port; },
      timings: { pollMs: 100, locatePauseMs: 200 },
    }, { report: (snapshot) => seen.push(snapshot.steps.map((step) => step.state[0]).join('')) });
    await world.stop();
    const fan = state.fans[0] || {};
    if (state.status !== 'done') throw new Error(`${state.status}: ${state.error && state.error.message}`);
    return world.hotspot.received.ssid === 'home iot' && world.hotspot.received.passwd === 'correct horse'
      && world.hotspot.received.token.startsWith('EU')
      && fan.name === 'Bedroom Fan' && fan.id === world.deviceId && fan.key === world.localKey
      && fan.ip === '127.0.0.1' && fan.version === '3.5' && fan.uuid === `uuid-${world.deviceId}`
      && state.steps.every((step) => step.state === 'done')
      && seen.includes('dapppp') && !JSON.stringify(state).includes('correct horse')
      && !JSON.stringify(state).includes(world.cloud.accessSecret);
  });
  await check('Pairing says so when the fan never activates, and names what to check', async () => {
    const world = await startPairingWorld({ activateAfterMs: 60000 });
    const state = await pairing.runPairing({
      name: 'Bedroom Fan', ssid: 'home iot', password: 'wrong',
      cloud: { endpoint: world.cloud.endpoint, accessId: world.cloud.accessId, accessSecret: world.cloud.accessSecret },
      apAddress: `127.0.0.1:${world.hotspot.port}`,
      networksOnly: true,
      timings: { pollMs: 50, activateMs: 400 },
    });
    await world.stop();
    const failed = state.steps.find((step) => step.key === 'activate');
    return state.status === 'failed' && failed.state === 'failed' && /did not activate/.test(state.error.message)
      && /password/.test(state.error.hint) && state.fans.length === 0;
  });
  await check('Pairing can be cancelled while it waits', async () => {
    const world = await startPairingWorld();
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 300);
    const state = await pairing.runPairing({
      name: 'Bedroom Fan', ssid: 'home iot', password: 'x',
      cloud: { endpoint: world.cloud.endpoint, accessId: world.cloud.accessId, accessSecret: world.cloud.accessSecret },
      // Nothing is listening here, so the job waits at "join" until cancelled.
      apAddress: '127.0.0.1:1',
      networksOnly: true,
    }, { signal: controller.signal });
    await world.stop();
    return state.status === 'cancelled' && world.hotspot.received === null;
  });

  // The command-line tool and its two files.
  await check('fan.ini is read the way it always was: comments, quotes, blanks', () => {
    const settings = fanctlFiles.settingsFromIni(fanctlFiles.parseIni([
      '# a comment', '[tuya]', 'access_id = abc', 'access_secret=s3cret', 'endpoint = https://openapi.tuyaeu.com',
      'schema =', '; another comment', '', '[wifi]', 'ssid = "  spaced out "', 'password = pass=word', '',
      '[lan]', 'networks = 192.168.1.0/24, 192.168.2.20-192.168.2.40',
    ].join('\r\n')));
    const blank = fanctlFiles.settingsFromIni(fanctlFiles.parseIni('[tuya]\naccess_id =\naccess_secret =\n[wifi]\nssid =\n'));
    return settings.cloud.accessId === 'abc' && settings.cloud.accessSecret === 's3cret' && settings.cloud.schema === ''
      && settings.cloud.countryCode === '61' && settings.wifi.ssid === '  spaced out ' && settings.wifi.password === 'pass=word'
      && JSON.stringify(settings.networks) === '["192.168.1.0/24","192.168.2.20-192.168.2.40"]'
      && blank.cloud === null && blank.wifi === null && blank.networks.length === 0;
  });
  await check('devices.json in its original layout loads, and saves back owner-only with nothing lost', () => {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'fanctl-test-'));
    const file = path.join(folder, 'devices.json');
    // The layout the first version of fanctl wrote: sorted keys, " : " between key and value.
    fs.writeFileSync(file, `[
  {
    "category" : "fsd",
    "dataPoints" : {
      "1" : "switch",
      "3" : "fan_speed"
    },
    "id" : "bf0000000000000000aaaa",
    "ip" : "192.168.1.50",
    "localKey" : "0123456789abcdef",
    "name" : "fan-2",
    "productID" : "lb9da3os0ihifq7u",
    "productName" : "Ceiling Fan Light",
    "ranges" : {
      "3" : [
        1,
        6
      ]
    },
    "version" : "3.5"
  },
  {
    "id" : "bf0000000000000000bbbb",
    "localKey" : "fedcba9876543210",
    "name" : "fan"
  }
]`, { mode: 0o644 });
    const before = JSON.parse(fs.readFileSync(file, 'utf8'));
    const store = new fanctlFiles.DeviceStore(file);
    const found = store.find('FAN-2');
    let ambiguous = false;
    try { store.find('bf'); } catch (error) { ambiguous = /more than one/.test(error.message); }
    store.save();
    const after = JSON.parse(fs.readFileSync(file, 'utf8'));
    const mode = fs.statSync(file).mode & 0o777;
    const plugin = fanctlFiles.toPluginFan(found);
    fs.rmSync(folder, { recursive: true });
    return found.id === 'bf0000000000000000aaaa' && store.find('fan').id === 'bf0000000000000000bbbb' && ambiguous
      && JSON.stringify(after) === JSON.stringify(before) && mode === 0o600
      && plugin.key === '0123456789abcdef' && plugin.ip === '192.168.1.50' && plugin.dps === undefined
      && JSON.stringify(fanctlFiles.networksOfSaved(store.devices)) === '["192.168.1.0/24"]';
  });
  await check('A fan that is paired again takes over its saved entry: same name and address, new id and key', () => {
    const store = new fanctlFiles.DeviceStore(path.join(os.tmpdir(), 'fanctl-test-none', 'devices.json'));
    const first = store.adopt({ fan: { id: 'bfold', key: 'oldKey0123456789', uuid: 'serial1', ip: '192.168.1.50', version: '3.5' }, info: { product: 'Ceiling Fan Light' } }, { name: 'Bed Room' });
    const other = store.adopt({ fan: { id: 'bfother', key: 'otherKey01234567', uuid: 'serial2', ip: '', version: '3.5' }, info: { cloudName: 'Bed Room' } });
    const again = store.adopt({ fan: { id: 'bfnew', key: 'newKey0123456789', uuid: 'serial1', ip: '', version: '3.5' }, info: {} });
    return first.added && first.device.name === 'bed-room' && other.device.name === 'bed-room-2' && other.device.version === undefined
      && !again.added && again.replacedId === 'bfold' && again.device === first.device && store.devices.length === 2
      && again.device.id === 'bfnew' && again.device.localKey === 'newKey0123456789' && again.device.ip === '192.168.1.50'
      && again.device.name === 'bed-room' && again.device.version === '3.5';
  });
  await check('fanctl pairs, reads, writes and prints the Homebridge config from the command line', async () => {
    const lanPort = await freePort();
    const world = await startPairingWorld({ lanPort });
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'fanctl-test-'));
    fs.writeFileSync(path.join(folder, 'fan.ini'), [
      '[tuya]', `access_id = ${world.cloud.accessId}`, `access_secret = ${world.cloud.accessSecret}`, `endpoint = ${world.cloud.endpoint}`,
      '[wifi]', 'ssid = home iot', 'password = correct horse', '',
    ].join('\n'));
    const env = {
      MARTEC_FAN_AP_ADDRESS: `127.0.0.1:${world.hotspot.port}`, MARTEC_FAN_HOST_NETWORKS: '127.0.0.1',
      MARTEC_FAN_LAN_PORT: String(lanPort), MARTEC_FAN_TIMINGS: '{"pollMs":100,"locatePauseMs":200}',
    };
    const controls = [];
    world.lanFan.on('control', (dps) => controls.push(dps));
    const paired = await fanctl(folder, ['pair', '--name', 'Bed Room'], env);
    const file = path.join(folder, 'devices.json');
    const saved = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : [];
    const mode = fs.existsSync(file) ? fs.statSync(file).mode & 0o777 : 0;
    const status = await fanctl(folder, ['status', 'bed'], env);
    const set = await fanctl(folder, ['set', 'bed-room', '15=true', '16=60', '8=reverse'], env);
    const listed = await fanctl(folder, ['list'], env);
    const config = await fanctl(folder, ['homebridge'], env);
    const refreshed = await fanctl(folder, ['refresh'], env);
    const log = fs.readFileSync(path.join(folder, 'logs', 'fanctl.log'), 'utf8');
    await world.stop();
    fs.rmSync(folder, { recursive: true });
    if (paired.code !== 0) throw new Error(`pair exited ${paired.code}: ${paired.err.trim() || paired.out.trim().split('\n').pop()}`);
    const fan = saved[0] || {};
    const printed = [paired, status, set, listed, refreshed].map((run) => run.out + run.err).join('\n') + log;
    const plugin = JSON.parse(config.out).fans[0];
    return saved.length === 1 && fan.name === 'bed-room' && fan.id === world.deviceId && fan.localKey === world.localKey
      && fan.ip === '127.0.0.1' && fan.port === lanPort && fan.version === '3.5' && fan.uuid === `uuid-${world.deviceId}`
      && fan.dataPoints['3'] === 'fan_speed' && mode === 0o600
      && /Step 6 of 6/.test(paired.out) && /Local control works for 'bed-room'/.test(paired.out)
      && status.code === 0 && /^  3 \(fan_speed\) = 1$/m.test(status.out)
      && set.code === 0 && /Accepted/.test(set.out) && JSON.stringify(controls) === '[{"8":"reverse","15":true,"16":60}]'
      && listed.out.includes('(hidden') && /Updated 'bed-room'/.test(refreshed.out) && /Left alone \(not fans\): DimEzy/.test(refreshed.out)
      && plugin.key === world.localKey && plugin.uuid === fan.uuid && plugin.port === lanPort && plugin.dps === undefined
      && !printed.includes('correct horse') && !printed.includes(world.cloud.accessSecret) && !printed.includes(world.localKey);
  });
  await check("fanctl find clears a saved address that turns out to be another fan's", async () => {
    const fan = new SimulatedFan({ version: '3.4', key: 'presentKey012345', id: 'bfpresent' });
    const port = await fan.start();
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'fanctl-test-'));
    const file = path.join(folder, 'devices.json');
    fs.writeFileSync(file, JSON.stringify([
      { name: 'old', id: 'bfold', localKey: 'staleKey01234567', ip: '127.0.0.1', port, version: '3.5' },
      { name: 'new', id: 'bfpresent', localKey: 'presentKey012345', ip: '127.0.0.1', port },
    ]));
    const run = await fanctl(folder, ['find'], { MARTEC_FAN_HOST_NETWORKS: '127.0.0.1' });
    await fan.stop();
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    fs.rmSync(folder, { recursive: true });
    const [old, found] = [saved.find((entry) => entry.name === 'old'), saved.find((entry) => entry.name === 'new')];
    return run.code === 0 && /old\s+not found; its saved address 127\.0\.0\.1 turned out to be 'new's/.test(run.out)
      && old.ip === undefined && old.port === undefined && old.localKey === 'staleKey01234567'
      && found.ip === '127.0.0.1' && found.port === port && found.version === '3.4';
  });
  await check('fanctl says what to do about a wrong cloud secret, a missing fan.ini and an unknown fan', async () => {
    const cloud = new MockCloud();
    await cloud.start();
    cloud.addDevice({ id: 'bfdimmer00000000000001', name: 'DimEzy', category: 'tgq' });
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'fanctl-test-'));
    const none = await fanctl(folder, ['check']);
    fs.writeFileSync(path.join(folder, 'fan.ini'), `[tuya]\naccess_id = ${cloud.accessId}\naccess_secret = not-the-secret\nendpoint = ${cloud.endpoint}\n`);
    const wrong = await fanctl(folder, ['check']);
    const unknown = await fanctl(folder, ['status', 'attic']);
    await cloud.stop();
    fs.rmSync(folder, { recursive: true });
    return none.code === 1 && /fan\.ini not found/.test(none.err)
      && wrong.code === 1 && /error: Tuya cloud error 1004/.test(wrong.err) && /what to do: .*fan\.ini/.test(wrong.err)
      && !wrong.err.includes('not-the-secret')
      && unknown.code === 1 && /No saved fan matches 'attic'/.test(unknown.err);
  });

  console.log(failures === 0 ? '\nAll self-tests passed.' : `\n${failures} self-test(s) failed.`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
