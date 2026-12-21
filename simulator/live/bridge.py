#!/usr/bin/env python3
# /// script
# requires-python = ">=3.10"
# dependencies = ["aiohttp>=3.9", "bleak>=1.1.0", "pyyaml>=6"]
# ///
"""Live-hardware bridge for the browser simulator.

    uv run simulator/live/bridge.py --wled 192.168.1.50                 # sim mode
    uv run simulator/live/bridge.py --wled 192.168.1.50 --brain http://127.0.0.1:8000   # brain mode

Serves the repo root over HTTP (so the fight music in music/ works too); / opens the simulator.

Sim mode (default): the page runs the game in JavaScript and streams every rendered LED frame
over a WebSocket (/live/ws, binary: <count> x RGB bytes, already laid out for the strip); the
bridge applies brightness and gamma and sends it to WLED as UDP realtime DNRGB (port 21324)
with a 2 s timeout, so WLED returns to its own effect when frames stop. Dim colours are
dithered at the strip's real resolution (spatially by default since 6.12: fixed per-LED thresholds, no shimmer; `--dither
temporal` for the sigma-delta over frames) (WLED scales realtime data by its master
brightness, gamma-corrected when "gamma correct brightness" is on: bri 128 -> 37), an LED lit on the page keeps at
least one duty level (no black holes in a dim fade), and each frame is re-sent once, re-dithered, half a frame later (Wled.send). The bridge also
connects to the punching bag over BLE (bleak), keeps its fight mode on while a page is
connected, folds each burst of acceleration notifications into one punch (as brain-rs
ble_manager.rs: power = min(100, 10 x m/s^2), 350 ms refractory) and pushes it to every page
as {"type": "punch", "power": ...}. POST /live/punch?power=60 sends the same message without
the bag; GET/POST /live/threshold[?value=10] reads/sets the bag's punch threshold (RAM, m/s^2).

Brain mode (--brain URL): the real brain-rs runs the game and the page shows and drives it.
The bridge stands in for WLED: point the brain's wled.controllers at <bridge host>:<port>.
It answers /json/info|state|effects|palettes (proxied to the real WLED), receives the brain's
UDP realtime on 21324, forwards every packet unchanged to the real strip and shows the frames
in the page; outside realtime the page shows WLED's own live view. /brain/* is proxied to the
brain API (same origin, so no CORS). The bag belongs to the brain (no BLE here).

Layout (--layout FILE|JSON, brain mode): the brain-rs `wled:` shape (controllers with ip /
num_leds / strips[{column, leds, reverse}], columns); a brain config.yaml works as is. One UDP
listener per controller (its ip, port 21324, or its `bind`), each controller's pixel array is cut
into strips and written into columns; the page gets four columns bottom-first, serpentine off.
See simulator/web/README.md. Without --layout one controller is split into 4 equal columns.

Engine (sim mode, see simulator/live/README.md): one page connects with /live/ws?role=engine (the
headless sw-sim-engine service, simulator/live/engine.mjs). While it is connected it always drives
the strip, whatever other pages connect; it sends {"type": "engine_state", ...} about 4 times per
second (the bridge merges the keys and relays them to every other page, which become remotes) and its
strip frames are also relayed to the remotes as binary [3, seq u32 BE, RGB x count]. Remotes send
{"type": "cmd", "cmd": ...}; the bridge forwards them to the engine unchanged. Without an engine the
newest page drives the strip, as before. GET /live/engine returns the merged engine state.

Stop the brain (sim mode) first: BLE allows one central and two writers fight over the strip.
"""
import argparse
import asyncio
import collections
import json
import logging
import math
import os
import signal
import socket
import struct
import subprocess
import sys
import time
import urllib.request
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from layout import Layout, LayoutError, apply_packet  # noqa: E402
import picks as picks_store  # noqa: E402
import lab_state  # noqa: E402
import music_schedule  # noqa: E402

import aiohttp
from aiohttp import WSMsgType, web

REPO = Path(__file__).resolve().parents[2]
SIM_PATH = "/simulator/web/index.html?live=1"
BRAIN_PATH = "/simulator/web/index.html?brain=1"
WLED_UDP_PORT = 21324

BAG_NAME = "ShadowWarriorPunchingBag"
ACCEL_UUID = "6e400002-b5a3-f393-e0a9-e50e24dcca9e"
ALPHA_UUID = "6e400004-b5a3-f393-e0a9-e50e24dcca9e"
THRESHOLD_UUID = "6e400005-b5a3-f393-e0a9-e50e24dcca9e"
FIGHT_MODE_UUID = "6e400006-b5a3-f393-e0a9-e50e24dcca9e"

DNRGB_MAX = 489
# LED lab takeover (Hub._lab_take): the lab loses the strip after this long without a frame; the engine's hold is renewed this often
# (the engine drops it 4 s after the last renewal, js/main.js LAB_HOLD_MS); no takeover while the game plays these states.
LAB_TIMEOUT_S = 3.0
LAB_RENEW_S = 1.0
LAB_BUSY_STATES = ("FIGHT", "COOLDOWN")
log = logging.getLogger("bridge")


# A screen LED at least this bright (brightest channel, 0..255, ~9 %) is lit on the page; on the strip it keeps at least one
# duty level, so a dim flame or a fading bar has no black holes between lit LEDs (Yarden 5.12). Below it, dark stays dark
# (neon_dojo's faint ruler ticks above the bar, 18, and retro's unfilled blocks, 8, stay off).
SPATIAL_SNAP = 0.1  # duty levels: the spatial dither holds a value this close to a whole level on that level
LIT_FLOOR = 24


def wled_bus_bri(bri: int, gc: dict) -> int:
    """The brightness WLED puts on the bus for master brightness `bri`: with "gamma correct brightness" on (cfg
    light.gc.bri, exponent light.gc.val, 2.8 by default) WS2812FX::setBrightness applies gamma8, so bri 128 is 37."""
    if not gc.get("bri"):
        return bri
    g = float(gc.get("val", 2.8) or 2.8)
    return int((bri / 255) ** g * 255 + 0.5)


