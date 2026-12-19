'use strict';

// Runs one pairing job in the background and records its progress in
// <storage>/martec-fan/pairing.json.
//
// It is started by server.js as a separate, detached process on purpose. The
// settings page's own helper is stopped five seconds after the browser loses
// its connection to Homebridge, and losing that connection is exactly what
// happens when this computer hops onto the fan's Wi-Fi network part-way
// through. This process carries on regardless, and the page picks the result
// up from the file when it is next opened.
//
// The job (cloud keys, Wi-Fi password) arrives on stdin and is never written
// to disk. Only progress and the paired fan end up in the file.

const { runPairing, applyRigSettings } = require('../lib/pairing');
const storage = require('../lib/storage');

const MAX_RUN_MS = 15 * 60 * 1000;

function readStdin() {
  return new Promise((resolve, reject) => {
    const chunks = [];
    process.stdin.on('data', (chunk) => chunks.push(chunk));
    process.stdin.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    process.stdin.on('error', reject);
  });
}

async function main() {
  const job = JSON.parse(await readStdin());
  const file = job.stateFile;
  const controller = new AbortController();
  process.on('SIGTERM', () => controller.abort());
  process.on('SIGINT', () => controller.abort());
  const limit = setTimeout(() => controller.abort(), MAX_RUN_MS);

  const save = (state) => {
    try {
      storage.writePrivate(file, { ...state, jobId: job.jobId, pid: process.pid });
    } catch (error) { /* a full disk must not stop the pairing itself */ }
  };
  applyRigSettings(job);

  await runPairing(job, { report: save, signal: controller.signal });
  clearTimeout(limit);
}

main().then(() => process.exit(0), (error) => {
  console.error(error);
  process.exit(1);
});
