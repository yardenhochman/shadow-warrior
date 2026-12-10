#!/usr/bin/env python3
# /// script
# requires-python = ">=3.9"
# ///
"""Build brain-rs for aarch64 and install it on a station as a systemd service.

    uv run deploy/deploy.py shadow-brain.local
    uv run deploy/deploy.py 10.0.0.28 --ssh-opt HostKeyAlias=10.0.0.27 --config

Layout on the station: /opt/shadow-brain/{shadow-warrior-brain,config.yaml,src/web,
shadow_warrior.db,...}, run by the unit deploy/shadow-brain.service. The station
keeps its configuration in SQLite (shadow_warrior.db, next to the binary); config.yaml is only a
seed, copied on the first install and imported by the brain on its first start. Deploys never touch
the database. --config copies the repo config.yaml and runs `config import` on it (it replaces
the sections the file contains).

Every deploy also (re)installs the field helpers `speaker-scan/-pair/-status/-done` (deploy/speaker-helpers.sh, a
managed block in the ssh user's ~/.bash_aliases) and the login banner listing them (Armbian only). They name no
adapter: the speaker CLI uses the station's stored `speaker.adapter`, so each Pi keeps its own.

Music metadata (`music/segments.json`, `loudness.json`, `beats.json`, `schedule.json`) always goes along into
`<dir>/music/` (the brain's playlist_dir; the MP3s are not deployed here). `loudness.json` is
re-measured first for every track whose section changed (music/package.py) and the deploy stops
before touching the station if that fails. `--stage-music DIR` only does that packaging into a local
folder (no build, no ssh): the way to test it. `--no-music-meta` skips it.

Sound cue files (SOUND_FILES, kept in `music/` and not in git) go to `<dir>/sounds/` (the brain's default
`sound.dir`): `shout-shout.mp3` plays on STANDBY -> SHOUT, `fight.mp3` on SHOUT -> FIGHT (docs/SOUND.md). A
missing one stops the deploy before anything is built or copied (a fresh worktree has no `music/*.mp3`: copy them
in, or pass --no-sounds to leave the station's sounds/ as it is). Both cues are in the built-in config, but a station whose database
already stores `sound.enabled: false` stays silent until it is set to true (docs/SOUND.md, "Station setup").
"""
import argparse
import pathlib
import shlex
import subprocess
import sys
import tempfile

ROOT = pathlib.Path(__file__).resolve().parent.parent
PACKAGE = ROOT.parent / "music/package.py"
BIN = ROOT / "target/aarch64-unknown-linux-gnu/release/shadow-warrior-brain"
STAGE = ".shadow-brain-stage"  # in the ssh user's home
SOUND_FILES = [ROOT.parent / "music" / f for f in ("shout-shout.mp3", "fight.mp3")]  # -> <dir>/sounds/


def git_stamp() -> str:
    """`abc123def` or `abc123def-dirty` (tracked files changed): becomes BRAIN_GIT_SHA in the build (build.rs)."""
    def git(*args):
        return subprocess.run(["git", "-C", str(ROOT), *args], capture_output=True, text=True)
    head = git("rev-parse", "--short=9", "HEAD")
    if head.returncode != 0:
        return "unknown"
    return head.stdout.strip() + ("-dirty" if git("diff", "--quiet", "HEAD").returncode else "")


