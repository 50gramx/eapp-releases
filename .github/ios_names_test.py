"""Tests for ios_names.py. Run with `python3 .github/ios_names_test.py` (no network)."""
import contextlib
import io
import os
import plistlib
import tempfile
import unittest

import ios_names as n


class Names(unittest.TestCase):
    def test_bundle_name_carries_the_prefix_once(self):
        self.assertEqual(n.bundle_name("50GRAMx Calendar"), "50GRAMx Calendar")
        self.assertEqual(n.bundle_name("EVO Browser"), "50GRAMx EVO Browser")
        self.assertRaises(ValueError, n.bundle_name, " ")

    def test_ios_display_name_wins(self):
        b = {"id": "evo", "display-name": "EVO Browser", "ios": {"display-name": "GramX"}}
        self.assertEqual(n.names(b), ("50GRAMx EVO Browser", "GramX"))
        self.assertEqual(n.names({"id": "x", "ios": {}}), ("50GRAMx x", "x"))

    def test_refused_whatever_the_case_or_spacing(self):
        self.assertTrue(n.refusal("50GRAMx Calendar", "Calendar"))
        self.assertTrue(n.refusal(" calendar "))
        self.assertFalse(n.refusal("50GRAMx Calendar", "Portfolio", "Mail"))


class Check(unittest.TestCase):
    def app(self, strings=None, **info):
        d = tempfile.TemporaryDirectory()
        self.addCleanup(d.cleanup)
        with open(os.path.join(d.name, "Info.plist"), "wb") as f:
            plistlib.dump(info, f, fmt=plistlib.FMT_BINARY)
        if strings:
            os.makedirs(os.path.join(d.name, "hi.lproj"))
            with open(os.path.join(d.name, "hi.lproj", "InfoPlist.strings"), "wb") as f:
                plistlib.dump(strings, f, fmt=plistlib.FMT_BINARY)
        return d.name

    def run_check(self, path):
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            return n.check(path), out.getvalue()

    def test_build_1487_would_have_stopped(self):
        rc, out = self.run_check(self.app(CFBundleName="eapp_live", CFBundleDisplayName="Calendar"))
        self.assertEqual(rc, 1)
        self.assertIn("CFBundleDisplayName", out)

    def test_plist_file_and_ok_name(self):
        path = os.path.join(self.app(CFBundleName="50GRAMx Portfolio", CFBundleDisplayName="Portfolio"), "Info.plist")
        self.assertEqual(self.run_check(path)[0], 0)

    def test_apple_app_name_only_warns(self):
        rc, out = self.run_check(self.app(CFBundleName="50GRAMx Mail", CFBundleDisplayName="Mail"))
        self.assertEqual(rc, 0)
        self.assertIn("::warning", out)

    def test_translated_name_is_checked(self):
        app = self.app({"CFBundleDisplayName": "Calendar"}, CFBundleName="50GRAMx X", CFBundleDisplayName="X")
        self.assertEqual(self.run_check(app)[0], 1)

    def test_missing_name_stops(self):
        self.assertEqual(self.run_check(self.app(CFBundleName="50GRAMx X"))[0], 1)


if __name__ == "__main__":
    unittest.main()
