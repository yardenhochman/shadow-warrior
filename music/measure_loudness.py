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

Run it when tracks or sections change. Needs ffmpeg and the MP3s (music/fetch.sh).
"""
import argparse, json, re, subprocess, sys
from pathlib import Path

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


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--segments", default=str(HERE / "segments.json"))
    ap.add_argument("--out", default=str(HERE / "loudness.json"))
    ap.add_argument("--check", action="store_true")
    a = ap.parse_args()
    out = Path(a.out)
    if a.check:
        data = json.loads(out.read_text())
        bad = level_problems(data)
        for f, v in bad:
            print(f"NOT LEVEL {f}: {v} LUFS after gain")
        sys.exit(1 if bad else 0)
    segs = json.loads(Path(a.segments).read_text()) if Path(a.segments).exists() else {}
    jobs = list(tracks(HERE / "playlist.tsv", HERE)) + list(tracks(HERE / "candidates.tsv", HERE / "candidates"))
    result = {}
    for file, folder in sorted(jobs):
        path = folder / file
        if not path.exists() and (HERE / "raw" / file).exists() and folder == HERE:
            path = HERE / "raw" / file
        if not path.exists():
            print(f"skip {file}: not downloaded", file=sys.stderr)
            continue
        lufs, peak = measure(path, segs.get(file))
        result[file] = {"lufs": round(lufs, 2), "peak_dbtp": round(peak, 2), "gain_db": gain_for(lufs, peak)}
        print(f"{file}: {lufs:.1f} LUFS, peak {peak:.1f} dBTP, gain {result[file]['gain_db']:+.2f} dB", file=sys.stderr)
    out.write_text(json.dumps(result, indent=1, sort_keys=True) + "\n")
    bad = level_problems(result)
    print(f"{len(result)} tracks written to {out}; {len(bad)} not level", file=sys.stderr)


if __name__ == "__main__":
    main()
