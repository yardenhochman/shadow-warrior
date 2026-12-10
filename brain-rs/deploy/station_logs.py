#!/usr/bin/env -S uv run
# /// script
# requires-python = ">=3.9"
# ///
"""Keep the station's logs across reboots and power cuts, and pull them to the laptop.

    uv run deploy/station_logs.py setup <station>   # once, on site (offline is fine)
    uv run deploy/station_logs.py status <station>  # are all devices connected right now (read-only, 1 s)
    uv run deploy/station_logs.py capture <station> # record punch power / shouts live until Ctrl-C
    uv run deploy/station_logs.py pull  <station>   # any time later; writes ./station-logs/<station>-<time>/

`setup` (idempotent, touches no brain file, no DB, does not restart the brain):
  - journald: Storage=persistent, capped at 400 MB, synced to the SD card every 5 min (errors sync at once). Without this the
    journal lives in RAM and every power cut deletes exactly the logs of the crash you want to look at.
  - netwatch: an idle-priority systemd timer (nice 19, 32 MB cap, ~0.3 MB of log a day), every 30 s, logs ping loss/latency to the router (`journalctl -t netwatch`),
    eth0/wlan0 link state and carrier changes. The brain's own `diag` line (every 30 s) already records Pi
    temperature, throttling/under-voltage, load, WLED Wi-Fi signal, HTTP round trips and packet errors.

`pull` copies everything an analysis needs: the whole journal of every kept boot (kernel, bluetooth, pipewire,
brain), the `diag` and `netwatch` lines, the boot list, boot timing (`systemd-analyze`), current diagnostics JSON, throttling, disk, memory.
Station clock note: with no internet the Pi has no trusted time. Use the dashboard's station clock button
first, or timestamps in the logs are wrong; boot ids still separate the boots.
"""
import argparse
import shlex
import subprocess
import sys
import time
from pathlib import Path

BRAIN_RS = Path(__file__).resolve().parent.parent

JOURNALD = """[Journal]
Storage=persistent
SystemMaxUse={max}
SyncIntervalSec={sync}
"""

# Armbian's ramlog sets up /var/log after journald has opened its files, so after a boot the journal ends up in
# RAM and a power cut loses it (seen 10.12: four boots kept only their first seconds). Restarting journald once
# ramlog is up makes it reopen /var/log/journal, which Armbian links to the SD card.
JOURNAL_SD_UNIT = """[Unit]
Description=Shadow Warrior: reopen the journal on the SD card after Armbian ramlog
After=armbian-ramlog.service armbian-zram-config.service systemd-journal-flush.service
[Service]
Type=oneshot
ExecStart=/bin/systemctl restart systemd-journald
ExecStart=/bin/journalctl --flush
[Install]
WantedBy=multi-user.target
"""

# The SoC watchdog (sunxi-wdt, 16 s max) exists but only resets the board if something pings it: let systemd do
# that, so a frozen Pi reboots itself in ~15 s instead of needing someone to pull the plug.
WATCHDOG = """[Manager]
RuntimeWatchdogSec=15s
RebootWatchdogSec=2min
"""

# Armbian keeps /var/log on a small zram disk (RAM) and copies it to the SD card only at clean shutdown
# and on a daily job, so a hard power cut loses the logs. Mirror the journal to the SD card slowly: the RAM
# copy rotates at 30 MB, the SD copy keeps up to 300 MB (the mirror never deletes what the RAM side rotated out).
SD_DIR = "/var/lib/shadow-logs/journal"
LOGSYNC_SH = f"""#!/bin/sh
journalctl --sync 2>/dev/null
install -d {SD_DIR}
rsync -a --inplace /var/log/journal/ {SD_DIR}/
journalctl -q --directory={SD_DIR} --vacuum-size=300M >/dev/null 2>&1
"""
LOGSYNC_SERVICE = """[Unit]
Description=Shadow Warrior: mirror the RAM journal to the SD card
[Service]
Type=oneshot
ExecStart=/usr/local/sbin/shadow-logsync
Nice=19
CPUSchedulingPolicy=idle
IOSchedulingClass=idle
"""
LOGSYNC_TIMER = """[Unit]
Description=Shadow Warrior journal mirror every 10 min
[Timer]
OnBootSec=5min
OnUnitActiveSec=10min
AccuracySec=30s
[Install]
WantedBy=timers.target
"""

