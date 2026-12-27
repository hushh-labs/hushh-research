# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Contract tests for rollback posture guards and live gateway traffic promotion."""

from __future__ import annotations

import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]


def _write_fake_gcloud(
    bin_dir: Path, *, service_doc: dict, revision_doc: dict, fail_kind: str = ""
) -> Path:
    calls = bin_dir / "gcloud.calls"
    script = bin_dir / "gcloud"
    script.write_text(
        f"#!{sys.executable}\n"
        "import json, os, sys\n"
        "args = sys.argv[1:]\n"
        "with open(os.environ['MOCK_GCLOUD_CALLS'], 'a', encoding='utf-8') as f:\n"
        "    f.write(' '.join(args) + '\\n')\n"
        "fail_kind = os.environ.get('MOCK_FAIL_KIND', '')\n"
        "if args[:3] == ['run', 'services', 'describe']:\n"
        "    if fail_kind == 'service':\n"
        "        raise SystemExit(1)\n"
        "    print(os.environ['MOCK_SERVICE_JSON'])\n"
        "elif args[:3] == ['run', 'revisions', 'describe']:\n"
        "    if fail_kind == 'revision':\n"
        "        raise SystemExit(1)\n"
        "    if '--format=json' in args:\n"
        "        print(os.environ['MOCK_REVISION_JSON'])\n"
        "    else:\n"
        "        print('a' * 40)\n"
        "elif args[:3] == ['run', 'revisions', 'list']:\n"
        "    print(os.environ.get('MOCK_SURVIVING', ''))\n"
        "elif args[:3] == ['run', 'services', 'update-traffic']:\n"
        "    pass\n"
        "else:\n"
        "    raise SystemExit(99)\n",
        encoding="utf-8",
    )
    script.chmod(0o755)
    return calls


