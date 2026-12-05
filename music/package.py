#!/usr/bin/env python3
"""Collect the music metadata a station needs next to the MP3s, with a fresh loudness.json.

    music/package.py DEST [--music-dir DIR]

Re-measures every stale loudness entry (missing, or measured over another section than
segments.json now; music/measure_loudness.py --refresh), then copies segments.json, loudness.json,
beats.json and schedule.json (which event day each track plays on) into DEST. Exits 1 and copies nothing when an entry stays stale (ffmpeg failed, or
the MP3 is not on this machine): a station must never get a loudness.json that disagrees with
its segments.json. Used by brain-rs/deploy/deploy.py; simulator/live/pi/deploy.sh runs the refresh
before its rsync of the whole music/ folder.
"""
import argparse, logging, shutil, sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import measure_loudness as ml  # noqa: E402

FILES = ("segments.json", "loudness.json", "beats.json", "schedule.json")


def package(dest: Path, music_dir: Path = HERE):
    failed = ml.refresh(music_dir, strict=True)
    if failed:
        raise SystemExit(f"music/package: loudness.json is stale for {', '.join(failed)}; nothing packaged")
    stale, missing = ml.stale_files(music_dir)
    if stale or missing:  # refresh said fine but the files still disagree: do not ship
        raise SystemExit(f"music/package: loudness.json still stale for {', '.join(stale + missing)}; nothing packaged")
    dest.mkdir(parents=True, exist_ok=True)
    copied = []
    for name in FILES:
        if (music_dir / name).exists():
            shutil.copy2(music_dir / name, dest / name)
            copied.append(name)
    return copied


if __name__ == "__main__":
    logging.basicConfig(level=logging.INFO, format="%(message)s")
    ap = argparse.ArgumentParser()
    ap.add_argument("dest")
    ap.add_argument("--music-dir", default=str(HERE))
    a = ap.parse_args()
    print("packaged:", ", ".join(package(Path(a.dest), Path(a.music_dir))))
