"""Agent sandbox memory is chosen per environment inside the reconcile script.

Deploy to Dev, Deploy to UAT, and Deploy to Production run
scripts/deploy/reconcile-sandbox-cluster.sh so a limit set on a feature branch
cannot drift across environments. Dev, UAT, and Production all reserve 6Gi
(UAT agents peaked at 4.48 GB over 72 h on 2026-12-18, above the old 4Gi limit).
"""

from __future__ import annotations

import re
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[2]
SCRIPT = REPO_ROOT / "scripts/deploy/reconcile-sandbox-cluster.sh"


def test_sandbox_memory_is_environment_scoped() -> None:
    script = SCRIPT.read_text(encoding="utf-8")
    scoped = dict(re.findall(r'DEPLOY_ENV="(\w+)"\n\s+DEFAULT_SANDBOX_MEMORY="(\S+)"', script))
    assert scoped == {"dev": "6Gi", "uat": "6Gi", "production": "6Gi"}


def test_warm_pool_uses_the_scoped_limit() -> None:
    script = SCRIPT.read_text(encoding="utf-8")
    block = re.search(
        r"- name: sandbox\n.*?resources:\n\s+requests:\n\s+cpu: (\S+)\n\s+memory: (\S+)\n"
        r"\s+limits:\n\s+cpu: (\S+)\n\s+memory: (\S+)\n",
        script,
        re.S,
    )
    assert block is not None, "sandbox container resources block not found"
    assert block.group(2) == block.group(4) == "${SANDBOX_MEMORY_LIMIT}"


def test_limit_is_validated_before_use() -> None:
    script = SCRIPT.read_text(encoding="utf-8")
    assert 'SANDBOX_MEMORY_LIMIT="${SANDBOX_MEMORY_LIMIT:-${DEFAULT_SANDBOX_MEMORY}}"' in script
    assert "^[0-9]+(Mi|Gi)$" in script
