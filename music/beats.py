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
    {"bpm": 128.0, "shift": -0.075, "beats": [0.52, 0.99, ...], "accent": [0.8, 0.3, ...], "kick": ..., "snare": ...}
`shift` (s, already applied to `beats`) moves the tracked grid onto the strong drum hits.
`accent` is 0..1 per beat: the onset strength at that beat, normalised per track (95th
percentile = 1), so loud drum hits dance more than quiet bars.

Drum hits (Yarden 4.12: a separate effect locked to the drums, on top of the beat dance):
    "kick": {"t": [...], "a": [...]}, "snare": {"t": [...], "a": [...]}
Onsets in the percussive part of the track (HPSS), in a low band (kick, 30-150 Hz) and a
high band (snare and claps, 1.5-6 kHz); `a` is 0..1 (95th percentile = 1). Only the
strongest stay: at most one kick per beat and one snare per two beats, so busy hi-hats and
bass notes don't flicker the lights.

Instruments (Yarden 4.12: each light zone its own instrument, not all doing the same):
    "hat": hi-hats and cymbals, 6-11 kHz, percussive, at most two per beat;
    "mel": melody and chord changes, 200-1500 Hz, strength from the harmonic part, at most one per beat.
Same format as kick and snare; they don't move the grid.

Song shape (Yarden 4.12: "more like dancing lights", the dance changes its pattern with the song):
    "energy": 0..1 per beat, loudness (RMS) smoothed over a bar, 5th..95th percentile of the track
        mapped to 0..1, so quiet intros and breakdowns read low and choruses high;
    "bar": 0..3, the beat in each group of four with the strongest mean accent (the downbeat);
    "sections": [s, ...], section starts (librosa agglomerative segmentation of beat-synced
        chroma + MFCC, about one per 20 s), snapped to a downbeat.

