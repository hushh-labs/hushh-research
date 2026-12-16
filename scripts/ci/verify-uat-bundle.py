#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hushh
"""Check a shared UAT .app before and after IPA export. Signing is verified separately."""

import argparse
import hashlib
import json
import plistlib
import re
import sys
from pathlib import Path

# Independent pins from prepare-ios-uat-archive.mjs, never inferred from the bundle.
UAT_ORIGINS = {
    "https://api.uat.hushh.ai",
    "https://consent-protocol-f2gsa4kfsq-uc.a.run.app",
}
REQUIRED = {
    "HushhRuntime", "HushhVault", "HushhConsent", "Kai", "HushhNotifications",
    "PersonalKnowledgeModel", "HushhAccount", "HushhSync",
}


class BundleError(ValueError):
    """Only constant, non-sensitive diagnostics may cross the CLI boundary."""


class Parser(argparse.ArgumentParser):
    def error(self, message):
        self.exit(2, "Invalid UAT bundle verification arguments.\n")


def unique_fields(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise BundleError("Duplicate bundle field")
        result[key] = value
    return result


def read_file(path: Path) -> bytes:
    if path.is_symlink() or not path.is_file():
        raise BundleError("Missing or invalid bundle file")
    return path.read_bytes()


def read_json(path: Path) -> dict:
    data = json.loads(read_file(path).decode("utf-8"), object_pairs_hook=unique_fields)
    if not isinstance(data, dict):
        raise BundleError("Invalid bundle object")
    return data


def check_plugins(app: Path, origin: str) -> None:
    config = read_json(app / "capacitor.config.json")
    server = config.get("server", {})
    if not isinstance(server, dict) or "url" in server:
        raise BundleError("Hosted server override")
    plugins = config.get("plugins")
    if not isinstance(plugins, dict) or not REQUIRED.issubset(plugins):
        raise BundleError("Missing native plugin")
    for name, plugin in plugins.items():
        if not isinstance(plugin, dict):
            raise BundleError("Invalid native plugin")
        if name in REQUIRED or "backendUrl" in plugin:
            if plugin.get("backendUrl") not in (origin, origin + "/"):
                raise BundleError("Native backend mismatch")


def check_webview(app: Path, origin: str) -> None:
    contract = read_json(app / "public/hushh-native-runtime-contract.json")
    # Preserve nativeRuntimeBuildAttestation's JSON.stringify field order.
    expected = {
        "schema_version": 1,
        "backend_origin": origin,
        "app_env": "uat",
        "plaid_sandbox_proof": False,
        "dist_dir": ".next-native-uat",
    }
    canonical = json.dumps(expected, separators=(",", ":")).encode()
    expected["bundle_attestation"] = hashlib.sha256(canonical).hexdigest()
    # JSON comparison keeps booleans distinct from integer lookalikes.
    if json.dumps(contract, sort_keys=True) != json.dumps(expected, sort_keys=True):
        raise BundleError("WebView runtime contract mismatch")


def check_versions(app: Path, version: str, build: str) -> None:
    if not re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+", version) or not re.fullmatch(r"[0-9]+", build):
        raise BundleError("Invalid version or build pin")
    extensions = list((app / "PlugIns").glob("*.appex"))
    if app / "PlugIns/ChatNotificationService.appex" not in extensions:
        raise BundleError("Missing notification extension")
    for bundle in [app, *extensions]:
        if bundle.is_symlink():
            raise BundleError("Invalid bundle directory")
        info = plistlib.loads(read_file(bundle / "Info.plist"))
        if not isinstance(info, dict) or (
            info.get("CFBundleShortVersionString") != version
            or str(info.get("CFBundleVersion")) != build
        ):
            raise BundleError("App or extension version mismatch")


def main() -> int:
    parser = Parser(description=__doc__, allow_abbrev=False)
    parser.add_argument("--app", type=Path, required=True)
    parser.add_argument("--expected-backend", required=True)
    parser.add_argument("--version", required=True)
    parser.add_argument("--build", required=True)
    args = parser.parse_args()
    try:
        origin = args.expected_backend.removesuffix("/")
        if origin not in UAT_ORIGINS:
            raise BundleError("Unapproved UAT backend")
        app = args.app
        if app.suffix != ".app" or any(p.is_symlink() for p in (app, app / "public", app / "PlugIns")):
            raise BundleError("Invalid app directory")
        check_plugins(app, origin)
        check_webview(app, origin)
        check_versions(app, args.version, args.build)
    except BundleError as exc:
        print(f"UAT bundle refused: {exc}", file=sys.stderr)
        return 1
    except Exception:
        # Parser exceptions can contain bundle contents or runner paths.
        print("UAT bundle refused: unreadable or malformed input", file=sys.stderr)
        return 1
    print("UAT bundle backend, WebView contract and versions verified.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
