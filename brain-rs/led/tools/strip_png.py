#!/usr/bin/env python3
"""Time-strip PNG of raw LED frames (examples/shout_strip.rs): black background, one round-ish cell per LED and frame,
x = time (one column per frame), y = LED index (LED 0 at the bottom), fill-% ticks under it.
Usage: strip_png.py <frames.bin> <out.png> <title> [leds=180] [secs=10] [fps=30]"""
import sys
import numpy as np
from PIL import Image, ImageDraw

src, out, title = sys.argv[1:4]
leds = int(sys.argv[4]) if len(sys.argv) > 4 else 180
secs = float(sys.argv[5]) if len(sys.argv) > 5 else 10.0
fps = float(sys.argv[6]) if len(sys.argv) > 6 else 30.0
raw = np.fromfile(src, dtype=np.uint8)
frames = raw.reshape(-1, leds, 3)
cw, ch = 4, 4  # cell size: 3x3 lit, 1 px black gap like separate LEDs
top, bottom, left = 28, 34, 8
w, h = left * 2 + frames.shape[0] * cw, top + bottom + leds * ch
img = np.zeros((h, w, 3), np.uint8)
for f in range(frames.shape[0]):
    x = left + f * cw
    for i in range(leds):
        y = top + (leds - 1 - i) * ch
        img[y:y + ch - 1, x:x + cw - 1] = frames[f, i]
im = Image.fromarray(img)
d = ImageDraw.Draw(im)
d.text((left, 8), title, fill=(200, 200, 200))
for pct in range(0, 101, 10):
    f = int(pct / 100 * secs * fps)
    x = left + f * cw
    d.line([(x, h - bottom + 2), (x, h - bottom + 8)], fill=(150, 150, 150))
    d.text((x - 8, h - bottom + 10), f"{pct}%", fill=(150, 150, 150))
d.text((left + int(secs * fps) * cw + 6, h - bottom + 10), "full", fill=(150, 150, 150))
im.save(out)
print(out, im.size)
