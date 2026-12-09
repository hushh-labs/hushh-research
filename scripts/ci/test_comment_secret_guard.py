"""Contract and unit tests for .github/workflows/comment-secret-guard.yml.

Extracts the single-source Python guard embedded inside the workflow so the
zero-checkout runtime and the test suite can never drift. All credential
fixtures are constructed dynamically at runtime so no secret-shaped literal
ever exists in repository source.
"""

from __future__ import annotations

import textwrap
import types
from pathlib import Path
from typing import Any

import yaml

REPO_ROOT = Path(__file__).resolve().parents[2]
WORKFLOW_PATH = REPO_ROOT / ".github" / "workflows" / "comment-secret-guard.yml"


def _load_workflow() -> dict[str, Any]:
    return yaml.safe_load(WORKFLOW_PATH.read_text(encoding="utf-8"))


def _load_guard_module() -> types.ModuleType:
    workflow = _load_workflow()
    step = workflow["jobs"]["guard"]["steps"][0]
    run_script = str(step["run"])
    marker_start = "python3 - <<'PY'\n"
    marker_end = "\nPY"
    assert marker_start in run_script
    body = run_script.split(marker_start, 1)[1].rsplit(marker_end, 1)[0]
    source = textwrap.dedent(body)
    module = types.ModuleType("comment_secret_guard")
    exec(compile(source, str(WORKFLOW_PATH), "exec"), module.__dict__)  # noqa: S102
    return module


def test_workflow_is_zero_checkout_fast_and_least_privilege() -> None:
    workflow = _load_workflow()
    triggers = workflow.get("on") or workflow.get(True)
    assert isinstance(triggers, dict)
    # Must NEVER run on code-push pull_request events so PR/Queue CI stays unaffected.
    assert "pull_request" not in triggers
    assert "push" not in triggers
    assert "merge_group" not in triggers
    assert set(triggers.keys()) == {
        "issue_comment",
        "pull_request_review_comment",
        "issues",
        "pull_request_target",
    }

    permissions = workflow["permissions"]
    assert permissions == {
        "contents": "none",
        "issues": "write",
        "pull-requests": "write",
    }

    job = workflow["jobs"]["guard"]
    assert job["timeout-minutes"] <= 5
    for step in job["steps"]:
        # Zero checkout on pull_request_target guarantees no untrusted code runs.
        assert "checkout" not in str(step.get("uses", ""))
        run_block = str(step.get("run", ""))
        # Never interpolate untrusted GitHub event fields into shell.
        assert "${{ github.event." not in run_block


def test_issue_comment_oauth_token_is_deleted_and_reposted_redacted() -> None:
    guard = _load_guard_module()
    fake_oauth = "ya" + "29." + "a0A" + ("AbCdEf1234567890_-" * 14)
    event = {
        "comment": {
            "id": 7554400481,
            "user": {"login": "teammate-dev"},
            "body": (
                "### Handoff\n"
                f"CLOUDSDK_AUTH_ACCESS_TOKEN={fake_oauth} python scripts/ops/run.py\n"
                "Please run dry-run first."
            ),
        },
        "issue": {"number": 10617},
    }
    calls: list[tuple[str, str, dict[str, Any] | None]] = []

    def fake_api(
        method: str, path: str, _token: str, payload: dict[str, Any] | None
    ) -> None:
        calls.append((method, path, payload))
        return None

    result = guard.process_event(
        "issue_comment",
        event,
        "hushh-labs/hushh-research",
        "test-token",
        api_call=fake_api,
    )
    assert result["action"] == "deleted_and_reposted_redacted"
    assert "google_oauth_access_token" in result["matched_rules"]
    assert len(calls) == 2
    assert calls[0] == (
        "DELETE",
        "/repos/hushh-labs/hushh-research/issues/comments/7554400481",
        None,
    )
    assert calls[1][0] == "POST"
    assert calls[1][1] == "/repos/hushh-labs/hushh-research/issues/10617/comments"
    reposted_body = str((calls[1][2] or {}).get("body", ""))
    assert fake_oauth not in reposted_body
    assert (
        "<REDACTED_BY_COMMENT_SECRET_GUARD:google_oauth_access_token>" in reposted_body
    )
    assert "Please run dry-run first." in reposted_body
    assert "@teammate-dev" in reposted_body
    assert guard.GUARD_MARKER in reposted_body


