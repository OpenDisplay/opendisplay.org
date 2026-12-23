# Web

Website files for https://opendisplay.org/

## Deployment

Merging to `main` runs release-please. When its release PR is merged, the release it creates deploys `httpdocs/` to the FTP server at `/httpdocs/`. A release published by hand, or a manual run of `deploy-ftp`, deploys too. Pushing any other branch deploys nothing.

The deployment adds a hash of the content to the address of each page's scripts and styles (`version-assets.js`), so that browsers load the changed ones again, and it uploads the pages last.

It uses FTP over TLS. If the server offers no encryption or its certificate is not valid for the name in `FTP_SERVER`, the deployment stops before it sends the password. A manual run of `deploy-ftp` with *dry run* logs in and counts the changed files, but uploads nothing: use it to check the login after a change to the server, its password or these scripts.

Commit messages follow [Conventional Commits](https://www.conventionalcommits.org/); release-please derives the version and `CHANGELOG.md` from them.

## GitHub Actions

| Workflow | Trigger | Purpose |
|---|---|---|
| `release-please` | Push to `main`, manual | Maintain the release PR; on release, call `deploy-ftp` |
| `deploy-ftp` | Called by `release-please`, release published, manual | Upload `httpdocs/` to production FTP |
| `sync-presets` | Daily 04:45 UTC, manual | Open one PR when the latest [OpenDisplay/Firmware_Unified](https://github.com/OpenDisplay/Firmware_Unified) release changed anything this site vendors: firmware 3 (`httpdocs/firmware/toolbox/v3/`), presets and drive data (the files below). One PR, because a new board preset names a firmware build of the same release |
| `tests` | PR, push to `main`, manual | `node --test tests/*.test.js` and the simple-config validator |
| `validate-simple-config` | PR/push touching toolbox presets | Keep simple-config board/display/battery ids & indexes stable |

Firmware 2.x is no longer synced. The 2.x files left in `httpdocs/firmware/toolbox/bin/` and `firmware/` are frozen for existing links.

Scheduled workflows run from `main` only.

## Firmware 2.x and 3.x

The Toolbox, BLE Tester and designer pick the path by the connected device's firmware major version (`OpenDisplayV3.firmwareGeneration` in `httpdocs/js/od-v3.js`). The Toolbox sets up firmware 3.x only: it writes no settings to a 2.x device, or to one whose version could not be read (`OpenDisplayV3.configWriteBlock`); a 2.x display is updated to 3.x first, then set up again. It installs firmware 3 only (the Firmware_Unified images under `httpdocs/firmware/toolbox/v3/`, from `sync-firmware-unified.yml`); a board without a firmware 3 web install gets the upgrade guide instead of an install button. 3.x devices are config-driven: the config carries each panel's drive data (packets 0xAE-0xB1), and the Toolbox migrates a config without it on connect. The 3.x security scheme (claim, sealed sessions, key store) is in `httpdocs/js/od-sec2*.js`, `od-keystore.js` and `ble-sec2.js`; the setup and recovery QR (`/l/?f=1&...`) is read by `od-setup-url.js`.

## Vendored files

| File | Source | Refresh |
|---|---|---|
| `httpdocs/firmware/toolbox/simple_config_presets.json`, new ids of `simple-config-id-registry.json` | Firmware_Unified `presets/generated/simple_config_presets.json` (also a release asset) and `presets/simple_config/index_registry.json` | `python3 .github/scripts/sync-simple-config-presets.py <Firmware_Unified checkout>` or `--release <tag>` |
| `httpdocs/firmware/toolbox/drive-presets.json` | Firmware_Unified `panels/generated/drive_presets.json` | `python3 .github/scripts/sync-drive-presets.py <Firmware_Unified checkout>` |
| `httpdocs/firmware/toolbox/drive-presets-nrf52811.json` | Firmware_Unified `panels/generated/drive_presets_nrf52811.json` | `python3 .github/scripts/sync-drive-presets.py --src <file> --out httpdocs/firmware/toolbox/drive-presets-nrf52811.json` |
| `httpdocs/js/vendor/epaper-dithering.js` | npm `@opendisplay/epaper-dithering` `dist/index.js`, at the version py-opendisplay pins | copy, dropping the `sourceMappingURL` lines |
| `httpdocs/js/vendor/palettes/*.json` | py-opendisplay `src/opendisplay/palettes/`; the maps in `httpdocs/js/dither.js` mirror `display_palettes.py` | copy |
| `httpdocs/firmware/toolbox/js/` (install-button, install-dialog and chip chunks) | ESP Web Tools 10.4.0 build. Patched: the "Installation complete" button closes the dialog and takes its label from the dialog's `finishLabel()` when the Toolbox sets it (`tests/toolbox-install.test.js`) | copy the new build, then re-apply the patch |
| `tests/fixtures/sec2_vectors.json` | py-opendisplay `tests/fixtures/` (same file in Firmware_Unified) | copy |
| `tests/fixtures/user_texts.json` | py-opendisplay `tests/fixtures/`; mirrored word for word in `httpdocs/js/od-texts.js` | copy, then update `od-texts.js` |

The user-facing texts in `user_texts.json` are shared with py-opendisplay and the Home Assistant integration. Change them in all three, never only here.

## Tests

```bash
node --test tests/*.test.js
python3 .github/scripts/validate-simple-config-presets.py
```

`tests/drift.test.js` compares the vendored files with their sources. It runs when the sources are checked out next to this repository (`../py-opendisplay`, `../Firmware_Unified`) or named by `OPENDISPLAY_PY_DIR` and `OPENDISPLAY_FW_DIR`, and is skipped otherwise. The presets and drive data are also synced daily by `sync-presets`.

### Simple-config presets

**New devices, displays and power options go to Firmware_Unified `presets/simple_config/`, in a pull request there.** That directory is the only source; its README has the format and the contract of the generated file. The website vendors the result (`simple_config_presets.json`, table above) and keeps no preset data of its own for firmware 3.x.

- They are the website's only presets, firmware 3.x only. There are no 2.x presets: a display on 2.x is updated to 3.x before it is set up again.
- The setup tool (`/firmware/toolbox/`) reads `simple_config_presets.json`. `httpdocs/js/od-simple-presets.js` decodes each packet's `body_hex` with the toolbox schema (`config.yaml`) into the shape the composition code reads. Each display's drive data comes per target class from its `drive` views (`OpenDisplayV3.buildDriveDb({ presets })`). A board offers exactly its `displays_3x` (`OpenDisplaySimplePresets.offeredOn`).
- The designer, the battery page and `/l/` read the same file through `OpenDisplaySimplePresets.toLightPresets` (names, sizes, power values; no schema needed).
- **String `id`** values are used in share URLs (`?driver=&display=&power=`). Numeric **`index`** values are written into device manufacturer data as `simple_config_{driver,display,power}_index`. Both are permanent once published. Firmware_Unified `presets/simple_config/index_registry.json` is the registry; the sync script appends its new ids to `simple-config-id-registry.json` (never renumbers), which `/l/` and the setup links read.

Check with `python3 .github/scripts/validate-simple-config-presets.py` (ids, indexes, install files of `simple_config_presets.json` against the registry) and `node --test tests/*.test.js`.


### Direct BLE claim

Claim a display in the Toolbox with updated firmware, a configured panel and persistent origin storage. Use only a freshly drawn code. If ownership is unconfirmed, reconnect for ordinary authentication with the saved credentials. Choose **Recover ownership** in Security to start another pass after exhaustion.

The browser needs Web Bluetooth with `writeValueWithResponse` and Web Locks. Claim also needs persistent storage. Each handshake message is one write and each reply one notification. Claim needs write/notify/MTU limits of at least 101/97/104 bytes, ordinary login 86/85/89. Web Bluetooth does not report these limits, so the Toolbox does not check them. The display does. It refuses a connection that is too small before drawing a code or storing a key, and saved keys are kept. Reconnect and try again, or update the firmware. The tests use a simulated Bluetooth device and do not show which browser, OS and adapter combinations work. Verify saved-owner access before upgrading firmware.

The offline Toolbox bundle `httpdocs/js/noble-p256.min.js` uses MIT-licensed `@noble/curves@1.9.7` and `@noble/hashes@1.8.0` (licenses alongside). Rebuild with esbuild 0.27.7 using the following entry and command.

```js
export { p256 } from '@noble/curves/p256';
export { sha256 } from '@noble/hashes/sha2';
export { hkdf } from '@noble/hashes/hkdf';
export { hmac } from '@noble/hashes/hmac';
```

```sh
esbuild p256.js --bundle --minify --global-name=ODNoble --footer:js="if(typeof module==='object'&&module.exports)module.exports=ODNoble;" --outfile=httpdocs/js/noble-p256.min.js
```
