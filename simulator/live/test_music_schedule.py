#!/usr/bin/env python3
# /// script
# requires-python = ">=3.10"
# dependencies = ["aiohttp>=3.9", "bleak>=1.1.0", "pyyaml>=6"]
# ///
"""Music day schedule: `uv run simulator/live/test_music_schedule.py` (needs ffmpeg for the bridge part).

 - music_schedule.py: lenient parse, event day of a date, on air per day, the all-off fallback, set_track's
   refusals (unknown track, not an event day, no day left), the file layout, and the repo's own schedule.json;
 - a bridge subprocess on a free port (SW_MUSIC_DIR = a temp copy, never music/): GET /live/music-schedule lists every
   playlist track with its days and length; POST sets one track, writes atomically, logs who/what, refuses bad input
   without touching the file.
Env: SW_TEST_WLED = the test bridge's fake WLED address (default 127.0.0.3), so parallel runs do not collide.
"""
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
TWO = {"days": [D1, D2], "tracks": {"b.mp3": [D2], "c.mp3": [D1]}}


class Rules(unittest.TestCase):
    def test_parse_is_lenient(self):
        s = ms.parse({"days": [D1, "x", 5], "tracks": {"b.mp3": [D2, D2], "c.mp3": "2026-12-11", "d.mp3": [], "e.mp3": ["11.12"]}})
        self.assertEqual(s, {"days": [D1, D2], "tracks": {"b.mp3": [D2]}})
        self.assertEqual(ms.parse([1, 2]), {"days": [], "tracks": {}})
        self.assertEqual(ms.parse({"b.mp3": "2026-12-11"})["tracks"], {}, "the old from-date format is not read")

    def test_event_day(self):
        for today, ev in (("2026-12-01", D1), (D1, D1), ("2026-12-10", D1), (D2, D2), ("2027-01-01", D2)):
            self.assertEqual(ms.event_day(today, [D1, D2]), ev, today)
        self.assertIsNone(ms.event_day(D1, []))

    def test_on_air(self):
        s = ms.parse(TWO)
        files = ["a.mp3", "b.mp3", "c.mp3"]
        self.assertEqual(ms.on_air(files, s, D1), ["a.mp3", "c.mp3"])
        self.assertEqual(ms.on_air(files, s, "2026-12-10"), ["a.mp3", "c.mp3"])
        self.assertEqual(ms.on_air(files, s, D2), ["a.mp3", "b.mp3"])
        self.assertEqual(ms.on_air(["b.mp3"], s, D1), ["b.mp3"], "nothing on air: everything plays")
        self.assertEqual(ms.on_air(files, ms.parse({}), D2), files)

    def test_set_track(self):
        with tempfile.TemporaryDirectory() as t:
            p = Path(t) / "schedule.json"
            p.write_text(json.dumps(TWO))
            known = {"a.mp3", "b.mp3", "c.mp3"}
            _, old, new = ms.set_track(p, "a.mp3", [D1], known)
            self.assertEqual((old, new), ([D1, D2], [D1]))
            self.assertEqual(json.loads(p.read_text())["tracks"]["a.mp3"], [D1])
            ms.set_track(p, "b.mp3", [D2, D1, D1], known)   # both days: no longer listed
            self.assertNotIn("b.mp3", json.loads(p.read_text())["tracks"])
            before = p.read_text()
            for file, days, why in (("zz.mp3", [D1], "unknown track"), ("a.mp3", [], "at least one day"),
                                    ("a.mp3", ["2026-12-10"], "not an event day"), ("a.mp3", "2026-12-09", "list"),
                                    ("a.mp3", [9], "list"), (None, [D1], "unknown track"), ("../schedule.json", [D1], "unknown track")):
                with self.assertRaisesRegex(ms.ScheduleError, why):
                    ms.set_track(p, file, days, known)
            self.assertEqual(p.read_text(), before, "a refused change writes nothing")
            self.assertEqual(sorted(x.name for x in Path(t).iterdir()), ["schedule.json"], "no temp file left")

    def test_dump_one_track_per_line_round_trips(self):
        s = ms.parse(TWO)
        text = ms.dump(s)
        self.assertEqual(ms.parse(json.loads(text)), s)
        self.assertIn('  "c.mp3": ["2026-12-09"]', text.splitlines())
        self.assertEqual(json.loads(ms.dump({"days": [D1], "tracks": {}})), {"days": [D1], "tracks": {}})

    def test_repo_schedule(self):
        s = ms.load(REPO / "music/schedule.json")
        self.assertEqual(s["days"], [D1, D2])
        files = [f for f, _ in ms.playlist_files(REPO / "music")]
        self.assertTrue(set(s["tracks"]) <= set(files), "every scheduled file is a playlist track")
        self.assertEqual(ms.dump(s), (REPO / "music/schedule.json").read_text(), "the file is in the layout the bridge writes")
        day1, day2 = ms.on_air(files, s, D1), ms.on_air(files, s, D2)
        self.assertIn("29-propellerheads-spybreak-matrix.mp3", day2)
        self.assertNotIn("29-propellerheads-spybreak-matrix.mp3", day1)
        self.assertEqual(set(day2), set(files), "every track plays on day 2")


