#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.9"
# ///
"""Play one whole game against a running brain over its HTTP API and check the arena loop:

    OFF -> STANDBY -> presence -> SHOUT (shouts fill the bar) -> FIGHT (punches) -> COOLDOWN -> SHOUT
        -> player leaves -> STANDBY

    uv run deploy/game_smoke.py [--brain http://127.0.0.1:8000] [--bridge http://127.0.0.1:8090]
    uv run deploy/game_smoke.py --brain http://127.0.0.1:18731 --fake-wled 127.0.0.29:18732

No hardware needed: presence, shouts and punches are posted through the API (the same events
the mic, the bag and the sensors publish). The fight, cooldown and inactivity timers are
shortened through the live arena tuning (POST /api/arena/tuning) and set back to their values
from before the run at the end (never saved). Realtime frames are checked when a strip view is
given: --bridge (simulator/live/bridge.py in brain mode) or --fake-wled HOST:PORT, a minimal WLED
this script serves itself (HTTP on HOST:PORT, UDP realtime on HOST:21324; point the brain's
`wled.controllers` at `{ip: "HOST:PORT"}`). SHOUT, FIGHT and COOLDOWN (the brain-drawn fade)
stream realtime frames; STANDBY and OFF do not (WLED's own effect). Exit code 1 on any failure.
Do not run it against a brain that people are playing with: it takes over the arena.
"""
import argparse
import json
import socket
import sys
import threading
import time
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

# Old state names some brains or clients still use, mapped to today's (core/state_machine.rs).
ALIASES = {"Suspended": "Off", "Idle": "Standby", "Warming": "Shout"}
TIMERS = ("fight_duration_sec", "cooldown_duration_sec", "fight_inactivity_timeout_sec")


def call(url, body=None, timeout=5):
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(url, data, {"content-type": "application/json"} if data else {})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.load(r)


def ok_data(resp, what):
    if not resp.get("success", False):
        raise RuntimeError(f"{what}: {resp.get('error') or resp}")
    return resp.get("data")


