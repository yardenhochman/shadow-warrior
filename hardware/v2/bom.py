#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.10"
# dependencies = []
# ///
"""Bill of materials for the v2 build. Writes out/bom.md and out/bom.csv.

    uv run bom.py [--stations 2] [--premade 5] [--leds 0]      # default: the first build

Every part on the perfboards must be claimed by exactly one line (by reference), so a layout change that is not
reflected here fails.
"""
import argparse
import csv
import sys
from pathlib import Path

import led_controller
import station

ALL, OPT = "", "optional"
# (section, item, spec to buy by, qty per unit, unit, board refs covered, note)
STATION = [
    ("Modules", "Waveshare ESP32-S3-POE-ETH", "the -POE- version, PoE module fitted", 1, "pc", "U1", ALL),
    ("Modules", "INMP441 I2S mic breakout", "round 14 mm, 6 pins; buy 1-2 extra", 4, "pc", "", ALL),
    ("Modules", "HLK-LD2410C radar", "5 V, UART", 1, "pc", "", ALL),
    ("Modules", "HLK-LD2450 radar", "5 V, UART", 1, "pc", "", OPT),
    ("Modules", "AM312 mini PIR", "3-pin, 10 mm dome", 1, "pc", "", OPT),
    ("Modules", "BH1750 or VEML7700 light sensor breakout", "I2C, 3.3 V", 1, "pc", "", OPT),
    ("Board", "Perfboard 7 x 9 cm", "2.54 mm, at least 24 x 30 holes, isolated pads", 1, "pc", "", ALL),
    ("Board", "Female header 1x20", "2.54 mm, 8.5 mm high", 2, "pc", "", ALL),
    ("Board", "JST-XH header 6-pin, vertical", "B6B-XH-A type", 4, "pc", "J1 J2 J3 J4", ALL),
    ("Board", "JST-XH header 5-pin, vertical", "B5B-XH-A type", 1, "pc", "J5", ALL),
    ("Board", "JST-XH header 4-pin, vertical", "B4B-XH-A type", 2, "pc", "J6 J8", OPT),
    ("Board", "JST-XH header 3-pin, vertical", "B3B-XH-A type", 1, "pc", "J7", OPT),
    ("Board", "Resistor 33 ohm", "1/4 W", 2, "pc", "R1 R2", ALL),
    ("Board", "Resistor 47 ohm", "1/4 W", 1, "pc", "R3", ALL),
    ("Board", "Resistor 100k", "1/8 W, short body", 2, "pc", "R4 R5", ALL),
    ("Board", "Electrolytic 10 uF", ">= 6.3 V, 5 mm can", 1, "pc", "C1", ALL),
    ("Board", "Electrolytic 470 uF", ">= 10 V, 8 mm can", 1, "pc", "C3", ALL),
    ("Board", "Ceramic 100 nF", "through-hole", 2, "pc", "C2 C4", ALL),
    ("Cables", "JST-XH housing 6-pin", "XHP-6", 4, "pc", "", ALL),
    ("Cables", "JST-XH housing 5-pin", "XHP-5", 1, "pc", "", ALL),
    ("Cables", "JST-XH housing 4-pin", "XHP-4", 2, "pc", "", OPT),
    ("Cables", "JST-XH housing 3-pin", "XHP-3", 1, "pc", "", OPT),
    ("Cables", "JST-XH crimp contact", "SXH-001T type; 40 used, rest spare", 50, "pc", "", ALL),
    ("Cables", "Hookup wire 26 AWG, stranded", "sensor cables", 8, "m", "", ALL),
    ("Cables", "Wire 30 AWG, insulated", "board wiring", 2, "m", "", ALL),
    ("Cables", "Tinned copper wire 0.6 mm", "bare links", 0.5, "m", "", ALL),
    ("Box", "3D prints: station body, lid, nut cap, pod, pod back", "out/station-*.stl, PETG", 1, "set", "", ALL),
    ("Box", "Hex nut 3/8 inch-16", "9/16 inch across flats", 1, "pc", "", ALL),
    ("Box", "M3 x 10 self-tapping screw", "lid 4, nut cap 2, pod pivot 2, pod back 2", 10, "pc", "", ALL),
    ("Box", "M2 x 6 self-tapping screw", "perfboard", 4, "pc", "", ALL),
    ("Box", "Foam disc 12 mm", "open-cell, about 1.5 mm", 4, "pc", "", ALL),
    ("Box", "Clear disc 13 mm", "1.5 mm acrylic, light sensor window", 1, "pc", "", OPT),
    ("Box", "Cable tie, 3 mm wide or less", "Ethernet strain relief", 2, "pc", "", ALL),
    ("Mounting", "Stand, 1.5 m or taller", "weighted base or sandbag; check its top thread", 1, "pc", "", ALL),
    ("Mounting", "Thread adapter to 3/8 inch-16", "only if the stand is 1/4 inch or 5/8 inch-27", 1, "pc", "", OPT),
]
LED = [
    ("Modules", "WT32-ETH01", "NOT the -EVO; pins soldered", 1, "pc", "U1", ALL),
    ("Board", "Perfboard 7 x 9 cm", "2.54 mm, at least 24 x 30 holes, isolated pads", 1, "pc", "", ALL),
    ("Board", "Female header 1x13", "2.54 mm, 8.5 mm high", 2, "pc", "", ALL),
    ("Board", "SN74AHCT125N", "DIP-14; AHCT or HCT, not HC", 1, "pc", "U2", ALL),
    ("Board", "DIP-14 socket", "7.62 mm wide", 1, "pc", "", ALL),
    ("Board", "Pluggable terminal 5.08 mm, 3-pin", "board socket (right angle) + screw plug", 1, "pair", "J1", ALL),
    ("Board", "Pluggable terminal 5.08 mm, 2-pin", "board socket (right angle) + screw plug", 2, "pair", "J2 J3", ALL),
    ("Board", "Male pin header 1x5", "2.54 mm", 1, "pc", "J4", ALL),
    ("Board", "Resistor 330 ohm", "1/4 W", 2, "pc", "R1 R2", ALL),
    ("Board", "Resistor 10k", "1/4 W", 2, "pc", "R3 R4", ALL),
    ("Board", "Electrolytic 470 uF", ">= 10 V, 8 mm can", 1, "pc", "C1", ALL),
    ("Board", "Electrolytic 10 uF", ">= 6.3 V, 5 mm can", 1, "pc", "C3", ALL),
    ("Board", "Ceramic 100 nF", "through-hole", 1, "pc", "C2", ALL),
    ("Board", "P6KE6.8A clamp diode", "DO-15, unidirectional (not -CA)", 1, "pc", "D1", ALL),
    ("Power", "5 V PSU, 7 A", "screw terminals; or 5 V barrel, centre plus", 1, "pc", "", ALL),
    ("Power", "Blade fuse block, 4-way", "common input, screw terminals", 1, "pc", "", ALL),
    ("Power", "Blade fuse 5 A", "strip feeds; same blade size as the block", 2, "pc", "", ALL),
    ("Power", "Blade fuse 1 A", "perfboard feed; same blade size as the block", 1, "pc", "", ALL),
    ("Power", "GND bus bar", "screw type, 6 or more positions, 10 A or more", 1, "pc", "", ALL),
    ("Power", "Inline pluggable terminal 5.08 mm, 3-pin", "both halves screw, 10 A or more; PSU input", 1, "pair", "", ALL),
    ("Power", "Electrolytic 1000 uF", ">= 10 V, at the strip start", 1, "pc", "", ALL),
    ("Power", "Panel barrel jack 5.5 x 2.5 mm", "8 A or more; barrel PSUs only", 1, "pc", "", OPT),
    ("Cables", "Wire 16 AWG, red + black", "PSU to box, fuse and GND bars", 1.5, "m pair", "", ALL),
    ("Cables", "Wire 18 AWG, red + black", "strip feeds: far end about 4 m, near end 0.5 m", 5, "m pair", "", ALL),
    ("Cables", "Wire 22 AWG, 2-core", "data + GND, 0.5 m or less; perfboard feed", 1, "m", "", ALL),
    ("Cables", "Wire 30 AWG, insulated", "board wiring", 2, "m", "", ALL),
    ("Cables", "Tinned copper wire 0.6 mm", "bare links", 0.5, "m", "", ALL),
    ("Cables", "Ferrules and ring/fork lugs", "for 16, 18 and 22 AWG", 1, "set", "", ALL),
    ("Box", "3D prints: LED body, lid", "out/led-*.stl, PETG", 1, "set", "", ALL),
    ("Box", "Cable gland PG9", "PSU cable, strip start", 2, "pc", "", ALL),
    ("Box", "Cable gland PG7", "strip end feed", 1, "pc", "", ALL),
    ("Box", "M3 x 10 self-tapping screw", "lid 4, bus bar 2", 6, "pc", "", ALL),
    ("Box", "M2 x 6 self-tapping screw", "perfboard", 4, "pc", "", ALL),
    ("Box", "Strap or cable tie, up to 15 mm wide", "box to column", 2, "pc", "", ALL),
]


