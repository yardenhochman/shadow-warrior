#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.10"
# dependencies = []
# ///
"""v2 sensor station perfboard (Waveshare ESP32-S3-POE-ETH). Writes out/station-*.{svg,md}.

    uv run hardware/v2/station.py
"""
import sys
from pathlib import Path

from perf import Board, Part, two, xh
from schematic import sheet_svg

# Waveshare's pinout picture shows the W5500 / USB-C face with the USB end up. The board is socketed with
# that face DOWN (RJ45 and PoE module up), so with the RJ45 end on the right the IO33..IO20 row is on top.
TOP = "33 34 GND 35 36 37 38 GND 39 40 41 42 GND 45 46 47 48 GND 19 20".split()
BOT = "43 44 GND 0 1 2 3 GND 15 RUN 18 16 GND 17 21 3V3 3V3_EN GND VSYS VBUS".split()
COL0, ROW_T, ROW_B = 7, 9, 16  # rows 17.78 mm = 7 holes apart
USED = {"T38": "BCLK_S", "T39": "WS_S", "T40": "DIN0", "T41": "DIN1", "T47": "SDA", "T48": "SCL",
        "B17": "R1_TX", "B18": "R1_RX", "B2": "R1_OUT", "B15": "R2_TX", "B16": "R2_RX", "B1": "PIR",
        "B3V3": "3V3", "BVBUS": "5V"}
GND_PINS = {("T", 24), ("B", 19)}  # side, column
FORBIDDEN = {"33", "34", "35", "36", "37", "0", "3", "45", "46", "19", "20", "43", "44"}  # PSRAM, straps, USB, UART0

NETS = {"5V": "#ea580c", "3V3": "#991b1b", "VMIC": "#ef4444", "GND": "#374151", "BCLK_S": "#1e3a8a", "BCLK": "#2563eb",
        "WS_S": "#0e7490", "WS": "#06b6d4", "DIN0": "#7c3aed", "DIN1": "#c026d3", "R1_TX": "#15803d", "R1_RX": "#65a30d",
        "R1_OUT": "#a16207", "R2_TX": "#0f766e", "R2_RX": "#14b8a6", "PIR": "#be185d", "SDA": "#9333ea", "SCL": "#4f46e5"}


def module() -> Part:
    pins, nets, names = {}, {}, {}
    for side, row, lst in (("T", ROW_T, TOP), ("B", ROW_B, BOT)):
        for i, nm in enumerate(lst):
            k, c = f"{side}{i + 1}", COL0 + i
            pins[k], names[k] = (c, row), nm if not nm.isdigit() else f"IO{nm}"
            nets[k] = ("GND" if (side, c) in GND_PINS else None) if nm == "GND" else USED.get(side + nm)
            assert not (nets[k] and nm in FORBIDDEN), f"IO{nm} is reserved"
    # PCB 72.8 x 21 mm; last pin to the RJ45 end 19.87 mm
    body = (26 + 19.87 / 2.54 - 72.8 / 2.54, 12.5 - 10.5 / 2.54, 26 + 19.87 / 2.54, 12.5 + 10.5 / 2.54)
    return Part("U1", "module", "Waveshare ESP32-S3-POE-ETH on two 1x20 female headers", pins, nets, body,
                "U1  ESP32-S3-POE-ETH", names, over=True, note="RJ45 + PoE side UP, RJ45 to the right; USB-C hangs underneath")


def mic(ref, col, row, sel, din, n):
    pins = [("3V", "VMIC"), ("GND", "GND"), ("SCK", "BCLK"), ("WS", "WS"), ("SD", din), ("L/R", sel)]
    return xh(ref, col, row, pins, f"JST-XH 6-pin: mic {n} ({'left' if sel == 'GND' else 'right'} slot of {din})", f"{ref} MIC {n}")


