#!/usr/bin/env python3
# /// script
# requires-python = ">=3.10"
# dependencies = ["aiohttp>=3.9", "bleak>=1.1.0", "pyyaml>=6"]
# ///
"""Edge cases of the lab store's merge patch (lab_state.merge_patch / LabState.apply(merge=True) / PUT {patch}), from an independent
verifier of the 21.12 merge (board card 1022). Complements test_lab_state.py: `uv run simulator/live/test_lab_state_edges.py`.

What it adds: the RFC 7386 Appendix A table, purity (no argument is changed, a failed apply changes nothing), type changes at depth, the
size / key limits after a merge, a no-op patch that must not rewrite the file, a write failure, 8 threads patching one key at once, nulls
that live inside arrays or were stored by an old whole-value write, and the HTTP route's corner cases (patch beats set, both verbs).
The HTTP tests start an in-process bridge app on an OS-picked port with a temp state dir; never 8091.
A bug this still misses: two real browsers racing through the network (store_merge_verify_e2e.mjs in simulator/web/lab/test).
"""
import asyncio
import copy
import json
import sys
import tempfile
import threading
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent))
import lab_state  # noqa: E402
from bridge import Hub, Wled, make_app  # noqa: E402
import aiohttp  # noqa: E402
from aiohttp import web  # noqa: E402

K = "swlab:p:fx"


class MergePatchFunction(unittest.TestCase):
    # RFC 7386 appendix A, verbatim: (original, patch, result)
    RFC = [
        ({"a": "b"}, {"a": "c"}, {"a": "c"}),
        ({"a": "b"}, {"b": "c"}, {"a": "b", "b": "c"}),
        ({"a": "b"}, {"a": None}, {}),
        ({"a": "b", "b": "c"}, {"a": None}, {"b": "c"}),
        ({"a": ["b"]}, {"a": "c"}, {"a": "c"}),
        ({"a": "c"}, {"a": ["b"]}, {"a": ["b"]}),
        ({"a": {"b": "c"}}, {"a": {"b": "d", "c": None}}, {"a": {"b": "d"}}),
        ({"a": [{"b": "c"}]}, {"a": [1]}, {"a": [1]}),
        (["a", "b"], ["c", "d"], ["c", "d"]),
        ({"a": "b"}, ["c"], ["c"]),
        ({"a": "foo"}, None, None),
        ({"a": "foo"}, "bar", "bar"),
        ({"e": None}, {"a": 1}, {"e": None, "a": 1}),
        ([1, 2], {"a": "b", "c": None}, {"a": "b"}),
        ({}, {"a": {"bb": {"ccc": None}}}, {"a": {"bb": {}}}),
    ]

    def test_rfc7386_appendix_a(self):
        for i, (orig, patch, want) in enumerate(self.RFC):
            before = copy.deepcopy((orig, patch))
            self.assertEqual(lab_state.merge_patch(orig, patch), want, f"RFC case {i}: {orig} + {patch}")
            self.assertEqual((orig, patch), before, f"RFC case {i}: an argument was changed")

    def test_result_is_not_changed_by_later_edits_of_the_inputs(self):
        # the live state is never mutated in place; but a result that aliases a patch / target subtree would let a later change of that
        # request body (or of the old state dict) leak into the stored value
        target, patch = {"a": {"x": 1}, "keep": {"y": [1, 2]}}, {"a": {"z": 2}, "arr": [1, {"q": None}]}
        out = lab_state.merge_patch(target, patch)
        patch["a"]["z"] = 99
        target["a"]["x"] = 99
        patch["arr"][1]["q"] = 5
        self.assertEqual(out["a"], {"x": 1, "z": 2}, "nested objects the patch merged are copies")
        self.assertEqual(out["arr"], [1, {"q": 5}], "KNOWN: a non-object patch value (array) is stored as the request's own object, "
                         "harmless because the bridge drops the request body after the call")

    def test_null_inside_arrays_is_data_not_a_delete(self):
        out = lab_state.merge_patch({"a": [1, 2]}, {"a": [1, None, {"b": None}]})
        self.assertEqual(out, {"a": [1, None, {"b": None}]}, "RFC 7386: arrays are replaced whole, nulls in them stay")
        self.assertEqual(lab_state.merge_patch(out, {"c": 1}), {"a": [1, None, {"b": None}], "c": 1}, "an untouched array keeps its nulls")

    def test_nulls_stored_by_an_old_whole_value_write_survive_other_params(self):
        # an old page's {set: {k: {a: null, b: 1}}} stores a null param; a patch of another param must not drop it, only an explicit null patch does
        self.assertEqual(lab_state.merge_patch({"a": None, "b": 1}, {"b": 2}), {"a": None, "b": 2})
        self.assertEqual(lab_state.merge_patch({"a": None, "b": 1}, {"a": None}), {"b": 1})

    def test_type_changes_at_every_level(self):
        mp = lab_state.merge_patch
        self.assertEqual(mp({"a": 5}, {"a": {"b": 1}}), {"a": {"b": 1}}, "scalar -> object")
        self.assertEqual(mp({"a": {"b": 1}}, {"a": 5}), {"a": 5}, "object -> scalar")
        self.assertEqual(mp({"a": [1]}, {"a": {"b": 1}}), {"a": {"b": 1}}, "array -> object")
        self.assertEqual(mp({"a": {"b": 1}}, {"a": [1]}), {"a": [1]}, "object -> array")
        self.assertEqual(mp({"a": 5}, {"a": {}}), {"a": {}}, "scalar -> empty object (an empty patch object still replaces a scalar)")
        self.assertEqual(mp({"a": {"b": 1}}, {"a": {}}), {"a": {"b": 1}}, "object + empty object = unchanged")
        self.assertIs(mp({"a": 0}, {"a": False})["a"], False)
        self.assertEqual(mp(5, {}), {}, "a scalar target + an empty object patch is an empty object")
        self.assertEqual(mp("x", {"a": 1}), {"a": 1})

    def test_deep_nesting_within_reason(self):
        deep = cur = {}
        for _ in range(200):
            cur["n"] = {}
            cur = cur["n"]
        cur["leaf"] = 1
        out = lab_state.merge_patch({}, deep)
        self.assertEqual(json.dumps(out), json.dumps(deep))


