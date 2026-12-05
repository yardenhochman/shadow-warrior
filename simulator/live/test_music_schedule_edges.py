#!/usr/bin/env python3
# /// script
# requires-python = ">=3.10"
# dependencies = ["aiohttp>=3.9", "bleak>=1.1.0", "pyyaml>=6"]
# ///
"""Music day schedule edge cases (verifier, 5.12): `uv run simulator/live/test_music_schedule_edges.py` (needs ffmpeg).

 - Parity: every case in simulator/web/test/schedule_parity.json through music_schedule.load + on_air; the same file
   drives simulator/web/test/schedule_parity.mjs and brain-rs src/schedule_parity_tests.rs, so the three readers agree
   on each date's list. A case's known_bug["py"] expects this reader to disagree (and fails once it agrees).
 - A malformed schedule.json (wrong JSON types) must not break the bridge: GET answers 200 with every track on every day,
   and a POST over it rewrites it cleanly (what every reader saw plus the change; refused without a readable day).
 - Two phones saving at once (many concurrent POSTs on different tracks) lose no change and leave no temp file.
 - A unicode playlist file name can be set, is written escaped, and reads back the same.
 - Midnight: the event day switches exactly at 11.12 00:00 and stays day 2 after 12.12.
Env: SW_TEST_WLED = the fake WLED address of the test bridge (default 127.0.0.4), so parallel runs do not collide.
A bug this still misses: the bridge's own idea of "today" (time.strftime) is not injectable, so its today_day is only
checked for being one of the days.
"""
import concurrent.futures as cf
import json
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import unittest
import urllib.error
import urllib.request
from pathlib import Path

HERE = Path(__file__).resolve().parent
REPO = HERE.parents[1]
sys.path.insert(0, str(HERE))
import music_schedule as ms  # noqa: E402

D1, D2 = "2026-12-09", "2026-12-11"
CASES = json.loads((REPO / "simulator/web/test/schedule_parity.json").read_text())["cases"]


def run_case(c):
    """This reader's on-air list per date, or the exception it raised."""
    with tempfile.TemporaryDirectory() as t:
        p = Path(t) / "schedule.json"
        p.write_text(c["text"], encoding="utf-8")
        try:
            s = ms.load(p)
            return {d: ms.on_air(c["files"], s, d) for d in c["expect"]}
        except Exception as e:  # noqa: BLE001 - a crash is a result here
            return f"{type(e).__name__}: {e}"


class Parity(unittest.TestCase):
    def test_shared_cases(self):
        for c in CASES:
            with self.subTest(c["name"]):
                got = run_case(c)
                bug = (c.get("known_bug") or {}).get("py")
                if bug:
                    self.assertNotEqual(got, c["expect"], f"known bug fixed? remove known_bug.py ({bug})")
                else:
                    self.assertEqual(got, c["expect"])


class Midnight(unittest.TestCase):
    def test_event_day_switches_at_midnight(self):
        days = [D1, D2]
        self.assertEqual(ms.event_day("2026-12-10", days), D1, "Thursday 23:59 is still day 1")
        self.assertEqual(ms.event_day("2026-12-11", days), D2, "Friday 00:00 is day 2")
        self.assertEqual(ms.event_day("2026-12-12", days), D2, "after the event: the last day")
        self.assertEqual(ms.event_day("2026-12-08", days), D1, "before the event: the first day")


