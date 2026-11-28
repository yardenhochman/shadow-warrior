#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.10"
# ///
"""Convert the binary PPM filmstrips the LED previews write into PNGs (stdlib only).

    LED_PREVIEW_OUT=/tmp/led cargo test presets::tests::render_filmstrips -- --ignored
    uv run deploy/ppm_to_png.py /tmp/led            # every *.ppm -> *.png next to it
    uv run deploy/ppm_to_png.py /tmp/led --sheet    # also one contact sheet per mode (all presets side by side)

A filmstrip has time down and LEDs across; the five columns of the arena sit side by side
with a small gap. See docs/LEDS.md, "Effect presets".
"""
import argparse
import struct
import sys
import zlib
from pathlib import Path


def read_ppm(path: Path):
    data = path.read_bytes()
    parts = data.split(b"\n", 3)
    if parts[0] != b"P6":
        raise ValueError(f"{path}: not a binary PPM")
    w, h = map(int, parts[1].split())
    pixels = parts[3][: w * h * 3]
    if len(pixels) != w * h * 3:
        raise ValueError(f"{path}: truncated")
    return w, h, pixels


def write_png(path: Path, w: int, h: int, rgb: bytes) -> None:
    def chunk(tag: bytes, body: bytes) -> bytes:
        return struct.pack(">I", len(body)) + tag + body + struct.pack(">I", zlib.crc32(tag + body))

    raw = b"".join(b"\x00" + rgb[y * w * 3 : (y + 1) * w * 3] for y in range(h))
    png = b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", w, h, 8, 2, 0, 0, 0))
    png += chunk(b"IDAT", zlib.compress(raw, 6)) + chunk(b"IEND", b"")
    path.write_bytes(png)


def sheet(images, gap=8):
    """Join images left to right (padding with black to the tallest)."""
    h = max(i[1] for i in images)
    w = sum(i[0] for i in images) + gap * (len(images) - 1)
    rows = []
    for y in range(h):
        row = bytearray()
        for k, (iw, ih, px) in enumerate(images):
            row += px[y * iw * 3 : (y + 1) * iw * 3] if y < ih else bytes(iw * 3)
            if k < len(images) - 1:
                row += bytes(gap * 3)
        rows.append(bytes(row))
    return w, h, b"".join(rows)


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("dir", type=Path)
    ap.add_argument("--sheet", action="store_true", help="also write sheet_<mode>.png (all presets side by side)")
    args = ap.parse_args()
    files = sorted(args.dir.glob("*.ppm"))
    if not files:
        print(f"no .ppm files in {args.dir}", file=sys.stderr)
        return 1
    loaded = {}
    for f in files:
        w, h, px = read_ppm(f)
        write_png(f.with_suffix(".png"), w, h, px)
        loaded[f.stem] = (w, h, px)
        print(f"{f.with_suffix('.png')}  {w}x{h}")
    if args.sheet:
        for mode in ("shout", "fight"):
            imgs = [v for k, v in loaded.items() if k.endswith("_" + mode)]
            if imgs:
                w, h, px = sheet(imgs)
                out = args.dir / f"sheet_{mode}.png"
                write_png(out, w, h, px)
                print(f"{out}  {w}x{h}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