NETWATCH_SH = r"""#!/bin/sh
gw=$(ip route show default | awk '/default/ {print $3; exit}')
dev=$(ip route show default | awk '/default/ {print $5; exit}')
[ -n "$gw" ] || { logger -t netwatch "no default route"; exit 0; }
out=$(ping -c 5 -i 0.2 -W 1 "$gw" 2>&1 | tail -2 | tr '\n' ' ')
loss=$(echo "$out" | sed -n 's/.* \([0-9.]*\)% packet loss.*/\1/p')
rtt=$(echo "$out" | sed -n 's/.*= \([0-9./]*\) ms.*/\1/p')
carrier=$(cat /sys/class/net/$dev/carrier 2>/dev/null)
chg=$(cat /sys/class/net/$dev/carrier_changes 2>/dev/null)
logger -t netwatch "gw=$gw dev=$dev loss=${loss:-100}% rtt(min/avg/max/mdev)=${rtt:--} carrier=$carrier carrier_changes=$chg"
"""

SERVICE = """[Unit]
Description=Shadow Warrior netwatch sample
[Service]
Type=oneshot
ExecStart=/usr/local/sbin/shadow-netwatch
Nice=19
CPUSchedulingPolicy=idle
IOSchedulingClass=idle
MemoryMax=32M
"""

TIMER = """[Unit]
Description=Shadow Warrior netwatch every 30 s
[Timer]
OnBootSec=30s
OnUnitActiveSec=30s
AccuracySec=1s
[Install]
WantedBy=timers.target
"""


def ssh_base(a):
    return ["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=10"] + [
        x for o in a.ssh_opt for x in ("-o", o)] + [f"{a.user}@{a.host}"]


def remote(a, script, **kw):
    try:
        return subprocess.run([*ssh_base(a), script], text=True, **kw)
    except subprocess.CalledProcessError as e:
        sys.exit(f"FAIL: cannot run on {a.host} (ssh exit {e.returncode}). Is this laptop on the shadow_warrior "
                 "network, and is the Pi up? Try: ping " + a.host)


def put(a, path, content, mode="644"):
    r = subprocess.run([*ssh_base(a), f"sudo install -m {mode} /dev/stdin {shlex.quote(path)}"],
                       input=content, text=True)
    if r.returncode:
        sys.exit(f"FAIL: could not write {path}")


