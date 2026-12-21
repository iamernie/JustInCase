#!/usr/bin/env python3
"""JustInCase fallback hotspot agent.

Runs on the host as root (systemd unit justincase-fallback-hotspot.service). It watches whether
the wired uplink (eth0) still reaches the internet and, when it does not, turns wlan0 into a WPA2
access point through NetworkManager so phones can still reach the admin UI. When ethernet
internet comes back it stops the access point and re-activates the house WiFi client connection.

Channel to the admin container: a shared directory (default /opt/justincase/net-shared, seen by
the admin as /app/net-shared):
  config.json   app -> agent  settings (validated here again, independent of the app)
  request.json  app -> agent  one manual command: {"cmd": "start"|"stop"|"check", "id": n, "ts": iso}
  status.json   agent -> app  state, heartbeat and the id of the last handled request (never the PSK)

Safety rules this file keeps:
  * every external command is an argument list run with shell=False;
  * every nmcli command that changes anything goes through Agent.mutate(), whose allow-list only
    accepts the hotspot connection, the saved wlan0 client connection and wlan0 itself, and refuses
    any argv that names the ethernet interface;
  * eth0 is only ever probed (ping -I / curl --interface / a UDP socket bound to it) or inspected
    read-only (nmcli device show);
  * the PSK is never logged, printed or written to status.json.

Python 3 standard library only.
"""

import argparse
import concurrent.futures
import datetime
import ipaddress
import json
import os
import re
import secrets
import shlex
import signal
import socket
import stat
import struct
import subprocess
import sys
import time

AGENT_VERSION = 1
DEFAULT_CONFIG_PATH = "/opt/justincase/net-shared/config.json"
MAX_FILE_BYTES = 16 * 1024
CMD_TIMEOUT_S = 45
BOOT_GRACE_S = 90          # failures in the first 90 s of system uptime are not counted (DHCP on eth0)
STALE_REQUEST_S = 120      # a request.json older than this when the agent starts is ignored
RETRY_FIRST_S = 30
RETRY_MAX_S = 600
CMD_ENV = {"LC_ALL": "C", "LANG": "C", "PATH": "/usr/sbin:/usr/bin:/sbin:/bin"}
SO_BINDTODEVICE = getattr(socket, "SO_BINDTODEVICE", 25)

DEFAULT_PROBES = [
    {"type": "icmp", "target": "1.1.1.1"},
    {"type": "icmp", "target": "8.8.8.8"},
    {"type": "http", "target": "http://connectivity-check.ubuntu.com/"},
    {"type": "http", "target": "http://www.gstatic.com/generate_204"},
    {"type": "dns", "target": "example.com"},
]

DEFAULTS = {
    "mode": "off",
    "ssid": "",
    "psk": "",
    "channel": 6,
    "band": "bg",
    "hotspot_ip": "10.42.0.1/24",
    "probe_interval_s": 30,
    "fail_threshold": 2,
    "recover_threshold": 4,
    "min_hotspot_s": 300,
    "manual_override_s": 3600,
    "probes": DEFAULT_PROBES,
    "eth_interface": "eth0",
    "wlan_interface": "wlan0",
    "hotspot_connection": "justincase-hotspot",
    "suppress_if_wifi_has_internet": True,
}

INT_RANGES = {
    "probe_interval_s": (5, 600),
    "fail_threshold": (1, 20),
    "recover_threshold": (1, 60),
    "min_hotspot_s": (0, 86400),
    "manual_override_s": (60, 86400),
}

BAND_CHANNELS = {"bg": set(range(1, 12)), "a": {36, 40, 44, 48}}
BAND_DEFAULT_CHANNEL = {"bg": 6, "a": 36}

