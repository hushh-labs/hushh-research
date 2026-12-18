"""Agent sandbox memory stays consistent across every manifest that defines it.

UAT agents peaked at 4.48 GB over 72 h on 2026-12-18 (p95 3.5 GB), above the
old 4Gi limit, so the sandbox container now reserves 6Gi. The live warm pool
(reconcile-sandbox-cluster.sh), the reference template and the Python manifest
builder must agree, or a pod built by one path is OOM-killed where another is not.
"""

from __future__ import annotations

import re
from pathlib import Path

import yaml

from hushh_mcp.operons.agent_sandbox.k8s_manifests import DEFAULT_MEMORY_LIMIT

REPO_ROOT = Path(__file__).resolve().parents[2]
EXPECTED = "6Gi"


def _sandbox_resources(template: dict) -> dict:
    containers = template["spec"]["podTemplate"]["spec"]["containers"]
    sandbox = next(c for c in containers if c["name"] == "sandbox")
    return sandbox["resources"]


def test_python_manifest_default_matches() -> None:
    assert DEFAULT_MEMORY_LIMIT == EXPECTED


def test_reference_template_reserves_expected_memory() -> None:
    docs = yaml.safe_load_all(
        (REPO_ROOT / "deploy/agent-sandbox/sandbox-template.yaml").read_text(encoding="utf-8")
    )
    template = next(d for d in docs if d and d.get("kind") == "SandboxTemplate")
    resources = _sandbox_resources(template)
    assert resources["requests"]["memory"] == EXPECTED
    assert resources["limits"]["memory"] == EXPECTED


def test_live_warm_pool_template_reserves_expected_memory() -> None:
    script = (REPO_ROOT / "scripts/deploy/reconcile-sandbox-cluster.sh").read_text(encoding="utf-8")
    block = re.search(
        r"- name: sandbox\n.*?resources:\n\s+requests:\n\s+cpu: (\S+)\n\s+memory: (\S+)\n"
        r"\s+limits:\n\s+cpu: (\S+)\n\s+memory: (\S+)\n",
        script,
        re.S,
    )
    assert block is not None, "sandbox container resources block not found"
    assert block.group(2) == EXPECTED
    assert block.group(4) == EXPECTED