def free_port():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def call(url, body=None):
    req = urllib.request.Request(url, data=None if body is None else json.dumps(body).encode(), method="GET" if body is None else "POST",
                                 headers={"Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=20) as r:
            return r.status, json.loads(r.read())
    except urllib.error.HTTPError as e:
        return e.code, json.loads(e.read())


class Bridge(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.mkdtemp(prefix="sw-sched-")
        d = cls.dir = Path(cls.tmp) / "music"
        d.mkdir()
        for name in ("a.mp3", "b.mp3"):
            subprocess.run(["ffmpeg", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "sine=f=440:d=6", str(d / name)], check=True)
        (d / "playlist.tsv").write_text("# id\tfile\ttitle\nXX\ta.mp3\tArtist - A\nYY\tb.mp3\tArtist - B\nZZ\tc.mp3\tNo audio here\n")
        (d / "segments.json").write_text(json.dumps({"a.mp3": {"start": 1, "end": 4}}))
        (d / "schedule.json").write_text(ms.dump(ms.parse({"days": [D1, D2], "tracks": {"b.mp3": [D2]}})))
        (d / "loudness.json").write_text("{}")
        cls.port = free_port()
        cls.log = open(Path(cls.tmp) / "bridge.log", "w+")
        env = {**os.environ, "SW_MUSIC_DIR": str(d), "WLED_HOST": "", "SW_ENGINE_PICKS": "0"}
        cls.proc = subprocess.Popen(["uv", "run", "-q", str(HERE / "bridge.py"), "--no-ble", "--port", str(cls.port), "--host", "127.0.0.1", "--wled", os.environ.get("SW_TEST_WLED", "127.0.0.3"), "--no-picks-commit"],
                                    env=env, stdout=cls.log, stderr=subprocess.STDOUT)
        cls.base = f"http://127.0.0.1:{cls.port}"
        for _ in range(150):
            try:
                urllib.request.urlopen(cls.base + "/live/status", timeout=1)
                break
            except OSError:
                time.sleep(0.2)
        else:
            raise RuntimeError("bridge did not start: " + (Path(cls.tmp) / "bridge.log").read_text())

    @classmethod
    def tearDownClass(cls):
        cls.proc.terminate()
        cls.proc.wait(10)
        cls.log.close()
        shutil.rmtree(cls.tmp, ignore_errors=True)

    def bridge_log(self):
        self.log.flush()
        return (Path(self.tmp) / "bridge.log").read_text()

    def test_1_get_lists_tracks(self):
        st, v = call(self.base + "/live/music-schedule")
        self.assertEqual(st, 200)
        self.assertEqual(v["days"], [D1, D2])
        self.assertEqual([(t["n"], t["file"], t["days"]) for t in v["tracks"]], [(1, "a.mp3", [D1, D2]), (2, "b.mp3", [D2]), (3, "c.mp3", [D1, D2])])
        a = v["tracks"][0]
        self.assertAlmostEqual(a["duration"], 6.0, delta=0.2)
        self.assertEqual(a["section"], {"start": 1, "end": 4})
        self.assertIsNone(v["tracks"][2]["duration"], "no audio file: no length")
        self.assertEqual(v["today_day"], ms.event_day(v["today"], [D1, D2]))

    def test_2_post_sets_and_logs(self):
        f = self.dir / "schedule.json"
        st, v = call(self.base + "/live/music-schedule", {"file": "a.mp3", "days": [D1], "who": "test-phone"})
        self.assertEqual(st, 200, v)
        self.assertEqual(next(t for t in v["tracks"] if t["file"] == "a.mp3")["days"], [D1])
        self.assertEqual(json.loads(f.read_text())["tracks"], {"a.mp3": [D1], "b.mp3": [D2]})
        self.assertRegex(self.bridge_log(), r"music schedule: test-phone \(127\.0\.0\.1\) set a\.mp3: 2026-12-09,2026-12-11 -> 2026-12-09")
        st, _ = call(self.base + "/live/music-schedule", {"file": "a.mp3", "days": [D1, D2]})
        self.assertEqual(st, 200)
        self.assertEqual(json.loads(f.read_text())["tracks"], {"b.mp3": [D2]})
        self.assertFalse((self.dir / "schedule.tmp").exists())

    def test_3_refusals_write_nothing(self):
        f = self.dir / "schedule.json"
        before = f.read_text()
        for body, why in (({"file": "b.mp3", "days": []}, "at least one day"), ({"file": "nope.mp3", "days": [D1]}, "unknown track"),
                          ({"file": "a.mp3", "days": ["2026-12-10"]}, "not an event day"), ({"file": "a.mp3"}, "list"), ([1], "object")):
            st, v = call(self.base + "/live/music-schedule", body)
            self.assertEqual(st, 400, body)
            self.assertIn(why, v["error"])
        self.assertEqual(f.read_text(), before)
        self.assertIn("music schedule: refused a change", self.bridge_log())


if __name__ == "__main__":
    unittest.main(verbosity=2)
