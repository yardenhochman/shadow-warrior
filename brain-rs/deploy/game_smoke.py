#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.9"
# ///
"""Play one whole game against a running brain over its HTTP API and check the arena loop:

    presence -> WARMING (shouts fill the energy bar) -> FIGHT (punches) -> COOLDOWN -> IDLE

    uv run deploy/game_smoke.py [--brain http://127.0.0.1:8000] [--bridge http://127.0.0.1:8090]

No hardware needed: presence, shouts and punches are posted through the API (the same events
the mic, the bag and the sensors publish). Timers are shortened for the run and restored at the
end. With --bridge (simulator/live/bridge.py in brain mode) it also checks that the brain streams
UDP realtime frames in WARMING and FIGHT and not in IDLE/COOLDOWN. Exit code 1 on any failure.
Do not run it against a brain that people are playing with: it takes over the arena.
"""
import argparse
import json
import sys
import time
import urllib.request


def call(url, body=None, timeout=5):
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(url, data, {"content-type": "application/json"} if data else {})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.load(r)


class Game:
    def __init__(self, brain, bridge):
        self.b, self.bridge = brain.rstrip("/"), (bridge.rstrip("/") if bridge else None)
        self.t0 = time.time()
        self.failures = []
        self.log = []

    def state(self):
        return call(self.b + "/api/state")["data"]

    def current(self):
        return self.state()["arena"]["current_state"]

    def realtime(self):
        if not self.bridge:
            return None
        b = call(self.bridge + "/live/status")["brain"]
        return bool(b.get("realtime")), b.get("udp_fps", 0)

    def note(self, msg):
        line = f"[{time.time() - self.t0:6.1f}s] {msg}"
        print(line, flush=True)
        self.log.append(line)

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


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--brain", default="http://127.0.0.1:8000")
    ap.add_argument("--bridge", help="simulator bridge URL (brain mode) to check realtime frames")
    ap.add_argument("--fight", type=int, default=14, help="fight_duration_sec for the run")
    ap.add_argument("--cooldown", type=int, default=6, help="cooldown_duration_sec for the run")
    a = ap.parse_args()
    g = Game(a.brain, a.bridge)

    cfg = call(g.b + "/api/arena/config")["data"]
    quick = dict(cfg, fight_duration_sec=a.fight, fight_inactivity_timeout_sec=60,
                 cooldown_duration_sec=a.cooldown, warming_timeout_sec=60)
    try:
        call(g.b + "/api/arena/config", quick)
        call(g.b + "/api/arena/suspend", {})
        g.check(g.wait_state("Suspended", 5), "start from SUSPENDED")

        g.note("someone enters the arena")
        call(g.b + "/api/arena/presence", {"detected": True})
        g.check(g.wait_state("Warming", 8), "presence -> WARMING")
        if g.bridge:
            time.sleep(1.5)
            rt = g.realtime()
            g.check(rt and rt[0] and rt[1] > 10, f"WARMING streams realtime frames ({rt})")

        g.note("shouting until the energy bar is full")
        last = {"e": 0.0}

        def shout():
            call(g.b + "/api/arena/shout", {"intensity": 1.0})
            last["e"] = g.state()["arena"].get("energy", last["e"]) or last["e"]

        g.check(g.wait_state("Fight", 90, poke=shout, every=0.35), "shouts fill the bar -> FIGHT")
        if g.bridge:
            time.sleep(1.5)
            rt = g.realtime()
            g.check(rt and rt[0] and rt[1] > 10, f"FIGHT streams realtime frames ({rt})")

        before = g.state().get("statistics", {})
        g.note("punching")
        for p in (25, 55, 90, 40, 75, 95):
            call(g.b + "/api/arena/punch", {"power": p})
            time.sleep(0.5)
        after = g.state().get("statistics", {})
        g.check(g.current() == "Fight", "still FIGHT after the punches")
        bp, ap_ = before.get("total_punches", before.get("punches")), after.get("total_punches", after.get("punches"))
        if bp is not None and ap_ is not None:
            g.check(ap_ - bp >= 6, f"the brain counted the punches ({bp} -> {ap_})")
        else:
            g.note(f"(no punch counter found in statistics: {sorted(after)[:6]})")

        g.check(g.wait_state("Cooldown", a.fight + 10), f"fight ends after {a.fight}s -> COOLDOWN")
        if g.bridge:
            time.sleep(1.5)
            rt = g.realtime()
            g.check(rt is not None and not rt[0], f"COOLDOWN stops realtime frames ({rt})")
        g.check(g.wait_state("Idle", a.cooldown + 10), f"cooldown ends after {a.cooldown}s -> IDLE")
        g.note("player leaves")
        call(g.b + "/api/arena/presence", {"detected": False})
        g.check(g.wait_state("Suspended", 8), "presence lost -> SUSPENDED")
    finally:
        call(g.b + "/api/arena/config", cfg)
        g.note("timers restored")

    print("\nPASS" if not g.failures else f"\nFAILED ({len(g.failures)}): " + "; ".join(g.failures))
    return 1 if g.failures else 0


sys.exit(main())