Guitar riff (Yarden 5.12, Pantera "Walk": "the effect doesn't sit on the sound; maybe on the guitar
riff, the most important part of the song"):
    "riff": {"t": [...], "a": [...]}, attacks of the guitar (harmonic part, 150-2500 Hz): spectral
        flux of a log mel spectrogram, peak-picked against the local average, at least 80 ms
        apart, timed on the full track; `a` 0.3..1 (90th percentile and up = 1). Plus the riff
        coming back after a stop (loudness from under 0.25 to over 0.55), always a = 1;
    "gtr": [...], the loudness of that band every GTR_STEP s, 5th..95th percentile mapped to 0..1,
        so a riff's stops (the guitar cuts out) read near 0;
    "lead": "riff" for the tracks in RIFF_LEAD whose guitar stem (music/stems.py, Demucs) shows a
        riff (RIFF_MIN_RATE): the lights follow the riff instead of the beat grid (js/beatlayer.js).
        With a stem, riff and gtr come from the guitar alone. Other tracks keep following the beats.
"""

import json
import os
import sys
from pathlib import Path

import librosa
import numpy as np

HERE = Path(__file__).resolve().parent
OUT = HERE / "beats.json"
SR = 22050
HOP = 512
DRUM_HOP = 256          # ~12 ms, so a hit lands within a frame at 30-60 fps
# band (Hz) and the part of the track that sets a hit's strength: percussive (drums) or harmonic (melody)
DRUM_BANDS = {"kick": (30, 150, "perc"), "snare": (1500, 6000, "perc"), "hat": (6000, 11000, "perc"), "mel": (200, 1500, "harm")}
DRUM_FFT = 1024        # 46 ms window; still ~5 bins in the kick band
DRUM_MIN = 0.3
GTR_STEP = 0.04        # s per "gtr" loudness value (25/s)
RIFF_BAND = (150, 2500)
RIFF_STOP, RIFF_BACK = 0.25, 0.55   # guitar loudness (0..1) of a stop, and of the riff coming back
# tracks whose lights follow the guitar riff, not the drums (Yarden 5.12)
# guitar-led tracks (Yarden 5.12): their lights follow the riff when their guitar stem (music/stems.py)
# shows one: at least RIFF_MIN_RATE hits a minute (Godsmack's wall of guitar has ~9, so it keeps the beat)
RIFF_LEAD = {"07-pantera-walk.mp3", "08-limp-bizkit-break-stuff.mp3", "09-godsmack-i-stand-alone.mp3",
             "13-rob-zombie-dragula.mp3", "14-ratm-killing-in-the-name.mp3", "15-metallica-master-of-puppets.mp3"}
RIFF_MIN_RATE = 20
RIFF_PLAYING = 0.25     # stem: a hit counts only when the guitar gets this loud (0..1) within the next 60 ms
RIFF_FLOOR_DB = 1.0     # stem: smallest flux peak (dB) that counts; a real stem's median is ~1.3 dB, a clean one ~0.1
STEMS_DIR = Path(os.environ.get("SW_STEMS", Path.home() / ".cache" / "sw-stems"))


def stem_path(track: Path) -> Path:
    """Where music/stems.py keeps a track's guitar ("other") stem."""
    return STEMS_DIR / f"{track.stem}.other.flac"
DRUM_RATE = {"kick": (1.0, 0.45), "snare": (0.5, 0.9), "hat": (2.0, 0.22), "mel": (1.0, 0.4)}  # at most per beat, min spacing in beats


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
    tempo, frames = best[1], best[2]
    if float(np.atleast_1d(tempo)[0]) < 80 and len(frames) > 1:  # half time: add the beats between
        frames = np.sort(np.concatenate([frames, (frames[:-1] + frames[1:]) // 2]))
        tempo = np.atleast_1d(tempo) * 2
    return tempo, frames


def drums(y: np.ndarray, sr: int, period: float) -> dict:
    """Kick and snare hits: band-limited spectral flux, peak-picked, at most one kick per beat
    and one snare per two beats (the strongest), so the lights hit with the drums, not with
    every bass note.

    Timing from the plain signal: HPSS's percussive part smears low frequencies by its 93 ms
    window and put kicks ~60 ms early (music/test_beats.py). Strength from the percussive part
    (max within -60..+12 ms of the hit, times the hit's own flux), so tonal bass, strings and pads score low."""
    harm, perc = librosa.effects.hpss(y, margin=3.0)
    spec = np.abs(librosa.stft(y, n_fft=DRUM_FFT, hop_length=DRUM_HOP))
    parts = {"perc": np.abs(librosa.stft(perc, n_fft=DRUM_FFT, hop_length=DRUM_HOP)),
             "harm": np.abs(librosa.stft(harm, n_fft=DRUM_FFT, hop_length=DRUM_HOP))}
    freqs = librosa.fft_frequencies(sr=sr, n_fft=DRUM_FFT)
    secs = len(y) / sr
    out = {}
    for name, (lo, hi, part) in DRUM_BANDS.items():
        spec_p = parts[part]
        sel = (freqs >= lo) & (freqs < hi)
        flux = lambda S: np.concatenate([[0.0], np.maximum(0, np.diff(np.log1p(100 * S[sel]), axis=1)).mean(axis=0)])
        env, env_p = flux(spec), flux(spec_p)
        peaks = librosa.util.peak_pick(env, pre_max=3, post_max=3, pre_avg=12, post_avg=6,
                                       delta=float(np.percentile(env, 70)) * 0.5, wait=6)
        # percussive strength just before/at the hit (HPSS runs early) x the hit's own flux,
        # so an echo of a nearby hit can't borrow its strength
        raw = np.array([np.sqrt(env_p[max(0, p - 5):p + 2].max() * env[p]) for p in peaks]) if len(peaks) else np.array([])
        ref = np.percentile(raw, 95) if len(raw) else 1.0
        acc = np.clip(raw / max(ref, 1e-6), 0, 1)
        per_beat, gap = DRUM_RATE[name]
        cap = int(secs / period * per_beat)
        times = librosa.frames_to_time(peaks, sr=sr, hop_length=DRUM_HOP)
        kept: list[int] = []
        for i in np.argsort(-acc):  # strongest first, spaced at least gap x beat apart
            if acc[i] < DRUM_MIN or len(kept) >= cap:
                break
            if all(abs(times[i] - times[j]) >= gap * period for j in kept):
                kept.append(int(i))
        kept.sort()
        out[name] = {"t": [round(float(times[i]), 3) for i in kept], "a": [round(float(acc[i]), 2) for i in kept]}
    return out


def grid_shift(beats: np.ndarray, hits: np.ndarray) -> float:
    """Seconds to add to the beat grid so it sits on the strong drum hits.

    The tracked grid can trail the drums (Dragula: ~75 ms late), which reads as the lights
    lagging. Take the most common hit-to-nearest-beat distance (10 ms bins, +-150 ms) and
    the mean of the hits around it; 0 when too few hits agree."""
    if len(beats) < 8 or len(hits) < 16:
        return 0.0
    i = np.clip(np.searchsorted(beats, hits), 1, len(beats) - 1)
    near = np.where(hits - beats[i - 1] < beats[i] - hits, beats[i - 1], beats[i])
    d = hits - near
    d = d[np.abs(d) <= 0.15]
    if len(d) < 16:
        return 0.0
    h, edges = np.histogram(d, bins=30, range=(-0.15, 0.15))
    peak = (edges[h.argmax()] + edges[h.argmax() + 1]) / 2
    around = d[np.abs(d - peak) <= 0.02]
    if len(around) < 0.15 * len(hits):  # no clear agreement: leave the grid alone
        return 0.0
    return float(np.mean(around))


def shape(y: np.ndarray, sr: int, frames: np.ndarray, accent: np.ndarray):
    """Per-beat energy (0..1), downbeat phase (0..3) and section starts (beat indices)."""
    if len(frames) < 8:
        return [0.5] * len(frames), 0, [0] if len(frames) else []
    rms = librosa.feature.rms(y=y, hop_length=HOP)[0]
    per = np.array([rms[a:max(b, a + 1)].mean() for a, b in zip(frames, list(frames[1:]) + [len(rms)])])
    db = librosa.amplitude_to_db(per + 1e-9)
    db = np.convolve(np.pad(db, 2, mode="edge"), np.ones(5) / 5, mode="valid")  # about a bar
    lo, hi = np.percentile(db, 5), np.percentile(db, 95)
    energy = [round(float(e), 2) for e in np.clip((db - lo) / max(hi - lo, 1e-6), 0, 1)]
    bar = int(np.argmax([accent[p::4].mean() for p in range(4)]))
    chroma = librosa.feature.chroma_cqt(y=y, sr=sr, hop_length=HOP)
    mfcc = librosa.feature.mfcc(y=y, sr=sr, hop_length=HOP, n_mfcc=13)
    feat = np.vstack([librosa.util.normalize(librosa.util.sync(chroma, frames), axis=1),
                      librosa.util.normalize(librosa.util.sync(mfcc, frames), axis=1)])
    dur = librosa.frames_to_time(frames[-1], sr=sr, hop_length=HOP)
    k = int(np.clip(round(dur / 20), 2, 14))
    bounds = librosa.segment.agglomerative(feat, k)
    snapped = sorted({max(0, int(round((b - bar) / 4)) * 4 + bar) for b in bounds} | {0})
    sections = []
    for b in snapped:  # at least four bars apart
        if b < len(frames) and (not sections or b - sections[-1] >= 16):
            sections.append(b)
    return energy, bar, sections


def _band_flux(y: np.ndarray, sr: int, n_fft: int, n_mels: int, rng: tuple[int, int] = RIFF_BAND):
    """Positive spectral flux (dB, log mel) and power in `rng` (Hz), per DRUM_HOP frame."""
    S = librosa.feature.melspectrogram(y=y, sr=sr, hop_length=DRUM_HOP, n_fft=n_fft, n_mels=n_mels, fmin=60, fmax=8000)
    mf = librosa.mel_frequencies(n_mels=n_mels, fmin=60, fmax=8000)
    band = S[(mf >= rng[0]) & (mf < rng[1])]
    L = librosa.power_to_db(band)
    return np.maximum(0, np.diff(L, axis=1, prepend=L[:, :1])).mean(0), band.sum(0)


def riff(y: np.ndarray, sr: int, guitar: np.ndarray | None = None) -> dict:
    """Guitar attacks and guitar loudness (see the module doc).

    With `guitar` (the track's Demucs "other" stem, music/stems.py): attacks and loudness of that
    stem alone, so vocals and drums cannot pass for the riff (Break Stuff: the drums and vocals fill
    the guitar's gaps). A hit in a silent stop (RIFF_PLAYING) does not count; the lights dim
    there anyway (js/beatlayer.js riff gate).
    Without it, the full mix:

    Found in the harmonic part (HPSS), so kicks and snares in the same band don't count; HPSS
    smears the timing, so each hit then moves to the sharpest attack within 50 ms in a short
    (23 ms) window of the full track. A long window would put a riff's return after a stop
    ~35 ms early (in dB any energy entering the window is a jump)."""
    if guitar is not None:
        fs, power = _band_flux(guitar, sr, 512, 40, (80, 6000))
        fh = fs
        pk = librosa.util.peak_pick(fs, pre_max=3, post_max=3, pre_avg=10, post_avg=5,
                                    delta=max(float(np.median(fs)) * 2.0, RIFF_FLOOR_DB), wait=int(0.08 * sr / DRUM_HOP))
    else:
        harm, _ = librosa.effects.hpss(y, margin=1.0)
        fh, _ = _band_flux(harm, sr, 2048, 96)
        fs, power = _band_flux(y, sr, 512, 40)
        pk = librosa.util.peak_pick(fh, pre_max=4, post_max=4, pre_avg=20, post_avg=8,
                                    delta=float(np.median(fh)) * 1.5, wait=int(0.08 * sr / DRUM_HOP))
    w = int(0.05 * sr / DRUM_HOP)
    loud = librosa.power_to_db(power + 1e-10)
    lo, hi = np.percentile(loud, [5, 95])
    env = np.clip((loud - lo) / max(hi - lo, 1e-6), 0, 1)
    if guitar is not None and len(pk):  # stem: no hits in the stops (bleed, pick noise)
        ahead = int(np.ceil(0.06 * sr / DRUM_HOP))
        pk = np.array([p for p in pk if env[p:p + ahead + 1].max() >= RIFF_PLAYING], dtype=int)
    # the riff coming back after a stop (HPSS smooths over a short stop): the loudness was under
    # RIFF_STOP within the last 150 ms and now climbs past RIFF_BACK; these are the strongest hits
    back = int(0.15 * sr / DRUM_HOP)
    # (a real stop: at least 45 ms quiet, and a steep return: quiet again within the last 60 ms)
    quiet = env < RIFF_STOP
    stop, steep = int(np.ceil(0.045 * sr / DRUM_HOP)), int(np.ceil(0.06 * sr / DRUM_HOP))
    ret = [f for f in range(1, len(env)) if env[f] >= RIFF_BACK > env[f - 1]
           and quiet[max(0, f - back):f].sum() >= stop and quiet[max(0, f - steep):f].any()]
    hits = []  # (frame to refine around, strength)
    if len(pk):
        ref = max(float(np.percentile(fh[pk], 90)), 1e-6)
        hits += [(int(p), 0.3 + 0.7 * min(1.0, float(fh[p]) / ref)) for p in pk]
    hits += [(f, 1.0) for f in ret]
    hits.sort()
    t, a = [], []
    for p, s in hits:
        r = max(0, p - w) + int(np.argmax(fs[max(0, p - w):p + w + 1]))
        x = float(librosa.frames_to_time(r, sr=sr, hop_length=DRUM_HOP))
        if t and x - t[-1] <= 0.06:  # the same attack found twice: keep the stronger
            a[-1] = max(a[-1], s); continue
        t.append(x); a.append(s)
    tm = librosa.frames_to_time(np.arange(len(env)), sr=sr, hop_length=DRUM_HOP)
    g = np.interp(np.arange(0, tm[-1], GTR_STEP), tm, env) if len(tm) else np.array([])
    return {"riff": {"t": [round(float(x), 3) for x in t], "a": [round(float(x), 2) for x in a]},
            "gtr": [round(float(x), 2) for x in g]}


def grid(path: Path) -> dict:
    y, sr = librosa.load(path, sr=SR, mono=True)
    env = librosa.onset.onset_strength(y=y, sr=sr, hop_length=HOP, aggregate=np.median)
    tempo, frames = pick_tempo(env, sr)
    times = librosa.frames_to_time(frames, sr=sr, hop_length=HOP)
    dr = drums(y, sr, 60 / max(float(np.atleast_1d(tempo)[0]), 1))
    strong = np.sort(np.array([t for k in (dr["kick"], dr["snare"]) for t, a in zip(k["t"], k["a"]) if a >= 0.5]))
    shift = grid_shift(times, strong)
    # Accent: the strongest onset within +-2 frames of each beat, scaled per track.
    peak = np.array([env[max(0, f - 2):f + 3].max() for f in frames]) if len(frames) else np.array([])
    ref = np.percentile(peak, 95) if len(peak) else 1.0
    accent = np.clip(peak / max(ref, 1e-6), 0, 1)
    energy, bar, sections = shape(y, sr, frames, accent)
    # the riff: from the guitar stem when there is one (music/stems.py), else the full mix
    sp = stem_path(path)
    guitar = librosa.load(sp, sr=sr, mono=True)[0] if sp.exists() else None
    rf = riff(y, sr, guitar)
    rate = len(rf["riff"]["t"]) / max(len(y) / sr / 60, 1e-6)
    lead = path.name in RIFF_LEAD and guitar is not None and rate >= RIFF_MIN_RATE
    if path.name in RIFF_LEAD and not lead:
        print(f"{path.name}: no riff lead ({'no guitar stem, run music/stems.py' if guitar is None else f'{rate:.0f} riff hits/min < {RIFF_MIN_RATE}'})", flush=True)
    return {
        "bpm": round(float(np.atleast_1d(tempo)[0]), 1),
        "shift": round(shift, 3),
        "beats": [round(float(t + shift), 3) for t in times],
        "accent": [round(float(a), 2) for a in accent],
        "energy": energy,
        "bar": bar,
        "sections": [round(float(times[i] + shift), 3) for i in sections],
        **dr,
        **rf,
        **({"lead": "riff"} if lead else {}),
    }


def main() -> None:
    files = [Path(a) for a in sys.argv[1:]] or sorted(HERE.glob("*.mp3")) + sorted((HERE / "candidates").glob("*.mp3"))
    data = json.loads(OUT.read_text()) if OUT.exists() else {}
    for f in files:
        g = grid(f)
        data[f.name] = g
        mins = max(g["beats"][-1] if g["beats"] else 1, 1) / 60
        print(f"{f.name}: {g['bpm']} bpm, {len(g['beats'])} beats, kick {len(g['kick']['t']) / mins:.0f}/min, "
              f"snare {len(g['snare']['t']) / mins:.0f}/min, hat {len(g['hat']['t']) / mins:.0f}/min, mel {len(g['mel']['t']) / mins:.0f}/min, grid shifted {g['shift'] * 1000:+.0f} ms, "
              f"{len(g['sections'])} sections, downbeat {g['bar']}, riff {len(g['riff']['t']) / mins:.0f}/min{' (lead)' if g.get('lead') else ''}", flush=True)
    OUT.write_text(json.dumps(dict(sorted(data.items())), separators=(",", ":")) + "\n")
    print(f"wrote {OUT} ({len(data)} tracks)")


if __name__ == "__main__":
    main()
