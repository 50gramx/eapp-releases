"""Tests for the Mac gate and failed-build memory in ios_brands.py.

Run with `python3 .github/ios_brands_test.py` (no network: the GitHub calls are not made).
"""
import json
import os
import tempfile
import unittest

import ios_brands as ib


def job(path, name, status="queued", macos=True):
    return {"path": path, "name": name, "macos": macos, "status": status}


IOS = ".github/workflows/build-eapp-ios.yml"
EPND = ".github/workflows/build-epnd.yml"


class Gate(unittest.TestCase):
    def test_library_waiting_is_seen(self):
        library, inflight, ios, mac = ib.gate([job(EPND, "ios-lib")])
        self.assertTrue(library)
        self.assertEqual((inflight, ios, mac), (set(), 0, 1))

    def test_no_library_job_means_not_waiting(self):
        library, _, _, _ = ib.gate([job(IOS, "build (portfolio)", "in_progress")])
        self.assertFalse(library)

    def test_same_name_in_another_workflow_is_not_the_library(self):
        library, _, _, _ = ib.gate([job(IOS, "ios-lib")])
        self.assertFalse(library)

    def test_brands_in_flight_and_mac_count(self):
        jobs = [
            job(IOS, "build (portfolio)", "in_progress"),
            job(IOS, "build (identity)", "queued"),
            job("build-eapp-macos.yml", "build", "in_progress"),
            job(EPND, "check", "queued", macos=False),
        ]
        library, inflight, ios, mac = ib.gate(jobs)
        self.assertFalse(library)
        self.assertEqual(inflight, {"portfolio", "identity"})
        self.assertEqual(ios, 2)
        self.assertEqual(mac, 3)  # the ubuntu job is not counted


class AppSlots(unittest.TestCase):
    def test_library_waiting_means_no_app(self):
        self.assertEqual(ib.app_slots(True, 0, 0), 0)

    def test_window_23_dec_queued_apps_leave_no_slot_for_the_library(self):
        # 03:06 UTC: one app building, one queued; the library is queued too.
        self.assertEqual(ib.app_slots(False, 2, 2), 0)

    def test_one_app_at_a_time_and_never_past_the_mac_limit(self):
        self.assertEqual(ib.app_slots(False, 0, 0), 1)
        self.assertEqual(ib.app_slots(False, 1, 1), 0)
        self.assertEqual(ib.app_slots(False, 0, ib.MAC_RUNNERS), 0)


class FailureMemory(unittest.TestCase):
    def setUp(self):
        self._cwd = os.getcwd()
        self._dir = tempfile.TemporaryDirectory()
        os.chdir(self._dir.name)
        os.makedirs(ib.FAILURES)

    def tearDown(self):
        os.chdir(self._cwd)
        self._dir.cleanup()

    def write(self, brand, rec):
        with open(os.path.join(ib.FAILURES, brand + ".json"), "w", encoding="utf-8") as f:
            json.dump(rec, f)

    def test_no_record_never_skips(self):
        self.assertFalse(ib.repeatedly_failed("elastic", "fp1"))

    def test_skips_only_at_the_limit_with_the_same_inputs(self):
        self.write("elastic", {"fingerprint": "fp1", "count": ib.FAIL_LIMIT - 1})
        self.assertFalse(ib.repeatedly_failed("elastic", "fp1"))
        self.write("elastic", {"fingerprint": "fp1", "count": ib.FAIL_LIMIT})
        self.assertTrue(ib.repeatedly_failed("elastic", "fp1"))

    def test_changed_inputs_are_tried_again(self):
        self.write("elastic", {"fingerprint": "fp1", "count": 9})
        self.assertFalse(ib.repeatedly_failed("elastic", "fp2"))

    def test_empty_fingerprint_never_skips(self):
        self.write("elastic", {"fingerprint": "", "count": 9})
        self.assertFalse(ib.repeatedly_failed("elastic", ""))


if __name__ == "__main__":
    unittest.main()
