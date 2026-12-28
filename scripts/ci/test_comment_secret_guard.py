"""Contract and unit tests for .github/workflows/comment-secret-guard.yml.

Extracts the single-source Python guard embedded inside the workflow so the
zero-checkout runtime and the test suite can never drift. All credential
fixtures are constructed dynamically at runtime so no secret-shaped literal
ever exists in repository source.
"""

from __future__ import annotations

import io
import json
import os
import tempfile
import textwrap
import types
import urllib.error
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path
from typing import Any
from unittest.mock import patch

import yaml

REPO_ROOT = Path(__file__).resolve().parents[2]
WORKFLOW_PATH = REPO_ROOT / ".github" / "workflows" / "comment-secret-guard.yml"
LEGACY_DUPLICATE_WORKFLOW_PATH = (
    REPO_ROOT / ".github" / "workflows" / "pr-comment-secret-guard.yml"
)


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


def test_workflow_is_single_source_zero_checkout_and_public_repo_safe() -> None:
    assert not LEGACY_DUPLICATE_WORKFLOW_PATH.exists(), (
        "Duplicate pr-comment-secret-guard.yml must stay retired in favor of "
        "single-source comment-secret-guard.yml."
    )

    workflow = _load_workflow()
    triggers = workflow.get("on") or workflow.get(True)
    assert isinstance(triggers, dict)
    # Public repos restrict pull_request_target by default (startup_failure).
    assert "pull_request_target" not in triggers
    assert "push" not in triggers
    assert "merge_group" not in triggers
    assert set(triggers.keys()) == {
        "issue_comment",
        "pull_request_review_comment",
        "issues",
        "pull_request",
    }
    # pull_request must run ONLY on edited (opened is already scanned by Secret Scan;
    # synchronize code pushes never trigger comment-secret-guard).
    assert triggers["pull_request"] == {"types": ["edited"]}

    concurrency = workflow["concurrency"]
    assert concurrency["cancel-in-progress"] is True
    assert "github.event.comment.id" in concurrency["group"]
    assert "github.event_name" in concurrency["group"]

    permissions = workflow["permissions"]
    assert permissions == {
        "contents": "none",
        "issues": "write",
        "pull-requests": "write",
    }

    job = workflow["jobs"]["guard"]
    assert job["timeout-minutes"] <= 5
    job_if = " ".join(str(job.get("if", "")).split())
    assert "github.event.action != 'edited' || github.event.changes.body != null" in job_if
    assert "(github.event.comment.body || github.event.pull_request.body || github.event.issue.body) != ''" in job_if
    for step in job["steps"]:
        # Zero checkout guarantees no untrusted fork code runs.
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
        "pull_request",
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


def test_consolidated_detectors_catch_oauth_refresh_client_secret_and_developer_keys() -> (
    None
):
    guard = _load_guard_module()
    fake_refresh = "1" + "//" + "04gXyZ9876543210AbCdEfGhIjKlMnOpQrStUvWxYz"
    fake_client_secret = "GOC" + "SPX-" + "Ab12Cd34Ef56Gh78Ij90KlMnOp"
    fake_dev_secret = "hushh" + "_secret_" + "9f8e7d6c5b4a3210ZxYwVuTsRqPo"
    fake_pkm_key = "pkm" + "_key_" + "AbCdEf0123456789GhIjKlMnOpQr"

    cases = [
        (f"Refresh token: {fake_refresh}", "google_oauth_refresh_token", fake_refresh),
        (
            f"Client secret: {fake_client_secret}",
            "google_oauth_client_secret",
            fake_client_secret,
        ),
        (f"Dev secret: {fake_dev_secret}", "hussh_developer_secret", fake_dev_secret),
        (f"PKM key: {fake_pkm_key}", "hussh_developer_secret", fake_pkm_key),
    ]
    for sample, expected_rule, secret_val in cases:
        redacted, rules = guard.redact_secrets(sample)
        assert expected_rule in rules, f"Expected {expected_rule} to match sample"
        assert secret_val not in redacted
        assert f"<REDACTED_BY_COMMENT_SECRET_GUARD:{expected_rule}>" in redacted


def test_external_fork_read_only_fallback_and_loud_exit_without_secret_echo() -> None:
    guard = _load_guard_module()
    fake_client_secret = "GOC" + "SPX-" + "QwErTy1234567890AsDfGhJkLz"
    event = {
        "pull_request": {
            "number": 10999,
            "user": {"login": "external-contributor"},
            "body": f"Accidental secret: {fake_client_secret}",
        }
    }

    def read_only_api(
        _method: str, path: str, _token: str, _payload: dict[str, Any] | None
    ) -> None:
        raise urllib.error.HTTPError(
            url=f"https://api.github.com{path}",
            code=403,
            msg="Resource not accessible by integration",
            hdrs=None,  # type: ignore[arg-type]
            fp=None,
        )

    with tempfile.TemporaryDirectory() as tmpdir:
        event_file = Path(tmpdir) / "event.json"
        event_file.write_text(json.dumps(event), encoding="utf-8")
        out_buf = io.StringIO()
        err_buf = io.StringIO()
        env = {
            "GITHUB_EVENT_NAME": "pull_request",
            "GITHUB_EVENT_PATH": str(event_file),
            "GITHUB_REPOSITORY": "hushh-labs/hushh-research",
            "GITHUB_TOKEN": "read-only-fork-token",
        }
        with (
            patch.dict(os.environ, env, clear=False),
            patch.object(guard, "_github_request", side_effect=read_only_api),
            redirect_stdout(out_buf),
            redirect_stderr(err_buf),
        ):
            rc = guard.main()

    stdout_text = out_buf.getvalue()
    stderr_text = err_buf.getvalue()
    assert rc == 1
    assert "detected_read_only_fallback" in stdout_text
    assert "google_oauth_client_secret" in stdout_text
    assert "::error title=Comment Secret Guard::" in stdout_text
    assert fake_client_secret not in stdout_text
    assert fake_client_secret not in stderr_text


