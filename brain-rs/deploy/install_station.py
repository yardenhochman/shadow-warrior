#!/usr/bin/env -S uv run
# /// script
# requires-python = ">=3.9"
# ///
"""One-shot station install (issue #14): build online, then install offline.

    uv run deploy/install_station.py build               # at home / on a hotspot (needs internet)
    uv run deploy/install_station.py install <station>   # connected to the station's router (no internet)

`install` does, in order, and stops at the first failure:
  1. preflight: release binary exists and is stamped with HEAD, tree clean (no -dirty)
  2. on the station: record running version, stop brain, back up binary/DB/unit/config into
     ~/backup-<timestamp>/ (restarts the brain right after, even if the backup fails)
  3. deploy.py --no-build (never --config: that would wipe wled.controllers and the on-site tuning)
  4. post-install checks from issue #14, then the manual game checklist

Save any live dashboard tuning BEFORE running install: the brain restarts and unsaved values are lost.
"""
import argparse
import shlex
import subprocess
import sys
import time
from pathlib import Path

BRAIN_RS = Path(__file__).resolve().parent.parent
TARGET = "aarch64-unknown-linux-gnu"
BINARY = BRAIN_RS / "target" / TARGET / "release" / "shadow-warrior-brain"


def sh(cmd, **kw):
    return subprocess.run(cmd, text=True, **kw)


def git(*args):
    return sh(["git", "-C", str(BRAIN_RS), *args], capture_output=True).stdout.strip()


def sha():
    return git("rev-parse", "--short=9", "HEAD")


def dirty():
    # same rule as the build stamp: tracked-file changes only
    return bool(git("status", "--porcelain", "--untracked-files=no"))


def die(msg):
    print(f"\nFAIL: {msg}", file=sys.stderr)
    sys.exit(1)


def build(_a):
    if dirty():
        die("tracked files modified: the build would be stamped -dirty. Commit or stash first.")
    sh(["git", "-C", str(BRAIN_RS), "pull", "--ff-only"], check=True)
    if sh(["podman", "info"], capture_output=True).returncode != 0:
        sh(["podman", "machine", "start"], check=True)
    if sh(["podman", "image", "exists", "brain-build"]).returncode != 0:
        sh(["podman", "build", "-t", "brain-build", "-f", "Dockerfile.build", "."], cwd=BRAIN_RS, check=True)
    sh(
        ["podman", "run", "--rm", "-e", f"BRAIN_GIT_SHA={sha()}", "-v", f"{BRAIN_RS.parent}:/project",
         "-w", "/project/brain-rs", "brain-build", "cargo", "build", "--release", "--target", TARGET],
        check=True,
    )
    print(f"\nBuilt {sha()}. Now connect to the station's router and run: install <station>")


