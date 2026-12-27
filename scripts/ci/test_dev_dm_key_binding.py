"""Exercise the shared Dev substitution and the existing metadata-only binding."""

import subprocess
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
KEY = "DIRECT_MESSAGE_ENCRYPTION_KEY_V1"


@pytest.mark.parametrize(
    "target,available,expected",
    [
        ("shared-dev", "yes", True),
        ("shared-dev", "no", False),
        ("scope-commerce-sandbox", "yes", False),
    ],
)
def test_dev_message_binding(target, available, expected):
    workflow = (ROOT / ".github/workflows/deploy-dev-implementation.yml").read_text()
    name = f"_{KEY}_SECRET"
    assert workflow.count(name) == 1
    start = workflow.rindex(
        'if [[ "${DEV_TARGET:-shared-dev}"', 0, workflow.index(name)
    )
    block = workflow[
        start : workflow.index("\n          fi", start) + len("\n          fi")
    ]
    backend = (ROOT / "scripts/deploy/backend-deploy.sh").read_text()
    binding = next(
        line
        for line in backend.splitlines()
        if line.startswith("append_optional_secret") and name in line
    )
    result = subprocess.run(
        [
            "bash",
            "-c",
            f"""
set -euo pipefail
PROJECT_ID=hushh-pda-dev
SUBSTITUTIONS=base
secrets=base
gcloud() {{
  [[ "$*" == "secrets describe {KEY} --project=hushh-pda-dev" ]] || exit 90
  [[ "$AVAILABLE" == yes ]]
}}
source scripts/deploy/commerce-preview-bindings.sh
{block}
{name}=""
if [[ "$SUBSTITUTIONS" == *"##{name}={KEY}"* ]]; then
  [[ "$DEV_TARGET" == shared-dev ]] || exit 91
  {name}={KEY}
fi
{binding}
echo "$secrets"
""",
        ],
        cwd=ROOT,
        env={"DEV_TARGET": target, "AVAILABLE": available},
        capture_output=True,
        check=True,
        text=True,
    )
    assert result.stdout.splitlines()[-1] == (
        "base" + (f",{KEY}={KEY}:latest" if expected else "")
    )