class Wled:
    """DNRGB realtime sender. Never polls the controller while streaming."""

    def __init__(self, host, brightness, gamma, timeout_s=2, leds=180, dither_mode="spatial"):
        self.dither_mode = dither_mode  # "spatial" (default, 6.12): fixed per-LED thresholds, no shimmer; "temporal": sigma-delta over frames
        self.host = host  # None: no strip, frames are dropped
        self.brightness, self.gamma = brightness, gamma
        self.addr = (socket.gethostbyname(host), WLED_UDP_PORT) if host else None
        self.sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        self.sock.setblocking(False)
        self.timeout_s = timeout_s
        # screen byte -> LED duty in output bytes, unrounded (send dithers the fraction)
        self.duty = [255 * brightness * (i / 255) ** gamma for i in range(256)]
        self.bri = 255  # WLED master brightness, applied to realtime data unless "force max brightness" (probe)
        self.err = None  # per channel dither accumulator
        self.theta = None  # per channel fixed threshold (spatial dither)
        self.last = None  # last page frame, re-sent half a frame later
        self.gap = 1 / 30  # recent page frame interval, s
        self._refresh = None
        self.count = None
        self.default_count = leds
        self.frames = 0
        self.last_frame_at = 0.0
        self.fps = 0.0
        self._fps_t0 = time.monotonic()
        self._fps_n = 0

    def probe(self):
        """One GET at startup for the LED count (the C3 dislikes frequent polling)."""
        if not self.host:
            self.count = self.default_count
            log.warning("no --wled: strip output off, %d LEDs assumed", self.count)
            return
        try:
            with urllib.request.urlopen(f"http://{self.host}/json/si", timeout=3) as r:
                si = json.load(r)
            info = si["info"]
            self.count = int(info["leds"]["count"])
            self.bri = int(si["state"].get("bri", 255))
            log.info("WLED %s %s, %d LEDs, master brightness %d", self.host, info.get("ver"), self.count, self.bri)
        except Exception as e:  # noqa: BLE001
            log.warning("WLED info unavailable (%s); assuming %d LEDs, brightness 255", e, self.default_count)
            self.count = self.default_count
            return
        try:  # "Force max brightness" for realtime (Sync settings): WLED then ignores bri for our frames
            with urllib.request.urlopen(f"http://{self.host}/json/cfg", timeout=3) as r:
                cfg = json.load(r)
            if cfg.get("if", {}).get("live", {}).get("maxbri"):
                self.bri = 255
            self.bri = wled_bus_bri(self.bri, cfg.get("light", {}).get("gc", {}))
            log.info("WLED realtime brightness on the bus: %d", self.bri)
        except Exception as e:  # noqa: BLE001
            log.warning("WLED cfg unavailable (%s); dithering for master brightness %d", e, self.bri)

    def forward(self, packet: bytes):
        """Pass a UDP realtime packet on unchanged (brain mode)."""
        if self.addr:
            try:
                self.sock.sendto(packet, self.addr)
            except (BlockingIOError, OSError) as e:
                log.debug("udp forward: %s", e)

    def dither(self, rgb: bytes) -> bytes:
        """Page frame -> output bytes. WLED scales each byte to duty (byte * (bri + 1)) >> 8, so at
        bri 128 a dim red has only a handful of duty levels (the IDLE breath: red 1-5, blue 2-16)
        and plain rounding shows stairs of up to 50-100 %. Each channel keeps its rounding error and
        adds it to the next frame (first-order sigma-delta), so its average over a few frames is the
        exact duty; the accumulators start spread over the strip (golden ratio), so at any moment
        the right fraction of LEDs is one level up. Below one duty level: plain rounding (dark stays dark),
        except that an LED lit on the page (brightest channel >= LIT_FLOOR) keeps one level on its brightest
        channel(s): at the home strip's bus brightness 37 everything under ~57/255 rounds to 0, which left black
        holes in a fading bar or flame where the page shows a dim glow."""
        step = 256 / (self.bri + 1)  # output bytes per duty level
        if self.dither_mode == "spatial":
            return self._dither_spatial(rgb, step)
        if self.err is None or len(self.err) != len(rgb):
            self.err = [(i * 0.6180339887) % 1.0 for i in range(len(rgb))]
        err, duty, out = self.err, self.duty, bytearray(len(rgb))
        one = min(255, math.ceil(step))
        for p in range(0, len(rgb) - 2, 3):
            lit = False
            for i in range(p, p + 3):
                u = duty[rgb[i]] / step
                if u < 1:
                    n = round(u)
                else:
                    a = err[i] + u
                    n = int(a)
                    err[i] = a - n
                lit = lit or n > 0
                out[i] = min(255, math.ceil(n * step))  # smallest byte WLED shows at duty level n
            if not lit:
                m = max(rgb[p], rgb[p + 1], rgb[p + 2])
                if m >= LIT_FLOOR:
                    for i in range(p, p + 3):
                        if 2 * rgb[i] >= m:  # the brightest channel and those near it: olive stays olive
                            out[i] = one
        return bytes(out)

    def _dither_spatial(self, rgb: bytes, step: float) -> bytes:
        """The default since 6.12 (`--dither spatial`; 5.12 the real strip shimmered): the same duty levels as the temporal `dither`, but each channel has one fixed threshold (golden-ratio spread
        along the strip) instead of an error that moves from frame to frame: a steady colour shows the same level on every frame, so
        a dim glow has a still grain instead of a 30-60 Hz shimmer, and a fade steps LED by LED. Averaged over neighbours the
        brightness is the exact duty. Below one duty level and the LIT_FLOOR rule are as in `dither`."""
        if self.theta is None or len(self.theta) != len(rgb):
            self.theta = [(i * 0.6180339887) % 1.0 for i in range(len(rgb))]
        theta, duty, out = self.theta, self.duty, bytearray(len(rgb))
        one = min(255, math.ceil(step))
        for p in range(0, len(rgb) - 2, 3):
            lit = False
            for i in range(p, p + 3):
                u = duty[rgb[i]] / step
                r = round(u)
                # within SPATIAL_SNAP of a whole level: that level on every LED. A uniform colour that sits a hair off a level
                # (an effect snapped to levels hits them only within ~0.09: byte steps) otherwise lights the few LEDs whose
                # threshold is past the remainder, and those odd LEDs move as the level changes (the STANDBY breath read as
                # lines crawling along the strip, Yarden 6.12)
                n = r if u < 1 or abs(u - r) < SPATIAL_SNAP else int(u + theta[i])
                lit = lit or n > 0
                out[i] = min(255, math.ceil(n * step))
            if not lit:
                m = max(rgb[p], rgb[p + 1], rgb[p + 2])
                if m >= LIT_FLOOR:
                    for i in range(p, p + 3):
                        if 2 * rgb[i] >= m:
                            out[i] = one
        return bytes(out)

    def send(self, rgb: bytes):
        """A page frame: dithered now and once more half a frame later (doubles the dither rate)."""
        if not self.addr:
            return
        now = time.monotonic()
        if self.last_frame_at:
            self.gap = 0.8 * self.gap + 0.2 * min(0.1, max(0.005, now - self.last_frame_at))
        self.last = rgb
        self._udp(self.dither(rgb))
        self.frames += 1
        self._fps_n += 1
        self.last_frame_at = now
        if now - self._fps_t0 >= 1.0:
            self.fps = self._fps_n / (now - self._fps_t0)
            self._fps_t0, self._fps_n = now, 0
        if self._refresh:
            self._refresh.cancel()
        try:
            self._refresh = asyncio.get_running_loop().call_later(self.gap / 2, self._resend)
        except RuntimeError:  # no event loop (direct calls)
            self._refresh = None

    def _resend(self):
        self._refresh = None
        if self.last is not None:
            self._udp(self.dither(self.last))

    def _udp(self, px: bytes):
        n = len(px) // 3
        for start in range(0, n, DNRGB_MAX):
            chunk = px[start * 3:(start + DNRGB_MAX) * 3]
            hdr = bytes([4, self.timeout_s, start >> 8, start & 0xFF])
            try:
                self.sock.sendto(hdr + chunk, self.addr)
            except (BlockingIOError, OSError) as e:
                log.debug("udp send: %s", e)

    def release(self):
        """Timeout byte 1 + black: WLED drops realtime after 1 s and resumes its effect."""
        if not self.addr:
            return
        if self._refresh:
            self._refresh.cancel()
            self._refresh = None
        self.last = None
        n = self.count or self.default_count
        for start in range(0, n, DNRGB_MAX):
            m = min(DNRGB_MAX, n - start)
            try:
                self.sock.sendto(bytes([4, 1, start >> 8, start & 0xFF]) + bytes(m * 3), self.addr)
            except OSError:
                pass

    def status(self):
        streaming = time.monotonic() - self.last_frame_at < 1.0
        return {"host": self.host, "leds": self.count, "streaming": streaming,
                "fps": round(self.fps, 1) if streaming else 0, "frames": self.frames,
                "bus_bri": self.bri, "brightness": self.brightness, "gamma": self.gamma}


class BagHung(Exception):
    """A BLE call outlived its outer bound."""

    def __init__(self, what, waited):
        super().__init__(f"{what} hung after {waited:.1f}s")
        self.what, self.waited = what, waited