def run(cmd, **kw):
    print("+", " ".join(shlex.quote(c) for c in cmd), flush=True)
    return subprocess.run(cmd, check=True, **kw)


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("host", nargs="?")
    ap.add_argument("--stage-music", metavar="DIR", help="only package the music metadata (fresh loudness.json) into DIR and exit")
    ap.add_argument("--no-music-meta", action="store_true", help="do not deploy segments/loudness/beats/schedule.json")
    ap.add_argument("--user", default="warrior", help="ssh login and service user (default: warrior)")
    ap.add_argument("--dir", default="/opt/shadow-brain")
    ap.add_argument("--ssh-opt", action="append", default=[], help="extra ssh -o option, e.g. HostKeyAlias=...")
    ap.add_argument("--image", default="brain-build", help="podman build image (see `just image`)")
    ap.add_argument("--no-build", action="store_true", help="deploy the existing release binary")
    ap.add_argument("--config", action="store_true", help="copy config.yaml to the station and `config import` it into the database (replaces the sections it contains)")
    ap.add_argument("--no-restart", action="store_true")
    ap.add_argument("--no-sounds", action="store_true", help="do not copy the sound cue files (SOUND_FILES); the station keeps what it has")
    a = ap.parse_args()

    if a.stage_music:
        run([sys.executable, str(PACKAGE), a.stage_music])
        return
    if not a.host:
        ap.error("host is required")
    missing = [] if a.no_sounds else [f for f in SOUND_FILES if not f.exists()]
    if missing:  # gitignored, so absent in a fresh worktree; the brain would log `No such file` on every cue
        sys.exit("missing sound cue file(s): " + ", ".join(map(str, missing)) + "\ncopy them into music/ or pass --no-sounds")
    music_stage = None
    if not a.no_music_meta:  # before anything touches the station: a stale loudness.json aborts here
        music_stage = tempfile.mkdtemp(prefix="sw-music-meta-")
        run([sys.executable, str(PACKAGE), music_stage])

    target = f"{a.user}@{a.host}"
    ssh_opts = ["-o", "BatchMode=yes"] + [x for o in a.ssh_opt for x in ("-o", o)]
    ssh = ["ssh", *ssh_opts, target]
    rsh = "ssh " + " ".join(shlex.quote(o) for o in ssh_opts)

    if not a.no_build:
        run(["podman", "run", "--rm", "-e", f"BRAIN_GIT_SHA={git_stamp()}",
             "-v", f"{ROOT.parent}:/project", "-w", "/project/brain-rs", a.image,
             "cargo", "build", "--release", "--target", "aarch64-unknown-linux-gnu"])
    if not BIN.exists():
        sys.exit(f"missing {BIN}; build first")

    uid = subprocess.run(ssh + [f"id -u {shlex.quote(a.user)}"], check=True, capture_output=True, text=True).stdout.strip()
    unit = (ROOT / "deploy/shadow-brain.service").read_text().replace("@USER@", a.user).replace("@UID@", uid)
    run(ssh + [f"mkdir -p ~/{STAGE}/src"])
    run(ssh + [f"cat > ~/{STAGE}/shadow-brain.service"], input=unit, text=True)
    helpers = (ROOT / "deploy/speaker-helpers.sh").read_text().replace("@DIR@", a.dir)
    run(ssh + [f"cat > ~/{STAGE}/speaker-helpers.sh"], input=helpers, text=True)
    run(["rsync", "-az", "-e", rsh, str(ROOT / "deploy/motd-shadow-brain"), f"{target}:{STAGE}/"])
    run(["rsync", "-az", "-e", rsh, str(BIN), str(ROOT / "config.yaml"), f"{target}:{STAGE}/"])
    run(["rsync", "-az", "--delete", "-e", rsh, str(ROOT / "src/web"), f"{target}:{STAGE}/src/"])
    if music_stage:
        run(["rsync", "-az", "--delete", "-e", rsh, music_stage + "/", f"{target}:{STAGE}/music-meta/"])
    run(ssh + [f"rm -rf ~/{STAGE}/sounds && mkdir -p ~/{STAGE}/sounds"])
    if not a.no_sounds:
        run(["rsync", "-az", "-e", rsh, *map(str, SOUND_FILES), f"{target}:{STAGE}/sounds/"])

    d, u = shlex.quote(a.dir), shlex.quote(a.user)
    steps = [
        f"sudo install -d -o {u} -g {u} {d} {d}/src",
        f"sudo systemctl stop shadow-brain 2>/dev/null || true",
        f"sudo install -m 755 -o {u} -g {u} ~/{STAGE}/shadow-warrior-brain {d}/",
        f"sudo rsync -a --delete --chown={u}:{u} ~/{STAGE}/src/web {d}/src/",
        # config.yaml is only the first-boot seed; the live configuration is in the database.
        f"[ -f {d}/config.yaml ] || sudo install -m 644 -o {u} -g {u} ~/{STAGE}/config.yaml {d}/config.yaml",
        *([f"sudo install -d -o {u} -g {u} {d}/music", f"sudo install -m 644 -o {u} -g {u} ~/{STAGE}/music-meta/*.json {d}/music/"] if music_stage else []),
        # Sound cues: added or replaced, never deleted (like the MP3s in music/).
        f"sudo install -d -o {u} -g {u} {d}/sounds",
        f"{{ [ -z \"$(ls -A ~/{STAGE}/sounds)\" ] || sudo install -m 644 -o {u} -g {u} ~/{STAGE}/sounds/* {d}/sounds/; }}",
        f"sudo install -m 644 ~/{STAGE}/shadow-brain.service /etc/systemd/system/shadow-brain.service",
        *([f"cd {d} && sudo -u {u} ./shadow-warrior-brain config import ~/{STAGE}/config.yaml"] if a.config else []),
        # Field helpers: speaker-scan/-pair/-status/-done in ~/.bash_aliases (managed block, replaced on every
        # deploy) and a login banner on Armbian. They name no adapter: the CLI uses the stored speaker.adapter.
        "touch ~/.bash_aliases",
        f"sed -i '/>>> shadow-brain speaker helpers/,/<<< shadow-brain speaker helpers/d' ~/.bash_aliases",
        f"cat ~/{STAGE}/speaker-helpers.sh >> ~/.bash_aliases",
        f"{{ [ ! -d /etc/update-motd.d ] || sudo install -m 755 ~/{STAGE}/motd-shadow-brain /etc/update-motd.d/40-shadow-brain; }}",
        "sudo systemctl daemon-reload",
        "sudo systemctl enable shadow-brain",
        # PipeWire (the microphone and speaker output) is a user service: without lingering it does not
        # start after a power cut until someone logs in. Idempotent. Bluetooth must start on boot too.
        f"sudo loginctl enable-linger {u}",
        "sudo systemctl enable bluetooth",
    ]
    if not a.no_restart:
        steps.append("sudo systemctl restart shadow-brain")
    run(ssh + [" && ".join(steps)])

    if not a.no_restart:
        run(ssh + ["sleep 8; systemctl is-active shadow-brain; "
                   "sudo journalctl -u shadow-brain -n 8 --no-pager -o cat | sed 's/\\x1b\\[[0-9;]*m//g' | cut -c1-200"])


if __name__ == "__main__":
    main()
