# Release Notes

*JustInCase's own release notes. JustInCase is based on Project NOMAD v1.37.0 by Crosstalk Solutions; see the [upstream changelog](https://github.com/Crosstalk-Solutions/project-nomad/blob/main/admin/docs/release-notes.md) for its history.*

## v1.2.0

- Help pages: Sites has its own page (adding a site, keeping it up to date with a Sync Vault job, its sign-in and privacy), the Sync Vault page explains how a copy can feed a site, and the use-cases page adds notes and living documents kept on the device.
- Fixes a start-up failure introduced in rc.5: the app failed to start after updating to that version and kept restarting. This release fixes it; a device stuck on rc.5 recovers once it has updated to this version.
- Sites (new, Settings > Sites): serve static sites that live in folders on the device (a Sync Vault copy, or a folder you place in storage/sites) at http://<device>:8510/sites/<name>/, with an optional user name and password per site, a site list at /sites, home tiles for the sites you choose, and a Turn on button; the server is a small nginx the app installs when the first site is added; removing the server keeps the sites.
- Excalidraw: now starts on the Raspberry Pi (the catalog pointed at an Intel-only image).
- Sync Vault: keep an emergency copy of folders that live elsewhere (Nextcloud including folders shared with you, SMB shares, OneDrive, Dropbox, Google Drive) on the device. Sources are read-only to the app; jobs run on a schedule or with Run now; removed or replaced files stay for 7 days under "Recently removed" with Restore. Settings > Sync Vault, with an in-app help page.
- Sync Vault: SMB sources now size and copy the share you entered, not the whole server, when the folder is left empty. Jobs saved before this release whose folder repeats the share name keep working. The job form explains what the folder means for an SMB source.
- Supply Depot: File Browser is replaced by FileBrowser Quantum (same files folder and port; first login admin / justincase, change it in the interface).
- Update page: when an update is available, the page shows what's new in the offered version.
- Upstream sync to Project NOMAD v1.37.0 (from v1.35.3): the upstream security fixes (download URL guards, cross-site Command Center write refusal, IPv6 transition addresses rejected, wider custom-app mount blocks), the Kiwix download URL fix, Information Library search across all installed books and dark mode, Maps pin layers with export and import, Drug Reference partial-name search and openFDA rate pacing, Translate loading its engine offline when the model index is unavailable, the container restarting itself if the app or the queue worker dies, and download progress visible from any page.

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
