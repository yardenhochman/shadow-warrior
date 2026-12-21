#!/usr/bin/env python3
# /// script
# requires-python = ">=3.10"
# dependencies = ["aiohttp>=3.9", "bleak>=1.1.0", "pyyaml>=6"]
# ///
"""Independent limit tests (21.12) of lab_state's depth / non-finite checks (board card 1260): `uv run simulator/live/test_lab_state_limits.py`.
Depth exactly MAX_DEPTH vs one more through every body shape, lists counting as levels, mixed list/dict nesting, merge results that only
become too deep on top of the stored value, NaN / Infinity inside arrays and as a bare `value`, 1e999, very wide values, a stored value
that is already too deep (old file), `__proto__` keys, and the HTTP route's answers. In-process bridge app on an OS-picked port, temp
state dir; never 8091. A FAIL names the defect. A bug this still misses: the real aiohttp body-size limit (1 MiB, HTTP 413) at the proxy.
"""
import json
import sys
import tempfile
import time
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import lab_state  # noqa: E402
from bridge import Hub, Wled, make_app  # noqa: E402
import aiohttp  # noqa: E402
from aiohttp import web  # noqa: E402

K = "swlab:p:fx"
D = lab_state.MAX_DEPTH


def nest_dict(n, leaf=1):
    v = leaf
    for _ in range(n):
        v = {"n": v}
    return v


def nest_list(n, leaf=1):
    v = leaf
    for _ in range(n):
        v = [v]
    return v


def depth_of(v):
    d, stack = 0, [(v, 1)]
    while stack:
        x, n = stack.pop()
        if isinstance(x, (dict, list)):
            d = max(d, n)
            stack.extend((y, n + 1) for y in (x.values() if isinstance(x, dict) else x))
    return d


