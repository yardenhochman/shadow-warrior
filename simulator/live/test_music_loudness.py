#!/usr/bin/env python3
# /// script
# requires-python = ">=3.10"
# dependencies = ["aiohttp>=3.9", "bleak>=1.1.0", "pyyaml>=6"]
# ///
"""Automatic loudness re-measure: `uv run simulator/live/test_music_loudness.py` (needs ffmpeg, rsync).

Works on temp copies of music metadata with two generated sine tracks, never on music/ picks:
 - stale detection (missing entry, no section, section changed, unmeasurable track);
 - a bridge subprocess (SW_MUSIC_DIR=temp): saving a pick through /live/music-segments re-measures that
   track in the background (POST returns at once) and updates loudness.json; coalesced repeated saves; a
   stale file at start-up is fixed; a failed measurement is logged and does not loop;
 - deploy packaging: music/package.py, brain-rs deploy.py --stage-music and pi/deploy.sh --stage ship a
   fresh loudness.json and refuse to ship a stale one.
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
import urllib.request
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(REPO / "music"))
import measure_loudness as ml  # noqa: E402


def free_port():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def make_music(d: Path, segs):
    """A music dir with two 6 s sine tracks: loud (a.mp3) and quiet (b.mp3, 2 s of silence first)."""
    d.mkdir(parents=True, exist_ok=True)
    for name, vol, pre in (("a.mp3", 0.9, 0), ("b.mp3", 0.1, 0)):
        subprocess.run(["ffmpeg", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "sine=f=440:d=6",
                        "-af", f"volume={vol}", str(d / name)], check=True)
    (d / "playlist.tsv").write_text("# id\tfile\ttitle\nXX\ta.mp3\tA\nYY\tb.mp3\tB\n")
    (d / "segments.json").write_text(json.dumps(segs))
    (d / "beats.json").write_text("{}")
    (d / "schedule.json").write_text('{"days": ["2026-12-09", "2026-12-11"], "tracks": {"b.mp3": ["2026-12-11"]}}\n')


def read(d):
    return json.loads((d / "loudness.json").read_text())


class Stale(unittest.TestCase):
    def test_detection(self):
        with tempfile.TemporaryDirectory() as t:
            d = Path(t)
            make_music(d, {"a.mp3": {"start": 1.0, "end": 4.0}})
            self.assertEqual(ml.stale_files(d), (["a.mp3", "b.mp3"], []))  # nothing measured yet
            self.assertEqual(ml.refresh(d), [])
            self.assertEqual(ml.stale_files(d), ([], []))
            self.assertEqual(read(d)["a.mp3"]["section"], {"start": 1.0, "end": 4.0})
            self.assertEqual(read(d)["b.mp3"]["section"], {"start": 0.0, "end": None})
            # a pick changes -> only that track is stale
            segs = {"a.mp3": {"start": 2.0, "end": 5.0}}
            (d / "segments.json").write_text(json.dumps(segs))
            self.assertEqual(ml.stale_files(d), (["a.mp3"], []))
            # an entry from before sections were stored is stale
            data = read(d)
            del data["b.mp3"]["section"]
            (d / "loudness.json").write_text(json.dumps(data))
            self.assertEqual(ml.stale_files(d)[0], ["a.mp3", "b.mp3"])
            # a track without audio here cannot be measured: reported apart, strict refresh fails
            (d / "b.mp3").unlink()
            self.assertEqual(ml.stale_files(d), (["a.mp3"], ["b.mp3"]))
            self.assertEqual(ml.refresh(d, strict=True), ["b.mp3"])

    def test_section_changes_the_gain(self):
        with tempfile.TemporaryDirectory() as t:
            d = Path(t)
            make_music(d, {})
            old, new = ml.update_entry(d, "a.mp3", {"start": 0, "end": None})
            self.assertIsNone(old)
            old2, new2 = ml.update_entry(d, "b.mp3", {"start": 0, "end": None})
            self.assertGreater(new2, new)  # the quieter track gets more gain


class Bridge(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.d = Path(self.tmp.name)
        make_music(self.d, {"a.mp3": {"start": 0, "end": None}, "b.mp3": {"start": 0, "end": None}})
        ml.refresh(self.d)
        self.before = read(self.d)

    def tearDown(self):
        self.stop()
        self.tmp.cleanup()

    def start(self):
        self.port = free_port()
        env = {**os.environ, "SW_MUSIC_DIR": str(self.d), "WLED_HOST": "", "SW_ENGINE_PICKS": "0"}
        self.log = open(self.d / "bridge.log", "w")
        self.proc = subprocess.Popen([sys.executable, str(REPO / "simulator/live/bridge.py"), "--no-ble", "--port", str(self.port),
                                      "--host", "127.0.0.1", "--wled", os.environ.get("SW_TEST_WLED", "127.0.0.3"), "--no-picks-commit"], env=env, stdout=self.log, stderr=subprocess.STDOUT)
        for _ in range(100):
            try:
                urllib.request.urlopen(f"http://127.0.0.1:{self.port}/live/status", timeout=1)
                return
            except OSError:
                time.sleep(0.2)
        self.fail("bridge did not start")

    def stop(self):
        p = getattr(self, "proc", None)
        if p and p.poll() is None:
            p.terminate()
            p.wait(10)

    def post(self, segs):
        req = urllib.request.Request(f"http://127.0.0.1:{self.port}/live/music-segments", data=json.dumps(segs).encode(),
                                     headers={"Content-Type": "application/json"}, method="POST")
        t0 = time.monotonic()
        r = json.load(urllib.request.urlopen(req, timeout=10))
        return r, time.monotonic() - t0

    def wait_fresh(self, timeout=60):
        end = time.time() + timeout
        while time.time() < end:
            if ml.stale_files(self.d) == ([], []):
                return True
            time.sleep(0.3)
        return False

    def logtext(self):
        self.log.flush()
        return (self.d / "bridge.log").read_text()

    def test_save_triggers_remeasure(self):
        self.start()
        # a pick on b.mp3: only the first 1 s is silence -> still a sine, but the section is different
        segs = {"a.mp3": {"start": 0, "end": None}, "b.mp3": {"start": 1.5, "end": 4.0}}
        r, dt = self.post(segs)
        self.assertEqual(r, {"saved": 2})
        self.assertLess(dt, 1.0, "save must not wait for ffmpeg")
        self.assertTrue(self.wait_fresh(), self.logtext())
        now = read(self.d)
        self.assertEqual(now["b.mp3"]["section"], {"start": 1.5, "end": 4.0})
        self.assertEqual(now["a.mp3"], self.before["a.mp3"], "untouched track is not re-measured")
        self.assertIn("loudness: b.mp3 re-measured", self.logtext())
        self.assertIn("gain", self.logtext())

    def test_repeated_saves_coalesce_and_final_pick_wins(self):
        self.start()
        for end in (3.0, 3.5, 4.0, 4.5, 5.0):
            self.post({"a.mp3": {"start": 0.5, "end": end}, "b.mp3": {"start": 0, "end": None}})
        self.assertTrue(self.wait_fresh(), self.logtext())
        self.assertEqual(read(self.d)["a.mp3"]["section"], {"start": 0.5, "end": 5.0})
        n = self.logtext().count("loudness: a.mp3 re-measured")
        self.assertLessEqual(n, 3, f"5 quick saves measured {n} times")

    def test_stale_at_start_and_failure_logged(self):
        # section changed while the bridge was down, plus a track whose audio vanished
        (self.d / "segments.json").write_text(json.dumps({"a.mp3": {"start": 1, "end": 3}}))
        data = read(self.d)
        del data["b.mp3"]
        (self.d / "loudness.json").write_text(json.dumps(data))
        (self.d / "b.mp3").unlink()
        self.start()
        end = time.time() + 30
        while time.time() < end and ml.stale_files(self.d)[0]:
            time.sleep(0.3)
        self.assertEqual(read(self.d)["a.mp3"]["section"], {"start": 1.0, "end": 3.0})
        time.sleep(0.5)
        self.assertIn("have no audio file here", self.logtext())
        # a corrupt audio file: failure is logged once, the old entry stays, no hot loop
        (self.d / "a.mp3").write_bytes(b"not audio")
        self.post({"a.mp3": {"start": 2, "end": 3}})
        time.sleep(4)
        self.assertIn("re-measure of a.mp3 failed", self.logtext())
        self.assertEqual(self.logtext().count("re-measure of a.mp3 failed"), 1)
        self.assertEqual(read(self.d)["a.mp3"]["section"], {"start": 1.0, "end": 3.0})


class Deploy(unittest.TestCase):
    def test_package_refreshes_and_copies(self):
        with tempfile.TemporaryDirectory() as t:
            d, out = Path(t) / "music", Path(t) / "out"
            make_music(d, {"a.mp3": {"start": 1, "end": 3}})
            ml.refresh(d)
            (d / "segments.json").write_text(json.dumps({"a.mp3": {"start": 2, "end": 4}}))  # pick changed after the measurement
            r = subprocess.run([sys.executable, str(REPO / "music/package.py"), str(out), "--music-dir", str(d)], capture_output=True, text=True)
            self.assertEqual(r.returncode, 0, r.stderr)
            self.assertEqual(json.loads((out / "loudness.json").read_text())["a.mp3"]["section"], {"start": 2.0, "end": 4.0})
            self.assertEqual(json.loads((out / "segments.json").read_text()), {"a.mp3": {"start": 2, "end": 4}})
            self.assertTrue((out / "beats.json").exists())
            self.assertEqual(json.loads((out / "schedule.json").read_text())["tracks"], {"b.mp3": ["2026-12-11"]}, "the station gets the day schedule")

    def test_package_refuses_stale(self):
        with tempfile.TemporaryDirectory() as t:
            d, out = Path(t) / "music", Path(t) / "out"
            make_music(d, {"a.mp3": {"start": 1, "end": 3}})
            ml.refresh(d)
            (d / "segments.json").write_text(json.dumps({"a.mp3": {"start": 2, "end": 4}}))
            (d / "a.mp3").unlink()  # cannot re-measure
            r = subprocess.run([sys.executable, str(REPO / "music/package.py"), str(out), "--music-dir", str(d)], capture_output=True, text=True)
            self.assertNotEqual(r.returncode, 0)
            self.assertIn("a.mp3", r.stderr + r.stdout)
            self.assertFalse(out.exists())

    def test_brain_deploy_stage_music(self):
        with tempfile.TemporaryDirectory() as t:
            r = subprocess.run([sys.executable, str(REPO / "brain-rs/deploy/deploy.py"), "--stage-music", t], capture_output=True, text=True)
            self.assertEqual(r.returncode, 0, r.stderr)
            shipped = json.loads((Path(t) / "loudness.json").read_text())
            self.assertEqual(shipped, json.loads((REPO / "music/loudness.json").read_text()))
            segs = json.loads((REPO / "music/segments.json").read_text())
            self.assertEqual(ml.stale_files(REPO / "music", segs, shipped)[0], [], "shipped loudness.json is stale for the shipped segments")
            self.assertEqual(json.loads((Path(t) / "segments.json").read_text()), segs)

    def test_shipped_metadata_names_only_playlist_tracks(self):
        """Every per-track key in the files the station gets is a track of playlist.tsv: a track dropped from the
        playlist (Heilung, 5.12) must not linger in loudness/segments/schedule.json (the brain would count its gain)."""
        names = {ln.split("\t")[1] for ln in (REPO / "music/playlist.tsv").read_text().splitlines() if ln.strip() and not ln.startswith("#")}
        self.assertIn("08-limp-bizkit-break-stuff.mp3", names)
        for f in ("loudness.json", "segments.json"):
            extra = set(json.loads((REPO / "music" / f).read_text())) - names
            self.assertEqual(extra, set(), f"music/{f} has entries for tracks not in playlist.tsv")
        sch = json.loads((REPO / "music/schedule.json").read_text())["tracks"]
        self.assertEqual(set(sch) - names, set(), "music/schedule.json names a track not in playlist.tsv")
        for f in ("playlist.tsv", "loudness.json", "segments.json", "schedule.json"):
            self.assertNotIn("heilung", (REPO / "music" / f).read_text().lower())

    def test_pi_deploy_stage(self):
        if not shutil.which("rsync"):
            self.skipTest("no rsync")
        with tempfile.TemporaryDirectory() as t:
            r = subprocess.run(["bash", str(REPO / "simulator/live/pi/deploy.sh"), "--stage", t], capture_output=True, text=True)
            self.assertEqual(r.returncode, 0, r.stderr)
            self.assertEqual((Path(t) / "music/loudness.json").read_text(), (REPO / "music/loudness.json").read_text())
            self.assertEqual(ml.stale_files(REPO / "music", json.loads((Path(t) / "music/segments.json").read_text()),
                                            json.loads((Path(t) / "music/loudness.json").read_text()))[0], [])


if __name__ == "__main__":
    unittest.main(verbosity=2)