class RollbackTargetPostureGuardTests(unittest.TestCase):
    def _run_resolve(
        self,
        *,
        lane: str,
        revision: str,
        service_doc: dict,
        revision_doc: dict,
        fail_kind: str = "",
    ) -> tuple[subprocess.CompletedProcess[str], list[str]]:
        with tempfile.TemporaryDirectory() as tmp:
            bin_dir = Path(tmp)
            calls_file = _write_fake_gcloud(
                bin_dir,
                service_doc=service_doc,
                revision_doc=revision_doc,
                fail_kind=fail_kind,
            )
            service = "consent-protocol" if lane == "backend" else "hushh-webapp"
            env = {
                **os.environ,
                "PATH": f"{bin_dir}{os.pathsep}{os.environ['PATH']}",
                "MOCK_GCLOUD_CALLS": str(calls_file),
                "MOCK_SERVICE_JSON": json.dumps(service_doc),
                "MOCK_REVISION_JSON": json.dumps(revision_doc),
                "MOCK_FAIL_KIND": fail_kind,
                "ROLLBACK_VERIFY_SERVICE": service,
                "ROLLBACK_VERIFY_REGION": "us-central1",
                "ROLLBACK_VERIFY_PROJECT": "hushh-pda",
            }
            result = subprocess.run(
                [
                    "bash",
                    str(ROOT / "scripts/ci/resolve-rollback-target.sh"),
                    "production",
                    lane,
                    revision,
                ],
                cwd=ROOT,
                env=env,
                text=True,
                capture_output=True,
                check=False,
                timeout=15,
            )
            calls = calls_file.read_text().splitlines() if calls_file.exists() else []
            return result, calls

    def _run_cloudrun_rollback(
        self,
        *,
        service: str,
        revision: str,
        service_doc: dict,
        revision_doc: dict,
        fail_kind: str = "",
    ) -> tuple[subprocess.CompletedProcess[str], list[str]]:
        with tempfile.TemporaryDirectory() as tmp:
            bin_dir = Path(tmp)
            calls_file = _write_fake_gcloud(
                bin_dir,
                service_doc=service_doc,
                revision_doc=revision_doc,
                fail_kind=fail_kind,
            )
            env = {
                **os.environ,
                "PATH": f"{bin_dir}{os.pathsep}{os.environ['PATH']}",
                "GCP_PROJECT_ID": "hushh-pda",
                "MOCK_GCLOUD_CALLS": str(calls_file),
                "MOCK_SERVICE_JSON": json.dumps(service_doc),
                "MOCK_REVISION_JSON": json.dumps(revision_doc),
                "MOCK_FAIL_KIND": fail_kind,
            }
            result = subprocess.run(
                [
                    "bash",
                    str(ROOT / "scripts/ci/cloudrun-rollback.sh"),
                    service,
                    "us-central1",
                    revision,
                ],
                cwd=ROOT,
                env=env,
                text=True,
                capture_output=True,
                check=False,
                timeout=15,
            )
            calls = calls_file.read_text().splitlines() if calls_file.exists() else []
            return result, calls

    def test_resolve_rollback_target_rejects_stage_tag_and_stage_dark_posture(self):
        rev = "hushh-webapp-00206-tfv"
        live_service = {"status": {"traffic": [{"revisionName": rev, "percent": 100}]}}
        live_rev = {
            "metadata": {"labels": {}},
            "spec": {
                "containers": [
                    {"env": [{"name": "HUSHH_TRAFFIC_POSTURE", "value": "live"}]}
                ]
            },
        }

        ok, _ = self._run_resolve(
            lane="frontend",
            revision=rev,
            service_doc=live_service,
            revision_doc=live_rev,
        )
        self.assertEqual(ok.returncode, 0, ok.stderr)
        self.assertEqual(ok.stdout.strip(), rev)

        stage_tagged = {
            "status": {
                "traffic": [
                    {"revisionName": "hushh-webapp-00201-9tn", "percent": 100},
                    {"revisionName": rev, "percent": 0, "tag": "stage"},
                ]
            }
        }
        blocked_tag, _ = self._run_resolve(
            lane="frontend",
            revision=rev,
            service_doc=stage_tagged,
            revision_doc=live_rev,
        )
        self.assertNotEqual(blocked_tag.returncode, 0)
        self.assertIn("staged tag 'stage'", blocked_tag.stderr)

        dark_tagged = {
            "spec": {
                "traffic": [{"revisionName": rev, "percent": 0, "tag": "dark-52069-1"}]
            }
        }
        blocked_dark_tag, _ = self._run_resolve(
            lane="frontend",
            revision=rev,
            service_doc=dark_tagged,
            revision_doc=live_rev,
        )
        self.assertNotEqual(blocked_dark_tag.returncode, 0)
        self.assertIn("staged tag 'dark-52069-1'", blocked_dark_tag.stderr)

        dark_posture_rev = {
            "metadata": {"labels": {}},
            "spec": {
                "containers": [
                    {"env": [{"name": "HUSHH_TRAFFIC_POSTURE", "value": "stage_dark"}]}
                ]
            },
        }
        blocked_env, _ = self._run_resolve(
            lane="frontend",
            revision=rev,
            service_doc=live_service,
            revision_doc=dark_posture_rev,
        )
        self.assertNotEqual(blocked_env.returncode, 0)
        self.assertIn("HUSHH_TRAFFIC_POSTURE=stage_dark", blocked_env.stderr)

        for fail_kind in ("service", "revision"):
            with self.subTest(fail_kind=fail_kind):
                failed, _ = self._run_resolve(
                    lane="frontend",
                    revision=rev,
                    service_doc=live_service,
                    revision_doc=live_rev,
                    fail_kind=fail_kind,
                )
                self.assertNotEqual(failed.returncode, 0)

    def test_cloudrun_rollback_blocks_staged_revisions_before_update_traffic(self):
        rev = "hushh-webapp-00206-tfv"
        live_service = {"status": {"traffic": [{"revisionName": rev, "percent": 100}]}}
        live_rev = {
            "metadata": {"labels": {}},
            "spec": {
                "containers": [
                    {"env": [{"name": "HUSHH_TRAFFIC_POSTURE", "value": "live"}]}
                ]
            },
        }

        ok, calls = self._run_cloudrun_rollback(
            service="hushh-webapp",
            revision=rev,
            service_doc=live_service,
            revision_doc=live_rev,
        )
        self.assertEqual(ok.returncode, 0, ok.stderr)
        self.assertTrue(any("update-traffic" in line for line in calls))

        stage_service = {
            "status": {
                "traffic": [
                    {"revisionName": "hushh-webapp-00201-9tn", "percent": 100},
                    {"revisionName": rev, "percent": 0, "tag": "stage"},
                ]
            }
        }
        blocked_tag, calls = self._run_cloudrun_rollback(
            service="hushh-webapp",
            revision=rev,
            service_doc=stage_service,
            revision_doc=live_rev,
        )
        self.assertNotEqual(blocked_tag.returncode, 0)
        self.assertIn("staged tag 'stage'", blocked_tag.stderr)
        self.assertFalse(any("update-traffic" in line for line in calls))

        dark_rev = {
            "metadata": {"labels": {}},
            "spec": {
                "containers": [
                    {"env": [{"name": "HUSHH_TRAFFIC_POSTURE", "value": "stage_dark"}]}
                ]
            },
        }
        blocked_posture, calls = self._run_cloudrun_rollback(
            service="hushh-webapp",
            revision=rev,
            service_doc=live_service,
            revision_doc=dark_rev,
        )
        self.assertNotEqual(blocked_posture.returncode, 0)
        self.assertIn("HUSHH_TRAFFIC_POSTURE=stage_dark", blocked_posture.stderr)
        self.assertFalse(any("update-traffic" in line for line in calls))

        failed_lookup, calls = self._run_cloudrun_rollback(
            service="hushh-webapp",
            revision=rev,
            service_doc=live_service,
            revision_doc=live_rev,
            fail_kind="service",
        )
        self.assertNotEqual(failed_lookup.returncode, 0)
        self.assertFalse(any("update-traffic" in line for line in calls))


