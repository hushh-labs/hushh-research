# SPDX-FileCopyrightText: 2026 Hussh
# SPDX-License-Identifier: Apache-2.0
"""Offline tests. Cloud and network binaries are replaced inside a private PATH."""

import hashlib
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

import yaml

KIT = Path(__file__).resolve().parents[2] / "deploy" / "ci-arc-spot"
POOL = KIT / "provision-gke-spot-arc-pool.sh"
CACHE = KIT / "restore-cache.sh"
VALUES = yaml.safe_load((KIT / "arc-runner-scale-set.values.yaml").read_text())
NAMESPACE, ACCOUNT, POLICY = yaml.safe_load_all(
    (KIT / "runner-isolation.yaml").read_text()
)
SPEC = VALUES["template"]["spec"]


class RunnerTests(unittest.TestCase):
    def test_scale_set_and_scheduling(self):
        self.assertEqual((VALUES["minRunners"], VALUES["maxRunners"]), (0, 64))
        self.assertEqual(VALUES["runnerGroup"], "ci-burst-trusted")
        self.assertEqual(VALUES["githubConfigUrl"], "https://github.com/hushh-labs")
        self.assertIsInstance(VALUES["githubConfigSecret"], str)
        self.assertNotIn("containerMode", VALUES)
        self.assertEqual(SPEC["restartPolicy"], "Never")
        self.assertEqual(
            SPEC["nodeSelector"]["cloud.google.com/gke-nodepool"], "ci-arc-spot"
        )
        for label in (
            "cloud.google.com/gke-spot",
            "cloud.google.com/gke-ephemeral-storage-local-ssd",
            "iam.gke.io/gke-metadata-server-enabled",
        ):
            self.assertEqual(SPEC["nodeSelector"][label], "true")
        self.assertEqual(
            SPEC["tolerations"],
            [
                dict(
                    key="ci.hussh.ai/role",
                    operator="Equal",
                    value="burst-runner",
                    effect="NoSchedule",
                )
            ],
        )

    def test_no_host_access_or_job_credentials(self):
        for name in (
            "hostNetwork",
            "hostPID",
            "hostIPC",
            "initContainers",
            "automountServiceAccountToken",
        ):
            self.assertFalse(SPEC.get(name))
        self.assertEqual(SPEC["serviceAccountName"], ACCOUNT["metadata"]["name"])
        self.assertFalse(ACCOUNT["automountServiceAccountToken"])
        self.assertNotIn("annotations", ACCOUNT["metadata"])
        self.assertEqual(
            NAMESPACE["metadata"]["labels"]["pod-security.kubernetes.io/enforce"],
            "restricted",
        )
        self.assertEqual(SPEC["securityContext"]["runAsUser"], 1001)
        self.assertTrue(SPEC["securityContext"]["runAsNonRoot"])
        self.assertEqual(
            SPEC["securityContext"]["seccompProfile"]["type"], "RuntimeDefault"
        )
        (runner,) = SPEC["containers"]
        self.assertEqual(runner["name"], "runner")
        self.assertTrue(runner["image"].startswith("invalid.invalid/"))
        self.assertEqual(
            runner["securityContext"],
            {
                "privileged": False,
                "allowPrivilegeEscalation": False,
                "capabilities": {"drop": ["ALL"]},
            },
        )
        self.assertNotIn("envFrom", runner)
        self.assertTrue(all(set(env) == {"name", "value"} for env in runner["env"]))
        self.assertEqual(
            SPEC["volumes"], [{"name": "work", "emptyDir": {"sizeLimit": "180Gi"}}]
        )
        self.assertEqual(
            {(m["name"], m["mountPath"]) for m in runner["volumeMounts"]},
            {("work", "/home/runner/_work"), ("work", "/mnt/disks/ssd0")},
        )
        self.assertEqual(runner["resources"]["requests"]["ephemeral-storage"], "120Gi")

    def test_egress_is_only_cluster_dns_proxy_and_cache(self):
        spec = POLICY["spec"]
        self.assertEqual(
            POLICY["metadata"]["namespace"], ACCOUNT["metadata"]["namespace"]
        )
        self.assertEqual(
            spec["podSelector"]["matchLabels"], VALUES["template"]["metadata"]["labels"]
        )
        self.assertEqual(set(spec["policyTypes"]), {"Ingress", "Egress"})
        self.assertEqual(spec["ingress"], [])
        routes = []
        for rule in spec["egress"]:
            (peer,) = rule["to"]
            namespace = peer["namespaceSelector"]["matchLabels"][
                "kubernetes.io/metadata.name"
            ]
            labels = peer["podSelector"]["matchLabels"]
            routes.append(
                (namespace, labels, {(p["protocol"], p["port"]) for p in rule["ports"]})
            )
        self.assertCountEqual(
            routes,
            [
                ("kube-system", {"k8s-app": "kube-dns"}, {("TCP", 53), ("UDP", 53)}),
                ("ci-services", {"app": "ci-egress"}, {("TCP", 3128)}),
                ("ci-services", {"app": "ci-cache"}, {("TCP", 443)}),
            ],
        )


class ScriptTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.env = {
            "PATH": f"{self.root}:{Path(sys.executable).parent}:/usr/bin:/bin",
            "ROOT": str(self.root),
        }
        self.log = self.root / "calls"
        self.log.touch()
        self.cluster = {
            "id": "approved",
            "status": "RUNNING",
            "networkConfig": {"datapathProvider": "ADVANCED_DATAPATH"},
            "privateClusterConfig": {"enablePrivateNodes": True},
            "workloadIdentityConfig": {"workloadPool": "hussh-ci-compute.svc.id.goog"},
            "nodePools": [{"name": "system", "status": "RUNNING", "config": {}}],
        }
        self.pool = {
            "status": "RUNNING",
            "networkConfig": {"enablePrivateNodes": True},
            "autoscaling": {"enabled": True, "totalMaxNodeCount": 64},
            "config": {
                "spot": True,
                "machineType": "n2d-standard-8",
                "imageType": "COS_CONTAINERD",
                "serviceAccount": "ci-arc-node@hussh-ci-compute.iam.gserviceaccount.com",
                "workloadMetadataConfig": {"mode": "GKE_METADATA"},
                "ephemeralStorageLocalSsdConfig": {"localSsdCount": 1},
                "taints": [
                    {
                        "key": "ci.hussh.ai/role",
                        "value": "burst-runner",
                        "effect": "NO_SCHEDULE",
                    }
                ],
            },
        }
        self.stub(
            "gcloud",
            """
case "$2 $3" in
  'clusters describe') cat "$ROOT/cluster" ;;
  'node-pools create') touch "$ROOT/created" ;;
  'node-pools describe') cat "$ROOT/pool" ;;
  *) exit 90 ;;
esac""",
        )
        self.stub(
            "curl",
            """
while [ "$1" != "--output" ]; do shift; done
printf '%s' "$BODY" > "$2" """,
        )

    def stub(self, name, code):
        path = self.root / name
        path.write_text('#!/bin/sh\nset -eu\necho "$*" >> "$ROOT/calls"\n' + code)
        path.chmod(0o700)

    def invoke(self, script, *args, ok=True):
        if (self.root / "created").exists() and len(self.cluster["nodePools"]) == 1:
            self.cluster["nodePools"].append({"name": "ci-arc-spot"})
        (self.root / "cluster").write_text(json.dumps(self.cluster))
        (self.root / "pool").write_text(json.dumps(self.pool))
        result = subprocess.run(
            ["/bin/bash", script, *args],
            env=self.env,
            text=True,
            capture_output=True,
            timeout=8,
            check=False,
        )
        self.assertEqual(result.returncode == 0, ok, result.stderr or result.stdout)
        return result.stdout.strip()

    def test_default_is_offline_and_malformed_arguments_fail(self):
        plan = self.invoke(POOL)
        self.assertEqual(plan, self.invoke(POOL, "--dry-run"))
        for flag in (
            "--num-nodes=0",
            "--enable-autoscaling",
            "--total-min-nodes=0",
            "--total-max-nodes=64",
            "--project=hussh-ci-compute",
            "--enable-private-nodes",
            "--spot",
            "--ephemeral-storage-local-ssd=count=1",
            "--workload-metadata=GKE_METADATA",
        ):
            self.assertIn(flag, plan.split())
        for args in (
            ("--apply",),
            ("--dry-run", "--apply"),
            ("--apply", "--project=other"),
        ):
            self.invoke(POOL, *args, ok=False)
        self.assertFalse(self.log.read_text())

    def test_reentry_verifies_pool_and_rejects_drift(self):
        for _ in range(2):
            self.invoke(POOL, "--apply", "approved")
        self.pool["autoscaling"]["totalMinNodeCount"] = 1
        self.invoke(POOL, "--apply", "approved", ok=False)
        self.pool["autoscaling"]["totalMinNodeCount"] = 0
        self.pool["config"]["spot"] = False
        self.invoke(POOL, "--apply", "approved", ok=False)
        self.assertEqual(self.log.read_text().count("node-pools create"), 1)
        self.assertEqual(self.log.read_text().count("node-pools describe"), 4)

    def test_lookup_failure_wrong_cluster_or_public_network_never_create(self):
        self.invoke(POOL, "--apply", "wrong", ok=False)
        self.cluster["privateClusterConfig"]["enablePrivateNodes"] = False
        self.invoke(POOL, "--apply", "approved", ok=False)
        self.stub("gcloud", "exit 42")
        self.invoke(POOL, "--apply", "approved", ok=False)
        self.assertNotIn("node-pools create", self.log.read_text())

    def test_l1_reuse_and_poisoned_cache(self):
        self.env["BODY"] = "fixture"
        digest = hashlib.sha256(b"fixture").hexdigest()
        cache = self.root / "ssd"
        dest = Path(self.invoke(CACHE, digest, cache))
        self.assertEqual(self.invoke(CACHE, digest, cache), str(dest))
        self.assertEqual(len(self.log.read_text().splitlines()), 1)
        self.assertIn(
            f"https://ci-cache.ci-services.svc.cluster.local/v1/sha256/{digest}",
            self.log.read_text(),
        )
        dest.unlink()
        self.env["BODY"] = "wrong"
        self.invoke(CACHE, digest, cache, ok=False)
        self.assertFalse(list(cache.iterdir()))
        self.invoke(CACHE, "../invalid", cache, ok=False)
        self.env["CI_CACHE_ORIGIN"] = "https://other.invalid"
        self.invoke(CACHE, digest, cache, ok=False)
        self.assertEqual(len(self.log.read_text().splitlines()), 2)


if __name__ == "__main__":
    unittest.main()