class Bag:
    """BLE link to the punching bag with reconnect, fight-mode control and punch folding."""

    def __init__(self, hub, threshold, alpha, refractory_ms=350):
        self.hub = hub
        self.cfg_threshold, self.cfg_alpha = threshold, alpha
        self.last_accel = None
        self.state = "starting"
        self.detail = ""
        self.client = None
        self.want_fight = False
        self.fight_on = None
        self.refractory = refractory_ms / 1000
        self.last_punch = 0.0
        self.punches = 0
        self.samples = 0
        self._wake = asyncio.Event()

    def status(self):
        return {"state": self.state, "detail": self.detail, "fight": bool(self.fight_on), "punches": self.punches,
                "samples": self.samples, "last_accel": self.last_accel}

    def set_fight(self, on):
        if on != self.want_fight:
            self.want_fight = on
            self._wake.set()

    def _set(self, state, detail=""):
        if (state, detail) != (self.state, self.detail):
            self.state, self.detail = state, detail
            log.info("bag: %s %s", state, detail)
            self.hub.broadcast_status()

    def _on_accel(self, _char, data: bytearray):
        self.samples += 1
        if len(data) == 4:
            mag = struct.unpack("<f", data)[0]
        elif len(data) >= 12:
            x, y, z = struct.unpack("<fff", data[:12])
            mag = (x * x + y * y + z * z) ** 0.5
        else:
            return
        self.last_accel = round(mag, 2)
        now = time.monotonic()
        if mag > 1.0 and now - self.last_punch >= self.refractory:
            self.last_punch = now
            self.punches += 1
            power = min(100.0, mag * 10.0)
            log.info("punch %.0f (%.2f m/s^2)", power, mag)
            self.hub.broadcast({"type": "punch", "power": round(power, 1), "accel": round(mag, 2), "n": self.punches})

    # Outer bounds (s) on every BLE await: bleak's own timeouts do not cover an adapter that vanishes
    # mid-call (BlueZ power-cycle 7.12 left find_device_by_name pending forever, bag stuck "scanning").
    SCAN_TIMEOUT, SCAN_BOUND, CONNECT_BOUND, IO_BOUND, CLOSE_BOUND = 10, 15, 25, 10, 10
    BACKOFF_MIN, BACKOFF_MAX = 2, 15

    @staticmethod
    async def _bounded(what, coro, limit):
        """Await coro for at most `limit` s. On a hang raise BagHung and abandon the call: the stuck task is
        cancelled but not awaited, because a call wedged in BlueZ may never finish cancelling either."""
        task = asyncio.ensure_future(coro)
        t0 = time.monotonic()
        try:
            done, _ = await asyncio.wait({task}, timeout=limit)
        except asyncio.CancelledError:
            task.cancel()
            raise
        if not done:
            task.cancel()
            task.add_done_callback(lambda t: t.cancelled() or t.exception())  # no "never retrieved" noise
            raise BagHung(what, time.monotonic() - t0)
        return task.result()

    async def run(self):
        try:
            from bleak import BleakClient, BleakScanner
        except Exception as e:  # noqa: BLE001
            self._set("unavailable", f"bleak: {e}")
            return
        backoff = self.BACKOFF_MIN
        while True:
            client = None
            try:
                self._set("scanning")
                try:
                    dev = await self._bounded("scan", BleakScanner.find_device_by_name(BAG_NAME, timeout=self.SCAN_TIMEOUT),
                                              self.SCAN_BOUND)
                except BagHung as e:
                    log.warning("bag: scan hung, retrying (waited %.1f s)", e.waited)
                    dev = None
                if dev is None:
                    self._set("not found", "bag off or out of range")
                    await asyncio.sleep(backoff)
                    backoff = min(backoff * 2, self.BACKOFF_MAX)
                    continue
                self._set("connecting", dev.address)
                gone = asyncio.Event()
                client = BleakClient(dev, disconnected_callback=lambda _c: gone.set(), timeout=15)
                await self._bounded("connect", client.connect(), self.CONNECT_BOUND)
                self.client = client
                self.fight_on = None
                # As brain-rs ble_manager.rs on connect: bags.alpha / bags.threshold from config.yaml.
                await self._bounded("write alpha", client.write_gatt_char(ALPHA_UUID, struct.pack("<f", self.cfg_alpha), response=True), self.IO_BOUND)
                await self._bounded("write threshold", client.write_gatt_char(THRESHOLD_UUID, struct.pack("<f", self.cfg_threshold), response=True), self.IO_BOUND)
                await self._bounded("subscribe", client.start_notify(ACCEL_UUID, self._on_accel), self.IO_BOUND)
                self._set("connected", dev.address)
                backoff = self.BACKOFF_MIN
                while not gone.is_set():
                    if self.fight_on != self.want_fight:
                        want = self.want_fight
                        await self._bounded("write fight mode", client.write_gatt_char(FIGHT_MODE_UUID, bytes([1 if want else 0]), response=True), self.IO_BOUND)
                        await asyncio.sleep(0.4)  # the bag applies it in loop() and powers the IMU
                        self.fight_on = bool((await self._bounded("read fight mode", client.read_gatt_char(FIGHT_MODE_UUID), self.IO_BOUND))[0])
                        log.info("bag fight mode %s%s", "ON" if self.fight_on else "OFF",
                                 "" if self.fight_on == want else " (bag refused: IMU init failed?)")
                        if self.fight_on != want:
                            self.fight_on = want  # don't hammer it; retried on the next change
                        self.hub.broadcast_status()
                    self._wake.clear()
                    try:
                        await asyncio.wait_for(self._wake.wait(), timeout=1.0)
                    except asyncio.TimeoutError:
                        pass
                await self._close(client)
                client = None
                self.client = None
                self.fight_on = None
                self._set("disconnected", "reconnecting")
            except asyncio.CancelledError:
                raise
            except BagHung as e:
                log.warning("bag: %s hung, retrying (waited %.1f s)", e.what, e.waited)
                await self._reset_after_error(client, f"{e.what} hung", backoff)
                backoff = min(backoff * 2, self.BACKOFF_MAX)
            except Exception as e:  # noqa: BLE001
                log.warning("bag: loop error, retrying: %r", e)
                await self._reset_after_error(client, str(e)[:120] or type(e).__name__, backoff)
                backoff = min(backoff * 2, self.BACKOFF_MAX)

    async def _close(self, client):
        """Disconnect without ever blocking the loop; a failure is logged and ignored."""
        try:
            await self._bounded("disconnect", client.disconnect(), self.CLOSE_BOUND)
        except BagHung as e:
            log.warning("bag: disconnect hung, abandoning (waited %.1f s)", e.waited)
        except asyncio.CancelledError:
            raise
        except Exception as e:  # noqa: BLE001
            log.warning("bag: disconnect failed: %r", e)

    async def _reset_after_error(self, client, detail, backoff):
        self.client = None
        self.fight_on = None
        if client is not None:
            await self._close(client)
        self._set("error", detail)
        await asyncio.sleep(backoff)

    async def threshold(self, value=None):
        """Read, or write then read, the firmware punch threshold (m/s^2, RAM only)."""
        c = self.client
        if c is None or not c.is_connected:
            raise RuntimeError(f"bag {self.state}")
        if value is not None:
            await c.write_gatt_char(THRESHOLD_UUID, struct.pack("<f", value), response=True)
            log.info("bag threshold -> %.2f", value)
        return struct.unpack("<f", bytes(await c.read_gatt_char(THRESHOLD_UUID)))[0]

    async def shutdown(self):
        c = self.client
        if c is not None and c.is_connected:
            try:
                await asyncio.wait_for(c.write_gatt_char(FIGHT_MODE_UUID, b"\x00", response=True), 3)
                log.info("bag fight mode OFF (shutdown)")
            except Exception as e:  # noqa: BLE001
                log.warning("fight mode off failed: %s", e)


FRAME_BRAIN, FRAME_WLED, FRAME_ENGINE = 1, 2, 3  # page frame tags: brain UDP realtime, WLED's own live view, the engine's strip frame