def setup(a):
    # Resolve where the journal REALLY lives: Armbian keeps /var/log in zram but symlinks
    # /var/log/journal to /var/log.hdd/journal on the SD card.
    fs = remote(a, 'findmnt -T "$(readlink -f /var/log/journal 2>/dev/null || echo /var/log)" -no SOURCE,FSTYPE',
                capture_output=True).stdout.strip()
    ram = any(x in fs for x in ("tmpfs", "zram"))
    print(f"== journald: persistent (journal lives on: {fs or '?'}{' = RAM' if ram else ''})")
    cap = "30M" if ram else "400M"
    remote(a, "sudo install -d /etc/systemd/journald.conf.d", check=True)
    put(a, "/etc/systemd/journald.conf.d/shadow-persistent.conf", JOURNALD.format(max=cap, sync=a.sync))
    print(f"== journald syncs to the SD card every {a.sync}; reopened on the SD card at every boot")
    put(a, "/etc/systemd/system/shadow-journal-sd.service", JOURNAL_SD_UNIT)
    remote(a, "sudo systemctl daemon-reload && sudo systemctl enable shadow-journal-sd.service", check=True)
    print("== hardware watchdog: a frozen Pi reboots itself after ~15 s")
    remote(a, "sudo install -d /etc/systemd/system.conf.d", check=True)
    put(a, "/etc/systemd/system.conf.d/shadow-watchdog.conf", WATCHDOG)
    remote(a, "sudo systemctl daemon-reexec", check=True)
    remote(a, "[ -e /var/log/journal ] || sudo install -d -m 2755 /var/log/journal; "
              "sudo systemctl restart systemd-journald && sudo journalctl --flush", check=True)
    if ram:
        print("== journal is in RAM: mirror to the SD card every 10 min")
        put(a, "/usr/local/sbin/shadow-logsync", LOGSYNC_SH, "755")
        put(a, "/etc/systemd/system/shadow-logsync.service", LOGSYNC_SERVICE)
        put(a, "/etc/systemd/system/shadow-logsync.timer", LOGSYNC_TIMER)
        remote(a, "sudo systemctl daemon-reload && sudo systemctl enable --now shadow-logsync.timer "
                  "&& sudo systemctl start shadow-logsync.service", check=True)
    else:
        # an earlier version of this script mirrored the journal; not needed when it is already on disk.
        # The copy in /var/lib/shadow-logs is kept (history), only the timer goes.
        remote(a, "sudo systemctl disable --now shadow-logsync.timer 2>/dev/null; "
                  "sudo rm -f /etc/systemd/system/shadow-logsync.* /usr/local/sbin/shadow-logsync; "
                  "sudo systemctl daemon-reload")
    print("== netwatch timer")
    put(a, "/usr/local/sbin/shadow-netwatch", NETWATCH_SH, "755")
    put(a, "/etc/systemd/system/shadow-netwatch.service", SERVICE)
    put(a, "/etc/systemd/system/shadow-netwatch.timer", TIMER)
    remote(a, "sudo systemctl daemon-reload && sudo systemctl enable --now shadow-netwatch.timer", check=True)
    time.sleep(3)
    r = remote(a, "journalctl -q --disk-usage; ls -d /var/log/journal/*/ | head -1; "
                  "sudo systemctl start shadow-netwatch.service; sleep 6; sudo journalctl -q -t netwatch -n 2 --no-pager -o cat; "
                  f"echo SD-copy: $(sudo du -sh {SD_DIR} 2>/dev/null | cut -f1); sudo journalctl -q --disk-usage; "
                  "f=$(sudo ls -l /proc/$(pidof systemd-journald)/fd | grep -o '/[^ ]*system.journal' | head -1); "
                  "echo journal-writing-to: $f on $(findmnt -no SOURCE -T $f); "
                  "echo watchdog: $(systemctl show -p RuntimeWatchdogUSec --value); date", capture_output=True)
    print(r.stdout)
    ok = "/var/log/journal/" in r.stdout and "gw=" in r.stdout and "mmcblk" in r.stdout
    if ram:
        print(f"Logs are in RAM (zram). They are mirrored to the SD card at {SD_DIR} every 10 min: "
              "a hard power cut can lose up to the last 10 min (+5 min journald buffer).")
    else:
        print(f"The journal is on the SD card: a hard power cut can lose up to the last {a.sync}.")
    print("OK" if ok else "CHECK: something above looks off.")
    print("Reminder: set the station clock (dashboard button) so timestamps are real. Station date above.")
    sys.exit(0 if ok else 1)


COLLECT = r"""
cd "$1" || exit 1
journalctl --list-boots --no-pager > boots.txt 2>&1
sudo journalctl --no-pager -o short-iso-precise > journal-all.txt 2>&1
sudo journalctl --no-pager -o short-iso-precise -k > kernel-all.txt 2>&1
[ -d /var/lib/shadow-logs/journal ] && sudo journalctl --directory=/var/lib/shadow-logs/journal --no-pager -o short-iso-precise > journal-sd-mirror.txt 2>&1
cat journal-all.txt journal-sd-mirror.txt 2>/dev/null | grep -h ' diag' | sort -u > diag.txt
cat journal-all.txt journal-sd-mirror.txt 2>/dev/null | grep -h 'netwatch' | sort -u > netwatch.txt
sudo journalctl --no-pager -o short-iso-precise -u bluetooth > bluetooth.txt 2>&1
curl -s -m 5 localhost:8000/api/diagnostics > diagnostics-now.json 2>&1
curl -s -m 5 localhost:8000/api/version > version.json 2>&1
{ date -Is; uptime; echo; vcgencmd get_throttled 2>&1; vcgencmd measure_temp 2>&1; echo
  cat /sys/class/thermal/thermal_zone0/temp 2>&1; echo; free -m; echo; ps -eo pid,pcpu,pmem,rss,comm --sort=-rss | head -12; echo; df -h /; echo
  journalctl --disk-usage; echo; systemctl --failed --no-pager; echo; ip -s link; echo; last -x -n 30 | head -40
} > snapshot.txt 2>&1
{ systemd-analyze 2>&1; echo; systemd-analyze blame 2>&1 | head -30; echo
  systemd-analyze critical-chain shadow-brain.service 2>&1; } > boot-timing.txt 2>&1
"""


