#!/usr/bin/env python3
# /// script
# requires-python = ">=3.10"
# dependencies = ["aiohttp>=3.9", "bleak>=1.1.0", "pyyaml>=6"]
# ///
"""Hardware-free test of the bridge's dithering (Wled.dither): `uv run simulator/live/test_dither.py`.

WLED scales realtime bytes to LED duty as (byte * (bri + 1)) >> 8. With master brightness 128 the
IDLE red breath has only a handful of duty levels; the bridge must reproduce the exact duty on
average over time and across the strip, so a slow breath shows no stairs.
"""
import math
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from bridge import LIT_FLOOR, SPATIAL_SNAP, Wled, wled_bus_bri  # noqa: E402

LEDS = 180


def strip(bri, mode="temporal"):
    w = Wled(None, 0.7, 2.2, leds=LEDS, dither_mode=mode)
    w.bri = bri
    return w


def wled_duty(byte, bri):
    return (byte * (bri + 1)) >> 8


def breath_b(t):
    """Screen blue of the IDLE breath (simulator/web/js/wled.js renderBrainWled), raised cosine."""
    fade = 90 / 255 + (1 - 90 / 255) * (0.5 - 0.5 * math.cos(2 * math.pi * t / 6.5536))
    return round(255 * ((255 / 255 * 160 / 255 * fade) ** 1.8 * 110 / 255) ** (1 / 2.2))


