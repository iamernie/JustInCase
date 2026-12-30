# JustInCase manual

JustInCase is an offline server for the Raspberry Pi 4: an encyclopedia, courses, maps, reference material, your notes and a set of self-hosted apps that keep working when the internet does not. You set it up once with an internet connection, then it runs on your own hardware, in your own home, with nothing leaving it.

This manual covers the install, the everyday use of each tool, the Sync Vault and Sites, updates and the questions people ask most.

![The Command Center, the home page of the app, on a fresh install](assets/command-center.png)

## What is in the box

| Capability | Powered by | Notes |
|---|---|---|
| Information library (Wikipedia, books, medical references, thousands of titles) | Kiwix | ZIM files, downloaded once from the Kiwix library |
| Education (courses and lessons) | Kolibri | |
| Offline maps | Protomaps (OpenStreetMap) | |
| Notes | FlatNotes | |
| File manager | FileBrowser Quantum | Port 8410. The login stays on purpose, because it can rename and delete real files. Change the default password in its own interface |
| Data tools | CyberChef | |
| App catalog | Supply Depot | Add more self-hosted apps from the built-in catalog |
| Sync Vault | Built in (JustInCase only) | Keeps an emergency copy on the device of folders that live elsewhere. Sources are read-only to the app. See [Sync Vault](sync-vault.md) |
| Sites | nginx, installed by the app (JustInCase only) | Static sites served from folders on the device at `/sites/<name>/` on port 8510, with an optional sign-in per site. See [Sites](sites.md) |
| System benchmark | Built in | |

JustInCase has no AI features. The assistant of the project it is based on is removed, so nothing in the running server talks to an AI service.

## Quick start

1. You need a Raspberry Pi 4 (4 GB of memory or more recommended), a boot drive, a second drive for your data, and Raspberry Pi OS Lite (64-bit).
2. Run the installer on the Pi. With the repository on the Pi, that is `cd install && sudo bash install_nomad.sh`; from a fresh Pi it is one command:

```bash
curl -fsSL https://raw.githubusercontent.com/iamernie/JustInCase/main/install/install_nomad.sh | sudo bash
```

3. Open `http://<device-address>:8080` in a browser and load content from the library screens.

The details of each step are in [Getting started](getting-started.md).

## Where to go next

- [Getting started](getting-started.md): hardware, the installer, the first start and loading content
- [What can you do with JustInCase](use-cases.md): the situations it is built for
- [Supply Depot apps](supply-depot-apps.md): every app in the catalog, with its login and where its files live
- [Sync Vault](sync-vault.md) and [Sites](sites.md): the two features that exist only in JustInCase
- [Keeping JustInCase updated](updates.md): updates on demand and automatic updates
- [Frequently asked questions](faq.md)

## License and attribution

JustInCase inherits the [Apache-2.0 license](https://github.com/iamernie/JustInCase/blob/main/LICENSE) from upstream. It is based on [Project NOMAD](https://github.com/Crosstalk-Solutions/project-nomad) v1.37.0 by Crosstalk Solutions; the upstream code remains in this repository with minimal fork changes so future upstream fixes stay easy to merge.

Project JustInCase is an independent project, not affiliated with or endorsed by Crosstalk Solutions or the Raspberry Pi Foundation. The shield emblem's circuit-board motif references single-board computing without reproducing the Raspberry Pi logo.
