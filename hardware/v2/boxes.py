#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.10,<3.13"
# dependencies = ["cadquery>=2.4", "numpy", "pillow"]
# ///
"""v2 enclosures: station box (mics in the lid, tilting radar pod, 3/8" stand mount) and LED controller box.

    uv run hardware/v2/boxes.py      # writes out/*.stl, the drawing sheets out/*-box.svg

mm everywhere, z = 0 is the outside of the floor. Values marked MEASURE are assumptions: check them against your
parts before printing. Stand-in solids for the electronics are checked against the plastic for collisions.
"""
import base64
import io
import math
import sys
from html import escape
from pathlib import Path

import cadquery as cq
import numpy as np
from PIL import Image

OUT = Path(__file__).parent / "out"
WALL, LID, FIT = 2.4, 3.0, 0.25
POST, PILOT, CLR = 8.0, 2.6, 3.4  # M3 self-tapping
SOCKET = 11.0  # female header 8.5 + male header plastic 2.5, perfboard top to module PCB bottom (MEASURE)
PB_T = 1.6


def box(w, d, h, x=0.0, y=0.0, z=0.0):
    return cq.Workplane("XY").box(w, d, h, centered=(True, True, False)).translate((x, y, z))


def cyl(dia, h, x=0.0, y=0.0, z=0.0):
    return cq.Workplane("XY").circle(dia / 2).extrude(h).translate((x, y, z))


def cyl_x(dia, length, x=0.0, y=0.0, z=0.0):
    return cq.Workplane("YZ").circle(dia / 2).extrude(length / 2, both=True).translate((x, y, z))


def cyl_y(dia, length, x=0.0, y=0.0, z=0.0):
    return cq.Workplane("XZ").circle(dia / 2).extrude(length / 2, both=True).translate((x, y, z))


def shell(w, d, h, floor):
    """open-top box with four lid-screw posts; w, d, h are the cavity"""
    b = box(w + 2 * WALL, d + 2 * WALL, floor + h).edges("|Z").fillet(4).cut(box(w, d, h + 1, z=floor))
    for sx in (-1, 1):
        for sy in (-1, 1):
            x, y = sx * (w / 2 - POST / 2 + .5), sy * (d / 2 - POST / 2 + .5)
            b = b.union(cyl(POST, h, x, y, floor)).cut(cyl(PILOT, 14, x, y, floor + h - 14))
    return b


def lid_plate(w, d):
    """plate with a locating lip on its underside; z = 0 is the plane that rests on the box rim"""
    p = box(w + 2 * WALL, d + 2 * WALL, LID).edges("|Z").fillet(4)
    ring = box(w - 2 * FIT, d - 2 * FIT, 2, z=-2).cut(box(w - 3.4, d - 3.4, 2, z=-2))
    for sx in (-1, 1):
        for sy in (-1, 1):
            x, y = sx * (w / 2 - POST / 2 + .5), sy * (d / 2 - POST / 2 + .5)
            ring = ring.cut(box(POST + 2, POST + 2, 2, x, y, -2))
            p = p.cut(cyl(CLR, LID, x, y))
    return p.union(ring)


def standoffs(b, cx, cy, pw, pd, z, h):
    for sx in (-1, 1):
        for sy in (-1, 1):
            x, y = cx + sx * (pw / 2 - 3), cy + sy * (pd / 2 - 3)
            b = b.union(cyl(6, h, x, y, z)).cut(cyl(1.7, 9, x, y, z + h - 9))  # M2 self-tapping
    return b


# ==== station ========================================================================================
S_W, S_D, S_H, S_FLOOR = 112.0, 112.0, 58.0, 4.0
MIC_SIDE = 85.0  # mic square side (centres); diagonal 120.2 mm
MIC_DIA, MIC_PORT = 14.0, 2.4  # INMP441 round breakout (MEASURE), port hole
S_SO = 18.0  # standoff height: clears the stand nut under the board
S_PB_Y = S_D / 2 - 2.5 - 45  # perfboard centre; RJ45 end points to +y (back)
NUT_AF, NUT_H, STUD = 14.29, 8.4, 9.8  # 3/8"-16 hex nut (9/16" across flats) and stud
S_PCB = S_FLOOR + S_SO + PB_T + SOCKET  # underside of the ESP32 module PCB
POD_W, POD_H, POD_D = 60.0, 44.0, 18.0
PIV_IN = 6.0  # pivot distance from the pod's top and back faces
PIV = (0.0, -(S_D / 2 + WALL + PIV_IN + .8), S_FLOOR + S_H - 9.0)