class Dither(unittest.TestCase):
    def test_mean_duty_exact(self):
        """A constant dim colour: per-frame strip mean and per-LED 30-frame mean match the exact duty."""
        for bri in (128, 255, 60):
            w = strip(bri)
            for v in (40, 61, 99, 119, 200):
                want = w.duty[v] * (bri + 1) / 256
                if want < 1:
                    continue
                frames = [[wled_duty(b, bri) for b in w.dither(bytes([v]) * LEDS * 3)] for _ in range(30)]
                for f in frames:
                    self.assertAlmostEqual(sum(f) / len(f), want, delta=0.03, msg=f"bri {bri} v {v}: strip mean")
                for i in (0, 1, 271, 539):
                    led = sum(f[i] for f in frames) / 30
                    self.assertAlmostEqual(led, want, delta=1 / 30 + 1e-9, msg=f"bri {bri} v {v}: LED {i} mean")
                for f in frames:  # never more than one level from the target
                    self.assertTrue(all(math.floor(want) <= d <= math.ceil(want) for d in f))

    def test_breath_has_no_stairs(self):
        """The IDLE breath at 60 Hz (frames + half-frame resends), bri 128: the strip-mean blue duty moves
        smoothly (no step above 6 % per frame: what is left is one step of the page's 8-bit blue at the floor, ~5 %), where plain
        rounding jumps a whole level (25-50 %)."""
        w = strip(128)
        means, prev, worst_round = [], None, 0
        for k in range(int(6.5536 * 60)):
            v = breath_b(k / 60)
            f = w.dither(bytes([0, 0, v]) * LEDS)
            means.append(sum(wled_duty(f[i * 3 + 2], 128) for i in range(LEDS)) / LEDS)
            r = wled_duty(round(w.duty[v]), 128)
            if prev is not None and r != prev:
                worst_round = max(worst_round, abs(r - prev) / min(r, prev))
            prev = r
        steps = [abs(b - a) / min(a, b) for a, b in zip(means, means[1:])]
        self.assertLess(max(steps), 0.06, f"largest strip-mean step {100 * max(steps):.1f} %")
        self.assertGreaterEqual(worst_round, 0.25, "plain rounding should show the stairs this test guards against")
        self.assertGreater(min(means), 1.5)  # never dark

    def test_dark_stays_dark(self):
        w = strip(128)
        for _ in range(10):
            self.assertEqual(w.dither(bytes(LEDS * 3)), bytes(LEDS * 3))
            self.assertEqual(set(w.dither(bytes([10]) * LEDS * 3)), {0})  # below one duty level: rounded, no sparkle

    def test_bus_brightness_follows_gamma_corrected_bri(self):
        """The home WLED (5.12): bri 128, light.gc {bri: 1, val: 2.8} -> 37 on the bus (WS2812FX::setBrightness gamma8)."""
        self.assertEqual(wled_bus_bri(128, {"bri": 1, "col": 1, "val": 2.8}), 37)
        self.assertEqual(wled_bus_bri(128, {"bri": 0, "val": 2.8}), 128)
        self.assertEqual(wled_bus_bri(255, {"bri": 1, "val": 2.8}), 255)

    def test_a_fading_bar_has_no_holes(self):
        """Yarden 5.12: during the SHOUT fade the strip showed black LEDs between lit ones where the page shows a dim
        glow. A dim flame texture (a wave over 0.6..1 of a fading peak) at the home bus brightness 37: every LED lit on the
        page (>= LIT_FLOOR) stays lit on the strip in every frame, and the page's dark LEDs stay dark."""
        w = strip(37)
        for k in range(60):
            peak = 120 * (1 - k / 60)  # the fade: 120 -> 2
            px = [round(peak * (0.6 + 0.4 * math.sin(i * 0.55 + k))) for i in range(LEDS)]
            frame = bytes(c for v in px for c in (v, v // 3, 0))  # a dim orange flame
            for _ in range(2):  # the frame and its half-frame re-send
                out = w.dither(frame)
                for i, v in enumerate(px):
                    d = max(wled_duty(out[i * 3 + c], 37) for c in range(3))
                    if v >= LIT_FLOOR:
                        self.assertGreaterEqual(d, 1, f"frame {k}: LED {i} (page {v}) is a hole on the strip")
                    elif v < LIT_FLOOR and w.duty[v] * 38 / 256 < 0.5:
                        self.assertEqual(d, 0, f"frame {k}: LED {i} (page {v}) must stay dark")

    def test_spatial_is_the_default_and_holds_still(self):
        """6.12: the bridge dithers spatially by default (the live sw-bridge-8091 unit passes no --dither). A steady dim colour
        shows the same bytes on every frame (no 30-60 Hz shimmer); the strip mean is the exact duty and no LED is more than one
        level off it; dark stays dark and a page-lit LED is never a hole, as with the temporal dither."""
        self.assertEqual(Wled(None, 0.7, 2.2, leds=LEDS).dither_mode, "spatial")
        for bri in (37, 128):
            w = strip(bri, "spatial")
            for v in (61, 99, 119, 200):
                want = w.duty[v] * (bri + 1) / 256
                if want < 1:
                    continue
                frames = [w.dither(bytes([v]) * LEDS * 3) for _ in range(10)]
                self.assertEqual(len(set(frames)), 1, f"bri {bri} v {v}: a steady colour changes from frame to frame")
                d = [wled_duty(b, bri) for b in frames[0]]
                near = abs(want - round(want)) < SPATIAL_SNAP  # held on that level (SPATIAL_SNAP)
                self.assertAlmostEqual(sum(d) / len(d), round(want) if near else want, delta=0.03, msg=f"bri {bri} v {v}: strip mean")
                self.assertTrue(all(math.floor(want) <= x <= math.ceil(want) for x in d))
        w = strip(37, "spatial")
        self.assertEqual(set(w.dither(bytes([10]) * LEDS * 3)), {0})
        lit = w.dither(bytes([LIT_FLOOR, 0, 0]) * LEDS)
        self.assertTrue(all(wled_duty(lit[i * 3], 37) >= 1 for i in range(LEDS)), "a page-lit LED is a hole")

    def test_spatial_uniform_near_a_level(self):
        """6.12 (the STANDBY breath read as lines crawling along the strip): a uniform colour within SPATIAL_SNAP of a whole
        duty level shows that level on every LED; further off it, the grain is still there."""
        w = strip(37, "spatial")
        for v in range(60, 256):
            u = w.duty[v] * 38 / 256
            levels = {wled_duty(b, 37) for b in w.dither(bytes([0, v, 0]) * LEDS)[1::3]}
            if abs(u - round(u)) < SPATIAL_SNAP:
                self.assertEqual(levels, {round(u)}, f"v {v} (level {u:.3f}): not uniform")
            elif abs(u - round(u)) > 0.15:
                self.assertEqual(len(levels), 2, f"v {v} (level {u:.3f}): the grain is gone")

    def test_full_white(self):
        for bri in (128, 255):
            out = strip(bri).dither(bytes([255]) * 30)
            self.assertTrue(all(b <= 255 for b in out))
            want = 255 * 0.7 * (bri + 1) / 256
            self.assertTrue(all(math.floor(want) <= wled_duty(b, bri) <= math.ceil(want) for b in out))


if __name__ == "__main__":
    unittest.main()
