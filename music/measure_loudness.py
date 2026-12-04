#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.10"
# ///
"""Measure every fight track and write music/loudness.json (per-track gain).

For each track in playlist.tsv and candidates.tsv: EBU R128 integrated loudness and true peak
(ffmpeg loudnorm, first pass) over the section that plays (segments.json start/end; whole
track if none). gain_db brings it to TARGET_LUFS, capped so the true peak stays <= PEAK_CEIL_DBTP.
The audio files are never changed; the sim (GainNode) and brain-rs apply gain_db at playback.

  music/measure_loudness.py                   # all tracks, segments from music/segments.json
  music/measure_loudness.py --segments PATH   # use another segments.json
  music/measure_loudness.py --check           # no measuring: verify loudness.json is level
  music/measure_loudness.py --refresh         # measure only stale/missing tracks (see below)
  music/measure_loudness.py --stale           # list stale tracks, measure nothing; exit 1 if any

Every entry stores the `section` it was measured over ({"start": s, "end": s|null}). An entry is
stale when it is missing, has no `section`, or its section differs from segments.json now.
The live bridge runs the refresh by itself after each pick is saved on the song page
(simulator/live/bridge.py); the deploy scripts run `--refresh --strict` before packaging.
Run the full measurement when tracks change. Needs ffmpeg and the MP3s (music/fetch.sh).
"""
import argparse, json, logging, os, re, subprocess, sys, tempfile
from pathlib import Path

log = logging.getLogger("loudness")

HERE = Path(__file__).resolve().parent
TARGET_LUFS = -14.0
PEAK_CEIL_DBTP = -1.0
TOLERANCE_LU = 1.0


def tracks(tsv: Path, folder: Path):
    if not tsv.exists():
        return
    for line in tsv.read_text().splitlines():
        cols = line.split("\t")
        if line.startswith("#") or len(cols) < 3:
            continue
        yield cols[1].strip(), folder


def section_of(seg):
    """Normalized section a measurement covers: {"start": s, "end": s|null}."""
    seg = seg or {}
    end = seg.get("end")
    return {"start": round(float(seg.get("start") or 0), 2), "end": None if end is None else round(float(end), 2)}


def measure(path: Path, seg):
    cmd = ["nice", "ffmpeg", "-hide_banner", "-nostats"]
    start = (seg or {}).get("start") or 0
    end = (seg or {}).get("end")
    if start:
        cmd += ["-ss", str(start)]
    if end:
        cmd += ["-t", str(end - start)]
    cmd += ["-i", str(path), "-vn", "-af", "loudnorm=I=-14:TP=-1:print_format=json", "-f", "null", "-"]
    err = subprocess.run(cmd, capture_output=True, text=True).stderr
    m = re.search(r"\{[^{}]*\"input_i\"[^{}]*\}", err, re.S)
    if not m:
        raise RuntimeError(f"no loudnorm output for {path.name}: {err[-300:]}")
    j = json.loads(m.group(0))
    return float(j["input_i"]), float(j["input_tp"])


def gain_for(lufs, peak):
    return round(min(TARGET_LUFS - lufs, PEAK_CEIL_DBTP - peak), 2)


def level_problems(data, tolerance=TOLERANCE_LU):
    """Tracks whose loudness after gain is not within `tolerance` LU of the target and not at the peak cap."""
    bad = []
    for f, e in data.items():
        after = e["lufs"] + e["gain_db"]
        at_cap = abs(e["peak_dbtp"] + e["gain_db"] - PEAK_CEIL_DBTP) < 0.05
        if abs(after - TARGET_LUFS) > tolerance and not at_cap:
            bad.append((f, round(after, 2)))
    return bad


def track_files(music_dir: Path):
    """{file name: audio path or None (not downloaded)} for playlist.tsv and candidates.tsv."""
    out = {}
    for tsv, folder in ((music_dir / "playlist.tsv", music_dir), (music_dir / "candidates.tsv", music_dir / "candidates")):
        for file, fol in tracks(tsv, folder):
            path = fol / file
            if not path.exists() and (music_dir / "raw" / file).exists() and fol == music_dir:
                path = music_dir / "raw" / file
            out[file] = path if path.exists() else None
    return out


def read_json(path: Path):
    try:
        v = json.loads(path.read_text())
        return v if isinstance(v, dict) else {}
    except (OSError, ValueError):
        return {}