class Apply(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.path = Path(self.dir.name) / "lab-state.json"
        self.s = lab_state.LabState(self.path)

    def tearDown(self):
        self.dir.cleanup()

    def test_noop_patch_does_not_rewrite_the_file(self):
        self.s.apply({K: {"a": 1, "b": [1, 2], "c": {"d": True}}})
        m0, txt0 = self.path.stat().st_mtime_ns, self.path.read_text()
        for noop in ({K: {"a": 1}}, {K: {"c": {"d": True}}}, {K: {"b": [1, 2]}}, {K: {"zz": None}}, {K: {}}, {K: {"c": {"nope": None}}}):
            self.assertEqual(self.s.apply(noop, merge=True), (1, []), f"{noop} changes nothing")
        self.assertEqual((self.path.stat().st_mtime_ns, self.path.read_text()), (m0, txt0), "no write for a patch that changes nothing")
        self.assertEqual(self.s.read(since=1), {"version": 1, "unchanged": True})

    def test_noop_patch_of_a_missing_key_with_null_keeps_version(self):
        self.assertEqual(self.s.apply({"swlab:nope": None}, merge=True), (0, []))
        self.assertEqual(self.s.apply({"swlab:nope": {"a": None}}, merge=True), (1, ["swlab:nope"]), "a patch of only nulls on a missing key creates {}")
        self.assertEqual(self.s.read()["state"]["swlab:nope"], {})
        self.assertEqual(self.s.apply({"swlab:nope": {"a": None}}, merge=True), (1, []), "and then it is a no-op")

    def test_equal_but_differently_typed_values_are_changes_at_depth(self):
        self.s.apply({K: {"v": 1, "w": 0, "arr": [1, 0], "o": {"p": 1}}})
        for patch, want_changed in (({"v": 1}, False), ({"v": True}, True), ({"v": True}, False), ({"v": 1.0}, True), ({"v": 1.0}, False),
                                    ({"w": False}, True), ({"w": 0}, True), ({"w": 0}, False),
                                    ({"arr": [True, 0]}, True), ({"arr": [True, 0]}, False), ({"o": {"p": True}}, True), ({"o": {"p": True}}, False)):
            _, ch = self.s.apply({K: patch}, merge=True)
            self.assertEqual(bool(ch), want_changed, f"patch {patch}")
        # the JSON that went to disk keeps the types
        d = json.loads(self.path.read_text())["state"][K]
        self.assertEqual((d["v"], d["w"], d["arr"], d["o"]["p"]), (1.0, 0, [True, 0], True))
        self.assertIs(d["arr"][0], True)
        self.assertIs(d["o"]["p"], True)
        self.assertIsInstance(d["v"], float)
        self.assertIsInstance(d["w"], int)

    def test_patch_cannot_create_a_value_over_the_limit_even_in_small_steps(self):
        chunk = "x" * 8000
        n = 0
        with self.assertRaises(lab_state.LabStateError):
            for i in range(12):  # 12 x 8 KB > 64 KiB: each patch is small, the merged value is not
                self.s.apply({K: {f"k{i}": chunk}}, merge=True)
                n += 1
        self.assertEqual(n, 8, "the 9th chunk is the first over 64 KiB")
        v = self.s.read()
        self.assertEqual(len(v["state"][K]), 8)
        self.assertEqual(v["version"], 8, "the refused patch kept the version")
        self.assertEqual(lab_state.LabState(self.path).read(), v, "and the file")

    def test_limit_is_exact_at_the_boundary_after_a_merge(self):
        base = len(json.dumps({"a": ""}, separators=(",", ":")))
        self.s.apply({K: {"a": "x" * (lab_state.MAX_VALUE - base)}}, merge=True)  # exactly MAX_VALUE bytes
        self.assertEqual(len(json.dumps(self.s.read()["state"][K], separators=(",", ":")).encode()), lab_state.MAX_VALUE)
        with self.assertRaises(lab_state.LabStateError):
            self.s.apply({K: {"a": "x" * (lab_state.MAX_VALUE - base + 1)}}, merge=True)
        with self.assertRaises(lab_state.LabStateError):
            self.s.apply({K: {"b": 1}}, merge=True)  # one more param pushes the (already full) value over
        self.s.apply({K: {"a": None, "b": 1}}, merge=True)  # but a patch that shrinks it is fine
        self.assertEqual(self.s.read()["state"][K], {"b": 1})

    def test_multibyte_text_is_counted_in_bytes_after_a_merge(self):
        with self.assertRaises(lab_state.LabStateError):
            self.s.apply({K: {"t": "שלום" * 9000}}, merge=True)  # 36k characters, ~64.5 KiB of UTF-8
        self.assertEqual(self.s.read()["version"], 0)

    def test_second_key_over_the_limit_leaves_the_first_unapplied(self):
        self.s.apply({"swlab:one": {"a": 1}})
        self.s.apply({"swlab:big": {"a": "x" * 60000}})
        with self.assertRaises(lab_state.LabStateError):
            self.s.apply({"swlab:one": {"b": 2}, "swlab:big": {"c": "y" * 6000}}, merge=True)
        self.assertEqual(self.s.read()["state"]["swlab:one"], {"a": 1}, "one request is one transaction")
        self.assertEqual(self.s.read()["version"], 2)

    def test_key_count_limit_through_patches(self):
        for i in range(lab_state.MAX_KEYS):
            self.s.apply({f"swlab:k{i}": {"a": 1}}, merge=True)
        with self.assertRaises(lab_state.LabStateError):
            self.s.apply({"swlab:one-too-many": {"a": 1}}, merge=True)
        self.assertEqual(self.s.apply({"swlab:k0": {"b": 2}}, merge=True)[1], ["swlab:k0"], "an existing key still takes patches at the limit")
        self.assertEqual(self.s.apply({"swlab:k1": None, "swlab:fresh": {"a": 1}}, merge=True)[1], ["swlab:k1", "swlab:fresh"],
                         "a delete in the same request makes room for a new key")

    def test_total_size_limit_through_patches(self):
        # 17 keys x ~63 KB > 1 MiB
        n = 0
        with self.assertRaises(lab_state.LabStateError):
            for i in range(20):
                self.s.apply({f"swlab:big{i}": {"a": "x" * 63000}}, merge=True)
                n += 1
        self.assertLess(n, 20)
        before = self.s.read()
        self.assertEqual(lab_state.LabState(self.path).read(), before)
        self.assertLessEqual(self.path.stat().st_size, lab_state.MAX_TOTAL + 4096)

    def test_write_failure_changes_nothing_and_the_retry_lands(self):
        self.s.apply({K: {"a": 1}})
        with mock.patch("lab_state.os.replace", side_effect=OSError("disk full")), self.assertLogs("bridge.lab_state", "ERROR"):
            with self.assertRaises(OSError):
                self.s.apply({K: {"b": 2}}, merge=True)
        self.assertEqual(self.s.read(), {"version": 1, "state": {K: {"a": 1}}}, "memory untouched")
        self.assertEqual(lab_state.LabState(self.path).read(), {"version": 1, "state": {K: {"a": 1}}}, "file untouched")
        self.assertEqual(self.s.apply({K: {"b": 2}}, merge=True), (2, [K]), "the same patch again is applied once")

    def test_threads_patching_one_key_lose_nothing(self):
        errs = []

        def worker(t):
            try:
                for i in range(25):
                    self.s.apply({K: {f"t{t}p{i}": i}}, who=f"t{t}", merge=True)
            except Exception as e:  # noqa: BLE001
                errs.append(e)

        ths = [threading.Thread(target=worker, args=(t,)) for t in range(8)]
        for t in ths:
            t.start()
        for t in ths:
            t.join()
        self.assertEqual(errs, [])
        st = self.s.read()
        self.assertEqual(len(st["state"][K]), 200, "every param of every thread is there")
        self.assertEqual(st["version"], 200, "one version per changing patch")
        self.assertEqual(lab_state.LabState(self.path).read(), st)

    def test_set_after_patches_replaces_and_patch_after_set_merges(self):
        self.s.apply({K: {"a": 1}}, merge=True)
        self.s.apply({K: {"b": 2}}, merge=True)
        self.s.apply({K: {"c": 3}})  # an old page's whole-value write: replaces (its documented price)
        self.assertEqual(self.s.read()["state"][K], {"c": 3})
        self.s.apply({K: {"d": 4}}, merge=True)
        self.assertEqual(self.s.read()["state"][K], {"c": 3, "d": 4})

    def test_old_null_param_survives_a_restart_and_a_neighbour_patch(self):
        self.s.apply({K: {"a": None, "b": 1}})
        self.assertEqual(self.s.read()["state"][K], {"a": None, "b": 1}, "a whole-value write may store a null param")
        s2 = lab_state.LabState(self.path)
        s2.apply({K: {"b": 2}}, merge=True)
        self.assertEqual(s2.read()["state"][K], {"a": None, "b": 2})

    def test_top_level_value_kinds(self):
        self.s.apply({"swlab:scene": "inferno", "swlab:open": True, "swlab:n": 0, "swlab:arr": [None, 1]}, merge=True)
        self.assertEqual(self.s.read()["state"], {"swlab:scene": "inferno", "swlab:open": True, "swlab:n": 0, "swlab:arr": [None, 1]})
        self.s.apply({"swlab:open": False, "swlab:n": 0.5, "swlab:scene": {"a": 1}}, merge=True)
        self.assertEqual(self.s.read()["state"]["swlab:scene"], {"a": 1}, "string -> object")
        self.s.apply({"swlab:scene": "storm"}, merge=True)
        self.assertEqual(self.s.read()["state"]["swlab:scene"], "storm", "object -> string")
        self.assertEqual(self.s.apply({"swlab:scene": {}}, merge=True)[1], ["swlab:scene"], "string -> {} is a change")
        self.assertEqual(self.s.read()["state"]["swlab:scene"], {})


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

    async def j(self, method, **kw):
        async with self.http.request(method, self.url, **kw) as r:
            return r.status, await r.json()

    async def test_patch_beats_set_and_key_value_in_one_body(self):
        await self.j("PUT", json={"set": {K: {"a": 1, "b": 2}}})
        st, body = await self.j("PUT", json={"patch": {K: {"c": 3}}, "set": {K: {"z": 9}}, "key": K, "value": 5})
        self.assertEqual(st, 200)
        self.assertEqual(self.hub.lab_state.read()["state"][K], {"a": 1, "b": 2, "c": 3}, "a body with patch is a patch; the rest is ignored")

    async def test_both_verbs_and_the_answer(self):
        for verb in ("PUT", "POST"):
            st, body = await self.j(verb, json={"patch": {K: {verb: 1}}, "who": verb})
            self.assertEqual((st, body["ok"], body["changed"]), (200, True, [K]))
        self.assertEqual(self.hub.lab_state.read()["state"][K], {"PUT": 1, "POST": 1})
        st, body = await self.j("PUT", json={"patch": {K: {"PUT": 1}}})
        self.assertEqual((st, body["changed"], body["version"]), (200, [], 2), "a no-op patch answers ok with no change and the same version")

    async def test_a_bad_key_anywhere_applies_nothing(self):
        await self.j("PUT", json={"patch": {K: {"a": 1}}})
        st, _ = await self.j("PUT", json={"patch": {K: {"b": 2}, "evil": {"x": 1}}})
        self.assertEqual(st, 400)
        self.assertEqual(self.hub.lab_state.read(), {"version": 1, "state": {K: {"a": 1}}})

    async def test_bad_patch_shapes(self):
        for body in ({"patch": "str"}, {"patch": 5}, {"patch": None}, {"patch": []}, {"patch": {}}, {"patch": [K]}):
            st, _ = await self.j("PUT", json=body)
            self.assertEqual(st, 400, f"{body}")
        self.assertEqual(self.hub.lab_state.read()["version"], 0)

    async def test_top_level_null_patch_deletes_the_key(self):
        await self.j("PUT", json={"set": {K: {"a": 1}}})
        st, body = await self.j("PUT", json={"patch": {K: None}})
        self.assertEqual((st, body["changed"]), (200, [K]))
        self.assertNotIn(K, self.hub.lab_state.read()["state"])

    async def test_patch_with_nan_is_refused_or_stored_as_valid_json(self):
        # json.loads accepts the literal NaN, which a browser's JSON.parse then cannot read back from GET /lab/state for ANY device.
        # JSON.stringify(NaN) is null in the lab, so the lab cannot send it; this guards the shape of whatever the route does (card 1260).
        for body in ('{"patch": {"swlab:p:fx": {"a": NaN}}}', '{"set": {"swlab:p:fx": {"a": Infinity}}}', '{"key": "swlab:p:fx", "value": -Infinity}',
                     '{"patch": {"swlab:p:fx": {"deep": [1, {"x": NaN}]}}}'):
            async with self.http.put(self.url, data=body, headers={"content-type": "application/json"}) as r:
                st = r.status
            async with self.http.get(self.url) as r:
                txt = await r.text()
            self.assertEqual(st, 400, f"{body}: PUT {st}")
            json.loads(txt, parse_constant=lambda c: self.fail(f"{body}: GET serves {c}: {txt[:120]!r}"))
        self.assertEqual(self.hub.lab_state.read()["version"], 0)

    async def test_very_deep_patch_is_a_400_not_a_500(self):
        for depth in (3000, 200, 65):
            deep = "1"
            for _ in range(depth):
                deep = '{"n":' + deep + "}"
            for body in ('{"patch": {"swlab:p:fx": ' + deep + "}}", '{"set": {"swlab:p:fx": ' + deep + "}}", '{"key": "swlab:p:fx", "value": ' + deep + "}"):
                async with self.http.put(self.url, data=body, headers={"content-type": "application/json"}) as r:
                    st = r.status
                self.assertEqual(self.hub.lab_state.read()["version"], 0, f"depth {depth}: nothing stored")
                self.assertEqual(st, 400, f"depth {depth} {body[:12]}: HTTP {st}")
        # a merge that only becomes too deep on top of the stored value is refused too, and a normal depth still works
        st, _ = await self.j("PUT", json={"set": {K: {"a": {"b": 1}}}})
        self.assertEqual(st, 200)
        deep = 1
        for _ in range(lab_state.MAX_DEPTH):
            deep = {"n": deep}
        st, _ = await self.j("PUT", json={"patch": {K: deep}})
        self.assertEqual(st, 200, "MAX_DEPTH nested objects are fine")
        st, _ = await self.j("PUT", json={"patch": {K: {"n": deep}}})
        self.assertEqual(st, 400, "one level more is refused")


class NonJsonValues(unittest.TestCase):
    """LabState.apply itself (not only the route) never stores what JSON cannot carry (card 1260)."""

    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.s = lab_state.LabState(Path(self.dir.name) / "lab-state.json")

    def tearDown(self):
        self.dir.cleanup()

    def test_nan_and_infinity_refused(self):
        for v in (float("nan"), float("inf"), {"a": [float("-inf")]}):
            for merge in (False, True):
                with self.assertRaises(lab_state.LabStateError, msg=f"{v} merge={merge}"):
                    self.s.apply({K: v}, merge=merge)
        self.assertEqual(self.s.read()["version"], 0)
        self.assertFalse(self.s.path.exists())

    def test_too_deep_refused_without_recursion(self):
        deep = 1
        for _ in range(50000):
            deep = {"n": deep}
        for merge in (False, True):
            with self.assertRaises(lab_state.LabStateError):
                self.s.apply({K: deep}, merge=merge)
        self.assertEqual(self.s.read()["version"], 0)

if __name__ == "__main__":
    unittest.main()
