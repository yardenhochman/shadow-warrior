#!/usr/bin/env python3
# /// script
# requires-python = ">=3.9"
# ///
"""Download the fight playlist as MP3s, loudness-normalised to -14 LUFS.

    uv run music/fetch.py [OUT_DIR] [--list music/candidates.tsv]

Reads music/playlist.tsv (youtube-id<TAB>file<TAB>title; `#` lines are comments), downloads every
track that is missing from OUT_DIR/raw/ with yt-dlp, then evens out the loudness with
brain-rs/deploy/normalize_music.py (plain gain to -14 LUFS, limited only where the peak would pass
-1 dBTP) and puts the normalised MP3s in OUT_DIR. Originals stay in OUT_DIR/raw/, so re-running only
fetches what is missing. OUT_DIR defaults to this folder. `--list` (or $LIST) picks another list,
e.g. the candidates:  uv run music/fetch.py music/candidates --list music/candidates.tsv

Audio is not committed (copyright); run this on each machine. Needs yt-dlp, ffmpeg and uv.
Exit status 1 if any download failed (the others are still processed).
"""
import argparse
import os
import shutil
import subprocess
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
NORMALIZE = HERE.parent / "brain-rs" / "deploy" / "normalize_music.py"


def read_list(path: Path):
    """(youtube_id, file, title) rows of a playlist tsv."""
    rows = []
    for line in path.read_text(encoding="utf-8").splitlines():
        if not line.strip() or line.startswith("#"):
            continue
        cols = line.split("\t")
        if len(cols) < 2 or not cols[0].strip():
            continue
        rows.append((cols[0].strip(), cols[1].strip(), cols[2].strip() if len(cols) > 2 else ""))
    return rows


def need_tools():
    missing = [t for t in ("yt-dlp", "ffmpeg", "uv") if shutil.which(t) is None]
    if missing:
        sys.exit(f"missing tools: {', '.join(missing)}")


def download(raw: Path, out: Path, rows):
    """Fetch the tracks not in raw/ yet. Returns the titles that failed."""
    failed = []
    for yt_id, name, title in rows:
        have = raw / name
        # older fetches kept the unnormalised download in OUT_DIR: move it to raw/ instead of re-downloading
        if not (have.exists() and have.stat().st_size) and (out / name).exists() and (out / name).stat().st_size:
            shutil.move(str(out / name), str(have))
        if have.exists() and have.stat().st_size:
            print(f"have  {name}")
            continue
        print(f"fetch {name}  ({title})", flush=True)
        r = subprocess.run(
            ["yt-dlp", "-q", "--no-warnings", "-x", "--audio-format", "mp3", "--audio-quality", "2",
             "-o", str(raw / (Path(name).stem + ".%(ext)s")), "--", yt_id])
        if r.returncode != 0:
            print(f"  failed: {title}", file=sys.stderr)
            failed.append(title or name)
    return failed


def normalise(raw: Path, out: Path):
    if not any(f.is_file() and f.stat().st_size for f in raw.glob("*.mp3")):
        print("nothing downloaded: no loudness pass", file=sys.stderr)
        return
    print("normalising loudness...", flush=True)
    subprocess.run(["uv", "run", str(NORMALIZE), str(raw), "--format", "mp3"], check=True)
    normalized = raw / "normalized"
    if normalized.is_dir():
        for f in sorted(normalized.glob("*.mp3")):
            os.replace(f, out / f.name)
        normalized.rmdir()


def main():
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("out", nargs="?", default=str(HERE), help="folder for the MP3s (default: music/)")
    ap.add_argument("--list", default=os.environ.get("LIST") or str(HERE / "playlist.tsv"),
                    help="tsv to fetch (default: music/playlist.tsv, or $LIST)")
    a = ap.parse_args()
    need_tools()
    out = Path(a.out).resolve()
    raw = out / "raw"
    raw.mkdir(parents=True, exist_ok=True)
    failed = download(raw, out, read_list(Path(a.list)))
    normalise(raw, out)
    if failed:
        print(f"{len(failed)} download(s) failed: {', '.join(failed)}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
