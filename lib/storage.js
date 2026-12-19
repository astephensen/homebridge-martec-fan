'use strict';

// The settings UI's own files, kept beside Homebridge's config:
//   <storage>/martec-fan/setup.json    Tuya cloud keys and Wi-Fi details (for pairing only)
//   <storage>/martec-fan/pairing.json  progress and result of the current pairing run
// Both hold secrets, so they are written owner-only. The plugin itself (index.js)
// reads neither: everything it needs to run is in Homebridge's config.json.

const fs = require('fs');
const path = require('path');

function locate(storagePath) {
  const folder = path.join(storagePath, 'martec-fan');
  return { folder, setup: path.join(folder, 'setup.json'), pairing: path.join(folder, 'pairing.json') };
}

function read(file, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    return fallback;
  }
}

/** Replaces `file` in one step, readable by its owner only. */
function writePrivate(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(temporary, file);
}

function remove(file) {
  try {
    fs.unlinkSync(file);
  } catch (error) { /* already gone */ }
}

module.exports = { locate, read, writePrivate, remove };
