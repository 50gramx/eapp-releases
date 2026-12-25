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


class LibraryPublished(unittest.TestCase):
    """The library's last step starts this workflow: that run must not see the library as waiting."""

    def jobs(self, steps):
        def fake(args):
            if "/jobs?" in args[0]:
                return ["ios-lib\tin_progress\tmacos-latest\t" + steps]
            return ["7\t" + EPND] if "status=in_progress" in args[0] else []

        real, ib.gh_json = ib.gh_json, fake
        os.environ["GITHUB_REPOSITORY"] = "o/r"
        try:
            return ib.live_jobs()
        finally:
            ib.gh_json = real

    def test_still_building_is_waiting(self):
        for steps in ("", "Set up job|Build the library"):
            self.assertTrue(ib.gate(self.jobs(steps))[0])

    def test_published_is_not_waiting_and_holds_no_mac(self):
        self.assertEqual(self.jobs("Build the library|" + ib.LIBRARY_PUBLISHED_STEP), [])

    def test_the_step_is_in_the_workflow(self):
        here = os.path.dirname(os.path.abspath(__file__))
        with open(os.path.join(here, "workflows", "build-epnd.yml"), encoding="utf-8") as f:
            self.assertIn("- name: " + ib.LIBRARY_PUBLISHED_STEP + "\n", f.read())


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