ETH_RE = re.compile(r"^(eth|en)[a-z0-9]{1,13}$")
WLAN_RE = re.compile(r"^wl[a-z0-9]{1,13}$")
CONN_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$")
UUID_RE = re.compile(r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$")
PSK_RE = re.compile(r"^[\x20-\x7E]{8,63}$")
HOST_LABEL_RE = re.compile(r"^(?!-)[A-Za-z0-9-]{1,63}(?<!-)$")
HTTP_URL_RE = re.compile(r"^http://([A-Za-z0-9.-]{1,253})(:[0-9]{1,5})?(/[A-Za-z0-9._~/%?=&+-]*)?$")
SSID_FORBIDDEN = set("\"'\\`")


def now_iso():
    return datetime.datetime.now(datetime.timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")


def mono():
    return time.monotonic()


def log(msg):
    print(f"{now_iso()} {msg}", flush=True)


def system_uptime_s():
    try:
        with open("/proc/uptime", encoding="ascii") as fh:
            return float(fh.read().split()[0])
    except (OSError, ValueError, IndexError):
        return 1e9


# --------------------------------------------------------------------------------------------- validation

def is_int(v):
    return isinstance(v, int) and not isinstance(v, bool)


def valid_hostname(name):
    if not isinstance(name, str) or not 1 <= len(name) <= 253:
        return False
    labels = name.rstrip(".").split(".")
    return len(labels) >= 2 and all(HOST_LABEL_RE.match(label) for label in labels)


def valid_public_ipv4(text):
    try:
        ip = ipaddress.IPv4Address(text)
    except (ipaddress.AddressValueError, ValueError, TypeError):
        return False
    return not (ip.is_loopback or ip.is_multicast or ip.is_unspecified or ip.is_link_local or ip.is_reserved)


def valid_ssid(ssid):
    if not isinstance(ssid, str) or not ssid:
        return False
    if not 1 <= len(ssid.encode("utf-8", "strict")) <= 32:
        return False
    if ssid != ssid.strip() or ssid.startswith("-"):
        return False
    return all(ch.isprintable() and ch not in SSID_FORBIDDEN for ch in ssid)


def valid_psk(psk):
    return isinstance(psk, str) and bool(PSK_RE.match(psk))


def valid_hotspot_ip(text):
    if not isinstance(text, str):
        return False
    try:
        iface = ipaddress.IPv4Interface(text)
    except (ipaddress.AddressValueError, ipaddress.NetmaskValueError, ValueError):
        return False
    net = iface.network
    return (net.prefixlen == 24 and net.is_private and not iface.ip.is_loopback and not iface.ip.is_link_local
            and iface.ip not in (net.network_address, net.broadcast_address))


def valid_probe(p):
    if not isinstance(p, dict):
        return False
    kind, target = p.get("type"), p.get("target")
    if not isinstance(target, str):
        return False
    if kind == "icmp":
        return valid_public_ipv4(target)
    if kind == "http":
        if len(target) > 200:
            return False
        m = HTTP_URL_RE.match(target)
        if not m or not valid_hostname(m.group(1)) and not valid_public_ipv4(m.group(1)):
            return False
        port = m.group(2)
        return port is None or 1 <= int(port[1:]) <= 65535
    if kind == "dns":
        return valid_hostname(target)
    return False


def validate_config(raw):
    """Returns (cfg, warnings, creds_error). Never puts the PSK in a warning."""
    cfg, warnings = {}, []
    if not isinstance(raw, dict):
        raw = {}
        warnings.append("config is not a JSON object; using defaults")

    def take(key, check):
        if key not in raw:
            cfg[key] = DEFAULTS[key]
        elif check(raw[key]):
            cfg[key] = raw[key]
        else:
            cfg[key] = DEFAULTS[key]
            warnings.append(f"{key}: invalid value, using the default")

    take("mode", lambda v: v in ("off", "auto", "always"))
    take("band", lambda v: v in BAND_CHANNELS)
    take("channel", lambda v: is_int(v) and v in BAND_CHANNELS[cfg["band"]])
    if cfg["channel"] not in BAND_CHANNELS[cfg["band"]]:
        cfg["channel"] = BAND_DEFAULT_CHANNEL[cfg["band"]]
    take("hotspot_ip", valid_hotspot_ip)
    for key, (lo, hi) in INT_RANGES.items():
        take(key, lambda v, lo=lo, hi=hi: is_int(v) and lo <= v <= hi)
    take("suppress_if_wifi_has_internet", lambda v: isinstance(v, bool))
    take("eth_interface", lambda v: isinstance(v, str) and bool(ETH_RE.match(v)))
    take("wlan_interface", lambda v: isinstance(v, str) and bool(WLAN_RE.match(v)))
    take("hotspot_connection", lambda v: isinstance(v, str) and bool(CONN_RE.match(v)) and v not in ("id", "uuid", "path", "apath"))

    probes = raw.get("probes", DEFAULT_PROBES)
    if not isinstance(probes, list) or not probes or len(probes) > 6:
        if "probes" in raw:
            warnings.append("probes: must be a list of 1 to 6 entries, using the defaults")
        probes = DEFAULT_PROBES
    kept = [{"type": p["type"], "target": p["target"]} for p in probes if valid_probe(p)]
    if len(kept) != len(probes):
        warnings.append(f"probes: dropped {len(probes) - len(kept)} invalid entr{'y' if len(probes) - len(kept) == 1 else 'ies'}")
    cfg["probes"] = kept or [dict(p) for p in DEFAULT_PROBES]

    ssid, psk = raw.get("ssid"), raw.get("psk")
    cfg["ssid"] = ssid if valid_ssid(ssid) else ""
    cfg["psk"] = psk if valid_psk(psk) else ""
    if ssid not in (None, "") and not cfg["ssid"]:
        warnings.append("ssid: invalid (1-32 bytes, printable, no quotes/backslashes, no leading/trailing space)")
    if cfg["ssid"] in (cfg["eth_interface"], cfg["wlan_interface"]):
        cfg["ssid"] = ""     # would trip the eth allow-list / be ambiguous on the nmcli command line
        warnings.append("ssid: must not equal an interface name")
    if cfg["eth_interface"] == cfg["wlan_interface"]:
        cfg["wlan_interface"] = DEFAULTS["wlan_interface"]
        cfg["eth_interface"] = DEFAULTS["eth_interface"]
        warnings.append("eth_interface/wlan_interface: must differ, using the defaults")
    if psk not in (None, "") and not cfg["psk"]:
        warnings.append("psk: invalid (8-63 printable ASCII characters)")

    creds_error = None
    if cfg["mode"] != "off":
        missing = []
        if not cfg["ssid"]:
            missing.append("a valid network name (SSID)")
        if not cfg["psk"]:
            missing.append("a valid password (8-63 characters)")
        if missing:
            creds_error = "Hotspot inactive: set " + " and ".join(missing) + "."
    return cfg, warnings, creds_error


def split_terse(line):
    """Splits one line of `nmcli -t` output on unescaped colons."""
    fields, cur, i = [], [], 0
    while i < len(line):
        c = line[i]
        if c == "\\" and i + 1 < len(line):
            cur.append(line[i + 1])
            i += 2
            continue
        if c == ":":
            fields.append("".join(cur))
            cur = []
        else:
            cur.append(c)
        i += 1
    fields.append("".join(cur))
    return fields


# --------------------------------------------------------------------------------------------- the agent

class Agent:
    def __init__(self, config_path, dry_run=False):
        self.config_path = os.path.abspath(config_path)
        self.shared_dir = os.path.dirname(self.config_path)
        self.config_name = os.path.basename(self.config_path)
        self.dry_run = dry_run
        self.strict_owner = os.geteuid() == 0
        self.cfg, _, self.creds_error = validate_config({})
        self.cfg_stat = None
        self.cfg_error_logged = None
        self.shared_warned = False
        self.stop_flag = False
        # detection
        self.eth_internet = None
        self.last_check = None
        self.fail = 0
        self.good = 0
        # hotspot
        self.hotspot = "off"
        self.since = now_iso()
        self.up_mono = None
        self.suppressed = False
        self.message = "Agent started"
        self.saved_client = None       # {"name": ..., "uuid": ...} of the wlan0 client connection
        self.ap_conn = None            # connection name the running hotspot was started under
        self.retry_delay = 0
        self.retry_at = 0.0
        self.override = None           # {"kind": "start"|"stop", "until": mono, "until_iso": iso}
        self.band_supported = True
        self.handled_id = None
        self.request_seen = None       # (stat key, first seen mono) of an unparseable request
        self.check_now = False

    # ----------------------------------------------------------------------------------- commands

    def read_cmd(self, argv, timeout=CMD_TIMEOUT_S):
        """Runs a command that changes nothing. Output is never logged (it may hold the PSK)."""
        try:
            r = subprocess.run(argv, capture_output=True, text=True, timeout=timeout, env=CMD_ENV,
                               shell=False, stdin=subprocess.DEVNULL, check=False)
            return r.returncode, r.stdout, r.stderr
        except FileNotFoundError:
            return 127, "", f"{argv[0]}: not found"
        except subprocess.TimeoutExpired:
            return 124, "", f"{argv[0]}: timed out after {timeout}s"
        except OSError as exc:
            return 126, "", f"{argv[0]}: {exc}"

    def redact(self, argv):
        out, hide = [], False
        for a in argv:
            out.append("<redacted>" if hide else a)
            hide = a in ("wifi-sec.psk", "802-11-wireless-security.psk")
        return " ".join(shlex.quote(a) for a in out)

    def scrub(self, text):
        text = (text or "").strip().replace("\n", " ")
        if self.cfg.get("psk"):
            text = text.replace(self.cfg["psk"], "<redacted>")
        return text[:300]

    def allowed(self, argv):
        """Allow-list for every command that changes networking."""
        if not argv or argv[0] != "nmcli" or self.cfg["eth_interface"] in argv:
            return False
        conn, wlan = self.cfg["hotspot_connection"], self.cfg["wlan_interface"]
        t = argv[1:]
        if t[:1] == ["--wait"]:
            t = t[2:]
        if len(t) < 3:
            return False
        if t[0] == "device":
            return t == ["device", "set", wlan, "autoconnect", "yes"]
        if t[0] != "connection":
            return False
        verb = t[1]
        if "ifname" in t and (t.index("ifname") + 1 >= len(t) or t[t.index("ifname") + 1] != wlan):
            return False
        if verb == "add":
            return "con-name" in t and t.index("con-name") + 1 < len(t) and t[t.index("con-name") + 1] == conn and "ifname" in t
        if verb in ("up", "down", "delete", "modify") and t[2] in (conn, self.ap_conn):
            return True
        saved = (self.saved_client or {}).get("uuid")
        if saved and len(t) >= 4 and t[2] == "uuid" and t[3] == saved:
            if verb == "up":
                return True
            if verb == "modify":
                return t[4:] == ["connection.autoconnect", "yes"]
        return False

    def mutate(self, argv, timeout=CMD_TIMEOUT_S):
        if not self.allowed(argv):
            log(f"REFUSED (not on the allow-list): {self.redact(argv)}")
            return 1, "", "refused by the agent allow-list"
        if self.dry_run:
            print(f"  would run: {self.redact(argv)}", flush=True)
            return 0, "", ""
        log(f"run: {self.redact(argv)}")
        rc, out, err = self.read_cmd(argv, timeout)
        if rc != 0:
            log(f"  failed (exit {rc}): {self.scrub(err or out)}")
        return rc, out, err

    # ----------------------------------------------------------------------------------- shared dir

    def open_shared_dir(self):
        try:
            fd = os.open(self.shared_dir, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        except OSError as exc:
            if not self.shared_warned:
                log(f"shared directory {self.shared_dir} unavailable ({exc.strerror}); keeping the current config")
                self.shared_warned = True
            return None
        st = os.fstat(fd)
        if self.strict_owner and (st.st_uid != 0 or st.st_mode & 0o022):
            os.close(fd)
            if not self.shared_warned:
                log(f"shared directory {self.shared_dir} must be owned by root and not group/world-writable; ignoring it")
                self.shared_warned = True
            return None
        self.shared_warned = False
        return fd

    def read_shared(self, dfd, name):
        """Returns (bytes|None, stat key|None). Regular files only, no symlinks, 16 KiB max."""
        try:
            fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=dfd)
        except FileNotFoundError:
            return None, None
        except OSError as exc:
            log(f"cannot open {name}: {exc.strerror}")
            return None, None
        try:
            st = os.fstat(fd)
            if not stat.S_ISREG(st.st_mode):
                log(f"{name} is not a regular file; ignoring it")
                return None, None
            data = os.read(fd, MAX_FILE_BYTES + 1)
            if len(data) > MAX_FILE_BYTES:
                log(f"{name} is larger than {MAX_FILE_BYTES} bytes; ignoring it")
                return None, None
            return data, (st.st_ino, st.st_size, st.st_mtime_ns)
        finally:
            os.close(fd)

    def write_shared(self, dfd, name, obj):
        tmp = f".{name}.tmp"
        data = (json.dumps(obj, indent=1, ensure_ascii=False) + "\n").encode("utf-8")
        try:
            try:
                os.unlink(tmp, dir_fd=dfd)
            except FileNotFoundError:
                pass
            fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o640, dir_fd=dfd)
            try:
                os.write(fd, data)
            finally:
                os.close(fd)
            os.replace(tmp, name, src_dir_fd=dfd, dst_dir_fd=dfd)
        except OSError as exc:
            log(f"cannot write {name}: {exc.strerror}")

    # ----------------------------------------------------------------------------------- config

    def apply_config(self, raw, source):
        old = self.cfg
        cfg, warnings, creds_error = validate_config(raw)
        for w in warnings:
            log(f"config ({source}): {w}")
        self.cfg, self.creds_error = cfg, creds_error
        log(f"config ({source}): mode={cfg['mode']} ssid={'<set>' if cfg['ssid'] else '<none>'} "
            f"psk={'<set>' if cfg['psk'] else '<none>'} band={cfg['band']} channel={cfg['channel']} "
            f"hotspot_ip={cfg['hotspot_ip']} interval={cfg['probe_interval_s']}s probes={len(cfg['probes'])}")
        if creds_error:
            log(creds_error)
        return self.ap_fields(old) != self.ap_fields(cfg) or old["mode"] != cfg["mode"]

    @staticmethod
    def ap_fields(cfg):
        return (cfg["ssid"], cfg["psk"], cfg["channel"], cfg["band"], cfg["hotspot_ip"],
                cfg["wlan_interface"], cfg["hotspot_connection"])

    def maybe_reload_config(self, force=False):
        """Returns True when the effective config changed."""
        dfd = self.open_shared_dir()
        if dfd is None:
            return False
        try:
            try:
                st = os.stat(self.config_name, dir_fd=dfd, follow_symlinks=False)
            except FileNotFoundError:
                if self.cfg_stat != "missing":
                    self.cfg_stat = "missing"
                    log(f"{self.config_path} not found; using defaults (mode off)")
                    return self.apply_config({}, "defaults")
                return False
            key = (st.st_ino, st.st_size, st.st_mtime_ns)
            if key == self.cfg_stat and not force:
                return False
            data, key = self.read_shared(dfd, self.config_name)
            if data is None:
                return False
            try:
                raw = json.loads(data.decode("utf-8"))
            except (UnicodeDecodeError, json.JSONDecodeError) as exc:
                if self.cfg_error_logged != key:
                    log(f"config parse error ({exc.__class__.__name__}); keeping the previous config")
                    self.cfg_error_logged = key
                return False   # cfg_stat not updated: re-read next tick (the write may be in flight)
            self.cfg_stat = key
            return self.apply_config(raw, "config.json")
        finally:
            os.close(dfd)

    # ----------------------------------------------------------------------------------- nmcli helpers

    def active_connections(self):
        rc, out, _ = self.read_cmd(["nmcli", "-t", "-f", "NAME,UUID,TYPE,DEVICE", "connection", "show", "--active"])
        if rc != 0:
            return []
        rows = []
        for line in out.splitlines():
            f = split_terse(line)
            if len(f) == 4:
                rows.append({"name": f[0], "uuid": f[1], "type": f[2], "device": f[3]})
        return rows

    def hotspot_active(self):
        names = {self.cfg["hotspot_connection"], self.ap_conn}
        return any(r["name"] in names and r["device"] == self.cfg["wlan_interface"] for r in self.active_connections())

    def current_wlan_client(self):
        for r in self.active_connections():
            if (r["device"] == self.cfg["wlan_interface"] and r["name"] not in (self.cfg["hotspot_connection"], self.ap_conn)
                    and r["type"] in ("802-11-wireless", "wifi") and UUID_RE.match(r["uuid"])):
                return {"name": r["name"], "uuid": r["uuid"]}
        return None

    def connection_names(self):
        rc, out, _ = self.read_cmd(["nmcli", "-t", "-f", "NAME", "connection", "show"])
        if rc != 0:
            return None
        return {split_terse(line)[0] for line in out.splitlines() if line}

    def profile_field(self, field):
        rc, out, _ = self.read_cmd(["nmcli", "-s", "-e", "no", "-g", field, "connection", "show", "id",
                                    self.cfg["hotspot_connection"]])
        return out.strip() if rc == 0 else None

    def profile_matches(self):
        c = self.cfg
        want = {
            "connection.interface-name": c["wlan_interface"],
            "802-11-wireless.mode": "ap",
            "802-11-wireless.ssid": c["ssid"],
            "802-11-wireless-security.psk": c["psk"],
            "ipv4.addresses": c["hotspot_ip"],
        }
        if self.band_supported:
            want["802-11-wireless.band"] = c["band"]
            want["802-11-wireless.channel"] = str(c["channel"])
        return all(self.profile_field(k) == v for k, v in want.items())

    def create_profile(self):
        c = self.cfg
        conn, wlan = c["hotspot_connection"], c["wlan_interface"]
        rc, _, _ = self.mutate([
            "nmcli", "connection", "add", "type", "wifi", "ifname", wlan, "con-name", conn,
            "ssid", c["ssid"], "wifi.mode", "ap",
            "wifi-sec.key-mgmt", "wpa-psk", "wifi-sec.proto", "rsn", "wifi-sec.pairwise", "ccmp",
            "wifi-sec.group", "ccmp", "wifi-sec.psk", c["psk"],
            "ipv4.method", "shared", "ipv4.addresses", c["hotspot_ip"], "ipv6.method", "disabled",
            "connection.autoconnect", "no", "connection.autoconnect-retries", "0",
        ])
        if rc != 0:
            return False
        rc, _, _ = self.mutate(["nmcli", "connection", "modify", conn,
                                "wifi.band", c["band"], "wifi.channel", str(c["channel"])])
        if rc != 0:
            self.band_supported = False
            log("this NetworkManager rejected wifi.band/wifi.channel; the hotspot uses the driver's default channel")
        else:
            self.band_supported = True
        return True

    def ensure_profile(self):
        names = self.connection_names()
        if names is None:
            log("cannot list NetworkManager connections")
            return False
        conn = self.cfg["hotspot_connection"]
        if conn in names:
            if self.profile_matches():
                return True
            log("hotspot settings differ from the saved profile; recreating it")
            if self.mutate(["nmcli", "connection", "delete", conn])[0] != 0:
                return False
        return self.create_profile()

    def restore_client(self):
        wlan = self.cfg["wlan_interface"]
        saved = self.saved_client
        restored = False
        if saved:
            rc, _, _ = self.mutate(["nmcli", "--wait", "30", "connection", "up", "uuid", saved["uuid"], "ifname", wlan])
            if rc == 0:
                log(f"restored wlan client connection '{saved['name']}'")
                restored = True
            else:
                log(f"could not re-activate '{saved['name']}'; leaving it to NetworkManager autoconnect")
                rc, out, _ = self.read_cmd(["nmcli", "-e", "no", "-g", "connection.autoconnect", "connection", "show",
                                            "uuid", saved["uuid"]])
                if rc == 0 and out.strip() == "no":
                    self.mutate(["nmcli", "connection", "modify", "uuid", saved["uuid"], "connection.autoconnect", "yes"])
        self.mutate(["nmcli", "device", "set", wlan, "autoconnect", "yes"])
        return restored

    # ----------------------------------------------------------------------------------- detection

    def probe_icmp(self, iface, target):
        rc, _, _ = self.read_cmd(["ping", "-n", "-q", "-I", iface, "-c", "1", "-W", "2", target], timeout=6)
        if rc in (126, 127):
            return None        # ping missing or not executable: probe class unavailable
        return rc == 0

    def probe_http(self, iface, url):
        rc, out, _ = self.read_cmd(["curl", "--interface", iface, "--proto", "=http", "--noproxy", "*",
                                    "-s", "-m", "5", "-o", "/dev/null", "-w", "%{http_code}", url], timeout=8)
        if rc == 127:
            return None
        return rc == 0 and out.strip() in ("200", "204")

    def resolvers(self, iface):
        rc, out, _ = self.read_cmd(["nmcli", "-g", "IP4.DNS", "device", "show", iface], timeout=10)
        if rc != 0:
            return []
        found = []
        for tok in re.split(r"[|\s]+", out):
            try:
                ip = ipaddress.IPv4Address(tok)
            except ValueError:
                continue
            if not (ip.is_loopback or ip.is_unspecified or ip.is_multicast) and str(ip) not in found:
                found.append(str(ip))
        return found[:3]

    @staticmethod
    def dns_query(iface, server, name, timeout=3.0):
        """One A query over UDP bound to IFACE. True = NOERROR with an answer; None = cannot bind."""
        txid = secrets.randbelow(65536)
        qname = b"".join(bytes([len(label)]) + label.encode("ascii") for label in name.rstrip(".").split(".")) + b"\x00"
        packet = struct.pack("!HHHHHH", txid, 0x0100, 1, 0, 0, 0) + qname + struct.pack("!HH", 1, 1)
        sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        try:
            try:
                sock.setsockopt(socket.SOL_SOCKET, SO_BINDTODEVICE, iface.encode("ascii") + b"\0")
            except OSError:
                return None
            deadline = mono() + timeout
            sock.sendto(packet, (server, 53))
            while True:
                left = deadline - mono()
                if left <= 0:
                    return False
                sock.settimeout(left)
                data, addr = sock.recvfrom(4096)
                if addr[0] != server or len(data) < 12:
                    continue
                rid, flags, _, ancount = struct.unpack("!HHHH", data[:8])
                if rid != txid:
                    continue
                return bool(flags & 0x8000) and (flags & 0x000F) == 0 and ancount > 0
        except OSError:
            return False
        finally:
            sock.close()

    def probe_dns(self, iface, name, servers):
        if not servers:
            return False
        results = [self.dns_query(iface, s, name) for s in servers]
        if any(r is True for r in results):
            return True
        return None if all(r is None for r in results) else False

    def link_up(self, iface):
        try:
            with open(f"/sys/class/net/{iface}/carrier", encoding="ascii") as fh:
                if fh.read().strip() != "1":
                    return False
        except OSError:
            return False
        rc, out, _ = self.read_cmd(["nmcli", "-g", "IP4.ADDRESS", "device", "show", iface], timeout=10)
        return rc == 0 and bool(out.strip())

    def detect(self, iface):
        """Runs every probe bound to IFACE. Internet = at least one probe succeeded."""
        result = {"interface": iface, "link": self.link_up(iface), "internet": False, "probes": []}
        if not result["link"]:
            return result
        servers = self.resolvers(iface) if any(p["type"] == "dns" for p in self.cfg["probes"]) else []

        def run(p):
            if p["type"] == "icmp":
                return self.probe_icmp(iface, p["target"])
            if p["type"] == "http":
                return self.probe_http(iface, p["target"])
            return self.probe_dns(iface, p["target"], servers)

        with concurrent.futures.ThreadPoolExecutor(max_workers=6) as pool:
            outcomes = list(pool.map(run, self.cfg["probes"]))
        result["probes"] = [{"type": p["type"], "target": p["target"], "ok": ok}
                            for p, ok in zip(self.cfg["probes"], outcomes)]
        result["internet"] = any(ok is True for ok in outcomes)
        return result

    def wlan_has_internet(self):
        if not self.current_wlan_client():
            return False
        return self.detect(self.cfg["wlan_interface"])["internet"]

    def count_clients(self):
        rc, out, _ = self.read_cmd(["ip", "neigh", "show", "dev", self.cfg["wlan_interface"]], timeout=10)
        if rc != 0:
            return 0
        return sum(1 for line in out.splitlines() if line.split()[-1:] in (["REACHABLE"], ["STALE"]))

    # ----------------------------------------------------------------------------------- state machine

    def set_state(self, state, message=None):
        if state != self.hotspot:
            log(f"hotspot: {self.hotspot} -> {state}" + (f" ({message})" if message else ""))
            self.hotspot = state
            self.since = now_iso()
        elif message and message != self.message:
            log(message)
        if message:
            self.message = message

    def fail_start(self, why):
        self.retry_delay = RETRY_FIRST_S if not self.retry_delay else min(self.retry_delay * 2, RETRY_MAX_S)
        self.retry_at = mono() + self.retry_delay
        self.up_mono = None
        self.set_state("error", f"{why}; retrying in {self.retry_delay}s")

    def start_hotspot(self, why):
        c = self.cfg
        wlan, conn = c["wlan_interface"], c["hotspot_connection"]
        if not os.path.isdir(f"/sys/class/net/{wlan}"):
            self.fail_start(f"Interface {wlan} not found")
            return
        self.set_state("starting", f"Starting hotspot ({why})")
        self.write_status()
        client = self.current_wlan_client()
        if client:
            self.saved_client = client
            log(f"saved wlan client connection '{client['name']}'")
        if not self.ensure_profile():
            self.restore_client()
            self.fail_start("Could not create the hotspot profile")
            return
        self.ap_conn = conn
        rc, out, err = self.mutate(["nmcli", "--wait", "30", "connection", "up", conn, "ifname", wlan], timeout=60)
        if rc == 0 and self.hotspot_active():
            self.up_mono = mono()
            self.retry_delay, self.retry_at = 0, 0.0
            self.good = 0
            self.set_state("up", f"Hotspot '{c['ssid']}' is up at {c['hotspot_ip'].split('/')[0]} ({why})")
            return
        detail = self.scrub(err or out) or "connection did not activate"
        self.restore_client()
        self.fail_start(f"Hotspot failed to start: {detail}")

    def stop_hotspot(self, why):
        conn = self.ap_conn or self.cfg["hotspot_connection"]
        self.set_state("stopping", f"Stopping hotspot ({why})")
        self.write_status()
        self.mutate(["nmcli", "--wait", "20", "connection", "down", conn], timeout=40)
        self.restore_client()
        self.up_mono = None
        self.ap_conn = None
        self.set_state("off", f"Hotspot stopped ({why})")

    def decide(self):
        c = self.cfg
        now = mono()
        active = self.hotspot_active()
        if self.hotspot == "up" and not active:
            self.restore_client()
            self.fail_start("Hotspot dropped unexpectedly")
        if self.override and now >= self.override["until"]:
            log(f"manual {self.override['kind']} override expired")
            self.override = None
        if c["mode"] == "off":
            self.override = None
            self.suppressed = False
            if active:
                self.stop_hotspot("mode is off")
            self.retry_delay, self.retry_at = 0, 0.0
            self.set_state("off", "Mode is off")
            return
        if self.creds_error:
            self.suppressed = False
            self.set_state("error", self.creds_error)   # never touches wlan0
            return
        if self.override:
            want, why = self.override["kind"] == "start", f"manual {self.override['kind']}"
        elif c["mode"] == "always":
            want, why = True, "mode always"
        elif active:
            uptime = now - (self.up_mono or now)
            want = not (self.good >= c["recover_threshold"] and uptime >= c["min_hotspot_s"])
            why = "ethernet internet is back"
        elif self.fail >= c["fail_threshold"]:
            if c["suppress_if_wifi_has_internet"] and self.wlan_has_internet():
                self.suppressed = True
                self.set_state("suppressed", "Ethernet has no internet, but the house WiFi does; hotspot not started")
                return
            want, why = True, "no internet on ethernet"
        else:
            want, why = False, "ethernet internet OK"
        self.suppressed = False
        if want and not active:
            if now < self.retry_at:
                self.set_state("error", f"{self.message.split('; retrying')[0]}; retrying in {int(self.retry_at - now)}s")
                return
            self.start_hotspot(why)
        elif not want and active:
            self.stop_hotspot(why)
        elif active:
            if self.up_mono is None:
                self.up_mono = now
            self.set_state("up")
        else:
            self.retry_delay, self.retry_at = 0, 0.0
            if self.eth_internet is False:
                msg = f"Ethernet check failed ({self.fail}/{c['fail_threshold']})"
            else:
                msg = "Ethernet internet OK" if self.eth_internet else "Waiting for the first check"
            self.set_state("off", msg)

    def cycle(self):
        r = self.detect(self.cfg["eth_interface"])
        self.last_check = now_iso()
        self.eth_internet = r["internet"]
        if r["internet"]:
            self.good += 1
            self.fail = 0
        elif system_uptime_s() < BOOT_GRACE_S:
            self.good = 0
            log("ethernet check failed during boot grace; not counted")
        else:
            self.fail += 1
            self.good = 0
        if not r["link"]:
            log("ethernet link down or no IPv4 address")
        self.decide()
        self.write_status()
        return r

    # ----------------------------------------------------------------------------------- requests

    def handle_request(self, startup=False):
        dfd = self.open_shared_dir()
        if dfd is None:
            return
        try:
            data, key = self.read_shared(dfd, "request.json")
            if data is None:
                self.request_seen = None
                return
            try:
                req = json.loads(data.decode("utf-8"))
            except (UnicodeDecodeError, json.JSONDecodeError):
                if self.request_seen is None or self.request_seen[0] != key:
                    self.request_seen = (key, mono())
                if mono() - self.request_seen[1] < 10:
                    return            # probably still being written
                req = None
            self.request_seen = None
            try:
                os.replace("request.json", "request.handled.json", src_dir_fd=dfd, dst_dir_fd=dfd)
            except OSError as exc:
                log(f"cannot move request.json aside: {exc.strerror}")
                return
            if startup and time.time() - key[2] / 1e9 > STALE_REQUEST_S:
                log("ignoring a stale request.json left from before the agent started")
                req = {"cmd": "stale", "id": req.get("id") if isinstance(req, dict) else None}
        finally:
            os.close(dfd)
        self.act_on_request(req)

    def act_on_request(self, req):
        if not isinstance(req, dict) or req.get("cmd") not in ("start", "stop", "check", "stale"):
            log("invalid request.json ignored")
            self.message = "Invalid request ignored"
            self.write_status()
            return
        rid = req.get("id")
        if is_int(rid) and 0 <= rid < 2 ** 53:
            self.handled_id = rid
        cmd = req["cmd"]
        log(f"request {rid if is_int(rid) else '?'}: {cmd}")
        c = self.cfg
        if cmd == "stale":
            self.message = "Stale request ignored"
        elif cmd == "check":
            self.cycle()
            return
        elif cmd == "start":
            if c["mode"] == "off":
                self.message = "Manual start refused: mode is off"
            elif self.creds_error:
                self.message = self.creds_error
            else:
                if c["mode"] != "always":
                    self.set_override("start")
                self.retry_delay, self.retry_at = 0, 0.0
                if self.hotspot_active():
                    self.message = "Hotspot already up (manual start)"
                else:
                    self.start_hotspot("manual start")
        elif cmd == "stop":
            if c["mode"] != "off":
                self.set_override("stop")
            if self.hotspot_active():
                self.stop_hotspot("manual stop")
            else:
                self.set_state("off", "Hotspot is not running (manual stop)")
        self.write_status()

    def set_override(self, kind):
        secs = self.cfg["manual_override_s"]
        until_iso = (datetime.datetime.now(datetime.timezone.utc) + datetime.timedelta(seconds=secs)) \
            .replace(microsecond=0).isoformat().replace("+00:00", "Z")
        self.override = {"kind": kind, "until": mono() + secs, "until_iso": until_iso}
        log(f"manual {kind} override for {secs}s")

    # ----------------------------------------------------------------------------------- status

    def status(self):
        return {
            "agent_version": AGENT_VERSION,
            "heartbeat": now_iso(),
            "eth_internet": self.eth_internet,
            "last_check": self.last_check,
            "consecutive_fail": self.fail,
            "consecutive_good": self.good,
            "hotspot": self.hotspot,
            "since": self.since,
            "clients": self.count_clients() if self.hotspot == "up" else 0,
            "suppressed": self.suppressed,
            "mode": self.cfg["mode"],
            "ssid": self.cfg["ssid"],
            "message": self.message,
            "handled_id": self.handled_id,
            "override": {"kind": self.override["kind"], "until": self.override["until_iso"]} if self.override else None,
        }

    def write_status(self):
        if self.dry_run:
            return
        dfd = self.open_shared_dir()
        if dfd is None:
            return
        try:
            self.write_shared(dfd, "status.json", self.status())
        finally:
            os.close(dfd)

    def load_previous_handled_id(self):
        dfd = self.open_shared_dir()
        if dfd is None:
            return
        try:
            data, _ = self.read_shared(dfd, "status.json")
        finally:
            os.close(dfd)
        try:
            rid = json.loads(data.decode("utf-8")).get("handled_id") if data else None
        except (UnicodeDecodeError, json.JSONDecodeError, AttributeError):
            rid = None
        if is_int(rid) and 0 <= rid < 2 ** 53:
            self.handled_id = rid

    # ----------------------------------------------------------------------------------- entry points

    def adopt(self):
        if self.hotspot_active():
            self.ap_conn = self.cfg["hotspot_connection"]
            self.up_mono = mono()
            self.set_state("up", "Adopted a hotspot that was already running")

    def run(self):
        if os.geteuid() != 0:
            log("warning: not running as root; NetworkManager changes will fail")
        signal.signal(signal.SIGTERM, self.on_signal)
        signal.signal(signal.SIGINT, self.on_signal)
        log(f"JustInCase fallback hotspot agent v{AGENT_VERSION} starting (config {self.config_path})")
        self.maybe_reload_config(force=True)
        self.load_previous_handled_id()
        self.adopt()
        self.write_status()
        self.handle_request(startup=True)
        next_cycle = mono()
        while not self.stop_flag:
            if self.maybe_reload_config():
                self.decide()
                self.write_status()
            self.handle_request()
            if not self.stop_flag and mono() >= next_cycle:
                self.cycle()
                next_cycle = mono() + self.cfg["probe_interval_s"]
            time.sleep(1)
        self.message = "Agent stopped"
        self.write_status()
        log("stopped (networking left as it is)")
        return 0

    def on_signal(self, signum, _frame):
        log(f"signal {signum} received; stopping")
        self.stop_flag = True

    def print_detection(self, r):
        print(f"{r['interface']}: link={'up' if r['link'] else 'down/no address'} internet={'yes' if r['internet'] else 'no'}")
        for p in r["probes"]:
            ok = "ok" if p["ok"] is True else ("unavailable" if p["ok"] is None else "fail")
            print(f"  {p['type']:<4} {p['target']:<45} {ok}")
        sys.stdout.flush()

    def check(self):
        self.maybe_reload_config(force=True)
        r = self.detect(self.cfg["eth_interface"])
        self.print_detection(r)
        return 0 if r["internet"] else 1

    def dry(self):
        self.dry_run = True
        self.maybe_reload_config(force=True)
        c = self.cfg
        print(f"mode={c['mode']} ssid={c['ssid'] or '<none>'} psk={'<set>' if c['psk'] else '<none>'} "
              f"band={c['band']} channel={c['channel']} hotspot_ip={c['hotspot_ip']}")
        if self.creds_error:
            print(self.creds_error)
        r = self.detect(c["eth_interface"])
        self.print_detection(r)
        active = self.hotspot_active()
        print(f"hotspot connection '{c['hotspot_connection']}' active: {'yes' if active else 'no'}")
        client = self.current_wlan_client()
        print(f"current wlan client connection: {client['name'] if client else '<none>'}")
        if c["mode"] != "off" and not self.creds_error:
            print("To start the hotspot the agent would run:")
            self.saved_client = client
            self.ensure_profile()
            self.mutate(["nmcli", "--wait", "30", "connection", "up", c["hotspot_connection"], "ifname", c["wlan_interface"]])
            print("To stop it again:")
            self.mutate(["nmcli", "--wait", "20", "connection", "down", c["hotspot_connection"]])
            self.restore_client()
        if c["mode"] == "off":
            print("Decision: mode is off; the agent keeps the hotspot down.")
        elif self.creds_error:
            print("Decision: inactive until SSID and password are valid.")
        elif c["mode"] == "always":
            print("Decision: mode always; the agent keeps the hotspot up.")
        elif r["internet"]:
            print("Decision: ethernet internet OK; no hotspot.")
        else:
            print(f"Decision: after {c['fail_threshold']} failing cycle(s) the agent would start the hotspot"
                  + (" unless the house WiFi has internet." if c["suppress_if_wifi_has_internet"] else "."))
        return 0


def main(argv=None):
    ap = argparse.ArgumentParser(description="JustInCase fallback hotspot agent")
    ap.add_argument("--config", default=DEFAULT_CONFIG_PATH, help="path to config.json (status/request live next to it)")
    group = ap.add_mutually_exclusive_group()
    group.add_argument("--dry-run", action="store_true", help="print the commands for the current config and run detection; change nothing")
    group.add_argument("--check", action="store_true", help="run one ethernet detection cycle; exit 0 if internet, else 1")
    args = ap.parse_args(argv)
    agent = Agent(args.config, dry_run=args.dry_run)
    if args.check:
        return agent.check()
    if args.dry_run:
        return agent.dry()
    return agent.run()


if __name__ == "__main__":
    sys.exit(main())