def pull(a):
    stamp = time.strftime("%Y%m%d-%H%M%S")
    dest = Path.cwd() / "station-logs" / f"{a.host}-{stamp}"
    remote(a, "true", check=True)  # reachable before creating anything locally
    dest.mkdir(parents=True)
    rdir = f"/tmp/shadow-logs-{stamp}"
    remote(a, f"mkdir -p {rdir}", check=True)
    subprocess.run([*ssh_base(a), f"nice -n 19 ionice -c3 sh -s -- {rdir}"], input=COLLECT, text=True, check=True)
    tar = subprocess.run([*ssh_base(a), f"tar -C {rdir} -czf - . ; rm -rf {rdir}"], capture_output=True)
    if tar.returncode:
        sys.exit(f"FAIL: {tar.stderr.decode()[:300]}")
    subprocess.run(["tar", "-xzf", "-", "-C", str(dest)], input=tar.stdout, check=True)
    print(f"Saved to {dest}")
    for f in sorted(dest.iterdir()):
        print(f"  {f.stat().st_size:>10}  {f.name}")
    print("Bring this folder back and ask Claude to analyse it.")


GATHER = r"""
echo '##STATE'; curl -s -m 8 localhost:8000/api/state
echo; echo '##DIAG'; curl -s -m 8 localhost:8000/api/diagnostics
echo; echo '##EXTRA'
echo "booted: $(uptime -s)   now: $(date -Is)"
echo "carrier_changes: $(cat /sys/class/net/$(ip route show default | awk '/default/{print $5;exit}')/carrier_changes 2>/dev/null)"
sudo journalctl -t netwatch -n 1 --no-pager -o cat 2>&1
echo "netwatch samples with packet loss this boot: $(sudo journalctl -t netwatch -b --no-pager -o cat | grep -c 'loss=[1-9]')"
"""

EXPECTED_WLED = 5


def _j(text):
    import json
    try:
        return (json.loads(text) or {}).get("data") or {}
    except ValueError:
        return {}


