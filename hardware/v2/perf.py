"""Perfboard layout library for the v2 boards: data in, validated drawing and build sheet out.

A board is parts (pins on holes, each with a net), hand-placed bare links and solder bridges. The
remaining connections of every net are found here: nearest pieces are joined with insulated wires,
routed in the channels between pads. `Board.check()` then proves the result: one net per hole, bare
metal never on a foreign pad, every net in one piece, no overlapping bodies, keep-outs respected.

Coordinates: hole (col, row), col 1.. from the left, row 1.. from the top, seen from the COMPONENT
side. Hole names are row letter + column number, e.g. (12, 3) = C12.
"""
from __future__ import annotations

import heapq
import math
from dataclasses import dataclass, field
from html import escape

PITCH = 2.54
Hole = tuple[int, int]
INK, FAINT = "#1f2937", "#6b7280"


def hole(h: Hole) -> str:
    return f"{chr(64 + h[1])}{h[0]}"


@dataclass
class Part:
    ref: str
    kind: str  # module, dip, resistor, cap, ecap, tvs, xh, term, header
    value: str
    pins: dict[str, Hole]
    nets: dict[str, str | None]  # None = pin not used on this board
    body: tuple[float, float, float, float]  # c0, r0, c1, r1 in grid units
    label: str = ""
    names: dict[str, str] = field(default_factory=dict)  # pin -> printed name
    over: bool = False  # sits above other parts (a module on sockets)
    note: str = ""


@dataclass
class Conn:
    kind: str  # bridge, link (bare), wire (insulated)
    net: str
    pts: list[tuple[float, float]]
    ref: str = ""

    @property
    def length_mm(self) -> float:
        return sum(math.dist(a, b) for a, b in zip(self.pts, self.pts[1:])) * PITCH


def two(ref, kind, value, a: Hole, b: Hole, na, nb, half=0.5, pn=("1", "2"), label="", note=""):
    """two-lead part lying between holes a and b"""
    (x0, x1), (y0, y1) = sorted((a[0], b[0])), sorted((a[1], b[1]))
    if kind == "ecap":
        cx, cy = (x0 + x1) / 2, (y0 + y1) / 2
        body = (cx - half, cy - half, cx + half, cy + half)
    elif y0 == y1:
        body = (x0, y0 - half, x1, y0 + half)
    else:
        body = (x0 - half, y0, x0 + half, y1)
    return Part(ref, kind, value, {pn[0]: a, pn[1]: b}, {pn[0]: na, pn[1]: nb}, body, label or ref, note=note)


def xh(ref, col, row, pins: list[tuple[str, str]], value, label):
    """JST-XH straight header, pin 1 on the left. Real pitch 2.50 mm; body (n-1)*2.5+4.9 by 5.75 mm."""
    n = len(pins)
    ends = 2.45 / PITCH
    return Part(ref, "xh", value, {str(i + 1): (col + i, row) for i in range(n)},
                {str(i + 1): net for i, (_, net) in enumerate(pins)},
                (col - ends, row - 1.32, col + n - 1 + ends, row + 1.1), label,
                {str(i + 1): nm for i, (nm, _) in enumerate(pins)})


def term(ref, col, row, pins: list[tuple[str, str]], value, label):
    """5.08 mm pluggable terminal socket, pins going down, opening to the left."""
    n = len(pins)
    return Part(ref, "term", value, {str(i + 1): (col, row + 2 * i) for i in range(n)},
                {str(i + 1): net for i, (_, net) in enumerate(pins)},
                (col - 3.6, row - 1.0, col + 1.3, row + 2 * (n - 1) + 1.0), label,
                {str(i + 1): nm for i, (nm, _) in enumerate(pins)})


