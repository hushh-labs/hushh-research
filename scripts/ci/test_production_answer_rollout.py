"""Check live composer admission independently of payment admission."""

import re
import subprocess
from pathlib import Path

import pytest
import yaml

ROOT = Path(__file__).resolve().parents[2]


@pytest.fixture(scope="module")
def deploy():
    workflow = yaml.safe_load(
        (ROOT / ".github/workflows/deploy-production.yml").read_text()
    )
    return next(
        step
        for step in workflow["jobs"]["deploy"]["steps"]
        if step.get("id") == "deploy-backend"
    )


@pytest.mark.parametrize(
    "review,composer,payments,expected",
    [
        (None, None, None, "true"),
        ("", "true", "false", "true"),
        ("", "false", "false", "false"),
        (None, "true", "true", None),
        ("", "true", "true", None),
        ("false", "true", "true", None),
        ("false", "true", "false", "false"),
        ("true", "true", "false", "true"),
        ("true", "false", "false", "false"),
        ("true", "true", "true", "true"),
        ("unknown", "true", "false", None),
    ],
)
def test_live_answer_rollout(deploy, review, composer, payments, expected):
    assert (
        deploy["env"]["ANSWER_COMPOSER"]
        == "${{ vars.PKM_ANSWER_COMPOSER_PROD_ENABLED || 'true' }}"
    )
    assert (
        deploy["env"]["ANSWER_PAYMENTS"]
        == "${{ vars.PKM_ANSWER_PAYMENTS_PROD_ENABLED || 'false' }}"
    )
    assert deploy["env"]["ANSWER_REVIEWED"] == (
        "${{ vars.PKM_ANSWER_LIVE_PROVIDER_PROD_REVIEWED }}"
    )
    body = deploy["run"]
    start = body.index('ANSWER_COMPOSER="${ANSWER_COMPOSER:-true}"')
    end = body.index("\n", body.index("_PKM_ANSWER_STRIPE_MODE=", start))
    # Remove unrelated GitHub expressions before executing the real shell block.
    block = re.sub(r"\$\{\{[^}]+\}\}", "", body[start:end])
    result = subprocess.run(
        [
            "bash",
            "-c",
            'set -eu\nDRIVE_SUBSTITUTIONS=""\n'
            + block
            + '\necho "$DRIVE_SUBSTITUTIONS"',
        ],
        env={
            k: v
            for k, v in {
                "ANSWER_REVIEWED": review,
                "ANSWER_COMPOSER": composer,
                "ANSWER_PAYMENTS": payments,
            }.items()
            if v is not None
        },
        capture_output=True,
        text=True,
    )
    if expected is None:
        assert result.returncode != 0
        return
    assert result.returncode == 0, result.stderr
    values = dict(
        pair.split("=", 1) for pair in result.stdout.strip().split(",") if pair
    )
    assert values["_PKM_ANSWER_STRIPE_MODE"] == "live"
    assert values["_PKM_ANSWER_COMPOSER_ENABLED"] == expected
    assert values["_PKM_ANSWER_LIVE_PROVIDER_REVIEWED"] == (review or "true")
    assert values["_PKM_ANSWER_PAYMENTS_ENABLED"] == (payments or "false")