def stale_files(music_dir: Path, segs=None, data=None):
    """Tracks whose loudness entry is missing or was measured over another section than segments.json now.
    Returns (stale, unmeasurable): unmeasurable tracks have no audio file here and cannot be measured."""
    music_dir = Path(music_dir)
    segs = read_json(music_dir / "segments.json") if segs is None else segs
    data = read_json(music_dir / "loudness.json") if data is None else data
    stale, missing = [], []
    for file, path in sorted(track_files(music_dir).items()):
        e = data.get(file)
        if e is not None and e.get("section") == section_of(segs.get(file)):
            continue
        (stale if path else missing).append(file)
    return stale, missing


def update_entry(music_dir: Path, file: str, seg):
    """Measure one track over `seg` and store it in loudness.json (atomic, other entries kept).
    Returns (old gain_db or None, new gain_db)."""
    music_dir = Path(music_dir)
    path = track_files(music_dir).get(file)
    if path is None:
        raise RuntimeError(f"{file}: no audio file to measure")
    lufs, peak = measure(path, seg)
    out = music_dir / "loudness.json"
    data = read_json(out)
    old = (data.get(file) or {}).get("gain_db")
    data[file] = {"lufs": round(lufs, 2), "peak_dbtp": round(peak, 2), "gain_db": gain_for(lufs, peak), "section": section_of(seg)}
    fd, tmp = tempfile.mkstemp(dir=out.parent, prefix=".loudness.", suffix=".tmp")
    with os.fdopen(fd, "w") as f:
        f.write(json.dumps(data, indent=1, sort_keys=True) + "\n")
    os.replace(tmp, out)
    return old, data[file]["gain_db"]


def refresh(music_dir: Path, strict=False):
    """Measure every stale track. Returns the list of files that failed (strict: also unmeasurable ones)."""
    music_dir = Path(music_dir)
    segs = read_json(music_dir / "segments.json")
    stale, missing = stale_files(music_dir, segs)
    failed = []
    for file in stale:
        try:
            old, new = update_entry(music_dir, file, segs.get(file))
            log.info("re-measured %s: gain %s -> %+.2f dB (section %s)", file, "none" if old is None else f"{old:+.2f}", new, section_of(segs.get(file)))
        except Exception as e:  # noqa: BLE001
            log.error("re-measure of %s failed: %s; its old gain stays in loudness.json", file, e)
            failed.append(file)
    if strict:
        for file in missing:
            log.error("%s is not measured and has no audio file here", file)
        failed += missing
    return failed


def main():
    logging.basicConfig(level=logging.INFO, format="%(message)s")
    ap = argparse.ArgumentParser()
    ap.add_argument("--segments", default=str(HERE / "segments.json"))
    ap.add_argument("--out", default=str(HERE / "loudness.json"))
    ap.add_argument("--check", action="store_true")
    ap.add_argument("--refresh", action="store_true", help="measure only stale or missing tracks (in --dir)")
    ap.add_argument("--stale", action="store_true", help="list stale tracks and exit 1 if any")
    ap.add_argument("--strict", action="store_true", help="with --refresh: also fail for tracks that cannot be measured (no audio)")
    ap.add_argument("--dir", default=str(HERE), help="music folder for --refresh/--stale")
    a = ap.parse_args()
    out = Path(a.out)
    if a.stale:
        stale, missing = stale_files(Path(a.dir))
        for f in stale:
            print(f"STALE {f}")
        for f in missing:
            print(f"STALE (no audio here) {f}")
        sys.exit(1 if stale or missing else 0)
    if a.refresh:
        failed = refresh(Path(a.dir), strict=a.strict)
        if failed:
            print(f"loudness refresh failed for {len(failed)} track(s): {', '.join(failed)}", file=sys.stderr)
            sys.exit(1)
        sys.exit(0)
    if a.check:
        data = json.loads(out.read_text())
        bad = level_problems(data)
        for f, v in bad:
            print(f"NOT LEVEL {f}: {v} LUFS after gain")
        sys.exit(1 if bad else 0)
    segs = json.loads(Path(a.segments).read_text()) if Path(a.segments).exists() else {}
    result = {}
    for file, path in sorted(track_files(HERE).items()):
        if path is None:
            print(f"skip {file}: not downloaded", file=sys.stderr)
            continue
        lufs, peak = measure(path, segs.get(file))
        result[file] = {"lufs": round(lufs, 2), "peak_dbtp": round(peak, 2), "gain_db": gain_for(lufs, peak), "section": section_of(segs.get(file))}
        print(f"{file}: {lufs:.1f} LUFS, peak {peak:.1f} dBTP, gain {result[file]['gain_db']:+.2f} dB", file=sys.stderr)
    out.write_text(json.dumps(result, indent=1, sort_keys=True) + "\n")
    bad = level_problems(result)
    print(f"{len(result)} tracks written to {out}; {len(bad)} not level", file=sys.stderr)


if __name__ == "__main__":
    main()