GLEDOPTO = [
    ("Modules", "Gledopto GL-C-616WL", "Ethernet WLED controller; 5 ordered 2026-12-28", 1, "pc", "", ALL),
    ("Power", "5 V PSU, 7 A", "screw terminals; or 5 V barrel, centre plus", 1, "pc", "", ALL),
    ("Power", "Mini blade fuse 7.5 A (type 297)", "tighter than the 20 A fuse it ships with; needed with a PSU above 10 A", 1, "pc", "", OPT),
    ("Power", "Electrolytic 1000 uF", ">= 10 V, at the strip start; only if it flickers", 1, "pc", "", OPT),
    ("Cables", "Wire 16 AWG, red + black", "PSU to controller", 0.5, "m pair", "", ALL),
    ("Cables", "Wire 18 AWG, red + black", "strip feeds: far end about 4 m, near end 0.5 m", 5, "m pair", "", ALL),
    ("Cables", "Wire 22 AWG, single", "strip data, 0.5 m or less", 0.5, "m", "", ALL),
    ("Cables", "Ferrules and ring/fork lugs", "for 16, 18 and 22 AWG", 1, "set", "", ALL),
]


def shared(stations, leds, premade):
    ports = stations + leds + premade + 1  # + brain
    return [
        ("PoE switch, 802.3af", f"{ports} ports used + router uplink; PoE on {stations} port(s)", 1, "pc"),
        ("Ethernet cable, Cat5e or better", "one per device, plus the uplink", ports + 1, "pc"),
        *([("USB-serial adapter, 3.3 V", "flashing WT32-ETH01", 1, "pc")] if leds else []),
        ("USB-C cable with 5 V wire cut", "or unplug PoE before connecting USB", 1, "pc"),
    ]


