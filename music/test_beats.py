# /// script
# requires-python = ">=3.11,<3.14"
# dependencies = ["librosa==0.10.2.post1", "numpy<2.1"]
# ///
"""Timing check for music/beats.py on a synthetic track with known drum times.

    uv run music/test_beats.py

A 120 bpm loop: a kick on every beat, a snare on 2 and 4, plus a bass line and a pad (so
the bands are not empty). Fails if a kick or snare is missed or lands more than 20 ms off (under a frame at 30 fps),
or if the shifted beat grid is more than 20 ms off the kicks: the lights would lag or lead.

Riff (Yarden 5.12, Pantera "Walk": the lights should sit on the guitar riff): the same loop with
a distorted guitar playing a syncopated riff with stops. Fails if a guitar note onset is missed or
more than 25 ms off, if fewer than 80 % of the riff hits land on a guitar note (drums leaking in),
or if the guitar loudness does not drop in the stops. The same from the guitar alone as its stem
(music/stems.py), where at least 95 % of the hits must land on a note.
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


def guitar(n: int) -> tuple[np.ndarray, np.ndarray, list[tuple[float, float]]]:
    """A distorted guitar riff over the loop: per bar, notes on 1, 1.75, 2.5, 3 and 3.5 (beats),
    then a stop until the next bar (from 3.75). Returns the signal, the note onsets and the stops."""
    y = np.zeros(n)
    notes, stops = [], []
    pattern = [(0, 0.75, 82.4), (0.75, 0.75, 110.0), (1.5, 0.5, 98.0), (2.0, 0.5, 82.4), (2.5, 1.25, 123.5)]
    for bar in range(BARS):
        t0 = START + bar * 4 * PERIOD
        for b, dur, f in pattern:
            on = t0 + b * PERIOD
            ln = int(dur * PERIOD * SR * 0.95)
            tt = np.arange(ln) / SR
            saw = 2 * ((tt * f) % 1) - 1 + 0.5 * (2 * ((tt * f * 2.01) % 1) - 1)
            note = np.tanh(6 * saw) * np.minimum(1, tt / 0.004) * np.exp(-tt * 1.5)
            i = int(on * SR); y[i:i + ln] += 0.35 * note
            notes.append(on)
        stops.append((t0 + 3.75 * PERIOD + 0.03, t0 + 4 * PERIOD - 0.03))
    return y, np.array(notes), stops


def riff_check(problems: list[str], stem: bool = False) -> None:
    """The riff from the full mix, or (stem) from the guitar alone as music/stems.py gives it."""
    y, kicks, snares = synth()
    g, notes, stops = guitar(len(y))
    y = y + g
    with tempfile.TemporaryDirectory() as d:
        wav = Path(d) / "riff.wav"
        peak = np.abs(y).max()
        sf.write(wav, y / peak * 0.9, SR)
        r = beats.riff(*beats.librosa.load(wav, sr=SR, mono=True), guitar=g / peak * 0.9 if stem else None)
    recall, worst = match(r["riff"]["t"], notes, tol=0.05)
    found = np.array(r["riff"]["t"])
    prec = np.mean([np.min(np.abs(notes - x)) <= 0.05 for x in found]) if len(found) else 0.0
    env = np.array(r["gtr"])
    at = lambda a, b: env[int(a / beats.GTR_STEP):int(b / beats.GTR_STEP) + 1]
    quiet = np.concatenate([at(a, b) for a, b in stops[1:-1]])
    play = np.concatenate([at(n + 0.05, n + 0.15) for n in notes[5:-5]])
    name = "riff (stem)" if stem else "riff"
    print(f"{name}: {len(found)} found / {len(notes)} notes, recall {recall:.0%}, on a note {prec:.0%}, worst error {worst * 1000:.0f} ms, "
          f"loudness in the stops {np.median(quiet):.2f} vs playing {np.median(play):.2f}")
    if recall < 0.9 or worst > 0.025:
        problems.append(f"{name} recall {recall:.0%} worst {worst * 1000:.0f} ms")
    if prec < (0.95 if stem else 0.8):
        problems.append(f"{name} hits on a guitar note only {prec:.0%}")
    if not (np.median(quiet) < 0.25 and np.median(play) > 0.6):
        problems.append(f"{name}: guitar loudness does not drop in the stops ({np.median(quiet):.2f} vs {np.median(play):.2f})")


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
    riff_check(problems)
    riff_check(problems, stem=True)
    print("PROBLEMS: " + "; ".join(problems) if problems else "ok")
    return 1 if problems else 0


if __name__ == "__main__":
    sys.exit(main())
