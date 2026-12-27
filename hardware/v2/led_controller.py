#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.10"
# dependencies = []
# ///
"""v2 LED controller perfboard (WT32-ETH01 running WLED, 5 V). Writes out/led-*.{svg,md}.

    uv run hardware/v2/led_controller.py
"""
import sys
from pathlib import Path

from perf import Board, Part, term, two
from schematic import power_svg, sheet_svg

# Top view (RJ45 up, pins down), RJ45 end on the right. Rows 22.86 mm = 9 holes apart.
TOP = "TXD RXD IO0 GND IO39 IO36 IO15 IO14 IO12 IO35 IO4 IO2 GND".split()
BOT = "EN GND 3V3 EN IO32 IO33 IO5 IO17 GND 3V3 GND 5V LINK".split()
COL0, ROW_T, ROW_B = 13, 8, 17
USED = {(13, "T"): "TXD", (14, "T"): "RXD", (15, "T"): "IO0", (20, "T"): "LED1", (23, "T"): "LED0", (25, "T"): "GND",
        (13, "B"): "EN", (14, "B"): "GND", (23, "B"): "GND", (24, "B"): "5V"}
NETS = {"5V": "#ea580c", "GND": "#374151", "LED0": "#2563eb", "LED1": "#7c3aed", "Y0": "#0891b2", "Y1": "#c026d3",
        "DATA0": "#15803d", "DATA1": "#65a30d", "EN": "#a16207", "IO0": "#be185d", "TXD": "#0f766e", "RXD": "#4f46e5"}


def module() -> Part:
    pins, nets, names = {}, {}, {}
    for side, row, lst in (("T", ROW_T, TOP), ("B", ROW_B, BOT)):
        for i, nm in enumerate(lst):
            k, c = f"{side}{i + 1}", COL0 + i
            pins[k], names[k], nets[k] = (c, row), nm, USED.get((c, side))
    # PCB 26 mm wide; 8.45 mm before the first pin, RJ45 end about 21 mm after the last
    body = (13 - 8.45 / 2.54, 12.5 - 13 / 2.54, 25 + 21.1 / 2.54, 12.5 + 13 / 2.54)
    return Part("U1", "module", "WT32-ETH01 (NOT the -EVO) on two 1x13 female headers", pins, nets, body, "U1  WT32-ETH01",
                names, over=True, note="RJ45 up and to the right, antenna to the left")


def dip() -> Part:
    # SN74AHCT125N, notch left: pins 1-7 along the bottom row, 8-14 back along the top row
    nets = ["GND", "LED0", "Y0", "GND", "LED1", "Y1", "GND", None, "GND", "GND", None, "GND", "GND", "5V"]
    names = "/1OE 1A 1Y /2OE 2A 2Y GND 3Y 3A /3OE 4Y 4A /4OE VCC".split()
    pins = {str(i + 1): ((14 + i, 6) if i < 7 else (20 - (i - 7), 3)) for i in range(14)}
    return Part("U2", "dip", "SN74AHCT125N in a DIP-14 socket", pins, {str(i + 1): n for i, n in enumerate(nets)},
                (13.5, 2.7, 20.5, 6.3), "U2 74AHCT125", {str(i + 1): n for i, n in enumerate(names)})