def test_review_comment_and_pr_body_remediation_paths() -> None:
    guard = _load_guard_module()
    fake_gh_token = "gh" + "p_" + ("Ab12Cd34Ef56Gh78Ij90Kl12Mn34Op56Qr78" + "St90")
    fake_hct = "HCT" + ":" + ("xYz9876543210_-" * 3)

    review_calls: list[tuple[str, str, dict[str, Any] | None]] = []
    review_result = guard.process_event(
        "pull_request_review_comment",
        {
            "comment": {
                "id": 99001,
                "path": "scripts/ops/example.py",
                "user": {"login": "reviewer-1"},
                "body": f"Token leaked here: {fake_gh_token}",
            },
            "pull_request": {"number": 10620},
        },
        "hushh-labs/hushh-research",
        "test-token",
        api_call=lambda m, p, _t, body: review_calls.append((m, p, body)),
    )
    assert review_result["action"] == "deleted_review_comment_and_posted_redacted"
    assert review_calls[0][0] == "DELETE"
    assert review_calls[0][1].endswith("/pulls/comments/99001")
    assert fake_gh_token not in str((review_calls[1][2] or {}).get("body", ""))

    body_calls: list[tuple[str, str, dict[str, Any] | None]] = []
    pr_result = guard.process_event(
        "pull_request_target",
        {
            "pull_request": {
                "number": 10621,
                "user": {"login": "author-1"},
                "body": f"Wiki bearer: {fake_hct}\nSummary stays intact.",
            }
        },
        "hushh-labs/hushh-research",
        "test-token",
        api_call=lambda m, p, _t, body: body_calls.append((m, p, body)),
    )
    assert pr_result["action"] == "redacted_body_and_warned"
    assert body_calls[0][0] == "PATCH"
    assert body_calls[0][1].endswith("/issues/10621")
    patched_body = str((body_calls[0][2] or {}).get("body", ""))
    assert fake_hct not in patched_body
    assert "Summary stays intact." in patched_body
    assert body_calls[1][0] == "POST"
    assert "retains public edit history" in str(
        (body_calls[1][2] or {}).get("body", "")
    )


def test_false_positive_resistance_and_bot_loop_prevention() -> None:
    guard = _load_guard_module()
    safe_samples = [
        "Merged commit ab20beb9433d94ad4b8df49d13ee0340e68c18e7 into main.",
        'CLOUDSDK_AUTH_ACCESS_TOKEN="$(gcloud auth application-default print-access-token)"',
        "CLOUDSDK_AUTH_ACCESS_TOKEN=<REDACTED_TOKEN_PLACEHOLDER_EXAMPLE_VALUE_123456>",
        "GH" + "_TOKEN=" + ("ab20beb943" * 4),
        f"{guard.GUARD_MARKER}\nAlready guarded notice.",
    ]
    for sample in safe_samples:
        redacted, rules = guard.redact_secrets(sample)
        assert rules == [], f"Unexpected match on safe sample: {sample}"
        assert redacted == sample

    bot_calls: list[Any] = []
    bot_res = guard.process_event(
        "issue_comment",
        {
            "comment": {
                "id": 1,
                "user": {"login": "github-actions[bot]"},
                "body": "ya" + "29." + ("A" * 50),
            },
            "issue": {"number": 1},
        },
        "hushh-labs/hushh-research",
        "test-token",
        api_call=lambda *args: bot_calls.append(args),
    )
    assert bot_res["action"] == "skip"
    assert bot_calls == []