def station_body():
    b = shell(S_W, S_D, S_H, S_FLOOR)
    b = standoffs(b, 0, S_PB_Y, 70, 90, S_FLOOR, S_SO)
    # stand mount: nut drops in from inside and pulls down onto the floor, a screwed cap closes it
    b = b.union(cyl(40, NUT_H + .4, z=S_FLOOR))
    b = b.cut(cq.Workplane("XY").polygon(6, (NUT_AF + .4) / math.cos(math.pi / 6)).extrude(NUT_H + 1).translate((0, 0, S_FLOOR)))
    b = b.cut(cyl(STUD + .6, S_FLOOR))
    for x in (-14, 14):
        b = b.cut(cyl(PILOT, 8, x, 0, S_FLOOR + NUT_H + .4 - 8))
    # RJ45 + USB-C opening, tie tab for the Ethernet cable
    b = b.cut(box(19, 10, 25, 0, S_D / 2 + WALL, S_PCB - 8))
    b = b.union(box(26, 14, 4, 0, S_D / 2 + WALL + 7 - .01, S_PCB - 16))
    for x in (-8, 8):
        b = b.cut(box(3.5, 6, 4, x, S_D / 2 + WALL + 8, S_PCB - 16))
    # pod ears and cable slot (hidden behind the pod)
    y0 = -(S_D / 2 + WALL)
    for sx in (-1, 1):
        x = sx * (POD_W / 2 + .4 + 2.5)
        ear = box(5, abs(PIV[1] - y0) + 1, 12, x, (PIV[1] + y0 + 1) / 2, PIV[2] - 6).union(cyl_x(12, 5, x, PIV[1], PIV[2]))
        b = b.union(ear).cut(cyl_x(CLR, 7, x, PIV[1], PIV[2]))
    return b.cut(box(30, 10, 9, 0, y0, PIV[2] - 28))


def station_lid():
    p = lid_plate(S_W, S_D)
    for x in (-1, 1):
        for y in (-1, 1):
            cx, cy = x * MIC_SIDE / 2, y * MIC_SIDE / 2
            p = p.union(cyl(MIC_DIA + 4, 4, cx, cy, -4).cut(cyl(MIC_DIA + .5, 4, cx, cy, -4)).cut(box(9, 5, 4, cx, cy - y * 9, -4)))
            p = p.cut(cyl(MIC_PORT, LID, cx, cy)).cut(cyl(12, 1.5, cx, cy, LID - 1.5))  # port, foam disc pocket
    p = p.union(box(22, 18, 4, 0, 0, -4).cut(box(19, 15, 4, 0, 0, -4))).cut(cyl(8, LID, 0, 0))  # light sensor
    return p.cut(cyl(13, 1.5, 0, 0, LID - 1.5))  # seat for a clear disc


def nut_cap():
    c = cyl(38, 3)
    for x in (-14, 14):
        c = c.cut(cyl(CLR, 3, x, 0))
    return c


def pod():
    """radar pod, modelled at 0 deg tilt with the pivot at the origin; its front looks along -y"""
    yb, yf, zt = PIV_IN, PIV_IN - POD_D, PIV_IN
    cy, z0 = (yb + yf) / 2, zt - POD_H
    b = box(POD_W, POD_D, POD_H, 0, cy, z0)
    b = b.edges(cq.selectors.NearestToPointSelector((0, yb, zt))).fillet(PIV_IN - .2)
    b = b.cut(box(POD_W - 5, POD_D, POD_H - 14, 0, cy + 3, z0 + 2.4))  # open at the back, below the pivot bar
    z50, z10 = zt - 13.5 - 8.0, z0 + 2.4 + 8.6
    b = b.cut(box(45, 1.8, 15.5, 0, yf + 2.1, z50 - 7.75))  # LD2450: thin window, 1.2 mm of plastic left
    b = b.cut(box(22.6, 1.8, 16.4, -14, yf + 2.1, z10 - 8.2))  # LD2410
    b = b.cut(cyl_y(10.4, 8, 14, yf, z10))  # AM312 PIR dome (MEASURE)
    for sx in (-1, 1):
        b = b.cut(cyl_x(PILOT, 24, sx * POD_W / 2, 0, 0))
        b = b.union(box(6, POD_D - 6, 6, sx * (POD_W / 2 - 5), cy, z0 + 2)).cut(cyl_y(PILOT, 18, sx * (POD_W / 2 - 5.5), yb - 3, z0 + 5))
    return b


