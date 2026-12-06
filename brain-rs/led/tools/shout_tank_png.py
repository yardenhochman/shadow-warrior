#!/usr/bin/env python3
# /// script
# requires-python = ">=3.10"
# dependencies = ["aiohttp>=3.9", "bleak>=1.1.0", "pyyaml>=6", "numpy", "pillow"]
# ///
"""Time-strip PNG of a full SHOUT from the wire (simulator/web/test/shout_tank_wire.mjs writes shout_tank_<preset>.json):
x = time (one column per frame the page sent the bridge), y = LED index (LED 0 at the bottom), black background.

Two panels: top, the bytes the page sends the bridge (after its per-LED max fold); bottom, what the home strip lights:
those frames through the bridge's own `Wled.dither` (brightness 0.7, gamma 2.2, sigma-delta) at WLED bus brightness 37,
quantised to the duty levels WLED shows and drawn back in screen terms (so a colour that loses a channel there shows it).
Ticks under each panel: SHOUT bar %; the stage changes (WARMING -> FIGHT) are marked.

    uv run brain-rs/led/tools/shout_tank_png.py <shout_tank_storm.json> <out.png> [bus_bri=37]
"""
import json
import sys
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw

sys.path.insert(0, str(Path(__file__).resolve().parents[3] / "simulator" / "live"))
from bridge import Wled  # noqa: E402

src, out = sys.argv[1:3]
bus = int(sys.argv[3]) if len(sys.argv) > 3 else 37
d = json.loads(Path(src).read_text())
wire = d["wire"]
frames = np.array([f["rgb"] for f in wire], np.uint8).reshape(len(wire), -1, 3)
leds = frames.shape[1]

w = Wled(None, 0.7, 2.2, leds=leds)
w.bri = bus
seen = []
for f in frames:
    o = np.frombuffer(w.dither(f.tobytes()), np.uint8).astype(float)
    level = np.floor(o * (bus + 1) / 256)  # WLED: duty level (byte * (bri + 1)) >> 8, 0..bus
    q = level * 256 / ((bus + 1) * 255)  # that level as an output byte share 0..1 (what the dither aimed at)
    # back to screen terms: invert the bridge's 0.7 x gamma 2.2
    lit = np.clip(q / 0.7, 0, 1) ** (1 / 2.2) * 255
    seen.append(lit.reshape(leds, 3).astype(np.uint8))
seen = np.array(seen)

cw, ch = 4, 3
top, gap, bottom, left = 24, 40, 30, 8
ph = leds * ch
W = left * 2 + len(frames) * cw
H = top + ph + gap + ph + bottom
img = np.zeros((H, W, 3), np.uint8)
for y0, fr in ((top, frames), (top + ph + gap, seen)):
    for k in range(len(fr)):
        x = left + k * cw
        col = fr[k][::-1]  # LED 0 at the bottom
        img[y0:y0 + ph, x:x + cw - 1] = np.repeat(col, ch, axis=0)[:, None, :]
im = Image.fromarray(img)
dr = ImageDraw.Draw(im)
dr.text((left, 6), f"{d['preset']}: page -> bridge frames (x = time, {len(frames)} frames, ~30 fps)", fill=(210, 210, 210))
dr.text((left, top + ph + 6), f"on the strip: bridge dither at WLED bus brightness {bus}, re-expanded", fill=(210, 210, 210))
for y0 in (top + ph, H - bottom):
    last_pct, last_st = -1, None
    for k, f in enumerate(wire):
        x = left + k * cw
        if f["st"] != last_st:
            dr.line([(x, y0 + 1), (x, y0 + 14)], fill=(255, 80, 80))
            dr.text((x + 2, y0 + 14), f["st"], fill=(255, 120, 120))
            last_st = f["st"]
        e = f.get("e")
        if f["st"] == "WARMING" and e is not None and int(e * 10) > last_pct:
            last_pct = int(e * 10)
            dr.line([(x, y0 + 1), (x, y0 + 6)], fill=(160, 160, 160))
            dr.text((x + 1, y0 + 2), f"{last_pct * 10}%", fill=(160, 160, 160))
im = im.resize((im.width * 2, im.height * 2), Image.NEAREST)
im.save(out)
print(out, im.size)
