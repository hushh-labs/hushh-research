"""Offline checks for dark-to-live push admission and stage retention."""

import asyncio
import importlib.util
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]
DEPLOY = ROOT / "scripts/deploy/backend-deploy.sh"
WORKFLOW = ROOT / ".github/workflows/deploy-production.yml"
ENV = {
    "K_REVISION": "consent-protocol-001-abc",
    "K_SERVICE": "consent-protocol",
    "GOOGLE_CLOUD_PROJECT": "hushh-pda",
    "HUSHH_DEPLOY_ENV": "production",
    "HUSHH_DEPLOY_SOURCE": "deploy-production",
    "HUSHH_TRAFFIC_POSTURE": "live",
    "ONE_BACKGROUND_PUSH_DISABLED": "false",
}


def load(path):
    spec = importlib.util.spec_from_file_location(Path(path).stem, ROOT / path)
    module = importlib.util.module_from_spec(spec)
    with (
        patch.dict(sys.modules, {spec.name: module}),
        patch.object(sys, "path", [str(ROOT / "scripts/ci"), *sys.path]),
    ):
        spec.loader.exec_module(module)
    return module


gate = load("consent-protocol/hushh_mcp/services/push_serving.py")


def service():
    rows = [
        {"revisionName": ENV["K_REVISION"], "percent": 100},
        {"revisionName": "consent-protocol-002-dark", "tag": "stage"},
    ]
    return {
        "metadata": {"name": "consent-protocol", "generation": 5},
        "spec": {"traffic": list(rows)},
        "status": {
            "traffic": list(rows),
            "observedGeneration": 5,
            "conditions": [{"type": "Ready", "status": "True"}],
        },
    }


