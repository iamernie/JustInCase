# Getting started

This page takes a Raspberry Pi 4 from a fresh system to a running JustInCase with content on it.

## What you need

- A Raspberry Pi 4, with 4 GB of memory or more recommended.
- Boot media, plus a second drive for your data. A RetroFlag NESPi case with its SSD cartridge bay is the reference build. The installer offers to mount a second drive and, separately, to move all data and container storage onto it.
- Raspberry Pi OS Lite, 64-bit. The installer checks that it is on a Debian-based system with a 64-bit ARM kernel and userland (aarch64), and stops if it is not.
- Internet access during setup and content downloads only. Everything after that works offline.

## Install

### 1. Put the installer on the Pi

Either put the repository on the Pi and run the installer from its `install/` directory, or run the one-command installer, which downloads the installer and runs it:

```bash
curl -fsSL https://raw.githubusercontent.com/iamernie/JustInCase/main/install/install_nomad.sh | sudo bash
```

The piped form must run as root, so it is piped into `sudo bash`, not `bash`.

### 2. Attach the data drive

Attach the second drive and leave it unmounted. The installer offers to mount it and move all data and container storage onto it.

### 3. Run the installer

From the repository:

```bash
cd install && sudo bash install_nomad.sh
```

The installer:

- checks that it is on a Debian-based system with a 64-bit ARM kernel and userland (aarch64);
- installs Docker;
- offers to mount any unmounted extra drive, and separately offers to move all data and container storage onto it;
- offers a menu of optional preparation steps for the Pi: headless memory split, zram swap, RAM-backed system logs, a full update with firmware, and the RetroFlag safe-shutdown power button;
- writes the compose file with generated secrets and starts the stack.

Everything lives under `/opt/justincase` on the device: the compose file, the storage folder, the database and the app data.

### 4. Reboot and open the app

Reboot once if the installer queued any change that needs it. Then open the app in a browser:

```text
http://<device-address>:8080
```

The app listens on port 8080 on the device. To use another port, change the port mapping in the compose file (`"9090:8080"` serves the app on port 9090).

## First start

The first screen is the Command Center, the home page of the app. From there you reach every built-in tool: the Information Library, the Education Platform, Maps, Notes, the File Browser, the Data Tools, the Supply Depot, the documentation and Settings.

![The Command Center on a fresh install, before any content is loaded](assets/command-center.png)

![The setup wizard: four steps, starting with the apps to enable](assets/easy-setup.png)

The **Easy Setup** wizard walks through the first choices in four steps:

1. **Apps.** Choose the core capabilities to enable (the Information Library and the Education Platform) and which apps from the catalog to install.
2. **Maps.** Choose the map regions to download.
3. **Content.** For each kind of content, choose how much to download: Essential (the core content for the category, the smallest download), Standard (Essential plus more useful content) or Comprehensive (everything available for the category).
4. **Review.** Check what the selections need in storage, then apply them.

You can change any of these later from Settings and the Supply Depot.

## Loading content

- **Wikipedia and other reference libraries**: Settings, then Content Explorer. Browse the available ZIM packages and click Download on the ones you want. Wikipedia snapshots are usually updated monthly; check the package name or description for its date.
- **Courses**: open the Education Platform (Kolibri), sign in, go to Device, then Channels, and import the channels you want.
- **Maps**: in Maps, download the regions you need before you go offline.
- **Your own files**: the File Browser serves the device's content folders (books, maps, media, zim). Anything you put there stays available offline. Notes go in FlatNotes.

## Where things live

| What | Where |
|---|---|
| The app, database and settings | `/opt/justincase` on the device |
| Downloaded content and your files | The storage folder on the data drive, reached through the File Browser |
| Sync Vault copies | Settings, then Sync Vault (see [Sync Vault](sync-vault.md)) |
| Sites | Folders on the device's storage, served at `/sites/<name>/` on port 8510 (see [Sites](sites.md)) |

## Next steps

- [Keeping JustInCase updated](updates.md): update while you still have internet, by hand or automatically.
- [Supply Depot apps](supply-depot-apps.md): add more apps from the catalog.
- [What can you do with JustInCase](use-cases.md): the situations it is built for.