def pod_back():
    z0 = PIV_IN - POD_H
    p = box(POD_W - 5.6, 2.2, POD_H - 14.6, 0, PIV_IN - 1.1, z0 + 2.7)
    p = p.cut(box(26, 6, 9, 0, PIV_IN - 1, z0 + 14))
    for sx in (-1, 1):
        p = p.cut(cyl_y(CLR, 8, sx * (POD_W / 2 - 5.5), PIV_IN - 1, z0 + 5))
    return p


def tilt(s, deg):
    return s.rotate((0, 0, 0), (1, 0, 0), -deg).translate(PIV)


def station_parts():
    """stand-ins for the electronics, in place"""
    z = S_FLOOR + S_SO
    yb = S_PB_Y + 45 + 1.5  # module end, 1.5 mm past the perfboard edge
    mod = box(21, 72.8, PB_T, 0, yb - 36.4, S_PCB)
    r = {"perfboard": box(70, 90, PB_T, 0, S_PB_Y, z),
         "module": mod.union(box(16, 21, 13.5, 0, yb - 10.5, S_PCB + PB_T)),
         "poe": box(21, 38, 5, 0, yb - 42, S_PCB + PB_T + 12),  # MEASURE
         "headers": box(2.5, 50, SOCKET, 8.89, yb - 44, z + PB_T).union(box(2.5, 50, SOCKET, -8.89, yb - 44, z + PB_T)),
         "xh": box(5.75, 38, 10, 26.7, S_PB_Y - 4, z + PB_T).union(box(5.75, 38, 10, 16.5, S_PB_Y - 4, z + PB_T))
         .union(box(5.75, 42, 10, -26.7, S_PB_Y - 5, z + PB_T))}
    mics = None
    for x in (-1, 1):
        for y in (-1, 1):
            m = cyl(MIC_DIA, 1.6, x * MIC_SIDE / 2, y * MIC_SIDE / 2, S_FLOOR + S_H - 2.6)
            mics = m if mics is None else mics.union(m)
    r["mics"] = mics
    return r


# ==== LED controller ==================================================================================
L_W, L_D, L_H, L_FLOOR = 196.0, 104.0, 46.0, 3.0
L_SO = 6.0
L_PB = (L_W / 2 - 1.5 - 45, 9.0)  # perfboard centre; RJ45 end toward +x
FB = (52.0, 86.0, 36.0)  # 4-way blade fuse block, w x d x h (MEASURE)
FB_C = (-L_W / 2 + 46, 8.0)  # 20 mm to the left wall, 17 mm to the front wall for gland nuts and bends
BUS = (76.0, 14.0, 14.0)  # GND bus bar (MEASURE)
BUS_C = (30.0, -L_D / 2 + 13)
GLAND_BIG, GLAND_SMALL, JACK = 15.6, 12.8, 12.2  # PG9, PG7, panel barrel jack (MEASURE)
L_PCB = L_FLOOR + L_SO + PB_T + SOCKET


