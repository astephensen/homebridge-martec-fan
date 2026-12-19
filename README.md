# homebridge-martec-fan

Local HomeKit control for Tuya-based Martec ceiling fans (fan and light). No
vendor app, no cloud in daily use, no dependencies.

- **Homebridge plugin**: each fan appears in HomeKit as a fan (on/off, speed,
  direction) and a light (on/off, brightness, colour temperature), controlled
  directly over your LAN.
- **`fanctl`**: a command-line tool that pairs a fan without the Smart Life
  app, saves its local key, finds it on the network and controls it.

Built on the Martec Metro DC. Other Tuya ceiling fans may work; other kinds of
Tuya device won't.

## Install

```bash
npm install -g github:astephensen/homebridge-martec-fan
```

On the Homebridge Raspberry Pi image, Docker image or apt package, run it
inside `sudo hb-shell` without `-g`. Then restart Homebridge.

Needs Homebridge 1.6 or newer and Node 18 or newer.

## Set up

Tuya issues a fan's local key when it is paired, so pairing needs a free
[Tuya developer](https://platform.tuya.com) cloud project, once per fan.

1. Copy [fan.example.ini](fan.example.ini) to `fan.ini` in a folder of your
   own and fill in the project's Access ID and Secret. From that folder:

   ```bash
   fanctl check
   ```

2. Put a fan into pairing mode (on the Metro DC: power on at the wall, then
   within 20 seconds hold the remote's light button until it beeps), then:

   ```bash
   fanctl pair --name bedroom
   ```

   It asks you to join the fan's own Wi-Fi network for a moment, hands the fan
   your Wi-Fi details, and saves its key to `devices.json`.

3. In the Homebridge UI open the plugin's settings, choose **Import from
   fanctl**, paste the contents of `devices.json`, and save.

After that the fan needs neither Tuya nor the internet: give it a fixed
address and block its internet access if you like.

The plugin's settings page can also pair fans and fetch keys by itself, if the
Homebridge computer has Wi-Fi.

## fanctl

| Command | What it does |
|---|---|
| `check` | Verifies the Tuya cloud keys in `fan.ini`. |
| `pair [--name NAME]` | Pairs a fan that is in pairing (hotspot) mode. |
| `refresh` | Re-fetches fans and their keys from Tuya. |
| `find [NETWORK ...]` | Finds saved fans on the network. |
| `list`, `forget FAN` | Shows or removes saved fans. |
| `status FAN` | Reads the fan's state. |
| `set FAN DP=VALUE ...` | Writes data points, e.g. `set bedroom 1=true 3=4`. |
| `monitor FAN` | Prints changes as they happen. |
| `blink FAN` | Flashes a fan's light, to tell which fan it is. |
| `homebridge` | Prints the plugin's config for the saved fans. |

`fanctl help` lists the rest. `fan.ini` and `devices.json` hold secrets: keep
them out of version control.

## Status

Reading a real Metro DC works, from `fanctl` and from the plugin under
Homebridge 2.5. Pairing and writing are so far proven only against the
simulated fan in the self-tests (`npm test`), which also check the crypto
against published vectors and captures from a real fan.

## Licence

[MIT](LICENSE). Not affiliated with Martec or Tuya.
