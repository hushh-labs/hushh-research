# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Verify UAT consent audit chain parity activates only when both Ed25519 secrets exist."""

from __future__ import annotations

import json
import subprocess
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
BACKEND_DEPLOY = (ROOT / "scripts/deploy/backend-deploy.sh").read_text(encoding="utf-8")


def _uat_ace_block() -> str:
    start = BACKEND_DEPLOY.index(
        'if [[ "${_DEPLOY_ENV}" == "uat" && "${PROJECT_ID}" == "hushh-pda-uat"'
    )
    end = BACKEND_DEPLOY.index("# END UAT ACE SANDBOX PARITY", start)
    return BACKEND_DEPLOY[start:end]


@pytest.mark.parametrize(
    ("audit_secrets", "expected_enabled", "expected_kid"),
    [
        (set(), "false", ""),
        ({"CONSENT_AUDIT_ED25519_PRIVATE_KEY"}, "false", ""),
        ({"CONSENT_AUDIT_ED25519_PUBLIC_KEYS"}, "false", ""),
        (
            {"CONSENT_AUDIT_ED25519_PRIVATE_KEY", "CONSENT_AUDIT_ED25519_PUBLIC_KEYS"},
            "true",
            "hushh-audit-uat-1",
        ),
    ],
)
def test_uat_consent_audit_chain_requires_both_ed25519_secrets(
    audit_secrets: set[str],
    expected_enabled: str,
    expected_kid: str,
) -> None:
    base_secrets = {
        "hussh-custody-broker-seal-key",
        "sandbox-edge-identity-master-key",
        "CONSENT_ED25519_PRIVATE_KEY",
        "CONSENT_ED25519_PUBLIC_KEYS",
        "OWNER_FEED_ED25519_PRIVATE_KEY",
        "OWNER_FEED_ED25519_PUBLIC_KEYS",
    } | audit_secrets
    edge_json = json.dumps(
        {
            "status": {"url": "https://sandbox-edge-gateway-uat.a.run.app"},
            "spec": {
                "template": {
                    "spec": {
                        "containers": [
                            {
                                "env": [
                                    {"name": "CONSENT_ED25519_PUBLIC_KEYS", "value": "{}"},
                                    {"name": "OWNER_FEED_ED25519_PUBLIC_KEYS", "value": "{}"},
                                ]
                            }
                        ]
                    }
                }
            },
        }
    )
    allowed = " ".join(sorted(base_secrets))
    harness = f"""
set -euo pipefail
_DEPLOY_ENV=uat
PROJECT_ID=hushh-pda-uat
_REGION=us-central1
_BACKEND_SERVICE=consent-protocol
_RUNTIME_SERVICE_ACCOUNT=consent-protocol-runtime@hushh-pda-uat.iam.gserviceaccount.com
commerce_preview_prefix=""
consent_audit_chain=""
consent_audit_signing_alg=""
consent_audit_ed25519_kid=""
dev_consent_audit_private_secret=""
dev_consent_audit_public_keys_secret=""
append_optional_env() {{ :; }}
gcloud() {{
  if [[ "$1 $2 $3" == "run services describe" && "$4" == "sandbox-edge-gateway" ]]; then
    printf '%s' '{edge_json}'
    return 0
  fi
  if [[ "$1 $2 $3" == "run services describe" && "$4" == "consent-protocol" ]]; then
    echo "https://consent-protocol-uat.a.run.app"
    return 0
  fi
  if [[ "$1 $2" == "secrets describe" ]]; then
    case " {allowed} " in
      *" $3 "*) return 0 ;;
      *) return 1 ;;
    esac
  fi
  return 1
}}
{_uat_ace_block()}
printf 'enabled=%s\\nalg=%s\\nkid=%s\\npriv=%s\\npub=%s\\n' \
  "$consent_audit_chain" \
  "$consent_audit_signing_alg" \
  "$consent_audit_ed25519_kid" \
  "$dev_consent_audit_private_secret" \
  "$dev_consent_audit_public_keys_secret"
"""
    result = subprocess.run(  # noqa: S603 - fixed local harness, stubbed gcloud only
        ["/bin/bash", "-c", harness],
        cwd=ROOT,
        capture_output=True,
        text=True,
        check=True,
        timeout=10,
    )
    parsed = dict(line.split("=", 1) for line in result.stdout.splitlines())
    assert parsed["enabled"] == expected_enabled
    assert parsed["kid"] == expected_kid
    if expected_enabled == "true":
        assert parsed["alg"] == "ed25519"
        assert parsed["priv"] == "CONSENT_AUDIT_ED25519_PRIVATE_KEY"
        assert parsed["pub"] == "CONSENT_AUDIT_ED25519_PUBLIC_KEYS"
    else:
        assert parsed["alg"] == ""
        assert parsed["priv"] == ""
        assert parsed["pub"] == ""
