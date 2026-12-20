#!/usr/bin/env python3
# /// script
# requires-python = ">=3.10"
# dependencies = ["aiohttp>=3.9", "bleak>=1.1.0", "pyyaml>=6"]
# ///
"""Tests of the LED lab's shared settings (lab_state.py + /lab/state in bridge.py): `uv run simulator/live/test_lab_state.py`.

The HTTP tests start an in-process bridge app on an OS-picked port with a temp state dir; never 8091.
"""
import asyncio
import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent))
import lab_state  # noqa: E402
from bridge import Hub, Wled, make_app  # noqa: E402
import aiohttp  # noqa: E402
from aiohttp import web  # noqa: E402


class Store(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.path = Path(self.dir.name) / "lab-state.json"

    def tearDown(self):
        self.dir.cleanup()

    def test_set_delete_version_and_reload(self):
        s = lab_state.LabState(self.path)
        self.assertEqual(s.read(), {"version": 0, "state": {}})
        v, ch = s.apply({"swlab:p:shout": {"a": 1}, "swlab:scene": "inferno"})
        self.assertEqual((v, sorted(ch)), (1, ["swlab:p:shout", "swlab:scene"]))
        self.assertEqual(s.apply({"swlab:scene": "inferno"}), (1, []), "same value: no new version")
        self.assertEqual(s.apply({"swlab:scene": None}), (2, ["swlab:scene"]))
        self.assertEqual(s.apply({"swlab:nothing": None}), (2, []), "deleting a missing key changes nothing")
        again = lab_state.LabState(self.path)  # survives a restart
        self.assertEqual(again.read(), {"version": 2, "state": {"swlab:p:shout": {"a": 1}}})
        self.assertEqual(again.read(since=2), {"version": 2, "unchanged": True})
        self.assertEqual(again.read(since=1)["state"], {"swlab:p:shout": {"a": 1}})
        self.assertFalse(self.path.with_name(self.path.name + ".tmp").exists())

    def test_merge_patch_keeps_other_params(self):
        # board card 1022: two devices patch different params of one effect; nested objects merge too; null deletes
        s = lab_state.LabState(self.path)
        s.apply({"swlab:p:shout": {"whiten": 0.37, "rampAt": 0.9, "flick": 1}, "swlab:sceneov": {"storm": {"bg": 1}}})
        self.assertEqual(s.apply({"swlab:p:shout": {"whiten": 0.5}}, merge=True), (2, ["swlab:p:shout"]))
        self.assertEqual(s.apply({"swlab:p:shout": {"rampAt": 0.7, "flick": None}}, merge=True), (3, ["swlab:p:shout"]))
        self.assertEqual(s.read()["state"]["swlab:p:shout"], {"whiten": 0.5, "rampAt": 0.7})
        self.assertEqual(s.apply({"swlab:p:shout": {"whiten": 0.5, "gone": None}}, merge=True), (3, []), "a patch that changes nothing keeps the version")
        s.apply({"swlab:sceneov": {"storm": {"fg": 2}, "inferno": {"bg": 3}}}, merge=True)
        self.assertEqual(s.read()["state"]["swlab:sceneov"], {"storm": {"bg": 1, "fg": 2}, "inferno": {"bg": 3}})
        s.apply({"swlab:new": {"a": 1, "b": None}, "swlab:list": [1, 2]}, merge=True)  # a missing key: created, nulls dropped
        s.apply({"swlab:list": [3]}, merge=True)  # a non-object replaces
        self.assertEqual((s.read()["state"]["swlab:new"], s.read()["state"]["swlab:list"]), ({"a": 1}, [3]))
        s.apply({"swlab:new": None}, merge=True)
        self.assertNotIn("swlab:new", s.read()["state"])
        with self.assertRaises(lab_state.LabStateError):  # the merged value is size-checked too
            s.apply({"swlab:p:shout": {f"k{i}": "x" * 1000 for i in range(70)}}, merge=True)
        self.assertEqual(lab_state.LabState(self.path).read(), s.read(), "survives a restart")

    def test_type_change_counts(self):
        s = lab_state.LabState(self.path)
        s.apply({"swlab:x": 1})
        self.assertEqual(s.apply({"swlab:x": True})[1], ["swlab:x"], "1 -> true is a change although 1 == True")
        self.assertEqual(s.apply({"swlab:x": 1.0})[1], ["swlab:x"])
        s.apply({"swlab:p:fx": {"v": 1}})
        self.assertEqual(s.apply({"swlab:p:fx": {"v": True}}, merge=True)[1], ["swlab:p:fx"], "1 -> true inside an object is a change too")
        self.assertIs(s.read()["state"]["swlab:p:fx"]["v"], True)
        self.assertEqual(s.apply({"swlab:p:fx": {"v": False}})[1], ["swlab:p:fx"])
        self.assertEqual(s.apply({"swlab:p:fx": {"v": 0}})[1], ["swlab:p:fx"], "false -> 0 inside an object (whole-value write)")

    def test_validation(self):
        s = lab_state.LabState(self.path)
        for bad in ({"other:x": 1}, {"swlab:": 1}, {"swlab:a b": 1}, {"swlab:" + "x" * 130: 1}, {}, {5: 1}):
            with self.assertRaises(lab_state.LabStateError, msg=str(bad)[:40]):
                s.apply(bad)
        with self.assertRaises(lab_state.LabStateError):
            s.apply({"swlab:big": "x" * (lab_state.MAX_VALUE + 1)})
        with self.assertRaises(lab_state.LabStateError):
            s.apply({f"swlab:k{i}": 1 for i in range(lab_state.MAX_KEYS + 1)})
        with self.assertRaises(lab_state.LabStateError):  # total cap: 20 values of 60 KiB
            s.apply({f"swlab:k{i}": "x" * 60000 for i in range(20)})
        self.assertEqual(s.read(), {"version": 0, "state": {}}, "refused writes change nothing")
        self.assertFalse(self.path.exists())

    def test_write_failure_changes_nothing_and_logs(self):
        s = lab_state.LabState(self.path)
        s.apply({"swlab:a": 1})
        with mock.patch("lab_state.os.replace", side_effect=OSError("disk full")), self.assertLogs("bridge.lab_state", "ERROR") as cm:
            with self.assertRaises(OSError):
                s.apply({"swlab:a": 2})
        self.assertIn("writing", cm.output[0])
        self.assertEqual(s.read(), {"version": 1, "state": {"swlab:a": 1}})
        self.assertEqual(json.loads(self.path.read_text())["state"], {"swlab:a": 1}, "the file still holds the last good state")

    def test_corrupt_file_is_moved_aside(self):
        self.path.write_text("{not json")
        with self.assertLogs("bridge.lab_state", "ERROR"):
            s = lab_state.LabState(self.path)
        self.assertEqual(s.read(), {"version": 0, "state": {}})
        self.assertEqual(self.path.with_name(self.path.name + ".corrupt").read_text(), "{not json")

    def test_foreign_keys_in_file_are_dropped(self):
        self.path.write_text(json.dumps({"version": 7, "state": {"swlab:ok": 1, "evil": 2}}))
        self.assertEqual(lab_state.LabState(self.path).read(), {"version": 7, "state": {"swlab:ok": 1}})


class Http(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.path = Path(self.dir.name) / "lab-state.json"
        hub = Hub(Wled(None, 0.7, 2.2, leds=10), None)
        hub.lab_state = lab_state.LabState(self.path)
        self.hub = hub
        self.runner = web.AppRunner(make_app(hub), access_log=None)
        await self.runner.setup()
        site = web.TCPSite(self.runner, "127.0.0.1", 0)
        await site.start()
        self.port = site._server.sockets[0].getsockname()[1]
        self.assertNotEqual(self.port, 8091)
        self.url = f"http://127.0.0.1:{self.port}/lab/state"
        self.http = aiohttp.ClientSession()

    async def asyncTearDown(self):
        await self.http.close()
        await self.runner.cleanup()
        self.dir.cleanup()

    async def test_roundtrip_two_clients_and_feed(self):
        async def j(method, url, **kw):
            async with self.http.request(method, url, **kw) as r:
                return r.status, await r.json()
        self.assertEqual(await j("GET", self.url), (200, {"version": 0, "state": {}}))
        st, body = await j("PUT", self.url, json={"key": "swlab:p:shout", "value": {"x": 1.5}})
        self.assertEqual((st, body["version"], body["changed"]), (200, 1, ["swlab:p:shout"]))
        st, body = await j("POST", self.url, json={"set": {"swlab:scene": "inferno", "swlab:view": "ab"}})
        self.assertEqual((st, body["version"]), (200, 2))
        self.assertEqual(await j("GET", self.url + "?since=2"), (200, {"version": 2, "unchanged": True}))
        st, body = await j("GET", self.url + "?since=1")  # the other device's feed: something newer than what it has
        self.assertEqual(body["state"], {"swlab:p:shout": {"x": 1.5}, "swlab:scene": "inferno", "swlab:view": "ab"})
        st, body = await j("PUT", self.url, json={"key": "swlab:scene", "value": None})
        self.assertEqual(body["changed"], ["swlab:scene"])
        self.assertNotIn("swlab:scene", (await j("GET", self.url))[1]["state"])
        self.assertEqual(json.loads(self.path.read_text())["version"], 3)
        st, body = await j("PUT", self.url, json={"patch": {"swlab:p:shout": {"y": 2}}, "who": "phone"})
        self.assertEqual((st, body["changed"]), (200, ["swlab:p:shout"]))
        st, body = await j("PUT", self.url, json={"patch": {"swlab:p:shout": {"x": None}}, "who": "pc"})
        self.assertEqual((await j("GET", self.url))[1]["state"]["swlab:p:shout"], {"y": 2}, "patches merge per param; null removes one")

    async def test_bad_requests(self):
        async def status(method, **kw):
            async with self.http.request(method, self.url, **kw) as r:
                return r.status
        self.assertEqual(await status("PUT", json={"key": "nope", "value": 1}), 400)
        self.assertEqual(await status("PUT", json={"value": 1}), 400)
        self.assertEqual(await status("PUT", data="not json"), 400)
        self.assertEqual(await status("PUT", json=[1]), 400)
        self.assertEqual(await status("PUT", json={"patch": {"nope": {"a": 1}}}), 400)
        self.assertEqual(await status("PUT", json={"patch": [1]}), 400)
        self.assertEqual(await status("GET", params={"since": "abc"}), 400)
        self.assertEqual(await status("DELETE"), 405)
        self.assertEqual(self.hub.lab_state.read()["version"], 0)

    async def test_save_failure_is_500(self):
        with mock.patch("lab_state.os.replace", side_effect=OSError("read-only")), self.assertLogs("bridge.lab_state", "ERROR"):
            async with self.http.put(self.url, json={"key": "swlab:a", "value": 1}) as r:
                self.assertEqual(r.status, 500)
                self.assertFalse((await r.json())["ok"])
        self.assertEqual(self.hub.lab_state.read()["version"], 0)


if __name__ == "__main__":
    unittest.main()