def led_body():
    b = shell(L_W, L_D, L_H, L_FLOOR)
    b = standoffs(b, *L_PB, 90, 70, L_FLOOR, L_SO)
    b = b.cut(box(10, 19, 19, L_W / 2 + WALL, L_PB[1], L_PCB - 1))  # RJ45
    b = b.cut(cyl_x(GLAND_BIG, 12, -L_W / 2, 26, L_FLOOR + L_H / 2)).cut(cyl_x(JACK, 12, -L_W / 2, -26, L_FLOOR + L_H / 2))
    b = b.cut(cyl_y(GLAND_BIG, 12, -34, -L_D / 2, L_FLOOR + L_H / 2)).cut(cyl_y(GLAND_SMALL, 12, -58, -L_D / 2, L_FLOOR + L_H / 2))
    # strap ears to tie the box to a column
    for sx in (-1, 1):
        for sy in (-1, 1):
            b = b.union(box(24, 11, 4, sx * 60, sy * (L_D / 2 + WALL + 5.4), 0)).cut(box(16, 4, 4, sx * 60, sy * (L_D / 2 + WALL + 6), 0))
    # screw bosses for the GND bus bar (fuse block: drill through its own holes, or foam tape)
    for sx in (-1, 1):
        x = BUS_C[0] + sx * 34
        b = b.union(cyl(7, 5, x, BUS_C[1], L_FLOOR)).cut(cyl(PILOT, 7, x, BUS_C[1], L_FLOOR - 2 + .5))
    return b


def led_lid():
    p = lid_plate(L_W, L_D)
    txt = cq.Workplane("XY", origin=(0, 0, LID - .6)).text("5V ONLY", 16, 1, font="Arial")
    return p.cut(txt)


def led_parts():
    z = L_FLOOR + L_SO
    xr = L_PB[0] + 45 + .3
    return {"perfboard": box(90, 70, PB_T, *L_PB, z),
            "module": box(55, 26, PB_T, xr - 32.5, L_PB[1], L_PCB).union(box(21, 16, 14, xr - 10.5, L_PB[1], L_PCB + PB_T)),
            "headers": box(33, 2.5, SOCKET, xr - 37.5, L_PB[1] + 11.43, z + PB_T).union(box(33, 2.5, SOCKET, xr - 37.5, L_PB[1] - 11.43, z + PB_T)),
            "terminals": box(24, 57, 10, L_PB[0] - 45 - 1, L_PB[1], z + PB_T),
            "fuse": box(*FB, *FB_C, L_FLOOR), "bus": box(*BUS, *BUS_C, L_FLOOR + 5)}


# ==== drawing ==========================================================================================
COL = {"perfboard": "#d9b36c", "module": "#0f766e", "poe": "#15803d", "headers": "#1f2937", "xh": "#f1f5f9", "mics": "#7c3aed",
       "terminals": "#22c55e", "fuse": "#eab308", "bus": "#9ca3af"}
PLASTIC, POD_COL = "#93b4d8", "#e2a36f"


def triangles(shape):
    vs, ts = shape.val().tessellate(0.4, 0.6)
    v = np.array([(p.x, p.y, p.z) for p in vs])
    # sharp edges: borders between facets whose normals differ
    t = np.array(ts)
    n = np.cross(v[t[:, 1]] - v[t[:, 0]], v[t[:, 2]] - v[t[:, 0]])
    ok = np.linalg.norm(n, axis=1) > 1e-9
    t, n = t[ok], n[ok]
    n /= np.linalg.norm(n, axis=1, keepdims=True)
    key = {}
    for i, tri in enumerate(t):
        for a, b in ((0, 1), (1, 2), (2, 0)):
            e = frozenset((tuple(np.round(v[tri[a]], 3)), tuple(np.round(v[tri[b]], 3))))
            key.setdefault(e, []).append(i)
    out = []
    for i, tri in enumerate(t):
        sharp = []
        for a, b in ((0, 1), (1, 2), (2, 0)):
            e = key[frozenset((tuple(np.round(v[tri[a]], 3)), tuple(np.round(v[tri[b]], 3))))]
            sharp.append(len(e) != 2 or float(n[e[0]] @ n[e[1]]) < 0.8)
        out.append((v[tri], n[i], sharp))
    return out