class Board:
    def __init__(self, title, cols, rows, w, h, net_col: dict[str, str], parts, links, keepouts=(),
                 module_joins=(), note=""):
        self.title, self.cols, self.rows, self.w, self.h = title, cols, rows, w, h
        self.net_col, self.parts, self.keepouts, self.note = net_col, parts, keepouts, note
        self.module_joins = module_joins  # nets whose module pins are common inside the module
        self.x0, self.y0 = (w - (cols - 1) * PITCH) / 2, (h - (rows - 1) * PITCH) / 2
        self.errors: list[str] = []
        self.net_at: dict[Hole, str] = {}
        self.nc: dict[Hole, str] = {}
        self.owner: dict[Hole, str] = {}
        self.mounts = [(1 + (x - self.x0) / PITCH, 1 + (y - self.y0) / PITCH)
                       for x in (3, w - 3) for y in (3, h - 3)]
        for p in parts:
            if set(p.pins) != set(p.nets):
                self.errors.append(f"{p.ref}: pins and nets differ")
            for k, ho in p.pins.items():
                if not (1 <= ho[0] <= cols and 1 <= ho[1] <= rows):
                    self.errors.append(f"{p.ref}.{k} off the board at {ho}")
                if ho in self.owner:
                    self.errors.append(f"{hole(ho)} holds both {self.owner[ho]} and {p.ref}.{k}")
                self.owner[ho] = f"{p.ref}.{k}"
                if p.nets[k] is None:
                    self.nc[ho] = f"{p.ref}.{p.names.get(k, k)}"
                else:
                    if p.nets[k] not in net_col:
                        self.errors.append(f"{p.ref}.{k}: unknown net {p.nets[k]}")
                    self.net_at[ho] = p.nets[k]
        self.conns: list[Conn] = []
        self.uf: dict[Hole, Hole] = {ho: ho for ho in self.net_at}
        for n, (net, a, b) in enumerate(links, 1):
            self._bare(net, a, b, f"L{n}")
        self._bridges()
        self.bare_groups = dict(self.uf)
        self._wires()

    # ---- connectivity
    def find(self, h):
        self.uf.setdefault(h, h)
        while self.uf[h] != h:
            h = self.uf[h]
        return h

    def _bare(self, net, a, b, ref):
        if a[0] != b[0] and a[1] != b[1]:
            self.errors.append(f"{ref} is not straight")
            return
        n = max(abs(a[0] - b[0]), abs(a[1] - b[1]))
        pads = [(a[0] + (b[0] - a[0]) * i // n, a[1] + (b[1] - a[1]) * i // n) for i in range(n + 1)]
        for p in pads:
            if p in self.nc or self.net_at.get(p, net) != net:
                self.errors.append(f"bare {ref} ({net}) hits {hole(p)} = {self.nc.get(p) or self.net_at.get(p)}")
            self.net_at[p] = net
            self.uf[self.find(p)] = self.find(pads[0])
        self.conns.append(Conn("link", net, [a, b], ref))

    def _bridges(self):
        for (c, r), net in sorted(self.net_at.items()):
            for q in ((c + 1, r), (c, r + 1)):
                if self.net_at.get(q) == net and self.find(q) != self.find((c, r)):
                    self.uf[self.find(q)] = self.find((c, r))
                    self.conns.append(Conn("bridge", net, [(c, r), q]))

    def _wires(self):
        joined = {}
        for p in self.parts:
            if p.kind == "module":
                for net in self.module_joins:
                    ps = [p.pins[k] for k, n in p.nets.items() if n == net]
                    for q in ps[1:]:
                        joined[q] = ps[0]
        uf = dict(self.uf)

        def find(h):
            while uf[h] != h:
                h = uf[h]
            return h
        for a, b in joined.items():
            uf[find(a)] = find(b)
        todo = []
        for net in self.net_col:
            pads = [h for h, n in self.net_at.items() if n == net]  # rail holes count too
            while len({find(p) for p in pads}) > 1:
                _, a, b = min((abs(a[0] - b[0]) + abs(a[1] - b[1]), a, b)
                              for a in pads for b in pads if a < b and find(a) != find(b))
                uf[find(a)] = find(b)
                self.uf[self.find(a)] = self.find(b)
                todo.append((net, a, b))
        self.joined = uf
        self.seg_used: dict = {}
        self.node_used: dict = {}
        todo.sort(key=lambda t: abs(t[1][0] - t[2][0]) + abs(t[1][1] - t[2][1]))
        for i, (net, a, b) in enumerate(todo, 1):
            pts = self._route(a, b)
            if not pts:
                self.errors.append(f"no route {net} {hole(a)}-{hole(b)}")
                continue
            self.conns.append(Conn("wire", net, pts, f"W{i}"))

    def _blocked(self, x, y):
        """x, y in half-pitch units"""
        c, r = x / 2, y / 2
        if not (0.4 <= c <= self.cols + 0.6 and 0.4 <= r <= self.rows + 0.6):
            return True
        if any(k[0] <= c <= k[2] and k[1] <= r <= k[3] for k in self.keepouts):
            return True
        if any(math.dist((c, r), m) < 1.2 for m in self.mounts):
            return True
        return x % 2 == 0 and y % 2 == 0 and (int(c), int(r)) in self.owner | self.net_at

    def _route(self, a, b):
        s, t = (a[0] * 2, a[1] * 2), (b[0] * 2, b[1] * 2)
        q = [(0.0, s, None)]
        best, prev = {(s, None): 0.0}, {}
        while q:
            g, n, d = heapq.heappop(q)
            if best.get((n, d), 1e9) < g:
                continue
            if n == t:
                path, k = [n], (n, d)
                while k in prev:
                    k = prev[k]
                    path.append(k[0])
                path.reverse()
                for u, v in zip(path, path[1:]):
                    self.seg_used[frozenset((u, v))] = 1
                    self.node_used[v] = 1
                out = [path[0]]
                for i in range(1, len(path) - 1):
                    if (path[i][0] - path[i - 1][0], path[i][1] - path[i - 1][1]) != \
                       (path[i + 1][0] - path[i][0], path[i + 1][1] - path[i][1]):
                        out.append(path[i])
                out.append(path[-1])
                return [(x / 2, y / 2) for x, y in out]
            for e in ((1, 0), (-1, 0), (0, 1), (0, -1)):
                m = (n[0] + e[0], n[1] + e[1])
                if m != t and self._blocked(*m):
                    continue
                c = g + 1 + (2.0 if d and d != e else 0)
                c += 40 * (frozenset((n, m)) in self.seg_used) + 2.5 * (m in self.node_used)
                if c < best.get((m, e), 1e9):
                    best[(m, e)] = c
                    prev[(m, e)] = (n, d)
                    heapq.heappush(q, (c, m, e))
        return None

    # ---- checks
    def check(self) -> list[str]:
        err = self.errors
        solid = [p for p in self.parts if not p.over]
        for i, p in enumerate(solid):
            for q in solid[i + 1:]:
                a, b = p.body, q.body
                if a[0] < b[2] - 1e-6 and b[0] < a[2] - 1e-6 and a[1] < b[3] - 1e-6 and b[1] < a[3] - 1e-6:
                    err.append(f"bodies overlap: {p.ref} {q.ref}")
            for ho, who in self.owner.items():
                if who.split(".")[0] != p.ref and p.body[0] + .2 < ho[0] < p.body[2] - .2 and p.body[1] + .2 < ho[1] < p.body[3] - .2 \
                        and not any(m.over and m.ref == who.split(".")[0] for m in self.parts):
                    err.append(f"{who} at {hole(ho)} is under {p.ref}")
        for net in self.net_col:
            roots = {self.joined[h] if self.joined[h] == h else self._root(h) for h, n in self.net_at.items()
                     if n == net and h in self.owner}
            if len(roots) != 1:
                err.append(f"net {net}: {len(roots)} pieces")
        for c in self.conns:
            for e in (c.pts[0], c.pts[-1]):
                e = (int(e[0]), int(e[1]))
                if self.net_at.get(e) != c.net:
                    err.append(f"{c.ref or 'bridge'} ({c.net}) ends on {hole(e)} = {self.net_at.get(e) or self.nc.get(e)}")
        n = sum(v > 1 for v in self._overlaps().values())
        if n:
            err.append(f"{n} wire segments drawn on top of each other")
        return err

    def _root(self, h):
        while self.joined[h] != h:
            h = self.joined[h]
        return h

    def _overlaps(self):
        cnt = {}
        for c in self.conns:
            if c.kind != "wire":
                continue
            for a, b in zip(c.pts, c.pts[1:]):
                n = int(round(2 * (abs(a[0] - b[0]) + abs(a[1] - b[1]))))
                for i in range(n):
                    u = tuple(round(a[k] + (b[k] - a[k]) * i / n, 2) for k in (0, 1))
                    v = tuple(round(a[k] + (b[k] - a[k]) * (i + 1) / n, 2) for k in (0, 1))
                    key = frozenset((u, v))
                    cnt[key] = cnt.get(key, 0) + 1
        return cnt

    # ---- drawing
    def svg(self) -> str:
        s = 12.0  # px per mm
        bw, bh, mx, top = self.w * s, self.h * s, 70, 135
        gap = 130
        W, H = bw + 2 * mx + 370, top + 2 * bh + gap + 60
        o: list[str] = []

        def view(oy, copper):
            def X(c):
                x = (self.x0 + (c - 1) * PITCH) * s
                return mx + (bw - x if copper else x)

            def Y(r):
                return oy + (self.y0 + (r - 1) * PITCH) * s

            def T(c, r, t, size=11, col=INK, anchor="middle", bold=False, dx=0, dy=4, rot=None):
                x, y = X(c) + dx, Y(r) + dy
                tr = f' transform="rotate({rot} {x:.1f} {y:.1f})"' if rot else ""
                o.append(f'<text x="{x:.1f}" y="{y:.1f}" font-size="{size}" fill="{col}" text-anchor="{anchor}"'
                         f'{" font-weight=" + chr(34) + "bold" + chr(34) if bold else ""}{tr} stroke="#fff" stroke-width="3" '
                         f'paint-order="stroke" stroke-linejoin="round">{escape(t)}</text>')

            def R(b, fill, stroke, op=1.0, dash="", sw=1.3, rx=3):
                x0, x1 = sorted((X(b[0]), X(b[2])))
                o.append(f'<rect x="{x0:.1f}" y="{Y(b[1]):.1f}" width="{x1 - x0:.1f}" height="{Y(b[3]) - Y(b[1]):.1f}" rx="{rx}" '
                         f'fill="{fill}" fill-opacity="{op}" stroke="{stroke}" stroke-width="{sw}" stroke-dasharray="{dash}"/>')

            o.append(f'<text x="{mx}" y="{oy - 42}" font-size="16" font-weight="bold" fill="{INK}">'
                     f'{"COPPER side: solder here (mirrored left-right)" if copper else "COMPONENT side: place parts here"}</text>')
            o.append(f'<rect x="{mx}" y="{oy}" width="{bw}" height="{bh}" rx="6" fill="#f3ead8" stroke="#8a7556" stroke-width="1.6"/>')
            for m in self.mounts:
                o.append(f'<circle cx="{X(m[0]):.1f}" cy="{Y(m[1]):.1f}" r="{1.4 * s:.1f}" fill="#fff" stroke="#8a7556"/>')
            for k in self.keepouts:
                R(k, "#f59e0b", "#f59e0b", 0.12, "5 4")
                T((k[0] + k[2]) / 2, (k[1] + k[3]) / 2, "ANTENNA: keep clear", 11, "#b45309", bold=True, rot=-90)
            for c in range(1, self.cols + 1):
                for yy in (oy - 10, oy + bh + 18):
                    o.append(f'<text x="{X(c):.1f}" y="{yy:.1f}" font-size="10" text-anchor="middle" fill="{FAINT}">{c}</text>')
            for r in range(1, self.rows + 1):
                for xx in (mx - 14, mx + bw + 14):
                    o.append(f'<text x="{xx:.1f}" y="{Y(r) + 4:.1f}" font-size="10" text-anchor="middle" fill="{FAINT}">{chr(64 + r)}</text>')
            for c in range(1, self.cols + 1):
                for r in range(1, self.rows + 1):
                    n = self.net_at.get((c, r)) if (c, r) in self.owner or copper else None
                    f = self.net_col[n] if n else "#9ca3af" if (c, r) in self.nc else "none"
                    o.append(f'<circle cx="{X(c):.1f}" cy="{Y(r):.1f}" r="{0.85 * s:.1f}" fill="{f}" fill-opacity="{.9 if n else .5}" '
                             f'stroke="{f if f != "none" else "#d8c3a0"}"/><circle cx="{X(c):.1f}" cy="{Y(r):.1f}" r="{.42 * s:.1f}" fill="#fff"/>')
            if copper:
                for cn in sorted(self.conns, key=lambda c: c.kind == "wire"):
                    pts = " ".join(f"{X(c):.1f},{Y(r):.1f}" for c, r in cn.pts)
                    col = self.net_col[cn.net]
                    if cn.kind == "wire":
                        o.append(f'<polyline points="{pts}" fill="none" stroke="#fff" stroke-width="6" stroke-linejoin="round" opacity=".8"/>')
                        o.append(f'<polyline points="{pts}" fill="none" stroke="{col}" stroke-width="3" stroke-linejoin="round" stroke-linecap="round"/>')
                    else:
                        o.append(f'<polyline points="{pts}" fill="none" stroke="{col}" stroke-width="10" stroke-linecap="round" opacity=".55"/>')
                        o.append(f'<polyline points="{pts}" fill="none" stroke="#e5e7eb" stroke-width="3.5" stroke-linecap="round"/>')
                for cn in self.conns:
                    if cn.ref:
                        a, b = max(zip(cn.pts, cn.pts[1:]), key=lambda z: math.dist(*z))
                        f = .5 if cn.kind == "wire" else .5 / max(1, math.dist(a, b)) * (math.floor(math.dist(a, b) / 2) * 2 + 1)
                        T(a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f, cn.ref, 10, self.net_col[cn.net], bold=True)
                return
            for p in sorted(self.parts, key=lambda p: not p.over):
                if p.over:
                    R(p.body, "#0f766e", "#0f766e", .10, "7 4")
                    cx, cy = (p.body[0] + p.body[2]) / 2, (p.body[1] + p.body[3]) / 2
                    T(cx, cy, p.label, 14, "#0f766e", bold=True, dy=-4)
                    T(cx, cy, p.note, 11, "#0f766e", dy=14)
                    lo = min(r for _, r in p.pins.values())
                    for k, (c, r) in p.pins.items():
                        n = p.nets[k]
                        T(c, r, p.names[k], 9.5, self.net_col[n] if n else "#9ca3af", "start" if r == lo else "end",
                          bool(n), dx=3.5, dy=14 if r == lo else -14, rot=90)
                    continue
                fill = {"ecap": "#bfdbfe", "cap": "#fde68a", "resistor": "#fed7aa", "tvs": "#d1d5db", "dip": "#374151",
                        "xh": "#fff", "term": "#86efac", "header": "#111827"}[p.kind]
                R(p.body, fill, INK, .55 if p.kind != "dip" else .25, rx=60 if p.kind == "ecap" else 3)
                x0, y0, x1, y1 = p.body
                if p.kind in ("xh", "header"):
                    T((x0 + x1) / 2, y0, p.label, 11, bold=True, dy=11 if p.kind == "xh" else -4)
                    for k, (c, r) in p.pins.items():
                        T(c, r, p.names[k], 9, self.net_col[p.nets[k]], bold=True, dy=20)
                elif p.kind == "term":
                    T(x0, y0, p.label, 11, anchor="start", bold=True, dy=-3)
                    for k, (c, r) in p.pins.items():
                        T(c, r, p.names[k], 10, self.net_col[p.nets[k]], "end", True, dx=-14)
                elif p.kind == "dip":
                    T((x0 + x1) / 2, (y0 + y1) / 2, p.label, 11, bold=True)
                    o.append(f'<circle cx="{X(x0) + 9:.1f}" cy="{Y(y1) - 9:.1f}" r="4" fill="#fff" stroke="{INK}"/>')
                else:
                    T((x0 + x1) / 2, (y0 + y1) / 2, p.label, 10, bold=True)
                    if p.kind in ("ecap", "tvs"):
                        k0 = next(iter(p.pins))
                        c, r = p.pins[k0]
                        T(c, r, "+" if p.kind == "ecap" else "band", 13 if p.kind == "ecap" else 9, "#b91c1c", bold=True, dx=13, dy=-3)

        view(top, False)
        view(top + bh + gap, True)
        x, y = mx + bw + 45, top
        o.append(f'<text x="{x}" y="{y}" font-size="14" font-weight="bold">Nets</text>')
        for n, col in self.net_col.items():
            y += 22
            o.append(f'<rect x="{x}" y="{y - 10}" width="22" height="11" fill="{col}"/><text x="{x + 30}" y="{y}" font-size="12">{escape(n)}</text>')
        y += 40
        o.append(f'<text x="{x}" y="{y}" font-size="14" font-weight="bold">Parts</text>')
        for p in self.parts:
            y += 19
            o.append(f'<text x="{x}" y="{y}" font-size="11"><tspan font-weight="bold">{p.ref}</tspan>  {escape(p.value)}</text>')
        y = top + bh + gap
        o.append(f'<text x="{x}" y="{y}" font-size="14" font-weight="bold">Connections</text>')
        for t in ("short grey bar = solder bridge", "L = bare tinned wire, solder every pad", "W = insulated wire, ends only",
                  "", "Letters + numbers name holes from the", "component side. Your board's own print", "may run the other way: count from pin 1."):
            y += 18
            o.append(f'<text x="{x}" y="{y}" font-size="11" fill="{FAINT}">{t}</text>')
        head = (f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {W:.0f} {H:.0f}" width="{W:.0f}" height="{H:.0f}" '
                f'font-family="Helvetica,Arial,sans-serif"><rect width="100%" height="100%" fill="#fff"/>'
                f'<text x="{mx}" y="32" font-size="21" font-weight="bold" fill="{INK}">{escape(self.title)}</text>'
                f'<text x="{mx}" y="51" font-size="12" fill="{FAINT}">{escape(self.note)}</text>')
        return head + "\n".join(o) + "</svg>\n"

    # ---- build sheet
    def sheet(self, script: str, steps: list[tuple[str, list[str], str]]) -> str:
        out = [f"# {self.title}: build sheet", "",
               f"Generated by `{script}`; edit the data there, not this file. Holes are row letter + column number, counted "
               "from the top left of the **component** side.", "", "## Parts", "", "| Ref | Part | Holes |", "|---|---|---|"]
        for p in self.parts:
            ho = ", ".join(f"{p.names.get(k, k)}={hole(h)}" for k, h in p.pins.items() if p.nets[k])
            out.append(f"| {p.ref} | {p.value} | {ho} |")
        out += ["", "## Connections (copper side)", "",
                "Bridge = solder blob. Link = bare wire soldered at every pad. Wire = insulated, cut length includes 10 mm for stripping.",
                "", "| Ref | Type | Net | From | To | Cut |", "|---|---|---|---|---|---|"]
        for c in self.conns:
            a, b = (hole((int(p[0]), int(p[1]))) for p in (c.pts[0], c.pts[-1]))
            out.append(f"| {c.ref or '-'} | {c.kind} | {c.net} | {a} | {b} | "
                       f"{'-' if c.kind == 'bridge' else f'{c.length_mm + 10:.0f} mm'} |")
        out += ["", "## Assembly order", ""]
        named = [r for _, refs, _ in steps for r in refs]
        if sorted(named) != sorted(p.ref for p in self.parts):
            self.errors.append(f"build steps do not cover the parts exactly once: {sorted(named)}")
        for i, (t, refs, txt) in enumerate(steps, 1):
            out.append(f"{i}. **{t}** ({', '.join(refs) or 'checks'}). {txt}")
        out += ["", "## Meter checks (modules, ICs and cables unplugged)", "", "Each group must beep between all its holes:", ""]
        for net in self.net_col:
            groups: dict = {}
            for h, n in self.net_at.items():
                if n == net and h in self.owner:
                    groups.setdefault(self.find(h), []).append(h)
            for g in groups.values():
                if len(g) > 1:
                    out.append(f"- {net}: " + " ".join(hole(h) for h in sorted(g)))
        out += ["", "These neighbours must NOT beep (different nets side by side):", ""]
        pairs = []
        for h, n in sorted(self.net_at.items()):
            for q in ((h[0] + 1, h[1]), (h[0], h[1] + 1)):
                m = self.net_at.get(q)
                if m and m != n:
                    pairs.append(f"{hole(h)}/{hole(q)}")
        out.append(", ".join(pairs) + ".")
        return "\n".join(out) + "\n"