def install(a):
    want = sha()
    print(f"== 1. preflight (HEAD {want})")
    if not BINARY.exists():
        die(f"{BINARY} missing: run `build` first (online)")
    if want.encode() not in BINARY.read_bytes():
        die(f"binary is not stamped {want}: HEAD moved since the build. Run `build` again (online).")
    if dirty():
        die("tracked files modified: deploy would stamp -dirty")
    print("ok")

    ssh_opts = ["-o", "BatchMode=yes", "-o", "ConnectTimeout=10"] + [x for o in a.ssh_opt for x in ("-o", o)]
    target = f"{a.user}@{a.host}"

    def ssh(script, check=True):
        r = sh(["ssh", *ssh_opts, target, script], capture_output=True)
        if check and r.returncode:
            die(f"ssh failed ({r.returncode}): {r.stderr.strip() or r.stdout.strip()}")
        return r

    ssh("true")  # reachable and key auth works, before touching anything

    print("== 2. record + back up on the station")
    ts = time.strftime("%Y%m%d-%H%M%S")
    bak = f"~/backup-{ts}"
    before = ssh("curl -s localhost:8000/api/version", check=False).stdout.strip()
    print(f"running now: {before or '(no answer / 404: build from before 8.12)'}")
    ssh(f"mkdir -p {bak}")
    backup = ssh(
        f"set -e; cd /opt/shadow-brain; sudo systemctl stop shadow-brain; "
        f"cp -a shadow-warrior-brain {bak}/shadow-warrior-brain.prev; "
        f"cp -a shadow_warrior.db* {bak}/; "
        f"cp -a /etc/systemd/system/shadow-brain.service {bak}/shadow-brain.service.prev; "
        f"./shadow-warrior-brain config dump > {bak}/config-before.yaml",
        check=False,
    )
    ssh("sudo systemctl start shadow-brain", check=False)  # never leave the station stopped
    if backup.returncode:
        die(f"backup failed, nothing deployed: {backup.stderr.strip()}")
    print(f"backed up to {a.host}:{bak}")

    print("== 3. deploy (plain, no --config)")
    cmd = ["uv", "run", str(BRAIN_RS / "deploy" / "deploy.py"), a.host, "--no-build", "--user", a.user]
    for o in a.ssh_opt:
        cmd += ["--ssh-opt", o]
    if sh(cmd, cwd=BRAIN_RS).returncode:
        die(f"deploy failed. Station still has its backup in {bak}; rollback below.")

    print("== 4. checks")
    time.sleep(8)  # brain restart + music load
    failures = []

    def check(name, ok, detail=""):
        print(f"[{'ok' if ok else 'FAIL'}] {name}" + (f"  {detail}" if detail and not ok else ""))
        if not ok:
            failures.append(name)

    ver = ssh("curl -s localhost:8000/api/version", check=False).stdout.strip()
    check(f"/api/version has {want}, no -dirty", want in ver and "dirty" not in ver, ver)
    pre = ssh("curl -s localhost:8000/api/led/presets", check=False).stdout
    check('/api/led/presets has "fight_look":"neon_dojo"', '"fight_look":"neon_dojo"' in pre.replace(" ", ""))
    check("systemctl is-active shadow-brain", ssh("systemctl is-active shadow-brain", check=False).stdout.strip() == "active")
    # whole current boot: the start-up lines scroll out of a short tail within seconds
    jr = ssh("sudo journalctl -u shadow-brain -b --no-pager -o cat", check=False).stdout
    check("journal: 'Loaded 28 tracks'", "Loaded 28 tracks" in jr)
    check("journal: no 'FATAL panic'", "FATAL panic" not in jr)
    mp3 = ssh("ls /opt/shadow-brain/music/*.mp3", check=False).stdout.split()
    check("music: 28 MP3s on the station", len(mp3) == 28, f"found {len(mp3)}")
    check("music: no Heilung (05) file", not any("heilung" in m.lower() for m in mp3))
    cfg = ssh("cd /opt/shadow-brain && ./shadow-warrior-brain config dump", check=False).stdout
    check("config: fight_look neon_dojo", "fight_look: neon_dojo" in cfg)
    check("config: shout_lab_look true", "shout_lab_look: true" in cfg)
    check("config: cooldown_light 1", "cooldown_light: 1" in cfg)
    check("config: no 'v2: 0' / 'useScene' in punch_fx/shout_fx", "v2: 0" not in cfg and "useScene" not in cfg)
    ctrl = [l for l in cfg.splitlines() if "controllers" in l]
    check("config: wled.controllers not emptied", not any(l.strip().endswith("[]") for l in ctrl), "; ".join(ctrl))

    rb = (
        f"ssh {' '.join(shlex.quote(x) for x in ssh_opts)} {target} 'sudo systemctl stop shadow-brain; "
        f"sudo install -m 755 -o {a.user} -g {a.user} {bak}/shadow-warrior-brain.prev /opt/shadow-brain/shadow-warrior-brain; "
        f"sudo install -m 644 {bak}/shadow-brain.service.prev /etc/systemd/system/shadow-brain.service; "
        f"sudo systemctl daemon-reload && sudo systemctl start shadow-brain'"
    )
    print("\nManual: play one full game. STANDBY green breath; SHOUT yellow fill + end sequence; FIGHT in Neon dojo "
          "(flash, white ring by power, 5 s beat dance, 5th-punch wave); COOLDOWN yellow drain + music fade.")
    print(f"\nRollback (binary + unit, offline):\n  {rb}")
    print(f"Config/DB backup: {a.host}:{bak}/  (stop service, cp shadow_warrior.db* back to /opt/shadow-brain/)")
    if failures:
        die(f"{len(failures)} check(s) failed: {', '.join(failures)}")
    print(f"\nINSTALLED {want} on {a.host}. All automatic checks passed.")


def main():
    from _runlog import tee_to_log
    tee_to_log()
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = p.add_subparsers(dest="cmd", required=True)
    sub.add_parser("build", help="pull main and build the release binary (needs internet)").set_defaults(fn=build)
    i = sub.add_parser("install", help="back up, deploy and verify (offline)")
    i.add_argument("host")
    i.add_argument("--user", default="warrior")
    i.add_argument("--ssh-opt", action="append", default=[], help="extra ssh -o option, e.g. HostKeyAlias=...")
    i.set_defaults(fn=install)
    a = p.parse_args()
    a.fn(a)


if __name__ == "__main__":
    main()
