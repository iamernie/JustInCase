> [!NOTE]
> # :package: JustInCase: an offline knowledge box for a Raspberry Pi 4
> **JustInCase** is the offline library and education suite of [Project NOMAD](https://github.com/Crosstalk-Solutions/project-nomad), rebuilt so it runs on a Raspberry Pi 4 with no internet and no AI in the product.
>
> - **Based on Project NOMAD** by [Crosstalk Solutions](https://github.com/Crosstalk-Solutions), Apache 2.0. The licence and the notice file carry the full credit.
> - **Released because it might help someone else.** It was built for one Pi 4 in one house; support is best effort, and issues are welcome.
> - **Not affiliated with or endorsed by** Crosstalk Solutions or the Raspberry Pi Foundation.
> - **The product has no AI in it. The making of it does.** See the note on AI at the end of this page.

---

<div align="center">

<img src="docs/brand/justincase-badge.svg" alt="Project JustInCase" width="340">

**Offline by design. Ready for anything.**

[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)
[![Base: Project NOMAD v1.37.0](https://img.shields.io/badge/base-Project%20NOMAD%20v1.37.0-052B1E)](https://github.com/Crosstalk-Solutions/project-nomad)
[![Target: Raspberry Pi 4](https://img.shields.io/badge/target-Raspberry%20Pi%204%20(arm64)-D71949)](#hardware)

**[Read the manual](https://iamernie.github.io/JustInCase/)**

</div>

# Project JustInCase

**JustInCase** is an offline preparedness and knowledge server for the Raspberry Pi 4: the offline library and education suite of [Project NOMAD](https://github.com/Crosstalk-Solutions/project-nomad) by [Crosstalk Solutions](https://github.com/Crosstalk-Solutions), rebuilt for the Pi 4 with the AI assistant removed.

Wikipedia, thousands of books, courses, offline maps, notes and data tools run on hardware you own. Internet is needed once, to download content. After that, everything runs offline.

## Why JustInCase exists

- **A Pi 4 can serve an offline library, but it cannot run the AI stack.** Project NOMAD's optional AI assistant (Ollama + Qdrant) is built for machines with real GPUs and lots of RAM. JustInCase removes it entirely and keeps everything else.
- **Stock Project NOMAD cannot run on a Pi at all.** Upstream publishes x86 (amd64) images only. JustInCase builds arm64 images of the admin app and its helpers from the upstream project's own Dockerfiles and keeps them updated through this repository's CI.
- **An SD card cannot survive a database.** MySQL, Redis, Docker and the content library all write constantly. JustInCase's installer finds a spare drive (like the SSD in a RetroFlag NESPi cartridge bay), mounts it, and puts the entire data tree and Docker's storage on it, keeping the SD card for boot only.

## A note on AI

**The product has no AI in it. The making of it does.** JustInCase removes Project NOMAD's AI assistant because a Pi 4 cannot run it, and nothing in the running server talks to an AI service.

JustInCase itself, though, is built with AI assistance. Its owner decides what gets built and how it should behave; an AI coding agent working under his direction, through his home automation agent Burt, writes much of the code, the tests and these documents. Every change goes through the test suite and the real device before it ships, and the owner uses the result himself, on his own hardware, for his own family. That is the review: real use, not a claim that every line was written by hand.

Nothing from JustInCase goes upstream, and upstream was not involved.

## What's inside

| Capability | Powered by | Notes |
|---|---|---|
| Information library (Wikipedia, books, medical references, thousands of titles) | Kiwix | ZIM files, downloaded once from the Kiwix library |
| Education (courses and lessons) | Kolibri | |
| Offline maps | Protomaps (OpenStreetMap) | |
| Notes | FlatNotes | |
| File manager | FileBrowser Quantum | Port 8410. The login stays on purpose (it can rename and delete real files); change the default password in its own interface |
| Data tools | CyberChef | |
| App catalog | Supply Depot | Add more self-hosted apps from the built-in catalog |
| **Sync Vault** | Built in (JustInCase only) | Keeps an emergency copy on the device of folders that live elsewhere: SMB shares, Nextcloud (including folders shared with you), OneDrive, Dropbox, Google Drive. Sources are read-only to the app; jobs run on a schedule or with Run now; removed or replaced files stay 7 days under Recently removed with Restore. Settings > Sync Vault, with an in-app help page |
| **Sites** | nginx, installed by the app (JustInCase only) | In the 1.2.0 release candidates: static sites served from folders on the device at /sites/<name>/ on port 8510, optional sign-in per site, managed from Settings > Sites; a Sync Vault copy can be the folder, so a site published elsewhere stays current on the device |
| System benchmark | Built in | |
| **AI assistant** | **Removed** | No Ollama, no Qdrant, no AI features anywhere in the interface |

## Compared to stock Project NOMAD

| | Project NOMAD | Project JustInCase |
|---|---|---|
| Runs on a Raspberry Pi 4 | No (x86 images only) | Yes (arm64 images built by this repo's CI) |
| AI assistant | Optional (Ollama + Qdrant) | Removed |
| Installer | Downloads from the internet, x86-only warning | Runs fully from this repo, Pi-only (aarch64) checks |
| Data placement | Wherever it lands | Optional second drive detected and used for all data and containers |
| Auto-updater sidecar | Phones upstream releases | Ships in this repo's images; the Update page installs the releases this repo publishes and shows what is new in the offered version |
| Sync Vault | Not available | Included (see What's inside) |
| Sites | Not available | Included in the 1.2.0 release candidates |
| File Browser | Original File Browser (archived upstream 2026-09) | FileBrowser Quantum, the maintained successor, same files folder and port |

## Hardware

- Raspberry Pi 4 (4 GB or more recommended)
- Boot media plus a second drive for data (a RetroFlag NESPi case with its SSD cartridge bay is the reference build)
- Raspberry Pi OS Lite (64-bit)
- Internet access during setup and content downloads only

## Install

1. Put this installer on the Pi. Either clone this repository and run the installer from its `install/` directory, or run the one-command installer, which downloads the installer and runs it (the images are public, so no registry login is needed):

```bash
curl -fsSL https://raw.githubusercontent.com/iamernie/JustInCase/main/install/install_nomad.sh | sudo bash
```

2. Attach the data drive unmounted, then run the installer (from inside the repo's install directory: `cd install && sudo bash install_nomad.sh`). The installer checks that it is on a Pi 4 with a 64-bit OS, installs Docker, offers to mount any unmounted additional drive and move all data and container storage onto it, offers a menu of optional Pi preparation steps (headless memory split, zram swap, RAM-backed system logs, full update and firmware, and the RetroFlag safe-shutdown power button), writes the compose file with generated secrets, and starts the stack.

3. Reboot once if the installer queued any reboot-required changes, open `http://<pi-address>:<port>` and load content from the library screens.

## Updating

In the app: Settings > Update. It offers the newest published release, shows what is new in it, pulls the image and recreates the containers. Your data, content and settings are untouched.

On the Pi by hand, the same pull and recreate:

```bash
sudo bash /opt/justincase/update_nomad.sh
```

Release candidates are marked early access; the final release of a version follows the device test.

## License and attribution

JustInCase inherits [Apache-2.0](LICENSE) from upstream. It is based on [Project NOMAD](https://github.com/Crosstalk-Solutions/project-nomad) v1.37.0 by Crosstalk Solutions; the upstream code remains in this repository with minimal fork changes so future upstream fixes stay easy to merge.

Project JustInCase is an independent project, not affiliated with or endorsed by Crosstalk Solutions or the Raspberry Pi Foundation. The shield emblem's circuit-board motif references single-board computing without reproducing the Raspberry Pi logo.
