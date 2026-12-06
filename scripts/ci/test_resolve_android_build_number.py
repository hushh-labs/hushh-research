#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hushh

from __future__ import annotations

import importlib.util
import io
import pathlib
import unittest
import urllib.error
from unittest.mock import patch


MODULE_PATH = pathlib.Path(__file__).with_name("resolve-android-build-number.py")
SPEC = importlib.util.spec_from_file_location("resolve_android_build_number", MODULE_PATH)
assert SPEC is not None and SPEC.loader is not None
MODULE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MODULE)


class ResolveAndroidBuildNumberTests(unittest.TestCase):
    def test_next_version_code_advances_above_both_floors(self) -> None:
        self.assertEqual(MODULE.resolve_next_version_code(2, 10), 11)
        self.assertEqual(MODULE.resolve_next_version_code(12, 10), 13)

    def test_canonical_yymn_version_code_allocates_resubmit_slots_and_fails_closed_at_ten(self) -> None:
        # Initial cut of 26.12.1 uses slot R=0 (261200010) when Play is on legacy code 2.
        self.assertEqual(
            MODULE.resolve_next_version_code(261200010, 2, canonical_version="26.12.1"),
            261200010,
        )
        # First Store resubmit on 26.12.1 advances to slot R=1 (261200011) without burning 26.12.2.
        self.assertEqual(
            MODULE.resolve_next_version_code(261200010, 261200010, canonical_version="26.12.1"),
            261200011,
        )
        # Slot R=9 is still valid; exhausting R=9 fails closed with bump remediation.
        self.assertEqual(
            MODULE.resolve_next_version_code(261200010, 261200018, canonical_version="26.12.1"),
            261200019,
        )
        with self.assertRaises(ValueError):
            MODULE.resolve_next_version_code(261200010, 261200019, canonical_version="26.12.1")

    def test_update_gradle_stamps_both_version_code_and_version_name(self) -> None:
        import tempfile

        with tempfile.TemporaryDirectory() as raw:
            gradle = pathlib.Path(raw) / "build.gradle"
            gradle.write_text(
                'defaultConfig {\n    versionCode 2\n    versionName "1.3.9"\n}\n',
                encoding="utf-8",
            )
            MODULE.update_gradle_version_code(str(gradle), 261200010, version_name="26.12.1")
            code, name = MODULE.read_gradle_values(str(gradle))
            self.assertEqual(code, 261200010)
            self.assertEqual(name, "26.12.1")

    def test_highest_play_version_code_reads_tracks_bundles_and_apks(self) -> None:
        responses = [
            {"id": "edit-id"},
            {
                "tracks": [
                    {
                        "track": "production",
                        "releases": [
                            {"versionCodes": ["8", "10"]},
                            {"versionCodes": ["invalid"]},
                        ],
                    },
                    {"track": "internal", "releases": [{"versionCodes": ["9"]}]},
                ]
            },
            {"bundles": [{"versionCode": 12}, {"versionCode": "invalid"}]},
            {"apks": [{"versionCode": 11}]},
        ]
        with patch.object(MODULE, "play_request", side_effect=responses):
            self.assertEqual(MODULE.highest_play_version_code("token", "com.hussh.app"), 12)

    def test_empty_returned_tracks_are_a_real_zero_history(self) -> None:
        with patch.object(
            MODULE,
            "play_request",
            side_effect=[
                {"id": "edit-id"},
                {"tracks": []},
                {"bundles": []},
                {"apks": []},
            ],
        ):
            self.assertEqual(MODULE.highest_play_version_code("token", "com.hussh.app"), 0)

    def test_play_authorization_and_package_errors_fail_closed(self) -> None:
        for status in (403, 404):
            with self.subTest(status=status):
                error = urllib.error.HTTPError(
                    "https://androidpublisher.googleapis.com/example",
                    status,
                    "denied",
                    hdrs=None,
                    fp=io.BytesIO(b'{"error":"denied"}'),
                )
                with (
                    patch.object(MODULE, "play_request", return_value=error),
                    self.assertRaises(SystemExit),
                ):
                    MODULE.highest_play_version_code("token", "com.hussh.app")


if __name__ == "__main__":
    unittest.main()
