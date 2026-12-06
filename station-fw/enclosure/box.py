#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.10,<3.13"
# dependencies = ["cadquery>=2.4"]
# ///
"""Parametric enclosure for the sensor station (front shell + back lid).

    uv run enclosure/box.py            # writes enclosure/out/{body,lid,panel_test}.stl, station.step, *.svg

Coordinates: x = width (mic A at -x, mic B at +x), y = height, z = depth.
z = 0 is the OUTSIDE of the front panel (faces the arena); the cavity opens at z = D
(the back), where the lid closes it. The body prints front-face-down, the lid
plate-down. All sizes are mm; the values marked MEASURE are assumptions, check them
against your parts and edit before printing.
"""

from __future__ import annotations

import sys
from pathlib import Path

import cadquery as cq

# ---- parts (MEASURE) ---------------------------------------------------------------
MIC_PITCH = 130.0  # centre to centre, firmware d_mm
MIC_W, MIC_H = 17.0, 12.5  # breakout outline, pin edge along x on top (photo ~16.5 x 12, MEASURE)
MIC_PORT_DX, MIC_PORT_DY = 0.0, -0.7  # PCB port hole (~1.3 mm) is ~0.7 mm from centre, away from the pin edge
MIC_PORT_D = 2.4  # through-hole diameter (>= the port, keep >= 2 mm)
GASKET = 1.0  # foam gasket thickness between breakout and front wall
RADAR_W, RADAR_H = 22.0, 16.0  # LD2410 board; pin header along the bottom (-y) edge
PB_W, PB_H = 70.0, 50.0  # perfboard PY-5CM*7CM, 24 x 18 holes, 4 corner mounting holes about 3 mm in
PB_HOLE_INSET = 3.0  # corner hole inset on the perfboard (for the posts)
DEVKIT_L = 55.0  # station 1 (38-pin) devkit length, USB end flush with the perfboard right edge. The 30-pin devkit (51.5 mm) is placed so its USB end is also flush (docs/PERFBOARD.md)
USB_SLOT_W, USB_SLOT_H = 13.0, 9.0  # cut-out for the plug overmould

# ---- box ----------------------------------------------------------------------------
WALL = 2.4  # side walls
FRONT = 3.0  # front panel thickness (mic holes go through this)
FOAM_D, FOAM_T = 12.0, 1.5  # recess on the outside of each mic hole for a foam windscreen disc
RADAR_WINDOW = 1.2  # front panel thickness over the radar antenna
W_IN, H_IN, D_IN = 156.0, 56.0, 32.0  # interior (cavity) size
POST_D, SCREW_PILOT, SCREW_CLR = 7.0, 2.6, 3.2  # M3 self tapping in the body posts
LID_T, LIP_H, LIP_T = 2.4, 2.0, 1.2
STANDOFF_H, STANDOFF_D = 6.0, 5.0  # perfboard standoffs on the lid
PB_CX = 42.0  # perfboard centre x: its USB-side edge sits 1 mm from the wall (interior half width 78)
USB_Z_FROM_LID = 18.7  # USB centre below the lid face: standoff 6 + perfboard 1.6 + female header 8.0 (measured) + devkit pcb 1.6 + half the connector 1.5

W, H, D = W_IN + 2 * WALL, H_IN + 2 * WALL, FRONT + D_IN
FIT = 0.2  # printing clearance per side

mic_x = (-MIC_PITCH / 2, MIC_PITCH / 2)


def box(w, h, d, x=0.0, y=0.0, z=0.0):
    return cq.Workplane("XY").box(w, h, d, centered=(True, True, False)).translate((x, y, z))


def cyl(dia, h, x=0.0, y=0.0, z=0.0):
    return cq.Workplane("XY").circle(dia / 2).extrude(h).translate((x, y, z))


def corners():
    px, py = W_IN / 2 - POST_D / 2, H_IN / 2 - POST_D / 2
    return [(sx * px, sy * py) for sx in (-1, 1) for sy in (-1, 1)]


