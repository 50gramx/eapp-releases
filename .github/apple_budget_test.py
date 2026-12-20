"""Tests for apple_budget.py: run with `python3 .github/apple_budget_test.py`."""
import datetime as dt
import json
import os
import tempfile
import unittest

import apple_budget as ab

UTC = dt.timezone.utc


def ev(kind, at, channel="nightly", brand="evo", wait=None):
    return {"event": kind, "at": at, "channel": channel, "brand": brand, "wait_seconds": wait}


class ParseWait(unittest.TestCase):
    def test_apple_message(self):
        msg = "Upload limit reached. The upload limit for your account has been reached. Please wait 1 day and try again."
        self.assertEqual(ab.parse_wait_seconds(msg), 86400)

    def test_hours_and_none(self):
        self.assertEqual(ab.parse_wait_seconds("please wait 3 hours"), 3 * 3600)
        self.assertIsNone(ab.parse_wait_seconds("Upload limit reached"))


class Hold(unittest.TestCase):
    def test_stated_wait(self):
        t = dt.datetime(2026, 12, 20, 12, 7, tzinfo=UTC)
        evs = [ev("refused", t, wait=86400)]
        self.assertEqual(ab.hold_until(evs), t + dt.timedelta(days=1))

    def test_no_wait_means_next_utc_midnight(self):
        t = dt.datetime(2026, 12, 20, 12, 7, tzinfo=UTC)
        self.assertEqual(ab.hold_until([ev("refused", t, wait=None)]),
                         dt.datetime(2026, 12, 21, tzinfo=UTC))

    def test_no_refusal_no_hold(self):
        self.assertIsNone(ab.hold_until([ev("accepted", dt.datetime(2026, 12, 20, tzinfo=UTC))]))


class Budget(unittest.TestCase):
    def test_bootstrap_until_a_refusal(self):
        now = dt.datetime(2026, 12, 21, 13, tzinfo=UTC)
        remaining, text = ab.nightly_remaining([], now, bootstrap=36, weekly_stable_brands=0)
        self.assertEqual(remaining, 36)
        self.assertIn("bootstrap", text)

    def test_learned_capacity_from_accepted_before_refusal(self):
        r = dt.datetime(2026, 12, 20, 12, 0, tzinfo=UTC)
        evs = [ev("accepted", r - dt.timedelta(hours=h)) for h in range(1, 41)]  # 40 accepted
        evs.append(ev("accepted", r - dt.timedelta(days=2)))  # outside the 24 h window
        evs.append(ev("refused", r, wait=86400))
        cap, src = ab.capacity(evs, bootstrap=36)
        self.assertEqual(cap, 24)  # uploads 1..24 h before the refusal are in its 24 h window
        self.assertIn("learned", src)

    def test_reserve_is_busiest_measured_weekly_stable_day(self):
        d = dt.datetime(2026, 12, 14, 9, tzinfo=UTC)
        evs = [ev("accepted", d, channel="weekly") for _ in range(5)] + \
              [ev("accepted", d + dt.timedelta(days=7), channel="stable")]
        res, _ = ab.reserve(evs, weekly_stable_brands=99)
        self.assertEqual(res, 5)
        self.assertEqual(ab.reserve([], weekly_stable_brands=7)[0], 7)

    def test_nightly_stops_at_capacity_minus_reserve_minus_used(self):
        now = dt.datetime(2026, 12, 21, 13, tzinfo=UTC)
        r = dt.datetime(2026, 12, 20, 12, 0, tzinfo=UTC)
        evs = [ev("accepted", r - dt.timedelta(hours=h)) for h in range(1, 11)]  # cap 10
        evs.append(ev("refused", r, wait=86400))
        remaining, _ = ab.nightly_remaining(evs, now, bootstrap=36, weekly_stable_brands=2)
        self.assertEqual(remaining, 8)  # 10 learned - 2 reserve - 0 used in last 24 h of now

    def test_shared_only_brand_once_a_day(self):
        now = dt.datetime(2026, 12, 21, 13, tzinfo=UTC)
        evs = [ev("accepted", now - dt.timedelta(hours=3), brand="evo")]
        self.assertTrue(ab.brand_uploaded_within_day(evs, "evo", now))
        self.assertFalse(ab.brand_uploaded_within_day(evs, "pay", now))
        self.assertFalse(ab.brand_uploaded_within_day(
            [ev("accepted", now - dt.timedelta(hours=30), brand="evo")], "evo", now))


class Record(unittest.TestCase):
    def test_refusal_round_trip_with_apple_message(self):
        with tempfile.TemporaryDirectory() as root:
            msg = os.path.join(root, "upload.log")
            with open(msg, "w", encoding="utf-8") as f:
                f.write("** EXPORT FAILED **\nUpload limit reached. The upload limit for your account has been reached. Please wait 1 day and try again.\n")

            class A:
                pass
            a = A()
            a.root, a.platform, a.brand, a.channel = os.path.join(root, "ledger"), "ios", "identity", "nightly"
            a.outcome, a.run_id, a.message_file = "refused", "42", msg
            ab.record(a)
            evs = ab.events("ios", root=os.path.join(root, "ledger"))
            self.assertEqual(len(evs), 1)
            self.assertEqual(evs[0]["event"], "refused")
            self.assertEqual(evs[0]["wait_seconds"], 86400)
            with open(os.path.join(root, "ledger", "ios", os.listdir(os.path.join(root, "ledger", "ios"))[0]),
                      encoding="utf-8") as f:
                self.assertEqual(json.load(f)["brand"], "identity")

    def test_seed_file_holds_until_21_dec_noon_utc(self):
        evs = ab.events("ios", root=os.path.join(os.path.dirname(__file__), "..", "data", "upload-ledger"))
        self.assertEqual(ab.hold_until(evs), dt.datetime(2026, 12, 21, 12, 7, tzinfo=UTC))


if __name__ == "__main__":
    unittest.main()
