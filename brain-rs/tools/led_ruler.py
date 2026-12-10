#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.11"
# ///
"""Light every WLED strip as a ruler, to count the dead prefix (LEDs outside the tube).

Sends UDP realtime (DRGB) frames straight to the controllers, so stop the brain first
(`sudo systemctl stop shadow-brain` on the station), or it overwrites the frames.

Per strip, from LED 0 (the wiring start):
  - dim base in the column's colour: 0 red, 1 green, 2 blue, 3 yellow, 4 cyan, 5 orange, ...
  - every 5th LED (5, 15, 25, ...) half white, every 10th (10, 20, 30, ...) full white
  - LED number `dead_leds` (the first LED the brain draws on) magenta
So the dead prefix is right when the magenta LED is the first one inside the tube.

    uv run tools/led_ruler.py                         # controllers from the station's config
    uv run tools/led_ruler.py --only 192.168.2.104    # one controller
    uv run tools/led_ruler.py 192.168.2.104:2:20 ...  # ip:column:dead_leds, no station needed
"""

import argparse
import json
import socket
import subprocess
import sys
import time

COLOURS = [(255, 0, 0), (0, 255, 0), (0, 0, 255), (255, 200, 0), (0, 255, 255), (255, 90, 0), (150, 0, 255)]
WLED_PORT = 21324


def station_controllers(host: str) -> list[dict]:
    out = subprocess.run(
        ["ssh", host, "cd /opt/shadow-brain && ./shadow-warrior-brain config get wled.controllers"],
        check=True, capture_output=True, text=True,
    ).stdout
    return json.loads(out[out.index("["):])


def strips_of(c: dict, index: int) -> list[dict]:
    """The controller's strips in LED order, each with its dead prefix (strip value, else the controller's)."""
    strips = c.get("strips") or [{"column": index, "leds": c.get("num_leds", 180)}]
    return [{**s, "dead_leds": s.get("dead_leds") or c.get("dead_leds", 0)} for s in strips]


def ruler(leds: int, column: int, dead: int) -> bytes:
    base = tuple(v * 0.06 for v in COLOURS[column % len(COLOURS)])
    px = bytearray()
    for i in range(leds):
        if dead and i == dead:
            rgb = (255, 0, 255)
        elif i and i % 10 == 0:
            rgb = (255, 255, 255)
        elif i % 5 == 0 and i:
            rgb = (110, 110, 110)
        else:
            rgb = base
        px += bytes(int(v) for v in rgb)
    return bytes(px)


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("targets", nargs="*", help="ip:column:dead_leds (default: the station's wled.controllers)")
    ap.add_argument("--station", default="shadow-brain.local", help="ssh host to read the config from")
    ap.add_argument("--only", action="append", default=[], help="only this ip (repeatable)")
    ap.add_argument("--seconds", type=float, default=300, help="how long to keep the frames up")
    args = ap.parse_args()

    frames: list[tuple[str, bytes, str]] = []
    if args.targets:
        for t in args.targets:
            ip, column, dead = (t.split(":") + ["0", "0"])[:3]
            frames.append((ip, ruler(180, int(column), int(dead)), f"column {column}, dead {dead}"))
    else:
        for i, c in enumerate(station_controllers(args.station)):
            px, desc = b"", []
            for s in strips_of(c, i):
                px += ruler(s["leds"], s["column"], s["dead_leds"])
                desc.append(f"column {s['column']} ({COLOURS[s['column'] % len(COLOURS)]}), dead {s['dead_leds']}")
            frames.append((c["ip"], px, f"{c.get('name', '?')}: " + "; ".join(desc)))
    if args.only:
        frames = [f for f in frames if f[0] in args.only]
    if not frames:
        print("no controllers", file=sys.stderr)
        return 1
    for ip, px, desc in frames:
        print(f"{ip:15} {len(px) // 3} LEDs  {desc}")

    sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    end = time.monotonic() + args.seconds
    try:
        while time.monotonic() < end:
            for ip, px, _ in frames:
                # DRGB, 3 s timeout: WLED goes back to its own effect 3 s after the last frame
                sock.sendto(bytes([2, 3]) + px[: 490 * 3], (ip, WLED_PORT))
            time.sleep(0.2)
    except KeyboardInterrupt:
        pass
    print("done; the strips return to their WLED effect in 3 s")
    return 0


if __name__ == "__main__":
    sys.exit(main())