class FakeWled:
    """A minimal WLED: /json/info|state|effects|palettes|cfg over HTTP, UDP realtime packets counted."""

    def __init__(self, host, port, leds=180):
        self.host, self.port, self.leds = host, port, leds
        self.packets = []  # arrival times (monotonic)
        self.posts = []  # /json/state bodies the brain posted
        self.lock = threading.Lock()
        fake = self

        class H(BaseHTTPRequestHandler):
            def log_message(self, *a):
                pass

            def reply(self, obj):
                body = json.dumps(obj).encode()
                self.send_response(200)
                self.send_header("content-type", "application/json")
                self.send_header("content-length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def do_GET(self):
                p = self.path.split("?")[0].rstrip("/")
                if p == "/json/info":
                    live = fake.rate(2.5) > 0
                    self.reply({"ver": "0.15.0", "name": "fake-wled", "mac": "02005e000029", "leds": {"count": fake.leds},
                                "live": live, "lm": "UDP" if live else ""})
                elif p in ("/json/effects", "/json/palettes", "/json/eff", "/json/pal"):
                    self.reply([])
                elif p == "/json/cfg":
                    self.reply({"hw": {"led": {"ins": [{"start": 0, "len": fake.leds, "pin": [16], "rev": False}]}}})
                else:
                    self.reply(fake.posts[-1] if fake.posts else {"on": True, "bri": 128})

            def do_POST(self):
                n = int(self.headers.get("content-length") or 0)
                raw = self.rfile.read(n) if n else b""
                try:
                    fake.posts.append(json.loads(raw or b"{}"))
                except ValueError:
                    pass
                self.reply({"success": True})

        self.http = ThreadingHTTPServer((host, port), H)
        self.udp = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        self.udp.bind((host, 21324))
        self.udp.settimeout(0.5)
        self.stop = False
        threading.Thread(target=self.http.serve_forever, daemon=True).start()
        threading.Thread(target=self.recv, daemon=True).start()

    def recv(self):
        while not self.stop:
            try:
                self.udp.recvfrom(65535)
            except socket.timeout:
                continue
            except OSError:
                return
            with self.lock:
                self.packets.append(time.monotonic())
                self.packets = self.packets[-2000:]

    def rate(self, window=1.0):
        now = time.monotonic()
        with self.lock:
            return sum(1 for t in self.packets if now - t <= window) / window

    def close(self):
        self.stop = True
        self.http.shutdown()
        self.udp.close()


class Game:
    def __init__(self, brain, bridge, fake):
        self.b, self.bridge, self.fake = brain.rstrip("/"), (bridge.rstrip("/") if bridge else None), fake
        self.t0 = time.time()
        self.failures = []

    def state(self):
        return ok_data(call(self.b + "/api/state"), "GET /api/state")

    def current(self):
        s = self.state()["arena"]["current_state"]
        return ALIASES.get(s, s)

    def realtime(self):
        """(streaming, frames per second) from the strip view, or None without one."""
        if self.fake:
            fps = self.fake.rate(1.0)
            return fps > 0, fps
        if self.bridge:
            b = call(self.bridge + "/live/status")["brain"]
            return bool(b.get("realtime")), b.get("udp_fps", 0)
        return None

    def note(self, msg):
        print(f"[{time.time() - self.t0:6.1f}s] {msg}", flush=True)

    def check(self, ok, msg):
        self.note(("ok   " if ok else "FAIL ") + msg)
        if not ok:
            self.failures.append(msg)
        return ok

    def wait_state(self, want, timeout, poke=None, every=0.3):
        end = time.time() + timeout
        while time.time() < end:
            if self.current() == want:
                return True
            if poke:
                poke()
            time.sleep(every)
        return self.current() == want

    def expect_stream(self, label, on):
        if not (self.bridge or self.fake):
            self.note(f"SKIP {label}: realtime frames NOT checked (no --bridge or --fake-wled)")
            return
        time.sleep(1.5)
        rt = self.realtime()
        if on:
            self.check(bool(rt and rt[0] and rt[1] > 10), f"{label} streams realtime frames ({rt})")
        else:
            self.check(bool(rt is not None and not rt[0]), f"{label} sends no realtime frames ({rt})")

    def tuning(self, body=None):
        url = self.b + "/api/arena/tuning"
        return ok_data(call(url, body) if body is not None else call(url), "arena tuning")


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--brain", default="http://127.0.0.1:8000")
    ap.add_argument("--bridge", help="simulator bridge URL (brain mode) to check realtime frames")
    ap.add_argument("--fake-wled", metavar="HOST:PORT", help="serve a fake WLED here and check realtime frames on HOST:21324")
    ap.add_argument("--fight", type=int, default=14, help="fight_duration_sec for the run (the brain's minimum is 10)")
    ap.add_argument("--cooldown", type=int, default=6, help="cooldown_duration_sec for the run")
    a = ap.parse_args()
    fake = None
    if a.fake_wled:
        host, _, port = a.fake_wled.rpartition(":")
        fake = FakeWled(host, int(port))
    g = Game(a.brain, a.bridge, fake)
    if not (fake or a.bridge):
        print("WARNING: no --bridge or --fake-wled: the realtime frame checks are SKIPPED, only the game flow is checked",
              file=sys.stderr, flush=True)

    before = g.tuning()["values"]
    saved = {k: before[k] for k in TIMERS if k in before}
    missing = [k for k in TIMERS if k not in before]
    if missing:
        print(f"FAILED: the brain's arena tuning has no {missing} (GET /api/arena/tuning)")
        return 1
    start_state = g.current()
    g.note(f"brain in {start_state}; timers {saved}")
    try:
        quick = {"fight_duration_sec": a.fight, "cooldown_duration_sec": a.cooldown, "fight_inactivity_timeout_sec": 60}
        now = g.tuning(quick)["values"]
        g.check(all(now[k] == v for k, v in quick.items()), f"short timers applied ({ {k: now[k] for k in quick} })")

        call(g.b + "/api/arena/suspend", {})
        g.check(g.wait_state("Off", 5), "start from OFF")
        g.expect_stream("OFF", False)
        ok_data(call(g.b + "/api/arena/state", {"state": "Standby"}), "POST /api/arena/state Standby")
        g.check(g.wait_state("Standby", 5), "OFF -> STANDBY (manual state)")

        g.note("someone enters the arena")
        call(g.b + "/api/arena/presence", {"detected": True})
        g.check(g.wait_state("Shout", 8), "presence -> SHOUT")
        g.expect_stream("SHOUT", True)

        g.note("shouting until the bar is full")

        def shout():
            call(g.b + "/api/arena/shout", {"intensity": 1.0})

        g.check(g.wait_state("Fight", 90, poke=shout, every=0.35), "shouts fill the bar -> FIGHT")
        g.expect_stream("FIGHT", True)

        stats0 = g.state().get("statistics", {})
        g.note("punching")
        for p in (25, 55, 90, 40, 75, 95):
            call(g.b + "/api/arena/punch", {"power": p})
            time.sleep(0.5)
        stats1 = g.state().get("statistics", {})
        g.check(g.current() == "Fight", "still FIGHT after the punches")
        bp, ap_ = stats0.get("current_session_punches"), stats1.get("current_session_punches")
        if bp is not None and ap_ is not None:
            g.check(ap_ - bp >= 6, f"the brain counted the punches ({bp} -> {ap_})")
            g.check(stats1.get("current_session_max_power") == 95, f"session max power 95 ({stats1.get('current_session_max_power')})")
        else:
            g.check(False, f"statistics.current_session_punches in /api/state (keys: {sorted(stats1)})")

        g.check(g.wait_state("Cooldown", a.fight + 10), f"fight ends after {a.fight}s -> COOLDOWN")
        g.expect_stream("COOLDOWN (brain-drawn fade)", True)
        g.check(g.wait_state("Shout", a.cooldown + 10), f"cooldown ends after {a.cooldown}s -> SHOUT (player still there)")
        g.note("player leaves")
        n0 = len(fake.posts) if fake else 0
        call(g.b + "/api/arena/presence", {"detected": False})
        g.check(g.wait_state("Standby", 8), "presence lost -> STANDBY")
        g.expect_stream("STANDBY", False)
        if fake:
            new = fake.posts[n0:]
            g.check(any(p.get("seg") or p.get("on") is not None for p in new),
                    f"STANDBY sets WLED's own effect over /json/state ({len(new)} new posts)")
    finally:
        try:
            back = g.tuning(saved)["values"]
            g.check(all(back[k] == v for k, v in saved.items()), f"timers restored ({ {k: back[k] for k in saved} })")
            if start_state == "Off":
                call(g.b + "/api/arena/suspend", {})
                g.note("brain back to OFF")
        finally:
            if fake:
                fake.close()

    print("\nPASS" if not g.failures else f"\nFAILED ({len(g.failures)}): " + "; ".join(g.failures))
    return 1 if g.failures else 0


sys.exit(main())