PARTS = [
    module(),
    mic("J1", 8, 2, "GND", "DIN0", 1), mic("J2", 8, 6, "VMIC", "DIN0", 2),
    mic("J3", 16, 2, "GND", "DIN1", 3), mic("J4", 16, 6, "VMIC", "DIN1", 4),
    xh("J5", 19, 23, [("5V", "5V"), ("GND", "GND"), ("TX", "R1_TX"), ("RX", "R1_RX"), ("OUT", "R1_OUT")], "JST-XH 5-pin: LD2410", "J5 LD2410"),
    xh("J6", 13, 23, [("5V", "5V"), ("GND", "GND"), ("TX", "R2_TX"), ("RX", "R2_RX")], "JST-XH 4-pin: LD2450 (optional)", "J6 LD2450"),
    xh("J7", 8, 23, [("5V", "5V"), ("OUT", "PIR"), ("GND", "GND")], "JST-XH 3-pin: PIR (optional)", "J7 PIR"),
    xh("J8", 25, 2, [("3V3", "3V3"), ("GND", "GND"), ("SDA", "SDA"), ("SCL", "SCL")], "JST-XH 4-pin: light sensor (optional)", "J8 LIGHT"),
    two("R1", "resistor", "33 ohm 1/4 W", (13, 8), (9, 8), "BCLK_S", "BCLK", .45, label="R1 33"),
    two("R2", "resistor", "33 ohm 1/4 W", (15, 8), (19, 8), "WS_S", "WS", .45, label="R2 33"),
    two("R3", "resistor", "47 ohm 1/4 W", (22, 17), (18, 17), "3V3", "VMIC", .45, label="R3 47"),
    two("R4", "resistor", "100k 1/8 W (short body)", (12, 4), (9, 4), "DIN0", "GND", .45, label="R4 100k"),
    two("R5", "resistor", "100k 1/8 W (short body)", (20, 4), (17, 4), "DIN1", "GND", .45, label="R5 100k"),
    two("C1", "ecap", "10 uF >= 6.3 V", (25, 5), (25, 6), "VMIC", "GND", .98, ("+", "-")),
    two("C2", "cap", "100 nF", (28, 5), (28, 6), "VMIC", "GND", .45),
    two("C3", "ecap", "470 uF >= 10 V, 8 mm can", (26, 21), (26, 19), "5V", "GND", 1.57, ("+", "-")),
    two("C4", "cap", "100 nF", (23, 21), (23, 19), "5V", "GND", .45),
]
LINKS = [(net, (c0 + i, 2), (c0 + i, 6)) for c0, din in ((8, "DIN0"), (16, "DIN1"))
         for i, net in enumerate(("VMIC", "GND", "BCLK", "WS", din))]
LINKS += [("5V", (8, 21), (26, 21)), ("GND", (10, 19), (26, 19))]

STEPS = [
    ("Sockets", ["U1"], "Fit two 1x20 female headers with the module plugged in, solder the four corner pins, unplug it, solder the rest. "
     "Check that VBUS on the module silkscreen is over P26 and IO20 over I26: the RJ45 side faces up."),
    ("Resistors and small capacitors", ["R1", "R2", "R3", "R4", "R5", "C2", "C4"], "Lay flat."),
    ("Connectors", ["J1", "J2", "J3", "J4", "J5", "J6", "J7", "J8"], "Pin 1 on the left, latch side as drawn. XH pitch is 2.50 mm: ease the 6-pin ones in evenly."),
    ("Electrolytics", ["C1", "C3"], "Stripe = minus. Reversed electrolytics can burst."),
    ("Links, bridges, wires", [], "Bare links first, then bridges, then insulated wires shortest first."),
    ("Checks and first power", [], "Run the meter checks. Then power the module alone: P26 to P19 must read 4.7-5.2 V and P22 3.3 V before any sensor is plugged in. "
     "Never connect PoE and a powered USB cable together."),
]


def board() -> Board:
    return Board("v2 sensor station perfboard", 30, 24, 90, 70, NETS, PARTS, LINKS, keepouts=[(0.4, 6.5, 5.4, 18.5)],
                 module_joins=("GND",), note="7 x 9 cm board, 24 x 30 holes, 2.54 mm. Generated and checked by hardware/v2/station.py")


def main() -> int:
    b = board()
    out = Path(__file__).parent / "out"
    out.mkdir(exist_ok=True)
    md = b.sheet("hardware/v2/station.py", STEPS)
    err = b.check()
    if err:
        print("\n".join("ERROR " + e for e in err))
        return 1
    (out / "station-perfboard.svg").write_text(b.svg())
    (out / "station-build.md").write_text(md)
    groups = [("Controller", ["U1"]), ("Microphones (pair 1 = mics 1+2, pair 2 = mics 3+4)", ["J1", "J2", "J3", "J4"]),
              ("Clock series and data pull-downs", ["R1", "R2", "R4", "R5"]), ("Filtered mic supply", ["R3", "C1", "C2"]),
              ("Radars and optional sensors", ["J5", "J6", "J7", "J8"]), ("5 V bulk", ["C3", "C4"])]
    (out / "station-schematic.svg").write_text(sheet_svg("v2 sensor station: schematic", b, groups))
    print(f"station OK: {len(PARTS)} parts, {len(b.conns)} connections, {sum(c.kind == 'wire' for c in b.conns)} wires")
    return 0


if __name__ == "__main__":
    sys.exit(main())