def build_body() -> cq.Workplane:
    body = box(W, H, D).edges("|Z").fillet(3.0)
    body = body.cut(box(W_IN, H_IN, D_IN + 1, z=FRONT))

    # corner posts for the lid screws
    for x, y in corners():
        post = cyl(POST_D, D_IN, x, y, FRONT).cut(cyl(SCREW_PILOT, 14, x, y, D - 14))
        body = body.union(post)

    # mic seats: retaining frame around each breakout, port hole + outside countersink
    for x in mic_x:
        frame = box(MIC_W + 4.4, MIC_H + 4.4, GASKET + 3.0, x, 0, FRONT).cut(
            box(MIC_W + 0.4, MIC_H + 0.4, GASKET + 3.0, x, 0, FRONT)
        )
        body = body.union(frame)
        px, py = x + MIC_PORT_DX, MIC_PORT_DY
        body = body.cut(cyl(MIC_PORT_D, FRONT + 1, px, py, -0.5))
        body = body.cut(cyl(FOAM_D, FOAM_T, px, py, -0.01))  # foam windscreen pocket

    # radar seat: thin window in the front panel, frame with a notch for the header edge
    win = box(RADAR_W - 2, RADAR_H - 2, FRONT - RADAR_WINDOW + 0.01, 0, 0, RADAR_WINDOW)
    body = body.cut(win)
    rf = box(RADAR_W + 4.4, RADAR_H + 4.4, 4.0, 0, 0, FRONT).cut(box(RADAR_W + 0.4, RADAR_H + 0.4, 4.0, 0, 0, FRONT))
    rf = rf.cut(box(RADAR_W - 4, 6.0, 4.0, 0, -(RADAR_H / 2 + 1.5), FRONT))  # header notch
    body = body.union(rf)

    # USB slot in the +x wall
    usb_z = D - USB_Z_FROM_LID
    body = body.cut(
        cq.Workplane("YZ").rect(USB_SLOT_W, USB_SLOT_H).extrude(WALL + 2).translate((W / 2 - WALL - 1, 0, usb_z))
    )
    return body


def build_lid() -> cq.Workplane:
    lid = box(W, H, LID_T).edges("|Z").fillet(3.0)
    # inner lip that locates the lid in the cavity (printed upward, so +z here)
    ring = box(W_IN - 2 * FIT, H_IN - 2 * FIT, LIP_H, z=LID_T).cut(
        box(W_IN - 2 * FIT - 2 * LIP_T, H_IN - 2 * FIT - 2 * LIP_T, LIP_H, z=LID_T)
    )
    for x, y in corners():
        ring = ring.cut(cyl(POST_D + 1.6, LIP_H, x, y, LID_T))
    lid = lid.union(ring)
    for x, y in corners():
        lid = lid.cut(cyl(SCREW_CLR, LID_T, x, y, 0))
        cs = cq.Solid.makeCone(3.2, SCREW_CLR / 2, 1.6, cq.Vector(x, y, 0), cq.Vector(0, 0, 1))  # countersink on the OUTER face (bed side)
        lid = lid.cut(cq.Workplane("XY").add(cs))
    # perfboard standoffs (corner holes) with small pilots for M2 self tapping
    for sx in (-1, 1):
        for sy in (-1, 1):
            x = PB_CX + sx * (PB_W / 2 - PB_HOLE_INSET)
            y = sy * (PB_H / 2 - PB_HOLE_INSET)
            lid = lid.union(cyl(STANDOFF_D, STANDOFF_H, x, y, LID_T).cut(cyl(1.8, STANDOFF_H, x, y, LID_T)))
    return lid


def main() -> None:
    out = Path(__file__).parent / "out"
    out.mkdir(exist_ok=True)
    # build_body() puts the USB slot at +x. Seen from the arena (outside the front panel) +x is on the
    # LEFT, which would put mic A (left channel) on the right. Mirror the body so that, seen from the
    # front, mic A (SEL = GND, left channel, negative angles) is on the LEFT, mic B on the RIGHT, and the
    # USB slot is in the RIGHT side wall. Mics are symmetric, so only the USB slot and the perfboard move.
    body, lid = build_body().mirror("YZ"), build_lid()
    # The lid is flipped about y when assembled (x -> -x), so standoffs at lid x = +PB_CX land at
    # body x = -PB_CX: on the same side as the mirrored USB slot (-x wall). Check it.
    usb_x = -(W / 2)
    standoff_x_in_body = -PB_CX
    assert usb_x * standoff_x_in_body > 0, "perfboard standoffs and USB slot are on opposite sides"
    cq.exporters.export(body, str(out / "body.stl"))
    cq.exporters.export(lid, str(out / "lid.stl"))
    cq.exporters.export(body.intersect(box(W, H, FRONT + 5.0)), str(out / "panel_test.stl"))  # fit check: mic seats + radar window
    asm = body.union(lid.rotate((0, 0, 0), (0, 1, 0), 180).translate((0, 0, D + LID_T)))
    cq.exporters.export(asm, str(out / "station.step"))
    for name, shape, view in (("front", body, (0, 0, -1)), ("top", body, (0, -1, 0)), ("lid", lid, (0, 0, 1))):
        cq.exporters.export(shape, str(out / f"{name}.svg"), opt={"projectionDir": view, "showHidden": False, "width": 1200, "height": 500})
    bb = body.val().BoundingBox()
    print(f"USB slot wall x={usb_x:+.1f}; perfboard centre x={standoff_x_in_body:+.1f} (body frame, +x = left seen from the arena)")
    print(f"body {bb.xlen:.1f} x {bb.ylen:.1f} x {bb.zlen:.1f} mm; interior {W_IN} x {H_IN} x {D_IN}")
    print(f"mic centres x = {mic_x[0]:+.1f}, {mic_x[1]:+.1f} (pitch {mic_x[1] - mic_x[0]:.1f}); outputs in {out}")


if __name__ == "__main__":
    sys.exit(main())