def verify(lines, parts, name):
    claimed = [r for ln in lines for r in ln[5].split()]
    refs = [p.ref for p in parts]
    assert sorted(claimed) == sorted(refs), f"{name}: BOM and board differ: {sorted(set(claimed) ^ set(refs))}"
    for ln in lines:
        assert not ln[5] or len(ln[5].split()) == ln[3], f"{name}: {ln[1]} quantity does not match its refs"


def num(x):
    return f"{x:g}"


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--stations", type=int, default=2)
    ap.add_argument("--leds", type=int, default=0, help="own perfboard LED controllers")
    ap.add_argument("--premade", type=int, default=5, help="Gledopto GL-C-616WL controllers")
    a = ap.parse_args()
    verify(STATION, station.PARTS, "station")
    verify(LED, led_controller.PARTS, "led")
    out = Path(__file__).parent / "out"
    md = ["# Hardware v2 bill of materials", "",
          f"Generated by `hardware/v2/bom.py` for **{a.stations} station(s)**, **{a.premade} Gledopto LED controllers** and "
          f"**{a.leds} perfboard LED controllers**. Change with `--stations N --premade N --leds N`. The LED strips, brain, router, speakers and punching bag are not included. "
          "No prices or suppliers yet.", ""]
    total: dict = {}
    for title, lines, n in (("Sensor station", STATION, a.stations), ("LED controller, Gledopto", GLEDOPTO, a.premade),
                            ("LED controller, own perfboard", LED, a.leds)):
        if not n:
            continue
        md += [f"## {title} (x{n})", "", "| Group | Item | Buy by | Each | Total | Refs | |", "|---|---|---|---|---|---|---|"]
        for sec, item, spec, q, unit, refs, opt in lines:
            md.append(f"| {sec} | {item} | {spec} | {num(q)} {unit} | {num(q * n)} {unit} | {refs} | {opt} |")
            t = total.setdefault((item, unit), {"spec": [], "qty": 0, "opt": True})
            t["qty"] += q * n
            t["opt"] &= bool(opt)
            if spec not in t["spec"]:
                t["spec"].append(spec)
        md.append("")
    md += ["## Shared", "", "| Item | Buy by | Total |", "|---|---|---|"]
    for item, spec, q, unit in shared(a.stations, a.leds, a.premade):
        md.append(f"| {item} | {spec} | {q} {unit} |")
        total[(item, unit)] = {"spec": [spec], "qty": q, "opt": False}
    (out / "bom.md").write_text("\n".join(md) + "\n")
    with (out / "bom.csv").open("w", newline="") as f:
        w = csv.writer(f)
        w.writerow(["item", "buy_by", "quantity", "unit", "optional"])
        for (item, unit), t in total.items():
            w.writerow([item, "; ".join(t["spec"]), num(t["qty"]), unit, "yes" if t["opt"] else ""])
    print(f"BOM OK: {len(STATION)} station lines, {len(GLEDOPTO)} Gledopto lines, {len(LED)} perfboard LED lines, {len(total)} items to buy")
    return 0


if __name__ == "__main__":
    sys.exit(main())
