"""Schematic sheets drawn from the same part and net data as the perfboards (net-label style)."""
from html import escape

INK, FAINT = "#1f2937", "#6b7280"


def _t(x, y, s, size=12, col=INK, anchor="start", bold=False):
    b = ' font-weight="bold"' if bold else ""
    return f'<text x="{x:.1f}" y="{y:.1f}" font-size="{size}" fill="{col}" text-anchor="{anchor}"{b}>{escape(s)}</text>'


def _line(*p, col=INK, w=1.6):
    return f'<polyline points="{" ".join(f"{x:.1f},{y:.1f}" for x, y in p)}" fill="none" stroke="{col}" stroke-width="{w}"/>'


def _tag(x, y, net, col, right=True):
    """net flag; same name = same wire"""
    w = 7.2 * len(net) + 16
    d = 1 if right else -1
    pts = f"{x},{y} {x + 7 * d},{y - 9} {x + w * d},{y - 9} {x + w * d},{y + 9} {x + 7 * d},{y + 9}"
    return (f'<polygon points="{pts}" fill="{col}" fill-opacity=".12" stroke="{col}"/>'
            + _t(x + (w / 2 + 3) * d, y + 4, net, 11, col, "middle", True))


def _box_part(p, nets, x, y):
    """box with used pins; modules get pins on both sides"""
    used = [(k, n) for k, n in p.nets.items() if n]
    split = len(used) > 6
    left = [u for u in used if u[0][0] == "T" or not split] if p.kind == "module" else used[: (len(used) + 1) // 2] if split else []
    right = [u for u in used if u not in left]
    rows = max(len(left), len(right))
    w, h = (190 if split else 96), rows * 24 + 14
    x += 110 if left else 0
    o = [f'<rect x="{x}" y="{y + 20}" width="{w}" height="{h}" rx="4" fill="#f8fafc" stroke="{INK}" stroke-width="1.6"/>',
         _t(x, y + 4, p.ref, 13, bold=True), _t(x + 28, y + 4, p.value.split(" on two")[0].split(" in a")[0], 10.5, FAINT)]
    for lst, right_side in ((left, False), (right, True)):
        for i, (k, n) in enumerate(lst):
            yy = y + 20 + 19 + 24 * i
            x0, x1 = (x + w, x + w + 20) if right_side else (x, x - 20)
            nm = p.names.get(k, k)
            o.append(_line((x0, yy), (x1, yy)))
            o.append(_t(x0 - 7 if right_side else x0 + 7, yy + 4, nm if p.kind in ("module",) else f"{nm} ({k})" if p.kind == "dip" else f"{k} {nm}",
                        11, anchor="end" if right_side else "start"))
            o.append(_tag(x1, yy, n, nets[n], right_side))
    return "\n".join(o), (110 if left else 0) + w + 115, h + 40


def _two_part(p, nets, x, y):
    (k1, n1), (k2, n2) = p.nets.items()
    x += 95
    yy = y + 32
    o = [_tag(x, yy, n1, nets[n1], False), _tag(x + 100, yy, n2, nets[n2], True), _line((x, yy), (x + 30, yy)), _line((x + 70, yy), (x + 100, yy))]
    if p.kind == "resistor":
        o.append(f'<rect x="{x + 30}" y="{yy - 8}" width="40" height="16" fill="#fff" stroke="{INK}" stroke-width="1.6"/>')
    elif p.kind == "tvs":
        o.append(f'<polygon points="{x + 62},{yy - 11} {x + 62},{yy + 11} {x + 40},{yy}" fill="#fff" stroke="{INK}" stroke-width="1.6"/>')
        o += [_line((x + 44, yy - 12), (x + 40, yy - 12), (x + 40, yy + 12), (x + 36, yy + 12)), _line((x + 30, yy), (x + 40, yy)), _line((x + 62, yy), (x + 70, yy))]
    else:
        o += [_line((x + 45, yy - 13), (x + 45, yy + 13), w=2.6), _line((x + 55, yy - 13), (x + 55, yy + 13), w=2.6),
              _line((x + 30, yy), (x + 45, yy)), _line((x + 55, yy), (x + 70, yy))]
        if p.kind == "ecap":
            o.append(_t(x + 34, yy - 6, "+", 14, "#b91c1c", "middle", True))
    o.append(_t(x + 50, y + 8, f"{p.ref}  {p.value}", 11, anchor="middle", bold=True))
    return "\n".join(o), 300, 66


def sheet_svg(title, board, groups) -> str:
    parts = {p.ref: p for p in board.parts}
    listed = [r for _, refs in groups for r in refs]
    assert sorted(listed) == sorted(parts), "schematic must show every part exactly once"
    o, cols, colw = [], [92.0, 92.0], 660
    for gt, refs in groups:
        c = cols.index(min(cols))
        gx, gy = 30 + c * (colw + 24), cols[c]
        x, y, rowh, body = gx + 14, gy + 48, 0, []
        for r in refs:
            p = parts[r]
            s, w, h = (_two_part if len(p.pins) == 2 and p.kind != "term" else _box_part)(p, board.net_col, x, y)
            if x + w > gx + colw and x > gx + 14:
                x, y, rowh = gx + 14, y + rowh + 14, 0
                s, w, h = (_two_part if len(p.pins) == 2 and p.kind != "term" else _box_part)(p, board.net_col, x, y)
            body.append(s)
            x, rowh = x + w + 12, max(rowh, h)
        hh = y + rowh - gy + 10
        o.append(f'<rect x="{gx}" y="{gy}" width="{colw}" height="{hh:.0f}" rx="8" fill="#fff" stroke="#cbd5e1"/>')
        o.append(_t(gx + 14, gy + 22, gt, 14, "#0f766e", bold=True))
        o += body
        cols[c] = gy + hh + 20
    W, H = 30 * 2 + colw * 2 + 24, max(cols) + 10
    return (f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {W} {H:.0f}" width="{W}" height="{H:.0f}" font-family="Helvetica,Arial,sans-serif">'
            f'<rect width="100%" height="100%" fill="#f8fafc"/>' + _t(30, 38, title, 21, bold=True)
            + _t(30, 60, "Same net name = same wire. Drawn from the same data as the perfboard. Unused module pins are not shown.", 12, FAINT)
            + "\n".join(o) + "</svg>\n")


def power_svg() -> str:
    R, G, D = "#dc2626", "#374151", "#15803d"
    o = []

    def box(x, y, w, h, title, *lines, fill="#fff"):
        o.append(f'<rect x="{x}" y="{y}" width="{w}" height="{h}" rx="6" fill="{fill}" stroke="{INK}" stroke-width="1.6"/>')
        o.append(_t(x + w / 2, y + 22, title, 13, anchor="middle", bold=True))
        for i, ln in enumerate(lines):
            o.append(_t(x + w / 2, y + 40 + 15 * i, ln, 11, FAINT, "middle"))
    o.append(f'<rect x="300" y="90" width="620" height="500" rx="14" fill="#f1f5f9" stroke="#94a3b8" stroke-dasharray="7 5"/>')
    o.append(_t(316, 580, "LED controller box", 13, FAINT, bold=True))
    box(30, 130, 190, 90, "Harness A", "PSU with screw terminals", "through cable gland", "16 AWG, ferrules")
    box(30, 270, 190, 90, "Harness B", "PSU with barrel plug", "panel jack 5.5 x 2.5, >= 8 A", "centre = plus")
    box(330, 190, 130, 110, "INPUT", "inline 5.08 mm pair,", "3-pin: V+ GND GND", "only ONE harness", "fits at a time", fill="#dcfce7")
    o += [_line((220, 175), (275, 175), (275, 225), (330, 225), col=R, w=5), _line((220, 315), (275, 315), (275, 265), (330, 265), col=R, w=5)]
    o[-1] = o[-1].replace("/>", ' stroke-dasharray="9 6"/>')
    box(520, 130, 150, 200, "FUSE BLOCK", "blade fuses", fill="#fef9c3")
    for y, t in ((205, "F1  5 A"), (250, "F2  5 A"), (295, "F3  1 A")):
        o.append(f'<rect x="545" y="{y - 14}" width="100" height="28" rx="4" fill="#fff" stroke="{INK}"/>' + _t(595, y + 5, t, 12, anchor="middle", bold=True))
    o.append(_line((460, 225), (520, 225), col=R, w=5))
    box(330, 400, 340, 50, "GND BUS (screw bus bar, 16 AWG from input)", fill="#e5e7eb")
    o.append(_line((395, 300), (395, 400), col=G, w=5))
    box(720, 360, 170, 130, "PERFBOARD", "WT32-ETH01 + 74AHCT125", "J1 5V in, J2 data", "under 1 A", fill="#ccfbf1")
    o += [_line((670, 295), (760, 295), (760, 360), col=R, w=3), _line((670, 435), (720, 435), col=G, w=3)]
    box(1010, 110, 210, 90, "STRIP END (LED 180)", "V+ and GND", "about 3 m, 18 AWG")
    box(1010, 260, 210, 120, "STRIP START (LED 1)", "V+ and GND, 18 AWG", "1000 uF >= 10 V across them", "data + GND, keep under 0.5 m")
    o += [_line((670, 205), (960, 205), (960, 140), (1010, 140), col=R, w=4), _line((670, 250), (940, 250), (940, 285), (1010, 285), col=R, w=4)]
    o += [_line((640, 450), (640, 530), (985, 530), (985, 175), (1010, 175), col=G, w=4), _line((600, 450), (600, 550), (1000, 550), (1000, 320), (1010, 320), col=G, w=4)]
    o.append(_line((890, 420), (965, 420), (965, 355), (1010, 355), col=D, w=3))
    o.append(_line((1115, 200), (1115, 260), col="#94a3b8", w=8))
    o.append(_t(1128, 235, "180 LEDs, 5 V", 11, FAINT))
    y = 625
    for t in ("Red = 5 V, grey = GND, green = data. The PSU is 5 V only: a 12 V or 19 V barrel plug would destroy the strip. Label the box.",
              "WLED current limit 5000 mA with the 7 A supply (80 % load: about 5 A strip + controller). Both strip feeds must be connected.",
              "Mains side of an open-frame PSU stays in its own closed, earthed enclosure, outside this box."):
        o.append(_t(30, y, t, 12.5))
        y += 21
    return ('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1250 700" width="1250" height="700" font-family="Helvetica,Arial,sans-serif">'
            '<rect width="100%" height="100%" fill="#fff"/>' + _t(30, 38, "v2 LED controller: power wiring inside the box", 21, bold=True)
            + _t(30, 60, "Strip current runs through the fuse block and thick wire, never through the perfboard.", 12, FAINT) + "\n".join(o) + "</svg>\n")
