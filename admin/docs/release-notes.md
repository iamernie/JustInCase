# Release Notes

*JustInCase's own release notes. JustInCase is based on Project NOMAD v1.35.3 by Crosstalk Solutions; see the [upstream changelog](https://github.com/Crosstalk-Solutions/project-nomad/blob/main/admin/docs/release-notes.md) for its history.*

## v1.1.0 (2026-12-21)

- Fallback Hotspot: when the wired connection loses internet, the device turns its own WiFi into a WPA2 access point so phones and laptops can keep using JustInCase; it stops and rejoin the house WiFi once the wired internet is stable again.
- New Settings page, Fallback Hotspot: status, mode (Off / Automatic / Always on), network name and password, band and channel, timings, and Start now / Stop now / Check now.
- A small watcher on the device runs the hotspot independently of the app. Fresh installs get it automatically; existing devices install it once by hand (see the in-app help page How the fallback hotspot works).
- The Update page now offers this release to v1.0.0 installs through the in-app updater.

## v1.0.0 (2026-12-21)

- First release of JustInCase, a personal fork of Project NOMAD by Crosstalk Solutions (Apache 2.0, with attribution).
- Built for Raspberry Pi 4: images are published for arm64.
- No AI features: chat, models and AI speed benchmarks are removed from the interface.
- Installs to `/opt/justincase`, with the helper scripts `start.sh`, `stop.sh` and `update.sh`.
- Uses the `justincase` network and names installed apps `justincase_*`.
- The Update page now shows real check results, and the updater can roll back a failed pull.
- The Support page is now an About page with no upstream hooks.
