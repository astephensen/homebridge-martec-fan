/* global homebridge */
// The settings page: the list of fans, and the ways to add one (pair it, fetch
// it from Tuya, import it from fanctl) and to find it on the network.
//
// The fans themselves live in Homebridge's config.json. The Tuya cloud keys and
// the Wi-Fi password are kept by the helper (../server.js) on the Homebridge
// computer and are never sent back to this page.
(() => {
  'use strict';

  const root = document.getElementById('mf');

  // MARK: small helpers

  /** Builds an element. Text is always added as text, never as markup. */
  function h(tag, attrs, ...children) {
    const element = document.createElement(tag);
    for (const [key, value] of Object.entries(attrs || {})) {
      if (value === false || value === null || value === undefined) continue;
      if (key === 'class') element.className = value;
      else if (key.startsWith('on')) element.addEventListener(key.slice(2), value);
      else if (['value', 'checked', 'disabled', 'open'].includes(key)) element[key] = value;
      else element.setAttribute(key, value === true ? '' : value);
    }
    for (const child of children.flat(Infinity)) {
      if (child === null || child === undefined || child === false) continue;
      element.append(child instanceof Node ? child : document.createTextNode(String(child)));
    }
    return element;
  }

  /** Replaces what is inside an element; takes the same children as h(). */
  function fill(element, ...children) {
    const nodes = children.flat(Infinity)
      .filter((child) => child !== null && child !== undefined && child !== false)
      .map((child) => (child instanceof Node ? child : document.createTextNode(String(child))));
    element.replaceChildren(...nodes);
    return element;
  }

  const messageOf = (error) => (error && error.message) || String(error);
  const hintOf = (error) => (error && error.hint) || null;

  /** Asks the helper on the Homebridge computer; gives up if nothing comes back. */
  function ask(path, body = {}, timeoutMs = 30000) {
    let timer;
    const timeout = new Promise((resolve, reject) => {
      timer = setTimeout(() => reject({ message: "Homebridge didn't answer.", offline: true }), timeoutMs);
    });
    return Promise.race([homebridge.request(path, body), timeout]).finally(() => clearTimeout(timer));
  }

  const button = (label, onclick, kind = 'outline-secondary', extra = {}) =>
    h('button', { type: 'button', class: `btn btn-sm btn-${kind}`, onclick, ...extra }, label);

  const field = (label, control, help) =>
    h('div', { class: 'mf-field' }, h('label', null, label), control, help ? h('div', { class: 'mf-muted mf-small' }, help) : null);

  const input = (attrs) => h('input', { class: 'form-control form-control-sm', type: 'text', autocomplete: 'off', spellcheck: 'false', ...attrs });

  function callout(kind, ...content) {
    return h('div', { class: `mf-callout ${kind}` }, content.map((part) => (typeof part === 'string' ? h('p', null, part) : part)));
  }

  function failure(error) {
    const hint = hintOf(error);
    return callout('bad', messageOf(error), hint ? h('p', { class: 'mf-small' }, hint) : null);
  }

  const resize = () => {
    if (typeof homebridge.fixScrollHeight === 'function') homebridge.fixScrollHeight();
  };

  // MARK: state

  const state = {
    config: null,       // this plugin's block of config.json
    server: null,       // what the helper reported: saved setup, this computer's networks
    status: new Map(),  // fan id -> how the last check of it went
    panel: null,
    pairing: null,      // the pairing run in progress, or the last one
    unsaved: false,
    formShown: false,
  };
  let pairingOffline = false;
  let pairingTimer = null;
  let tokenSeenAt = 0;
  let logOpen = false;

  const fans = () => state.config.fans;
  const defaults = () => state.server.defaults.dps;

  /** Hands the config to the Homebridge UI; `save` also writes config.json. */
  async function pushConfig({ save = false } = {}) {
    await homebridge.updatePluginConfig([state.config]);
    if (save) {
      await homebridge.savePluginConfig();
      state.unsaved = false;
    } else {
      state.unsaved = true;
    }
    renderNotice();
  }

  let pushTimer = null;
  function changed() {
    clearTimeout(pushTimer);
    pushTimer = setTimeout(() => pushConfig().catch((error) => homebridge.toast.error(messageOf(error))), 150);
  }

  /** What the helper needs to talk to a fan. */
  const wire = (fan) => ({ id: fan.id, key: fan.key, ip: fan.ip, version: fan.version, port: fan.port, dps: fan.dps, name: fan.name });

  function isDefaultMap(dps) {
    const standard = defaults();
    const keys = Object.keys(dps || {});
    return keys.length > 0 && keys.every((key) => String(dps[key]) === String(standard[key]));
  }

  /** Whether a fan names data points of its own (otherwise it is treated as a Metro DC). */
  const CONTROLS = ['power', 'speed', 'direction', 'light', 'brightness', 'colorTemp'];
  const hasOwnMap = (fan) => Boolean(fan.dps) && CONTROLS.some((control) => fan.dps[control] !== undefined && fan.dps[control] !== '');

  const sameFan = (a, b) => Boolean((a.uuid && a.uuid === b.uuid) || a.id === b.id);

  /** How a fan from elsewhere relates to the ones already listed. */
  function relation(incoming) {
    const existing = fans().find((fan) => sameFan(incoming, fan));
    if (!existing) return { kind: 'new' };
    const changes = [];
    if (existing.id !== incoming.id) changes.push('new device ID');
    if (existing.key !== incoming.key) changes.push('new local key');
    return { kind: changes.length ? 'update' : 'same', existing, changes };
  }

  /** Adds a fan, or brings the matching one up to date. Names and addresses already set are kept. */
  function mergeFan(incoming) {
    const existing = fans().find((fan) => sameFan(incoming, fan));
    if (!existing) {
      const fan = { name: uniqueName(incoming.name || 'Ceiling Fan'), id: incoming.id, key: incoming.key, ip: incoming.ip || '', version: incoming.version || '3.5' };
      if (incoming.uuid) fan.uuid = incoming.uuid;
      if (incoming.dps && !isDefaultMap(incoming.dps)) fan.dps = incoming.dps;
      fans().push(fan);
      return 'added';
    }
    let touched = false;
    const rekeyed = existing.key !== incoming.key || existing.id !== incoming.id;
    for (const key of ['id', 'key', 'uuid']) {
      if (incoming[key] && existing[key] !== incoming[key]) {
        existing[key] = incoming[key];
        touched = true;
      }
    }
    // An address or version is only taken over when it comes with one (it was proved on the network).
    if (incoming.ip && (existing.ip !== incoming.ip || existing.version !== incoming.version)) {
      existing.ip = incoming.ip;
      existing.version = incoming.version || existing.version;
      touched = true;
    }
    if (rekeyed) state.status.delete(existing.id);
    return touched ? 'updated' : 'same';
  }

  function uniqueName(wanted) {
    const taken = new Set(fans().map((fan) => fan.name));
    if (!taken.has(wanted)) return wanted;
    for (let n = 2; ; n++) if (!taken.has(`${wanted} ${n}`)) return `${wanted} ${n}`;
  }

  // MARK: page skeleton

  const els = {
    notice: h('div'),
    list: h('div'),
    actions: h('div', { class: 'mf-actions' }),
    panel: h('div'),
    foot: h('div', { class: 'mf-foot' }),
  };

  function build() {
    fill(root,
      els.notice,
      h('div', { class: 'mf-head' },
        h('h5', null, 'Fans'),
        button('Check again', () => checkAll(), 'outline-secondary', { title: 'Try each fan on the network again' })),
      els.list, els.actions, els.panel, els.foot);
    renderNotice();
    renderFans();
    renderActions();
    renderFoot();
  }

  function renderNotice() {
    fill(els.notice);
    if (state.unsaved) {
      els.notice.append(callout('warn', 'Not saved yet. Press Save below to keep these changes; Homebridge then needs a restart to pick them up.'));
    }
    resize();
  }

  function renderFoot() {
    fill(els.foot,
      h('button', {
        type: 'button',
        class: 'btn btn-link btn-sm p-0',
        onclick: () => {
          state.formShown = !state.formShown;
          if (state.formShown) homebridge.showSchemaForm();
          else homebridge.hideSchemaForm();
          renderFoot();
        },
      }, state.formShown ? 'Hide the full settings form' : 'Show every setting as a form (data points, port)'),
      h('div', { class: 'mf-muted', style: 'margin-top:6px' },
        'Day-to-day control goes straight to the fans over your network. Tuya is only contacted when you pair a fan or fetch keys here.'));
  }

  const PANELS = [
    ['pair', 'Pair a new fan'],
    ['fetch', 'Fetch from Tuya'],
    ['find', 'Find addresses'],
    ['import', 'Import from fanctl'],
    ['cloud', 'Tuya cloud keys'],
  ];

  function renderActions() {
    fill(els.actions, PANELS.map(([key, label]) => h('button', {
      type: 'button',
      class: `btn btn-sm ${key === 'pair' ? 'btn-primary' : 'btn-outline-secondary'}${state.panel === key ? ' active' : ''}`,
      disabled: key === 'find' && fans().length === 0,
      onclick: () => openPanel(state.panel === key ? null : key),
    }, label)));
  }

  function openPanel(key, options = {}) {
    state.panel = key;
    renderActions();
    fill(els.panel);
    if (key) {
      const make = { pair: pairPanel, fetch: fetchPanel, find: findPanel, import: importPanel, cloud: cloudPanel }[key];
      els.panel.append(h('div', { class: 'mf-panel' }, make(options)));
    }
    resize();
  }

  // MARK: the list of fans

  const statusLines = new Map();

  function renderFans() {
    statusLines.clear();
    fill(els.list);
    if (fans().length === 0) {
      els.list.append(h('div', { class: 'mf-empty' },
        h('strong', null, 'No fans yet. '), 'Pair a new one, or bring in fans that are already paired.'));
    }
    for (const fan of fans()) els.list.append(fanCard(fan));
    renderActions();
    resize();
  }

  function fanCard(fan) {
    const line = h('div', { class: 'mf-status' });
    statusLines.set(fan, line);
    const buttons = h('div', { class: 'mf-fan-buttons' });
    const normalButtons = () => fill(buttons,
      button('Flash light', async (event) => {
        event.target.disabled = true;
        try {
          await ask('/fan/blink', { fan: wire(fan) }, 20000);
        } catch (error) {
          homebridge.toast.error(messageOf(error), fan.name);
        }
        event.target.disabled = false;
      }, 'outline-secondary', { title: "Flashes this fan's light twice, to tell which fan it is", disabled: !fan.ip }),
      button('Remove', () => fill(buttons,
        button('Remove it', () => {
          state.config.fans = fans().filter((other) => other !== fan);
          state.status.delete(fan.id);
          renderFans();
          changed();
        }, 'danger'),
        button('Keep', normalButtons)), 'outline-danger'));
    normalButtons();

    const card = h('div', { class: 'mf-fan' },
      h('div', { class: 'mf-fan-top' },
        field('Name', input({
          value: fan.name || '',
          onchange: (event) => {
            fan.name = event.target.value.trim() || 'Ceiling Fan';
            event.target.value = fan.name;
            changed();
          },
        })),
        field('Address', input({
          value: fan.ip || '',
          placeholder: 'not known yet',
          inputmode: 'decimal',
          onchange: (event) => {
            fan.ip = event.target.value.trim();
            changed();
            checkFan(fan);
          },
        })),
        buttons),
      line,
      h('details', null,
        h('summary', null, 'Details'),
        h('dl', { class: 'mf-facts' },
          h('dt', null, 'Device ID'), h('dd', null, h('code', null, fan.id)),
          fan.uuid ? [h('dt', null, 'Module serial'), h('dd', null, h('code', null, fan.uuid))] : null,
          h('dt', null, 'Local key'), h('dd', null, fan.key ? `saved (${fan.key.length} characters)` : 'missing'),
          h('dt', null, 'Protocol'), h('dd', null, fan.version || '3.5'),
          h('dt', null, 'Data points'), h('dd', null, hasOwnMap(fan) ? 'its own (see the full settings form)' : 'Martec Metro DC'))));
    paintStatus(fan);
    return card;
  }

  function describeState(fan, dps) {
    const map = hasOwnMap(fan) ? fan.dps : defaults();
    const parts = [];
    if (map.power !== undefined && dps[map.power] !== undefined) {
      const on = dps[map.power] === true;
      const speed = map.speed !== undefined ? dps[map.speed] : undefined;
      parts.push(on ? `fan on${speed !== undefined ? `, speed ${speed}` : ''}` : 'fan off');
    }
    if (map.light !== undefined && dps[map.light] !== undefined) parts.push(dps[map.light] === true ? 'light on' : 'light off');
    return parts.join(', ');
  }

  function paintStatus(fan) {
    const line = statusLines.get(fan);
    if (!line) return;
    const status = state.status.get(fan.id) || { state: fan.ip ? 'checking' : 'none' };
    let dot = '';
    let words;
    if (status.state === 'checking') {
      dot = 'busy';
      words = 'Checking…';
    } else if (status.state === 'ok') {
      dot = 'ok';
      const now = describeState(fan, status.dps || {});
      words = `Reachable (protocol ${status.version})${now ? `: ${now}` : ''}`;
    } else if (status.state === 'none') {
      words = 'No address yet. Use "Find addresses", or type it in.';
    } else if (status.kind === 'handshake') {
      dot = 'down';
      words = `Something answers at ${fan.ip}, but not with this fan's key. Either the address belongs to another device, or the fan has been paired again since ("Fetch from Tuya" gets its new key).`;
    } else {
      dot = 'down';
      words = `Not reachable at ${fan.ip}: ${status.reason || 'no answer'}.`;
    }
    fill(line, h('span', { class: `mf-dot ${dot}` }), h('span', null, words));
    resize();
  }

  async function checkFan(fan) {
    if (!fan.ip) {
      state.status.set(fan.id, { state: 'none' });
      return paintStatus(fan);
    }
    state.status.set(fan.id, { state: 'checking' });
    paintStatus(fan);
    let status;
    try {
      const result = await ask('/fan/status', { fan: wire(fan) }, 25000);
      status = result.reachable ? { state: 'ok', ...result } : { state: 'down', ...result };
      if (result.reachable && result.version !== fan.version) {
        fan.version = result.version;
        changed();
      }
    } catch (error) {
      status = { state: 'down', reason: messageOf(error) };
    }
    state.status.set(fan.id, status);
    paintStatus(fan);
  }

  const checkAll = () => Promise.all(fans().map(checkFan));

  // MARK: Tuya cloud keys

  /** The keys form. `onReady` is called once keys are saved and Tuya accepts them. */
  function cloudForm({ onReady, intro } = {}) {
    const cloud = state.server.setup.cloud;
    const known = state.server.endpoints.some((entry) => entry.url === cloud.endpoint);
    const other = input({ value: known ? '' : cloud.endpoint, placeholder: 'https://openapi…' });
    const otherField = field('Address of the data center', other);
    otherField.style.display = known ? 'none' : '';
    const center = h('select', {
      class: 'form-select form-select-sm form-control form-control-sm',
      onchange: () => {
        otherField.style.display = center.value === 'other' ? '' : 'none';
        resize();
      },
    },
    state.server.endpoints.map((entry) => h('option', { value: entry.url }, entry.name)),
    h('option', { value: 'other' }, 'Other…'));
    center.value = known ? cloud.endpoint : 'other';
    const accessId = input({ value: cloud.accessId });
    const secret = input({ type: 'password', autocomplete: 'new-password', placeholder: cloud.hasSecret ? 'Saved. Leave empty to keep it.' : '' });
    const schema = input({ value: cloud.schema });
    const uid = input({ value: cloud.uid });
    const country = input({ value: cloud.countryCode });
    const zone = input({ value: cloud.timeZone });
    const result = h('div');

    const save = async (event) => {
      event.target.disabled = true;
      fill(result, h('p', { class: 'mf-muted' }, 'Checking with Tuya…'));
      try {
        state.server.setup = await ask('/setup/save', {
          cloud: {
            endpoint: center.value === 'other' ? other.value.trim() : center.value,
            accessId: accessId.value, accessSecret: secret.value,
            schema: schema.value, uid: uid.value, countryCode: country.value, timeZone: zone.value,
          },
        });
        const check = await ask('/cloud/check', {}, 45000);
        fill(result, callout('good',
          `These keys work. New fans will be registered to ${check.user} (uid ending ${check.uidEnding}); pairing tokens last ${check.tokenMinutes} minutes.`));
        secret.value = '';
        secret.placeholder = 'Saved. Leave empty to keep it.';
        if (onReady) onReady();
      } catch (error) {
        fill(result, failure(error));
      }
      event.target.disabled = false;
      resize();
    };

    const forget = h('span');
    const offerForget = () => fill(forget, button('Forget saved keys and Wi-Fi details', () => fill(forget,
      button('Forget them', async () => {
        state.server.setup = await ask('/setup/forget');
        openPanel(state.panel);
      }, 'danger'),
      ' ', button('Keep', offerForget)), 'link'));
    offerForget();

    return h('div', null,
      intro ? h('p', null, intro) : null,
      h('p', { class: 'mf-muted mf-small' },
        'From the Tuya developer console (platform.tuya.com): Cloud, your project, Overview. They stay on the Homebridge computer, in ',
        h('code', null, state.server.setup.file), ', readable only by Homebridge, and are not written to config.json.'),
      h('div', { class: 'mf-row' },
        field('Data center', center),
        otherField),
      h('div', { class: 'mf-row' },
        field('Access ID (Client ID)', accessId),
        field('Access Secret (Client Secret)', secret)),
      h('details', null,
        h('summary', null, 'Only if the project has no app account linked to it'),
        h('div', { class: 'mf-row', style: 'margin-top:8px' },
          field('App schema', schema, 'Registers fans to a user under your own app.'),
          field('Tuya user ID (uid)', uid, 'Registers fans to this user instead.')),
        h('div', { class: 'mf-row' },
          field('Country calling code', country),
          field('Time zone', zone))),
      result,
      h('div', { class: 'mf-buttons' },
        button('Save and check', save, 'primary'),
        cloud.hasSecret || state.server.setup.wifi.ssid ? forget : null));
  }

  const cloudPanel = () => h('div', null, h('h6', null, 'Tuya cloud keys'), cloudForm());

  // MARK: pairing

  function pairPanel() {
    if (state.pairing) return pairProgress(state.pairing);
    if (!state.server.setup.cloud.hasSecret) {
      return h('div', null,
        h('h6', null, 'Pair a new fan'),
        cloudForm({
          intro: 'A fan gets its local key from Tuya when it is paired, so pairing needs the keys of your Tuya cloud project. After that, the fan never needs Tuya again.',
          onReady: () => setTimeout(() => openPanel('pair'), 1200),
        }));
    }
    const host = state.server.host;
    const wifi = state.server.setup.wifi;
    const name = input({ value: uniqueName('Ceiling Fan'), placeholder: 'Bedroom Fan' });
    const ssid = input({ value: wifi.ssid, placeholder: 'the 2.4 GHz network for the fan' });
    const password = input({ type: 'password', autocomplete: 'new-password', placeholder: wifi.hasPassword ? 'Saved. Leave empty to use it.' : '' });
    const result = h('div');

    const start = async (event) => {
      if (!ssid.value.trim()) return fill(result, callout('bad', 'Enter the name of the Wi-Fi network the fan should join.'));
      event.target.disabled = true;
      try {
        tokenSeenAt = 0;
        state.pairing = await ask('/pair/start', { name: name.value, ssid: ssid.value, password: password.value });
        state.server.setup.wifi = { ssid: ssid.value, hasPassword: Boolean(password.value) || wifi.hasPassword };
        watchPairing();
        openPanel('pair');
      } catch (error) {
        fill(result, failure(error));
        event.target.disabled = false;
        resize();
      }
    };

    return h('div', null,
      h('h6', null, 'Pair a new fan'),
      host.wifi === false ? callout('warn',
        `The Homebridge computer (${host.name}) doesn't seem to have Wi-Fi. Pairing needs it to join the fan's own Wi-Fi network for a moment. `
        + 'Without Wi-Fi here, pair the fan with fanctl on a laptop and use "Import from fanctl".') : null,
      h('div', { class: 'mf-row' }, field('Name for the fan', name)),
      h('div', { class: 'mf-row' },
        field('Wi-Fi network the fan should join', ssid, 'It must be a 2.4 GHz network, and the fan needs internet access on it this once.'),
        field('Its password', password, "Kept on the Homebridge computer for the next fan, and handed to the fan over the fan's own open network, as the phone app does.")),
      h('ol', { class: 'mf-how' },
        h('li', null, h('strong', null, 'Put the fan into pairing mode: '), 'switch it on at the wall, and within 20 seconds hold the light-bulb button on its remote until the fan beeps.'),
        h('li', null, 'Press Start. A pairing token is fetched from Tuya; it lasts five minutes.'),
        h('li', null, h('strong', null, `Join the Homebridge computer (${host.name}) to the fan's own Wi-Fi network`), ' (an open network, usually named SmartLife-…), from the Wi-Fi menu of that computer. '
          + "If no such network shows up, repeat step 1: Tuya devices usually alternate between two pairing modes, and only one has its own network."),
        h('li', null, 'The rest happens by itself: the fan gets the Wi-Fi details, the Homebridge computer goes back to your network, the fan activates and is added here.')),
      h('p', { class: 'mf-muted mf-small' },
        "While the Homebridge computer is on the fan's network this page may lose touch with it. That is expected: pairing carries on in the background, and the page catches up afterwards (reopen these settings if you closed them)."),
      result,
      h('div', { class: 'mf-buttons' }, button('Start', start, 'primary'), button('Not now', () => openPanel(null))));
  }

  const MARKS = { done: '✓', failed: '✕', warning: '!', cancelled: '–' };

  function tokenNote(pairing) {
    if (typeof pairing.tokenSecondsLeft !== 'number') return '';
    const left = Math.round(pairing.tokenSecondsLeft - (Date.now() - tokenSeenAt) / 1000);
    if (left <= 0) return ' The pairing token has run out.';
    return ` The pairing token is good for another ${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}.`;
  }

  function whatNow(pairing, step) {
    if (step.key === 'join') {
      return `Now join the Homebridge computer (${pairing.host}) to the fan's own Wi-Fi network: an open network, usually named SmartLife-…, in that computer's Wi-Fi menu.${tokenNote(pairing)}`;
    }
    if (step.key === 'online') return `If the Homebridge computer (${pairing.host}) doesn't return to your normal Wi-Fi by itself, switch it back now.`;
    if (step.key === 'activate') return 'Nothing to do: the fan is joining your Wi-Fi and registering with Tuya, this once.';
    return null;
  }

  function pairProgress(pairing) {
    const running = pairing.status === 'running';
    const title = running ? `Pairing "${pairing.name}"`
      : pairing.status === 'done' ? `"${pairing.name}" is paired`
        : pairing.status === 'cancelled' ? 'Pairing was cancelled' : "Pairing didn't finish";
    const box = h('div', null, h('h6', null, title));
    const active = pairing.steps.find((step) => step.state === 'active');
    if (running && pairingOffline) {
      box.append(callout('warn', `Lost touch with Homebridge. That is expected while its computer (${pairing.host}) is on the fan's network: pairing carries on there, and this page catches up when it is back.`));
    } else if (running && active && whatNow(pairing, active)) {
      box.append(callout('info', whatNow(pairing, active)));
    }
    box.append(h('ol', { class: 'mf-steps' }, pairing.steps.map((step) => h('li', null,
      h('span', { class: `mf-mark ${step.state}` }, MARKS[step.state] || ''),
      h('div', null,
        h('div', { class: `mf-step-title ${step.state}` }, step.title),
        step.detail && step.state !== 'failed' ? h('div', { class: 'mf-step-detail' }, step.detail) : null)))));

    if (pairing.status === 'done') {
      const located = pairing.fans.every((fan) => fan.ip);
      box.append(callout(located ? 'good' : 'warn',
        pairing.adopted === false
          ? "The fan is paired, but saving it to Homebridge's config failed. Reopen these settings to try again; nothing is lost."
          : "Saved to Homebridge's config. Press Save below to restart Homebridge, and the fan will appear in the Home app.",
        located ? null : 'Its address was not found. Use "Find addresses" (add the fans\' network if they are on a separate one), or look it up in your router and type it in.',
        h('p', { class: 'mf-small' }, "From here on the fan needs neither Tuya nor the internet: give it a fixed address in your router, and block its internet access if you like.")));
    } else if (pairing.error) {
      box.append(failure(pairing.error));
    }
    if (pairing.log && pairing.log.length) {
      box.append(h('details', { open: logOpen, ontoggle: (event) => { logOpen = event.target.open; resize(); } },
        h('summary', null, 'What happened, step by step'),
        h('pre', { class: 'mf-log' }, pairing.log.map((entry) => `${new Date(entry.at).toLocaleTimeString()}  ${entry.text}`).join('\n'))));
    }

    const dismiss = async (next) => {
      try {
        await ask('/pair/clear');
      } catch (error) { /* it is cleared the next time the page is opened */ }
      state.pairing = null;
      openPanel(next);
    };
    box.append(h('div', { class: 'mf-buttons' },
      running ? button('Cancel pairing', async (event) => {
        event.target.disabled = true;
        try {
          await ask('/pair/cancel');
        } catch (error) {
          homebridge.toast.error(messageOf(error));
        }
      }, 'outline-danger') : null,
      !running && pairing.status === 'done' ? button('Pair another fan', () => dismiss('pair'), 'primary') : null,
      !running && pairing.status !== 'done' ? button('Try again', () => dismiss('pair'), 'primary') : null,
      !running ? button('Done', () => dismiss(null)) : null));
    return box;
  }

  /** Takes in the latest word on the pairing run and acts on a finished one. */
  async function applyPairing(fresh) {
    if (!fresh) return;
    const before = state.pairing;
    if (typeof fresh.tokenSecondsLeft === 'number') tokenSeenAt = Date.now();
    if (before && before.jobId === fresh.jobId && before.adopted !== undefined) fresh.adopted = before.adopted;
    state.pairing = fresh;
    if (fresh.status === 'done' && fresh.adopted === undefined) {
      fresh.adopted = false;
      for (const fan of fresh.fans) mergeFan(fan);
      renderFans();
      try {
        await pushConfig({ save: true });
        fresh.adopted = true;
        // The run's record holds the new local key; config.json has it now.
        ask('/pair/clear').catch(() => {});
        homebridge.toast.success(`${fresh.fans.map((fan) => fan.name).join(', ')} added.`, 'Fan paired');
      } catch (error) {
        homebridge.toast.error(messageOf(error), "Couldn't save the paired fan");
      }
      checkAll();
    }
    if (state.panel === 'pair') openPanel('pair');
  }

  function watchPairing() {
    clearTimeout(pairingTimer);
    const tick = async () => {
      if (!state.pairing || state.pairing.status !== 'running') return;
      try {
        const fresh = await ask('/pair/state', {}, 5000);
        pairingOffline = false;
        if (fresh) await applyPairing(fresh);
      } catch (error) {
        pairingOffline = true;
        if (state.panel === 'pair') openPanel('pair');
      }
      if (state.pairing && state.pairing.status === 'running') pairingTimer = setTimeout(tick, 1000);
    };
    pairingTimer = setTimeout(tick, 500);
  }

  // MARK: fans from somewhere else (Tuya, fanctl)

  /** A tick list of fans to bring in. `note(entry)` adds a remark and may say not to tick it. */
  function candidateList(entries, note = () => ({})) {
    const rows = entries.map((entry) => {
      const related = relation(entry.fan);
      const remark = note(entry, related);
      const tick = h('input', {
        type: 'checkbox', class: 'form-check-input',
        checked: related.kind !== 'same' && remark.tick !== false,
        disabled: related.kind === 'same',
      });
      const tag = related.kind === 'new' ? h('span', { class: 'mf-tag good' }, 'new')
        : related.kind === 'update' ? h('span', { class: 'mf-tag warn' }, `updates "${related.existing.name}": ${related.changes.join(', ')}`)
          : h('span', { class: 'mf-tag' }, `already here as "${related.existing.name}"`);
      const facts = [entry.info && entry.info.product, `ID ${entry.fan.id}`, entry.fan.ip ? `at ${entry.fan.ip}` : null, remark.text].filter(Boolean).join(' · ');
      return { entry, tick, row: h('label', { class: 'mf-cand' }, tick, h('div', null, h('div', null, entry.fan.name, tag), h('div', { class: 'mf-muted mf-small' }, facts))) };
    });
    return {
      node: h('div', null, rows.map((row) => row.row)),
      chosen: () => rows.filter((row) => row.tick.checked).map((row) => row.entry),
      anyNew: rows.some((row) => !row.tick.disabled),
    };
  }

  async function bringIn(entries) {
    let added = 0;
    let updated = 0;
    for (const entry of entries) {
      const outcome = mergeFan(entry.fan);
      if (outcome === 'added') added += 1;
      if (outcome === 'updated') updated += 1;
    }
    renderFans();
    await pushConfig();
    homebridge.toast.success([added ? `${added} added` : null, updated ? `${updated} updated` : null].filter(Boolean).join(', ') || 'Nothing to change');
    if (fans().some((fan) => !fan.ip)) openPanel('find', { start: true });
    else openPanel(null);
    checkAll();
  }

  function fetchPanel() {
    if (!state.server.setup.cloud.hasSecret) {
      return h('div', null, h('h6', null, 'Fetch from Tuya'),
        cloudForm({ intro: "This reads the fans on your Tuya account, with their local keys. It needs the keys of your Tuya cloud project.", onReady: () => setTimeout(() => openPanel('fetch'), 1200) }));
    }
    const body = h('div', null, h('p', { class: 'mf-muted' }, 'Asking Tuya for the fans on your account…'));
    ask('/cloud/fans', {}, 90000).then((listed) => {
      if (state.panel !== 'fetch') return;
      const list = candidateList(listed.fans, (entry) => ({
        text: entry.info.activeTime ? `paired ${new Date(entry.info.activeTime * 1000).toLocaleDateString()}` : null,
      }));
      fill(body,
        listed.fans.length ? list.node : h('p', null, 'Tuya lists no fans for this project.'),
        listed.fans.length && !list.anyNew ? h('p', { style: 'margin-top:8px' }, 'Nothing to do: every fan Tuya lists is already here, with its current key.') : null,
        listed.skipped.length ? h('p', { class: 'mf-muted mf-small', style: 'margin-top:8px' }, `Left alone (not fans): ${listed.skipped.join(', ')}.`) : null,
        listed.superseded.length ? h('p', { class: 'mf-muted mf-small' }, `${listed.superseded.length} older registration(s) of fans that were paired again are not shown.`) : null,
        h('div', { class: 'mf-buttons' },
          list.anyNew ? button('Add the ticked fans', () => bringIn(list.chosen()), 'primary') : null,
          button('Close', () => openPanel(null))));
      resize();
    }, (error) => {
      if (state.panel !== 'fetch') return;
      fill(body, failure(error), h('div', { class: 'mf-buttons' }, button('Tuya cloud keys', () => openPanel('cloud')), button('Close', () => openPanel(null))));
      resize();
    });
    return h('div', null,
      h('h6', null, 'Fetch from Tuya'),
      h('p', { class: 'mf-muted mf-small' }, 'For fans paired with the phone app or with fanctl, and for fans that were paired again and have a new key. Addresses are looked up on your network afterwards.'),
      body);
  }

  function importPanel() {
    const folder = input({ placeholder: '~/fans' });
    const pasted = h('textarea', { class: 'form-control form-control-sm', rows: 4, spellcheck: 'false', placeholder: '[ { "name": "bedroom", "id": "…", "localKey": "…", … } ]' });
    const result = h('div');
    const read = async (event, body) => {
      event.target.disabled = true;
      fill(result, h('p', { class: 'mf-muted' }, 'Reading, and trying each fan on the network…'));
      try {
        const found = await ask('/import/fanctl', body, 90000);
        if (found.setup) state.server.setup = found.setup;
        const list = candidateList(found.fans, (entry) => {
          if (entry.check.reachable) return { text: 'answers with this key' };
          if (entry.check.kind === 'handshake') return { text: `something answers at ${entry.fan.ip}, but not with this key: probably out of date`, tick: false };
          return { text: `not reachable right now: ${entry.check.reason}` };
        });
        fill(result,
          found.setup ? callout('good', 'The Tuya cloud keys and Wi-Fi details from fan.ini were brought over as well.') : null,
          found.fans.length ? list.node : h('p', null, 'No fans in there.'),
          found.fans.length && !list.anyNew ? h('p', { style: 'margin-top:8px' }, 'Nothing to do: these fans are all here already.') : null,
          h('div', { class: 'mf-buttons' }, list.anyNew ? button('Add the ticked fans', () => bringIn(list.chosen()), 'primary') : null));
      } catch (error) {
        fill(result, failure(error));
      }
      event.target.disabled = false;
      resize();
    };
    return h('div', null,
      h('h6', null, 'Import from fanctl'),
      h('p', { class: 'mf-muted mf-small' }, 'Brings over fans that the fanctl command-line tool has paired, from its devices.json.'),
      h('div', { class: 'mf-row', style: 'align-items:flex-end' },
        field(`fanctl's folder on the Homebridge computer (${state.server.host.name})`, folder, 'Its fan.ini, if there, supplies the Tuya cloud keys and Wi-Fi details too.'),
        h('div', null, button('Read', (event) => read(event, { folder: folder.value }), 'primary'))),
      h('details', null,
        h('summary', null, 'Or paste the contents of devices.json'),
        h('div', { style: 'margin-top:8px' }, pasted),
        h('div', { class: 'mf-buttons', style: 'margin-top:8px' }, button('Read', (event) => read(event, { text: pasted.value }), 'primary'))),
      h('div', { style: 'margin-top:12px' }, result));
  }

  // MARK: finding fans on the network

  let findBar = null;
  let findWords = null;

  function findPanel({ start = false } = {}) {
    const own = state.server.host.networks;
    const extra = input({ value: state.server.setup.networks.join(', '), placeholder: 'e.g. 192.168.1.0/24' });
    const result = h('div');
    const go = h('button', { type: 'button', class: 'btn btn-sm btn-primary' }, 'Search');
    const search = async () => {
      go.disabled = true;
      findBar = h('div');
      findWords = h('p', { class: 'mf-muted mf-small' }, 'Trying the addresses on record…');
      fill(result, h('div', { class: 'mf-bar' }, findBar), findWords);
      resize();
      try {
        const networks = extra.value.split(/[\s,;]+/).filter(Boolean);
        const outcome = await ask('/lan/find', { fans: fans().map(wire), networks }, 120000);
        state.server.setup.networks = networks.filter((network) => !own.includes(network));
        const lines = [];
        let moved = false;
        for (const fan of fans()) {
          const hit = outcome.found[fan.id];
          if (hit) {
            if (fan.ip !== hit.ip || fan.version !== hit.version) moved = true;
            fan.ip = hit.ip;
            fan.version = hit.version;
            state.status.delete(fan.id);
            lines.push(h('div', null, h('span', { class: 'mf-dot ok', style: 'display:inline-block;margin-right:7px' }), `${fan.name}: at ${hit.ip} (protocol ${hit.version})`));
          } else {
            lines.push(h('div', null, h('span', { class: 'mf-dot down', style: 'display:inline-block;margin-right:7px' }), `${fan.name}: not found`));
          }
        }
        const missing = fans().some((fan) => !outcome.found[fan.id]);
        fill(result,
          h('div', { style: 'margin-bottom:10px' }, lines),
          h('p', { class: 'mf-muted mf-small' }, `Searched ${outcome.networks.join(', ') || 'no networks'}.`),
          missing ? h('p', { class: 'mf-muted mf-small' }, "A fan that isn't found is switched off at the wall, on a network that wasn't searched, or has been paired again since its key was saved.") : null,
          outcome.strangers.length ? h('p', { class: 'mf-muted mf-small' },
            `Also answering like a Tuya device, but fitting none of these keys: ${outcome.strangers.join(', ')}.`) : null);
        if (moved) {
          renderFans();
          await pushConfig();
        }
        checkAll();
      } catch (error) {
        fill(result, failure(error));
      }
      findBar = null;
      go.disabled = false;
      resize();
    };
    go.addEventListener('click', search);
    if (start) setTimeout(search, 0);
    return h('div', null,
      h('h6', null, 'Find addresses'),
      h('p', { class: 'mf-muted mf-small' },
        `Looks for each fan on the Homebridge computer's network${own.length ? ` (${own.join(', ')})` : ''} and proves every match with the fan's own key. Nothing leaves your network.`),
      h('div', { class: 'mf-row', style: 'align-items:flex-end' },
        field('Other networks to search', extra, 'If the fans are on a separate network or VLAN, add it here: 192.168.1.0/24, a range like 192.168.1.20-192.168.1.60, or single addresses.'),
        h('div', null, go)),
      result);
  }

  function onFindProgress(progress) {
    if (!findBar || !progress) return;
    if (progress.stage === 'sweep' && progress.total) {
      findBar.style.width = `${Math.round((progress.done / progress.total) * 90)}%`;
      findWords.textContent = `Looking at ${progress.total} addresses…`;
    } else if (progress.stage === 'identify') {
      findBar.style.width = '95%';
      findWords.textContent = progress.total ? `Asking ${progress.total} device(s) which fan they are…` : 'Nothing new answered.';
    }
  }

  // MARK: start-up

  async function start() {
    const blocks = await homebridge.getPluginConfig();
    state.config = blocks[0] || { name: 'Martec Fans' };
    if (!Array.isArray(state.config.fans)) state.config.fans = [];
    state.server = await ask('/state');
    build();
    checkAll();

    homebridge.addEventListener('find-progress', (event) => onFindProgress(event.data));
    homebridge.addEventListener('pair-state', (event) => applyPairing(event.data));
    // The full settings form (below this page, when shown) edits the same config.
    homebridge.addEventListener('configChanged', (event) => {
      const block = Array.isArray(event.data) ? event.data[0] : null;
      if (!block) return;
      state.config = block;
      if (!Array.isArray(state.config.fans)) state.config.fans = [];
      state.unsaved = true;
      renderNotice();
      renderFans();
    });

    // A pairing run may have carried on, or finished, while this page was away.
    if (state.server.pairing) {
      await applyPairing(state.server.pairing);
      openPanel('pair');
      if (state.pairing.status === 'running') watchPairing();
    } else if (fans().length === 0) {
      openPanel('pair');
    }
  }

  homebridge.addEventListener('ready', () => {
    start().catch((error) => {
      fill(root, failure(error));
    });
  });
})();