class BrainLink:
    """Brain mode: a stand-in WLED for brain-rs plus a same-origin proxy to its API.

    The brain's realtime UDP packets are forwarded unchanged to the real strip and decoded
    into one frame for the page; its /json calls are proxied to the real WLED (or answered
    here when there is none). Outside realtime the page gets WLED's own live view (/ws lv).
    """

    def __init__(self, hub, url, wled, layout=None):
        self.hub, self.url, self.wled = hub, url.rstrip("/"), wled
        self.layout = layout
        self.session = None
        n = layout.count if layout else (wled.count or wled.default_count)
        self.frame = bytearray(n * 3)
        self.forwarders = {}  # layout: controller ip -> Wled (UDP forward only)
        if layout:
            for c in layout.controllers:
                self.forwarders[c.ip] = Wled(c.forward, 1.0, 1.0)
        self.seq = 0
        self.recent = collections.deque(maxlen=120)  # (seq, tag, rgb) sent to pages, for tests
        self.udp_packets = 0
        self.udp_from = None
        self.last_udp = 0.0
        self.rt_timeout = 2.0
        self.udp_fps = 0.0
        self._fps_t0, self._fps_n = time.monotonic(), 0
        self.live_frames = 0
        self.live_state = "off" if not wled.host else "idle"
        self.last_post = None  # last /json/state body the brain posted
        self.effects = []
        self.reachable = None
        self.brain_state = None
        self._last_push = 0.0

    # ---- UDP realtime from the brain
    def realtime(self):
        if self.layout:
            now = time.monotonic()
            return any(now - c.last_udp < c.rt_timeout for c in self.layout.controllers)
        return time.monotonic() - self.last_udp < self.rt_timeout

    def on_udp(self, data: bytes, addr, ctrl=None):
        if self.layout:
            return self.on_udp_layout(data, addr, ctrl)
        if len(data) < 2:
            return
        self.wled.forward(data)
        res = apply_packet(self.frame, data)
        if res is None:
            return
        t, complete = res
        self.rt_timeout = 3600.0 if t == 255 else max(t, 1)
        self.udp_packets += 1
        self.udp_from = addr[0]
        now = time.monotonic()
        self.last_udp = now
        # A frame is complete when a packet reaches the strip end (DNRGB chunks) or for DRGB/WARLS.
        if complete:
            self._count_frame(now)
            self.push(FRAME_BRAIN, self.frame)

    def _count_frame(self, now):
        self._fps_n += 1
        if now - self._fps_t0 >= 1.0:
            self.udp_fps = self._fps_n / (now - self._fps_t0)
            self._fps_t0, self._fps_n = now, 0

    def on_udp_layout(self, data: bytes, addr, ctrl):
        """One controller's realtime packet: update its pixel array, cut it into its strips,
        push the composed four-column frame (columns without data stay dark)."""
        fwd = self.forwarders[ctrl.ip]
        fwd.forward(data)
        res = apply_packet(ctrl.pixels, data)
        if res is None:
            return
        t, complete = res
        ctrl.rt_timeout = 3600.0 if t == 255 else max(t, 1)
        ctrl.packets += 1
        self.udp_packets += 1
        self.udp_from = addr[0]
        now = time.monotonic()
        ctrl.last_udp = self.last_udp = now
        if complete:
            self.layout.write(ctrl)
            self._count_frame(now)
            self.frame[:] = self.layout.frame(now)
            self.push(FRAME_BRAIN, self.frame)

    def push(self, tag, rgb):
        self.seq = (self.seq + 1) & 0xFFFFFFFF
        self.recent.append((self.seq, tag, bytes(rgb)))
        msg = bytes([tag]) + self.seq.to_bytes(4, "big") + bytes(rgb)
        for ws in list(self.hub.clients):
            if not ws.closed:
                asyncio.ensure_future(ws.send_bytes(msg))

    # ---- WLED live view (what the strip shows during its own effects)
    async def live_view(self):
        if not self.wled.host or self.layout:  # a layout has no single strip to mirror
            return
        backoff = 2
        while True:
            if not self.hub.clients:
                self.live_state = "idle"
                await asyncio.sleep(0.5)
                continue
            try:
                async with self.session.ws_connect(f"http://{self.wled.host}/ws", heartbeat=15, timeout=5) as ws:
                    await ws.send_str('{"lv":true}')
                    self.live_state = "on"
                    backoff = 2
                    async for m in ws:
                        if not self.hub.clients:
                            await ws.send_str('{"lv":false}')
                            break
                        if m.type == WSMsgType.BINARY and len(m.data) > 2 and m.data[0] == 76:  # 'L'
                            self.live_frames += 1
                            if not self.realtime():
                                rgb = m.data[2:2 + len(self.frame)]
                                if len(rgb) == len(self.frame):
                                    self.push(FRAME_WLED, rgb)
                        elif m.type in (WSMsgType.CLOSED, WSMsgType.ERROR):
                            break
            except asyncio.CancelledError:
                raise
            except Exception as e:  # noqa: BLE001
                self.live_state = f"error: {str(e)[:80] or type(e).__name__}"
            await asyncio.sleep(backoff)
            backoff = min(backoff * 2, 15)

    # ---- brain reachability (for the status panel)
    async def poll(self):
        while True:
            try:
                async with self.session.get(f"{self.url}/api/state", timeout=aiohttp.ClientTimeout(total=2)) as r:
                    d = (await r.json()).get("data") or {}
                    self.reachable = True
                    self.brain_state = (d.get("arena") or {}).get("current_state")
            except Exception:  # noqa: BLE001
                self.reachable, self.brain_state = False, None
            await asyncio.sleep(1.0)

    def effect_name(self):
        p = self.last_post or {}
        if p.get("on") is False:
            return "off"
        seg = (p.get("seg") or [{}])[0]
        fx = seg.get("fx")
        if fx is None:
            return None
        return self.effects[fx] if isinstance(fx, int) and fx < len(self.effects) else f"effect {fx}"

    def status(self):
        rt = self.realtime()
        st = {"url": self.url, "reachable": self.reachable, "state": self.brain_state,
                "realtime": rt, "udp_fps": round(self.udp_fps, 1) if rt else 0, "udp_packets": self.udp_packets,
                "udp_from": self.udp_from, "effect": self.effect_name(), "live_view": self.live_state,
                "live_frames": self.live_frames, "seq": self.seq, "posted": self.last_post}
        if self.layout:
            st["controllers"] = [{"ip": c.ip, "bind": f"{c.bind[0]}:{c.bind[1]}", "leds": c.num_leds, "packets": c.packets,
                                  "streaming": time.monotonic() - c.last_udp < c.rt_timeout,
                                  "strips": [[s.column, s.leds, s.reverse] for s in c.strips],
                                  "forward": c.forward} for c in self.layout.controllers]
            st["columns"] = self.layout.columns
            st["layout_warnings"] = self.layout.warnings
        return st

    # ---- stand-in WLED JSON API (brain -> bridge -> real WLED)
    async def wled_json(self, req):
        path = req.match_info.get("path", "")
        body = await req.read() if req.method == "POST" else None
        if req.method == "POST" and path in ("state", "si", ""):
            try:
                self.last_post = json.loads(body or b"{}")
            except ValueError:
                pass
        if self.wled.host:
            try:
                async with self.session.request(req.method, f"http://{self.wled.host}/json/{path}", data=body,
                                                headers={"Content-Type": "application/json"} if body else None,
                                                timeout=aiohttp.ClientTimeout(total=4)) as r:
                    data = await r.read()
                    if path == "effects" and r.status == 200:
                        try:
                            self.effects = json.loads(data)
                        except ValueError:
                            pass
                    return web.Response(body=data, status=r.status, content_type="application/json")
            except Exception as e:  # noqa: BLE001
                return web.json_response({"error": f"WLED {self.wled.host}: {e}"}, status=502)
        # No real strip: answer like a minimal WLED.
        n = len(self.frame) // 3
        ctrl = None
        if self.layout:  # /json/info answers per controller (by the Host the brain used), else total LEDs
            ctrl = self.layout.controller_for_host(req.host.rpartition(":")[0] if ":" in req.host else req.host)
            n = ctrl.num_leds if ctrl else sum(c.num_leds for c in self.layout.controllers)
        if path == "info":
            rt = (time.monotonic() - ctrl.last_udp < ctrl.rt_timeout) if ctrl else self.realtime()
            return web.json_response({"ver": "sim-bridge", "name": "simulator bridge", "leds": {"count": n},
                                      "live": rt, "lm": "UDP" if rt else ""})
        if path in ("effects", "palettes", "eff", "pal"):
            return web.json_response([])
        if req.method == "POST":
            return web.json_response({"success": True})
        return web.json_response(self.last_post or {"on": True})

    async def proxy(self, req):
        """/brain/<path> -> <brain>/<path>, streamed (works for the SSE /api/events)."""
        url = f"{self.url}/{req.match_info['tail']}"
        body = await req.read()
        headers = {"Content-Type": req.headers.get("Content-Type", "application/json")} if body else None
        try:
            r = await self.session.request(req.method, url, params=req.query, data=body or None, headers=headers,
                                           timeout=aiohttp.ClientTimeout(total=None, sock_connect=3))
        except Exception as e:  # noqa: BLE001
            return web.json_response({"success": False, "error": f"brain {self.url} unreachable: {e}"}, status=502)
        resp = web.StreamResponse(status=r.status, headers={"Content-Type": r.headers.get("Content-Type", "application/octet-stream"),
                                                            "Cache-Control": "no-store"})
        try:
            await resp.prepare(req)
            async for chunk in r.content.iter_any():
                await resp.write(chunk)
        except (ConnectionResetError, asyncio.CancelledError):
            pass
        finally:
            r.release()
        return resp


class UdpIn(asyncio.DatagramProtocol):
    def __init__(self, brain, ctrl=None):
        self.brain, self.ctrl = brain, ctrl

    def datagram_received(self, data, addr):
        self.brain.on_udp(data, addr, self.ctrl)