def status(a):
    out = subprocess.run([*ssh_base(a), "sh -s"], input=GATHER, text=True, capture_output=True)
    if out.returncode:
        sys.exit(f"FAIL: {out.stderr.strip()[:300]}")
    parts = {}
    cur = None
    for line in out.stdout.splitlines():
        if line.startswith("##"):
            cur = line[2:]
            parts[cur] = []
        elif cur:
            parts[cur].append(line)
    state = _j("\n".join(parts.get("STATE", [])))
    diag = _j("\n".join(parts.get("DIAG", [])))
    if not state and not diag:
        sys.exit("FAIL: brain API gave nothing (is shadow-brain running?)")

    hw = state.get("hardware") or {}
    bad = []

    def dev(name, d):
        d = d or {}
        ok = bool(d.get("connected"))
        if not ok:
            bad.append(name)
        err = d.get("last_error")
        print(f"  [{'ok' if ok else 'DOWN'}] {name:<10} {d.get('device_name') or ''} {('ERR: ' + str(err)) if err and not ok else ''}")

    print("== arena:", (state.get("arena") or {}).get("state") or (state.get("arena") or {}))
    print("== devices")
    dev("bag (BLE)", hw.get("ble"))
    dev("mic/audio", hw.get("audio"))
    for k, v in (hw.get("health") or {}).items():
        if isinstance(v, dict) and "connected" in v and k not in ("ble", "audio", "wled", "tasmota", "music"):
            dev(k, v)
    for t in hw.get("tasmota") or []:
        dev(f"plug {t.get('name')}", t)

    ctrls = {c.get("ip"): c for c in diag.get("controllers") or []}
    print(f"== WLED controllers (expect {EXPECTED_WLED}, {len(hw.get('wled') or ctrls)} seen)")
    print("  ip              up   http ms (now/max)  rssi  failed polls  reboots  send err")
    for w in hw.get("wled") or []:
        c = ctrls.get(w.get("ip"), {})
        if not w.get("connected"):
            bad.append(f"wled {w.get('ip')}")
        f = lambda v, fmt="{}": "-" if v is None else fmt.format(v)
        print(f"  {w.get('ip', '?'):<15} {'ok ' if w.get('connected') else 'DOWN'} "
              f"{f(c.get('poll_ms'), '{:.0f}'):>6}/{f(c.get('poll_ms_max'), '{:.0f}'):<6}       "
              f"{f(c.get('wifi_rssi')):>5} {f(c.get('polls_failed')):>8} {f(c.get('reboots')):>10} {f(c.get('send_errors_total')):>9}")
    if len(hw.get("wled") or ctrls) < EXPECTED_WLED:
        bad.append("fewer WLED controllers than expected")

    sysr = diag.get("system") or {}
    print("== Pi")
    print(f"  temp {sysr.get('temp_c')} C | cpu {sysr.get('cpu_pct')}% (busiest core {sysr.get('busiest_core_pct')}%) | "
          f"free mem {sysr.get('mem_available_mb')} MB | brain {sysr.get('brain_cpu_pct')}% cpu, {sysr.get('brain_rss_mb')} MB")
    print(f"  throttled: {sysr.get('throttled')}")
    rt = diag.get("realtime") or {}
    au = diag.get("audio") or {}
    print("== reaction (LED loop and audio; idle outside a game)")
    print(f"  realtime: {rt if rt else 'idle'}")
    print(f"  audio: max gap {au.get('max_gap_ms')} ms, rate {au.get('capture_rate')}/{au.get('nominal_rate')}")
    print("== brain verdict:", diag.get("level"), "|", "; ".join(diag.get("issues") or []) or "no issues")
    print("== link/router")
    print("  " + "\n  ".join(parts.get("EXTRA", [])))
    print("\nSUMMARY:", "ALL CONNECTED" if not bad else "PROBLEM: " + ", ".join(bad))
    sys.exit(1 if bad else 0)


def sample(a):
    """Record labelled mic clips on the station (brain API) and copy them to clips/<label>/ for offline eval."""
    import json
    print(f"Recording {a.count} x {a.seconds:g} s clips labelled '{a.label}' (keep the scene steady: e.g. music only, nobody shouting)")
    body = json.dumps({"reason": a.label, "seconds": a.seconds, "raw": True})
    for i in range(a.count):
        r = remote(a, f"curl -s -m {a.seconds + 15:g} -H 'Content-Type: application/json' -d {shlex.quote(body)} "
                      "localhost:8000/api/audio/clip", capture_output=True)
        print(f"  clip {i + 1}/{a.count}: {r.stdout.strip()[:200] or r.stderr.strip()[:200]}")
        time.sleep(1)
    dest = BRAIN_RS / "clips" / a.label
    dest.mkdir(parents=True, exist_ok=True)
    rsh = "ssh " + " ".join(shlex.quote(x) for x in ssh_base(a)[1:-1])
    subprocess.run(["rsync", "-a", "-e", rsh, "--include", f"*_{a.label}*", "--exclude", "*",
                    f"{a.user}@{a.host}:/opt/shadow-brain/clips/", f"{dest}/"], check=True)
    print(f"Copied to {dest}: {len(list(dest.glob('*.wav')))} wav files")