def view(items, az, el, ox, oy, w, h, ss=3):
    """depth-buffered picture of [(shape, colour)] fitted in a w x h cell; returns svg and the point projector"""
    a, e = math.radians(az), math.radians(el)
    right = np.array([math.cos(a), math.sin(a), 0])
    fwd = np.array([-math.sin(a) * math.cos(e), math.cos(a) * math.cos(e), -math.sin(e)])
    up = np.cross(right, fwd)
    light = np.array([-.35, -.55, .85]) / np.linalg.norm([-.35, -.55, .85])
    tris = []
    for shape, col in items:
        rgb = np.array([int(col[i:i + 2], 16) for i in (1, 3, 5)])
        tris += [(p, n, s, rgb) for p, n, s in triangles(shape) if n @ fwd < -1e-3]
    pts = np.array([t[0] for t in tris])
    X, Y, Z = pts @ right, -(pts @ up), pts @ fwd
    k = min(w / np.ptp(X), h / np.ptp(Y))
    x0, y0 = ox + (w - k * np.ptp(X)) / 2 - k * X.min(), oy + (h - k * np.ptp(Y)) / 2 - k * Y.min()
    W, H, K = int(w * ss), int(h * ss), k * ss
    PX, PY = K * X + (x0 - ox) * ss, K * Y + (y0 - oy) * ss
    depth, img = np.full((H, W), np.inf), np.zeros((H, W, 4), np.uint8)
    for (p, n, s, rgb), px, py, pz in zip(tris, PX, PY, Z):
        c = np.clip(rgb * (.62 + .45 * max(0, n @ light)), 0, 255)
        i0, i1 = max(int(px.min()), 0), min(int(px.max()) + 2, W)
        j0, j1 = max(int(py.min()), 0), min(int(py.max()) + 2, H)
        d = (py[1] - py[2]) * (px[0] - px[2]) + (px[2] - px[1]) * (py[0] - py[2])
        if abs(d) < 1e-9 or i0 >= i1 or j0 >= j1:
            continue
        gx, gy = np.meshgrid(np.arange(i0, i1) + .5, np.arange(j0, j1) + .5)
        u = ((py[1] - py[2]) * (gx - px[2]) + (px[2] - px[1]) * (gy - py[2])) / d
        v = ((py[2] - py[0]) * (gx - px[2]) + (px[0] - px[2]) * (gy - py[2])) / d
        z = u * pz[0] + v * pz[1] + (1 - u - v) * pz[2]
        m = (u >= -1e-6) & (v >= -1e-6) & (u + v <= 1 + 1e-6) & (z < depth[j0:j1, i0:i1])
        depth[j0:j1, i0:i1][m] = z[m]
        img[j0:j1, i0:i1][m] = (*c, 255)
    for (p, n, s, _), px, py, pz in zip(tris, PX, PY, Z):  # sharp edges, hidden ones removed
        for i in range(3):
            if s[i]:
                q = (i + 1) % 3
                t = np.linspace(0, 1, int(max(abs(px[q] - px[i]), abs(py[q] - py[i])) * 1.5) + 2)
                ex, ey, ez = (np.clip(px[i] + t * (px[q] - px[i]), 0, W - 2).astype(int),
                              np.clip(py[i] + t * (py[q] - py[i]), 0, H - 2).astype(int), pz[i] + t * (pz[q] - pz[i]))
                m = ez < depth[ey, ex] + .8
                for dx, dy in ((0, 0), (1, 0), (0, 1)):
                    img[ey[m] + dy, ex[m] + dx] = (30, 41, 59, 255)
    buf = io.BytesIO()
    Image.fromarray(img).quantize(64).save(buf, "PNG", optimize=True)
    o = f'<image x="{ox}" y="{oy}" width="{w}" height="{h}" href="data:image/png;base64,{base64.b64encode(buf.getvalue()).decode()}"/>'

    def at(x, y, z):
        q = np.array([x, y, z], float)
        return x0 + k * float(q @ right), y0 - k * float(q @ up)
    return o, at


def text(x, y, s, size=13, anchor="start", col="#1f2937", bold=False):
    return (f'<text x="{x:.1f}" y="{y:.1f}" font-size="{size}" text-anchor="{anchor}" fill="{col}"{" font-weight=" + chr(34) + "bold" + chr(34) if bold else ""} '
            f'stroke="#fff" stroke-width="3" paint-order="stroke">{escape(s)}</text>')