class Hub:
    def __init__(self, wled, use_ble, brain_url=None, layout=None):
        self.wled = wled
        self.clients = set()
        self.brain = BrainLink(self, brain_url, wled, layout) if brain_url else None
        self.owner = None  # the newest page drives the strip; frames from older tabs are dropped
        self.bag = Bag(self, *use_ble) if use_ble else None
        # Engine (sim mode): the headless page that owns the strip while connected; other pages are remotes.
        self.engine = None
        self.engine_since = 0.0
        self.engine_state = {}  # merged engine_state keys, sent whole to a remote when it connects
        self.engine_seq = 0
        self.relay_busy = set()  # remotes with a frame still being written (dropped, not queued)
        self.joined = {}  # ws -> connect time, to hand the strip to the newest page when the engine leaves
        self.cmds = 0
        self.lab_state = None  # lab_state.LabState, set by main() (the LED lab's shared settings, /lab/state)
        self.cmd_errors = 0
        # Remote protocol (5.12): every page says its version in the ws URL (?proto=N, js/live.js REMOTE_PROTO). Commands from a
        # page whose version differs from the engine's are refused with "reload this page": a stale Plan page kept isolating
        # the engine's switches for hours. ids: ws -> short id, so the engine can answer one page (cmd_reply).
        self.proto = {}
        self.ids = {}
        self.by_id = {}
        self.next_id = 0
        self.stale_warned = set()
        # LED lab (simulator/web/lab, Yarden 6.12): a page connected with ?role=lab may take the strip over ("lab_take"). While it
        # holds it, its binary frames go to WLED (same brightness, gamma and dither) and the engine's are only relayed to the remotes;
        # the engine is told to hold the game (cmd lab_hold, a lease renewed every LAB_RENEW_S, which the engine drops by itself 4 s
        # after the last renewal) so no fight starts. "lab_release", the lab tab closing or LAB_TIMEOUT_S without a lab frame give the
        # strip back: the engine's next frame (it never stops rendering) goes out again.
        self.labs = set()
        self.lab = None
        self.lab_since = 0.0
        self.lab_seen = 0.0
        self.lab_renewed = 0.0
        self.lab_frames = 0

    def status(self):
        off = {"state": "disabled", "detail": "the brain holds the bag" if self.brain else "--no-ble", "fight": False, "punches": 0}
        st = {"type": "status", "mode": "brain" if self.brain else "sim", "wled": self.wled.status(),
              "bag": self.bag.status() if self.bag else off, "clients": len(self.clients),
              "engine": {"connected": self.engine is not None,
                         "for_s": round(time.monotonic() - self.engine_since, 1) if self.engine is not None else 0,
                         "owns_strip": self.engine is not None and self.owner is self.engine,
                         "remotes": len(self.clients) - (self.engine is not None), "cmds": self.cmds, "cmd_errors": self.cmd_errors},
              "lab": {"held": self.lab is not None, "for_s": round(time.monotonic() - self.lab_since, 1) if self.lab is not None else 0,
                      "frames": self.lab_frames, "tabs": len(self.labs)}}
        if self.brain:
            st["brain"] = self.brain.status()
            st["wled"]["streaming"] = self.brain.realtime() and bool(self.wled.host or self.brain.layout)
            if self.brain.layout:
                st["wled"]["leds"] = self.brain.layout.count
            st["wled"]["fps"] = st["brain"]["udp_fps"]
        return st

    def broadcast(self, msg):
        for ws in list(self.clients):
            if not ws.closed:
                m = dict(msg, owner=ws is self.owner, you_engine=ws is self.engine, lab=dict(msg["lab"], mine=ws is self.lab)) if msg.get("type") == "status" else msg
                asyncio.ensure_future(ws.send_str(json.dumps(m)))

    def broadcast_status(self):
        self.broadcast(self.status())

    def _update_fight(self):
        if self.bag:
            # Fight mode (IMU on) while any page is live, so punches count in every state.
            self.bag.set_fight(len(self.clients) > 0)

    def relay_frame(self, rgb: bytes):
        """Engine strip frame -> every remote, tagged FRAME_ENGINE. A remote still writing the last one skips this one."""
        self.engine_seq = (self.engine_seq + 1) & 0xFFFFFFFF
        msg = bytes([FRAME_ENGINE]) + self.engine_seq.to_bytes(4, "big") + rgb
        for ws in list(self.clients):
            if ws is self.engine or ws.closed or ws in self.relay_busy:
                continue
            self.relay_busy.add(ws)
            asyncio.ensure_future(self._send_frame(ws, msg))

    async def _send_frame(self, ws, msg):
        try:
            await ws.send_bytes(msg)
        except Exception as e:  # noqa: BLE001  a remote that went away; its handler cleans up
            log.debug("frame relay to a remote: %s", e)
        finally:
            self.relay_busy.discard(ws)

    def _send_json(self, ws, obj):
        if not ws.closed:
            asyncio.ensure_future(ws.send_str(json.dumps(obj)))

    def _relay_text(self, data, skip):
        for ws in list(self.clients):
            if ws is not skip and not ws.closed:
                asyncio.ensure_future(ws.send_str(data))

    def _on_text(self, ws, data):
        try:
            m = json.loads(data)
        except ValueError:
            log.warning("page sent a non-JSON text message (%d bytes), ignored", len(data))
            return
        kind = m.get("type")
        if kind in ("lab_take", "lab_release"):
            self._lab_take(ws) if kind == "lab_take" else self._lab_release(ws, "released by the lab")
        elif kind == "take":  # "drive the strip from this tab"
            if self.engine is not None and ws is not self.engine:
                self._send_json(ws, {"type": "cmd_result", "ok": False, "cmd": "take", "error": "the PC engine owns the strip"})
                return
            self.owner = ws
            self.broadcast_status()
        elif kind == "engine_state":
            if ws is not self.engine:
                log.warning("engine_state from a page that is not the engine, ignored")
                return
            m.pop("type", None)
            self.engine_state.update(m)
            self._relay_text(data, skip=ws)
        elif kind == "engine_log":
            if ws is self.engine:
                lvl = {"error": logging.ERROR, "warn": logging.WARNING}.get(m.get("level"), logging.INFO)
                log.log(lvl, "engine: %s", str(m.get("msg"))[:500])
        elif kind == "cmd_reply":  # the engine refused a page's command: tell that page (and maybe to reload)
            if ws is not self.engine:
                return
            dst = self.by_id.get(m.get("to"))
            if dst is not None and not dst.closed:
                self._send_json(dst, {"type": "cmd_result", "ok": False, "cmd": str(m.get("cmd"))[:40], "error": str(m.get("error"))[:300], "reload": bool(m.get("reload"))})
        elif kind == "cmd":
            what = str(m.get("cmd"))[:40]
            if self.engine is None or self.engine.closed:
                self.cmd_errors += 1
                log.warning("command %s from a remote dropped: no engine connected", what)
                self._send_json(ws, {"type": "cmd_result", "ok": False, "cmd": what, "error": "no engine connected"})
                return
            mine, eng = self.proto.get(ws), self.proto.get(self.engine)
            if eng is not None and mine != eng:
                self.cmd_errors += 1
                if ws not in self.stale_warned:  # once per page: an old Plan page sends a hold every 0.5 s
                    self.stale_warned.add(ws)
                    log.warning("commands from page %s refused: old page version (protocol %s, engine %s); it is told to reload", self.ids.get(ws), mine, eng)
                self._send_json(ws, {"type": "cmd_result", "ok": False, "cmd": what, "reload": True,
                                     "error": f"this page is an old version (protocol {mine}, engine {eng}): reload it"})
                return
            self.cmds += 1
            # the Shout pad streams ~25 commands per second while held: not one log line each
            log.log(logging.DEBUG if what == "pad" else logging.INFO, "command %s -> engine", what)
            m["from"] = self.ids.get(ws)
            asyncio.ensure_future(self._forward_cmd(ws, json.dumps(m), what))

    # ---- LED lab takeover
    def _lab_hold(self, on):
        """Tell the engine to hold the game (no shouts, punches or FIGHT) or to let it go. Renewed every LAB_RENEW_S while held."""
        eng = self.engine
        self.lab_renewed = time.monotonic()
        if eng is None or eng.closed:
            return
        asyncio.ensure_future(self._forward_cmd(None, json.dumps({"type": "cmd", "cmd": "lab_hold", "on": bool(on), "from": None}), "lab_hold"))

    def _lab_take(self, ws):
        def no(why):
            log.warning("lab take from page %s refused: %s", self.ids.get(ws), why)
            self._send_json(ws, {"type": "lab", "held": ws is self.lab, "error": why})
        if self.brain:
            return no("brain mode: the brain owns the strip")
        if ws not in self.labs:
            return no("only the lab page (?role=lab) can take the strip")
        if self.lab is not None and self.lab is not ws and not self.lab.closed:
            return no("another lab tab holds the strip")
        if self.engine is not None:
            arena = (self.engine_state.get("arena") or {}).get("currentState")
            if arena in LAB_BUSY_STATES:
                return no(f"the game is in {arena}: wait until it is over")
            if "lab" not in self.engine_state:
                return no("the engine is an old version without the lab hold: restart sw-sim-engine")
        if self.lab is ws:
            self._send_json(ws, {"type": "lab", "held": True})
            return
        now = time.monotonic()
        self.lab, self.lab_since, self.lab_seen = ws, now, now
        self._lab_hold(True)
        log.info("lab page %s took the strip over (engine %s, game %s); the game is held", self.ids.get(ws),
                 "connected" if self.engine is not None else "absent", (self.engine_state.get("arena") or {}).get("currentState"))
        self._send_json(ws, {"type": "lab", "held": True})
        self.broadcast_status()

    def _lab_release(self, ws, why):
        if self.lab is None or (ws is not None and ws is not self.lab):
            if ws is not None:
                self._send_json(ws, {"type": "lab", "held": False})
            return
        lab, self.lab = self.lab, None
        self._lab_hold(False)
        log.info("lab page %s gave the strip back after %.0f s (%s, %d lab frames); the engine drives it again",
                 self.ids.get(lab), time.monotonic() - self.lab_since, why, self.lab_frames)
        self._send_json(lab, {"type": "lab", "held": False})
        self.broadcast_status()

    async def lab_loop(self):
        """Watchdog: a lab that stopped sending frames (a hidden or crashed tab) loses the strip; the engine's hold is renewed."""
        while True:
            await asyncio.sleep(0.25)
            if self.lab is None:
                continue
            now = time.monotonic()
            if self.lab.closed or now - self.lab_seen > LAB_TIMEOUT_S:
                self._lab_release(None, f"no lab frame for {now - self.lab_seen:.1f} s")
            elif now - self.lab_renewed >= LAB_RENEW_S:
                self._lab_hold(True)

    async def _forward_cmd(self, src, data, what):
        eng = self.engine
        try:
            await eng.send_str(data)
        except Exception as e:  # noqa: BLE001
            self.cmd_errors += 1
            log.error("command %s relay to the engine failed: %s", what, e)
            if src is not None:
                self._send_json(src, {"type": "cmd_result", "ok": False, "cmd": what, "error": f"relay failed: {e}"})

    async def ws(self, request):
        ws = web.WebSocketResponse(heartbeat=10, max_msg_size=1 << 20)
        await ws.prepare(request)
        is_engine = request.query.get("role") == "engine" and not self.brain
        is_lab = request.query.get("role") == "lab"
        self.clients.add(ws)
        if is_lab:
            self.labs.add(ws)
        self.joined[ws] = time.monotonic()
        try:
            self.proto[ws] = int(request.query["proto"]) if "proto" in request.query else None
        except ValueError:
            self.proto[ws] = None
        self.next_id += 1
        self.ids[ws] = f"p{self.next_id}"
        self.by_id[self.ids[ws]] = ws
        if is_engine:
            if self.engine is not None and not self.engine.closed:
                log.warning("a second engine connected: it replaces the first (now a plain page)")
            self.engine, self.engine_since, self.engine_state = ws, time.monotonic(), {}
            self.owner = ws
            log.info("engine connected from %s: it drives the strip, other pages are remotes", request.remote)
        elif self.engine is None and not is_lab:  # a lab page never drives the strip by connecting (only by lab_take)
            self.owner = ws
        self._update_fight()
        log.info("page %s connected (%d, protocol %s)", self.ids[ws], len(self.clients), self.proto[ws])
        self.broadcast_status()
        if not is_engine and self.engine is not None and self.engine_state:
            self._send_json(ws, {"type": "engine_state", "full": True, **self.engine_state})
        try:
            async for msg in ws:
                if msg.type == WSMsgType.BINARY:
                    if ws is self.lab:
                        self.lab_seen = time.monotonic()
                        self.lab_frames += 1
                        self.wled.send(msg.data)
                    elif ws is self.owner and not self.brain:
                        if self.lab is None:
                            self.wled.send(msg.data)
                        if ws is self.engine:
                            self.relay_frame(msg.data)
                elif msg.type == WSMsgType.TEXT:
                    self._on_text(ws, msg.data)
        finally:
            self.clients.discard(ws)
            self.labs.discard(ws)
            if self.lab is ws:
                self._lab_release(None, f"the lab tab disconnected (close code {ws.close_code})")
            self.joined.pop(ws, None)
            self.proto.pop(ws, None)
            self.by_id.pop(self.ids.pop(ws, None), None)
            self.stale_warned.discard(ws)
            self.relay_busy.discard(ws)
            if self.engine is ws:
                log.warning("engine disconnected after %.0f s (close code %s); the newest page drives the strip until it is back",
                            time.monotonic() - self.engine_since, ws.close_code)
                self.engine, self.engine_state = None, {}
                self.owner = max((w for w in self.joined if w not in self.labs), key=self.joined.get, default=None)
            elif self.owner is ws:
                self.owner = next((w for w in self.clients if w not in self.labs), None)
            self._update_fight()
            self.broadcast_status()
            log.info("page disconnected (%d)", len(self.clients))
        return ws

    async def status_loop(self):
        while True:
            await asyncio.sleep(1.0)
            if self.clients:
                self.broadcast_status()


