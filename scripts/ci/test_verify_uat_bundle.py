#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hushh
"""Offline CLI checks against unpacked archive and IPA fixtures."""

import hashlib
import json
import plistlib
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

SCRIPT = Path(__file__).with_name("verify-uat-bundle.py").resolve()
UAT = "https://api.uat.hushh.ai"
CLOUD = "https://consent-protocol-f2gsa4kfsq-uc.a.run.app"
LIVE = "https://api.hussh.ai"
PLUGINS = (
    "HushhRuntime", "HushhVault", "HushhConsent", "Kai", "HushhNotifications",
    "PersonalKnowledgeModel", "HushhAccount", "HushhSync",
)
# Captured from native-runtime-contract.mjs, independent of the Python verifier.
ATTESTATIONS = {
    UAT: "f21e39bf0a02961baf83c1b9db34fb123812e3a588d65dc7eb4b8722e7f78ee2",
    CLOUD: "801f41ef0ce795bc2af8d58d5a1a4f4ae9fad6b3e4bfe9a0628a8e0012bee177",
}
CANARY = "private-test-marker"


class UatBundleTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory(prefix=CANARY)
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.app = self.root / "App.xcarchive/Products/Applications/App.app"
        self.extension = self.app / "PlugIns/ChatNotificationService.appex"
        self.config = self.app / "capacitor.config.json"
        self.web = self.app / "public/hushh-native-runtime-contract.json"
        self.extension.mkdir(parents=True)
        self.web.parent.mkdir()
        self.write_versions(self.app)
        self.write_versions(self.extension)
        self.write_runtime()

    def write_versions(self, bundle, version="26.12.5", build="69"):
        info = {"CFBundleShortVersionString": version, "CFBundleVersion": build}
        (bundle / "Info.plist").write_bytes(plistlib.dumps(info, fmt=plistlib.FMT_BINARY))

    def write_runtime(self, origin=UAT):
        plugins = {name: {"backendUrl": origin} for name in PLUGINS}
        plugins["Keyboard"] = {"resize": "none"}
        self.config.write_text(json.dumps({"plugins": plugins, "server": {"iosScheme": "App"}}))
        fields = dict(schema_version=1, backend_origin=origin, app_env="uat",
                      plaid_sandbox_proof=False, dist_dir=".next-native-uat")
        fields["bundle_attestation"] = ATTESTATIONS.get(origin) or hashlib.sha256(
            json.dumps(fields, separators=(",", ":")).encode()
        ).hexdigest()
        self.web.write_text(json.dumps(fields))

    def check(self, expected=1, pin=UAT):
        result = subprocess.run(
            [sys.executable, "-I", "-B", str(SCRIPT), "--app", str(self.app),
             "--expected-backend", pin, "--version", "26.12.5", "--build", "69"],
            capture_output=True, text=True, timeout=5, env={},
        )
        self.assertEqual(result.returncode, expected, result.stderr)
        for private in (CANARY, pin, "Traceback"):
            self.assertNotIn(private, result.stdout + result.stderr)

    def test_archive_and_unpacked_ipa(self):
        self.check(0, UAT + "/")
        self.write_runtime(CLOUD)
        target = self.root / "Payload/App.app"
        target.parent.mkdir()
        self.app = self.app.rename(target)
        self.check(0, CLOUD)

    def test_consistently_wrong_pin_is_refused(self):
        for origin in (LIVE, "https://stage.api.hussh.ai", UAT + ".invalid",
                       UAT + "/foreign", UAT + "?token=" + CANARY, "http://api.uat.hushh.ai"):
            with self.subTest(origin=origin):
                self.write_runtime(origin)
                self.check(pin=origin)

    def test_missing_and_mismatched_plugins(self):
        base = self.config.read_text()
        for name in PLUGINS:
            with self.subTest(name=name):
                config = json.loads(base)
                del config["plugins"][name]
                self.config.write_text(json.dumps(config))
                self.check()
        for name in ("HushhRuntime", "HushhVault", "NewPlugin"):
            with self.subTest(name=name):
                config = json.loads(base)
                config["plugins"][name] = {"backendUrl": CLOUD}
                self.config.write_text(json.dumps(config))
                self.check()

    def test_hosted_override_and_duplicate_key(self):
        config = json.loads(self.config.read_text())
        config["server"]["url"] = LIVE
        self.config.write_text(json.dumps(config))
        self.check()
        self.config.write_text(json.dumps(config)[:-1] + ', "server": {}}')
        self.check()

    def test_webview_is_checked_independently(self):
        base = json.loads(self.web.read_text())
        for key, value in (
            ("bundle_attestation", "0" * 64), ("schema_version", True),
            ("app_env", "production"), ("plaid_sandbox_proof", True),
            ("dist_dir", ".next-native-prod"), ("backend_origin", CLOUD),
            ("unexpected", CANARY),
        ):
            with self.subTest(field=key):
                self.web.write_text(json.dumps({**base, key: value}))
                self.check()
        self.web.write_text(CANARY)
        self.check()
        self.web.unlink()
        self.check()

    def test_versions_and_required_extension(self):
        for bundle in (self.app, self.extension):
            with self.subTest(bundle=bundle.name):
                self.write_versions(bundle, build="70")
                self.check()
                self.write_versions(bundle, version="26.12.6")
                self.check()
                self.write_versions(bundle)
        self.extension.rename(self.extension.with_name("Other.appex"))
        self.check()

    def test_every_extension_and_malformed_input(self):
        extra = self.extension.with_name("Other.appex")
        extra.mkdir()
        self.write_versions(extra, build="68")
        self.check()
        self.write_versions(extra)
        self.check(0)
        (extra / "Info.plist").write_bytes(CANARY.encode())
        self.check()

    def test_missing_or_external_config(self):
        external = self.config.rename(self.root / "external.json")
        self.check()
        self.config.symlink_to(external)
        self.check()


if __name__ == "__main__":
    unittest.main()