def call(at, p, tx, ty, s, anchor="start"):
    x, y = at(*p)
    return f'<line x1="{x:.1f}" y1="{y:.1f}" x2="{tx}" y2="{ty - 4}" stroke="#b91c1c" stroke-width="1.1"/><circle cx="{x:.1f}" cy="{y:.1f}" r="2.8" fill="#b91c1c"/>' + text(
        tx + (4 if anchor == "start" else -4), ty, s, 12, anchor, "#7f1d1d")


def dim(at, p, q, s, off=(0, 0)):
    (x0, y0), (x1, y1) = at(*p), at(*q)
    x0, x1, y0, y1 = x0 + off[0], x1 + off[0], y0 + off[1], y1 + off[1]
    vert = abs(x1 - x0) < abs(y1 - y0)
    return (f'<line x1="{x0:.1f}" y1="{y0:.1f}" x2="{x1:.1f}" y2="{y1:.1f}" stroke="#1d4ed8" stroke-width="1.4" marker-start="url(#a)" marker-end="url(#a)"/>'
            + text((x0 + x1) / 2 + (6 if vert else 0), (y0 + y1) / 2 - (0 if vert else 6), s, 12, "start" if vert else "middle", "#1d4ed8", True))


def sheet(title, sub, w, h, body):
    return (f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {w} {h}" width="{w}" height="{h}" font-family="Helvetica,Arial,sans-serif">'
            '<defs><marker id="a" viewBox="0 0 8 8" refX="4" refY="4" markerWidth="7" markerHeight="7"><circle cx="4" cy="4" r="3" fill="#1d4ed8"/></marker></defs>'
            f'<rect width="100%" height="100%" fill="#fff"/>{text(30, 38, title, 21, bold=True)}{text(30, 60, sub, 12, col="#6b7280")}' + "\n".join(body) + "</svg>\n")


def up(s, z):
    return s.translate((0, 0, z))


