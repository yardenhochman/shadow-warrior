#!/usr/bin/env python3
# /// script
# requires-python = ">=3.10"
# dependencies = ["aiohttp>=3.9", "bleak>=1.1.0", "pyyaml>=6"]
# ///
"""Bag BLE loop must survive a call that never returns: `uv run simulator/live/test_bag_hang.py`.

Fake `bleak` module only (no adapter touched). Regression of 7.12: the BlueZ adapter was power-cycled
mid-scan, find_device_by_name never returned and the bag sat in "scanning" forever.
"""
import asyncio
import logging
import sys
import types
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import bridge  # noqa: E402


class FakeHub:
    def broadcast_status(self):
        pass

    def broadcast(self, _msg):
        pass


class Scanner:
    calls = 0
    release = None

    @classmethod
    async def find_device_by_name(cls, _name, timeout=10):
        cls.calls += 1
        if cls.calls == 1:
            # Adapter vanished: never returns and ignores cancellation (worst case) until the test
            # releases it in its cleanup.
            while not cls.release.is_set():
                try:
                    await asyncio.wait_for(cls.release.wait(), 3600)
                except asyncio.CancelledError:
                    pass
        return None  # later scans: bag simply not found


class BagHangTest(unittest.IsolatedAsyncioTestCase):
    async def test_hung_scan_is_abandoned_and_loop_scans_again(self):
        Scanner.calls = 0
        Scanner.release = asyncio.Event()
        fake = types.ModuleType("bleak")
        fake.BleakScanner, fake.BleakClient = Scanner, object
        saved = sys.modules.get("bleak")
        sys.modules["bleak"] = fake
        bag = bridge.Bag(FakeHub(), 2.0, 0.8)
        bag.SCAN_BOUND, bag.BACKOFF_MIN, bag.BACKOFF_MAX = 0.2, 0.05, 0.05
        try:
            with self.assertLogs(bridge.log, level=logging.WARNING) as logs:
                task = asyncio.create_task(bag.run())
                for _ in range(100):
                    if Scanner.calls >= 2:
                        break
                    await asyncio.sleep(0.05)
                self.assertGreaterEqual(Scanner.calls, 2, f"loop stuck after the hung scan, state={bag.state}")
                self.assertFalse(task.done())
                task.cancel()
                with self.assertRaises(asyncio.CancelledError):
                    await task
            self.assertTrue(any("scan hung, retrying" in m for m in logs.output), logs.output)
        finally:
            Scanner.release.set()
            task.cancel()
            if saved is None:
                del sys.modules["bleak"]
            else:
                sys.modules["bleak"] = saved


class Dev:
    address = "AA:BB"


async def _stuck():
    """A call that ignores cancellation until the test ends (worst case)."""
    while not _stuck.release.is_set():
        try:
            await asyncio.wait_for(_stuck.release.wait(), 3600)
        except asyncio.CancelledError:
            pass


class EdgeTest(unittest.IsolatedAsyncioTestCase):
    """Other hang points and failure shapes. `mode` picks what misbehaves."""

    def setUp(self):
        _stuck.release = asyncio.Event()
        self.scans = 0
        self.log_calls = []
        test = self

        class Client:
            def __init__(self, dev, disconnected_callback=None, timeout=None):
                self.is_connected = False

            async def connect(self):
                test.log_calls.append("connect")
                if test.mode == "connect":
                    await _stuck()
                self.is_connected = True

            async def write_gatt_char(self, *_a, **_k):
                test.log_calls.append("write")

            async def start_notify(self, *_a):
                test.log_calls.append("notify")
                if test.mode in ("notify", "notify+disc"):
                    await _stuck()

            async def disconnect(self):
                test.log_calls.append("disconnect")
                if test.mode == "notify+disc":
                    await _stuck()

        class Scanner:
            @staticmethod
            async def find_device_by_name(_n, timeout=10):
                test.scans += 1
                if test.mode == "scan-raise":
                    raise OSError("adapter gone")
                if test.mode == "scan-swallow" and test.scans == 1:
                    await _stuck()
                if test.mode == "normal":
                    return None
                return Dev()

        fake = types.ModuleType("bleak")
        fake.BleakScanner, fake.BleakClient = Scanner, Client
        self.saved = sys.modules.get("bleak")
        sys.modules["bleak"] = fake
        self.bag = bridge.Bag(FakeHub(), 2.0, 0.8)
        self.bag.SCAN_BOUND = self.bag.CONNECT_BOUND = self.bag.IO_BOUND = self.bag.CLOSE_BOUND = 0.15
        self.bag.BACKOFF_MIN = self.bag.BACKOFF_MAX = 0.05

    def tearDown(self):
        _stuck.release.set()
        if self.saved is None:
            del sys.modules["bleak"]
        else:
            sys.modules["bleak"] = self.saved

    async def _run(self, until, secs=3):
        task = asyncio.create_task(self.bag.run())
        try:
            with self.assertLogs(bridge.log, level=logging.INFO) as logs:
                for _ in range(int(secs / 0.02)):
                    if until():
                        break
                    await asyncio.sleep(0.02)
                alive = not task.done()
        finally:
            task.cancel()
        t0 = asyncio.get_running_loop().time()
        with self.assertRaises(asyncio.CancelledError):
            await task
        self.assertLess(asyncio.get_running_loop().time() - t0, 0.5, "cancel was not prompt")
        self.assertTrue(alive, "run() exited")
        return logs.output

    async def test_scanner_raises_loop_survives_and_reports_error(self):
        self.mode = "scan-raise"
        out = await self._run(lambda: self.scans >= 3)
        self.assertGreaterEqual(self.scans, 3)
        self.assertTrue(any("loop error, retrying" in m for m in out), out)

    async def test_scanner_swallowing_cancel_is_abandoned(self):
        self.mode = "scan-swallow"
        out = await self._run(lambda: self.scans >= 2)
        self.assertGreaterEqual(self.scans, 2)
        self.assertTrue(any("scan hung" in m for m in out), out)

    async def test_hung_connect_is_abandoned_and_rescans(self):
        self.mode = "connect"
        out = await self._run(lambda: self.scans >= 2)
        self.assertGreaterEqual(self.scans, 2)
        self.assertTrue(any("connect hung" in m for m in out), out)
        self.assertIn("disconnect", self.log_calls)

    async def test_hung_notify_then_hung_disconnect_still_rescans(self):
        self.mode = "notify+disc"
        out = await self._run(lambda: self.scans >= 2)
        self.assertGreaterEqual(self.scans, 2)
        self.assertTrue(any("subscribe hung" in m for m in out), out)
        self.assertTrue(any("disconnect hung" in m for m in out), out)

    async def test_normal_not_found_has_no_hang_or_error_logs(self):
        self.mode = "normal"
        out = await self._run(lambda: self.scans >= 3)
        self.assertFalse(any("hung" in m or "loop error" in m for m in out), out)
        self.assertEqual(self.bag.state, "not found")


if __name__ == "__main__":
    unittest.main()
