"""Owner agents run on standard capacity and are never moved voluntarily.

A Spot machine can be reclaimed at any time. On 2026-12-18 two UAT agents were
reclaimed within three minutes and both live chat turns were lost. Founder
decision (2026-12-18): no Spot in any environment while agents are in active
use. The cluster may not evict an agent to downsize or upgrade nodes, and pods
get a fixed drain window to close open chat streams if they must stop.
"""

from __future__ import annotations

import re
import subprocess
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


def test_edge_request_limit_outlives_the_sandbox_idle_lease() -> None:
    """A Puppy relay socket is one Edge request, so a shorter limit drops a live link."""
    script = _script()
    lease = int(re.search(r'HUSSH_SANDBOX_IDLE_TIMEOUT_SECONDS: "(\d+)"', script).group(1))
    start = script.index("EDGE_TIMEOUT=300")
    settings = script[start : script.index('echo "Reconciling Cloud Run', start)]
    for lane, expected in (("dev", 1000), ("uat", 1000), ("production", 1000), ("other", 300)):
        result = subprocess.run(  # noqa: S603
            ["/bin/bash", "-euc", settings + '\necho "$EDGE_TIMEOUT"'],
            env={"DEPLOY_ENV": lane},
            capture_output=True,
            text=True,
            check=True,
        )
        assert int(result.stdout) == expected
        assert lane == "other" or expected > lease
    assert '--timeout="${EDGE_TIMEOUT}"' in script
    assert "--max-instances=1" in script
