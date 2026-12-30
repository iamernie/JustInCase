# Frequently Asked Questions

## General Questions

### What is JustInCase?
JustInCase is a personal offline server for the Raspberry Pi 4: an encyclopedia, courses, maps, reference material, your notes and a set of self-hosted apps that keep working when the internet does not. It runs on your own hardware, so your data stays in your home.
### Do I need internet to use JustInCase?
No. That is the whole point. Once your content is downloaded, everything works offline. You only need internet to:
- Download new content
- Update the software
- Sync the latest versions of Wikipedia, maps, etc.

### What operating system does JustInCase need?
Raspberry Pi OS Lite, 64-bit, on a Raspberry Pi 4. The installer checks that it is on a Debian-based system with a 64-bit ARM kernel and userland (aarch64) and stops if it is not.

Any other Debian-based ARM64 system passes the same checks, but the images are built and tested for the Pi 4, so anything else is untested. An amd64 system is refused.
### What hardware do I need?
A Raspberry Pi 4 (4 GB of memory or more recommended), a boot drive, and a second drive for your data. A RetroFlag NESPi case with its SSD cartridge bay is the reference build. Everything else (the encyclopedia, the courses, the apps) runs on that; there is no GPU or large-memory requirement, because JustInCase has no AI features.
### How much RAM do I need?
4 GB is the real minimum, not a defensive one. The Command Center, its database and the cache together sit under 1 GB, and the installed apps add a little each. On a 4 GB Pi 4 with the usual apps installed, the whole device idles under 2 GB.
### How much storage do I need?
**To install JustInCase itself: about 5 GB, so leave 10 GB free.** That covers the Command Center and its database, before any content.

After that it depends entirely on what you download:
- Full Wikipedia: ~95GB
- Khan Academy courses: ~50GB
- Medical references: ~500MB
- Map regions: ~2-3GB each

Start with essentials and add more as needed.
## Content Questions

### How do I add more Wikipedia content?
1. Go to **Settings** (hamburger menu → Settings)
2. Click **Content Explorer**
3. Browse available Wikipedia packages
4. Click Download on items you want

You can also use the **Content Explorer** to browse all available ZIM content beyond Wikipedia.

### How do I add more educational courses?
1. Open **Kolibri**
2. Sign in as an admin
3. Go to **Device → Channels**
4. Browse and import available channels

### How current is the content?
Content is as current as when it was last downloaded. Wikipedia snapshots are typically updated monthly. Check the file names or descriptions for dates.

### Can I add my own files?
Yes. Anything you keep on the device is served by its app: files in the File Browser, notes in FlatNotes, and your own ZIM files through the Content Explorer. For Kiwix content, JustInCase uses standard ZIM files. For educational content, Kolibri uses its own channel format.
### What are curated collection tiers?
When selecting content in the Easy Setup wizard or Content Explorer, collections are organized into three tiers:
- **Essential**: Core content for the category (smallest download)
- **Standard**: Essential plus additional useful content
- **Comprehensive**: Everything available for the category (largest download)

This helps you balance content coverage against storage usage.


## Troubleshooting

### A feature isn't loading or shows a blank page

**Try these steps:**
1. Wait 30 seconds: some features take time to start
2. Refresh the page (Ctrl+R or Cmd+R)
3. Go back to the Command Center and try again
4. Check Settings → System to see if the service is running
5. Try restarting the service (Stop, then Start in the Supply Depot)

### Maps show a gray/blank area

The Maps feature requires downloaded map data. If you see a blank area:
1. Go to **Settings → Maps Manager**
2. Download map regions for your area
3. Wait for downloads to complete
4. Return to Maps and refresh

### ERROR: Failed to load the XML library file '/data/kiwix-library.xml'

This usually means the Information Library service started before its Kiwix library index was fully initialized.

Try this recovery flow:
1. Go to **Supply Depot**
2. Stop **Information Library (Kiwix)**
3. Wait 10-15 seconds, then start it again
4. If the error persists, run **Force Reinstall** for Information Library from the same page

After restart/reinstall completes, refresh the Information Library page.

### "Service unavailable" or connection errors

The service might still be starting up. Wait 1-2 minutes and try again.

If the problem persists:
1. Go to **Settings → Supply Depot**
2. Find the problematic service
3. Click **Restart**
4. Wait 30 seconds, then try again

### Downloads are stuck or failing

1. Check your internet connection
2. Go to **Settings** and check available storage
3. If storage is full, delete unused content
4. Cancel the stuck download and try again

### The server won't start

If you can't access the Command Center at all:
1. Verify the server hardware is powered on
2. Check network connectivity
3. Try accessing directly via the server's IP address
4. Check server logs if you have console access

### I forgot my Kolibri password

Kolibri passwords are managed separately:
1. If you're an admin, you can reset user passwords in Kolibri's user management
2. If you forgot the admin password, you may need to reset it via command line (contact your administrator)


## Updates and Maintenance

### How do I update JustInCase?
1. Go to **Settings → Check for Updates**
2. If an update is available, click to install
3. The system will download updates and restart automatically
4. This typically takes 2-5 minutes

### Should I update regularly?
Yes, while you have internet access. Updates include:
- Bug fixes
- New features
- Security improvements
- Performance enhancements

### Can JustInCase update itself automatically?
Yes. JustInCase can keep its software, its installed apps, and its content current on its own. Automatic updates are **opt-in and off by default**: you turn on what you want from **Settings → Updates** (and, for apps, a per-app toggle in the Supply Depot). They only run inside a time window you choose, after safety checks, and never apply major version jumps automatically. See the **Updates guide** for a full walkthrough.

### How do I update content (Wikipedia, etc.)?
Content updates are separate from software updates:
1. Go to **Settings → Content Manager** or **Content Explorer**
2. Check for newer versions of your installed content
3. Download updated versions as needed

You can also turn on **automatic content updates** so installed Wikipedia/ZIM libraries and map regions refresh on their own overnight: see the Updates guide.

Tip: New Wikipedia snapshots are released approximately monthly.

### What happens if an update fails?
The system is designed to recover gracefully. If an update fails:
1. The previous version should continue working
2. Try the update again later
3. Check Settings → System for error messages

### Command-Line Maintenance

For advanced troubleshooting or when you can't access the web interface, JustInCase includes helper scripts in `/opt/justincase`:

**Start all services:**
```bash
sudo bash /opt/justincase/start.sh
```

**Stop all services:**
```bash
sudo bash /opt/justincase/stop.sh
```

**Update Command Center:**
```bash
sudo bash /opt/justincase/update.sh
```
*Note: This updates the Command Center only, not individual apps. Update apps through the web interface.*

**Uninstall JustInCase:**
```bash
curl -fsSL https://raw.githubusercontent.com/iamernie/JustInCase/main/install/uninstall_nomad.sh -o uninstall_nomad.sh
sudo bash uninstall_nomad.sh
```
*Warning: This cannot be undone. All data will be deleted.*


## Privacy and Security

### Is my data private?
Yes. JustInCase runs entirely on your own hardware. Your searches and usage data never leave the device, and nothing in the running server talks to a service outside your network.
### Can others access my server?
By default, JustInCase is accessible on your local network. Anyone on the same network can access it. For public networks, consider additional security measures.

## Getting More Help

### Check the documentation
You're in the docs now. Use the menu to find specific topics.

### Release Notes
See what's changed in each version: **[release notes](release-notes.md)**
