# /// script
# requires-python = ">=3.11,<3.14"
# dependencies = ["librosa==0.10.2.post1", "numpy<2.1"]
# ///
"""Timing check for music/beats.py on a synthetic track with known drum times.

    uv run music/test_beats.py

A 120 bpm loop: a kick on every beat, a snare on 2 and 4, plus a bass line and a pad (so
the bands are not empty). Fails if a kick or snare is missed or lands more than 20 ms off (under a frame at 30 fps),
or if the shifted beat grid is more than 20 ms off the kicks: the lights would lag or lead.
"""

import sys
import tempfile
from pathlib import Path

import numpy as np
import soundfile as sf

sys.path.insert(0, str(Path(__file__).resolve().parent))
import beats  # noqa: E402

SR = beats.SR
BPM, START, BARS = 120.0, 0.5, 24
PERIOD = 60 / BPM


def synth() -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    n = int((START + BARS * 4 * PERIOD + 1) * SR)
    y = np.zeros(n)
    rng = np.random.default_rng(1)
    kicks = START + np.arange(BARS * 4) * PERIOD
    snares = kicks[1::2]
    t = np.arange(int(0.25 * SR)) / SR
    kick = np.sin(2 * np.pi * (50 + 80 * np.exp(-t * 30)) * t) * np.exp(-t * 18)
    ts = np.arange(int(0.15 * SR)) / SR
    noise = rng.standard_normal(len(ts))
    snare = (np.diff(noise, prepend=0) * 0.6 + 0.4 * np.sin(2 * np.pi * 190 * ts)) * np.exp(-ts * 30)
    for k in kicks:
        i = int(k * SR); y[i:i + len(kick)] += 0.9 * kick
    for s in snares:
        i = int(s * SR); y[i:i + len(snare)] += 0.5 * snare
    tt = np.arange(n) / SR
    bass = 0.15 * np.sin(2 * np.pi * 55 * tt) * (0.6 + 0.4 * np.sin(2 * np.pi * tt / (2 * PERIOD)))
    pad = 0.05 * (np.sin(2 * np.pi * 220 * tt) + np.sin(2 * np.pi * 277 * tt) + np.sin(2 * np.pi * 330 * tt))
    return y + bass + pad, kicks, snares


def match(found: list[float], truth: np.ndarray, tol: float = 0.05) -> tuple[float, float]:
    """Recall and the worst timing error of the matched hits (s)."""
    f = np.array(found)
    errs = [float(np.min(np.abs(f - x))) for x in truth if len(f) and np.min(np.abs(f - x)) <= tol]
    return len(errs) / len(truth), max(errs) if errs else 1.0


def main() -> int:
    y, kicks, snares = synth()
    problems = []
    with tempfile.TemporaryDirectory() as d:
        wav = Path(d) / "synth.wav"
        sf.write(wav, y / np.abs(y).max() * 0.9, SR)
        g = beats.grid(wav)
    for name, truth in (("kick", kicks), ("snare", snares)):
        recall, worst = match(g[name]["t"], truth)
        print(f"{name}: {len(g[name]['t'])} found / {len(truth)} true, recall {recall:.0%}, worst error {worst * 1000:.0f} ms")
        if recall < 0.95 or worst > 0.02:
            problems.append(f"{name} recall {recall:.0%} worst {worst * 1000:.0f} ms")
    b = np.array(g["beats"])
    inside = b[(b > START + PERIOD) & (b < kicks[-1] - PERIOD)]
    off = np.array([np.min(np.abs(kicks - x)) for x in inside])
    print(f"grid: {g['bpm']} bpm, shift {g['shift'] * 1000:+.0f} ms, median distance to a kick {np.median(off) * 1000:.0f} ms")
    if np.median(off) > 0.02:
        problems.append(f"grid {np.median(off) * 1000:.0f} ms off the kicks")
    print("PROBLEMS: " + "; ".join(problems) if problems else "ok")
    return 1 if problems else 0


if __name__ == "__main__":
    sys.exit(main())