def station_sheet(b, lid, cap, pd, back, parts):
    zl = S_FLOOR + S_H
    inside = [(parts[k], COL[k]) for k in ("perfboard", "headers", "module", "poe", "xh")]
    nut = cq.Workplane("XY").polygon(6, NUT_AF / math.cos(math.pi / 6)).extrude(NUT_H).cut(cyl(STUD, NUT_H))
    o = []
    s, at = view([(b, PLASTIC), (tilt(pd, 0), POD_COL), (up(lid, zl), PLASTIC)], -32, 24, 30, 100, 560, 400)
    o += [s, text(30, 95, "Assembled, radar pod at 0 degrees (arena side)", 14, bold=True),
          call(at, (-MIC_SIDE / 2, -MIC_SIDE / 2, zl + LID), 60, 130, "mic port + foam disc (4x)"),
          call(at, (0, 0, zl + LID), 420, 120, "light sensor window"),
          call(at, (0, PIV[1] - 12, PIV[2] - 25), 330, 500, "radar pod")]
    s, at = view([(b, PLASTIC), (tilt(pd, 40), POD_COL), (up(lid, zl), PLASTIC)], -90, 4, 640, 130, 520, 330)
    o += [s, text(640, 95, "Side view, pod tilted up 40 degrees", 14, bold=True), call(at, (-40, *PIV[1:]), 690, 125, "M3 friction pivot, 0 to 45 degrees"),
          call(at, (0, 0, 0), 900, 500, "3/8 inch stand thread")]
    s, at = view([(cap.translate((0, 0, 42)), PLASTIC), (nut.translate((0, 0, 24)), "#c9a227"), (b.translate((0, 0, -30)), PLASTIC)] + [(up(p, 75), c) for p, c in inside]
                 + [(up(parts["mics"], 95), COL["mics"]), (up(lid, zl + 125), PLASTIC), (tilt(pd, 0).translate((0, -45, -30)), POD_COL), (tilt(back, 0).translate((0, -22, -30)), "#c98b57")],
                 -32, 24, 30, 560, 600, 800)
    o += [s, text(30, 550, "Exploded", 14, bold=True), call(at, (45, 0, zl + 126), 540, 640, "lid"), call(at, (MIC_SIDE / 2, -MIC_SIDE / 2, zl + 92), 560, 760, "4x INMP441, ports up"),
          call(at, (0, 50, S_PCB + 88), 560, 880, "ESP32-S3-POE-ETH"), call(at, (35, S_PB_Y, S_SO + 80), 560, 970, "7 x 9 cm perfboard"),
          call(at, (17, 0, 44), 560, 1080, "nut cap"), call(at, (8, 0, 28), 560, 1120, "3/8 inch-16 nut")]
    s, at = view([(b, PLASTIC)] + inside + [(parts["mics"], COL["mics"])], 0, 89.9, 720, 600, 430, 450)
    r = MIC_SIDE / 2
    o += [s, text(690, 550, "Top view, lid off (mics shown where the lid holds them)", 14, bold=True), dim(at, (-r, -r, 60), (r, -r, 60), f"{MIC_SIDE:.0f}"),
          dim(at, (-r, -r, 60), (-r, r, 60), f"{MIC_SIDE:.0f}"),
          dim(at, (-S_W / 2 - WALL, -S_D / 2, 60), (S_W / 2 + WALL, -S_D / 2, 60), f"{S_W + 2 * WALL:.0f}", (0, 62))]
    for (x, y), t in (((-r, -r), "1"), ((r, r), "2"), ((r, -r), "3"), ((-r, r), "4")):
        cx, cy = at(x, y, 60)
        o.append(f'<circle cx="{cx:.1f}" cy="{cy:.1f}" r="12" fill="#7c3aed"/><text x="{cx:.1f}" y="{cy + 5:.1f}" font-size="14" font-weight="bold" fill="#fff" text-anchor="middle">{t}</text>')
    o += [text(690, 1130, "Front (arena, 0 degrees) is at the bottom of the top view.", 12), text(690, 1150, "Mics 1+2 share one I2S port, 3+4 the other: each pair spans a full diagonal", 12),
          text(690, 1168, f"({MIC_SIDE * 2 ** .5:.1f} mm), so direction works even if the two ports are not aligned.", 12)]
    s, at = view([(b, PLASTIC), (up(lid, zl), PLASTIC), (parts["module"], COL["module"])], 180, 0.1, 720, 1200, 430, 170)
    o += [s, text(690, 1200, "Back", 14, bold=True), dim(at, (-S_W / 2 - WALL, 60, 0), (-S_W / 2 - WALL, 60, zl + LID), f"{zl + LID:.0f}", (14, 0)), call(at, (0, 60, S_PCB + 8), 760, 1395, "RJ45, USB-C below it")]
    return sheet("v2 station box", "hardware/v2/boxes.py. mm. Coloured blocks stand in for the electronics; sizes marked MEASURE in the script need checking before printing.", 1200, 1420, o)


