# CLAUDE.md — opendisplay.org

Guidance for coding agents working in this repository (the OpenDisplay website, Toolbox,
designer and BLE pages under `httpdocs/`). `README.md` has the workflows, vendored files and tests.

## Devices, displays and power options

**Open device preset PRs against [Firmware_Unified](https://github.com/OpenDisplay/Firmware_Unified), not here.**
New boards, displays and power options go to Firmware_Unified `presets/simple_config/`
(its README has the steps); panel drive data goes to its `panels/`. This repository only
vendors the generated files:

- `httpdocs/firmware/toolbox/simple_config_presets.json` and new ids of `simple-config-id-registry.json`
- `httpdocs/firmware/toolbox/drive-presets.json` and `drive-presets-nrf52811.json`

The `sync-presets` workflow opens one PR here when the latest Firmware_Unified release changes them
or the firmware 3 binaries (`httpdocs/firmware/toolbox/v3/`), all from that release. Never edit
these files by hand. Firmware 2.x is no longer synced; the 2.x files in `toolbox/bin/` and
`toolbox/firmware/` are frozen.

## Rules

- User-facing texts shared with py-opendisplay (`tests/fixtures/user_texts.json`, `httpdocs/js/od-texts.js`) stay word for word the same in both.
- No device keys, links with keys, config backups or key stores in the tree or in commits; no absolute local paths in code.
- Run `node --test tests/*.test.js` and `python3 .github/scripts/validate-simple-config-presets.py` before committing.
