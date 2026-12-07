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


if __name__ == "__main__":
    unittest.main()
