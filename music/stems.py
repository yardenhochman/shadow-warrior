# /// script
# requires-python = ">=3.12,<3.13"
# dependencies = ["demucs==4.0.1", "torch==2.15.0", "librosa==0.10.2.post1", "numpy<2.1", "soundfile"]
# ///
"""Guitar stems for the riff-lead tracks (Yarden 5.12: the lights should sit on the guitar riff).

    uv run music/stems.py                 # the RIFF_LEAD tracks in beats.py
    uv run music/stems.py a.mp3 b.mp3     # only these

Separates each track with Demucs (htdemucs: drums, bass, other, vocals; ~15 s a track on the
RTX 5070, CPU works but is slow) and writes the "other" stem (guitars, keys; no drums, bass or
vocals) as 22.05 kHz mono FLAC to STEMS_DIR (default ~/.cache/sw-stems, env SW_STEMS). Regenerable
data, not in the repo. beats.py reads it for the riff ("riff", "gtr") when it is there; then run
beats.py for the same tracks. Without a stem beats.py falls back to the full mix (less reliable:
vocals and drums leak into the riff) and does not give the track lead "riff".
"""

import sys
import time
from pathlib import Path

import librosa
import numpy as np
import soundfile as sf
import torch
from demucs.apply import apply_model
from demucs.pretrained import get_model

sys.path.insert(0, str(Path(__file__).resolve().parent))
from beats import HERE, RIFF_LEAD, SR, stem_path  # noqa: E402


def main() -> None:
    files = [Path(a) for a in sys.argv[1:]] or [HERE / f for f in sorted(RIFF_LEAD)]
    dev = "cuda" if torch.cuda.is_available() else "cpu"
    model = get_model("htdemucs")
    model.eval().to(dev)
    other = model.sources.index("other")
    for f in files:
        t0 = time.time()
        y, _ = librosa.load(f, sr=model.samplerate, mono=False)
        if y.ndim == 1:
            y = np.stack([y, y])
        x = torch.tensor(y, dtype=torch.float32)
        ref = x.mean(0)
        x = (x - ref.mean()) / ref.std()
        with torch.no_grad():
            s = apply_model(model, x[None].to(dev), split=True, overlap=0.25, progress=False)[0, other].cpu()
        g = (s * ref.std() + ref.mean()).mean(0).numpy()
        out = stem_path(f)
        out.parent.mkdir(parents=True, exist_ok=True)
        sf.write(out, librosa.resample(g, orig_sr=model.samplerate, target_sr=SR), SR)
        print(f"{f.name}: {out} ({time.time() - t0:.0f} s, {dev})", flush=True)


if __name__ == "__main__":
    main()
