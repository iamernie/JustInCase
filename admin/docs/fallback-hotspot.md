# Fallback Hotspot

JustInCase normally reaches the internet, and your devices reach JustInCase, through your home network. If the wired connection loses internet, the **Fallback Hotspot** turns this device's own WiFi into a secure access point, so phones and laptops nearby can keep using JustInCase. You manage it from **[Settings → Fallback Hotspot](/settings/fallback-hotspot)**.

## When it starts and stops

A small helper on the device checks the wired connection every **30 seconds** (the check interval).

- **Starting (Automatic mode):** after **2 failed checks in a row** (about 1 minute), the hotspot starts.
- **Stopping:** after **4 good checks in a row** (about 2 minutes) *and* at least **5 minutes** of hotspot time, the hotspot stops and the device rejoins your house WiFi.
- **Holding off:** if the house WiFi still has internet, the hotspot waits, because this device has one WiFi radio and starting the hotspot would drop the house WiFi that other devices may still be using.
- **Start now / Stop now** override Automatic mode for **1 hour** (the manual override time), or until you press the other button.

The wired connection itself is never changed, and a reboot always comes back to normal networking.

## What joined devices can reach

Join the network name you chose with its password, then open **http://10.42.0.1:8080** (the default hotspot address). Everything stored on JustInCase works: Wikipedia and other libraries, maps, notes and installed apps. There is no internet on the hotspot, only what this device already has.

## Security notes

- The hotspot uses **WPA2** with your password (8–63 characters). Use **Generate** for a strong one.
- The password is hidden on the settings page until you press **Show**.
- **JustInCase has no login.** Anyone who joins the hotspot (or your home network) can open Settings and change things, including this page. Only share the password with people you trust.

## The settings

- **Mode:** Off, Automatic (start when the wired connection loses internet) or Always on.
- **Network name and password:** what people type to join. Leave the password field empty when saving to keep the stored one.
- **Band and channel:** 2.4 GHz has the best range and works with older devices; channels 1, 6 and 11 are recommended. 5 GHz offers channels 36–48.
- **Advanced:** hotspot address, check interval, failed checks before starting, good checks before stopping, minimum hotspot time, manual override time, and whether to hold off while the house WiFi has internet.

## One-time install on an existing device

New installs set this up automatically. On a device installed before the feature existed, run these from the JustInCase repository checkout (see `install/fallback-hotspot/README.md` for the file protocol):

```
sudo install -d -m 750 -o root -g root /opt/justincase/net-shared
sudo install -d -m 755 -o root -g root /opt/justincase/fallback-hotspot
sudo install -m 755 -o root -g root install/fallback-hotspot/jic-fallback-hotspot.py /opt/justincase/fallback-hotspot/
sudo install -m 644 -o root -g root install/fallback-hotspot/justincase-fallback-hotspot.service /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now justincase-fallback-hotspot
```

Then add `- /opt/justincase/net-shared:/app/net-shared` to the admin service's volumes and `HOTSPOT_SHARED_DIR=/app/net-shared` to its environment in `/opt/justincase/compose.yml`, and run `sudo docker compose -p justincase -f /opt/justincase/compose.yml up -d admin`.

## Troubleshooting

- Is the helper running? `systemctl status justincase-fallback-hotspot`
- What did it do? `journalctl -u justincase-fallback-hotspot -n 50`
- See what it would do, without changing anything: `python3 /opt/justincase/fallback-hotspot/jic-fallback-hotspot.py --dry-run`
- Does the wired connection have internet? `sudo python3 /opt/justincase/fallback-hotspot/jic-fallback-hotspot.py --check; echo $?` (0 means yes)

## Getting back to normal

Any of these works: press **Stop now**, set **Mode** to **Off** and save, run `sudo systemctl stop justincase-fallback-hotspot` over the wired connection (then `sudo nmcli connection down justincase-hotspot` if it is still up), or reboot.

**[Open Fallback Hotspot settings →](/settings/fallback-hotspot)**