def make_app(hub):
    app = web.Application()

    async def root(_req):
        raise web.HTTPFound(BRAIN_PATH if hub.brain else SIM_PATH)

    async def status(_req):
        return web.json_response(hub.status())

    async def engine_state(_req):
        # The merged engine state the remotes see (tests, debugging); 404 while no engine is connected.
        if hub.engine is None:
            return web.json_response({"error": "no engine connected"}, status=404)
        return web.json_response(hub.engine_state)

    async def test_punch(req):
        # Same message a real bag punch produces; for tests and for punching from a phone.
        power = max(1.0, min(100.0, float(req.query.get("power", "60"))))
        hub.broadcast({"type": "punch", "power": power, "accel": round(power / 10, 2), "n": 0, "test": True})
        return web.json_response({"ok": True, "power": power, "clients": len(hub.clients)})

    async def threshold(req):
        # GET reads, POST ?value=10 sets the bag's punch threshold (lost on bag reboot).
        if not hub.bag:
            return web.json_response({"error": "BLE disabled"}, status=409)
        try:
            v = float(req.query["value"]) if req.method == "POST" else None
            return web.json_response({"threshold": round(await hub.bag.threshold(v), 3)})
        except (KeyError, ValueError):
            return web.json_response({"error": "POST needs ?value=<m/s^2>"}, status=400)
        except Exception as e:  # noqa: BLE001
            return web.json_response({"error": str(e)}, status=409)

    music_dir = Path(os.environ.get("SW_MUSIC_DIR") or REPO / "music")
    seg_file = music_dir / "segments.json"  # tracked in git (times only)

    # Loudness follows the picks: after a save, tracks whose section changed are re-measured in the
    # background (music/measure_loudness.py: ffmpeg under nice, one track at a time). Staleness is
    # recomputed from the files each round, so saves that arrive meanwhile coalesce into the next round.
    loud_state = {"task": None, "again": False}

    def _load_measurer():
        import importlib.util
        spec = importlib.util.spec_from_file_location("measure_loudness", REPO / "music" / "measure_loudness.py")
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        return mod

    async def loudness_worker():
        try:
            ml = await asyncio.to_thread(_load_measurer)
            gave_up = set()  # failed this run: not retried until the next save (no hot loop)
            while True:
                loud_state["again"] = False
                segs = ml.read_json(seg_file)
                stale, missing = await asyncio.to_thread(ml.stale_files, music_dir, segs)
                todo = [f for f in stale if f not in gave_up]
                if not todo:
                    if missing:
                        log.info("loudness: %d track(s) have no audio file here, not measured: %s", len(missing), ", ".join(missing))
                    if loud_state["again"]:
                        continue
                    return
                f = todo[0]
                t0 = time.monotonic()
                try:
                    old, new = await asyncio.to_thread(ml.update_entry, music_dir, f, segs.get(f))
                    log.info("loudness: %s re-measured in %.1fs, gain %s -> %+.2f dB (section %s)", f, time.monotonic() - t0,
                             "none" if old is None else f"{old:+.2f}", new, ml.section_of(segs.get(f)))
                except Exception as e:  # noqa: BLE001
                    gave_up.add(f)
                    log.error("loudness: re-measure of %s failed: %s; the old gain (if any) stays until the next save of this track", f, e)
        except Exception:  # noqa: BLE001
            log.exception("loudness worker crashed; loudness.json may be stale until the next save or bridge start")
        finally:
            loud_state["task"] = None

    def kick_loudness():
        # Start the worker, or ask the running one to look again.
        t = loud_state["task"]
        if t is None or t.done():
            loud_state["task"] = asyncio.get_running_loop().create_task(loudness_worker())
        else:
            loud_state["again"] = True

    async def loudness_startup(_app):
        kick_loudness()  # a loudness.json that is stale at start (track missing, section changed)

    app.on_startup.append(loudness_startup)
    app["kick_loudness"] = kick_loudness

    async def music_segments(req):
        # GET: the music sections picked on music.html; POST: replace them (JSON object).
        if req.method == "POST":
            try:
                data = await req.json()
                if not isinstance(data, dict):
                    raise ValueError("expected an object")
                clean = {}
                for name, seg in data.items():
                    start = max(0.0, float(seg.get("start", 0)))
                    end = seg.get("end")
                    entry = {"start": round(start, 2), "end": None if end is None else round(float(end), 2)}
                    if seg.get("suggested") is True:  # automatic pick not reviewed yet
                        entry["suggested"] = True
                    clean[str(Path(name).name)] = entry
            except (ValueError, TypeError, AttributeError, json.JSONDecodeError) as e:
                return web.json_response({"error": str(e)}, status=400)
            tmp = seg_file.with_suffix(".tmp")
            tmp.write_text(json.dumps(clean, indent=1, sort_keys=True))
            tmp.replace(seg_file)
            kick_loudness()
            return web.json_response({"saved": len(clean)})
        try:
            return web.json_response(json.loads(seg_file.read_text()))
        except (OSError, ValueError):
            return web.json_response({})

    cand_file = seg_file.with_name("candidates.json")  # Keep / Skip for music/candidates.tsv (tracked)

    async def music_candidates(req):
        # GET: Yarden's Keep / Skip per candidate track; POST: replace them ({"file.mp3": "keep"|"skip"}).
        if req.method == "POST":
            try:
                data = await req.json()
                if not isinstance(data, dict) or any(v not in ("keep", "skip") for v in data.values()):
                    raise ValueError('expected {"file.mp3": "keep"|"skip"}')
                clean = {str(Path(k).name): v for k, v in data.items()}
            except (ValueError, TypeError, json.JSONDecodeError) as e:
                return web.json_response({"error": str(e)}, status=400)
            tmp = cand_file.with_suffix(".tmp")
            tmp.write_text(json.dumps(clean, indent=1, sort_keys=True))
            tmp.replace(cand_file)
            return web.json_response({"saved": len(clean)})
        try:
            return web.json_response(json.loads(cand_file.read_text()))
        except (OSError, ValueError):
            return web.json_response({})

    sched_file = seg_file.with_name("schedule.json")  # which event day(s) each track plays on (tracked)
    sched_lock = asyncio.Lock()
    durations = {}  # file -> (mtime, seconds or None), from ffprobe

    def _duration(path: Path):
        try:
            mtime = path.stat().st_mtime
        except OSError:
            return None
        hit = durations.get(path.name)
        if hit and hit[0] == mtime:
            return hit[1]
        sec = None
        try:
            out = subprocess.run(["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", str(path)],
                                 capture_output=True, text=True, timeout=10)
            sec = round(float(out.stdout.strip()), 1)
        except (OSError, ValueError, subprocess.SubprocessError) as e:
            log.warning("music schedule: no duration for %s (ffprobe: %s); the tab shows no length for it", path.name, e)
        durations[path.name] = (mtime, sec)
        return sec

    def schedule_view():
        sched = music_schedule.load(sched_file)
        try:
            segs = json.loads(seg_file.read_text())
        except (OSError, ValueError):
            segs = {}
        today = time.strftime("%Y-%m-%d")
        tracks = []
        for n, (f, title) in enumerate(music_schedule.playlist_files(music_dir), 1):
            seg = segs.get(f) if isinstance(segs.get(f), dict) else None
            num = f.split("-", 1)[0]
            # n: the file's own number (there is no 05 in the playlist), else the row number
            tracks.append({"n": int(num) if num.isdigit() else n, "file": f, "title": title, "days": music_schedule.days_of(sched, f),
                           "duration": _duration(music_dir / f if (music_dir / f).exists() else REPO / "music" / f),  # tests: metadata copy, audio in the repo
                           "section": {"start": seg.get("start", 0), "end": seg.get("end")} if seg else None})
        return {"days": sched["days"], "tracks": tracks, "today": today, "today_day": music_schedule.event_day(today, sched["days"])}

    async def music_schedule_route(req):
        # GET: every game track with its event day(s), length and section (?raw=1: the file); POST {"file", "days", "who"}: set one track's days.
        if req.method == "POST":
            try:
                body = await req.json()
                if not isinstance(body, dict):
                    raise music_schedule.ScheduleError("body must be an object")
                who = str(body.get("who") or "?")[:20]
                known = {f for f, _ in music_schedule.playlist_files(music_dir)}
                async with sched_lock:
                    _, old, new = music_schedule.set_track(sched_file, body.get("file"), body.get("days"), known)
            except (ValueError, json.JSONDecodeError) as e:  # ScheduleError is a ValueError
                log.warning("music schedule: refused a change from %s (%s): %s; nothing written", req.remote, str(body)[:200] if "body" in locals() else "?", e)
                return web.json_response({"ok": False, "error": str(e)}, status=400)
            except OSError as e:
                log.exception("music schedule: writing %s failed: %s", sched_file, e)
                return web.json_response({"ok": False, "error": f"write failed: {e}"}, status=500)
            log.info("music schedule: %s (%s) set %s: %s -> %s", who, req.remote, body["file"], ",".join(old), ",".join(new))
            view = await asyncio.to_thread(schedule_view)
            return web.json_response({"ok": True, **view})
        if req.query.get("raw"):  # the file itself (the engine's playlist polls this): {"days", "tracks"}
            return web.json_response(music_schedule.load(sched_file))
        return web.json_response(await asyncio.to_thread(schedule_view))

    picks_lock = asyncio.Lock()

    async def picks(req):  # the page's "Save my picks": write simulator/web/picks.json (+ brain config.yaml values) and commit them locally
        if req.method == "GET":  # status for tests: will a save commit, and into which checkout (test/picks_safety.mjs refuses to save unless safe)
            return web.json_response({"commit": bool(getattr(hub, "picks_commit", True)), "repo": str(REPO.resolve())})
        if req.method != "POST":
            return web.json_response({"error": "GET (status) or POST (save)"}, status=405)
        try:
            payload = await req.json()
            if not isinstance(payload, dict):
                raise ValueError("body must be an object")
        except ValueError as e:
            log.warning("picks: bad request from %s: %s", req.remote, e)
            return web.json_response({"ok": False, "error": f"bad request: {e}"}, status=400)
        async with picks_lock:
            try:
                res = await asyncio.to_thread(picks_store.save, payload, REPO, getattr(hub, "picks_commit", True), str(payload.get("who", "?"))[:20])
            except picks_store.PicksError as e:
                log.warning("picks: refused a save from %s: %s; nothing written", req.remote, e)
                return web.json_response({"ok": False, "error": str(e)}, status=400)
            except Exception as e:  # noqa: BLE001
                log.exception("picks: save failed (%s); the files may be half written, the page keeps its live values", e)
                return web.json_response({"ok": False, "error": f"save failed: {e}"}, status=500)
        return web.json_response(res)

    async def lab_state_route(req):
        # The LED lab's shared settings (lab_state.py): GET [?since=N], PUT|POST {key, value}, {set: {...}} or {patch: {...}} (merge patch).
        st = hub.lab_state
        if st is None:
            return web.json_response({"error": "lab state is off"}, status=404)
        if req.method == "GET":
            since = req.query.get("since")
            try:
                since = int(since) if since is not None else None
            except ValueError:
                return web.json_response({"ok": False, "error": "since must be an integer"}, status=400)
            return web.json_response(st.read(since))
        if req.method not in ("PUT", "POST"):
            return web.json_response({"ok": False, "error": "GET, PUT or POST"}, status=405)
        try:
            body = await req.json()
            if not isinstance(body, dict):
                raise ValueError("body must be an object")
            merge = "patch" in body
            items = body["patch"] if merge else body["set"] if "set" in body else {body["key"]: body.get("value")}
            version, changed = await asyncio.to_thread(st.apply, items, str(body.get("who", req.remote))[:20], merge)
        except (ValueError, KeyError, TypeError, RecursionError) as e:  # LabStateError is a ValueError; RecursionError: a body nested too deep to parse
            log.warning("lab state: refused a write from %s: %s", req.remote, repr(e)[:200])
            return web.json_response({"ok": False, "error": f"bad request: {e!r}"[:300]}, status=400)
        except OSError as e:
            return web.json_response({"ok": False, "error": f"could not save: {e}"}, status=500)
        return web.json_response({"ok": True, "version": version, "changed": changed})

    async def no_cache(request, handler):
        resp = await handler(request)
        if not resp.prepared:
            resp.headers["Cache-Control"] = "no-store"
        return resp

    app.middlewares.append(web.middleware(no_cache))
    app.router.add_get("/", root)
    app.router.add_get("/live/ws", hub.ws)
    app.router.add_get("/live/status", status)
    app.router.add_get("/live/engine", engine_state)
    app.router.add_post("/live/punch", test_punch)
    app.router.add_route("*", "/live/threshold", threshold)
    app.router.add_route("*", "/live/music-segments", music_segments)
    app.router.add_route("*", "/live/music-candidates", music_candidates)
    app.router.add_route("*", "/live/picks", picks)
    app.router.add_route("*", "/live/music-schedule", music_schedule_route)
    app.router.add_route("*", "/lab/state", lab_state_route)
    if hub.brain:
        app.router.add_route("*", "/json/{path:.*}", hub.brain.wled_json)
        app.router.add_route("*", "/json", hub.brain.wled_json)
        app.router.add_route("*", "/brain/{tail:.*}", hub.brain.proxy)

        async def last_frame(req):  # tests: a frame sent to the pages (?seq=N, default the newest)
            b = hub.brain
            want = int(req.query.get("seq", b.seq))
            for seq, tag, rgb in reversed(b.recent):
                if seq == want:
                    return web.json_response({"seq": seq, "source": "brain" if tag == FRAME_BRAIN else "wled",
                                              "realtime": b.realtime(), "rgb": rgb.hex()})
            return web.json_response({"error": f"seq {want} not kept"}, status=404)
        app.router.add_get("/live/frame", last_frame)
    app.router.add_static("/", REPO, show_index=False, follow_symlinks=False)
    return app


