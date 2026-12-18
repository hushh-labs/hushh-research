"""Owner agents run on standard capacity and are never moved voluntarily.

A Spot machine can be reclaimed at any time. On 2026-12-18 two UAT agents were
reclaimed within three minutes and both live chat turns were lost. Founder
decision (2026-12-18): no Spot in any environment while agents are in active
use. The cluster may not evict an agent to downsize or upgrade nodes, and pods
get a fixed drain window to close open chat streams if they must stop.
"""

from __future__ import annotations

import re
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[2]
SCRIPT = REPO_ROOT / "scripts/deploy/reconcile-sandbox-cluster.sh"


def _script() -> str:
    return SCRIPT.read_text(encoding="utf-8")


def test_spot_is_environment_scoped() -> None:
    scoped = dict(
        re.findall(
            r'DEPLOY_ENV="(\w+)"\n\s+DEFAULT_SANDBOX_MEMORY="\S+"\n\s+DEFAULT_SANDBOX_SPOT="(\w+)"',
            _script(),
        )
    )
    assert scoped == {"dev": "false", "uat": "false", "production": "false"}


def test_template_has_no_hardcoded_spot_selector() -> None:
    template = _script().split("kind: SandboxTemplate", 1)[1].split("kind: SandboxWarmPool", 1)[0]
    assert "gke-spot" not in template
    assert "runtimeClassName: gvisor${SANDBOX_NODE_SELECTOR}" in template
    assert "terminationGracePeriodSeconds: 25" in template
    assert 'cluster-autoscaler.kubernetes.io/safe-to-evict: "false"' in template


def test_spot_setting_is_validated() -> None:
    script = _script()
    assert 'SANDBOX_SPOT="${SANDBOX_SPOT:-${DEFAULT_SANDBOX_SPOT}}"' in script
    assert "invalid SANDBOX_SPOT" in script