def nest_mixed(n, leaf=1):
    v = leaf
    for i in range(n):
        v = {"n": v} if i % 2 else [v]
    return v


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
        port = site._server.sockets[0].getsockname()[1]
        self.assertNotEqual(port, 8091)
        self.url = f"http://127.0.0.1:{port}/lab/state"
        self.http = aiohttp.ClientSession()

    async def asyncTearDown(self):
        await self.http.close()
        await self.runner.cleanup()
        self.dir.cleanup()

    async def raw(self, body, method="PUT"):
        async with self.http.request(method, self.url, data=body, headers={"content-type": "application/json"}) as r:
            return r.status, await r.text()

    async def j(self, body, method="PUT"):
        st, txt = await self.raw(json.dumps(body), method)
        return st, json.loads(txt)

    def stored(self):
        return self.hub.lab_state.read()["state"]

    async def test_depth_exact_boundary_all_shapes_and_bodies(self):
        # expected: nesting of exactly MAX_DEPTH containers is stored (200) via {patch}, {set}, {key,value}; one more is refused (400), nothing changes
        for name, mk in (("dict", nest_dict), ("list", nest_list), ("mixed", nest_mixed)):
            for kind in ("patch", "set", "kv"):
                body = lambda v: ({"patch": {K: v}} if kind == "patch" else {"set": {K: v}} if kind == "set" else {"key": K, "value": v})
                await self.j({"key": K, "value": None})
                st, _ = await self.j(body(mk(D)))
                self.assertEqual(st, 200, f"{name}/{kind}: {D} levels must be stored")
                before = self.hub.lab_state.read()
                st, _ = await self.j(body(mk(D + 1)))
                self.assertEqual(st, 400, f"{name}/{kind}: {D + 1} levels must be refused")
                self.assertEqual(self.hub.lab_state.read(), before, f"{name}/{kind}: a refused write changes nothing")

    async def test_list_levels_count_in_a_merge_result(self):
        # stored {a: [[...]]} 20 deep in a list; a patch adding a sibling stays under the limit; a patch that replaces the list with 33 is refused
        await self.j({"set": {K: {"a": nest_list(D - 1)}}})
        st, _ = await self.j({"patch": {K: {"b": nest_dict(D - 1)}}})
        self.assertEqual(st, 200, "a sibling branch of depth D (dict inside the object = D levels) is fine")
        st, _ = await self.j({"patch": {K: {"b": nest_dict(D)}}})
        self.assertEqual(st, 400, "a branch of D+1 under the top object is D+2 levels: refused")

    async def test_merge_result_never_exceeds_the_deeper_of_stored_and_patch(self):
        # a merge is path-wise, so stored (<= D) and patch (<= D) can never merge into > D: the post-merge _check is a backstop only.
        await self.j({"set": {K: {"a": nest_dict(D - 1)}}})
        st, _ = await self.j({"patch": {K: {"a": {"x": nest_dict(D - 2)}, "b": nest_list(D - 1)}}})
        self.assertEqual(st, 200)
        self.assertLessEqual(depth_of(self.stored()[K]), D)

    async def test_nan_infinity_in_every_position(self):
        for lit in ("NaN", "Infinity", "-Infinity", "1e999", "-1e999"):
            bodies = [
                '{"patch": {"%s": {"a": %s}}}' % (K, lit),
                '{"patch": {"%s": [%s]}}' % (K, lit),
                '{"patch": {"%s": {"a": [1, [2, %s]]}}}' % (K, lit),
                '{"set": {"%s": [%s]}}' % (K, lit),
                '{"key": "%s", "value": %s}' % (K, lit),
                '{"patch": {"%s": %s}}' % (K, lit),
                '{"set": {"%s": %s, "swlab:ok": 1}}' % (K, lit),
            ]
            for b in bodies:
                st, _ = await self.raw(b)
                self.assertEqual(st, 400, f"{b}: HTTP {st}")
        self.assertEqual(self.hub.lab_state.read()["version"], 0, "nothing was stored")
        async with self.http.get(self.url) as r:
            json.loads(await r.text(), parse_constant=lambda c: self.fail(f"GET serves {c}"))

    async def test_nan_from_a_merge_cannot_appear_and_a_stored_nan_is_not_served(self):
        # a stored value cannot hold NaN by construction; apply() with a float nan arriving as Python object (not via JSON) is refused too
        with self.assertRaises(lab_state.LabStateError):
            self.hub.lab_state.apply({K: {"a": [float("nan")]}})
        with self.assertRaises(lab_state.LabStateError):
            self.hub.lab_state.apply({K: {"a": float("inf")}}, merge=True)
        self.assertEqual(self.hub.lab_state.read()["version"], 0)

    async def test_bool_and_big_numbers_are_still_fine(self):
        for v in (True, False, 0, -0.0, 10**30, 1.7976931348623157e308, "", [], {}, [[]], {"a": {}}):
            st, _ = await self.j({"key": K, "value": v})
            self.assertEqual(st, 200, f"{v!r}")

    async def test_wide_values_are_fast_and_bounded(self):
        # wide, not deep: the iterative check must stay linear and the size cap must still answer 400
        wide_list = "[" + ",".join(["1"] * 200000) + "]"
        wide_dict = "{" + ",".join('"k%d":1' % i for i in range(30000)) + "}"
        for body in ('{"patch": {"%s": %s}}' % (K, wide_list), '{"patch": {"%s": %s}}' % (K, wide_dict)):
            t = time.time()
            st, _ = await self.raw(body)
            self.assertEqual(st, 400, "over 64 KiB is refused")
            self.assertLess(time.time() - t, 5, "refusal must not be slow")
        ok = '{"patch": {"%s": {"a": [%s]}}}' % (K, ",".join(["1"] * 5000))
        st, _ = await self.raw(ok)
        self.assertEqual(st, 200)
        self.assertEqual(len(self.stored()[K]["a"]), 5000)

    async def test_extremely_deep_body_is_a_400(self):
        # 100000 levels = ~600 KB body (under aiohttp's 1 MiB client_max_size): json.loads raises RecursionError -> 400, bridge keeps serving
        deep = '{"n":' * 100000 + "1" + "}" * 100000
        for body in ('{"patch": {"%s": %s}}' % (K, deep), '{"set": {"%s": %s}}' % (K, deep), '{"key": "%s", "value": %s}' % (K, deep),
                     '[' * 100000 + ']' * 100000):
            st, _ = await self.raw(body)
            self.assertEqual(st, 400, f"HTTP {st}")
        st, _ = await self.j({"key": K, "value": 1})
        self.assertEqual(st, 200, "the bridge still serves after the deep bodies")

    async def test_deep_array_of_nulls_and_unicode_are_fine(self):
        st, _ = await self.j({"patch": {K: {"a": [None, [None, [None]]], "é": "ü", "__proto__": {"x": 1}, "constructor": {"y": 2}}}})
        self.assertEqual(st, 200)
        self.assertEqual(self.stored()[K]["__proto__"], {"x": 1})
        async with self.http.get(self.url) as r:
            txt = await r.text()
        self.assertIn('"__proto__"', txt)

    async def test_bad_top_level_keys_with_proto(self):
        for key in ("__proto__", "constructor", "swlab:", "swlab:" + "a" * 121, "SWLAB:x", "swlab:a b", "swlab:\u00e9"):
            st, _ = await self.j({"patch": {key: {"a": 1}}})
            self.assertEqual(st, 400, key)
        for key in ("swlab:__proto__", "swlab:" + "a" * 120):
            st, _ = await self.j({"patch": {key: {"a": 1}}})
            self.assertEqual(st, 200, key)

    async def test_stored_value_already_too_deep_in_an_old_file_patches_to_it_are_refused(self):
        # a file written by the bridge before the depth limit (up to ~900 levels was accepted): the bridge must start, serve it, and
        # still let the other keys be written and the deep key be deleted or replaced
        self.dir2 = tempfile.TemporaryDirectory()
        p = Path(self.dir2.name) / "lab-state.json"
        p.write_text(json.dumps({"version": 5, "state": {K: nest_dict(500), "swlab:other": {"a": 1}}}))
        ls = lab_state.LabState(p)
        self.assertIn(K, ls.read()["state"], "an old deep value is loaded")
        ls.apply({"swlab:other": {"b": 2}}, merge=True)
        self.assertEqual(ls.read()["state"]["swlab:other"], {"a": 1, "b": 2}, "other keys stay writable")
        try:
            ls.apply({K: {"m": 1}}, merge=True)
            patched = True
        except lab_state.LabStateError:
            patched = False
        self.assertFalse(patched, "documented limit: a patch to an old too-deep key is refused (the merged value is still too deep); only a whole replace or delete gets out")
        self.dir2.cleanup()

    async def test_stored_deep_value_replace_and_delete_still_work(self):
        self.dir2 = tempfile.TemporaryDirectory()
        p = Path(self.dir2.name) / "lab-state.json"
        p.write_text(json.dumps({"version": 5, "state": {K: nest_dict(500)}}))
        ls = lab_state.LabState(p)
        ls.apply({K: {"fresh": 1}})                       # whole replace
        self.assertEqual(ls.read()["state"][K], {"fresh": 1})
        p.write_text(json.dumps({"version": 6, "state": {K: nest_dict(500)}}))
        ls = lab_state.LabState(p)
        ls.apply({K: None}, merge=True)
        self.assertNotIn(K, ls.read()["state"])
        self.dir2.cleanup()


if __name__ == "__main__":
    unittest.main()