async def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--wled", default=os.environ.get("WLED_HOST"),
                    help="real WLED host or IP (default $WLED_HOST; none: no strip, page only)")
    ap.add_argument("--brain", metavar="URL", help="brain mode: brain-rs API, e.g. http://127.0.0.1:8000 or http://<pi>:8000")
    ap.add_argument("--udp-port", type=int, default=WLED_UDP_PORT, help="brain mode: realtime UDP listen port (default %(default)s)")
    ap.add_argument("--layout", metavar="FILE|JSON", help="brain mode: column/strip layout, the brain-rs `wled:` shape (YAML/JSON file, "
                    "e.g. ../../brain-rs/config.yaml, or inline JSON); one UDP listener per controller ip")
    ap.add_argument("--leds", type=int, default=180, help="LED count when WLED is not reachable (default %(default)s)")
    ap.add_argument("--port", type=int, default=8090)
    ap.add_argument("--host", default="127.0.0.1", help="bind address (0.0.0.0 to open it from a phone)")
    ap.add_argument("--brightness", type=float, default=0.7, help="0..1 master scale (WLED ABL still applies)")
    ap.add_argument("--gamma", type=float, default=2.2, help="screen sRGB -> LED duty (1 = raw)")
    ap.add_argument("--state-dir", default=os.environ.get("SW_BRIDGE_STATE_DIR") or f"{os.environ.get('XDG_STATE_HOME') or Path.home() / '.local/state'}/sw-bridge",
                    help="where the bridge keeps its own state (lab-state.json: the LED lab's shared settings); default ~/.local/state/sw-bridge")
    ap.add_argument("--no-picks-commit", action="store_true", help="\"Save my picks\" writes picks.json but does not git commit it (tests)")
    ap.add_argument("--dither", choices=["temporal", "spatial"], default="spatial", help="dim-colour dithering: spatial (fixed per-LED thresholds: no shimmer; default since 6.12) or temporal (sigma-delta over frames)")
    ap.add_argument("--bus-bri", type=int, help="WLED bus brightness to dither for when the controller cannot be asked (tests with a fake WLED: 37 = the home strip)")
    ap.add_argument("--no-ble", action="store_true", help="do not connect to the punching bag")
    ap.add_argument("--threshold", type=float, default=2.0, help="bag punch threshold, m/s^2 (brain-rs config.yaml)")
    ap.add_argument("--alpha", type=float, default=0.8, help="bag EMA alpha (brain-rs config.yaml)")
    a = ap.parse_args()
    if a.wled in ("", "none"):
        a.wled = None
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(message)s", datefmt="%H:%M:%S")

    layout = None
    if a.layout:
        if not a.brain:
            ap.error("--layout needs --brain")
        try:
            layout = Layout.load(a.layout, a.udp_port)
        except (LayoutError, OSError, KeyError, TypeError, ValueError) as e:
            ap.error(f"--layout: {e!r}")
        if a.wled:
            ap.error("--layout with --wled: give a controller a `forward` host instead")
    wled = Wled(a.wled, a.brightness, a.gamma, leds=a.leds, dither_mode=a.dither)
    log.info("WLED %s: %s dither, brightness %.2f, gamma %.1f", a.wled or "(none)", a.dither, a.brightness, a.gamma)
    wled.probe()
    if a.bus_bri is not None and wled.bri == 255:  # the fake WLED of a test does not answer /json: dither as for the real strip
        wled.bri = max(1, min(255, a.bus_bri))
    brain_mode = bool(a.brain)
    # Brain mode: the brain is the bag's BLE central (one central only).
    if layout:
        for w in layout.warnings:
            log.warning("%s", w)
    hub = Hub(wled, None if (a.no_ble or brain_mode) else (a.threshold, a.alpha), a.brain, layout)
    hub.picks_commit = not a.no_picks_commit
    hub.lab_state = lab_state.LabState(Path(a.state_dir) / "lab-state.json")
    loop = asyncio.get_running_loop()
    tasks = []
    if hub.brain:
        hub.brain.session = aiohttp.ClientSession()
        if layout:
            for c in layout.controllers:
                try:
                    await loop.create_datagram_endpoint(lambda c=c: UdpIn(hub.brain, c), local_addr=c.bind)
                except OSError as e:
                    sys.exit(f"cannot listen on UDP {c.bind[0]}:{c.bind[1]} for controller {c.ip}: {e}. On macOS add a loopback "
                             f"alias first: sudo ifconfig lo0 alias {c.bind[0]} up")
                log.info("controller %s: UDP %s:%d, strips %s", c.ip, c.bind[0], c.bind[1],
                         [(s.column, s.leds, "rev" if s.reverse else "up") for s in c.strips])
        else:
            await loop.create_datagram_endpoint(lambda: UdpIn(hub.brain), local_addr=(a.host, a.udp_port))
        tasks += [asyncio.create_task(hub.brain.live_view()), asyncio.create_task(hub.brain.poll())]
    runner = web.AppRunner(make_app(hub), access_log=None)
    await runner.setup()
    await web.TCPSite(runner, a.host, a.port, shutdown_timeout=2).start()
    if layout:  # the brain also calls /json on each controller's ip (same HTTP port as the bridge)
        extra = {c.http_host for c in layout.controllers} - {a.host, "0.0.0.0"} if a.host != "0.0.0.0" else set()
        for h in sorted(extra):
            try:
                await web.TCPSite(runner, h, a.port, shutdown_timeout=2).start()
            except OSError as e:
                log.warning("HTTP on %s:%d unavailable (%s): the brain's /json calls to that controller will fail", h, a.port, e)
    if hub.brain:
        log.info("brain mode: brain %s; point its wled.controllers at <this host>:%d (UDP %d on %s); strip %s",
                 a.brain, a.port, a.udp_port, a.host, a.wled or "none")
    log.info("simulator: http://localhost:%d/  (WLED %s, BLE %s)", a.port, a.wled or "none",
             "brain" if brain_mode else "off" if a.no_ble else "on")

    tasks.append(asyncio.create_task(hub.status_loop()))
    tasks.append(asyncio.create_task(hub.lab_loop()))
    if hub.bag:
        tasks.append(asyncio.create_task(hub.bag.run()))
    stop = asyncio.Event()
    for sig in (signal.SIGINT, signal.SIGTERM):
        loop.add_signal_handler(sig, stop.set)
    await stop.wait()
    log.info("stopping")
    if hub.bag:
        await hub.bag.shutdown()
    for t in tasks:
        t.cancel()
    if hub.brain:
        await hub.brain.session.close()
    else:
        wled.release()  # brain mode: the brain owns the strip; WLED times out on its own
    await runner.cleanup()


if __name__ == "__main__":
    asyncio.run(main())