class LiveGatewayTrafficRoutingTests(unittest.TestCase):
    def test_live_reconcile_routes_100_percent_traffic_before_live_route_check(self):
        script = (ROOT / "scripts/deploy/reconcile-sandbox-cluster.sh").read_text(
            encoding="utf-8"
        )
        start = script.index('DEPLOYED_EDGE_URL="$(gcloud run services describe')
        tail = script[start:]
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp)
            runner = (
                "set -euo pipefail\n"
                'EDGE_SERVICE="sandbox-edge-gateway"\n'
                'PROJECT_ID="hushh-pda"\n'
                'REGION="us-central1"\n'
                'DEPLOY_ENV="production"\n'
                'EXISTING_EDGE_URL="https://sandbox-edge-gateway-fixture-uc.a.run.app"\n'
                'EDGE_IMAGE_REF="us-central1-docker.pkg.dev/hushh-pda/one-pod-release/consent-protocol-pod@sha256:'
                + "a"
                * 64
                + '"\n'
                'CLUSTER_NAME="hussh-one-sandbox-prod"\n'
                "gcloud() {\n"
                '  printf "gcloud %s\\n" "$*" >> "$OUT/events"\n'
                '  case "$*" in\n'
                '    *"--format=value(status.url)") echo "$EXISTING_EDGE_URL" ;;\n'
                '    *"--format=value(status.latestReadyRevisionName)") echo "${MOCK_LATEST_READY}" ;;\n'
                '    "run services update-traffic "*) ;;\n'
                "    *) return 92 ;;\n"
                "  esac\n"
                "}\n"
                "python3() {\n"
                '  printf "python3 %s\\n" "$*" >> "$OUT/events"\n'
                "}\n"
                "curl() {\n"
                '  printf "curl %s\\n" "$*" >> "$OUT/events"\n'
                "}\n" + tail
            )
            ok = subprocess.run(
                ["/bin/bash", "-euc", runner],
                cwd=ROOT,
                env={
                    "OUT": str(out),
                    "MOCK_LATEST_READY": "sandbox-edge-gateway-00045-new",
                    "PATH": "/usr/bin:/bin:/opt/homebrew/bin:/usr/local/bin",
                },
                text=True,
                capture_output=True,
                check=False,
                timeout=10,
            )
            self.assertEqual(ok.returncode, 0, ok.stderr)
            events = (out / "events").read_text(encoding="utf-8").splitlines()
            traffic_idx = next(
                i
                for i, line in enumerate(events)
                if "run services update-traffic sandbox-edge-gateway" in line
                and "--to-revisions=sandbox-edge-gateway-00045-new=100" in line
            )
            live_check_idx = next(
                i
                for i, line in enumerate(events)
                if "dark_sandbox_route.py --live" in line
            )
            health_idx = next(
                i for i, line in enumerate(events) if line.startswith("curl ")
            )
            self.assertLess(traffic_idx, live_check_idx)
            self.assertLess(live_check_idx, health_idx)

            # Empty latestReadyRevisionName must fail closed before live check or curl.
            (out / "events").unlink()
            missing = subprocess.run(
                ["/bin/bash", "-euc", runner],
                cwd=ROOT,
                env={
                    "OUT": str(out),
                    "MOCK_LATEST_READY": "",
                    "PATH": "/usr/bin:/bin:/opt/homebrew/bin:/usr/local/bin",
                },
                text=True,
                capture_output=True,
                check=False,
                timeout=10,
            )
            self.assertNotEqual(missing.returncode, 0)
            self.assertIn(
                "failed to resolve promoted sandbox-edge-gateway revision",
                missing.stderr,
            )
            failed_events = (out / "events").read_text(encoding="utf-8").splitlines()
            self.assertFalse(any("update-traffic" in line for line in failed_events))
            self.assertFalse(
                any("dark_sandbox_route.py" in line for line in failed_events)
            )


if __name__ == "__main__":
    unittest.main()