def led_sheet(b, lid, parts):
    zl = L_FLOOR + L_H
    inside = [(parts[k], COL[k]) for k in ("perfboard", "headers", "module", "terminals", "fuse", "bus")]
    o = []
    s, at = view([(b, PLASTIC)] + inside + [(up(lid, zl + 45), PLASTIC)], 28, 30, 30, 110, 620, 440)
    o += [s, text(30, 95, "Lid lifted, PSU and strip side", 14, bold=True)]
    s, at = view([(b, PLASTIC), (up(lid, zl), PLASTIC)], -30, 26, 700, 130, 460, 360)
    o += [s, text(690, 95, "Closed: cable entries", 14, bold=True), call(at, (-L_W / 2 - WALL, 26, L_FLOOR + L_H / 2), 760, 140, "PSU cable gland"),
          call(at, (-L_W / 2 - WALL, -26, L_FLOOR + L_H / 2), 700, 490, "barrel jack"),
          call(at, (-34, -L_D / 2 - WALL, L_FLOOR + L_H / 2), 960, 520, "strip start: V+, GND, data"),
          call(at, (-58, -L_D / 2 - WALL, L_FLOOR + L_H / 2), 860, 545, "strip end feed")]
    s, at = view([(b, PLASTIC)] + inside, 0, 89.9, 110, 640, 700, 400)
    o += [s, text(30, 610, "Top view, lid off", 14, bold=True), dim(at, (-L_W / 2 - WALL, -L_D / 2 - 14, 40), (L_W / 2 + WALL, -L_D / 2 - 14, 40), f"{L_W + 2 * WALL:.0f}", (0, 26)),
          dim(at, (L_W / 2 + WALL, -L_D / 2 - WALL, 40), (L_W / 2 + WALL, L_D / 2 + WALL, 40), f"{L_D + 2 * WALL:.0f}", (22, 0)),
          call(at, (*FB_C, 39), 130, 630, "fuse block"), call(at, (*BUS_C, 22), 560, 1090, "GND bus bar"),
          call(at, (L_PB[0] - 46, L_PB[1], 20), 330, 630, "screw terminals"), call(at, (L_PB[0] + 25, L_PB[1], 38), 600, 630, "WT32-ETH01, RJ45 through the wall")]
    s, at = view([(b, PLASTIC), (up(lid, zl), PLASTIC), (parts["module"], COL["module"])], 90, 0.1, 890, 680, 270, 200)
    o += [s, text(880, 650, "Network side", 14, bold=True), dim(at, (100, L_D / 2 + WALL, 0), (100, L_D / 2 + WALL, zl + LID), f"{zl + LID:.0f}", (14, 0))]
    o += [text(880, 930, "Four strap ears tie it to the column.", 12), text(880, 950, "Fuse block, bus bar and glands are generic", 12), text(880, 968, "sizes: measure yours before printing.", 12)]
    return sheet("v2 LED controller box", "hardware/v2/boxes.py. mm. Holds the perfboard, fuse block and GND bar. The PSU stays outside.", 1200, 1120, o)


def main() -> int:
    OUT.mkdir(exist_ok=True)
    sb, sl, cap, pd, back, lb, ll = station_body(), station_lid(), nut_cap(), pod(), pod_back(), led_body(), led_lid()
    sp, lp = station_parts(), led_parts()
    bad = []

    def clash(name, a, b):
        v = a.intersect(b).val()
        vol = v.Volume() if v else 0
        if vol > 0.5:
            bad.append(f"{name}: {vol:.1f} mm3")
    for k, p in sp.items():
        clash(f"station body / {k}", sb, p)
        clash(f"station lid / {k}", up(sl, S_FLOOR + S_H), p)
        clash(f"nut cap / {k}", cap.translate((0, 0, S_FLOOR + NUT_H + .4)), p)
    clash("module / mics", sp["module"].union(sp["poe"]), sp["mics"])
    clash("station lid / body", up(sl, S_FLOOR + S_H), sb)
    for d in (0, 15, 30, 45):
        clash(f"pod at {d} deg / body", tilt(pd, d), sb)
        clash(f"pod at {d} deg / lid", tilt(pd, d), up(sl, S_FLOOR + S_H))
    for k, p in lp.items():
        clash(f"led body / {k}", lb, p)
        clash(f"led lid / {k}", up(ll, L_FLOOR + L_H), p)
    clash("led lid / body", up(ll, L_FLOOR + L_H), lb)
    keys = list(lp)
    for i, a in enumerate(keys):
        for c in keys[i + 1:]:
            if {a, c} & {"fuse", "bus"}:
                clash(f"led {a} / {c}", lp[a], lp[c])
    prints = {"station-body": sb, "station-lid": sl, "station-nut-cap": cap, "station-pod": pd, "station-pod-back": back, "led-body": lb, "led-lid": ll}
    for n, s in prints.items():
        k = len(s.solids().vals())
        if k != 1:
            bad.append(f"{n} is {k} separate solids")
    if bad:
        print("\n".join("ERROR " + x for x in bad))
        return 1
    for n, s in prints.items():
        cq.exporters.export(s, str(OUT / f"{n}.stl"), tolerance=0.05)
        bb = s.val().BoundingBox()
        print(f"{n:18s} {bb.xlen:6.1f} x {bb.ylen:6.1f} x {bb.zlen:5.1f} mm")
    (OUT / "station-box.svg").write_text(station_sheet(sb, sl, cap, pd, back, sp))
    (OUT / "led-box.svg").write_text(led_sheet(lb, ll, lp))
    return 0


if __name__ == "__main__":
    sys.exit(main())