PARTS = [
    module(), dip(),
    term("J1", 4, 19, [("5V", "5V"), ("GND", "GND"), ("GND", "GND")], "5.08 mm pluggable, 3-pin: 5 V from the 1 A fuse", "J1 5V IN"),
    term("J2", 4, 3, [("DATA", "DATA0"), ("GND", "GND")], "5.08 mm pluggable, 2-pin: strip data", "J2 STRIP DATA"),
    term("J3", 4, 9, [("DATA", "DATA1"), ("GND", "GND")], "5.08 mm pluggable, 2-pin: spare data", "J3 SPARE DATA"),
    Part("J4", "header", "1x5 male pin header: programming (3.3 V serial)", {str(i + 1): (23 + i, 2) for i in range(5)},
         dict(zip("12345", ("EN", "IO0", "RXD", "TXD", "GND"))), (22.5, 1.5, 27.5, 2.5), "J4 PROG",
         dict(zip("12345", ("EN", "IO0", "RXD", "TXD", "GND")))),
    two("R1", "resistor", "330 ohm 1/4 W", (12, 3), (8, 3), "Y0", "DATA0", .45, label="R1 330"),
    two("R2", "resistor", "330 ohm 1/4 W", (12, 5), (8, 5), "Y1", "DATA1", .45, label="R2 330"),
    two("R3", "resistor", "10k 1/4 W", (15, 7), (11, 7), "LED0", "GND", .45, label="R3 10k"),
    two("R4", "resistor", "10k 1/4 W", (18, 7), (22, 7), "LED1", "GND", .45, label="R4 10k"),
    two("C1", "ecap", "470 uF >= 10 V, 8 mm can", (18, 19), (18, 21), "5V", "GND", 1.57, ("+", "-")),
    two("C2", "cap", "100 nF", (14, 2), (15, 2), "5V", "GND", .45),
    two("C3", "ecap", "10 uF >= 6.3 V (slow-PSU boot fix)", (13, 20), (13, 21), "EN", "GND", .98, ("+", "-")),
    two("D1", "tvs", "P6KE6.8A, band to 5 V", (9, 19), (9, 23), "5V", "GND", .7, ("K", "A")),
]
LINKS = [("5V", (4, 19), (24, 19)), ("GND", (4, 21), (23, 21)), ("GND", (4, 23), (9, 23))]
STEPS = [
    ("Sockets", ["U1", "U2"], "Two 1x13 female headers and a DIP-14 socket. Fit the headers with the module plugged in. Check 5V on the module silkscreen "
     "is over Q24 and IO4 over H23. Some listings show IO5 and IO35 swapped; neither is used here."),
    ("Resistors, C2, D1", ["R1", "R2", "R3", "R4", "C2", "D1"], "D1's band goes to S9 (5 V)."),
    ("Terminals and header", ["J1", "J2", "J3", "J4"], "Openings face the board's left edge."),
    ("Electrolytics", ["C1", "C3"], "Stripe = minus. Reversed electrolytics can burst."),
    ("Links, bridges, wires", [], "Bare links first, then bridges, then insulated wires shortest first."),
    ("Checks and first power", [], "Run the meter checks. Power J1 with U1 and U2 out: Q24 must read 4.75-5.25 V. Then fit U2, then U1. "
     "While programming, power the board from J1 and connect only GND, TXD, RXD (3.3 V levels), IO0 and EN to the adapter, never its supply pin. J4 names are the module's own pins, so adapter TX goes to RXD. Hold IO0 low, pulse EN low, release: "
     "C3 slows EN, so auto-reset adapters may need this by hand."),
]


def board() -> Board:
    return Board("v2 LED controller perfboard", 30, 24, 90, 70, NETS, PARTS, LINKS,
                 note="7 x 9 cm board, 24 x 30 holes, 2.54 mm. Strip current never crosses this board. Generated and checked by hardware/v2/led_controller.py")


def main() -> int:
    b = board()
    out = Path(__file__).parent / "out"
    out.mkdir(exist_ok=True)
    md = b.sheet("hardware/v2/led_controller.py", STEPS)
    err = b.check()
    if err:
        print("\n".join("ERROR " + e for e in err))
        return 1
    (out / "led-perfboard.svg").write_text(b.svg())
    (out / "led-build.md").write_text(md)
    groups = [("Controller", ["U1"]), ("3.3 V to 5 V level shifter", ["U2", "C2"]), ("Boot-time pull-downs", ["R3", "R4"]),
              ("Data outputs", ["R1", "J2", "R2", "J3"]), ("5 V input, clamp, bulk", ["J1", "D1", "C1"]), ("Programming and reset delay", ["J4", "C3"])]
    (out / "led-schematic.svg").write_text(sheet_svg("v2 LED controller: schematic", b, groups))
    (out / "led-power-wiring.svg").write_text(power_svg())
    print(f"led controller OK: {len(PARTS)} parts, {len(b.conns)} connections, {sum(c.kind == 'wire' for c in b.conns)} wires")
    return 0


if __name__ == "__main__":
    sys.exit(main())
