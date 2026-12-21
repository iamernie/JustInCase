# Release Notes

*JustInCase's own release notes. JustInCase is based on Project NOMAD v1.35.3 by Crosstalk Solutions; see the [upstream changelog](https://github.com/Crosstalk-Solutions/project-nomad/blob/main/admin/docs/release-notes.md) for its history.*

## v1.0.0 (2026-12-21)

- First release of JustInCase, a personal fork of Project NOMAD by Crosstalk Solutions (Apache 2.0, with attribution).
- Built for Raspberry Pi 4: images are published for arm64.
- No AI features: chat, models and AI speed benchmarks are removed from the interface.
- Installs to `/opt/justincase`, with the helper scripts `start.sh`, `stop.sh` and `update.sh`.
- Uses the `justincase` network and names installed apps `justincase_*`.
- The Update page now shows real check results, and the updater can roll back a failed pull.
- The Support page is now an About page with no upstream hooks.
