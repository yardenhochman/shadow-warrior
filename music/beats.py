# /// script
# requires-python = ">=3.11,<3.14"
# dependencies = ["librosa==0.10.2.post1", "numpy<2.1"]
# ///
"""Beat grid of every fight track -> music/beats.json (the lights dance to it, card 930).

Offline, once per track, like segments.json: the Pi only reads the times, so beat tracking costs
nothing during a fight and the grid can be shifted by a fixed speaker-latency offset.

    uv run music/beats.py                 # music/*.mp3 and music/candidates/*.mp3
    uv run music/beats.py a.mp3 b.mp3     # only these (merged into the existing file)

Output, per file name (seconds from the start of the file, not of the section):
    {"bpm": 128.0, "beats": [0.52, 0.99, ...], "accent": [0.8, 0.3, ...]}
`accent` is 0..1 per beat: the onset strength at that beat, normalised per track (95th
percentile = 1), so loud drum hits dance more than quiet bars.
"""

import json
import sys
from pathlib import Path

import librosa
import numpy as np

HERE = Path(__file__).resolve().parent
OUT = HERE / "beats.json"
SR = 22050
HOP = 512


def contrast(env: np.ndarray, frames: np.ndarray) -> float:
    """Onset strength on the beats over the strength halfway between them (higher = on the beat)."""
    fr = frames[(frames > 2) & (frames < len(env) - 3)]
    if len(fr) < 8:
        return 0.0
    mid = (fr[:-1] + fr[1:]) // 2
    on = np.mean([env[f - 2:f + 3].max() for f in fr])
    off = np.mean([env[f - 2:f + 3].max() for f in mid])
    return float(on / max(off, 1e-6))


def pick_tempo(env: np.ndarray, sr: int):
    """Track from three tempo priors; keep the grid in 80..185 bpm that sits most on the onsets.

    One prior locks some tracks on 2/3 or half time (Naruto 03: 70 instead of 144)."""
    best = None
    for prior in (95, 120, 150):
        tempo, frames = librosa.beat.beat_track(onset_envelope=env, sr=sr, hop_length=HOP, tightness=120, start_bpm=prior)
        bpm = float(np.atleast_1d(tempo)[0])
        score = contrast(env, frames) if 80 <= bpm <= 185 else 0.0
        if best is None or score > best[0]:
            best = (score, tempo, frames)
    return best[1], best[2]


def grid(path: Path) -> dict:
    y, sr = librosa.load(path, sr=SR, mono=True)
    env = librosa.onset.onset_strength(y=y, sr=sr, hop_length=HOP, aggregate=np.median)
    tempo, frames = pick_tempo(env, sr)
    times = librosa.frames_to_time(frames, sr=sr, hop_length=HOP)
    # Accent: the strongest onset within +-2 frames of each beat, scaled per track.
    peak = np.array([env[max(0, f - 2):f + 3].max() for f in frames]) if len(frames) else np.array([])
    ref = np.percentile(peak, 95) if len(peak) else 1.0
    accent = np.clip(peak / max(ref, 1e-6), 0, 1)
    return {
        "bpm": round(float(np.atleast_1d(tempo)[0]), 1),
        "beats": [round(float(t), 3) for t in times],
        "accent": [round(float(a), 2) for a in accent],
    }


def main() -> None:
    files = [Path(a) for a in sys.argv[1:]] or sorted(HERE.glob("*.mp3")) + sorted((HERE / "candidates").glob("*.mp3"))
    data = json.loads(OUT.read_text()) if OUT.exists() else {}
    for f in files:
        g = grid(f)
        data[f.name] = g
        print(f"{f.name}: {g['bpm']} bpm, {len(g['beats'])} beats", flush=True)
    OUT.write_text(json.dumps(dict(sorted(data.items())), separators=(",", ":")) + "\n")
    print(f"wrote {OUT} ({len(data)} tracks)")


if __name__ == "__main__":
    main()