def free_port():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def call(url, body=None, timeout=20):
    req = urllib.request.Request(url, data=None if body is None else json.dumps(body).encode(), method="GET" if body is None else "POST",
                                 headers={"Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return r.status, json.loads(r.read())
    except urllib.error.HTTPError as e:
        raw = e.read()
        try:
            return e.code, json.loads(raw)
        except ValueError:
            return e.code, raw.decode(errors="replace")[:200]


UNI = "שיר-café.mp3"
NAMES = [f"{i:02d}.mp3" for i in range(12)] + [UNI]


class Bridge(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.mkdtemp(prefix="sw-sched-edges-")
        d = cls.dir = Path(cls.tmp) / "music"
        d.mkdir()
        subprocess.run(["ffmpeg", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "sine=f=440:d=2", str(d / "00.mp3")], check=True)
        for n in NAMES[1:]:
            shutil.copy(d / "00.mp3", d / n)
        (d / "playlist.tsv").write_text("# id\tfile\ttitle\n" + "".join(f"X{i}\t{n}\tArtist - {n}\n" for i, n in enumerate(NAMES)), encoding="utf-8")
        (d / "segments.json").write_text("{}")
        (d / "loudness.json").write_text("{}")
        cls.good = ms.dump(ms.parse({"days": [D1, D2], "tracks": {}}))
        (d / "schedule.json").write_text(cls.good)
        cls.port = free_port()
        cls.log = open(Path(cls.tmp) / "bridge.log", "w+")
        env = {**os.environ, "SW_MUSIC_DIR": str(d), "WLED_HOST": "", "SW_ENGINE_PICKS": "0"}
        env.pop("DISPLAY", None)
        env.pop("WAYLAND_DISPLAY", None)
        cls.proc = subprocess.Popen(["uv", "run", "-q", str(HERE / "bridge.py"), "--no-ble", "--no-picks-commit", "--port", str(cls.port),
                                     "--host", "127.0.0.1", "--wled", os.environ.get("SW_TEST_WLED", "127.0.0.4")], env=env, stdout=cls.log, stderr=subprocess.STDOUT)
        cls.base = f"http://127.0.0.1:{cls.port}"
        for _ in range(150):
            try:
                urllib.request.urlopen(cls.base + "/live/status", timeout=1)
                break
            except OSError:
                time.sleep(0.2)
        else:
            raise RuntimeError("bridge did not start")

    @classmethod
    def tearDownClass(cls):
        cls.proc.terminate()
        cls.proc.wait(10)
        cls.log.close()
        shutil.rmtree(cls.tmp, ignore_errors=True)

    def setUp(self):
        (self.dir / "schedule.json").write_text(self.good)

    def sched(self):
        return json.loads((self.dir / "schedule.json").read_text())

    def test_concurrent_saves_from_two_phones_lose_nothing(self):
        # Two phones each switch six songs to one day at the same moment: every change lands.
        jobs = [(n, [D1] if i % 2 else [D2], f"phone{i % 2}") for i, n in enumerate(NAMES[:12])]
        with cf.ThreadPoolExecutor(12) as ex:
            res = list(ex.map(lambda j: call(self.base + "/live/music-schedule", {"file": j[0], "days": j[1], "who": j[2]}), jobs))
        self.assertTrue(all(s == 200 and r["ok"] for s, r in res), res)
        self.assertEqual(self.sched()["tracks"], {n: d for n, d, _ in jobs})
        self.assertEqual(sorted(p.name for p in self.dir.iterdir() if p.suffix == ".tmp"), [], "no temp file left")
        s, view = call(self.base + "/live/music-schedule")
        self.assertEqual({t["file"]: t["days"] for t in view["tracks"]}[NAMES[1]], [D1])

    def test_same_song_toggled_by_both_phones_ends_on_the_last_write(self):
        for days in ([D1], [D2], [D1, D2], [D2]):
            self.assertEqual(call(self.base + "/live/music-schedule", {"file": NAMES[0], "days": days, "who": "p"})[0], 200)
        self.assertEqual(self.sched()["tracks"], {NAMES[0]: [D2]})

    def test_unicode_file_name(self):
        s, r = call(self.base + "/live/music-schedule", {"file": UNI, "days": [D2], "who": "טלפון"})
        self.assertEqual((s, r.get("ok")), (200, True), r)
        text = (self.dir / "schedule.json").read_text()
        self.assertTrue(text.isascii(), "written escaped (one ASCII line per track)")
        self.assertEqual(self.sched()["tracks"], {UNI: [D2]})
        self.assertEqual(ms.on_air(NAMES, ms.load(self.dir / "schedule.json"), D1), [n for n in NAMES if n != UNI])
        s, raw = call(self.base + "/live/music-schedule?raw=1")
        self.assertEqual(raw["tracks"], {UNI: [D2]})
        # The NFD spelling of the same name (a macOS copy) is another file: refused, not silently written.
        import unicodedata
        nfd = unicodedata.normalize("NFD", UNI)
        self.assertNotEqual(nfd, UNI)
        self.assertEqual(call(self.base + "/live/music-schedule", {"file": nfd, "days": [D1], "who": "p"})[0], 400)

    def test_today_day_is_an_event_day(self):
        s, view = call(self.base + "/live/music-schedule")
        self.assertEqual(s, 200)
        self.assertIn(view["today_day"], view["days"])
        self.assertEqual(view["today"], time.strftime("%Y-%m-%d"))

    def test_missing_schedule_file(self):
        (self.dir / "schedule.json").unlink()
        s, view = call(self.base + "/live/music-schedule")
        self.assertEqual((s, view["days"]), (200, []))
        self.assertTrue(all(t["days"] == [] for t in view["tracks"]))
        s, r = call(self.base + "/live/music-schedule", {"file": NAMES[0], "days": [D1], "who": "p"})
        self.assertEqual(s, 400, "no event days without the file: nothing to set")
        self.assertFalse((self.dir / "schedule.json").exists(), "a refused change creates no file")

    def test_malformed_types_read_as_no_schedule(self):
        # A hand edit with the wrong JSON types: the bridge reads it as the brain and the simulator do (bad parts ignored,
        # so everything plays) instead of answering 500 (fixed 5.12; the Music days section showed "Could not load").
        for text, days in (('{"days": ["2026-12-09", "2026-12-11"], "tracks": ["a.mp3"]}', [D1, D2]), ('{"days": 5, "tracks": {}}', []),
                           ('{"days": ["2026-12-09"], "tracks": "a.mp3"}', [D1])):
            with self.subTest(text):
                (self.dir / "schedule.json").write_text(text)
                s, view = call(self.base + "/live/music-schedule")
                self.assertEqual(s, 200, f"GET with {text}: {view}")
                self.assertEqual(view["days"], days)
                self.assertTrue(all(t["days"] == days for t in view["tracks"]), "every track on every day")
                s, raw = call(self.base + "/live/music-schedule?raw=1")
                self.assertEqual((s, raw), (200, {"days": days, "tracks": {}}), f"GET raw with {text}")

    def test_post_over_a_malformed_file_rewrites_it_cleanly(self):
        # Choice (5.12): a save over a malformed file writes what every reader saw plus the change, in canonical form,
        # and the bridge log says it rewrote a hand edit; without event days (nothing readable) it is refused.
        (self.dir / "schedule.json").write_text('{"days": 5, "tracks": {"%s": ["2026-12-11", "2026-W50-3"], "x": 7}, "extra": 1}' % NAMES[1])
        s, r = call(self.base + "/live/music-schedule", {"file": NAMES[0], "days": [D2], "who": "p"})
        self.assertEqual((s, r.get("ok")), (200, True), r)
        want = {"days": [D2], "tracks": {NAMES[1]: [D2]}}   # the only readable day; "x" and the week date dropped
        self.assertEqual(self.sched(), want)
        self.assertEqual((self.dir / "schedule.json").read_text(), ms.dump(want))
        self.log.flush()
        self.log.seek(0)
        self.assertIn("rewriting a hand-edited file", self.log.read())
        (self.dir / "schedule.json").write_text('{"days": ["2026-12-09"')
        before = (self.dir / "schedule.json").read_text()
        s, r = call(self.base + "/live/music-schedule", {"file": NAMES[0], "days": [D1], "who": "p"})
        self.assertEqual(s, 400, "not JSON: no event days, nothing to set")
        self.assertEqual((self.dir / "schedule.json").read_text(), before, "a refused change leaves the file as it was")


class Package(unittest.TestCase):
    def test_package_ships_schedule_byte_for_byte(self):
        # music/package.py (brain deploy) copies schedule.json unchanged, unicode and all.
        sys.path.insert(0, str(REPO / "music"))
        import measure_loudness as ml
        with tempfile.TemporaryDirectory() as t:
            d, out = Path(t) / "music", Path(t) / "out"
            d.mkdir()
            subprocess.run(["ffmpeg", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "sine=f=440:d=3", str(d / "a.mp3")], check=True)
            (d / "segments.json").write_text(json.dumps({"a.mp3": {"start": 0.5, "end": 2}}))
            (d / "beats.json").write_text("{}")
            text = ms.dump(ms.parse({"days": [D1, D2], "tracks": {"a.mp3": [D2], UNI: [D1]}}))
            (d / "schedule.json").write_text(text)
            ml.refresh(d)
            r = subprocess.run([sys.executable, str(REPO / "music/package.py"), str(out), "--music-dir", str(d)], capture_output=True, text=True)
            self.assertEqual(r.returncode, 0, r.stderr)
            self.assertIn("schedule.json", r.stdout)
            self.assertEqual((out / "schedule.json").read_text(), text)
            self.assertEqual(ms.load(out / "schedule.json")["tracks"], {"a.mp3": [D2], UNI: [D1]})


if __name__ == "__main__":
    unittest.main(verbosity=2)