def tune(a):
    """Set arena (game) tunables live through the brain API, save them to the DB, and print the result."""
    import json
    body = {}
    for kv in a.set:
        k, _, v = kv.partition("=")
        try:
            body[k] = json.loads(v)
        except ValueError:
            body[k] = v
    keys = list(body)
    get = lambda r: (json.loads(r.stdout or "{}").get("data") or {})
    cur = lambda: remote(a, "curl -s -m 8 localhost:8000/api/arena/tuning", capture_output=True)
    before = get(cur())
    vals = lambda d: {k: (d.get("live") or d.get("values") or d.get("current") or d).get(k) for k in keys}
    print("before:", vals(before))
    r = remote(a, f"curl -s -m 8 -H 'Content-Type: application/json' -d {shlex.quote(json.dumps(body))} "
                  "localhost:8000/api/arena/tuning", capture_output=True)
    res = json.loads(r.stdout or "{}")
    if not res.get("success"):
        sys.exit(f"FAIL: brain refused: {r.stdout.strip()[:400]} {r.stderr.strip()[:200]}")
    print("live now:", vals(res.get("data") or {}))
    if a.no_save:
        print("NOT saved (--no-save): a brain restart goes back to the saved values")
        return
    r = remote(a, "curl -s -m 8 -X POST localhost:8000/api/arena/tuning/save", capture_output=True)
    res = json.loads(r.stdout or "{}")
    if not res.get("success"):
        sys.exit(f"FAIL: save refused: {r.stdout.strip()[:400]}")
    print("saved:", vals(res.get("data") or {}))
    print("modified from defaults:", (res.get("data") or {}).get("modified"))
    print("readouts:", (res.get("data") or {}).get("readouts"))


KEEP = ("PunchDetected", "PunchScored", "ShoutDetected", "StationDirection", "StationRadar", "StateChanged", "ArenaStateChanged")


def capture(a):
    """Record the brain's event stream (punch power, shouts, state changes) until Ctrl-C."""
    dest = Path.cwd() / "station-logs"
    dest.mkdir(exist_ok=True)
    f = dest / f"events-{a.host}-{time.strftime('%Y%m%d-%H%M%S')}.sse"
    print(f"Recording to {f}\nPunch / shout now. Ctrl-C to stop.")
    p = subprocess.Popen([*ssh_base(a), "curl -sN localhost:8000/api/events"], stdout=subprocess.PIPE, text=True)
    n = 0
    try:
        with open(f, "w") as out:
            ev = None
            # keep the whole stream (no filter to get wrong); print only the game events
            for line in p.stdout:
                out.write(f"{time.strftime('%H:%M:%S')} {line}")
                out.flush()
                if line.startswith("event:"):
                    ev = line.split(":", 1)[1].strip()
                elif line.startswith("data:") and ev in ("PunchDetected", "PunchScored", "ShoutDetected", "StateChanged"):
                    n += 1
                    print(f"  {ev}: {line[5:].strip()[:160]}")
    except KeyboardInterrupt:
        pass
    finally:
        p.terminate()
    print(f"\n{n} punch/shout events saved to {f}")


def main():
    from _runlog import tee_to_log
    tee_to_log()
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = p.add_subparsers(dest="cmd", required=True)
    for name, fn in (("setup", setup), ("pull", pull), ("status", status), ("capture", capture)):
        s = sub.add_parser(name)
        if name == "setup":
            s.add_argument("--sync", default="1min", help="journald sync interval (1min during the event; 5min spares the SD)")
        s.add_argument("host")
        s.add_argument("--user", default="warrior")
        s.add_argument("--ssh-opt", action="append", default=[])
        s.set_defaults(fn=fn)
    sm = sub.add_parser("sample", help="record labelled clips (e.g. music only) and copy them back")
    sm.add_argument("host")
    sm.add_argument("--label", default="music")
    sm.add_argument("--count", type=int, default=6)
    sm.add_argument("--seconds", type=float, default=5)
    sm.add_argument("--user", default="warrior")
    sm.add_argument("--ssh-opt", action="append", default=[])
    sm.set_defaults(fn=sample)
    tn = sub.add_parser("tune", help="set arena tunables live and save them: tune <host> key=value ...")
    tn.add_argument("host")
    tn.add_argument("set", nargs="+", metavar="key=value")
    tn.add_argument("--no-save", action="store_true")
    tn.add_argument("--user", default="warrior")
    tn.add_argument("--ssh-opt", action="append", default=[])
    tn.set_defaults(fn=tune)
    a = p.parse_args()
    a.fn(a)


if __name__ == "__main__":
    main()