@patch.dict(os.environ, ENV, clear=False)
class PushCases(unittest.TestCase):
    def test_serving_proof(self):
        self.assertTrue(gate.awaiting_traffic())
        self.assertTrue(gate.serving(service()))
        self.assertFalse(gate.serving(None))
        for key in ENV:
            with self.subTest(key=key), patch.dict(os.environ, {key: ""}):
                self.assertFalse(gate.serving(service()))
        for field in ("status", "spec"):
            for pct in (0, 1, True, "100", 99):
                doc = service()
                doc[field]["traffic"] = [
                    {"revisionName": ENV["K_REVISION"], "percent": pct}
                ]
                self.assertFalse(gate.serving(doc))
        doc = service()
        doc["status"]["observedGeneration"] = 4
        self.assertFalse(gate.serving(doc))
        with patch.dict(os.environ, {"K_REVISION": "consent-protocol-002-dark"}):
            self.assertFalse(gate.serving(service()))

    def test_client_reuse_never_reuses_serving_result(self):
        from unittest.mock import Mock

        provider = Mock()
        client = provider.GcpRunClient.return_value
        client.get_service.side_effect = [service(), None]
        gate._client.cache_clear()
        self.addCleanup(gate._client.cache_clear)
        with patch.dict(sys.modules, {"hushh_mcp.services.gcp_run_client": provider}):
            self.assertTrue(gate._observe())
            self.assertFalse(gate._observe())
        provider.load_operator_credentials.assert_called_once_with("")
        self.assertEqual(client.get_service.call_count, 2)

    def test_qualification_then_cutover_then_loss(self):
        states = []
        starts = []

        async def start():
            starts.append(gate.awaiting_traffic())

        async def tick(_):
            states.append(gate.awaiting_traffic())
            if len(states) == 5:
                raise asyncio.CancelledError

        with (
            patch.object(
                gate, "_observe", side_effect=[False, True, True, OSError(), False]
            ),
            patch.object(asyncio, "sleep", tick),
            self.assertRaises(asyncio.CancelledError),
        ):
            asyncio.run(gate.supervise(start))
        self.assertEqual(states, [True, False, False, True, True])
        self.assertEqual(starts, [False])
        self.assertTrue(gate.awaiting_traffic())

    def test_deploy_predicates_and_real_policy(self):
        body = DEPLOY.read_text().split("# Omnichannel proactive push gates", 1)[1]
        body = body.split("\n", 1)[1].split("# BEGIN DEV OMNICHANNEL", 1)[0]
        body += 'printf "%s " "$one_background_push_disabled" "$one_proactive_push_enabled" "$one_feed_attention_push_enabled" "$hushh_schedule_run_notifications_enabled"'
        env = dict(
            PATH=os.environ["PATH"],
            _DEPLOY_ENV="production",
            _DEPLOY_SOURCE="deploy-production",
            _GITHUB_RUN_ID="45",
            _CLOUD_RUN_NO_TRAFFIC="true",
            _CLOUD_RUN_TAG="account-deletion-45",
        )

        def run(root, **extra):
            return subprocess.check_output(
                ["bash", "-euc", body], cwd=root, env={**env, **extra}, text=True
            ).split()

        self.assertEqual(run(ROOT), ["false"] * 4)
        with tempfile.TemporaryDirectory() as tmp:
            folder = Path(tmp) / "deploy/notifications"
            folder.mkdir(parents=True)
            for name in ("read_proactive_push_gates.py", "proactive-push-gates.json"):
                (folder / name).write_bytes(
                    (ROOT / "deploy/notifications" / name).read_bytes()
                )
            path = folder / "proactive-push-gates.json"
            policy = json.loads(path.read_bytes())
            for key in list(policy["production"]):
                if key.endswith("_ENABLED"):
                    policy["production"][key] = "true"
            path.write_text(json.dumps(policy))
            self.assertEqual(run(tmp), ["false", "true", "true", "true"])
            self.assertEqual(
                run(tmp, _CLOUD_RUN_TAG="stage"), ["true", "false", "false", "false"]
            )
            for key in (
                "_DARK_EDGE_ROUTE",
                "HUSHH_TRAFFIC_POSTURE",
                "_CLOUD_RUN_TAG",
                "_PHONE_DEPLOY_PHASE",
                "_DEPLOY_SOURCE",
            ):
                value = "cold" if key == "_PHONE_DEPLOY_PHASE" else "stage_dark"
                self.assertEqual(
                    run(tmp, **{key: value}), ["true", "false", "false", "false"]
                )

    def test_phone_rollback_relocks_push(self):
        fallback = load("deploy/phone/cold_fallback.py")
        command = [
            "gcloud",
            "run",
            "deploy",
            "consent-protocol",
            "--no-traffic",
            "--region=us-central1",
            "--command=",
            "--args=",
            "--tag=account-deletion-45",
            "--service-account=consent-protocol-runtime@hushh-pda.iam.gserviceaccount.com",
            "--labels=account-deletion-contract=v201",
            "--set-secrets=a=b",
            "--image=primary",
            "--set-env-vars=^|^HUSHH_DEPLOY_ENV=production|ENVIRONMENT=production|"
            "GOOGLE_CLOUD_PROJECT=hushh-pda|AUTH_PHONE_RECOVERY_ENABLED=true|"
            "HUSHH_DEPLOY_RUN_ID=45|ONE_BACKGROUND_PUSH_DISABLED=false",
        ]
        args = fallback.cold_command(
            command,
            sha="a" * 40,
            image="gcr.io/hushh-pda/consent-protocol@sha256:" + "b" * 64,
        )
        settings = next(arg for arg in args if arg.startswith("--set-env-vars="))
        self.assertIn("ONE_BACKGROUND_PUSH_DISABLED=true", settings)
        self.assertNotIn("ONE_BACKGROUND_PUSH_DISABLED=false", settings)

    def test_old_primary_image_fails_before_live_deploy(self):
        source = WORKFLOW.read_text()
        guard = source.split(
            "# executable child before changing shared infrastructure or deploying it.\n",
            1,
        )[1].split('          if [ "${BACKEND_IMAGE_SOURCE}"', 1)[0]
        snippet = "set -euo pipefail\ndocker() { cat; }\n" + "\n".join(
            line[10:] for line in guard.splitlines()
        )
        env = dict(
            PATH=os.environ["PATH"],
            TRAFFIC_POSTURE="live",
            PHONE_DEPLOY_PHASE="standard",
            image_reference="fixture",
        )
        for version in ("v1", "v0", None):
            result = subprocess.run(
                ["bash", "-c", snippet],
                env=env,
                text=True,
                capture_output=True,
                input=json.dumps(
                    {"config": {"Labels": {"ai.hussh.push-serving-gate": version}}}
                ),
            )
            self.assertEqual(result.returncode == 0, version == "v1", result.stderr)

    def test_both_stage_tags_and_targets_survive(self):
        workflow = WORKFLOW.read_text()
        self.assertEqual(workflow.count('--update-tags="stage='), 2)
        self.assertEqual(workflow.count('--tags-only "${preserve_stage_args[@]}"'), 2)
        self.assertIn("preserve_stage_args=(--preserve-tag stage)", workflow)
        self.assertIn("ai.hussh.push-serving-gate", workflow)
        retention = load("scripts/ci/cloudrun-retention.py")
        doc = service()
        doc["status"]["traffic"].append({"revisionName": "old-tag", "tag": "old"})
        revs = [
            {"metadata": {"name": item["revisionName"], "creationTimestamp": "2026"}}
            for item in doc["status"]["traffic"]
        ]
        plan = retention.plan_cleanup(doc, revs, 1, set())
        self.assertEqual(plan.remove_tags, ("old",))
        self.assertIn("consent-protocol-002-dark", plan.protected)
