> [!WARNING]
> # :no_entry: PERSONAL FORK - NOT FOR PUBLIC USE
> **Project JustInCase is a personal fork of [Project NOMAD](https://github.com/Crosstalk-Solutions/project-nomad), built for one specific Raspberry Pi 4 in one specific house.**
> **It is not meant for anyone else to use.**
>
> - **No support. No issues. No warranty.** If it breaks, only its owner can fix it, on his own schedule.
> - **Looking for an offline knowledge server?** Use [**Project NOMAD**](https://github.com/Crosstalk-Solutions/project-nomad) by [Crosstalk Solutions](https://github.com/Crosstalk-Solutions) instead. It is the real project, it supports far more hardware, and it is excellent.
> - This fork exists because stock NOMAD does not run on a Pi 4 and its owner wanted no AI in the stack. That is the whole story.
> - Not affiliated with or endorsed by Crosstalk Solutions or the Raspberry Pi Foundation.

---

<div align="center">

<img src="docs/brand/justincase-badge.svg" alt="Project JustInCase" width="340">

**Offline by design. Ready for anything.**

[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)
[![Base: Project NOMAD v1.35.3](https://img.shields.io/badge/base-Project%20NOMAD%20v1.35.3-052B1E)](https://github.com/Crosstalk-Solutions/project-nomad)
[![Target: Raspberry Pi 4](https://img.shields.io/badge/target-Raspberry%20Pi%204%20(arm64)-D71949)](#hardware)

</div>

# Project JustInCase

**Project JustInCase** is an offline preparedness and knowledge server for the Raspberry Pi 4: the offline library and education suite of [Project NOMAD](https://github.com/Crosstalk-Solutions/project-nomad) by [Crosstalk Solutions](https://github.com/Crosstalk-Solutions), rebuilt for the Pi 4 with the AI assistant removed.

Wikipedia, thousands of books, courses, offline maps, notes and data tools run on hardware you own. Internet is needed once, to download content. After that, everything runs offline.

## Why JustInCase exists

- **A Pi 4 can serve an offline library, but it cannot run the AI stack.** Project NOMAD's optional AI assistant (Ollama + Qdrant) is built for machines with real GPUs and lots of RAM. JustInCase removes it entirely and keeps everything else.
- **Stock Project NOMAD cannot run on a Pi at all.** Upstream publishes x86 (amd64) images only. JustInCase builds arm64 images of the admin app and its helpers from the upstream project's own Dockerfiles and keeps them updated through this repository's CI.
- **An SD card cannot survive a database.** MySQL, Redis, Docker and the content library all write constantly. JustInCase's installer finds a spare drive (like the SSD in a RetroFlag NESPi cartridge bay), mounts it, and puts the entire data tree and Docker's storage on it, keeping the SD card for boot only.

## What's inside

| Capability | Powered by | Notes |
|---|---|---|
| Information library (Wikipedia, books, medical references, thousands of titles) | Kiwix | ZIM files, downloaded once from the Kiwix library |
| Education (courses and lessons) | Kolibri | |
| Offline maps | Protomaps (OpenStreetMap) | |
| Notes | FlatNotes | |
| Data tools | CyberChef | |
| App catalog | Supply Depot | Add more self-hosted apps from the built-in catalog |
| System benchmark | Built in | |
| **AI assistant** | **Removed** | No Ollama, no Qdrant, no AI features anywhere in the interface |

## Compared to stock Project NOMAD

| | Project NOMAD | Project JustInCase |
|---|---|---|
| Runs on a Raspberry Pi 4 | No (x86 images only) | Yes (arm64 images built by this repo's CI) |
| AI assistant | Optional (Ollama + Qdrant) | Removed |
| Installer | Downloads from the internet, x86-only warning | Runs fully from this repo, Pi-only (aarch64) checks |
| Data placement | Wherever it lands | Optional second drive detected and used for all data and containers |
| Auto-updater sidecar | Phones upstream releases | Removed (pin your image tags, update on your schedule) |

## Hardware

- Raspberry Pi 4 (4 GB or more recommended)
- Boot media plus a second drive for data (a RetroFlag NESPi case with its SSD cartridge bay is the reference build)
- Raspberry Pi OS Lite (64-bit)
- Internet access during setup and content downloads only

## Install

1. Put this repository on the Pi (it is private: clone with your credentials or copy the `install/` directory over).
2. Log Docker into the image registry: `sudo docker login ghcr.io` (or make the two image packages public).
3. Attach the data drive unmounted, then run the installer from inside the repo's install directory:

```bash
cd install && sudo bash install_nomad.sh
```

The installer checks that it is on a Pi 4 with a 64-bit OS, installs Docker, offers to mount any unmounted additional drive and move all data and container storage onto it, offers a menu of optional Pi preparation steps (headless memory split, zram swap, RAM-backed system logs, full update and firmware, and the RetroFlag safe-shutdown power button), writes the compose file with generated secrets, and starts the stack.

4. Reboot once if the installer queued any reboot-required changes, open `http://<pi-address>:<port>` and load content from the library screens.

## Updating

```bash
sudo bash /opt/project-nomad/update_nomad.sh
```

This pulls the current images and recreates the containers. Your data, content and settings are untouched.

## License and attribution

JustInCase inherits [Apache-2.0](LICENSE) from upstream. It is based on [Project NOMAD](https://github.com/Crosstalk-Solutions/project-nomad) v1.35.3 by Crosstalk Solutions; the upstream code remains in this repository with minimal fork changes so future upstream fixes stay easy to merge.

Project JustInCase is an independent project, not affiliated with or endorsed by Crosstalk Solutions or the Raspberry Pi Foundation. The shield emblem's circuit-board motif references single-board computing without reproducing the Raspberry Pi logo.