def test_main_fails_loudly_after_auto_redaction_and_passes_on_clean_events() -> None:
    guard = _load_guard_module()
    fake_oauth = "ya" + "29." + "a0A" + ("ZxYwVu9876543210_-" * 3)

    with tempfile.TemporaryDirectory() as tmpdir:
        dirty_event = Path(tmpdir) / "dirty.json"
        dirty_event.write_text(
            json.dumps(
                {
                    "comment": {
                        "id": 42,
                        "user": {"login": "teammate-dev"},
                        "body": f"Oops {fake_oauth}",
                    },
                    "issue": {"number": 10998},
                }
            ),
            encoding="utf-8",
        )
        dirty_calls: list[tuple[str, str]] = []
        dirty_out = io.StringIO()
        with (
            patch.dict(
                os.environ,
                {
                    "GITHUB_EVENT_NAME": "issue_comment",
                    "GITHUB_EVENT_PATH": str(dirty_event),
                    "GITHUB_REPOSITORY": "hushh-labs/hushh-research",
                    "GITHUB_TOKEN": "write-token",
                },
                clear=False,
            ),
            patch.object(
                guard,
                "_github_request",
                side_effect=lambda m, p, _t, _b=None: dirty_calls.append((m, p)),
            ),
            redirect_stdout(dirty_out),
        ):
            dirty_rc = guard.main()

        assert dirty_rc == 1
        assert len(dirty_calls) == 2
        assert "deleted_and_reposted_redacted" in dirty_out.getvalue()
        assert "::error title=Comment Secret Guard::" in dirty_out.getvalue()
        assert fake_oauth not in dirty_out.getvalue()

        clean_event = Path(tmpdir) / "clean.json"
        clean_event.write_text(
            json.dumps(
                {
                    "pull_request": {
                        "number": 10997,
                        "user": {"login": "teammate-dev"},
                        "body": "Routine PR summary with zero credentials.",
                    }
                }
            ),
            encoding="utf-8",
        )
        clean_out = io.StringIO()
        with (
            patch.dict(
                os.environ,
                {
                    "GITHUB_EVENT_NAME": "pull_request",
                    "GITHUB_EVENT_PATH": str(clean_event),
                    "GITHUB_REPOSITORY": "hushh-labs/hushh-research",
                    "GITHUB_TOKEN": "write-token",
                },
                clear=False,
            ),
            redirect_stdout(clean_out),
        ):
            clean_rc = guard.main()

        assert clean_rc == 0
        assert '"action": "clean"' in clean_out.getvalue()


def test_false_positive_resistance_and_bot_loop_prevention() -> None:
    guard = _load_guard_module()
    safe_samples = [
        "Merged commit ab20beb9433d94ad4b8df49d13ee0340e68c18e7 into main.",
        'CLOUDSDK_AUTH_ACCESS_TOKEN="$(gcloud auth application-default print-access-token)"',
        "CLOUDSDK_AUTH_ACCESS_TOKEN=<REDACTED_TOKEN_PLACEHOLDER_EXAMPLE_VALUE_123456>",
        "GH" + "_TOKEN=" + ("ab20beb943" * 4),
        "GOC" + "SPX-EXAMPLE_PLACEHOLDER_1234567890",
        "hushh" + "_secret_TEST_PLACEHOLDER_1234567890",
        "https://example.com/v" + "1" + "//" + "something_long_path_segment_1234567890abcdef",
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

    # Empty-body and title-only (body unchanged) edits skip without API calls.
    skip_calls: list[Any] = []
    title_only = guard.process_event(
        "pull_request",
        {
            "action": "edited",
            "changes": {"title": {"from": "Old title"}},
            "pull_request": {
                "number": 10996,
                "user": {"login": "teammate-dev"},
                "body": "Existing unchanged PR body",
            },
        },
        "hushh-labs/hushh-research",
        "test-token",
        api_call=lambda *args: skip_calls.append(args),
    )
    assert title_only == {"action": "skip", "reason": "body_unchanged"}
    empty_comment = guard.process_event(
        "issue_comment",
        {
            "comment": {"id": 2, "user": {"login": "teammate-dev"}, "body": "   "},
            "issue": {"number": 10996},
        },
        "hushh-labs/hushh-research",
        "test-token",
        api_call=lambda *args: skip_calls.append(args),
    )
    assert empty_comment == {"action": "skip", "reason": "empty_body"}
    assert skip_calls == []
